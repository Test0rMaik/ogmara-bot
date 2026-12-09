import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decode } from '@msgpack/msgpack';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  VAULT_SIGN_CLAIM,
  WalletSigner,
  buildChannelEpochKeyEnvelope,
  computeChannelScope,
  computeKeyCommitment,
  decryptDmContent,
  deriveVaultKeksFromSig,
  encBindClaim,
  encBindClaimV2,
  encryptDmContent,
  generateDeviceEncKeypair,
  kemPublicKeyHex,
  openKeyVault,
  sealKeyVault,
  wrapConvKey,
  xwingRandomSeed,
  type KeyEnvelopeRecord,
  type VaultKeyring,
} from '@ogmara/sdk';
import {
  ChannelKeyService,
  DeviceIdentityError,
  EncryptedSendRefusedError,
  loadOrCreateDeviceIdentity,
  writeVerified,
  type DeviceEncIdentity,
} from './channelKeys.js';

const NET = 'testnet';
/** The wallet the identity files are bound to in these tests. */
const BOT_WALLET = 'klv1testbotwallet';
const CH = 42; // a public channel id: any member may author its keys
const toHex = (b: Uint8Array): string => Buffer.from(b).toString('hex');

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ogmara-bot-ck-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A real, fixed-key signer: deterministic signatures, as the bot's wallet. */
async function botSigner(): Promise<WalletSigner> {
  const s = await WalletSigner.fromPrivateKey(new Uint8Array(32).fill(11));
  s.network = NET;
  return s;
}

async function memberSigner(): Promise<WalletSigner> {
  const s = await WalletSigner.generate();
  s.network = NET;
  return s;
}

function identityIn(d: string): DeviceEncIdentity {
  return loadOrCreateDeviceIdentity(join(d, 'device-enc.json'), BOT_WALLET);
}

/** Turn signed key-envelope bytes into the node's `?proof=1` record (as the SDK tests do). */
function recordOf(envBytes: Uint8Array, author: string): KeyEnvelopeRecord {
  const env = decode(envBytes) as any;
  const p = decode(env.payload) as any;
  return {
    eph_pub: toHex(p.eph_pub),
    nonce: toHex(p.nonce),
    wrapped: toHex(p.wrapped),
    ...(p.wrap_alg !== undefined ? { wrap_alg: Number(p.wrap_alg), kem_ct: toHex(p.kem_ct) } : {}),
    epoch: Number(p.epoch),
    scope_kind: p.scope_kind,
    author,
    timestamp: Number(env.timestamp),
    key_commitment: p.key_commitment ? toHex(p.key_commitment) : null,
    key_ts: p.key_ts !== undefined ? Number(p.key_ts) : null,
    msg_id: toHex(env.msg_id),
    signed_envelope: Buffer.from(envBytes).toString('base64'),
    device_claim: null,
  };
}

/** A member's verified wrap of `key` at `epoch` to the bot's device (classic, or hybrid with `kem`). */
async function wrapFor(
  author: WalletSigner, bot: WalletSigner, id: DeviceEncIdentity, epoch: number, key: Uint8Array, kem = false,
) {
  const keyTs = Date.now() - 1000;
  const env = await buildChannelEpochKeyEnvelope(author, {
    network: NET, channelId: CH, epoch, key, keyTs, target: bot.address, deviceId: id.deviceId,
    encPub: Buffer.from(id.encPubHex, 'hex'),
    ...(kem ? { kemPub: Buffer.from(id.kemPubHex, 'hex') } : {}),
    pqRequired: false,
  });
  return { record: recordOf(env, author.address), keyTs, commitment: computeKeyCommitment(computeChannelScope(CH), epoch, keyTs, key) };
}

interface NodeSim {
  envelopes: Map<number, KeyEnvelopeRecord>;
  commitment: { epoch: number; state: string; key_commitment?: string; key_ts?: number; final: boolean };
  floor: number;
  features: string[];
  vault: any;
}

function fakeClient(node: NodeSim, overrides: Record<string, any> = {}): any {
  return {
    health: vi.fn(async () => ({ version: '0.156.0', network: NET, features: node.features })),
    getEncKeys: vi.fn(async () => ({ address: 'x', keys: [] })),
    publishEncKeyEnvelope: vi.fn(async () => ({})),
    getKeyEnvelope: vi.fn(async (_s: string, _d: string, _a: string, epoch?: number) => {
      const e = epoch === undefined ? undefined : node.envelopes.get(epoch);
      if (!e) throw new Error('API error (404): not found');
      return { key_scope: 'x', epoch: e.epoch, envelope: e };
    }),
    getKeyCommitment: vi.fn(async (ch: number) => ({ channel_id: ch, ...node.commitment })),
    getChannel: vi.fn(async () => ({ channel: { key_epoch_floor: node.floor } })),
    getKeyVault: vi.fn(async () => node.vault),
    syncKeyVault: vi.fn(async (v: any) => { node.vault = v; }),
    getKeyVaultV2: vi.fn(async () => ({ status: 'not_found' })),
    syncKeyVaultV2: vi.fn(async () => {}),
    ...overrides,
  };
}

function newNode(): NodeSim {
  return {
    envelopes: new Map(),
    commitment: { epoch: 0, state: 'none', final: false },
    floor: 0,
    features: ['key_commitment_v1', 'pq_kem_v1', 'key_vault_v2'],
    vault: null,
  };
}

function service(client: any, signer: WalletSigner, id: DeviceEncIdentity, warn = vi.fn()) {
  return new ChannelKeyService(client, signer, id, warn, { network: NET, statePath: join(dir, 'channel-keys-state.json') });
}

/** A message of the channel at `epoch`, encrypted under `key`. */
function frame(key: Uint8Array, epoch: number, text: string) {
  const { content, nonce } = encryptDmContent(key, computeChannelScope(CH), epoch, { text } as any);
  return { content, nonce };
}

// --- Identity ---------------------------------------------------------------------

