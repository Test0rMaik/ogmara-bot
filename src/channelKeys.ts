/**
 * Channel-key handling — device encryption identity, key fetch/verify/decrypt,
 * encrypted replies, and network key-vault backup/restore (protocol §2.4,
 * §2.5, §2.5.1, §8).
 *
 * This bot is a pure key CONSUMER, never an establisher: it never creates a
 * channel's first epoch, never rotates one, and never "covers" a newly
 * joined member. It binds its own device identity, waits for an
 * already-a-member client to wrap the current epoch key to it (spec §8.1.1),
 * and once it holds a key, decrypts incoming commands and encrypts replies.
 *
 * 0.42.0 (post-quantum plan Phase 5):
 * - **Post-quantum device key.** The identity file (v2) adds an X-Wing seed;
 *   the binding is v2 (`kem_pub`) when the node lists `pq_kem_v1`, so members
 *   wrap channel keys to this device hybrid. Unwrapping dispatches on
 *   `wrap_alg` (classic stays readable forever).
 * - **Verified keys only.** Every node-served wrap carrying a key commitment
 *   goes through `verifyChannelKeyWrap` (signed 0x61, bound to this channel,
 *   wallet and device, author a verified member, commitment matches the
 *   unwrapped key) — the node is no longer trusted with the key it serves.
 *   Keys live in the SDK `ChannelKeyring` (the shared cross-client rules:
 *   alternates kept, caps against node floods, alias names, export tokens).
 * - **Replies only under the node's newest FINAL winner** that this bot
 *   verified (never under a key that can still be superseded, never under a
 *   commitment-less legacy epoch).
 * - **Key vault v2** through the shared engine (`keyVaultV2Core.ts`, same as
 *   web/desktop/mobile): restored before v1 and published (read back) before
 *   v1. The bot never MINTS a v2 vault: it has no UI for the explicit
 *   "create" action, and an unconfirmed 404 must not create one (D34). It
 *   adopts and maintains one another client of this wallet created.
 * - **Persisted safety state** (`channel-keys-state.json` next to the
 *   identity): the v1/v2 "vault seen" markers (a later 404 never leads to a
 *   cache-only publish over a vault this wallet has), the re-bind backoff
 *   (1 h → 4 h → 24 h; a crash-looping bot no longer spends the wallet's
 *   10/h DeviceEnc budget once per start), and the creators pinned for
 *   private channels (trust on first use, like the other clients).
 *
 * The only local secrets are the device X25519 key and X-Wing seed (never
 * the wallet key, never a content key), 0600 + atomic write. Content keys
 * live in memory and in the wallet-signature-sealed network vault.
 */

import { createHash, randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  ChannelKeyring,
  ChannelKeyringError,
  FEATURE_KEY_VAULT_V2,
  FEATURE_PQ_KEM_V1,
  KeyScopeKind,
  MemberProofCache,
  acceptFetchedEnvelope,
  addressToPubkey,
  buildDeviceEncBinding,
  buildEncryptedChannelEdit,
  buildEncryptedChannelMessage,
  computeChannelScope,
  decryptDmContent,
  deriveVaultKeksFromSig,
  emptyKeyring,
  encPublicKeyHex,
  filterVerifiedMembers,
  generateDeviceEncKeypair,
  kemPublicKeyHex,
  nodeSupports,
  pqActivationMatches,
  openKeyVault,
  sealKeyVault,
  unwrapKeyForDevice,
  verifyChannelKeyWrap,
  verifyEncKeyBinding,
  verifyEncKeyKem,
  xwingRandomSeed,
  pqKemActivationMs,
  pqRequiredAt,
  VAULT_SIGN_CLAIM,
  type ButtonRow,
  type Health,
  type KeyEnvelopeRecord,
  type OgmaraClient,
  type VaultKeyring,
  type WalletSigner,
} from '@ogmara/sdk';
import { createV2Engine, type V2Engine } from './keyVaultV2Core.js';
import { stampAccount, type V1RestoreClass } from './keyVaultContract.js';
import { httpStatusFromError } from './ogmara.js';

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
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

/**
 * The machine-readable code of a node refusal (`400 {"error": "<code>"}`,
 * surfaced by the SDK as `API error (400): {...}`), or null.
 */
function nodeErrorCode(e: unknown): string | null {
  const msg = (e as Error)?.message;
  if (typeof msg !== 'string') return null;
  const m = /^API error \(400\): \{\s*"error"\s*:\s*"([a-z0-9_]{1,64})"/.exec(msg);
  return m ? m[1]! : null;
}

/** The l2-node's `PRIVATE_CHANNEL_ID_FLOOR`: ids at or above it are private-range channels. */
const PRIVATE_CHANNEL_ID_FLOOR = 2 ** 32;
const isPrivateRangeId = (id: number): boolean => Number.isSafeInteger(id) && id >= PRIVATE_CHANNEL_ID_FLOOR;
/** How far above the node's highest epoch a key that is not ours may be held (SDK `maxEpoch`). */
const EPOCH_MARGIN = 256;
/** Re-bind backoff after a publish whose row still does not verify (web `REBIND_BACKOFF_MS`). */
const REBIND_BACKOFF_MS: readonly number[] = [3_600_000, 4 * 3_600_000, 24 * 3_600_000];
/** Private channels whose creator this bot keeps pinned (a memory and file bound). */
const MAX_PINNED_CREATORS = 4096;

/**
 * Outcome of {@link ChannelKeyService.ensureBinding}. `'unbound'`: the row is
 * listed but not wallet-signed, and the node predates signed bindings, so no
 * re-bind was attempted. `'postponed'`: a re-bind is due but the persisted
 * backoff (or a rate limit) says not yet.
 */
export type BindingStatus = 'bound' | 'published' | 'unbound' | 'postponed' | 'failed';

/**
 * Whether the node stores and serves wallet-signed enc-key bindings
 * (l2-node 0.142.0+; 0.143.0 advertises `key_commitment_v1`). Unknown →
 * false (no re-bind). Same rule as web's `nodeSupportsSignedBindings`.
 */
function nodeSupportsSignedBindings(health: { version?: unknown; features?: unknown }): boolean {
  if (Array.isArray(health.features) && health.features.includes('key_commitment_v1')) return true;
  if (typeof health.version !== 'string') return false;
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(health.version);
  if (!m) return false;
  return Number(m[1]) > 0 || Number(m[2]) >= 142;
}

// --- Device identity -------------------------------------------------------------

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
  /** 32-byte X-Wing seed (post-quantum KEM key, 0.42.0). Never transmitted. */
  readonly kemSeed: Uint8Array;
  /** Hex of the matching X-Wing public key (1216 bytes). */
  readonly kemPubHex: string;
}

interface StoredIdentityV2 {
  version: 2;
  /** The wallet this device identity belongs to (one identity per account). */
  wallet: string;
  deviceId: string;
  encPrivHex: string;
  kemSeedHex: string;
}

/**
 * Load this wallet's device encryption identity from `path`, creating one on
 * first run. A version-1 file (no KEM seed, ogmara-bot ≤ 0.41) gets a fresh
 * X-Wing seed and is rewritten as version 2 — the device id and X25519 key
 * are KEPT, so every key already wrapped to this device stays readable.
 *
 * Every write goes to a temp file that is read back and verified before it
 * atomically replaces `path` (`0o600`): a torn write must never lose the
 * identity. A corrupt file is NOT treated as "generate a new identity" —
 * that would orphan every key already wrapped to the old one — so this fails
 * loudly instead and lets the operator decide.
 */
