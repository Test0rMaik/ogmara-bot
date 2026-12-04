/**
 * Channel-key handling — device encryption identity, key fetch/cache/decrypt,
 * encrypted replies, and network key-vault backup/restore (protocol §2.4,
 * §2.5, §8).
 *
 * Single-account port of desktop's `deviceEnc.ts` + `channelCrypto.ts`: this
 * bot is always exactly one wallet, so every piece of multi-account/
 * account-switch-race machinery those files carry (per-account storage keys,
 * "generation" freshness checks) simply does not apply here and is omitted.
 *
 * This bot is a pure key CONSUMER, never an establisher: it never creates a
 * channel's first epoch, never rotates one, and never "covers" a newly
 * joined member (all creator/mod-only operations). It only binds its own
 * device identity, waits for some other already-a-member client to wrap the
 * current epoch key to it (the ONLY delivery path the protocol defines —
 * spec §8.1.1), and once it has a key, decrypts incoming commands and
 * encrypts its replies.
 *
 * The only local secret this introduces is the device X25519 encryption
 * private key (never the wallet key, never a content key) — persisted like
 * any other bot state file, 0600 + atomic write. Channel/DM content keys
 * live only in memory, restored at startup from the network-stored,
 * wallet-signature-derived key vault (spec §2.5) — deliberately not given a
 * second local file, since the vault already exists to serve exactly this
 * purpose and a redeploy should recover the same way a fresh device would.
 */

import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  acceptFetchedEnvelope,
  buildDeviceEncBinding,
  buildEncryptedChannelEdit,
  buildEncryptedChannelMessage,
  computeChannelScope,
  decryptDmContent,
  deriveVaultBackupKey,
  emptyKeyring,
  encPublicKeyHex,
  generateDeviceEncKeypair,
  openKeyVault,
  sealKeyVault,
  unwrapConvKey,
  VAULT_SIGN_CLAIM,
  verifyEncKeyBinding,
  type ButtonRow,
  type OgmaraClient,
  type VaultKeyring,
  type WalletSigner,
  type WrappedKey,
} from '@ogmara/sdk';
import { httpStatusFromError } from './ogmara.js';

/**
 * A plain `${channelScopeHex}:${epoch}` vault name — the only form this bot
 * reads into its cache. A vault shared with a keyring client (web, desktop,
 * mobile) also carries alias names (`S:E#pri`, `S:E#alt<n>`, `S:E#ns<n>`,
 * `S:E#ovf<n>`, older mobile `S:E~<n>`); parsing those as epochs gave NaN,
 * which no later epoch ever beat, so the channel's replies failed for good.
 * They stay untouched in the remote vault (the backup re-reads and merges it).
 * No leading zeros (one name per epoch, as the SDK keyring reads it); 15
 * digits keeps the epoch a safe integer.
 */
const SLOT_NAME = /^[0-9a-f]{64}:(0|[1-9]\d{0,14})$/;

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/**
 * Outcome of {@link ChannelKeyService.ensureBinding}. `'unbound'`: the row is
 * listed but not wallet-signed, and the node predates signed bindings, so no
 * re-bind was attempted.
 */
export type BindingStatus = 'bound' | 'published' | 'unbound' | 'failed';

/**
 * Whether the node stores and serves wallet-signed enc-key bindings
 * (l2-node 0.142.0+; 0.143.0 advertises `key_commitment_v1`). On an older
 * node every row reads unbound whatever we publish, so re-binding there only
 * spends the wallet's DeviceEnc budget (10/h). Unknown → false (no re-bind).
 * Same rule as web's `nodeSupportsSignedBindings`.
 */
function nodeSupportsSignedBindings(health: { version?: unknown; features?: unknown }): boolean {
  if (Array.isArray(health.features) && health.features.includes('key_commitment_v1')) return true;
  if (typeof health.version !== 'string') return false;
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(health.version);
  if (!m) return false;
  return Number(m[1]) > 0 || Number(m[2]) >= 142;
}

const toHex = (b: Uint8Array): string =>
  Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