describe('loadOrCreateDeviceIdentity (v2: post-quantum seed)', () => {
  it('creates a version-2 identity with a KEM seed, persisted 0600', () => {
    const id = identityIn(dir);
    const raw = JSON.parse(readFileSync(join(dir, 'device-enc.json'), 'utf8'));
    expect(raw.version).toBe(2);
    expect(raw.kemSeedHex).toMatch(/^[0-9a-f]{64}$/);
    expect(id.kemPubHex).toBe(kemPublicKeyHex(Buffer.from(raw.kemSeedHex, 'hex')).toLowerCase());
    expect(statSync(join(dir, 'device-enc.json')).mode & 0o777).toBe(0o600);
    expect(identityIn(dir)).toEqual(id);
  });

  it('upgrades a version-1 file in place, keeping the device id and X25519 key', () => {
    const { privateKey } = generateDeviceEncKeypair();
    const path = join(dir, 'device-enc.json');
    writeFileSync(path, JSON.stringify({ version: 1, deviceId: 'ab'.repeat(32), encPrivHex: toHex(privateKey) }));
    const id = loadOrCreateDeviceIdentity(path, BOT_WALLET);
    expect(id.deviceId).toBe('ab'.repeat(32));
    expect(toHex(id.encPriv)).toBe(toHex(privateKey));
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    expect(raw).toMatchObject({ version: 2, deviceId: 'ab'.repeat(32), encPrivHex: toHex(privateKey) });
    // A second load returns the same seed (never a new one).
    expect(loadOrCreateDeviceIdentity(path, BOT_WALLET).kemPubHex).toBe(id.kemPubHex);
  });

  it('refuses corrupt files instead of minting a new identity', () => {
    const path = join(dir, 'device-enc.json');
    for (const body of [
      'not json',
      JSON.stringify({ version: 3, deviceId: 'ab', encPrivHex: '00'.repeat(32) }),
      JSON.stringify({ version: 1, deviceId: 'ab', encPrivHex: 'zz' }),
      JSON.stringify({ version: 2, deviceId: 'ab', encPrivHex: '11'.repeat(32) }),
      JSON.stringify({ version: 2, deviceId: 'ab', encPrivHex: '11'.repeat(32), kemSeedHex: '22'.repeat(16) }),
    ]) {
      writeFileSync(path, body);
      expect(() => loadOrCreateDeviceIdentity(path, BOT_WALLET)).toThrow(DeviceIdentityError);
      expect(readFileSync(path, 'utf8')).toBe(body); // untouched
    }
  });
});

// --- Binding ----------------------------------------------------------------------

/** A registry row for `id`, wallet-signed the way the node serves it (v1 or v2). */
async function row(signer: WalletSigner, id: DeviceEncIdentity, v2: boolean, kemPubHex = id.kemPubHex) {
  const ts = 1_700_000_000_000;
  if (!v2) {
    const sig = await signer.signKleverMessage(new TextEncoder().encode(encBindClaim(id.encPubHex, id.deviceId, signer.address, ts, NET)));
    return { device_id: id.deviceId, enc_pub: id.encPubHex, created_at: 1, ts, bound: true, wallet_signature: Buffer.from(sig).toString('base64') };
  }
  const claim = encBindClaimV2(id.encPubHex, id.deviceId, 1, kemPubHex, signer.address, ts, NET);
  const sig = Buffer.from(await signer.signKleverMessage(new TextEncoder().encode(claim))).toString('base64');
  return {
    device_id: id.deviceId, enc_pub: id.encPubHex, created_at: 1, ts, bound: true, wallet_signature: sig,
    claim_version: 2, kem_alg: 1, kem_pub: kemPubHex, kem_ts: ts, kem_wallet_signature: sig, kem_bound: true,
  };
}

function publishedPayload(client: any): Record<string, unknown> {
  const env = decode(client.publishEncKeyEnvelope.mock.calls[0][1]) as any;
  return decode(env.payload) as Record<string, unknown>;
}

describe('ChannelKeyService.ensureBinding', () => {
  it('does nothing when the node lists this device bound with its KEM key', async () => {
    const signer = await botSigner();
    const id = identityIn(dir);
    const r = await row(signer, id, true);
    const client = fakeClient(newNode(), { getEncKeys: vi.fn(async () => ({ address: signer.address, keys: [r] })) });
    expect(await service(client, signer, id).ensureBinding(signer.address)).toBe('bound');
    expect(client.publishEncKeyEnvelope).not.toHaveBeenCalled();
  });

  it('re-binds v2 (with kem_pub) when a pq_kem_v1 node lists only a v1 binding', async () => {
    const signer = await botSigner();
    const id = identityIn(dir);
    const r = await row(signer, id, false);
    const client = fakeClient(newNode(), { getEncKeys: vi.fn(async () => ({ address: signer.address, keys: [r] })) });
    expect(await service(client, signer, id).ensureBinding(signer.address)).toBe('published');
    expect(publishedPayload(client)).toMatchObject({ kem_alg: 1, kem_pub: id.kemPubHex });
  });

  it('a v1 binding is enough on a node without pq_kem_v1, and a missing row gets a v1 binding there', async () => {
    const signer = await botSigner();
    const id = identityIn(dir);
    const node = newNode();
    node.features = ['key_commitment_v1'];
    const bound = fakeClient(node, { getEncKeys: vi.fn(async () => ({ address: signer.address, keys: [await row(signer, id, false)] })) });
    expect(await service(bound, signer, id).ensureBinding(signer.address)).toBe('bound');
    const missing = fakeClient(node);
    expect(await service(missing, signer, id).ensureBinding(signer.address)).toBe('published');
    expect(publishedPayload(missing).kem_pub).toBeUndefined();
  });

  it('backs off a re-bind whose row still does not verify — across restarts (persisted)', async () => {
    const signer = await botSigner();
    const id = identityIn(dir);
    const client = fakeClient(newNode());
    expect(await service(client, signer, id).ensureBinding(signer.address)).toBe('published');
    // A "restart": a new service, same state file; the row still is not listed.
    expect(await service(client, signer, id).ensureBinding(signer.address)).toBe('postponed');
    expect(client.publishEncKeyEnvelope).toHaveBeenCalledTimes(1);
    const state = JSON.parse(readFileSync(join(dir, 'channel-keys-state.json'), 'utf8'));
    expect(state.rebind.attempts).toBe(1);
    expect(state.rebind.nextAt).toBeGreaterThan(Date.now() + 3_500_000);
  });

  it('postpones (never downgrades to v1) when /health does not answer', async () => {
    const signer = await botSigner();
    const id = identityIn(dir);
    const client = fakeClient(newNode(), { health: vi.fn(async () => { throw new Error('down'); }) });
    expect(await service(client, signer, id).ensureBinding(signer.address)).toBe('postponed');
    expect(client.publishEncKeyEnvelope).not.toHaveBeenCalled();
  });

  it('a revoked device key is reported, never retried or re-bound silently', async () => {
    const signer = await botSigner();
    const id = identityIn(dir);
    const warn = vi.fn();
    const client = fakeClient(newNode(), {
      publishEncKeyEnvelope: vi.fn(async () => { throw new Error('API error (400): {"error":"enc_key_revoked"}'); }),
    });
    expect(await service(client, signer, id, warn).ensureBinding(signer.address)).toBe('failed');
    expect(warn.mock.calls.flat().join(' ')).toMatch(/REVOKED/);
  });

  it('another wallet-signed KEM key for this enc key: reported, nothing published', async () => {
    const signer = await botSigner();
    const id = identityIn(dir);
    const otherKem = kemPublicKeyHex(xwingRandomSeed()).toLowerCase();
    const warn = vi.fn();
    const client = fakeClient(newNode(), {
      getEncKeys: vi.fn(async () => ({ address: signer.address, keys: [await row(signer, id, true, otherKem)] })),
    });
    expect(await service(client, signer, id, warn).ensureBinding(signer.address)).toBe('failed');
    expect(client.publishEncKeyEnvelope).not.toHaveBeenCalled();
    expect(warn.mock.calls.flat().join(' ')).toMatch(/ANOTHER post-quantum key/);
  });
});