export function loadOrCreateDeviceIdentity(path: string, wallet: string): DeviceEncIdentity {
  let raw: string | undefined;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    // ONLY a missing file means "first run". Any other read error (EACCES
    // after a root-run, EIO, …) must never lead to a new identity renamed
    // over an existing one (security audit W2).
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw new DeviceIdentityError(
        `device encryption identity at "${path}" could not be read ` +
          `(${(err as Error)?.message ?? String(err)}) — refusing to create a new one over it.`,
      );
    }
    raw = undefined;
  }

  if (raw === undefined) {
    const deviceId = toHex(randomBytes(32));
    const { privateKey } = generateDeviceEncKeypair();
    const identity = identityOf(deviceId, privateKey, kemSeedFor(path, wallet, deviceId, privateKey));
    saveDeviceIdentity(path, wallet, identity);
    return identity;
  }

  const corrupt = (): never => {
    throw new DeviceIdentityError(
      `device encryption identity at "${path}" is corrupt or has an unexpected shape — ` +
        'refusing to overwrite it with a new identity (that would orphan every channel key ' +
        'already wrapped to the old one). Restore it from backup, or delete it deliberately ' +
        'to accept starting fresh.',
    );
  };
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return corrupt();
  }
  if (
    (parsed.version !== 1 && parsed.version !== 2) ||
    typeof parsed.deviceId !== 'string' ||
    !/^[0-9a-f]{64}$/.test(parsed.deviceId) ||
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

  if (parsed.version === 1) {
    // Upgrade in place: same device id and X25519 key, plus the KEM seed —
    // the one kept in the `.kem` sidecar when this exact key was upgraded
    // before (a rollback to 0.41 and back must not mint a second seed for the
    // same enc_pub: security audit W1), else a new one. The v1 file is kept as
    // `<path>.v1.bak`: ogmara-bot ≤ 0.41 refuses a version-2 file.
    keepBackupAndWrite(`${path}.v1.bak`, raw);
    const identity = identityOf(parsed.deviceId, encPriv, kemSeedFor(path, wallet, parsed.deviceId, encPriv));
    saveDeviceIdentity(path, wallet, identity);
    return identity;
  }
  if (typeof parsed.kemSeedHex !== 'string' || typeof parsed.wallet !== 'string') return corrupt();
  if (parsed.wallet !== wallet) {
    // One device identity (and KEM seed) per account (protocol §2.4): binding
    // it for a second wallet would link both wallets publicly (audit W4).
    throw new DeviceIdentityError(
      `device encryption identity at "${path}" belongs to wallet ${parsed.wallet}, not ${wallet} — ` +
        'use a separate storage.deviceEncPath per wallet.',
    );
  }
  let kemSeed: Uint8Array;
  try {
    kemSeed = hexToBytes(parsed.kemSeedHex);
  } catch {
    return corrupt();
  }
  if (kemSeed.length !== 32) return corrupt();
  const identity = identityOf(parsed.deviceId, encPriv, kemSeed);
  ensureKemSidecar(path, wallet, identity);
  return identity;
}

interface KemSidecar {
  wallet: string;
  deviceId: string;
  encPubHex: string;
  kemSeedHex: string;
}

/**
 * The KEM seed for this exact (wallet, device id, enc key): the one in the
 * `<path>.kem` sidecar when it matches, else a new one written there FIRST
 * (verified) — so the seed bound for an enc_pub survives a rollback of the
 * identity file to version 1. An unreadable sidecar stops the start.
 */
function kemSeedFor(path: string, wallet: string, deviceId: string, encPriv: Uint8Array): Uint8Array {
  const encPubHex = encPublicKeyHex(encPriv);
  const side = readKemSidecar(path);
  if (side && sidecarIs(side, wallet, deviceId, encPubHex)) return hexToBytes(side.kemSeedHex);
  if (side && side.deviceId === deviceId && side.encPubHex === encPubHex && side.wallet !== wallet) {
    // This exact device key was bound for another wallet: binding it again
    // would link both wallets publicly (one identity per account, §2.4).
    throw new DeviceIdentityError(
      `this device key was used for wallet ${side.wallet}, not ${wallet} (see "${path}.kem"). ` +
        `Run it under ${side.wallet} again, or give ${wallet} its own storage.deviceEncPath. ` +
        `Do NOT delete or move "${path}.kem": it holds the post-quantum seed ${side.wallet} needs.`,
    );
  }
  // A seed kept for exactly this device key while another identity was in use.
  const kept = findKeptSidecar(path, wallet, deviceId, encPubHex);
  if (kept) {
    if (side) keepSidecarAside(path, side);
    writeKemSidecar(path, kept);
    return hexToBytes(kept.kemSeedHex);
  }
  if (side) keepSidecarAside(path, side);
  const seed = xwingRandomSeed();
  writeKemSidecar(path, { wallet, deviceId, encPubHex, kemSeedHex: toHex(seed) });
  return seed;
}

/**
 * Keep the sidecar in step with a version-2 identity. A `.kem` for any other
 * device key — or a different seed for this one — is kept aside first, never
 * overwritten (re-audit W1: a seed dropped here was re-minted on a later
 * rollback, stranding every hybrid wrap to the first one).
 */
function ensureKemSidecar(path: string, wallet: string, id: DeviceEncIdentity): void {
  const side = readKemSidecar(path);
  const seedHex = toHex(id.kemSeed);
  if (side && sidecarIs(side, wallet, id.deviceId, id.encPubHex) && side.kemSeedHex === seedHex) return;
  if (side) keepSidecarAside(path, side);
  writeKemSidecar(path, { wallet, deviceId: id.deviceId, encPubHex: id.encPubHex, kemSeedHex: seedHex });
}

const sidecarIs = (s: KemSidecar, wallet: string, deviceId: string, encPubHex: string): boolean =>
  s.wallet === wallet && s.deviceId === deviceId && s.encPubHex === encPubHex;

const fingerprint = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 16);
const cleanName = (x: string): string => x.replace(/[^0-9A-Za-z]/g, '').slice(0, 96);

/** Prefix of every kept seed for (wallet, device, enc key); the seed's fingerprint completes the name. */
function keptSidecarPrefix(path: string, wallet: string, deviceId: string, encPubHex: string): string {
  return `${basename(path)}.kem.${cleanName(wallet)}.${cleanName(deviceId)}.${cleanName(encPubHex).slice(0, 16)}.`;
}

/**
 * Keep `side` under a name unique to its (wallet, device, enc key, SEED) —
 * so a kept seed is never overwritten by a different one (re-audit round 3
 * W2); writing the same seed again is a no-op.
 */
function keepSidecarAside(path: string, side: KemSidecar): void {
  const file = join(dirname(path), `${keptSidecarPrefix(path, side.wallet, side.deviceId, side.encPubHex)}${fingerprint(side.kemSeedHex)}`);
  const existing = readKemSidecarAt(file);
  if (existing && sidecarIs(existing, side.wallet, side.deviceId, side.encPubHex) && existing.kemSeedHex === side.kemSeedHex) return;
  writeVerified(file, `${JSON.stringify(side, null, 2)}\n`, 'previous device KEM seed');
}

/**
 * The seed kept for exactly (wallet, device, enc key), or null. More than one
 * (only possible by copying identity files between data directories) reads
 * the first in name order — and none is ever deleted.
 */
function findKeptSidecar(path: string, wallet: string, deviceId: string, encPubHex: string): KemSidecar | null {
  const prefix = keptSidecarPrefix(path, wallet, deviceId, encPubHex);
  let names: string[];
  try {
    names = readdirSync(dirname(path)).filter((n) => n.startsWith(prefix)).sort();
  } catch (err) {
    // A directory that does not exist yet (first run) holds no kept seeds.
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw new DeviceIdentityError(`could not list "${dirname(path)}" for kept KEM seeds (${(err as Error)?.message ?? String(err)})`);
  }
  for (const n of names) {
    const kept = readKemSidecarAt(join(dirname(path), n));
    if (kept && sidecarIs(kept, wallet, deviceId, encPubHex)) return kept;
  }
  return null;
}

/** Write `text` to `file`; a DIFFERENT existing content is first kept under its own fingerprint (never lost). */
function keepBackupAndWrite(file: string, text: string): void {
  let existing: string | null = null;
  try {
    existing = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw new DeviceIdentityError(`"${file}" could not be read (${(err as Error)?.message ?? String(err)}) — not replacing it.`);
    }
  }
  if (existing === text) return;
  if (existing !== null) writeVerified(`${file}.${fingerprint(existing)}`, existing, 'previous device identity backup');
  writeVerified(file, text, 'device identity backup');
}

function readKemSidecar(path: string): KemSidecar | null {
  return readKemSidecarAt(`${path}.kem`);
}

