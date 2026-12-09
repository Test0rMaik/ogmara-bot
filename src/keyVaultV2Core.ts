/**
 * Key vault v2 engine (web 0.88.0; copied into ogmara-bot 0.42.0; protocol §2.5.1, clients §8.5.1, plan
 * decision D34). Every side effect is injected so the rules run under
 * `node --test` (keyVaultV2Core.test.ts); keyVault.ts wires it in.
 *
 * v2 seals the keyring under a random vault root key (VRK) held in slots, so
 * content keys survive a wallet that stops signing deterministically. It runs
 * BESIDE v1 (keyVaultCore.ts): one verified signature derives both KEKs; v2
 * is restored before v1 and published (and read back) before v1; neither
 * vault's state ever sets the other's. Rules:
 *
 * - **Adopt first.** A readable remote v2 is always adopted (its VRK, every
 *   slot of its header). A remote this device can't open is
 *   `blocked:unreadable`; one outside this client's format bounds is
 *   `blocked:needs_update` (never publishes, never offers Replace); a 404
 *   while `keyVaultV2Seen` is set (or unreadable) is `blocked:missing`.
 * - **First mint (D34).** A 404 with no marker is `absent`: a VRK is minted
 *   only after this session's v1 restore finished, and then only for a NEW
 *   wallet (v1 verifiably empty) with no other `key_vault_v2` node known, or
 *   after `min(2, n)` other such nodes confirmed the 404. `dm_sync_head` is
 *   never an input. Otherwise only the explicit "Create recovery code" mints,
 *   after the user confirmed the warning.
 * - **Keep every slot.** Every seal starts from the header re-read just
 *   before it; only an explicit action (add a recovery slot, refresh our own
 *   SIG slot after a recovery-code open, Replace) changes it.
 * - **Read back.** A v2 publish counts only once the node serves it back and
 *   it opens to the VRK we sealed; until then v1 is not written.
 * - **Replace** (from `unreadable` / `missing` only, after two separate
 *   confirmations in the UI) mints a NEW VRK with only the SIG slot: every key
 *   only the old v2 held and every older recovery code stop working.
 *
 * The VRK and every unlock secret live in memory for the active account only
 * and are wiped on `clearSession` (wallet switch / disconnect).
 */
import {
  type VaultV2Open,
  VAULT_SLOT_RECOVERY_CODE,
  VAULT_SLOT_SIG_ED25519,
  mintVaultV2Header,
  newVaultRootKey,
  openKeyVaultV2,
  openVaultSlot,
  recoveryCodeKek,
  sealKeyVaultV2,
  sealRecoverySlot,
  sealSigSlot,
  type KeyVaultV2Response,
  type KeyVaultV2SyncData,
  type VaultKeyring,
  type VaultV2Header,
  type VaultV2Slot,
  type VaultV2Unlock,
} from '@ogmara/sdk';
import {
  stampAccount,
  stampStillCurrent,
  type AccountDeps,
  type AccountStamp,
  type V1RestoreClass,
  type VaultV2Hooks,
} from './keyVaultContract.js';

/** Why v2 is blocked (each maps to its own banner). */
export type V2Block = 'unreadable' | 'missing' | 'needs_update';

/** `GET /api/v1/key-vault-v2` on the current node (SDK `getKeyVaultV2`); throws on transient errors. */
export type V2Fetch = { status: 'found'; vault: KeyVaultV2Response } | { status: 'not_found' };

/** What a v2 operation needs from the wallet, all from ONE verified signature. */
export interface V2Keys {
  wallet: string;
  /** SIG-slot KEK (`deriveVaultKeksFromSig(...).v2SigKek`). Owned by the key source: never wiped here. */
  sigKek: Uint8Array;
  /** The wallet's 32-byte Ed25519 public key (the SIG slot id). */
  walletPubkey: Uint8Array;
}

/** One other `key_vault_v2` node's answer for the first-mint confirmation. */
export type PeerAnswer =
  | { kind: 'confirm' }
  | { kind: 'deny' }
  | { kind: 'vault'; vault: KeyVaultV2Response };