// --- Read path ---------------------------------------------------------------------

describe('ChannelKeyService read path (verified keys only)', () => {
  it('decrypts with a verified classic wrap, and with a hybrid (X-Wing) wrap', async () => {
    for (const kem of [false, true]) {
      const signer = await botSigner();
      const author = await memberSigner();
      const id = identityIn(mkdtempSync(join(dir, 'k')));
      const key = new Uint8Array(32).fill(kem ? 9 : 8);
      const node = newNode();
      node.envelopes.set(3, (await wrapFor(author, signer, id, 3, key, kem)).record);
      node.commitment = { epoch: 3, state: 'arbitrated', final: false };
      const svc = service(fakeClient(node), signer, id);
      const f = frame(key, 3, 'hello');
      expect(await svc.decryptChannelMessage(CH, f.content, f.nonce, 3)).toEqual({ text: 'hello' });
    }
  });

  it('refuses a wrap whose signed envelope does not match the served blob (hostile node)', async () => {
    const signer = await botSigner();
    const author = await memberSigner();
    const id = identityIn(dir);
    const key = new Uint8Array(32).fill(8);
    const node = newNode();
    const { record } = await wrapFor(author, signer, id, 3, key);
    // The node swaps in a wrap of ANOTHER key under the signed record.
    const evil = wrapConvKey(new Uint8Array(32).fill(1), Buffer.from(id.encPubHex, 'hex'), computeChannelScope(CH));
    node.envelopes.set(3, { ...record, eph_pub: toHex(evil.ephPub), nonce: toHex(evil.nonce), wrapped: toHex(evil.wrapped) });
    node.commitment = { epoch: 3, state: 'arbitrated', final: false };
    const svc = service(fakeClient(node), signer, id);
    const f = frame(new Uint8Array(32).fill(1), 3, 'pwned');
    expect(await svc.decryptChannelMessage(CH, f.content, f.nonce, 3)).toBe('waiting');
  });

  it('a junk frame never evicts a held key; a burst of fake epochs stays within the per-channel fetch budget', async () => {
    const signer = await botSigner();
    const author = await memberSigner();
    const id = identityIn(dir);
    const key = new Uint8Array(32).fill(8);
    const node = newNode();
    node.envelopes.set(3, (await wrapFor(author, signer, id, 3, key)).record);
    node.commitment = { epoch: 3, state: 'arbitrated', final: false };
    const client = fakeClient(node);
    const svc = service(client, signer, id);
    const good = frame(key, 3, 'ok');
    expect(await svc.decryptChannelMessage(CH, good.content, good.nonce, 3)).toEqual({ text: 'ok' });
    const junk = frame(new Uint8Array(32).fill(2), 3, 'junk');
    expect(await svc.decryptChannelMessage(CH, junk.content, junk.nonce, 3)).toBe('error');
    expect(await svc.decryptChannelMessage(CH, good.content, good.nonce, 3)).toEqual({ text: 'ok' });
    const calls = client.getKeyEnvelope.mock.calls.length;
    for (let e = 100; e < 110; e++) await svc.decryptChannelMessage(CH, good.content, good.nonce, e);
    // At most the per-channel budget, whatever the number of junk epochs.
    expect(client.getKeyEnvelope.mock.calls.length - calls).toBeLessThanOrEqual(ChannelKeyService.FETCHES_PER_WINDOW);
  });

  it('never fetches for a malformed or far-too-high epoch from a message payload', async () => {
    const signer = await botSigner();
    const id = identityIn(dir);
    const node = newNode();
    node.commitment = { epoch: 3, state: 'arbitrated', final: false };
    const client = fakeClient(node);
    const svc = service(client, signer, id);
    const f = frame(new Uint8Array(32).fill(1), 3, 'x');
    for (const e of [-1, 1.5, Number.MAX_SAFE_INTEGER + 2, 3 + 257]) {
      expect(await svc.decryptChannelMessage(CH, f.content, f.nonce, e)).toBe('waiting');
    }
    expect(client.getKeyEnvelope).not.toHaveBeenCalled();
  });
});

// --- Send path ---------------------------------------------------------------------

describe('ChannelKeyService send path', () => {
  async function ready(final: boolean) {
    const signer = await botSigner();
    const author = await memberSigner();
    const id = identityIn(dir);
    const key = new Uint8Array(32).fill(8);
    const node = newNode();
    const w = await wrapFor(author, signer, id, 3, key);
    node.envelopes.set(3, w.record);
    node.commitment = { epoch: 3, state: 'arbitrated', key_commitment: toHex(w.commitment), key_ts: w.keyTs, final };
    const client = fakeClient(node);
    const svc = service(client, signer, id);
    const f = frame(key, 3, 'cmd');
    expect(await svc.decryptChannelMessage(CH, f.content, f.nonce, 3)).toEqual({ text: 'cmd' });
    return { svc, node, key, client };
  }

  it('returns null for a channel it holds no key for (plain channel)', async () => {
    const signer = await botSigner();
    const svc = service(fakeClient(newNode()), signer, identityIn(dir));
    expect(await svc.encryptedReplyEnvelope(CH, 'hi', [])).toBeNull();
  });

  it('replies under the newest FINAL verified key (decryptable by members)', async () => {
    const { svc, key } = await ready(true);
    const bytes = await svc.encryptedReplyEnvelope(CH, 'pong', []);
    expect(bytes).toBeInstanceOf(Uint8Array);
    const env = decode(bytes!) as any;
    const p = decode(env.payload) as any;
    expect(Number(p.key_epoch)).toBe(3);
    // A member holding the channel key reads the reply.
    expect(decryptDmContent(key, computeChannelScope(CH), 3, p.enc_content, p.enc_nonce).text).toBe('pong');
  });

  it('refuses (throws, never plaintext) while the newest key is not final', async () => {
    const { svc } = await ready(false);
    await expect(svc.encryptedReplyEnvelope(CH, 'pong', [])).rejects.toBeInstanceOf(EncryptedSendRefusedError);
  });

  it('refuses when the node winner is a key this bot does not hold, or below the floor, or legacy', async () => {
    const a = await ready(true);
    a.node.commitment = { ...a.node.commitment, key_commitment: 'ab'.repeat(32) };
    await expect(a.svc.encryptedReplyEnvelope(CH, 'x', [])).rejects.toBeInstanceOf(EncryptedSendRefusedError);
    a.node.commitment = { epoch: 3, state: 'legacy', final: true };
    await expect(a.svc.encryptedReplyEnvelope(CH, 'x', [])).rejects.toBeInstanceOf(EncryptedSendRefusedError);
  });

  it('refuses when the channel cannot be checked (never assumes floor 0)', async () => {
    const { svc, client } = await ready(true);
    client.getChannel.mockImplementation(async () => { throw new Error('down'); });
    await expect(svc.encryptedReplyEnvelope(CH, 'x', [])).rejects.toBeInstanceOf(EncryptedSendRefusedError);
  });

  it('is paused after a live node.network change', async () => {
    const { svc, client } = await ready(true);
    svc.setClient(client, 'mainnet');
    await expect(svc.encryptedReplyEnvelope(CH, 'x', [])).rejects.toBeInstanceOf(EncryptedSendRefusedError);
  });
});