function readKemSidecarAt(file: string): KemSidecar | null {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw new DeviceIdentityError(`the KEM seed file "${file}" could not be read — refusing to mint a new seed.`);
  }
  try {
    const v = JSON.parse(raw) as Partial<KemSidecar>;
    if (
      typeof v.wallet === 'string' && typeof v.deviceId === 'string' &&
      typeof v.encPubHex === 'string' && typeof v.kemSeedHex === 'string' && /^[0-9a-f]{64}$/.test(v.kemSeedHex)
    ) {
      return { wallet: v.wallet, deviceId: v.deviceId, encPubHex: v.encPubHex, kemSeedHex: v.kemSeedHex };
    }
  } catch {
    // fall through
  }
  throw new DeviceIdentityError(`the KEM seed file "${file}" is corrupt — refusing to mint a new seed over it.`);
}

function writeKemSidecar(path: string, side: KemSidecar): void {
  writeVerified(`${path}.kem`, `${JSON.stringify(side, null, 2)}\n`, 'device KEM seed');
}

/** Public keys are re-derived rather than stored: nothing that could drift from its secret. */
function identityOf(deviceId: string, encPriv: Uint8Array, kemSeed: Uint8Array): DeviceEncIdentity {
  return {
    deviceId,
    encPriv,
    encPubHex: encPublicKeyHex(encPriv),
    kemSeed,
    kemPubHex: kemPublicKeyHex(kemSeed).toLowerCase(),
  };
}

function saveDeviceIdentity(path: string, wallet: string, identity: DeviceEncIdentity): void {
  const payload: StoredIdentityV2 = {
    version: 2,
    wallet,
    deviceId: identity.deviceId,
    encPrivHex: toHex(identity.encPriv),
    kemSeedHex: toHex(identity.kemSeed),
  };
  writeVerified(path, `${JSON.stringify(payload, null, 2)}\n`, 'device encryption identity');
}

/** Atomic `0o600` write: temp file, read back and compared, then renamed over `path`. */
/** Exported for tests only (the cleanup path needs a rename failure no loader path can produce). */
export function writeVerified(path: string, text: string, what: string): void {
  const dir = dirname(path);
  const tmp = join(dir, `.${Date.now()}-${process.pid}-${toHex(randomBytes(4))}.tmp`);
  try {
    mkdirSync(dir, { recursive: true });
    const fd = openSync(tmp, 'w', 0o600);
    try {
      writeSync(fd, text);
      fsyncSync(fd); // on disk before it can replace the original
    } finally {
      closeSync(fd);
    }
    if (readFileSync(tmp, 'utf8') !== text) throw new DeviceIdentityError(`${what}: the written file did not read back`);
    renameSync(tmp, path);
  } catch (err) {
    // Never leave a stray copy of a secret behind; report it as an identity
    // problem (a clean refusal at startup, not a stack trace).
    rmSync(tmp, { force: true });
    if (err instanceof DeviceIdentityError) throw err;
    throw new DeviceIdentityError(`${what}: could not write "${path}" (${(err as Error)?.message ?? String(err)})`);
  }
  try {
    const dfd = openSync(dir, 'r');
    try {
      fsyncSync(dfd); // the rename itself survives a crash
    } finally {
      closeSync(dfd);
    }
  } catch {
    // Not every platform can fsync a directory; the file itself is synced.
  }
}

// --- Persisted safety state ---------------------------------------------------

interface ChannelKeysState {
  version: 1;
  /** In memory only: the file exists but could not be read — never overwrite it this run. */
  readOnly?: boolean;
  /** A v1 vault of this wallet was opened or published from this bot (a later 404 = not synced, never "empty"). */
  vaultSeen: boolean;
  /** The same for vault v2. */
  v2Seen: boolean;
  /** The recovery slot id (hex) the engine tracks for this wallet; the bot never creates one. */
  v2Recovery: string | null;
  /** Re-bind backoff of the binding last published. */
  rebind: { key: string; attempts: number; nextAt: number } | null;
  /** Private channel id → its creator, pinned on first verified use. */
  creators: Record<string, string>;
  /**
   * Channels the node's record once confirmed encrypted (a channel never turns
   * encryption off): a later node that lags or lies about the record can't
   * make the bot reply in plaintext there after a restart.
   */
  encryptedChannels: number[];
}

/** Bound of the persisted encrypted-channel list. */
const MAX_REMEMBERED_ENCRYPTED = 4096;

/**
 * The state file next to the identity file, per configured network and wallet
 * (markers, backoff and creator pins belong to one account on one network).
 */
export function channelKeysStatePath(deviceEncPath: string, network: string, wallet: string): string {
  const net = /^[a-z0-9-]{1,32}$/.test(network) ? network : 'unknown';
  return join(dirname(deviceEncPath), `channel-keys-state.${net}.${wallet}.json`);
}

/**
 * Load the state. Missing = a fresh install (nothing seen). Unreadable or
 * corrupt = "seen" for both vaults (fail safe: a 404 then blocks a publish
 * instead of starting an empty vault over a real one) and no pins.
 */
function loadState(path: string, warn: (m: string) => void): ChannelKeysState {
  const fresh: ChannelKeysState = {
    version: 1, vaultSeen: false, v2Seen: false, v2Recovery: null, rebind: null, creators: {}, encryptedChannels: [],
  };
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return fresh;
    warn(
      `  warning: could not read ${path} — treating both key vaults as already seen; ` +
        'it is not overwritten this run (its creator pins and backoff stay on disk).',
    );
    return { ...fresh, vaultSeen: true, v2Seen: true, readOnly: true };
  }
  try {
    const v = JSON.parse(raw) as Partial<ChannelKeysState>;
    const creators: Record<string, string> = {};
    if (v.creators && typeof v.creators === 'object') {
      for (const [k, w] of Object.entries(v.creators)) {
        if (/^\d{1,20}$/.test(k) && typeof w === 'string' && /^klv1[0-9a-z]{20,80}$/.test(w)) creators[k] = w;
      }
    }
    const r = v.rebind;
    return {
      version: 1,
      vaultSeen: v.vaultSeen !== false,
      v2Seen: v.v2Seen !== false,
      v2Recovery: typeof v.v2Recovery === 'string' && /^[0-9a-f]{1,128}$/.test(v.v2Recovery) ? v.v2Recovery : null,
      rebind:
        r && typeof r.key === 'string' && Number.isSafeInteger(r.attempts) && Number.isFinite(r.nextAt)
          ? { key: r.key, attempts: r.attempts, nextAt: r.nextAt }
          : null,
      creators,
      encryptedChannels: Array.isArray(v.encryptedChannels)
        ? v.encryptedChannels.filter((n) => Number.isSafeInteger(n) && n > 0).slice(0, MAX_REMEMBERED_ENCRYPTED)
        : [],
    };
  } catch {
    warn(
      `  warning: ${path} is corrupt (kept as ${path}.corrupt) — treating both key vaults as already seen, ` +
        're-pinning private channel creators; the remembered encrypted channels are lost (the node\'s record decides again).',
    );
    try {
      renameSync(path, `${path}.corrupt`);
    } catch {
      // best-effort: the next save replaces it
    }
    return { ...fresh, vaultSeen: true, v2Seen: true };
  }
}

/**
 * Thrown by {@link ChannelKeyService.encryptedReplyEnvelope} /
 * {@link ChannelKeyService.encryptedEditEnvelope} when the channel IS
 * encrypted for this bot but no key may be used right now (not final yet,
 * below the floor, unverifiable, legacy). The send must be dropped — never
 * retried as plaintext, which would leak the reply into an encrypted channel.
 */
export class EncryptedSendRefusedError extends Error {
  override readonly name = 'EncryptedSendRefusedError';
}

/** Outcome of trying to read/decrypt a channel message. */
export type DecryptOutcome = { readonly text: string } | 'waiting' | 'error';

/** Construction options of {@link ChannelKeyService}. */
export interface ChannelKeyServiceOptions {
  /** The CONFIGURED network (`node.network`): bindings, wrap verification and the vault claim bind to it. */
  network: string;
  /** Where the persisted safety state lives (see {@link channelKeysStatePath}). */
  statePath: string;
}

/**
 * Channel-key service for one wallet.
 *
 * Owns the keyring and the device identity, and is the single place that
 * talks to the node for enc-key binding, key envelopes and the key vaults.
 */