export interface V2Deps extends AccountDeps {
  log(step: string, data?: Record<string, unknown>): void;
  /** Whether the CURRENT node lists `key_vault_v2` (else v2 is skipped: v1 only). */
  supported(): Promise<boolean>;
  /** Both vault keys of the wallet active now, or null (declined, mismatch, signed out). */
  ensureKeys(): Promise<V2Keys | null>;
  fetch(): Promise<V2Fetch>;
  publish(data: KeyVaultV2SyncData): Promise<void>;
  /** Merge into the in-memory key caches (never clobbers a held key). */
  importKeys(keyring: VaultKeyring): Record<string, unknown>;
  /** The keyring to seal (may throw: the publish then fails without sending). */
  snapshot(): VaultKeyring;
  /** `keyVaultV2Seen` for `wallet`; null = can't tell (counts as set). */
  seenMarker(wallet: string): boolean | null;
  markSeen(wallet: string): void;
  /** The id (hex) of the recovery slot this device created / opened with, per wallet. */
  recoveryMarker(wallet: string): string | null;
  setRecoveryMarker(wallet: string, idHex: string | null): void;
  /** Our recovery slot disappeared from the remote header: tell the user (never silently). */
  onRecoveryCodeInvalid(wallet: string): void;
  /**
   * The first-mint confirmation: `n` = how many OTHER nodes in the node list
   * last reported `key_vault_v2` (unreachable ones included), `answers` = the
   * reachable ones' answers (404 with `dm_sync_head` = confirm).
   */
  confirmAbsent(): Promise<{ n: number; answers: PeerAnswer[] }>;
  /** Ask the controller for a (debounced) publish after a mint or adopt. */
  requestPublish(): void;
  /**
   * A first v2 vault was minted automatically for a wallet that already had
   * keys (the v1 → v2 migration): offer the one-time recovery-code nudge
   * (clients §8.5.1).
   */
  onMigrated?(wallet: string): void;
  onStateChange?(): void;
  now(): number;
}

/** The v2 state of the active account. */
export type V2Status =
  | { kind: 'idle' }
  | { kind: 'unsupported' }
  | { kind: 'absent' }
  | { kind: 'held'; hasRecoverySlot: boolean }
  | { kind: 'blocked'; reason: V2Block };

interface Held {
  vrk: Uint8Array;
  header: VaultV2Header;
  /**
   * Not yet on the CURRENT node: minted here, or adopted from a peer node
   * that served it while this node answered 404 (spec audit S1). A 404 on
   * re-read is then expected and the publish gives this node its copy; it
   * clears on the first successful read-back.
   */
  minted: boolean;
  /** A recovery code entered this session (extra unlock); wiped with the session. */
  // `| undefined`: the bot compiles with exactOptionalPropertyTypes (type only).
  code?: Uint8Array | undefined;
}

type State =
  | { k: 'idle' }
  | { k: 'unsupported' }
  | { k: 'absent' }
  | { k: 'held'; held: Held }
  | { k: 'blocked'; reason: V2Block; remoteHeader: VaultV2Header | null };

/** Result of the explicit actions (each maps to its own message). */
export type V2ActionResult =
  | 'done'
  /** Nothing replaced: another node still had the vault, which was adopted. */
  | 'adopted'
  | 'needs_mint_confirm'
  | 'exists'
  | 'not_allowed'
  | 'needs_update'
  | 'unreadable'
  | 'wrong_code'
  | 'failed'
  | 'stale'
  | 'unavailable';

/** `a` plus the slots of `b` it lacks, by `(kind, id)`, at most 16 (extra ones are logged by the caller). */
function unionSlots(a: VaultV2Header, b: VaultV2Header): VaultV2Header {
  const slots = [...a.slots];
  for (const x of b.slots) {
    if (slots.length >= 16) break;
    if (!slots.some((y) => y.kind === x.kind && y.id.length === x.id.length && y.id.every((v, i) => v === x.id[i]))) slots.push(x);
  }
  return { v: 2, slots };
}

const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const eq = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

export interface V2Engine {
  /** The hooks the v1 controller calls (restore, afterV1, publish). */
  hooks: VaultV2Hooks;
  status(): V2Status;
  /** "Create recovery code" (Settings → Encryption). `confirmUnverifiedMint` = the user accepted the warning. */
  createRecoveryCode(codeBytes: Uint8Array, confirmUnverifiedMint: boolean): Promise<V2ActionResult>;
  /** "Restore with recovery code" (restore path / `blocked:unreadable`). */
  restoreWithRecoveryCode(codeBytes: Uint8Array): Promise<V2ActionResult>;
  /** v2 Replace, after the user's two separate confirmations (from `unreadable` / `missing` only). */
  replace(forStamp: AccountStamp): Promise<V2ActionResult>;
  /** User Retry from a v2 block: forget it and restore again. */
  retry(): void;
  clearSession(): void;
}