// --- Vaults -------------------------------------------------------------------------

describe('ChannelKeyService key vault', () => {
  async function v1Key(signer: WalletSigner): Promise<Uint8Array> {
    return deriveVaultKeksFromSig(await signer.signKleverMessage(new TextEncoder().encode(VAULT_SIGN_CLAIM))).v1Bk;
  }

  it('restores keys (aliases included) from v1 and backs up by merging, keeping DM keys and other entries', async () => {
    const signer = await botSigner();
    const author = await memberSigner();
    const id = identityIn(dir);
    const bk = await v1Key(signer);
    const scopeHex = toHex(computeChannelScope(CH));
    const restored = new Uint8Array(32).fill(5);
    const kr: VaultKeyring = {
      conv: { dmname: new Uint8Array(32).fill(3) },
      chan: { [`${scopeHex}:2`]: restored, [`${scopeHex}:2#alt5`]: new Uint8Array(32).fill(6), opaque_thing: new Uint8Array(32).fill(4) },
    };
    const node = newNode();
    node.vault = sealKeyVault(bk, kr);
    const client = fakeClient(node);
    const svc = service(client, signer, id);
    await svc.restoreFromVault();
    const old = frame(restored, 2, 'from vault');
    expect(await svc.decryptChannelMessage(CH, old.content, old.nonce, 2)).toEqual({ text: 'from vault' });
    expect(client.getKeyEnvelope).not.toHaveBeenCalled();

    // A newly fetched verified key → a backup that keeps everything else.
    const key = new Uint8Array(32).fill(8);
    node.envelopes.set(3, (await wrapFor(author, signer, id, 3, key)).record);
    node.commitment = { epoch: 3, state: 'arbitrated', final: false };
    const f = frame(key, 3, 'new');
    expect(await svc.decryptChannelMessage(CH, f.content, f.nonce, 3)).toEqual({ text: 'new' });
    await vi.waitFor(() => expect(client.syncKeyVault).toHaveBeenCalled());
    const after = openKeyVault(bk, node.vault);
    expect(toHex(after.conv.dmname!)).toBe(toHex(kr.conv.dmname!));
    expect(toHex(after.chan[`${scopeHex}:2`]!)).toBe(toHex(restored));
    expect(after.chan.opaque_thing).toBeDefined();
    expect(Object.keys(after.chan).some((n) => n.startsWith(`${scopeHex}:3`))).toBe(true);
  });

  it('a vault seen before (persisted) is never replaced after a 404 — also after a restart', async () => {
    const signer = await botSigner();
    const author = await memberSigner();
    const id = identityIn(dir);
    const node = newNode();
    node.vault = sealKeyVault(await v1Key(signer), { conv: {}, chan: {} });
    await service(fakeClient(node), signer, id).restoreFromVault(); // marks it seen
    node.vault = null; // a node that has not synced it
    const client = fakeClient(node);
    const svc = service(client, signer, id); // "restart"
    await svc.restoreFromVault();
    const key = new Uint8Array(32).fill(8);
    node.envelopes.set(3, (await wrapFor(author, signer, id, 3, key)).record);
    node.commitment = { epoch: 3, state: 'arbitrated', final: false };
    const f = frame(key, 3, 'x');
    await svc.decryptChannelMessage(CH, f.content, f.nonce, 3);
    await new Promise((r) => setTimeout(r, 50));
    expect(client.syncKeyVault).not.toHaveBeenCalled();
  });

  it('never mints a vault v2 on a 404 (only adopts one another client created)', async () => {
    const signer = await botSigner();
    const id = identityIn(dir);
    const client = fakeClient(newNode());
    const svc = service(client, signer, id);
    await svc.restoreFromVault();
    await new Promise((r) => setTimeout(r, 50));
    expect(client.syncKeyVaultV2).not.toHaveBeenCalled();
  });
});

// --- Round-1 audit fixes ---------------------------------------------------------------

