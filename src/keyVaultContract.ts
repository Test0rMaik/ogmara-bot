/**
 * The account / v1 contract the key vault v2 engine (`keyVaultV2Core.ts`)
 * is written against — the same declarations as web 0.88.0's
 * `keyVaultCore.ts`, reduced to what the engine imports (ogmara-bot 0.42.0).
 * The bot is always one wallet; its generation changes only when a live node
 * change swaps the client (`ChannelKeyService.setClient`).
 */

/** Who a flow belongs to. */
export interface AccountStamp {
  wallet: string;
  generation: number;
}

/** The active account, as read now. */
export interface AccountDeps {
  currentWallet(): string | null;
  generation(): number;
}

/** The v1 restore result class the vault v2 first-mint rule reads (clients §8.5.1, D34). */
export type V1RestoreClass = 'empty' | 'readable' | 'other';

/**
 * Vault v2 hooks. The v2 engine keeps its own state; v1 never sets it (and the
 * other way round), except that the v2 MINT decision waits for this run's v1
 * restore class.
 */
export interface VaultV2Hooks {
  /** Restore v2 (fetch → open → merge). Called before the v1 fetch; never throws. */
  restore(): Promise<void>;
  /** The v1 restore of `stamp`'s account finished as `v1`. */
  afterV1(stamp: AccountStamp, v1: V1RestoreClass): void;
  /** Re-read, merge, seal, publish and read back v2 — before the v1 seal; `failed` stops v1. */
  publish(): Promise<'ok' | 'skip' | 'failed' | 'stale'>;
  /** v2 holds a vault root key for the account (it publishes on its own while v1 is blocked). */
  ready(): boolean;
}

/** Capture the active account, or null when signed out. */
export function stampAccount(deps: AccountDeps): AccountStamp | null {
  const wallet = deps.currentWallet();
  return wallet ? { wallet, generation: deps.generation() } : null;
}

/** Whether `stamp` still describes the active account. */
export function stampStillCurrent(deps: AccountDeps, stamp: AccountStamp): boolean {
  return deps.currentWallet() === stamp.wallet && deps.generation() === stamp.generation;
}