export function createV2Engine(deps: V2Deps): V2Engine {
  let state: State = { k: 'idle' };
  let stateStamp: AccountStamp | null = null;
  /** This session's v1 restore class, bound to the account it was reached for (the mint decision waits for it). */
  let v1For: { stamp: AccountStamp; cls: V1RestoreClass } | null = null;
  const v1Class = (stamp: AccountStamp): V1RestoreClass | null =>
    v1For && v1For.stamp.wallet === stamp.wallet && v1For.stamp.generation === stamp.generation ? v1For.cls : null;
  let minting = false;
  /** Serializes every v2 publish (controller-driven and explicit actions). */
  let lock: Promise<unknown> = Promise.resolve();

  const changed = () => deps.onStateChange?.();

  const wipe = (s: State) => {
    if (s.k === 'held') {
      s.held.vrk.fill(0);
      s.held.code?.fill(0);
    }
  };
  const setState = (s: State, stamp: AccountStamp | null) => {
    if (state !== s) wipe(state);
    state = s;
    stateStamp = stamp;
    changed();
  };
  /** The state as it applies to the account active NOW (another account's reads as idle). */
  const current = (): State => {
    if (state.k !== 'idle' && (!stateStamp || !stampStillCurrent(deps, stateStamp))) {
      setState({ k: 'idle' }, null);
    }
    return state;
  };
  const serialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = lock.then(fn, fn);
    lock = run.catch(() => undefined);
    return run;
  };

  const unlockFor = (keys: V2Keys, held?: Held): VaultV2Unlock => ({
    sig: { kek: keys.sigKek, walletPubkey: keys.walletPubkey },
    ...(held?.code ? { recoveryCode: held.code } : {}),
  });

  /** Whether `header` still holds the recovery slot this device created; tells the user once if not. */
  const checkRecoveryMarker = (wallet: string, header: VaultV2Header) => {
    const id = deps.recoveryMarker(wallet);
    if (!id) return;
    if (header.slots.some((s) => s.kind === VAULT_SLOT_RECOVERY_CODE && hex(s.id) === id)) return;
    deps.setRecoveryMarker(wallet, null);
    deps.log('keyvault v2: our recovery slot is gone from the remote header');
    deps.onRecoveryCodeInvalid(wallet);
  };

  /** Adopt an opened remote vault: its VRK, every slot of its header, its keys. */
  const adopt = (stamp: AccountStamp, vrk: Uint8Array, header: VaultV2Header, keyring: VaultKeyring, code?: Uint8Array) => {
    const counts = deps.importKeys(keyring);
    deps.markSeen(stamp.wallet);
    checkRecoveryMarker(stamp.wallet, header);
    setState({ k: 'held', held: { vrk, header, minted: false, code: code?.slice() } }, stamp);
    deps.log('keyvault v2: opened', counts);
  };

  type OpenedCopy = Extract<VaultV2Open, { status: 'opened' }>;

  /**
   * Sort served copies by what `unlock` makes of them. `newer` only for a copy
   * that is demonstrably from a newer client — a `format_version` above 2, or
   * a body that AUTHENTICATED under the root key but isn't understood. Other
   * out-of-bounds records (unparseable header, wrong field types) can come
   * from any one peer for any wallet, so they never outrank an openable copy
   * (audit W-R6-2); they only count when nothing else is there (`garbage`).
   */
  function classifyCopies(vaults: KeyVaultV2Response[], unlock: VaultV2Unlock): {
    opened: OpenedCopy[]; unreadable: VaultV2Header | null; newer: boolean; garbage: boolean;
  } {
    const opened: OpenedCopy[] = [];
    let unreadable: VaultV2Header | null = null;
    let newer = false;
    let garbage = false;
    for (const v of vaults) {
      const o = openKeyVaultV2(v, unlock);
      if (o.status === 'opened') opened.push(o);
      else if (o.status === 'unreadable') unreadable ??= o.header;
      else {
        const m = /^format_version (\d+)$/.exec(o.reason);
        if (o.reason === 'body format' || (m && Number(m[1]) > 2)) newer = true;
        else garbage = true;
      }
    }
    return { opened, unreadable, newer, garbage };
  }

  const wipeOpened = (opened: OpenedCopy[]) => {
    for (const o of opened) o.vrk.fill(0);
  };

  /**
   * Adopt the first opened copy with every other copy merged in (audits
   * W-R4-2, W-R5-2, W-R6-1): same root key → keyring imported and header slots
   * unioned by `(kind, id)` (cap 16, overflow logged); another root key →
   * keyring imported only (its slots wrap another key). Vaults spread by live
   * gossip only and no `updated_at` is served, so the first copy may lag —
   * merging keeps what the newer copies added. `notOnThisNode`: the current
   * node lacks it, so the next publish copies it there. No await inside.
   */
  function mergeAdopt(stamp: AccountStamp, opened: OpenedCopy[], code: Uint8Array | undefined, notOnThisNode: boolean): void {
    const base = opened[0]!;
    const slots = [...base.header.slots];
    const has = (x: VaultV2Slot) => slots.some((y) => y.kind === x.kind && eq(y.id, x.id));
    const extra: VaultKeyring[] = [];
    let dropped = 0;
    for (const o of opened.slice(1)) {
      extra.push(o.keyring);
      if (eq(o.vrk, base.vrk)) {
        for (const sl of o.header.slots) {
          if (has(sl)) continue;
          if (slots.length < 16) slots.push(sl);
          else dropped++;
        }
      } else {
        deps.log('keyvault v2: copies under different root keys — keeping the first, merging the keys of all');
      }
      o.vrk.fill(0);
    }
    if (dropped > 0) deps.log('keyvault v2: slot cap reached while merging copies', { dropped });
    adopt(stamp, base.vrk, { v: 2, slots }, base.keyring, code);
    for (const k of extra) deps.importKeys(k);
    if (notOnThisNode) {
      const s = current();
      if (s.k === 'held') s.held.minted = true;
    }
    deps.log('keyvault v2: adopted our vault', { copies: opened.length, fromPeers: notOnThisNode });
  }

  /**
   * Adopt from vaults OTHER nodes served (spec D34 "a peer that serves a v2
   * vault → adopt / block"; audits W-R3-1, W-R4-1, W-R4-2):
   * - every copy that opens to the SAME root key is merged — keys imported,
   *   header slots unioned by `(kind, id)` — since vaults spread by live gossip
   *   only and the first copy may be a lagging one (no `updated_at` to pick
   *   the newest); the merged vault is marked "not on this node yet" so the
   *   next publish copies it here;
   * - with no copy that opens, an unreadable one blocks as `unreadable` (the
   *   recovery code is the way out) and an out-of-bounds one as
   *   `needs_update` — never "missing", whose only action is a Replace.
   */
  function adoptPeerVaults(
    stamp: AccountStamp, keys: V2Keys, vaults: KeyVaultV2Response[],
  ): 'adopted' | 'unreadable' | 'needs_update' | 'none' {
    const c = classifyCopies(vaults, unlockFor(keys));
    if (!stampStillCurrent(deps, stamp)) {
      wipeOpened(c.opened);
      return 'none';
    }
    // A GENUINELY newer copy wins over everything (audit W-R5-1): adopting
    // and republishing an older copy would overwrite it everywhere (LWW).
    if (c.newer) {
      wipeOpened(c.opened);
      setState({ k: 'blocked', reason: 'needs_update', remoteHeader: null }, stamp);
      return 'needs_update';
    }
    if (c.opened.length > 0) {
      mergeAdopt(stamp, c.opened, undefined, true);
      deps.requestPublish();
      return 'adopted';
    }
    if (c.unreadable) {
      setState({ k: 'blocked', reason: 'unreadable', remoteHeader: c.unreadable }, stamp);
      return 'unreadable';
    }
    // Only unparseable copies: block (never Replace over them), but an
    // openable copy elsewhere is never held back by such garbage (W-R6-2).
    if (c.garbage) {
      setState({ k: 'blocked', reason: 'needs_update', remoteHeader: null }, stamp);
      return 'needs_update';
    }
    return 'none';
  }

  /** This node has no copy of a vault we have seen: ask the other nodes first. */
  /** `unknown`: the peers could not be asked at all (confirmAbsent threw) — never read as "none". */
  async function adoptFromPeers(stamp: AccountStamp, keys: V2Keys): Promise<'adopted' | 'unreadable' | 'needs_update' | 'none' | 'unknown'> {
    let answers: PeerAnswer[];
    try {
      ({ answers } = await deps.confirmAbsent());
    } catch {
      return 'unknown';
    }
    if (!stampStillCurrent(deps, stamp)) return 'none';
    const vaults = answers.flatMap((a) => (a.kind === 'vault' ? [a.vault] : []));
    return adoptPeerVaults(stamp, keys, vaults);
  }

  // --- restore ---------------------------------------------------------------

  /** The restore in flight (one per account stamp; audit N-R5-1). */
  let restoring: { stamp: AccountStamp; p: Promise<void> } | null = null;

  function restore(): Promise<void> {
    const stamp = stampAccount(deps);
    if (!stamp) return Promise.resolve();
    if (restoring && restoring.stamp.wallet === stamp.wallet && restoring.stamp.generation === stamp.generation) {
      return restoring.p;
    }
    const entry = { stamp, p: Promise.resolve() };
    entry.p = restoreOnce().finally(() => {
      if (restoring === entry) restoring = null;
    });
    restoring = entry;
    return entry.p;
  }

  async function restoreOnce(): Promise<void> {
    const stamp = stampAccount(deps);
    if (!stamp) return;
    const stale = () => !stampStillCurrent(deps, stamp);
    const s = current();
    if (s.k === 'held' || s.k === 'blocked' || s.k === 'absent') return; // once per session
    try {
      if (!(await deps.supported())) {
        if (!stale()) setState({ k: 'unsupported' }, stamp);
        return;
      }
      const keys = await deps.ensureKeys();
      if (stale() || !keys || keys.wallet !== stamp.wallet) return;
      const r = await deps.fetch();
      if (stale()) return;
      if (r.status === 'not_found') {
        // A 404 proves only that THIS node lacks the record.
        const seen = deps.seenMarker(stamp.wallet);
        if (seen !== false) {
          const peer = await adoptFromPeers(stamp, keys);
          if (peer !== 'none' && peer !== 'unknown') return;
          if (stale()) return;
          deps.log('keyvault v2: node has no copy of a v2 vault this device has seen');
          setState({ k: 'blocked', reason: 'missing', remoteHeader: null }, stamp);
          return;
        }
        setState({ k: 'absent' }, stamp);
        if (v1Class(stamp)) void decideMint(stamp);
        return;
      }
      const o = openKeyVaultV2(r.vault, unlockFor(keys));
      if (stale()) {
        if (o.status === 'opened') o.vrk.fill(0);
        return;
      }
      if (o.status === 'opened') adopt(stamp, o.vrk, o.header, o.keyring);
      else if (o.status === 'unreadable') setState({ k: 'blocked', reason: 'unreadable', remoteHeader: o.header }, stamp);
      else setState({ k: 'blocked', reason: 'needs_update', remoteHeader: null }, stamp);
    } catch (e) {
      deps.log('keyvault v2: restore failed (will retry)', { err: (e as Error)?.message });
    }
  }

  function afterV1(stamp: AccountStamp, cls: V1RestoreClass): void {
    if (!stampStillCurrent(deps, stamp)) return;
    v1For = { stamp: { ...stamp }, cls };
    if (current().k === 'absent') void decideMint(stamp);
  }

  /** The D34 first-mint decision for a v2 404 with no marker. */
  async function decideMint(stamp: AccountStamp): Promise<void> {
    if (minting) return;
    minting = true;
    try {
      const stale = () => !stampStillCurrent(deps, stamp) || current().k !== 'absent';
      const cls = v1Class(stamp);
      if (!cls) return;
      const { n, answers } = await deps.confirmAbsent();
      if (stale()) return;
      // A peer that serves a v2 vault: adopt it (or block on it), never mint.
      const served = answers.flatMap((a) => (a.kind === 'vault' ? [a.vault] : []));
      if (served.length > 0) {
        const keys = await deps.ensureKeys();
        if (stale() || !keys || keys.wallet !== stamp.wallet) return;
        if (adoptPeerVaults(stamp, keys, served) !== 'none') return;
      }
      const confirms = answers.filter((a) => a.kind === 'confirm').length;
      const allowed = n > 0 ? confirms >= Math.min(2, n) : cls === 'empty';
      deps.log('keyvault v2: first-mint decision', { v1: cls, n, confirms, allowed });
      if (!allowed) return; // no automatic mint: v1 keeps being written; retried next session
      const keys = await deps.ensureKeys();
      if (stale() || !keys || keys.wallet !== stamp.wallet) return;
      mintHeld(stamp, keys, undefined, null);
      deps.requestPublish();
      if (cls !== 'empty') deps.onMigrated?.(stamp.wallet);
    } catch (e) {
      deps.log('keyvault v2: first-mint decision failed (retried next session)', { err: (e as Error)?.message });
    } finally {
      minting = false;
    }
  }

  /** A NEW VRK with the SIG slot (+ an optional recovery slot); `remoteHeader` null only for a confirmed 404. */
  function mintHeld(stamp: AccountStamp, keys: V2Keys, codeBytes: Uint8Array | undefined, remoteHeader: VaultV2Header | null): Held {
    const vrk = newVaultRootKey();
    try {
      const header = mintVaultV2Header(
        sealSigSlot(keys.sigKek, keys.walletPubkey, vrk),
        codeBytes ? sealRecoverySlot(codeBytes, vrk) : undefined,
        remoteHeader,
      );
      const held: Held = { vrk, header, minted: true, code: codeBytes?.slice() };
      setState({ k: 'held', held }, stamp);
      deps.log('keyvault v2: minted a new vault root key', { recovery: !!codeBytes });
      return held;
    } catch (e) {
      vrk.fill(0);
      throw e;
    }
  }

  // --- publish ---------------------------------------------------------------

  type PubResult = 'ok' | 'skip' | 'failed' | 'stale';

  /**
   * One v2 publish under the lock: re-read → (adopt / block) → merge → seal
   * with every slot of the re-read header (plus `edit`) → publish → read back
   * and open. `overwrite`: a user-confirmed Replace — the re-read remote is
   * not opened (it is the one being replaced). Returns the header that was
   * read back on success.
   */
  async function publishV2(opts: {
    edit?: (header: VaultV2Header, held: Held, keys: V2Keys) => VaultV2Header;
    overwrite?: boolean;
  } = {}): Promise<{ r: PubResult; header?: VaultV2Header }> {
    const stamp = stampAccount(deps);
    if (!stamp) return { r: 'stale' };
    const stale = () => !stampStillCurrent(deps, stamp);
    const s0 = current();
    if (s0.k !== 'held') return { r: 'skip' };
    // A node without `key_vault_v2` (e.g. after a node switch): v1 only, as before.
    let supported: boolean;
    try {
      supported = await deps.supported();
    } catch {
      supported = false;
    }
    if (stale()) return { r: 'stale' };
    if (!supported) return { r: 'skip' };
    const keys = await deps.ensureKeys();
    if (stale()) return { r: 'stale' };
    if (!keys || keys.wallet !== stamp.wallet) return { r: 'skip' };
    let r: V2Fetch;
    try {
      r = await deps.fetch();
    } catch (e) {
      if (stale()) return { r: 'stale' };
      deps.log('keyvault v2: pre-publish re-read failed', { err: (e as Error)?.message });
      return { r: 'failed' };
    }
    if (stale()) return { r: 'stale' };
    const s1 = current();
    if (s1.k !== 'held') return { r: 'skip' };
    let held = s1.held;
    let header = held.header;
    if (r.status === 'found' && !opts.overwrite) {
      const o = openKeyVaultV2(r.vault, unlockFor(keys, held));
      if (o.status === 'opened') {
        if (!eq(o.vrk, held.vrk)) {
          // Another device's VRK won: adopt it (never seal over it with ours).
          deps.log('keyvault v2: remote opens to another VRK — adopting it');
          adopt(stamp, o.vrk, o.header, o.keyring, held.code);
          const s2 = current();
          if (s2.k !== 'held') return { r: 'skip' };
          held = s2.held;
        } else {
          o.vrk.fill(0);
          const counts = deps.importKeys(o.keyring);
          // A vault adopted from peers (merged slots) that this node now has
          // an OLDER copy of: keep the merged slots (audit N-R5-3). No path
          // removes a slot under the same root key, so nothing deliberately
          // removed comes back.
          if (held.minted) o.header = unionSlots(o.header, held.header);
          deps.markSeen(stamp.wallet);
          checkRecoveryMarker(stamp.wallet, o.header);
          held.minted = false;
          deps.log('keyvault v2: merged the remote vault before publish', counts);
        }
        header = o.header;
      } else if (o.status === 'unreadable') {
        setState({ k: 'blocked', reason: 'unreadable', remoteHeader: o.header }, stamp);
        return { r: 'skip' };
      } else {
        setState({ k: 'blocked', reason: 'needs_update', remoteHeader: null }, stamp);
        return { r: 'skip' };
      }
    } else if (r.status === 'not_found' && !held.minted && !opts.overwrite) {
      // We opened this vault before and the node now has none: never re-create it blindly.
      setState({ k: 'blocked', reason: 'missing', remoteHeader: null }, stamp);
      return { r: 'skip' };
    }
    let keyring: VaultKeyring;
    try {
      keyring = deps.snapshot();
    } catch (e) {
      // The keyring refuses to export (too large / too many unknown entries):
      // nothing is sent; the v1 path reports the pause to the user.
      deps.log('keyvault v2: snapshot refused, v2 skipped', { err: (e as Error)?.message });
      return { r: 'skip' };
    }
    if (opts.edit) header = opts.edit(header, held, keys);
    let data: KeyVaultV2SyncData;
    try {
      data = sealKeyVaultV2(held.vrk, header, keyring, unlockFor(keys, held), deps.now());
    } catch (e) {
      deps.log('keyvault v2: seal refused', { err: (e as Error)?.message });
      return { r: 'failed' };
    }
    if (stale()) return { r: 'stale' };
    try {
      await deps.publish(data);
    } catch (e) {
      if (stale()) return { r: 'stale' };
      deps.log('keyvault v2: publish failed', { err: (e as Error)?.message });
      return { r: 'failed' };
    }
    if (stale()) return { r: 'stale' };
    // Read back and open: only a v2 the node serves AND that opens to our VRK counts.
    let back: V2Fetch;
    try {
      back = await deps.fetch();
    } catch (e) {
      if (stale()) return { r: 'stale' };
      deps.log('keyvault v2: read-back failed', { err: (e as Error)?.message });
      return { r: 'failed' };
    }
    if (stale()) return { r: 'stale' };
    const s3 = current();
    if (s3.k !== 'held') return { r: 'failed' };
    if (back.status !== 'found') {
      deps.log('keyvault v2: read-back found no vault');
      return { r: 'failed' };
    }
    const o = openKeyVaultV2(back.vault, unlockFor(keys, s3.held));
    if (o.status !== 'opened' || !eq(o.vrk, s3.held.vrk)) {
      if (o.status === 'opened') o.vrk.fill(0);
      deps.log('keyvault v2: read-back does not open to our VRK');
      return { r: 'failed' };
    }
    o.vrk.fill(0);
    s3.held.header = o.header;
    s3.held.minted = false;
    deps.markSeen(stamp.wallet);
    changed();
    deps.log('keyvault v2: published and read back', { slots: o.header.slots.length });
    return { r: 'ok', header: o.header };
  }

  // --- explicit actions ----------------------------------------------------

  async function createRecoveryCode(codeBytes: Uint8Array, confirmUnverifiedMint: boolean): Promise<V2ActionResult> {
    if (codeBytes.length !== 20) return 'failed';
    return serialized(async () => {
      const stamp = stampAccount(deps);
      if (!stamp) return 'stale';
      const s = current();
      if (s.k === 'blocked') return s.reason === 'needs_update' ? 'needs_update' : 'not_allowed';
      if (s.k === 'idle' || s.k === 'unsupported') return 'unavailable';
      const keys = await deps.ensureKeys();
      if (!stampStillCurrent(deps, stamp)) return 'stale';
      if (!keys || keys.wallet !== stamp.wallet) return 'unavailable';
      let slotId: Uint8Array;
      let pub: { r: PubResult; header?: VaultV2Header };
      // A recovery code this device created (or opened with) still in the
      // header: replacing it needs a new VRK (not offered yet), so refuse. A
      // recovery slot nobody here knows the code of does not block a new one.
      const ours = deps.recoveryMarker(stamp.wallet);
      const hasOurs = (h: VaultV2Header) =>
        !!ours && h.slots.some((x) => x.kind === VAULT_SLOT_RECOVERY_CODE && hex(x.id) === ours);
      if (current().k === 'absent') {
        // No v2 adopted or minted and the 404 could not be confirmed: the
        // mint-with-warning branch (the user must have accepted the warning).
        if (!confirmUnverifiedMint) return 'needs_mint_confirm';
        const held = mintHeld(stamp, keys, codeBytes, null);
        slotId = held.header.slots.find((x) => x.kind === VAULT_SLOT_RECOVERY_CODE)!.id.slice();
        pub = await publishV2();
        if (pub.r !== 'ok') {
          // Never leave a minted VRK holding a code the user was told failed:
          // back to "no v2 yet" (nothing of ours reached the node, or the
          // read-back did not confirm it; a later re-read adopts whatever did).
          const cur = current();
          if (cur.k === 'held' && cur.held === held && stampStillCurrent(deps, stamp)) setState({ k: 'absent' }, stamp);
        }
      } else {
        const h = (current() as Extract<State, { k: 'held' }>).held;
        if (hasOurs(h.header)) return 'exists';
        if (h.header.slots.length >= 16) return 'failed';
        let added: VaultV2Slot | null = null;
        pub = await publishV2({
          edit: (header, held) => {
            // Re-checked on the freshly re-read header.
            if (hasOurs(header) || header.slots.length >= 16) return header;
            added = sealRecoverySlot(codeBytes, held.vrk);
            held.code?.fill(0);
            held.code = codeBytes.slice();
            return { v: 2, slots: [...header.slots, added] };
          },
        });
        if (!added) return pub.r === 'ok' ? 'exists' : pub.r === 'stale' ? 'stale' : 'failed';
        slotId = (added as VaultV2Slot).id.slice();
      }
      if (pub.r === 'stale') return 'stale';
      if (pub.r !== 'ok' || !pub.header) return 'failed';
      // Success only when the read-back header holds OUR slot and it opens to the VRK.
      const slot = pub.header.slots.find((x) => x.kind === VAULT_SLOT_RECOVERY_CODE && eq(x.id, slotId));
      const s2 = current();
      if (!slot || s2.k !== 'held') return 'failed';
      const kek = recoveryCodeKek(codeBytes);
      try {
        const vrk = openVaultSlot(kek, slot);
        const ok = eq(vrk, s2.held.vrk);
        vrk.fill(0);
        if (!ok) return 'failed';
      } catch {
        return 'failed';
      } finally {
        kek.fill(0);
      }
      deps.setRecoveryMarker(stamp.wallet, hex(slotId));
      return 'done';
    });
  }

  async function restoreWithRecoveryCode(codeBytes: Uint8Array): Promise<V2ActionResult> {
    if (codeBytes.length !== 20) return 'wrong_code';
    return serialized(async () => {
      const stamp = stampAccount(deps);
      if (!stamp) return 'stale';
      const s = current();
      if (s.k === 'blocked' && s.reason === 'needs_update') return 'needs_update';
      if (s.k === 'unsupported' || s.k === 'held') return s.k === 'held' ? 'done' : 'unavailable';
      const keys = await deps.ensureKeys();
      if (!stampStillCurrent(deps, stamp)) return 'stale';
      if (!keys || keys.wallet !== stamp.wallet) return 'unavailable';
      let r: V2Fetch;
      try {
        r = await deps.fetch();
      } catch {
        return stampStillCurrent(deps, stamp) ? 'failed' : 'stale';
      }
      if (!stampStillCurrent(deps, stamp)) return 'stale';
      // This node has no copy: try the copies OTHER nodes serve (audit W-R5-3
      // — "unreadable" may come from a peer's copy).
      let candidates: KeyVaultV2Response[];
      let fromPeer = false;
      if (r.status === 'found') {
        candidates = [r.vault];
      } else {
        let answers: PeerAnswer[] = [];
        try {
          ({ answers } = await deps.confirmAbsent());
        } catch {
          /* none */
        }
        if (!stampStillCurrent(deps, stamp)) return 'stale';
        candidates = answers.flatMap((a) => (a.kind === 'vault' ? [a.vault] : []));
        fromPeer = true;
        if (candidates.length === 0) return 'not_allowed';
      }
      const c = classifyCopies(candidates, { recoveryCode: codeBytes });
      if (!stampStillCurrent(deps, stamp)) {
        wipeOpened(c.opened);
        return 'stale';
      }
      if (c.newer) {
        // A newer-format copy exists: never adopt and republish an older one over it.
        wipeOpened(c.opened);
        setState({ k: 'blocked', reason: 'needs_update', remoteHeader: null }, stamp);
        return 'needs_update';
      }
      if (c.opened.length === 0) {
        if (c.garbage && !c.unreadable) {
          setState({ k: 'blocked', reason: 'needs_update', remoteHeader: null }, stamp);
          return 'needs_update';
        }
        return 'wrong_code';
      }
      const o = c.opened[0]!;
      // Which recovery slot opened (the marker names it).
      const kek = recoveryCodeKek(codeBytes);
      let openedId: string | null = null;
      for (const slot of o.header.slots) {
        if (slot.kind !== VAULT_SLOT_RECOVERY_CODE) continue;
        try {
          const v = openVaultSlot(kek, slot);
          const same = eq(v, o.vrk);
          v.fill(0);
          if (same) {
            openedId = hex(slot.id);
            break;
          }
        } catch {
          /* another code's slot */
        }
      }
      kek.fill(0);
      // Every copy that opened is merged in (audit W-R6-1), not just the first.
      mergeAdopt(stamp, c.opened, codeBytes, fromPeer);
      if (openedId) deps.setRecoveryMarker(stamp.wallet, openedId);
      // Our SIG slot could not open it (that is why the code was needed):
      // re-seal it under this wallet's current KEK so the next session opens
      // with the wallet alone. Only OUR SIG slot is replaced.
      const pub = await publishV2({
        edit: (header, held, k) => ({
          v: 2,
          slots: [
            ...header.slots.filter((x) => !(x.kind === VAULT_SLOT_SIG_ED25519 && eq(x.id, k.walletPubkey))),
            sealSigSlot(k.sigKek, k.walletPubkey, held.vrk),
          ],
        }),
      });
      if (pub.r === 'stale') return 'stale';
      return pub.r === 'ok' ? 'done' : 'failed';
    });
  }

  async function replace(forStamp: AccountStamp): Promise<V2ActionResult> {
    return serialized(async () => {
      if (!stampStillCurrent(deps, forStamp)) return 'stale';
      const s = current();
      if (s.k !== 'blocked' || s.reason === 'needs_update') return s.k === 'blocked' ? 'needs_update' : 'not_allowed';
      const keys = await deps.ensureKeys();
      if (!stampStillCurrent(deps, forStamp)) return 'stale';
      if (!keys || keys.wallet !== forStamp.wallet) return 'unavailable';
      // Re-read the header just before the mint: unknown slot kinds refuse it.
      let remoteHeader: VaultV2Header | null = null;
      try {
        const r = await deps.fetch();
        if (!stampStillCurrent(deps, forStamp)) return 'stale';
        if (r.status === 'not_found') {
          // Another node may still serve the vault: adopt or block on it —
          // never replace a vault that exists elsewhere.
          const peer = await adoptFromPeers(forStamp, keys);
          // Peers unreachable: Replace cannot rule out a vault held elsewhere.
          if (peer === 'unknown') return 'failed';
          if (peer !== 'none') return peer;
        }
        if (!stampStillCurrent(deps, forStamp)) return 'stale';
        if (r.status === 'found') {
          const o = openKeyVaultV2(r.vault, unlockFor(keys));
          if (o.status === 'opened') {
            // Readable after all (e.g. the node caught up): adopt, nothing replaced.
            adopt(forStamp, o.vrk, o.header, o.keyring);
            return 'adopted';
          }
          if (o.status === 'needs_update') {
            setState({ k: 'blocked', reason: 'needs_update', remoteHeader: null }, forStamp);
            return 'needs_update';
          }
          remoteHeader = o.header;
        }
      } catch {
        return stampStillCurrent(deps, forStamp) ? 'failed' : 'stale';
      }
      try {
        mintHeld(forStamp, keys, undefined, remoteHeader);
      } catch {
        // Slot kinds this client can't re-create: a new VRK would strand them.
        setState({ k: 'blocked', reason: 'needs_update', remoteHeader: null }, forStamp);
        return 'needs_update';
      }
      const pub = await publishV2({ overwrite: true });
      if (pub.r === 'stale') return 'stale';
      if (pub.r !== 'ok') return 'failed';
      // Only now: every older recovery code stopped working.
      if (stampStillCurrent(deps, forStamp)) deps.setRecoveryMarker(forStamp.wallet, null);
      return 'done';
    });
  }

  return {
    hooks: {
      restore,
      afterV1,
      publish: async () => (await serialized(() => publishV2())).r,
      ready: () => current().k === 'held',
    },
    status(): V2Status {
      const s = current();
      switch (s.k) {
        case 'held': {
          // "Has a recovery code" = this device created / opened with one that is still in the header.
          const ours = stateStamp ? deps.recoveryMarker(stateStamp.wallet) : null;
          return {
            kind: 'held',
            hasRecoverySlot: !!ours && s.held.header.slots.some((x) => x.kind === VAULT_SLOT_RECOVERY_CODE && hex(x.id) === ours),
          };
        }
        case 'blocked':
          return { kind: 'blocked', reason: s.reason };
        default:
          return { kind: s.k };
      }
    },
    createRecoveryCode,
    restoreWithRecoveryCode,
    replace,
    retry() {
      const s = current();
      if (s.k === 'blocked' || s.k === 'unsupported') setState({ k: 'idle' }, null);
      void restore();
    },
    clearSession() {
      setState({ k: 'idle' }, null);
      v1For = null;
      minting = false;
      restoring = null;
    },
  };
}