describe('ChannelKeyService audit fixes (0.42.0 round 1)', () => {
  async function setup() {
    const signer = await botSigner();
    const author = await memberSigner();
    const id = identityIn(dir);
    const key = new Uint8Array(32).fill(8);
    const node = newNode();
    const w = await wrapFor(author, signer, id, 3, key);
    node.envelopes.set(3, w.record);
    node.commitment = { epoch: 3, state: 'arbitrated', key_commitment: toHex(w.commitment), key_ts: w.keyTs, final: true };
    return { signer, author, id, key, node, w };
  }

  it('never creates a v1 vault after a "not found", even on a fresh install (W1)', async () => {
    const { signer, id, key, node } = await setup();
    const client = fakeClient(node);
    const svc = service(client, signer, id);
    await svc.restoreFromVault();
    const f = frame(key, 3, 'x');
    expect(await svc.decryptChannelMessage(CH, f.content, f.nonce, 3)).toEqual({ text: 'x' });
    await new Promise((r) => setTimeout(r, 50));
    expect(client.syncKeyVault).not.toHaveBeenCalled();
  });

  it('re-fetching bytes already held (junk frames) does not publish the vault again (W2)', async () => {
    const { signer, id, key, node } = await setup();
    node.vault = sealKeyVault(
      deriveVaultKeksFromSig(await signer.signKleverMessage(new TextEncoder().encode(VAULT_SIGN_CLAIM))).v1Bk,
      { conv: {}, chan: {} },
    );
    const client = fakeClient(node);
    const svc = service(client, signer, id);
    await svc.restoreFromVault();
    const good = frame(key, 3, 'ok');
    await svc.decryptChannelMessage(CH, good.content, good.nonce, 3);
    await vi.waitFor(() => expect(client.syncKeyVault).toHaveBeenCalledTimes(1));
    const now = Date.now();
    const spy = vi.spyOn(Date, 'now');
    try {
      for (let i = 1; i <= 3; i++) {
        spy.mockReturnValue(now + i * 20_000); // past the fetch cooldown each time
        const junk = frame(new Uint8Array(32).fill(2), 3, 'junk');
        expect(await svc.decryptChannelMessage(CH, junk.content, junk.nonce, 3)).toBe('error');
      }
    } finally {
      spy.mockRestore();
    }
    expect(client.getKeyEnvelope.mock.calls.length).toBeGreaterThanOrEqual(3);
    await new Promise((r) => setTimeout(r, 50));
    expect(client.syncKeyVault).toHaveBeenCalledTimes(1);
  });

  it('two commands arriving together in a new epoch are both decrypted with one fetch (W3)', async () => {
    const { signer, id, key, node } = await setup();
    const client = fakeClient(node);
    const svc = service(client, signer, id);
    const a = frame(key, 3, 'a');
    const b = frame(key, 3, 'b');
    const [ra, rb] = await Promise.all([
      svc.decryptChannelMessage(CH, a.content, a.nonce, 3),
      svc.decryptChannelMessage(CH, b.content, b.nonce, 3),
    ]);
    expect(ra).toEqual({ text: 'a' });
    expect(rb).toEqual({ text: 'b' });
    expect(client.getKeyEnvelope).toHaveBeenCalledTimes(1);
  });

  it('after a restart with vault-only keys, a reply re-verifies its own slot (no cooldown) and is sent', async () => {
    const { signer, id, key, node } = await setup();
    const bk = deriveVaultKeksFromSig(await signer.signKleverMessage(new TextEncoder().encode(VAULT_SIGN_CLAIM))).v1Bk;
    node.vault = sealKeyVault(bk, { conv: {}, chan: { [`${toHex(computeChannelScope(CH))}:3`]: key } });
    const client = fakeClient(node);
    const svc = service(client, signer, id);
    await svc.restoreFromVault();
    const f = frame(key, 3, 'cmd');
    expect(await svc.decryptChannelMessage(CH, f.content, f.nonce, 3)).toEqual({ text: 'cmd' });
    expect(client.getKeyEnvelope).not.toHaveBeenCalled(); // read from the vault copy
    const bytes = await svc.encryptedReplyEnvelope(CH, 'pong', []);
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(client.getKeyEnvelope).toHaveBeenCalledTimes(1);
  });

  it('a commitment-less (legacy) epoch is readable, but replies under it are refused', async () => {
    const signer = await botSigner();
    const id = identityIn(dir);
    const key = new Uint8Array(32).fill(4);
    const w = wrapConvKey(key, Buffer.from(id.encPubHex, 'hex'), computeChannelScope(CH));
    const node = newNode();
    node.envelopes.set(2, {
      eph_pub: toHex(w.ephPub), nonce: toHex(w.nonce), wrapped: toHex(w.wrapped),
      epoch: 2, scope_kind: 1, author: 'klv1someone', timestamp: 1,
    } as KeyEnvelopeRecord);
    node.commitment = { epoch: 2, state: 'legacy', final: false };
    const svc = service(fakeClient(node), signer, id);
    const f = frame(key, 2, 'old');
    expect(await svc.decryptChannelMessage(CH, f.content, f.nonce, 2)).toEqual({ text: 'old' });
    await expect(svc.encryptedReplyEnvelope(CH, 'x', [])).rejects.toBeInstanceOf(EncryptedSendRefusedError);
  });

  it('keeps the v1 identity file as .v1.bak when upgrading', () => {
    const { privateKey } = generateDeviceEncKeypair();
    const path = join(dir, 'device-enc.json');
    const v1 = JSON.stringify({ version: 1, deviceId: 'cd'.repeat(32), encPrivHex: toHex(privateKey) });
    writeFileSync(path, v1, { mode: 0o600 });
    loadOrCreateDeviceIdentity(path, BOT_WALLET);
    expect(readFileSync(`${path}.v1.bak`, 'utf8')).toBe(v1);
  });

  it('a corrupt state file counts both vaults as seen (a 404 then blocks, never empties)', async () => {
    const { signer, id, key, node } = await setup();
    writeFileSync(join(dir, 'channel-keys-state.json'), '{ broken');
    const warn = vi.fn();
    const svc = service(fakeClient(node), signer, id, warn);
    await svc.restoreFromVault();
    expect(warn.mock.calls.flat().join(' ')).toMatch(/corrupt/);
    expect(warn.mock.calls.flat().join(' ')).toMatch(/read before/);
    const f = frame(key, 3, 'x');
    expect(await svc.decryptChannelMessage(CH, f.content, f.nonce, 3)).toEqual({ text: 'x' });
  });
});

describe('ChannelKeyService security fixes (0.42.0 round 1)', () => {
  it('an unreadable identity file stops the start — never a new identity over it (W2)', () => {
    if (process.getuid?.() === 0) return; // root reads 0o000 files
    const path = join(dir, 'device-enc.json');
    const id = loadOrCreateDeviceIdentity(path, BOT_WALLET);
    chmodSync(path, 0o000);
    try {
      expect(() => loadOrCreateDeviceIdentity(path, BOT_WALLET)).toThrow(DeviceIdentityError);
    } finally {
      chmodSync(path, 0o600);
    }
    expect(loadOrCreateDeviceIdentity(path, BOT_WALLET).deviceId).toBe(id.deviceId);
  });

  it('rolling back to the v1 file and upgrading again keeps the SAME KEM seed (W1)', () => {
    const { privateKey } = generateDeviceEncKeypair();
    const path = join(dir, 'device-enc.json');
    writeFileSync(path, JSON.stringify({ version: 1, deviceId: 'ef'.repeat(32), encPrivHex: toHex(privateKey) }));
    const first = loadOrCreateDeviceIdentity(path, BOT_WALLET);
    writeFileSync(path, readFileSync(`${path}.v1.bak`, 'utf8')); // the documented rollback
    const again = loadOrCreateDeviceIdentity(path, BOT_WALLET);
    expect(again.kemPubHex).toBe(first.kemPubHex);
    expect(again.deviceId).toBe(first.deviceId);
  });

  it('an identity bound to another wallet is refused (one identity per account, W4)', () => {
    const path = join(dir, 'device-enc.json');
    loadOrCreateDeviceIdentity(path, BOT_WALLET);
    expect(() => loadOrCreateDeviceIdentity(path, 'klv1otherwallet')).toThrow(/belongs to wallet/);
  });

  it('junk epochs cannot hold the fetch budget against the node\'s newest epoch (W3)', async () => {
    const signer = await botSigner();
    const author = await memberSigner();
    const id = identityIn(dir);
    const key = new Uint8Array(32).fill(8);
    const node = newNode();
    node.envelopes.set(3, (await wrapFor(author, signer, id, 3, key)).record);
    node.commitment = { epoch: 3, state: 'arbitrated', final: false };
    const svc = service(fakeClient(node), signer, id);
    const junk = frame(new Uint8Array(32).fill(2), 50, 'junk');
    for (let e = 50; e < 60; e++) await svc.decryptChannelMessage(CH, junk.content, junk.nonce, e);
    const real = frame(key, 3, 'real');
    expect(await svc.decryptChannelMessage(CH, real.content, real.nonce, 3)).toEqual({ text: 'real' });
  });
});