export class ChannelKeyService {
  // Not readonly — see setClient(). Every operation reads `this.#client`
  // fresh (or snapshots it once per operation).
  #client: OgmaraClient;
  readonly #signer: WalletSigner;
  readonly #identity: DeviceEncIdentity;
  readonly #warn: (message: string) => void;
  readonly #network: string;
  readonly #statePath: string;
  readonly #state: ChannelKeysState;
  readonly #keyring = new ChannelKeyring();
  /** DM keys other clients of this wallet keep in the vaults: carried over unchanged on every seal. */
  #conv: Record<string, Uint8Array> = {};
  readonly #proofCache = new MemberProofCache();
  /** Channel id → node's highest epoch, with when it was read. */
  readonly #nodeHighest = new Map<number, { epoch: number; at: number }>();
  /** v1 vault state of this run: a vault we must not publish over (unreadable / missing). */
  #v1Blocked = false;
  #vaultKeysMemo: Promise<{ v1Bk: Uint8Array; v2SigKek: Uint8Array }> | null = null;
  readonly #v2: V2Engine;
  #v2BlockedWarned = false;
  #vaultBackupPending = false;
  #vaultBackupDirty = false;
  #vaultSkipWarned = false;
  /**
   * `scopeHex` → last time a key-envelope fetch was ATTEMPTED for it.
   * Bounded by the number of distinct channels this bot listens to.
   */
  readonly #lastFetchAttempt = new Map<string, number>();
  /** `scopeHex` → fetch times in the current budget window. */
  readonly #scopeFetches = new Map<string, number[]>();
  /** Minimum time between key-envelope fetch attempts for the same channel EPOCH. */
  static readonly FETCH_COOLDOWN_MS = 15_000;
  /** Message-driven fetches per channel per {@link ChannelKeyService.FETCH_WINDOW_MS} (the node's newest epoch is exempt). */
  static readonly FETCHES_PER_WINDOW = 4;
  /** Cooldown of the node's newest epoch (outside the budget). */
  static readonly NEWEST_COOLDOWN_MS = 20_000;
  static readonly FETCH_WINDOW_MS = 60_000;

  /** Spend one message-driven fetch for (scope, epoch), or false when its cooldown / the channel budget says no. */
  #takeFetchBudget(scopeHex: string, epoch: number): boolean {
    const now = Date.now();
    const k = `${scopeHex}:${epoch}`;
    if (now - (this.#lastFetchAttempt.get(k) ?? 0) < ChannelKeyService.FETCH_COOLDOWN_MS) return false;
    const recent = (this.#scopeFetches.get(scopeHex) ?? []).filter((t) => now - t < ChannelKeyService.FETCH_WINDOW_MS);
    if (recent.length >= ChannelKeyService.FETCHES_PER_WINDOW) return false;
    recent.push(now);
    this.#scopeFetches.set(scopeHex, recent);
    // Bounded: attacker-chosen epochs must not grow the map without limit.
    if (this.#lastFetchAttempt.size >= 4096) {
      for (const [key, t] of this.#lastFetchAttempt) if (now - t >= ChannelKeyService.FETCH_COOLDOWN_MS) this.#lastFetchAttempt.delete(key);
      if (this.#lastFetchAttempt.size >= 4096) this.#lastFetchAttempt.clear();
    }
    this.#lastFetchAttempt.set(k, now);
    return true;
  }
  /** How long a node-highest-epoch read is reused. */
  static readonly NODE_HIGHEST_TTL_MS = 60_000;

  constructor(
    client: OgmaraClient,
    signer: WalletSigner,
    identity: DeviceEncIdentity,
    warn: (message: string) => void,
    opts: ChannelKeyServiceOptions,
  ) {
    this.#client = client;
    this.#signer = signer;
    this.#identity = identity;
    this.#warn = warn;
    this.#network = opts.network;
    this.#statePath = opts.statePath;
    this.#state = loadState(opts.statePath, warn);
    for (const id of this.#state.encryptedChannels) this.#encryptedChannels.add(id);
    this.#v2 = this.#createV2();
  }

  /**
   * Live-apply a `node.url`/`node.timeoutMs` change: swap in the freshly
   * rebuilt client. Every encrypted-channel operation reads it at call time.
   */
  setClient(client: OgmaraClient, network?: string): void {
    this.#client = client;
    this.#nodeHighest.clear();
    // A vault pass that read node A must not publish to node B: the v2
    // engine's stale() and the v1 pass both abort on a generation change.
    this.#generation++;
    if (network !== undefined && network !== this.#network && !this.#paused) {
      // The keyring, vault markers and creator pins belong to the network this
      // run started on: mixing them with another network's node could seal
      // one network's keys into the other's vault. Paused until a restart.
      this.#paused = true;
      this.#warn(
        `  warning: node.network changed (${this.#network} → ${network}) — encrypted channels are ` +
          'paused until the bot restarts.',
      );
    }
  }

  /** A live node.network change paused encrypted-channel handling (see setClient). */
  #paused = false;
  /** Bumped by every setClient (see there). */
  #generation = 0;
  /** In-flight key fetches per `${scopeHex}:${epoch}` (concurrent callers share one). */
  readonly #fetching = new Map<string, Promise<'ok' | 'missing'>>();

  /** This wallet's stable device id, hex. */
  get deviceId(): string {
    return this.#identity.deviceId;
  }

  #saveState(): void {
    if (this.#state.readOnly) return;
    try {
      const { readOnly: _, ...persisted } = this.#state;
      writeVerified(this.#statePath, `${JSON.stringify(persisted, null, 2)}\n`, 'channel-key state');
    } catch (err) {
      this.#warn(`  warning: could not save ${this.#statePath} (${err instanceof Error ? err.message : String(err)})`);
    }
  }

  // --- Binding ------------------------------------------------------------------

  /**
   * Publish this device's `DeviceEncBinding` unless the node lists it bound —
   * and, on a node that lists `pq_kem_v1`, bound WITH this device's KEM key
   * (binding v2; members only wrap hybrid to a verified KEM key). Best-effort:
   * a failure is logged and does not stop the bot (posting works without it).
   *
   * A re-publish of the same binding waits out a persisted backoff
   * (1 h → 4 h → 24 h): the wallet's DeviceEnc budget is 10 per hour, and a
   * row that keeps failing to verify must not cost one per (re)start.
   */
  async ensureBinding(walletAddress: string): Promise<BindingStatus> {
    // Snapshotted once: a setClient() swap mid-way must not split the read
    // and the publish across two nodes.
    const client = this.#client;
    const network = this.#network;
    let health: Health | null = null;
    try {
      health = await client.health();
    } catch {
      health = null;
    }
    const pq = nodeSupports(health, FEATURE_PQ_KEM_V1);
    if (health && !pqActivationMatches(health, network)) {
      // The node and this bot's SDK disagree on the post-quantum activation
      // instant (e.g. a testnet node before l2-node 0.157.0, or a bot whose
      // SDK predates 0.75.0): the send floor below follows the bot's compiled
      // value, so the operator must bring both to current releases.
      this.#warn(
        '  warning: the node reports another post-quantum activation instant than this bot — ' +
          'update the node (l2-node 0.157.0+) or the bot so both use the same value.',
      );
    }
    try {
      const existing = await client.getEncKeys(walletAddress);
      const ours = existing.keys.filter(
        (k) =>
          k.device_id.toLowerCase() === this.#identity.deviceId.toLowerCase() &&
          k.enc_pub.toLowerCase() === this.#identity.encPubHex.toLowerCase(),
      );
      let bound = false;
      let kemOk = false;
      let kemConflict = false;
      for (const row of ours) {
        if ((await verifyEncKeyBinding(row, walletAddress, network)).status !== 'bound') continue;
        bound = true;
        const v = await verifyEncKeyKem(row, walletAddress, network);
        if (v.status !== 'bound') continue;
        if (toHex(v.kemPub) === this.#identity.kemPubHex) kemOk = true;
        else kemConflict = true;
      }
      if (bound && (kemOk || !pq)) {
        if (this.#state.rebind) {
          this.#state.rebind = null;
          this.#saveState();
        }
        return 'bound';
      }
      if (kemConflict && !kemOk) {
        // A different kem_pub is never bound for one enc_pub (clients §8.2):
        // the seed in our identity file is not the one this key was bound
        // with. Recovering needs a NEW device key — an operator decision here.
        this.#warn(
          '  warning: the node lists ANOTHER post-quantum key for this device\'s encryption key ' +
            '(the identity file\'s KEM seed is not the bound one). Members cannot wrap hybrid keys ' +
            'to this device. Move the identity file aside deliberately to bind a new device key.',
        );
        return 'failed';
      }
      if (!health) {
        // Never downgrade blind: without /health we cannot tell whether the
        // node takes a v2 binding. Retry on the next start.
        this.#warn('  warning: the node did not answer /health — postponing the device binding.');
        return 'postponed';
      }
      if (ours.length > 0 && !bound && !nodeSupportsSignedBindings(health)) return 'unbound';

      const key = `${this.#identity.deviceId}:${this.#identity.encPubHex}:${pq ? 'v2' : 'v1'}`;
      const b = this.#state.rebind;
      if (b && b.key === key && Date.now() < b.nextAt) {
        this.#warn(
          `  note: device binding not verified yet; the next re-bind is due ${new Date(b.nextAt).toISOString()} ` +
            '(backoff — protects the wallet\'s 10/h DeviceEnc budget).',
        );
        return 'postponed';
      }

      const envelope = await buildDeviceEncBinding({
        walletAddress,
        encPubHex: this.#identity.encPubHex,
        deviceIdHex: this.#identity.deviceId,
        network,
        ...(pq ? { kemPubHex: this.#identity.kemPubHex } : {}),
        walletSign: async (claim: string) =>
          this.#signer.signKleverMessage(new TextEncoder().encode(claim)),
      });
      const attempts = (b && b.key === key ? b.attempts : 0) + 1;
      try {
        await client.publishEncKeyEnvelope(walletAddress, envelope);
      } catch (err) {
        const code = nodeErrorCode(err);
        if (httpStatusFromError(err) === 429) {
          this.#state.rebind = { key, attempts, nextAt: Date.now() + REBIND_BACKOFF_MS[0]! };
          this.#saveState();
        }
        if (code === 'enc_key_revoked') {
          this.#warn(
            '  warning: the node says this device\'s encryption key was REVOKED — it can never be bound ' +
              'again. Move the identity file aside deliberately to generate a new device key.',
          );
          return 'failed';
        }
        if (code === 'enc_key_revocations_full') {
          this.#warn('  warning: this wallet holds the maximum number of device-key revocations; the binding was refused.');
          return 'failed';
        }
        throw err;
      }
      this.#state.rebind = {
        key,
        attempts,
        nextAt: Date.now() + REBIND_BACKOFF_MS[Math.min(attempts - 1, REBIND_BACKOFF_MS.length - 1)]!,
      };
      this.#saveState();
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

  // --- Key vaults (v1 + v2) -----------------------------------------------------

  /** One verified signature → the v1 backup key AND the v2 SIG-slot KEK (deterministic for a real Ed25519 key). */
  #vaultKeys(): Promise<{ v1Bk: Uint8Array; v2SigKek: Uint8Array }> {
    if (!this.#vaultKeysMemo) {
      this.#vaultKeysMemo = (async () => {
        const sig = await this.#signer.signKleverMessage(new TextEncoder().encode(VAULT_SIGN_CLAIM));
        return deriveVaultKeksFromSig(sig);
      })();
      this.#vaultKeysMemo.catch(() => {
        this.#vaultKeysMemo = null;
      });
    }
    return this.#vaultKeysMemo;
  }