function hexToBytes(h: string): Uint8Array {
  const clean = h.toLowerCase();
  if (clean.length % 2 !== 0 || !/^[0-9a-f]*$/.test(clean)) {
    throw new Error('invalid hex string');
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** Raised when the on-disk device encryption identity cannot be trusted as-is. */
export class DeviceIdentityError extends Error {
  override readonly name = 'DeviceIdentityError';
}

/** This wallet's device encryption identity. */
export interface DeviceEncIdentity {
  /** 32-byte device id, hex — a random, stable public identifier (spec §2.4). */
  readonly deviceId: string;
  /** 32-byte X25519 private key. Never transmitted, never in the key vault. */
  readonly encPriv: Uint8Array;
  /** Hex of the matching X25519 public key. */
  readonly encPubHex: string;
}

interface StoredIdentity {
  version: 1;
  deviceId: string;
  encPrivHex: string;
}

/**
 * Load this wallet's device encryption identity from `path`, creating one on
 * first run. Persisted exactly like `autojoin.ts`'s state file — atomic
 * temp-file + rename, `0o600` — because a torn write here would either lose
 * the identity (forcing every channel to re-serve a key to a new one) or,
 * worse, leave two different processes believing they hold the same device
 * id with different keys.
 *
 * A corrupt file is NOT treated as "generate a new identity" — unlike
 * auto-join's cursor state, silently minting a new device id here throws
 * away every key already wrapped to the old one, so this fails loudly
 * instead and lets the operator decide (restore a backup, or accept the
 * reset by moving the file aside).
 */
export function loadOrCreateDeviceIdentity(path: string): DeviceEncIdentity {
  let raw: string | undefined;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    raw = undefined;
  }

  if (raw !== undefined) {
    const corrupt = (): never => {
      throw new DeviceIdentityError(
        `device encryption identity at "${path}" is corrupt or has an unexpected shape — ` +
          'refusing to overwrite it with a new identity (that would orphan every channel key ' +
          'already wrapped to the old one). Restore it from backup, or delete it deliberately ' +
          'to accept starting fresh.',
      );
    };
    let parsed: Partial<StoredIdentity>;
    try {
      parsed = JSON.parse(raw) as Partial<StoredIdentity>;
    } catch {
      return corrupt();
    }
    if (
      parsed.version !== 1 ||
      typeof parsed.deviceId !== 'string' ||
      typeof parsed.encPrivHex !== 'string'
    ) {
      return corrupt();
    }
    let encPriv: Uint8Array;
    try {
      encPriv = hexToBytes(parsed.encPrivHex);
    } catch {
      return corrupt();
    }
    if (encPriv.length !== 32) return corrupt();
    // Re-derived rather than stored separately — one fewer field that could
    // drift from the private key it belongs to.
    return { deviceId: parsed.deviceId, encPriv, encPubHex: encPublicKeyHex(encPriv) };
  }

  const deviceId = toHex(randomBytes(32));
  const { privateKey, publicKeyHex } = generateDeviceEncKeypair();
  const identity: DeviceEncIdentity = { deviceId, encPriv: privateKey, encPubHex: publicKeyHex };
  saveDeviceIdentity(path, identity);
  return identity;
}

function saveDeviceIdentity(path: string, identity: DeviceEncIdentity): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const payload: StoredIdentity = {
    version: 1,
    deviceId: identity.deviceId,
    encPrivHex: toHex(identity.encPriv),
  };
  const tmp = join(dir, `.${Date.now()}-${process.pid}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

/** Outcome of trying to read/decrypt a channel message. */
export type DecryptOutcome = { readonly text: string } | 'waiting' | 'error';

/**
 * Channel-key service for one wallet.
 *
 * Owns the in-memory content-key cache and the device identity, and is the
 * single place that talks to the node for enc-key binding, key envelopes and
 * the key vault. Constructed once at startup and threaded into the commands
 * module's `reply`/`decryptChannelText` dependencies.
 */
export class ChannelKeyService {
  // Not readonly — see setClient(). Every encrypted-channel operation
  // below reads `this.#client` fresh at call time (no method caches it
  // across an await), so swapping the reference is enough.
  #client: OgmaraClient;
  readonly #signer: WalletSigner;
  readonly #identity: DeviceEncIdentity;
  readonly #warn: (message: string) => void;
  /** `${channelScopeHex}:${epoch}` → the unwrapped 32-byte channel key. */
  readonly #cache = new Map<string, Uint8Array>();
  /**
   * `#cache` names whose key came from the vault, not from this run's own
   * fetch. The backup never overwrites a different vault entry, so a stale
   * one would otherwise shadow the node-served key forever: on a decrypt
   * failure such a key gets one re-fetch (see `decryptChannelMessage`).
   */
  readonly #fromVault = new Set<string>();
  #vaultBackupPending = false;
  /**
   * A remote vault was read at least once. A later "no vault" answer then
   * means this node has not synced it yet (e.g. after a live node switch),
   * not that none exists — publishing our cache alone would replace the
   * wallet's whole vault network-wide (last write wins).
   */
  #vaultSeen = false;
  /** The latch skip above has been logged once this run. */
  #vaultSkipWarned = false;
  /** A `#backupToVault` call arrived while one was already in flight. */
  #vaultBackupDirty = false;
  /**
   * `scopeHex` → last time a key-envelope fetch was ATTEMPTED for it
   * (whether or not it succeeded). Bounded by the number of distinct
   * channels this bot listens to — never grows with message volume.
   */
  readonly #lastFetchAttempt = new Map<string, number>();
  /** Minimum time between key-envelope fetch attempts for the same channel. */
  static readonly FETCH_COOLDOWN_MS = 15_000;

  constructor(
    client: OgmaraClient,
    signer: WalletSigner,
    identity: DeviceEncIdentity,
    warn: (message: string) => void,
  ) {
    this.#client = client;
    this.#signer = signer;
    this.#identity = identity;
    this.#warn = warn;
  }

  /**
   * Live-apply a `node.url`/`node.network`/`node.timeoutMs` change: swap
   * in the freshly-rebuilt client `OgmaraPublisher.rebuildClient()` just
   * built. Without this, every encrypted-channel operation — including
   * the commands module's encrypted reply path — would keep talking to
   * the OLD node forever after a live node change, since this service
   * held its own separate client reference.
   */
  setClient(client: OgmaraClient): void {
    this.#client = client;
  }

  /** This wallet's stable device id, hex. */
  get deviceId(): string {
    return this.#identity.deviceId;
  }

  /**
   * Publish this device's `DeviceEncBinding` if the node's registry does not
   * already list it — required before ANY other client can wrap a channel
   * key to this bot. Best-effort: a failure here (network hiccup at boot)
   * is logged and does not stop the bot starting, since posting/news still
   * work without it — it just means this run can't receive new keys yet.
   */
  async ensureBinding(walletAddress: string, network: string): Promise<BindingStatus> {
    // Snapshotted once — this method reads the client twice, across two
    // awaits, so a setClient() swap (a live node.url/network change) landing
    // in between must not let the fetch and the publish it's based on go to
    // two different nodes. Same reasoning as OgmaraPublisher.publish().
    const client = this.#client;
    try {
      const existing = await client.getEncKeys(walletAddress);
      const ours = existing.keys.filter(
        (k) =>
          k.device_id.toLowerCase() === this.#identity.deviceId.toLowerCase() &&
          k.enc_pub.toLowerCase() === this.#identity.encPubHex.toLowerCase(),
      );
      if (ours.length > 0) {
        // Listed is not enough: since l2-node 0.142 clients only wrap channel
        // keys to WALLET-SIGNED rows, so a row published before that reads
        // `bound: false` and this bot would never receive a key again.
        for (const row of ours) {
          if ((await verifyEncKeyBinding(row, walletAddress, network)).status === 'bound') return 'bound';
        }
        let supported = false;
        try {
          supported = nodeSupportsSignedBindings(await client.health());
        } catch {
          // Unknown node version: fail closed, no re-bind.
        }
        if (!supported) return 'unbound';
      }

      const envelope = await buildDeviceEncBinding({
        walletAddress,
        encPubHex: this.#identity.encPubHex,
        deviceIdHex: this.#identity.deviceId,
        network,
        walletSign: async (claim: string) =>
          this.#signer.signKleverMessage(new TextEncoder().encode(claim)),
      });
      await client.publishEncKeyEnvelope(walletAddress, envelope);
      return 'published';
    } catch (err) {
      this.#warn(
        '  warning: could not publish this device\'s encryption-key binding ' +
          `(${err instanceof Error ? err.message : String(err)}) — encrypted channels will not ` +
          'work until this succeeds; will retry on next start.',
      );
      return 'failed';
    }
  }

  /**
   * Restore previously-known content keys from the network key-vault.
   *
   * Best-effort, called once at startup after binding. `signKleverMessage`
   * is deterministic for a given claim string on a real Ed25519 key, so this
   * costs nothing to derive fresh every run rather than caching it — unlike
   * a human wallet, there is no popup/UX cost to re-deriving it.
   */
  async restoreFromVault(): Promise<void> {
    try {
      const sig = await this.#signer.signKleverMessage(new TextEncoder().encode(VAULT_SIGN_CLAIM));
      const bk = deriveVaultBackupKey(sig);
      const remote = await this.#client.getKeyVault();
      if (remote === null) return; // nothing published yet — not an error
      const keyring = openKeyVault(bk, remote);
      this.#vaultSeen = true;
      // The vault may carry more than one epoch per channel (e.g. shared
      // with another of this wallet's clients that keeps history for
      // FullHistory channels) — this bot only ever needs the current one.
      // One pass picks the highest epoch per scope (linear in the vault size;
      // a per-scope rescan was quadratic for a large shared vault).
      const latest = new Map<string, { name: string; epoch: number; key: Uint8Array }>();
      for (const [scopedEpoch, key] of Object.entries(keyring.chan)) {
        if (!SLOT_NAME.test(scopedEpoch) || key.length !== 32) continue;
        const [scopeHex, epochStr] = scopedEpoch.split(':') as [string, string];
        const epoch = Number(epochStr);
        const best = latest.get(scopeHex);
        if (best === undefined || epoch > best.epoch) latest.set(scopeHex, { name: scopedEpoch, epoch, key });
      }
      // Called once at startup, before any fetch fills the cache, so there is
      // nothing older to prune here — and no per-scope cache rescan.
      for (const { name, key } of latest.values()) {
        if (this.#cache.has(name)) continue;
        this.#cache.set(name, key);
        this.#fromVault.add(name);
      }
    } catch (err) {
      this.#warn(
        `  warning: could not restore the key vault (${err instanceof Error ? err.message : String(err)}) ` +
          '— channels this bot already had keys for will need a member to re-serve them.',
      );
    }
  }

  /**
   * Merge the current in-memory cache into the remote vault, fetch-then-merge
   * (never a blind overwrite — a naive publish could clobber content keys a
   * concurrent process or an earlier run stored that this cache never
   * re-fetched). Debounced to at most one in-flight backup at a time. A call
   * that arrives while a pass is already running does not just drop — it
   * marks `#vaultBackupDirty` so the in-flight pass immediately starts
   * another one after it finishes, ensuring a key learned mid-pass (which
   * that pass's own `#cache` snapshot may already have missed) still gets a
   * backup pass of its own rather than silently waiting for some unrelated
   * future cache miss to trigger one.
   */
  async #backupToVault(): Promise<void> {
    if (this.#vaultBackupPending) {
      this.#vaultBackupDirty = true;
      return;
    }
    this.#vaultBackupPending = true;
    this.#vaultBackupDirty = false;
    // Snapshotted once — this is a read-merge-write across two client
    // calls; a setClient() swap landing between them must not read the
    // vault from one node and write the merged result to another.
    const client = this.#client;
    try {
      const sig = await this.#signer.signKleverMessage(new TextEncoder().encode(VAULT_SIGN_CLAIM));
      const bk = deriveVaultBackupKey(sig);
      let keyring: VaultKeyring;
      try {
        const remote = await client.getKeyVault();
        if (remote === null && this.#vaultSeen) {
          if (!this.#vaultSkipWarned) {
            this.#vaultSkipWarned = true;
            this.#warn(
              '  warning: this node has no key vault for this wallet although one was read earlier ' +
                '(not synced yet?) — not backing up channel keys rather than replace the whole vault.',
            );
          }
          return;
        }
        keyring = remote === null ? emptyKeyring() : openKeyVault(bk, remote);
        if (remote !== null) this.#vaultSeen = true;
      } catch {
        // Can't safely merge into a vault we can't read — skip this pass
        // rather than risk overwriting content keys we cannot see.
        return;
      }
      for (const [scopedEpoch, key] of this.#cache) {
        // Never overwrite a different key under the same name: in a vault
        // shared with this wallet's other clients that entry may be the
        // user's own key, while ours is merely node-served. Ours stays in
        // memory and can be fetched again; theirs might exist nowhere else.
        const held = keyring.chan[scopedEpoch];
        if (held !== undefined && !bytesEqual(held, key)) continue;
        keyring.chan[scopedEpoch] = key;
      }
      const sealed = sealKeyVault(bk, keyring);
      await client.syncKeyVault(sealed);
      // A vault now exists (we just created it, if the read was "none").
      this.#vaultSeen = true;
    } catch (err) {
      this.#warn(
        `  warning: could not back up channel keys to the key vault (${err instanceof Error ? err.message : String(err)})`,
      );
    } finally {
      this.#vaultBackupPending = false;
      if (this.#vaultBackupDirty) void this.#backupToVault();
    }
  }

  /** Highest cached epoch key for `channelId`'s scope, or `null`. */
  #cachedLatest(scopeHex: string): { key: Uint8Array; epoch: number } | null {
    let best: { key: Uint8Array; epoch: number } | null = null;
    for (const [k, key] of this.#cache) {
      const [hex, epochStr] = k.split(':');
      if (hex !== scopeHex) continue;
      const epoch = Number(epochStr);
      if (best === null || epoch > best.epoch) best = { key, epoch };
    }
    return best;
  }

  /**
   * Drop every cached epoch for `scopeHex` older than `keepEpoch`. Bounds
   * `#cache` (and, through it, the vault) to at most one live epoch per
   * channel — this bot only ever needs the CURRENT epoch to reply, and
   * `decryptChannelMessage` re-fetches on demand for a specific epoch of an
   * incoming message, so nothing here relies on old epochs staying cached.
   */
  #pruneOlderEpochs(scopeHex: string, keepEpoch: number): void {
    for (const k of this.#cache.keys()) {
      const [hex, epochStr] = k.split(':');
      if (hex === scopeHex && Number(epochStr) < keepEpoch) {
        this.#cache.delete(k);
        this.#fromVault.delete(k);
      }
    }
  }

  /**
   * Resolve the channel key for `epoch`, cache-first. On a cache miss,
   * fetches and unwraps this wallet's per-device envelope; a 404 means no
   * key has been delivered yet.
   *
   * Fetch attempts are throttled PER CHANNEL SCOPE, independent of the
   * requested epoch: `key_epoch` rides in on an incoming message's payload
   * and is fully attacker-controlled (any wallet in the channel can send
   * any value), so without this, a burst of messages each claiming a
   * different, never-real epoch would force a fresh network round trip per
   * message, for every channel the bot listens to. Real key delivery is not
   * time-critical (rotation happens on a member removal, not a hot path),
   * so a channel-wide cooldown between fetch attempts bounds this to a
   * constant rate no matter how many distinct epoch values arrive.
   */
  async #resolveKey(
    channelId: number,
    epoch: number,
  ): Promise<{ key: Uint8Array; epoch: number } | 'missing'> {
    // `epoch` comes from an incoming message's payload: attacker-controlled.
    if (!Number.isSafeInteger(epoch) || epoch < 0) return 'missing';
    const scope = computeChannelScope(channelId);
    const scopeHex = toHex(scope);

    const cached = this.#cache.get(`${scopeHex}:${epoch}`);
    if (cached !== undefined) return { key: cached, epoch };

    const key = await this.#fetchKey(scope, scopeHex, epoch);
    if (key === 'missing') return 'missing';
    this.#storeFetched(scopeHex, epoch, key);
    return { key, epoch };
  }

  /** Cache a key this run fetched itself, drop older epochs, back it up. */
  #storeFetched(scopeHex: string, epoch: number, key: Uint8Array): void {
    const name = `${scopeHex}:${epoch}`;
    this.#cache.set(name, key);
    this.#fromVault.delete(name);
    this.#pruneOlderEpochs(scopeHex, epoch);
    void this.#backupToVault();
  }

  /**
   * Fetch and unwrap this device's envelope for exactly `epoch`, under the
   * per-channel fetch cooldown (see {@link ChannelKeyService.#resolveKey}).
   * Caches nothing. A 404 is `'missing'`; other fetch errors throw.
   */
  async #fetchKey(scope: Uint8Array, scopeHex: string, epoch: number): Promise<Uint8Array | 'missing'> {
    const lastAttempt = this.#lastFetchAttempt.get(scopeHex) ?? 0;
    if (Date.now() - lastAttempt < ChannelKeyService.FETCH_COOLDOWN_MS) return 'missing';
    this.#lastFetchAttempt.set(scopeHex, Date.now());

    let resp;
    try {
      resp = await this.#client.getKeyEnvelope(scopeHex, this.#identity.deviceId, '', epoch);
    } catch (err) {
      if (httpStatusFromError(err) === 404) return 'missing';
      throw err;
    }
    if (resp.envelope === null || resp.epoch === null) return 'missing';
    // The node must answer for the epoch we asked about: one labelling a key
    // with a far higher epoch would otherwise prune the real current key and
    // make every reply go out under a key of its choosing.
    if (!acceptFetchedEnvelope(epoch, resp.epoch)) return 'missing';

    const wrapped: WrappedKey = {
      ephPub: hexToBytes(resp.envelope.eph_pub),
      nonce: hexToBytes(resp.envelope.nonce),
      wrapped: hexToBytes(resp.envelope.wrapped),
    };
    return unwrapConvKey(wrapped, this.#identity.encPriv, scope);
  }

  /**
   * Decrypt one channel message. `'waiting'` means no key has been delivered
   * for this epoch yet — the only recovery is another member's client
   * serving it (spec §8.1.1); `'error'` means a key exists but decryption
   * failed (wrong/rotated epoch key, or a corrupt frame).
   */
  async decryptChannelMessage(
    channelId: number,
    encContent: Uint8Array,
    encNonce: Uint8Array,
    keyEpoch: number,
  ): Promise<DecryptOutcome> {
    const resolved = await this.#resolveKey(channelId, keyEpoch);
    if (resolved === 'missing') return 'waiting';
    const scope = computeChannelScope(channelId);
    try {
      const pt = decryptDmContent(resolved.key, scope, keyEpoch, encContent, encNonce);
      return { text: pt.text };
    } catch {
      // fall through
    }
    // A key restored from the vault may be stale (another client's entry
    // under the same name). Ask the node once, under the fetch cooldown, and
    // switch only if ITS key opens this message — a junk frame alone must not
    // evict a good vault key that the node may no longer hold.
    const scopeHex = toHex(scope);
    if (!this.#fromVault.has(`${scopeHex}:${keyEpoch}`)) return 'error';
    let fetched: Uint8Array | 'missing';
    try {
      fetched = await this.#fetchKey(scope, scopeHex, keyEpoch);
    } catch {
      return 'error';
    }
    if (fetched === 'missing' || bytesEqual(fetched, resolved.key)) return 'error';
    try {
      const pt = decryptDmContent(fetched, scope, keyEpoch, encContent, encNonce);
      this.#storeFetched(scopeHex, keyEpoch, fetched);
      return { text: pt.text };
    } catch {
      return 'error';
    }
  }

  /**
   * Build a signed, encrypted `ChatMessage` envelope for `channelId`, using
   * whatever key this wallet already has CACHED — deliberately never a fresh
   * key-envelope fetch. Every reply this module sends is in response to a
   * command it just decrypted in that same channel (see
   * `decryptChannelMessage`), which necessarily already resolved and cached
   * that channel's current key; a plaintext channel never populates the
   * cache at all. So a cache miss here means "this reply is not going into
   * an encrypted channel", not "the key hasn't arrived yet" — the caller
   * falls back to a plain `sendMessage` in that case, which is what makes
   * every existing `bot.channels` reply cost zero extra network round trips.
   *
   * The channel's `key_epoch_floor` (spec §8.1.2) IS fetched fresh every
   * time, though, and checked before sending: it is "the only
   * confidentiality boundary in the group case" — a member removal raises
   * it, and a client must never encrypt new content under an epoch below
   * it, since a just-removed member still holds every key below the floor.
   * A cached epoch can go stale between one reply and the next (a kick/ban
   * can happen at any time, independent of when this bot last decrypted
   * anything), so this cannot be inferred from the cache and must be
   * re-verified on every send. A network hiccup while checking is treated
   * as "cannot verify" and refuses to send — never as "floor is 0".
   */
  async encryptedReplyEnvelope(
    channelId: number,
    text: string,
    mentions: string[],
    buttons?: ButtonRow[],
  ): Promise<Uint8Array | null> {
    const scopeHex = toHex(computeChannelScope(channelId));
    const resolved = this.#cachedLatest(scopeHex);
    if (resolved === null) return null;

    let floor: number;
    try {
      const { channel } = await this.#client.getChannel(channelId);
      floor = channel.key_epoch_floor ?? 0;
    } catch (err) {
      this.#warn(
        `  warning: could not verify channel ${channelId}'s key-epoch floor before replying ` +
          `(${err instanceof Error ? err.message : String(err)}) — not sending this reply.`,
      );
      return null;
    }
    if (resolved.epoch < floor) {
      // The cached key is for an epoch a removal has since rotated past.
      // Drop it so the next decrypt attempt re-fetches rather than reusing
      // a key the node will never again consider current.
      this.#cache.delete(`${scopeHex}:${resolved.epoch}`);
      this.#fromVault.delete(`${scopeHex}:${resolved.epoch}`);
      this.#warn(
        `  warning: channel ${channelId}'s key rotated past this bot's cached epoch ` +
          `(${resolved.epoch} < floor ${floor}) — not replying until a member serves the new key.`,
      );
      return null;
    }

    return buildEncryptedChannelMessage(this.#signer, {
      channelId,
      convKey: resolved.key,
      epoch: resolved.epoch,
      text,
      mentions,
      // See `encryptedEditEnvelope` below for why this is spread rather
      // than passed directly under `exactOptionalPropertyTypes`.
      ...(buttons !== undefined && { buttons }),
    });
  }

  /**
   * Build a signed, encrypted `ChatEdit` envelope against a message THIS
   * wallet previously posted in `channelId` (e.g. an in-place button-row
   * update — protocol §3.7's "button lifecycle mechanism", l2-node
   * 0.133.0+). Same cache-only / floor-checked shape as
   * {@link encryptedReplyEnvelope} — see its doc comment for why a cache
   * miss means "not an encrypted channel" rather than "key not arrived
   * yet", and why the epoch floor is re-checked fresh on every call rather
   * than trusted from the cache.
   *
   * The node independently enforces that only the ORIGINAL author may edit
   * a message and that an encrypted edit's shape must match its target's —
   * this method does not (and cannot, without an extra fetch) verify
   * `msgId` actually belongs to this wallet; an edit attempt against a
   * message this wallet never posted simply comes back rejected, which the
   * caller treats like any other failed send.
   */
  async encryptedEditEnvelope(
    channelId: number,
    msgId: string,
    text: string,
    buttons?: ButtonRow[],
  ): Promise<Uint8Array | null> {
    const scopeHex = toHex(computeChannelScope(channelId));
    const resolved = this.#cachedLatest(scopeHex);
    if (resolved === null) return null;

    let floor: number;
    try {
      const { channel } = await this.#client.getChannel(channelId);
      floor = channel.key_epoch_floor ?? 0;
    } catch (err) {
      this.#warn(
        `  warning: could not verify channel ${channelId}'s key-epoch floor before editing ` +
          `(${err instanceof Error ? err.message : String(err)}) — not sending this edit.`,
      );
      return null;
    }
    if (resolved.epoch < floor) {
      this.#cache.delete(`${scopeHex}:${resolved.epoch}`);
      this.#fromVault.delete(`${scopeHex}:${resolved.epoch}`);
      this.#warn(
        `  warning: channel ${channelId}'s key rotated past this bot's cached epoch ` +
          `(${resolved.epoch} < floor ${floor}) — not editing until a member serves the new key.`,
      );
      return null;
    }

    return buildEncryptedChannelEdit(this.#signer, {
      channelId,
      msgId,
      convKey: resolved.key,
      epoch: resolved.epoch,
      text,
      // Spread rather than `buttons` directly: under `exactOptionalPropertyTypes`,
      // passing `buttons: undefined` is NOT the same as omitting the key, and
      // omitting it is what `buildEncryptedChannelEdit` relies on to mean "leave
      // the button row unchanged" (vs. `[]`, which clears it).
      ...(buttons !== undefined && { buttons }),
    });
  }
}