describe('ChannelKeyService spec fixes (0.42.0 round 1)', () => {
  it('an encrypted channel with an empty keyring refuses — never a plaintext reply (W2)', async () => {
    const signer = await botSigner();
    const node = newNode();
    const client = fakeClient(node, {
      getChannel: vi.fn(async () => ({ channel: { key_epoch_floor: 0, channel_type: 0, encryption_enabled: true } })),
    });
    const svc = service(client, signer, identityIn(dir));
    await expect(svc.encryptedReplyEnvelope(CH, 'hi', [])).rejects.toBeInstanceOf(EncryptedSendRefusedError);
    // And when the channel cannot be checked, nothing goes out either.
    const down = fakeClient(newNode(), { getChannel: vi.fn(async () => { throw new Error('down'); }) });
    await expect(service(down, signer, identityIn(dir)).encryptedReplyEnvelope(CH, 'hi', [])).rejects.toBeInstanceOf(EncryptedSendRefusedError);
  });

  it('junk frames at the node\'s newest epoch fetch at most once per cooldown (W3)', async () => {
    const signer = await botSigner();
    const author = await memberSigner();
    const id = identityIn(dir);
    const key = new Uint8Array(32).fill(8);
    const node = newNode();
    node.envelopes.set(3, (await wrapFor(author, signer, id, 3, key)).record);
    node.commitment = { epoch: 3, state: 'arbitrated', final: false };
    const client = fakeClient(node);
    const svc = service(client, signer, id);
    const junk = frame(new Uint8Array(32).fill(2), 3, 'junk');
    for (let i = 0; i < 10; i++) await svc.decryptChannelMessage(CH, junk.content, junk.nonce, 3);
    expect(client.getKeyEnvelope).toHaveBeenCalledTimes(1);
  });
});

describe('ChannelKeyService auditor notes (0.42.0)', () => {
  it('a corrupt .kem seed file stops the start — never a new seed over it', () => {
    const path = join(dir, 'device-enc.json');
    const { privateKey } = generateDeviceEncKeypair();
    writeFileSync(path, JSON.stringify({ version: 1, deviceId: 'aa'.repeat(32), encPrivHex: toHex(privateKey) }));
    writeFileSync(`${path}.kem`, '{ broken');
    expect(() => loadOrCreateDeviceIdentity(path, BOT_WALLET)).toThrow(DeviceIdentityError);
    expect(readFileSync(`${path}.kem`, 'utf8')).toBe('{ broken');
  });

  it('a seed for another device key is kept aside and restored with that identity', () => {
    const path = join(dir, 'device-enc.json');
    const { privateKey } = generateDeviceEncKeypair();
    const v1 = JSON.stringify({ version: 1, deviceId: 'bb'.repeat(32), encPrivHex: toHex(privateKey) });
    writeFileSync(path, v1);
    const first = loadOrCreateDeviceIdentity(path, BOT_WALLET);
    // The operator moves the identity aside; a fresh one is created...
    rmSync(path);
    const fresh = loadOrCreateDeviceIdentity(path, BOT_WALLET);
    expect(fresh.deviceId).not.toBe(first.deviceId);
    // ...and later restores the OLD v1 file: its original seed comes back.
    writeFileSync(path, v1);
    expect(loadOrCreateDeviceIdentity(path, BOT_WALLET).kemPubHex).toBe(first.kemPubHex);
  });

  it('a write error is a clean DeviceIdentityError, and no temp copy is left', () => {
    if (process.getuid?.() === 0) return;
    const sub = join(dir, 'ro');
    mkdirSync(sub);
    chmodSync(sub, 0o500);
    try {
      expect(() => loadOrCreateDeviceIdentity(join(sub, 'device-enc.json'), BOT_WALLET)).toThrow(DeviceIdentityError);
    } finally {
      chmodSync(sub, 0o700);
    }
    expect(readdirSync(sub)).toEqual([]);
  });
});

describe('ChannelKeyService re-audit round 2 (0.42.0)', () => {
  it('swapping in another v2 identity keeps the first seed; rolling back to its v1 file restores it (W1)', () => {
    const path = join(dir, 'device-enc.json');
    const { privateKey } = generateDeviceEncKeypair();
    const v1A = JSON.stringify({ version: 1, deviceId: 'a1'.repeat(32), encPrivHex: toHex(privateKey) });
    writeFileSync(path, v1A);
    const a = loadOrCreateDeviceIdentity(path, BOT_WALLET);
    // Another v2 identity C (same wallet) is put in place and started.
    const cDir = mkdtempSync(join(dir, 'c'));
    loadOrCreateDeviceIdentity(join(cDir, 'device-enc.json'), BOT_WALLET);
    writeFileSync(path, readFileSync(join(cDir, 'device-enc.json'), 'utf8'));
    loadOrCreateDeviceIdentity(path, BOT_WALLET);
    // Rollback to A's v1 file: A's original seed must come back.
    writeFileSync(path, v1A);
    expect(loadOrCreateDeviceIdentity(path, BOT_WALLET).kemPubHex).toBe(a.kemPubHex);
  });

  it('a failed rename leaves no temp copy of the secret behind (N1)', () => {
    const sub = join(dir, 'x');
    mkdirSync(join(sub, 'target'), { recursive: true }); // renaming a file onto a directory fails
    expect(() => writeVerified(join(sub, 'target'), 'secret', 'test file')).toThrow(/could not write/);
    expect(readdirSync(sub)).toEqual(['target']); // the temp copy was removed
  });
});