  /** Merge a vault's DM keys into what every seal carries (never drops one; a held name keeps its bytes). */
  #mergeConv(conv: Record<string, Uint8Array>): void {
    for (const [name, key] of Object.entries(conv)) {
      if (!(name in this.#conv)) this.#conv[name] = key;
    }
  }

  #createV2(): V2Engine {
    const wallet = this.#signer.address;
    return createV2Engine({
      currentWallet: () => wallet,
      generation: () => this.#generation,
      // Failures reach the operator (a silent v2 is how a vault goes stale).
      log: (step, data) => {
        if (/fail|refused|does not open|no copy|gone|no vault/i.test(step)) {
          this.#warn(`  note: ${step}${data?.err ? ` (${String(data.err)})` : ''}`);
        }
      },
      // An unreachable /health is "ask again later", never "unsupported".
      supported: async () => nodeSupports(await this.#client.health(), FEATURE_KEY_VAULT_V2),
      ensureKeys: async () => {
        const k = await this.#vaultKeys();
        return { wallet, sigKek: k.v2SigKek, walletPubkey: addressToPubkey(wallet) };
      },
      fetch: async () => {
        const r = await this.#client.getKeyVaultV2();
        return r.status === 'found' ? r : { status: 'not_found' };
      },
      publish: async (data) => {
        await this.#client.syncKeyVaultV2(data);
      },
      importKeys: (keyring) => {
        this.#mergeConv(keyring.conv);
        return { chan: this.#keyring.importFromVault(keyring.chan) };
      },
      snapshot: () => ({ conv: { ...this.#conv }, chan: this.#keyring.exportForVault() }),
      seenMarker: () => this.#state.v2Seen,
      markSeen: () => {
        if (!this.#state.v2Seen) {
          this.#state.v2Seen = true;
          this.#saveState();
        }
      },
      recoveryMarker: () => this.#state.v2Recovery,
      setRecoveryMarker: (_w, idHex) => {
        this.#state.v2Recovery = idHex;
        this.#saveState();
      },
      onRecoveryCodeInvalid: () => {
        this.#warn('  note: this wallet\'s recovery code no longer opens its key vault v2 (replaced elsewhere) — create a new one in a wallet app.');
      },
      // The bot never mints a v2 vault (D34 as amended: no UI for the explicit
      // action, so never on an unconfirmed 404). `n = 1` with no answers makes
      // every automatic mint wait for a confirmation that never comes.
      confirmAbsent: async () => ({ n: 1, answers: [] }),
      requestPublish: () => {
        void this.#backupToVault();
      },
      onStateChange: () => {
        const s = this.#v2.status();
        if (s.kind === 'blocked' && !this.#v2BlockedWarned) {
          this.#v2BlockedWarned = true;
          this.#warn(
            `  warning: key vault v2 is blocked (${s.reason}) — not backing up to it. ` +
              'Open it from a wallet app of this account (recovery code / Retry) to resolve.',
          );
        }
      },
      now: Date.now,
    });
  }

  /**
   * Restore content keys from the network key vaults: v2 first (if the node
   * serves it), then v1, both merged into the keyring. Best-effort, once at
   * startup after binding.
   */
  async restoreFromVault(): Promise<void> {
    await this.#v2.hooks.restore();
    let cls: V1RestoreClass = 'other';
    try {
      const keys = await this.#vaultKeys();
      const remote = await this.#client.getKeyVault();
      if (remote === null) {
        if (this.#state.vaultSeen) {
          // Seen before (persisted): this node has not synced it — never "empty".
          this.#v1Blocked = true;
          this.#warn(
            '  warning: this node has no key vault for this wallet although one was read before ' +
              '(not synced yet?) — not backing up to it this run.',
          );
        } else {
          cls = 'empty';
        }
      } else {
        let keyring: VaultKeyring;
        try {
          keyring = openKeyVault(keys.v1Bk, remote);
        } catch (err) {
          this.#v1Blocked = true;
          throw err;
        }
        this.#mergeConv(keyring.conv);
        this.#keyring.importFromVault(keyring.chan);
        this.#markVaultSeen();
        cls = 'readable';
      }
    } catch (err) {
      this.#warn(
        `  warning: could not restore the key vault (${err instanceof Error ? err.message : String(err)}) ` +
          '— channels this bot already had keys for will need a member to re-serve them.',
      );
    }
    const stamp = stampAccount({ currentWallet: () => this.#signer.address, generation: () => this.#generation });
    if (stamp) this.#v2.hooks.afterV1(stamp, cls);
  }

  #markVaultSeen(): void {
    if (!this.#state.vaultSeen) {
      this.#state.vaultSeen = true;
      this.#saveState();
    }
  }

  /**
   * Back up the keyring: v2 (re-read, merge, seal, publish, read back) first,
   * then v1 — re-read, merge, seal the union, publish, and only then commit
   * the keyring's export (the SDK marks what it exported as persisted). Never
   * publishes over a v1 vault this run could not open or that a node lost,
   * and skips the publish when the merge changed nothing. Serialised: a call
   * during a pass schedules exactly one more pass.
   */
  async #backupToVault(): Promise<void> {
    if (this.#paused) return;
    if (this.#vaultBackupPending) {
      this.#vaultBackupDirty = true;
      return;
    }
    this.#vaultBackupPending = true;
    this.#vaultBackupDirty = false;
    // Snapshotted once: read and write must go to the same node.
    const client = this.#client;
    const gen = this.#generation;
    try {
      // v2 restore failed at startup (e.g. a /health hiccup): try again now.
      if (this.#v2.status().kind === 'idle') await this.#v2.hooks.restore();
      const keys = await this.#vaultKeys();
      let remote;
      try {
        remote = await client.getKeyVault();
      } catch {
        return; // can't merge a vault we can't read — skip this pass
      }
      let remoteKr: VaultKeyring = emptyKeyring();
      if (remote === null) {
        if (this.#state.vaultSeen) {
          this.#v1Blocked = true;
          if (!this.#vaultSkipWarned) {
            this.#vaultSkipWarned = true;
            this.#warn(
              '  warning: this node has no key vault for this wallet although one was read before ' +
                '(not synced yet?) — not backing up channel keys rather than replace the whole vault.',
            );
          }
        }
      } else {
        try {
          remoteKr = openKeyVault(keys.v1Bk, remote);
          this.#mergeConv(remoteKr.conv);
          this.#keyring.importFromVault(remoteKr.chan);
        } catch {
          this.#v1Blocked = true;
        }
      }

      // v2 first: a failed read-back leaves v1 untouched.
      const v2 = await this.#v2.hooks.publish();
      if (v2 === 'failed' || v2 === 'stale') return;
      if (this.#v1Blocked || gen !== this.#generation) return;
      // The bot never CREATES a v1 vault (audit W1): every key it holds can be
      // fetched again from its own envelopes, while a "not found" may just be
      // a node that has not synced the wallet's real vault yet — a first
      // publish there would replace it network-wide (last write wins).
      if (remote === null) return;

      let prepared;
      try {
        prepared = this.#keyring.prepareExport();
      } catch (err) {
        if (err instanceof ChannelKeyringError) {
          this.#warn(`  warning: channel-key backup paused (${err.code}) — the keyring refused to export.`);
          return;
        }
        throw err;
      }
      if (sameRecord(prepared.chan, remoteKr.chan)) return; // the merge changed nothing
      const sealed = sealKeyVault(keys.v1Bk, { conv: { ...this.#conv, ...remoteKr.conv }, chan: prepared.chan });
      await client.syncKeyVault(sealed);
      this.#keyring.commitExport(prepared.commitToken);
      this.#markVaultSeen();
    } catch (err) {
      this.#warn(
        `  warning: could not back up channel keys to the key vault (${err instanceof Error ? err.message : String(err)})`,
      );
    } finally {
      this.#vaultBackupPending = false;
      if (this.#vaultBackupDirty) void this.#backupToVault();
    }
  }

  // --- Fetching and verifying keys ----------------------------------------------

  /** The node's highest epoch for `channelId` (cached briefly), or null when unknown. */
  async #nodeHighestEpoch(client: OgmaraClient, channelId: number, fresh = false): Promise<number | null> {
    const hit = this.#nodeHighest.get(channelId);
    if (!fresh && hit && Date.now() - hit.at < ChannelKeyService.NODE_HIGHEST_TTL_MS) return hit.epoch;
    try {
      const info = await client.getKeyCommitment(channelId);
      if (!Number.isSafeInteger(info.epoch) || info.epoch < 0) return null;
      this.#nodeHighest.set(channelId, { epoch: info.epoch, at: Date.now() });
      return info.epoch;
    } catch {
      return hit?.epoch ?? null;
    }
  }

  /**
   * Is `wallet` a verified member of `channelId`? Public channels: any author
   * (the key is public by design). Private-range channels: verified member
   * proofs against the creator pinned on first use (persisted).
   */
  async #isVerifiedMember(client: OgmaraClient, channelId: number, wallet: string): Promise<boolean> {
    if (wallet === this.#signer.address) return true;
    const id = String(channelId);
    const pin = this.#state.creators[id];
    if (!isPrivateRangeId(channelId) && pin === undefined) return true;
    try {
      const res = await filterVerifiedMembers(client, channelId, [wallet], this.#proofCache, {
        network: this.#network,
        ...(pin !== undefined ? { pinnedCreator: pin } : {}),
      });
      if (pin === undefined && res.creator && Object.keys(this.#state.creators).length < MAX_PINNED_CREATORS) {
        this.#state.creators[id] = res.creator;
        this.#saveState();
      }
      return res.verified.includes(wallet);
    } catch {
      return false; // fail closed; retried after the fetch cooldown
    }
  }

  /**
   * Fetch this device's envelope for exactly `epoch` (under the per-channel
   * cooldown: `key_epoch` arrives in attacker-controlled message payloads),
   * verify it and put it into the keyring. `'ok'` = the keyring now holds a
   * key the node served for that epoch.
   */
  async #fetchKey(
    channelId: number, scope: Uint8Array, scopeHex: string, epoch: number, opts: { cooldown: boolean } = { cooldown: true },
  ): Promise<'ok' | 'missing'> {
    // Concurrent callers for the same epoch share ONE fetch (audit W3): two
    // commands arriving together in a new epoch are both answered.
    const flightKey = `${scopeHex}:${epoch}`;
    const inflight = this.#fetching.get(flightKey);
    if (inflight) return inflight;
    // Fetches driven by message payloads (`key_epoch` is attacker-controlled)
    // are bounded — but junk epochs must not be able to hold the channel's
    // budget and mute the bot (security audit W3): an epoch the node cannot
    // hold costs nothing, the node's own newest epoch is exempt (as the send
    // path is), and the rest have a per-epoch cooldown inside a per-channel
    // budget.
    // Registered BEFORE any await, so concurrent callers really share it.
    const p = (async (): Promise<'ok' | 'missing'> => {
      if (opts.cooldown) {
        // A message names an epoch: fetched only up to the node's CURRENT
        // highest (0.42.1 follow-up audit: bound the untrusted input, not the
        // merged keyring) — any member can publish wraps up to highest + 256,
        // and every one the bot took would be backed up into the shared vault.
        // A newer epoch than the cached highest (a real rotation) re-reads it
        // once, within the channel's fetch budget.
        let nodeH = await this.#nodeHighestEpoch(this.#client, channelId);
        if (nodeH !== null && epoch > nodeH && epoch <= nodeH + EPOCH_MARGIN && this.#takeFetchBudget(scopeHex, -1)) {
          nodeH = await this.#nodeHighestEpoch(this.#client, channelId, true);
        }
        if (nodeH === null || epoch > nodeH) return 'missing';
        if (epoch === nodeH) {
          // Outside the channel budget (junk elsewhere can't mute it), but its
          // own cooldown: ≤ 3 per minute per (channel, epoch), clients §8.4 item 4.
          const k = `newest:${scopeHex}:${epoch}`;
          const now = Date.now();
          if (now - (this.#lastFetchAttempt.get(k) ?? 0) < ChannelKeyService.NEWEST_COOLDOWN_MS) return 'missing';
          this.#lastFetchAttempt.set(k, now);
        } else if (!this.#takeFetchBudget(scopeHex, epoch)) {
          return 'missing';
        }
      }
      return this.#fetchKeyNow(channelId, scope, scopeHex, epoch);
    })().finally(() => {
      if (this.#fetching.get(flightKey) === p) this.#fetching.delete(flightKey);
    });
    this.#fetching.set(flightKey, p);
    return p;
  }

  async #fetchKeyNow(channelId: number, scope: Uint8Array, scopeHex: string, epoch: number): Promise<'ok' | 'missing'> {
    const client = this.#client;
    // Every key that is not ours is bounded by the node's highest + 256
    // (SDK `maxEpoch`); without that answer nothing is fetched (fail closed).
    const nodeH = await this.#nodeHighestEpoch(client, channelId);
    if (nodeH === null || epoch > nodeH + EPOCH_MARGIN) return 'missing';
    const maxEpoch = nodeH + EPOCH_MARGIN;

    let resp;
    try {
      resp = await client.getKeyEnvelope(scopeHex, this.#identity.deviceId, '', epoch, { proof: true });
    } catch (err) {
      if (httpStatusFromError(err) === 404) return 'missing';
      throw err;
    }
    const env = resp.envelope as KeyEnvelopeRecord | null;
    if (env === null) return 'missing';

    if (env.key_commitment != null) {
      // Arbitrated epoch: verified, never trusted on the node's word.
      const v = await verifyChannelKeyWrap(env, {
        self: this.#signer.address,
        deviceId: this.#identity.deviceId,
        network: this.#network,
        channelId,
        encPriv: this.#identity.encPriv,
        kemSeed: this.#identity.kemSeed,
        epoch,
        isVerifiedMember: (w) => this.#isVerifiedMember(client, channelId, w),
      });
      if (!v.ok) {
        this.#warn(`  note: channel ${channelId} epoch ${epoch}: the served key did not verify (${v.reason}) — not used.`);
        return 'missing';
      }
      const w = v.wrap;
      const heldBefore = this.#keyring.holds(scopeHex, w.epoch);
      const r = this.#keyring.put(scopeHex, w.epoch, w.key, {
        source: 'wrap',
        pair: { keyTs: w.keyTs, commitment: w.keyCommitment },
        verified: true,
        ownSlot: w.wallet === this.#signer.address,
        maxEpoch,
      });
      w.key.fill(0); // the keyring holds its own copy
      if (r === 'refused' || r === 'invalid' || r === 'stale') return 'missing';
      // Back up only when the keyring actually changed (audit W2): a re-put of
      // bytes already held — e.g. driven by junk frames — must not cost vault
      // writes (v2 has no unchanged-check of its own).
      if (r === 'promoted' || r === 'conflict' || !heldBefore) void this.#backupToVault();
      return 'ok';
    }

    // Legacy (commitment-less, pre-arbitration) epoch: readable, never a send
    // key. Accepted only for the epoch we asked for.
    if (!acceptFetchedEnvelope(epoch, resp.epoch)) return 'missing';
    if (typeof env.epoch === 'number' && env.epoch !== epoch) return 'missing';
    let key: Uint8Array;
    try {
      key = unwrapKeyForDevice(
        {
          ephPub: hexToBytes(env.eph_pub),
          nonce: hexToBytes(env.nonce),
          wrapped: hexToBytes(env.wrapped),
          wrapAlg: env.wrap_alg ?? null,
          kemCt: typeof env.kem_ct === 'string' ? hexToBytes(env.kem_ct) : null,
        },
        { encPriv: this.#identity.encPriv, kemSeed: this.#identity.kemSeed },
        { keyScope: scope, scopeKind: KeyScopeKind.Channel, epoch, deviceId: this.#identity.deviceId },
      );
    } catch {
      return 'missing';
    }
    const r = this.#keyring.put(scopeHex, epoch, key, { source: 'legacy', maxEpoch });
    key.fill(0);
    return r === 'refused' || r === 'invalid' || r === 'stale' ? 'missing' : 'ok';
  }

  /**
   * Decrypt one channel message. `'waiting'` means no key has been delivered
   * for this epoch yet; `'error'` means a key is held but none opens the
   * frame. Every key the keyring holds for the epoch is tried (alternates
   * included); a frame that opens with none of them triggers ONE fetch under
   * the cooldown, and a junk frame never evicts a held key.
   */
  async decryptChannelMessage(
    channelId: number,
    encContent: Uint8Array,
    encNonce: Uint8Array,
    keyEpoch: number,
  ): Promise<DecryptOutcome> {
    // `keyEpoch` comes from an incoming message's payload: attacker-controlled.
    if (this.#paused || !Number.isSafeInteger(keyEpoch) || keyEpoch < 0) return 'waiting';
    const scope = computeChannelScope(channelId);
    const scopeHex = toHex(scope);
    const tryHeld = (): DecryptOutcome | null => {
      const keys = this.#keyring.keysAt(scopeHex, keyEpoch); // copies
      try {
        for (const key of keys) {
          try {
            return { text: decryptDmContent(key, scope, keyEpoch, encContent, encNonce).text };
          } catch {
            // next key
          }
        }
        return null;
      } finally {
        for (const k of keys) k.fill(0);
      }
    };
    const held = tryHeld();
    if (held) {
      this.#noteEncrypted(channelId);
      return held;
    }
    const hadKey = this.#keyring.holds(scopeHex, keyEpoch);
    let fetched: 'ok' | 'missing';
    try {
      fetched = await this.#fetchKey(channelId, scope, scopeHex, keyEpoch);
    } catch (err) {
      if (hadKey) return 'error';
      throw err;
    }
    if (fetched === 'missing') return hadKey ? 'error' : 'waiting';
    const opened = tryHeld();
    if (opened) this.#noteEncrypted(channelId);
    return opened ?? 'error';
  }

  /**
   * The key to send under in `channelId`: exactly the node's newest epoch
   * winner, which must be FINAL (it can no longer be superseded) and verified
   * by this bot — re-fetched from this device's own slot when only a vault
   * copy is held. `null` ONLY when this bot holds no key for the channel at
   * all (not an encrypted channel for it); anything else that forbids a key
   * (not final, below the floor, legacy, unverifiable, node unreachable)
   * throws {@link EncryptedSendRefusedError}.
   */
  async #sendKey(channelId: number, what: string, msgId?: string): Promise<{ key: Uint8Array; epoch: number } | null> {
    const client = this.#client;
    const scope = computeChannelScope(channelId);
    const scopeHex = toHex(scope);
    try {
      // "Encrypted?" comes from the channel record (spec audit W2), not only
      // from what this bot holds: after a restart without a vault the keyring
      // is empty, and a plaintext reply into an encrypted channel would leak.
      // NOT "a key is held": any member can wrap a key to the bot in a
      // plaintext channel, which would mute every reply there (0.42.1).
      const sentEncrypted = msgId !== undefined && this.#encryptedMessages.has(msgId);
      if (!sentEncrypted && !(await this.#channelEncrypted(client, channelId, what))) return null;
      if (this.#paused) {
        throw new EncryptedSendRefusedError(`channel ${channelId}: encrypted channels are paused until the bot restarts — not ${what}.`);
      }
      return await this.#sendKeyOf(client, channelId, scope, scopeHex, what);
    } catch (err) {
      // Node-supplied text may be in the message: no terminal control characters.
      if (err instanceof EncryptedSendRefusedError) this.#warn(`  ${err.message.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ')}`);
      throw err;
    }
  }

  /** Channels known to be encrypted: by the channel record, or a message decrypted there (a channel never turns encryption off). */
  readonly #encryptedChannels = new Set<number>();

  /** Message ids this bot sent ENCRYPTED: their edits stay encrypted (bounded FIFO). */
  readonly #encryptedMessages = new Set<string>();

  /**
   * Record a message this bot sent encrypted (call after the send succeeded):
   * an edit of it is always encrypted (or refused), never plaintext — the
   * reply window may have expired by the time a button press edits it.
   */
  rememberEncryptedMessage(msgId: string): void {
    if (typeof msgId !== 'string' || msgId.length === 0) return;
    this.#encryptedMessages.delete(msgId);
    this.#encryptedMessages.add(msgId);
    if (this.#encryptedMessages.size > 4096) this.#encryptedMessages.delete(this.#encryptedMessages.values().next().value as string);
  }

  /** Channel id → when a message there was last decrypted (the reply to it goes out encrypted). */
  readonly #decryptedAt = new Map<number, number>();
  /** How long a decrypted message makes the channel's replies encrypted (the reply follows within seconds). */
  static readonly DECRYPTED_REPLY_WINDOW_MS = 120_000;

  /**
   * A message in `channelId` decrypted: replies in the next minutes are
   * encrypted, whatever a node's record says. Deliberately NOT "encrypted for
   * good" (follow-up audit W1): one encrypted message under a key a member
   * planted in a plaintext channel would otherwise mute the bot there.
   */
  #noteEncrypted(channelId: number): void {
    const now = Date.now();
    if (this.#decryptedAt.size >= 4096) {
      for (const [id, t] of this.#decryptedAt) if (now - t >= ChannelKeyService.DECRYPTED_REPLY_WINDOW_MS) this.#decryptedAt.delete(id);
      if (this.#decryptedAt.size >= 4096) this.#decryptedAt.clear();
    }
    this.#decryptedAt.set(channelId, now);
  }

  /** The record confirmed `channelId` encrypted: remembered for good, and persisted (follow-up audit W2). */
  #rememberEncrypted(channelId: number): void {
    this.#encryptedChannels.add(channelId);
    this.#plainChannels.delete(channelId);
    const persisted = this.#state.encryptedChannels;
    if (persisted.includes(channelId)) return;
    if (persisted.length < MAX_REMEMBERED_ENCRYPTED) {
      persisted.push(channelId);
      this.#saveState();
    } else if (!this.#encListFullWarned) {
      this.#encListFullWarned = true;
      this.#warn(`  note: ${MAX_REMEMBERED_ENCRYPTED} encrypted channels remembered — further ones are known for this run only.`);
    }
  }
  #encListFullWarned = false;
  /** Channel id → when it was last seen plaintext (re-checked after {@link ChannelKeyService.PLAIN_RECHECK_MS}). */
  readonly #plainChannels = new Map<number, number>();
  static readonly PLAIN_RECHECK_MS = 300_000;

  /**
   * Whether `channelId` is encrypted: private-range id, private type, or
   * `encryption_enabled`. Remembered (encrypted for good, plaintext for a few
   * minutes). A failed read REFUSES the send: unknown is never "plaintext".
   */
  async #channelEncrypted(client: OgmaraClient, channelId: number, what: string): Promise<boolean> {
    if (isPrivateRangeId(channelId) || this.#encryptedChannels.has(channelId)) return true;
    const decrypted = this.#decryptedAt.get(channelId);
    if (decrypted !== undefined && Date.now() - decrypted < ChannelKeyService.DECRYPTED_REPLY_WINDOW_MS) return true;
    const plainAt = this.#plainChannels.get(channelId);
    if (plainAt !== undefined && Date.now() - plainAt < ChannelKeyService.PLAIN_RECHECK_MS) return false;
    let channel;
    try {
      ({ channel } = await client.getChannel(channelId));
    } catch (err) {
      throw new EncryptedSendRefusedError(
        `warning: could not check whether channel ${channelId} is encrypted before ${what} ` +
          `(${err instanceof Error ? err.message : String(err)}) — not sending.`,
      );
    }
    const enc = channel.encryption_enabled === true || channel.channel_type === 2;
    if (enc) {
      this.#rememberEncrypted(channelId);
    } else if (this.#plainChannels.size < 4096) {
      this.#plainChannels.set(channelId, Date.now());
    }
    return enc;
  }

  async #sendKeyOf(
    client: OgmaraClient, channelId: number, scope: Uint8Array, scopeHex: string, what: string,
  ): Promise<{ key: Uint8Array; epoch: number }> {
    const refuse = (m: string): never => {
      throw new EncryptedSendRefusedError(m);
    };

    let info;
    let nodeFloor: number;
    let privateChannel: boolean;
    try {
      let channelType: number;
      [info, [nodeFloor, channelType]] = await Promise.all([
        client.getKeyCommitment(channelId),
        client.getChannel(channelId).then(({ channel }) => [channel.key_epoch_floor ?? 0, channel.channel_type] as const),
      ]);
      privateChannel = isPrivateRangeId(channelId) || channelType === 2 || this.#state.creators[String(channelId)] !== undefined;
    } catch (err) {
      return refuse(
        `warning: could not verify channel ${channelId}'s current key before ${what} ` +
          `(${err instanceof Error ? err.message : String(err)}) — not sending.`,
      );
    }
    if (info.state !== 'arbitrated' || typeof info.key_commitment !== 'string' || typeof info.key_ts !== 'number') {
      return refuse(`warning: channel ${channelId} has no arbitrated key epoch (legacy) — not ${what}.`);
    }
    if (!info.final) {
      return refuse(`note: channel ${channelId}'s newest key (epoch ${info.epoch}) is not final yet — not ${what} now.`);
    }
    // The send-side floor applies to PRIVATE channels only, and a floor beyond
    // the node's newest epoch + 256 is never trusted (clients §8.4 5a).
    const floor = privateChannel && nodeFloor <= info.epoch + EPOCH_MARGIN ? nodeFloor : 0;
    if (info.epoch < floor) {
      return refuse(`warning: channel ${channelId}'s newest key epoch ${info.epoch} is below its floor ${floor} — not ${what}.`);
    }
    // PQ floor (protocol §8.1.6): once the post-quantum gate is on for the
    // configured network, a private channel's key established before the
    // activation was wrapped classic — never send under it. The bot cannot
    // rotate, so it waits for a member to (spec audit W1).
    const activation = pqKemActivationMs(this.#network);
    if (privateChannel && pqRequiredAt(this.#network, Date.now()) && info.key_ts < (activation ?? 0)) {
      return refuse(
        `note: channel ${channelId}'s newest key predates the post-quantum activation — not ${what} until a member rotates it.`,
      );
    }
    let commitment: Uint8Array;
    try {
      commitment = hexToBytes(info.key_commitment);
    } catch {
      return refuse(`warning: channel ${channelId}: malformed key commitment from the node — not ${what}.`);
    }
    const pick = () =>
      this.#keyring
        .entriesAt(scopeHex, info.epoch)
        .find((e) => e.trusted && e.pair !== undefined && bytesEqual(e.pair.commitment, commitment));
    let entry = pick();
    if (!entry) {
      await this.#fetchKey(channelId, scope, scopeHex, info.epoch, { cooldown: false }).catch(() => 'missing' as const);
      entry = pick();
    }
    if (!entry || !entry.pair) {
      return refuse(`note: channel ${channelId}: no verified key for its newest epoch ${info.epoch} yet — not ${what}.`);
    }
    this.#keyring.markVerified(scopeHex, info.epoch, entry.key, entry.pair, { final: true });
    return { key: entry.key, epoch: info.epoch };
  }

  /**
   * Build a signed, encrypted `ChatMessage` envelope for `channelId` under
   * the channel's newest FINAL, verified key ({@link ChannelKeyService.#sendKey}).
   * `null` only when this bot holds no key for the channel (the caller then
   * sends plain — a plaintext channel never fills the keyring). Throws
   * {@link EncryptedSendRefusedError} when the channel is encrypted but no key
   * may be used now: the send is dropped, never sent as plaintext.
   */
  async encryptedReplyEnvelope(
    channelId: number,
    text: string,
    mentions: string[],
    buttons?: ButtonRow[],
  ): Promise<Uint8Array | null> {
    const k = await this.#sendKey(channelId, 'replying');
    if (k === null) return null;
    try {
      return await buildEncryptedChannelMessage(this.#signer, {
        channelId,
        convKey: k.key,
        epoch: k.epoch,
        text,
        mentions,
        // Spread: under `exactOptionalPropertyTypes`, `buttons: undefined` is
        // not the same as omitting the key.
        ...(buttons !== undefined && { buttons }),
      });
    } finally {
      k.key.fill(0); // a copy; the keyring keeps its own
    }
  }

  /**
   * Build a signed, encrypted `ChatEdit` envelope against a message THIS
   * wallet posted in `channelId` (e.g. an in-place button-row update), under
   * the same key rule as {@link encryptedReplyEnvelope}. The node enforces
   * that only the original author may edit.
   */
  async encryptedEditEnvelope(
    channelId: number,
    msgId: string,
    text: string,
    buttons?: ButtonRow[],
  ): Promise<Uint8Array | null> {
    const k = await this.#sendKey(channelId, 'editing', msgId);
    if (k === null) return null;
    try {
      return await buildEncryptedChannelEdit(this.#signer, {
        channelId,
        msgId,
        convKey: k.key,
        epoch: k.epoch,
        text,
        // Omitting `buttons` means "leave the row unchanged" (vs. `[]`, which clears it).
        ...(buttons !== undefined && { buttons }),
      });
    } finally {
      k.key.fill(0); // a copy; the keyring keeps its own
    }
  }
}

/** Same names, same bytes. */
function sameRecord(a: Record<string, Uint8Array>, b: Record<string, Uint8Array>): boolean {
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  for (const k of ka) {
    const y = b[k];
    if (y === undefined || !bytesEqual(a[k]!, y)) return false;
  }
  return true;
}
