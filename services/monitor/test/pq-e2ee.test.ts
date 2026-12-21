import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, webcrypto } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { parseRelayPairingUri } from '../../../packages/shared/src/remote-transport.ts';
import { CrdtSyncLedger, openSyncDelta, sealSyncDelta } from '../src/crdt-sync.ts';
import { FamilyFrameStore, openFrameDelivery } from '../src/family-frame.ts';
import {
  ML_KEM_768_CIPHERTEXT_BYTES,
  ML_KEM_768_PUBLIC_KEY_BYTES,
  PQ_E2EE_ALGORITHM,
  PQ_E2EE_STANDARD,
  createRemoteTransportManager,
  generateMlKem768KeyPair,
  loadOrCreateNodeIdentity,
  openHybridTransportEnvelope,
  openTransportEnvelope,
  sealHybridTransportEnvelope,
  sealTransportEnvelope,
} from '../src/remote-transport.ts';
import type {
  E2eeEnvelope,
  E2eeEnvelopeV2,
  RelayWebSocket,
  RelayWebSocketMessageEvent,
} from '../src/remote-transport.ts';

const PQ_INFO_BYTES = new TextEncoder().encode('cunea-pq-e2ee-v2:x25519-ml-kem-768-aes-256-gcm');

function tempDataDir(t: TestContext, label = 'pq'): string {
  const root = mkdtempSync(join(tmpdir(), `cunea-pq-e2ee-${label}-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, 'private');
}

function flipBase64UrlByte(encoded: string, index = 0): string {
  const bytes = Buffer.from(encoded, 'base64url');
  bytes[index % bytes.length] ^= 0xff;
  return bytes.toString('base64url');
}

function generateX25519RawPair() {
  const pair = generateKeyPairSync('x25519');
  const spki = pair.publicKey.export({ format: 'der', type: 'spki' });
  const rawPublicKey = spki.subarray(12).toString('base64url');
  const privateKeyPkcs8 = pair.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url');
  const privateKeyPem = pair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  return {
    publicKey: pair.publicKey,
    privateKey: pair.privateKey,
    rawPublicKey,
    privateKeyPkcs8,
    privateKeyPem,
  };
}

function buildNobleHybridAad(epk: string, pqCtHashHex: string, aad?: Uint8Array | string): Uint8Array {
  const prefix = new TextEncoder().encode(`v2:${epk}:${pqCtHashHex}`);
  if (aad === undefined) return prefix;
  const extra = typeof aad === 'string' ? new TextEncoder().encode(aad) : aad;
  const out = new Uint8Array(prefix.length + 1 + extra.length);
  out.set(prefix, 0);
  out[prefix.length] = 0x3a; // ':'
  out.set(extra, prefix.length + 1);
  return out;
}

async function sha256Bytes(...chunks: Uint8Array[]): Promise<Uint8Array> {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const digest = await webcrypto.subtle.digest('SHA-256', combined);
  return new Uint8Array(digest);
}

function toHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}

interface NobleMlKem768 {
  keygen(): { publicKey: Uint8Array; secretKey: Uint8Array };
  encapsulate(publicKey: Uint8Array): { cipherText: Uint8Array; sharedSecret: Uint8Array };
  decapsulate(cipherText: Uint8Array, secretKey: Uint8Array): Uint8Array;
}

async function loadNobleMlKem768(): Promise<NobleMlKem768 | null> {
  try {
    const modName = '@noble/post-quantum/ml-kem.js';
    const mod = (await import(modName)) as { ml_kem768?: NobleMlKem768 };
    return mod.ml_kem768 ?? null;
  } catch {
    return null;
  }
}

/**
 * Viewer-side canonical Hybrid PQ E2EE v2 sealer using `@noble/post-quantum` ML-KEM-768 + WebCrypto.
 */
async function nobleSealHybridV2(
  ml_kem768: NobleMlKem768,
  plaintext: string,
  recipientX25519PubB64Url: string,
  recipientMlKem768PubB64Url: string,
  aad?: Uint8Array | string,
): Promise<E2eeEnvelopeV2> {
  const recipientX25519Raw = new Uint8Array(Buffer.from(recipientX25519PubB64Url, 'base64url'));
  const recipientMlKemRaw = new Uint8Array(Buffer.from(recipientMlKem768PubB64Url, 'base64url'));

  const { cipherText: ctPq, sharedSecret: ssPq } = ml_kem768.encapsulate(recipientMlKemRaw);
  const ephemeral = (await webcrypto.subtle.generateKey({ name: 'X25519' }, true, [
    'deriveBits',
  ])) as unknown as webcrypto.CryptoKeyPair;
  const epkRaw = new Uint8Array(await webcrypto.subtle.exportKey('raw', ephemeral.publicKey));
  const recipientX25519Key = await webcrypto.subtle.importKey(
    'raw',
    recipientX25519Raw,
    { name: 'X25519' },
    false,
    [],
  );
  const ssClassic = new Uint8Array(
    await webcrypto.subtle.deriveBits({ name: 'X25519', public: recipientX25519Key }, ephemeral.privateKey, 256),
  );

  const ikm = new Uint8Array(ssPq.byteLength + ssClassic.byteLength);
  ikm.set(ssPq, 0);
  ikm.set(ssClassic, ssPq.byteLength);

  const salt = await sha256Bytes(ctPq, epkRaw, recipientX25519Raw, recipientMlKemRaw);
  const hkdfKey = await webcrypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveKey']);
  const aesKey = await webcrypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: PQ_INFO_BYTES },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt'],
  );

  const epk = Buffer.from(epkRaw).toString('base64url');
  const pqCt = Buffer.from(ctPq).toString('base64url');
  const pqCtHashHex = toHex(await sha256Bytes(ctPq));
  const effectiveAad = buildNobleHybridAad(epk, pqCtHashHex, aad);
  const iv = randomBytes(12);
  const ctBuf = await webcrypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: effectiveAad },
    aesKey,
    new TextEncoder().encode(plaintext),
  );

  return {
    v: 2,
    alg: PQ_E2EE_ALGORITHM,
    epk,
    pqCt,
    iv: iv.toString('base64url'),
    ct: Buffer.from(ctBuf).toString('base64url'),
  };
}

/**
 * Viewer-side canonical Hybrid PQ E2EE v2 opener using `@noble/post-quantum` ML-KEM-768 + WebCrypto.
 */
async function nobleOpenHybridV2(
  ml_kem768: NobleMlKem768,
  envelope: E2eeEnvelopeV2,
  recipientX25519PrivateKey: webcrypto.CryptoKey,
  recipientX25519PubRaw: Uint8Array,
  recipientMlKemSecretKey: Uint8Array,
  recipientMlKemPubRaw: Uint8Array,
  aad?: Uint8Array | string,
): Promise<string> {
  assert.equal(envelope.v, 2);
  assert.equal(envelope.alg, PQ_E2EE_ALGORITHM);

  const epkRaw = new Uint8Array(Buffer.from(envelope.epk, 'base64url'));
  const ctPq = new Uint8Array(Buffer.from(envelope.pqCt, 'base64url'));
  const iv = new Uint8Array(Buffer.from(envelope.iv, 'base64url'));
  const ct = new Uint8Array(Buffer.from(envelope.ct, 'base64url'));

  const ssPq = ml_kem768.decapsulate(ctPq, recipientMlKemSecretKey);
  const ephemeralPub = await webcrypto.subtle.importKey('raw', epkRaw, { name: 'X25519' }, false, []);
  const ssClassic = new Uint8Array(
    await webcrypto.subtle.deriveBits({ name: 'X25519', public: ephemeralPub }, recipientX25519PrivateKey, 256),
  );

  const ikm = new Uint8Array(ssPq.byteLength + ssClassic.byteLength);
  ikm.set(ssPq, 0);
  ikm.set(ssClassic, ssPq.byteLength);

  const salt = await sha256Bytes(ctPq, epkRaw, recipientX25519PubRaw, recipientMlKemPubRaw);
  const hkdfKey = await webcrypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveKey']);
  const aesKey = await webcrypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: PQ_INFO_BYTES },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt'],
  );

  const pqCtHashHex = toHex(await sha256Bytes(ctPq));
  const effectiveAad = buildNobleHybridAad(envelope.epk, pqCtHashHex, aad);
  const plainBuf = await webcrypto.subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData: effectiveAad },
    aesKey,
    ct,
  );
  return new TextDecoder().decode(plainBuf);
}

class InMemoryRelaySocket implements RelayWebSocket {
  readyState = 0;
  readonly url: string;
  readonly sent: string[] = [];
  #openListeners: (() => void)[] = [];
  #messageListeners: ((event: RelayWebSocketMessageEvent) => void)[] = [];
  #closeListeners: ((event: { code?: number; reason?: string }) => void)[] = [];
  #errorListeners: ((event: unknown) => void)[] = [];
  #onSend?: (raw: string, socket: InMemoryRelaySocket) => void;

  constructor(url: string, onSend?: (raw: string, socket: InMemoryRelaySocket) => void) {
    this.url = url;
    this.#onSend = onSend;
  }

  addEventListener(type: 'open', listener: () => void): void;
  addEventListener(type: 'message', listener: (event: RelayWebSocketMessageEvent) => void): void;
  addEventListener(type: 'close', listener: (event: { code?: number; reason?: string }) => void): void;
  addEventListener(type: 'error', listener: (event: unknown) => void): void;
  addEventListener(type: string, listener: (...args: never[]) => void): void {
    if (type === 'open') this.#openListeners.push(listener as () => void);
    else if (type === 'message') this.#messageListeners.push(listener as (event: RelayWebSocketMessageEvent) => void);
    else if (type === 'close') this.#closeListeners.push(listener as (event: { code?: number; reason?: string }) => void);
    else if (type === 'error') this.#errorListeners.push(listener as (event: unknown) => void);
  }

  send(data: string): void {
    if (this.readyState !== 1) throw new Error('WebSocket is not open.');
    this.sent.push(data);
    this.#onSend?.(data, this);
  }

  close(code = 1000, reason = ''): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    for (const listener of this.#closeListeners) listener({ code, reason });
  }

  emitOpen(): void {
    this.readyState = 1;
    for (const listener of this.#openListeners) listener();
  }

  emitServerMessage(payload: unknown): void {
    const data = typeof payload === 'string' ? payload : JSON.stringify(payload);
    for (const listener of this.#messageListeners) listener({ data });
  }
}

test('Hybrid PQ E2EE v2 roundtrip succeeds across key formats and rejects any tampering or wrong key', () => {
  const recipientX25519 = generateX25519RawPair();
  const recipientPq = generateMlKem768KeyPair();
  const otherX25519 = generateX25519RawPair();
  const otherPq = generateMlKem768KeyPair();

  assert.equal(Buffer.from(recipientPq.rawPublicKey, 'base64url').length, ML_KEM_768_PUBLIC_KEY_BYTES);

  const plaintext = JSON.stringify({ reqId: 'pq-1', ok: true, state: 'sleeping' });
  const aad = 'cunea-pq-context-v2';

  const envelope = sealHybridTransportEnvelope(
    plaintext,
    recipientX25519.rawPublicKey,
    recipientPq.rawPublicKey,
    aad,
  );
  assert.equal(envelope.v, 2);
  assert.equal(envelope.alg, PQ_E2EE_ALGORITHM);
  assert.equal(Buffer.from(envelope.epk, 'base64url').length, 32);
  assert.equal(Buffer.from(envelope.pqCt, 'base64url').length, ML_KEM_768_CIPHERTEXT_BYTES);
  assert.equal(Buffer.from(envelope.iv, 'base64url').length, 12);

  // Open directly with KeyObject, PKCS#8 base64url, and PEM formats.
  assert.equal(
    openHybridTransportEnvelope(envelope, recipientX25519.privateKey, recipientPq.privateKey, aad).toString('utf8'),
    plaintext,
  );
  assert.equal(
    openHybridTransportEnvelope(
      envelope,
      recipientX25519.privateKeyPkcs8,
      recipientPq.privateKeyPkcs8,
      aad,
    ).toString('utf8'),
    plaintext,
  );
  const mlKemPem = recipientPq.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  assert.equal(
    openHybridTransportEnvelope(envelope, recipientX25519.privateKeyPem, mlKemPem, aad).toString('utf8'),
    plaintext,
  );

  // Seamless dispatch through openTransportEnvelope.
  assert.equal(
    openTransportEnvelope(envelope, recipientX25519.privateKey, aad, recipientPq.privateKey).toString('utf8'),
    plaintext,
  );

  // Missing ML-KEM-768 private key for v2 must throw a clear error.
  assert.throws(
    () => openTransportEnvelope(envelope, recipientX25519.privateKey, aad),
    /ML-KEM-768 private key is required/i,
  );

  // Tampered pqCt (start, middle, end, truncated).
  assert.throws(() =>
    openHybridTransportEnvelope(
      { ...envelope, pqCt: flipBase64UrlByte(envelope.pqCt, 0) },
      recipientX25519.privateKey,
      recipientPq.privateKey,
      aad,
    ),
  );
  assert.throws(() =>
    openHybridTransportEnvelope(
      { ...envelope, pqCt: flipBase64UrlByte(envelope.pqCt, 544) },
      recipientX25519.privateKey,
      recipientPq.privateKey,
      aad,
    ),
  );
  assert.throws(() =>
    openHybridTransportEnvelope(
      { ...envelope, pqCt: Buffer.from(envelope.pqCt, 'base64url').subarray(0, 1087).toString('base64url') },
      recipientX25519.privateKey,
      recipientPq.privateKey,
      aad,
    ),
  );

  // Tampered epk.
  assert.throws(() =>
    openHybridTransportEnvelope(
      { ...envelope, epk: flipBase64UrlByte(envelope.epk, 0) },
      recipientX25519.privateKey,
      recipientPq.privateKey,
      aad,
    ),
  );

  // Tampered iv.
  assert.throws(() =>
    openHybridTransportEnvelope(
      { ...envelope, iv: flipBase64UrlByte(envelope.iv, 0) },
      recipientX25519.privateKey,
      recipientPq.privateKey,
      aad,
    ),
  );

  // Tampered ct (payload byte and auth tag byte).
  assert.throws(() =>
    openHybridTransportEnvelope(
      { ...envelope, ct: flipBase64UrlByte(envelope.ct, 0) },
      recipientX25519.privateKey,
      recipientPq.privateKey,
      aad,
    ),
  );
  const ctBuf = Buffer.from(envelope.ct, 'base64url');
  ctBuf[ctBuf.length - 1] ^= 0x01;
  assert.throws(() =>
    openHybridTransportEnvelope(
      { ...envelope, ct: ctBuf.toString('base64url') },
      recipientX25519.privateKey,
      recipientPq.privateKey,
      aad,
    ),
  );

  // Wrong / missing AAD.
  assert.throws(() =>
    openHybridTransportEnvelope(envelope, recipientX25519.privateKey, recipientPq.privateKey, 'wrong-aad'),
  );
  assert.throws(() =>
    openHybridTransportEnvelope(envelope, recipientX25519.privateKey, recipientPq.privateKey),
  );

  // Wrong X25519 private key (even with right ML-KEM-768 private key).
  assert.throws(() =>
    openHybridTransportEnvelope(envelope, otherX25519.privateKey, recipientPq.privateKey, aad),
  );

  // Wrong ML-KEM-768 private key (even with right X25519 private key).
  assert.throws(() =>
    openHybridTransportEnvelope(envelope, recipientX25519.privateKey, otherPq.privateKey, aad),
  );

  // Wrong algorithm identifier.
  assert.throws(() =>
    openHybridTransportEnvelope(
      { ...envelope, alg: 'invalid-alg' as typeof PQ_E2EE_ALGORITHM },
      recipientX25519.privateKey,
      recipientPq.privateKey,
      aad,
    ),
  );
});

test('Live bidirectional NIST FIPS 203 interop: @noble/post-quantum <-> Node 24 native crypto v2 envelopes', async (t) => {
  const ml_kem768 = await loadNobleMlKem768();
  if (!ml_kem768) {
    t.skip('@noble/post-quantum is only installed in viewer workspaces');
    return;
  }
  // Direction 1: noble (viewer) -> monitor (Node 24 native crypto)
  const monitorX25519 = generateX25519RawPair();
  const monitorPq = generateMlKem768KeyPair();

  const msgToMonitor = JSON.stringify({
    reqId: 'interop-n2m',
    method: 'GET',
    path: '/api/snapshot',
    note: 'post-quantum hybrid hello from noble',
  });
  const aadBytes = new Uint8Array(Buffer.from('interop-aad-n2m', 'utf8'));

  const envNoAad = await nobleSealHybridV2(
    ml_kem768,
    msgToMonitor,
    monitorX25519.rawPublicKey,
    monitorPq.rawPublicKey,
  );
  const openedNoAad = openHybridTransportEnvelope(
    envNoAad,
    monitorX25519.privateKey,
    monitorPq.privateKey,
  );
  assert.equal(openedNoAad.toString('utf8'), msgToMonitor);

  const envWithAad = await nobleSealHybridV2(
    ml_kem768,
    msgToMonitor,
    monitorX25519.rawPublicKey,
    monitorPq.rawPublicKey,
    aadBytes,
  );
  const openedWithAad = openTransportEnvelope(
    envWithAad,
    monitorX25519.privateKey,
    aadBytes,
    monitorPq.privateKey,
  );
  assert.equal(openedWithAad.toString('utf8'), msgToMonitor);

  // Direction 2: monitor (Node 24 native crypto) -> noble (viewer)
  const viewerX25519 = (await webcrypto.subtle.generateKey({ name: 'X25519' }, true, [
    'deriveBits',
  ])) as unknown as webcrypto.CryptoKeyPair;
  const viewerX25519PubRaw = new Uint8Array(await webcrypto.subtle.exportKey('raw', viewerX25519.publicKey));
  const viewerX25519PubB64Url = Buffer.from(viewerX25519PubRaw).toString('base64url');
  const viewerPq = ml_kem768.keygen();
  assert.equal(viewerPq.publicKey.byteLength, ML_KEM_768_PUBLIC_KEY_BYTES);
  const viewerPqPubB64Url = Buffer.from(viewerPq.publicKey).toString('base64url');

  const msgToViewer = JSON.stringify({
    reqId: 'interop-m2n',
    status: 200,
    body: { position: 'Back', breathingRpm: 28, pqProtected: true },
  });

  const monitorEnvNoAad = sealHybridTransportEnvelope(
    msgToViewer,
    viewerX25519PubB64Url,
    viewerPqPubB64Url,
  );
  const viewerOpenedNoAad = await nobleOpenHybridV2(
    ml_kem768,
    monitorEnvNoAad,
    viewerX25519.privateKey,
    viewerX25519PubRaw,
    viewerPq.secretKey,
    viewerPq.publicKey,
  );
  assert.equal(viewerOpenedNoAad, msgToViewer);

  const monitorEnvWithAad = sealHybridTransportEnvelope(
    msgToViewer,
    viewerX25519PubB64Url,
    viewerPqPubB64Url,
    'interop-aad-m2n',
  );
  const viewerOpenedWithAad = await nobleOpenHybridV2(
    ml_kem768,
    monitorEnvWithAad,
    viewerX25519.privateKey,
    viewerX25519PubRaw,
    viewerPq.secretKey,
    viewerPq.publicKey,
    'interop-aad-m2n',
  );
  assert.equal(viewerOpenedWithAad, msgToViewer);
});

test('RemoteTransportManager auto-migrates legacy identity with 0600 permissions, exposes pqE2ee status, pqpk invite URI, and replies with v2 hybrid PQ', async (t) => {
  const dataDir = tempDataDir(t, 'migrate');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  // Write a legacy v1 node-identity.json containing ONLY Ed25519 + X25519 keys (no ML-KEM-768).
  const ed = generateKeyPairSync('ed25519');
  const x25519 = generateKeyPairSync('x25519');
  const edRawPub = ed.publicKey.export({ format: 'der', type: 'spki' }).subarray(12);
  const xRawPub = x25519.publicKey.export({ format: 'der', type: 'spki' }).subarray(12);
  const legacyNodeId = createHash('sha256').update(edRawPub).digest('hex').slice(0, 16);
  const legacyCreatedAt = '2026-01-15T10:00:00.000Z';
  const identityPath = join(dataDir, 'node-identity.json');

  writeFileSync(
    identityPath,
    JSON.stringify(
      {
        version: 1,
        nodeId: legacyNodeId,
        createdAt: legacyCreatedAt,
        ed25519PublicKey: edRawPub.toString('base64url'),
        ed25519PrivateKeyPkcs8: ed.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url'),
        x25519PublicKey: xRawPub.toString('base64url'),
        x25519PrivateKeyPkcs8: x25519.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url'),
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );

  // Loading legacy identity upgrades it cleanly without changing nodeId / Ed25519 / X25519.
  const migrated = loadOrCreateNodeIdentity(dataDir);
  assert.equal(migrated.nodeId, legacyNodeId);
  assert.equal(migrated.createdAt, legacyCreatedAt);
  assert.equal(migrated.ed25519PublicKey, edRawPub.toString('base64url'));
  assert.equal(migrated.x25519PublicKey, xRawPub.toString('base64url'));
  assert.equal(Buffer.from(migrated.mlKem768PublicKey, 'base64url').length, ML_KEM_768_PUBLIC_KEY_BYTES);
  assert.equal(statSync(identityPath).mode & 0o777, 0o600);

  // Verify persisted file now contains ML-KEM-768 keys and reloads identically.
  const persisted = JSON.parse(readFileSync(identityPath, 'utf8')) as Record<string, unknown>;
  assert.equal(persisted.mlKem768PublicKey, migrated.mlKem768PublicKey);
  assert.equal(typeof persisted.mlKem768PrivateKeyPkcs8, 'string');
  const reloaded = loadOrCreateNodeIdentity(dataDir);
  assert.equal(reloaded.mlKem768PublicKey, migrated.mlKem768PublicKey);

  // Wire up RemoteTransportManager with an in-memory relay socket.
  const relayUrl = 'ws://127.0.0.1:4320/ws';
  const serverChallenge = randomBytes(24).toString('base64url');
  const sockets: InMemoryRelaySocket[] = [];
  const replies: { clientId: string; envelope: E2eeEnvelope }[] = [];

  const manager = createRemoteTransportManager({
    dataDir,
    port: 4310,
    pairingScheme: 'cunea-relay',
    networkInterfaces: () => ({}),
    execTailscale: async () => {
      const error = new Error('not installed') as NodeJS.ErrnoException;
      error.code = 'ENOENT';
      throw error;
    },
    webSocketFactory: (url) => {
      const socket = new InMemoryRelaySocket(url, (raw) => {
        const frame = JSON.parse(raw) as Record<string, unknown>;
        if (frame.type === 'register_node') {
          assert.equal(frame.mlKem768PublicKey, migrated.mlKem768PublicKey);
          socket.emitServerMessage({ type: 'registered', nodeId: frame.nodeId });
        } else if (frame.type === 'e2ee') {
          replies.push({
            clientId: String(frame.to ?? frame.clientId),
            envelope: frame.envelope as E2eeEnvelope,
          });
        }
      });
      sockets.push(socket);
      queueMicrotask(() => {
        socket.emitOpen();
        socket.emitServerMessage({ type: 'hello', nonce: serverChallenge });
      });
      return socket;
    },
    dispatchLocalApi: async (req) => ({
      status: 200,
      body: { ok: true, path: req.path, reqId: req.reqId },
    }),
  });
  t.after(async () => {
    await manager.stop();
  });

  const pub = manager.getNodeIdentityPublic();
  assert.equal(pub.mlKem768PublicKey, migrated.mlKem768PublicKey);
  assert.equal('mlKem768PrivateKey' in pub, false);

  await manager.updateConfig({ relayEnabled: true, relayUrl });
  await manager.start();
  await new Promise((r) => setTimeout(r, 25));

  // Verify status() exposes nodeMlKem768PublicKey and pqE2ee metadata.
  const status = await manager.getStatus();
  assert.equal(status.nodeMlKem768PublicKey, migrated.mlKem768PublicKey);
  assert.deepEqual(status.pqE2ee, {
    enabled: true,
    algorithm: PQ_E2EE_ALGORITHM,
    standard: PQ_E2EE_STANDARD,
  });

  // Verify createRelayInvite() exposes nodeMlKem768PublicKey and includes pqpk in pairingUri.
  const invite = await manager.createRelayInvite(15);
  assert.equal(invite.nodeMlKem768PublicKey, migrated.mlKem768PublicKey);
  assert.ok(invite.pairingUri.startsWith('cunea-relay://pair?'));
  const uriQuery = new URLSearchParams(invite.pairingUri.split('?')[1]);
  assert.equal(uriQuery.get('pqpk'), migrated.mlKem768PublicKey);
  const parsedInviteUri = parseRelayPairingUri(invite.pairingUri);
  assert.ok(parsedInviteUri);
  assert.equal(parsedInviteUri.nodeMlKem768PublicKey, migrated.mlKem768PublicKey);

  // PQ-capable peer sends v2 hybrid request -> monitor replies with v2 hybrid envelope.
  const pqClientX25519 = generateX25519RawPair();
  const pqClientMlKem = generateMlKem768KeyPair();
  const v2Req1 = sealHybridTransportEnvelope(
    JSON.stringify({
      reqId: 'pq-req-1',
      method: 'GET',
      path: '/api/snapshot',
      clientX25519PublicKey: pqClientX25519.rawPublicKey,
      clientMlKem768PublicKey: pqClientMlKem.rawPublicKey,
    }),
    pub.x25519PublicKey,
    pub.mlKem768PublicKey,
  );
  sockets[0].emitServerMessage({ type: 'e2ee', clientId: 'pq-peer', envelope: v2Req1 });

  // Second request from same peer omits clientMlKem768PublicKey -> monitor still replies v2 using cached key.
  const v2Req2 = sealHybridTransportEnvelope(
    JSON.stringify({
      reqId: 'pq-req-2',
      method: 'GET',
      path: '/api/remote/status',
      clientX25519PublicKey: pqClientX25519.rawPublicKey,
    }),
    pub.x25519PublicKey,
    pub.mlKem768PublicKey,
  );
  sockets[0].emitServerMessage({ type: 'e2ee', clientId: 'pq-peer', envelope: v2Req2 });

  // Legacy v1 peer without ML-KEM key still gets a v1 classical reply.
  const legacyClientX25519 = generateX25519RawPair();
  const v1Req = sealTransportEnvelope(
    JSON.stringify({
      reqId: 'v1-req-1',
      method: 'GET',
      path: '/api/snapshot',
      clientX25519PublicKey: legacyClientX25519.rawPublicKey,
    }),
    pub.x25519PublicKey,
  );
  sockets[0].emitServerMessage({ type: 'e2ee', clientId: 'legacy-peer', envelope: v1Req });

  await new Promise((r) => setTimeout(r, 30));

  const pqReplies = replies.filter((r) => r.clientId === 'pq-peer');
  assert.equal(pqReplies.length, 2);
  for (const reply of pqReplies) {
    assert.equal(reply.envelope.v, 2);
    const body = JSON.parse(
      openTransportEnvelope(
        reply.envelope,
        pqClientX25519.privateKey,
        undefined,
        pqClientMlKem.privateKey,
      ).toString('utf8'),
    ) as { reqId: string; status: number; body: { ok: boolean } };
    assert.equal(body.status, 200);
    assert.equal(body.body.ok, true);
  }

  const legacyReplies = replies.filter((r) => r.clientId === 'legacy-peer');
  assert.equal(legacyReplies.length, 1);
  assert.equal(legacyReplies[0].envelope.v, 1);
  const legacyPlain = JSON.parse(
    openTransportEnvelope(legacyReplies[0].envelope, legacyClientX25519.privateKey).toString('utf8'),
  ) as { reqId: string; status: number };
  assert.equal(legacyPlain.reqId, 'v1-req-1');
  assert.equal(legacyPlain.status, 200);
});

test('CRDT sync delta supports Post-Quantum Hybrid v2 sealing/opening with zero plaintext leakage', (t) => {
  const baseMs = Date.UTC(2026, 6, 1, 12, 0, 0);
  const sender = CrdtSyncLedger.open(tempDataDir(t, 'crdt-sender'), { nodeId: 'parent-phone' });
  const recipient = CrdtSyncLedger.open(tempDataDir(t, 'crdt-recipient'), { nodeId: 'nursery-hub' });

  const secretText = 'PQ-PROTECTED-CARE-LOG-SECRET-994411';
  sender.put('care_log', 'bottle-pq-1', { oz: 5, note: secretText }, baseMs);
  sender.put('sleep_sessions', 'night-pq-1', { quality: 'deep', durationMin: 180 }, baseMs + 1_000);

  const delta = sender.getDeltaSince(recipient.getClock());
  const x25519 = generateX25519RawPair();
  const mlKem = generateMlKem768KeyPair();
  const wrongMlKem = generateMlKem768KeyPair();

  // Seal with positional ML-KEM-768 public key -> v2 envelope.
  const sealedV2 = sealSyncDelta(delta, x25519.rawPublicKey, mlKem.rawPublicKey);
  assert.equal(sealedV2.envelope.v, 2);
  if (sealedV2.envelope.v !== 2) throw new Error('Expected v2 envelope');
  const sealedV2Env: E2eeEnvelopeV2 = sealedV2.envelope;
  assert.equal(sealedV2Env.alg, PQ_E2EE_ALGORITHM);
  assert.equal(JSON.stringify(sealedV2Env).includes(secretText), false);
  assert.equal(JSON.stringify(sealedV2Env).includes('bottle-pq-1'), false);

  // Open with positional ML-KEM-768 private key and merge cleanly.
  const openedPositional = openSyncDelta(sealedV2, x25519.privateKey, mlKem.privateKey);
  assert.deepEqual(openedPositional, delta);

  // Seal and open with options object form as well (including standard base64 ML-KEM public key).
  const stdB64MlKemPub = Buffer.from(mlKem.rawPublicKey, 'base64url').toString('base64');
  const sealedOpts = sealSyncDelta(delta, x25519.rawPublicKey, { mlKem768PublicKey: stdB64MlKemPub });
  assert.equal(sealedOpts.envelope.v, 2);
  const openedOpts = openSyncDelta(sealedOpts, x25519.privateKeyPem, {
    mlKem768PrivateKey: mlKem.privateKeyPkcs8,
  });
  assert.deepEqual(openedOpts, delta);

  const merged = recipient.mergeDelta(openedOpts);
  assert.equal(merged.applied, 2);
  assert.deepEqual(recipient.get('care_log', 'bottle-pq-1'), { oz: 5, note: secretText });

  // Missing or wrong ML-KEM-768 private key and tampered pqCt all fail.
  assert.throws(() => openSyncDelta(sealedV2, x25519.privateKey));
  assert.throws(() => openSyncDelta(sealedV2, x25519.privateKey, wrongMlKem.privateKey));
  assert.throws(() =>
    openSyncDelta(
      {
        ...sealedV2,
        envelope: { ...sealedV2Env, pqCt: flipBase64UrlByte(sealedV2Env.pqCt, 12) },
      },
      x25519.privateKey,
      mlKem.privateKey,
    ),
  );
});

test('FamilyFrameStore automatically seals v2 hybrid PQ for PQ-capable frames and v1 for legacy frames', (t) => {
  const dataDir = tempDataDir(t, 'frame');
  const store = new FamilyFrameStore({
    dataDir,
    now: () => Date.UTC(2026, 6, 2, 9, 0, 0),
  });

  const pqFrameX25519 = generateX25519RawPair();
  const pqFrameMlKem = generateMlKem768KeyPair();
  const otherMlKem = generateMlKem768KeyPair();
  const legacyFrameX25519 = generateX25519RawPair();

  const pqFrame = store.pairFrame({
    label: 'Living Room PQ Frame',
    x25519PublicKey: pqFrameX25519.rawPublicKey,
    mlKem768PublicKey: pqFrameMlKem.rawPublicKey,
  });
  const legacyFrame = store.pairFrame({
    label: 'Kitchen Legacy Frame',
    x25519PublicKey: legacyFrameX25519.rawPublicKey,
  });

  assert.equal(pqFrame.mlKem768PublicKey, pqFrameMlKem.rawPublicKey);
  assert.equal(legacyFrame.mlKem768PublicKey, undefined);

  // Verify persistence & reload retains mlKem768PublicKey with 0600 permissions.
  assert.equal(statSync(store.storeFilePath).mode & 0o777, 0o600);
  const reloaded = new FamilyFrameStore({ dataDir });
  assert.equal(reloaded.getFrame(pqFrame.id)?.mlKem768PublicKey, pqFrameMlKem.rawPublicKey);
  assert.equal(reloaded.getFrame(legacyFrame.id)?.mlKem768PublicKey, undefined);

  const secretCaption = 'First giggles in the nursery - pq-caption-marker-7711';
  const mediaBytes = Buffer.concat([Buffer.from('PQ-FRAME-PHOTO-BYTES:'), randomBytes(192)]);

  const deliveries = reloaded.sealMediaForFrames({
    itemId: 'pq-photo-2026-07-02',
    kind: 'photo',
    caption: secretCaption,
    mimeType: 'image/jpeg',
    bytes: mediaBytes,
    approvedBy: 'parent-sam',
  });

  assert.equal(deliveries.length, 2);
  const pqDelivery = deliveries.find((d) => d.frameId === pqFrame.id);
  const legacyDelivery = deliveries.find((d) => d.frameId === legacyFrame.id);
  assert.ok(pqDelivery);
  assert.ok(legacyDelivery);

  // PQ frame received v2 hybrid envelope; legacy frame received v1 envelope.
  assert.equal(pqDelivery.envelope.v, 2);
  if (pqDelivery.envelope.v !== 2) throw new Error('Expected v2 envelope');
  assert.equal(pqDelivery.envelope.alg, PQ_E2EE_ALGORITHM);
  assert.equal(legacyDelivery.envelope.v, 1);

  // Zero plaintext leaks in PQ envelope.
  const pqEnvStr = JSON.stringify(pqDelivery.envelope);
  assert.equal(pqEnvStr.includes(secretCaption), false);
  assert.equal(pqEnvStr.includes('PQ-FRAME-PHOTO-BYTES'), false);

  // Open PQ delivery (positional and options forms) and legacy delivery seamlessly.
  const openedPq = openFrameDelivery(pqDelivery, pqFrameX25519.privateKey, pqFrameMlKem.privateKey);
  assert.equal(openedPq.itemId, 'pq-photo-2026-07-02');
  assert.equal(openedPq.caption, secretCaption);
  assert.deepEqual(Buffer.from(openedPq.dataBase64, 'base64'), mediaBytes);

  const openedPqOpts = openFrameDelivery(pqDelivery, pqFrameX25519.privateKeyPem, {
    mlKem768PrivateKey: pqFrameMlKem.privateKeyPkcs8,
  });
  assert.deepEqual(Buffer.from(openedPqOpts.dataBase64, 'base64'), mediaBytes);

  const openedLegacy = openFrameDelivery(legacyDelivery, legacyFrameX25519.privateKey);
  assert.equal(openedLegacy.caption, secretCaption);
  assert.deepEqual(Buffer.from(openedLegacy.dataBase64, 'base64'), mediaBytes);

  // Opening PQ delivery without ML-KEM key, with wrong ML-KEM key, or with wrong frame X25519 key fails.
  assert.throws(() => openFrameDelivery(pqDelivery, pqFrameX25519.privateKey));
  assert.throws(() => openFrameDelivery(pqDelivery, pqFrameX25519.privateKey, otherMlKem.privateKey));
  assert.throws(() => openFrameDelivery(pqDelivery, legacyFrameX25519.privateKey, pqFrameMlKem.privateKey));
});