describe('ChannelKeyService re-audit round 3 (0.42.0)', () => {
  it('every seed ever written for one device key stays on disk across repeated swaps (W2)', () => {
    // The same v1 file upgraded in three data directories → three seeds.
    const { privateKey } = generateDeviceEncKeypair();
    const v1 = JSON.stringify({ version: 1, deviceId: 'd1'.repeat(32), encPrivHex: toHex(privateKey) });
    const dirs = [0, 1, 2].map((i) => mkdtempSync(join(dir, `d${i}`)));
    const pubs = dirs.map((d) => {
      writeFileSync(join(d, 'device-enc.json'), v1);
      return loadOrCreateDeviceIdentity(join(d, 'device-enc.json'), BOT_WALLET).kemPubHex;
    });
    expect(new Set(pubs).size).toBe(3);
    // Swap the other two identities into dirs[0], one after the other.
    const target = join(dirs[0]!, 'device-enc.json');
    for (const other of [dirs[1]!, dirs[2]!]) {
      writeFileSync(target, readFileSync(join(other, 'device-enc.json'), 'utf8'));
      loadOrCreateDeviceIdentity(target, BOT_WALLET);
    }
    const onDisk = readdirSync(dirs[0]!)
      .filter((n) => n === 'device-enc.json.kem' || n.startsWith('device-enc.json.kem.'))
      .map((n) => kemPublicKeyHex(Buffer.from(JSON.parse(readFileSync(join(dirs[0]!, n), 'utf8')).kemSeedHex, 'hex')).toLowerCase());
    for (const p of pubs) expect(onDisk).toContain(p);
  });

  it('a different .v1.bak is kept under its fingerprint, never replaced', () => {
    const path = join(dir, 'device-enc.json');
    const mk = (id: string) => JSON.stringify({ version: 1, deviceId: id.repeat(32), encPrivHex: toHex(generateDeviceEncKeypair().privateKey) });
    const a = mk('aa');
    const b = mk('bb');
    writeFileSync(path, a);
    loadOrCreateDeviceIdentity(path, BOT_WALLET);
    writeFileSync(path, b);
    loadOrCreateDeviceIdentity(path, BOT_WALLET);
    const backups = readdirSync(dir).filter((n) => n.startsWith('device-enc.json.v1.bak')).map((n) => readFileSync(join(dir, n), 'utf8'));
    expect(backups).toContain(a);
    expect(backups).toContain(b);
  });

  it('a device id that is not 64 hex characters is refused', () => {
    const path = join(dir, 'device-enc.json');
    writeFileSync(path, JSON.stringify({ version: 1, deviceId: '../x', encPrivHex: toHex(generateDeviceEncKeypair().privateKey) }));
    expect(() => loadOrCreateDeviceIdentity(path, BOT_WALLET)).toThrow(DeviceIdentityError);
  });
});

describe('ChannelKeyService re-audit round 4 (0.42.0)', () => {
  it('a first install into a directory that does not exist yet starts (W1)', () => {
    const path = join(dir, 'keys', 'nested', 'device-enc.json');
    const id = loadOrCreateDeviceIdentity(path, BOT_WALLET);
    expect(loadOrCreateDeviceIdentity(path, BOT_WALLET).kemPubHex).toBe(id.kemPubHex);
  });

  it('a device key whose seed file belongs to another wallet is refused (N6)', () => {
    const path = join(dir, 'device-enc.json');
    const v1 = JSON.stringify({ version: 1, deviceId: 'e1'.repeat(32), encPrivHex: toHex(generateDeviceEncKeypair().privateKey) });
    writeFileSync(path, v1);
    loadOrCreateDeviceIdentity(path, BOT_WALLET);
    writeFileSync(path, v1); // the same v1 file, now run under another wallet
    expect(() => loadOrCreateDeviceIdentity(path, 'klv1otherwallet')).toThrow(/used for wallet/);
  });
});

describe('ChannelKeyService 0.42.1', () => {
  it('a key planted in a PLAINTEXT channel does not mute plain replies', async () => {
    const signer = await botSigner();
    const author = await memberSigner();
    const id = identityIn(dir);
    const node = newNode();
    // A member wraps a key to the bot in a plaintext channel (the node accepts it).
    node.envelopes.set(3, (await wrapFor(author, signer, id, 3, new Uint8Array(32).fill(8))).record);
    node.commitment = { epoch: 3, state: 'arbitrated', final: false };
    const client = fakeClient(node, {
      getChannel: vi.fn(async () => ({ channel: { key_epoch_floor: 0, channel_type: 0, encryption_enabled: false } })),
    });
    const svc = service(client, signer, id);
    // The bot fetched it (e.g. via a junk frame) — but never decrypted a real message there.
    const junk = frame(new Uint8Array(32).fill(2), 3, 'junk');
    expect(await svc.decryptChannelMessage(CH, junk.content, junk.nonce, 3)).toBe('error');
    expect(await svc.encryptedReplyEnvelope(CH, 'hi', [])).toBeNull(); // plain reply allowed
  });

  it('a message decrypted in a channel makes the reply to it encrypted, whatever the record says', async () => {
    const signer = await botSigner();
    const author = await memberSigner();
    const id = identityIn(dir);
    const key = new Uint8Array(32).fill(8);
    const node = newNode();
    node.envelopes.set(3, (await wrapFor(author, signer, id, 3, key)).record);
    node.commitment = { epoch: 3, state: 'arbitrated', final: false };
    const client = fakeClient(node, {
      getChannel: vi.fn(async () => ({ channel: { key_epoch_floor: 0, channel_type: 0, encryption_enabled: false } })),
    });
    const svc = service(client, signer, id);
    const f = frame(key, 3, 'cmd');
    expect(await svc.decryptChannelMessage(CH, f.content, f.nonce, 3)).toEqual({ text: 'cmd' });
    // Not final → refused, but never a plaintext reply.
    await expect(svc.encryptedReplyEnvelope(CH, 'hi', [])).rejects.toBeInstanceOf(EncryptedSendRefusedError);
  });

  it('a message cannot make the bot fetch an epoch above the node\'s highest (the flood range)', async () => {
    const signer = await botSigner();
    const author = await memberSigner();
    const id = identityIn(dir);
    const node = newNode();
    node.commitment = { epoch: 5, state: 'arbitrated', final: false };
    node.envelopes.set(20, (await wrapFor(author, signer, id, 20, new Uint8Array(32).fill(20))).record);
    const client = fakeClient(node);
    const svc = service(client, signer, id);
    const f = frame(new Uint8Array(32).fill(20), 20, 'flood');
    expect(await svc.decryptChannelMessage(CH, f.content, f.nonce, 20)).toBe('waiting');
    expect(client.getKeyEnvelope).not.toHaveBeenCalled();
  });

  it('a real rotation past the cached highest is still fetched (one fresh re-read)', async () => {
    const signer = await botSigner();
    const author = await memberSigner();
    const id = identityIn(dir);
    const node = newNode();
    node.commitment = { epoch: 5, state: 'arbitrated', final: false };
    for (const e of [5, 6]) node.envelopes.set(e, (await wrapFor(author, signer, id, e, new Uint8Array(32).fill(e))).record);
    const svc = service(fakeClient(node), signer, id);
    const f5 = frame(new Uint8Array(32).fill(5), 5, 'five');
    expect(await svc.decryptChannelMessage(CH, f5.content, f5.nonce, 5)).toEqual({ text: 'five' }); // caches highest = 5
    node.commitment = { epoch: 6, state: 'arbitrated', final: false }; // a member rotates
    const f6 = frame(new Uint8Array(32).fill(6), 6, 'six');
    expect(await svc.decryptChannelMessage(CH, f6.content, f6.nonce, 6)).toEqual({ text: 'six' });
  });
});

describe('ChannelKeyService 0.42.1 follow-up audit fixes', () => {
  it('never prunes keys restored from the vault — the shared vault keeps other clients\' history (C1)', async () => {
    const signer = await botSigner();
    const author = await memberSigner();
    const id = identityIn(dir);
    const bk = deriveVaultKeksFromSig(await signer.signKleverMessage(new TextEncoder().encode(VAULT_SIGN_CLAIM))).v1Bk;
    const scopeHex = toHex(computeChannelScope(CH));
    const chan: Record<string, Uint8Array> = {};
    for (let e = 1; e <= 10; e++) chan[`${scopeHex}:${e}`] = new Uint8Array(32).fill(100 + e);
    chan[`${scopeHex}:2#ns1`] = new Uint8Array(32).fill(77);
    const node = newNode();
    node.vault = sealKeyVault(bk, { conv: {}, chan });
    node.commitment = { epoch: 30, state: 'arbitrated', final: false };
    for (let e = 11; e <= 20; e++) node.envelopes.set(e, (await wrapFor(author, signer, id, e, new Uint8Array(32).fill(e))).record);
    const client = fakeClient(node);
    const svc = service(client, signer, id);
    await svc.restoreFromVault();
    const spy = vi.spyOn(Date, 'now');
    let t = Date.now();
    try {
      for (let e = 11; e <= 20; e++) {
        t += 61_000;
        spy.mockReturnValue(t);
        const f = frame(new Uint8Array(32).fill(e), e, `m${e}`);
        expect(await svc.decryptChannelMessage(CH, f.content, f.nonce, e)).toEqual({ text: `m${e}` });
      }
    } finally {
      spy.mockRestore();
    }
    await vi.waitFor(() => expect(client.syncKeyVault).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 50));
    const after = openKeyVault(bk, node.vault).chan;
    for (let e = 1; e <= 10; e++) expect(after[`${scopeHex}:${e}`], `epoch ${e} kept`).toBeDefined();
    expect(Object.values(after).some((k) => toHex(k) === '4d'.repeat(32))).toBe(true); // the #ns key
  });

  it('a record-confirmed encrypted channel stays encrypted after a restart, even if the node then says otherwise (W2)', async () => {
    const signer = await botSigner();
    const id = identityIn(dir);
    let enc = true;
    const client = fakeClient(newNode(), {
      getChannel: vi.fn(async () => ({ channel: { key_epoch_floor: 0, channel_type: 0, encryption_enabled: enc } })),
    });
    await expect(service(client, signer, id).encryptedReplyEnvelope(CH, 'x', [])).rejects.toBeInstanceOf(EncryptedSendRefusedError);
    enc = false; // a lagging or lying node after a restart
    await expect(service(client, signer, id).encryptedReplyEnvelope(CH, 'x', [])).rejects.toBeInstanceOf(EncryptedSendRefusedError);
  });

  it('one decrypted message does not make a plaintext channel encrypted for good (W1)', async () => {
    const signer = await botSigner();
    const author = await memberSigner();
    const id = identityIn(dir);
    const key = new Uint8Array(32).fill(8);
    const node = newNode();
    node.envelopes.set(3, (await wrapFor(author, signer, id, 3, key)).record);
    node.commitment = { epoch: 3, state: 'arbitrated', final: false };
    const client = fakeClient(node, {
      getChannel: vi.fn(async () => ({ channel: { key_epoch_floor: 0, channel_type: 0, encryption_enabled: false } })),
    });
    const svc = service(client, signer, id);
    const f = frame(key, 3, 'cmd');
    expect(await svc.decryptChannelMessage(CH, f.content, f.nonce, 3)).toEqual({ text: 'cmd' });
    const spy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + ChannelKeyService.DECRYPTED_REPLY_WINDOW_MS + 1000);
    try {
      expect(await svc.encryptedReplyEnvelope(CH, 'later', [])).toBeNull(); // plain again after the window
    } finally {
      spy.mockRestore();
    }
  });
});

describe('ChannelKeyService 0.42.1 round-2 fixes', () => {
  it('an edit of a message sent encrypted stays encrypted after the reply window (W2)', async () => {
    const signer = await botSigner();
    const author = await memberSigner();
    const id = identityIn(dir);
    const key = new Uint8Array(32).fill(8);
    const node = newNode();
    const w = await wrapFor(author, signer, id, 3, key);
    node.envelopes.set(3, w.record);
    node.commitment = { epoch: 3, state: 'arbitrated', key_commitment: toHex(w.commitment), key_ts: w.keyTs, final: true };
    const client = fakeClient(node, {
      getChannel: vi.fn(async () => ({ channel: { key_epoch_floor: 0, channel_type: 0, encryption_enabled: false } })),
    });
    const svc = service(client, signer, id);
    const f = frame(key, 3, 'cmd');
    await svc.decryptChannelMessage(CH, f.content, f.nonce, 3);
    expect(await svc.encryptedReplyEnvelope(CH, 'card', [])).toBeInstanceOf(Uint8Array);
    svc.rememberEncryptedMessage('ab'.repeat(32));
    const spy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + ChannelKeyService.DECRYPTED_REPLY_WINDOW_MS + 60_000);
    try {
      expect(await svc.encryptedEditEnvelope(CH, 'ab'.repeat(32), 'updated')).toBeInstanceOf(Uint8Array); // encrypted, not null
      expect(await svc.encryptedEditEnvelope(CH, 'cd'.repeat(32), 'x')).toBeNull(); // a plain message edits plain
    } finally {
      spy.mockRestore();
    }
  });
});
