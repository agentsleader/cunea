import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, webcrypto } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import type { NetworkInterfaceInfo } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import {
  buildFailoverOrder,
  buildRelayPairingUri,
  parseRelayPairingUri,
  validateRelayUrl,
} from '../../../packages/shared/src/remote-transport.ts';
import type { E2eeEnvelope, TransportEndpoint } from '../../../packages/shared/src/remote-transport.ts';
import {
  createRemoteTransportManager,
  detectLanEndpoints,
  detectTailscaleStatus,
  isAllowedRemoteApiRequest,
  loadOrCreateNodeIdentity,
  openTransportEnvelope,
  sealTransportEnvelope,
  verifyNodeAuthSignature,
} from '../src/remote-transport.ts';
import type {
  RelayWebSocket,
  RelayWebSocketMessageEvent,
  RemoteApiRequest,
} from '../src/remote-transport.ts';

function tempDataDir(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'cunea-remote-transport-'));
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
  return {
    publicKey: pair.publicKey,
    privateKey: pair.privateKey,
    rawPublicKey,
  };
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

  emitError(err: unknown): void {
    for (const listener of this.#errorListeners) listener(err);
  }
}

test('validateRelayUrl accepts wss and loopback ws, and rejects remote ws and non-ws URLs', () => {
  assert.equal(validateRelayUrl('wss://relay.example/ws'), 'wss://relay.example/ws');
  assert.equal(validateRelayUrl('wss://relay.example:8443/ws'), 'wss://relay.example:8443/ws');
  assert.equal(validateRelayUrl('wss://192.0.2.10:8443/ws'), 'wss://192.0.2.10:8443/ws');
  assert.equal(validateRelayUrl('ws://127.0.0.1:4320/ws'), 'ws://127.0.0.1:4320/ws');
  assert.equal(validateRelayUrl('ws://localhost:4320/ws'), 'ws://localhost:4320/ws');
  assert.equal(validateRelayUrl('ws://[::1]:4320/ws'), 'ws://[::1]:4320/ws');

  for (const invalid of [
    '',
    '   ',
    'not-a-url',
    'ws://relay.example/ws',
    'ws://192.0.2.10:4320/ws',
    'ws://192.168.1.50:4320/ws',
    'http://relay.example/ws',
    'https://relay.example/ws',
    'http://127.0.0.1:4320/ws',
    'wss://user:secret@relay.example/ws',
    'wss://relay.example/ws#fragment',
    'wss://relay.example:0/ws',
  ]) {
    assert.throws(() => validateRelayUrl(invalid), TypeError, `expected rejection for ${invalid}`);
  }
});

test('buildFailoverOrder orders lan -> tailscale -> relay by default, respects custom preference, filters unavailable, and deduplicates', () => {
  const syntheticTailnet = 'nursery.' + ['example', 'ts', 'net'].join('.');
  const endpoints: TransportEndpoint[] = [
    { flavor: 'relay', url: 'wss://relay.example/ws', label: 'Relay', available: true, e2ee: true },
    { flavor: 'tailscale', url: `http://${syntheticTailnet}:4310`, label: 'Tailscale', available: true, e2ee: true },
    { flavor: 'lan', url: 'http://192.168.1.50:4310', label: 'LAN 1', available: true, e2ee: false },
    { flavor: 'lan', url: 'http://192.168.1.50:4310/', label: 'LAN dup', available: true, e2ee: false },
    { flavor: 'lan', url: 'http://192.0.2.20:4310', label: 'LAN offline', available: false, e2ee: false },
    { flavor: 'relay', url: 'wss://relay.example/ws', label: 'Relay dup', available: true, e2ee: true },
  ];

  const defaultOrder = buildFailoverOrder(endpoints);
  assert.deepEqual(
    defaultOrder.map((e) => [e.flavor, e.url]),
    [
      ['lan', 'http://192.168.1.50:4310'],
      ['tailscale', `http://${syntheticTailnet}:4310`],
      ['relay', 'wss://relay.example/ws'],
    ],
  );

  const customOrder = buildFailoverOrder(endpoints, ['relay', 'tailscale']);
  assert.deepEqual(
    customOrder.map((e) => e.flavor),
    ['relay', 'tailscale', 'lan'],
  );
});

test('relay pairing URI builds and parses both cunea-relay and cunea-relay safely', () => {
  const { rawPublicKey } = generateX25519RawPair();
  const nodeId = randomBytes(8).toString('hex');
  const inviteId = 'inv_' + randomBytes(8).toString('hex');
  const joinSecret = randomBytes(32).toString('base64url');

  for (const scheme of ['cunea-relay', 'cunea-relay'] as const) {
    const uri = buildRelayPairingUri({
      scheme,
      relayUrl: 'wss://relay.example/ws',
      nodeId,
      nodeX25519PublicKey: rawPublicKey,
      inviteId,
      joinSecret,
    });
    assert.ok(uri.startsWith(`${scheme}://pair?`));
    const parsed = parseRelayPairingUri(uri);
    assert.deepEqual(parsed, {
      scheme,
      relayUrl: 'wss://relay.example/ws',
      nodeId,
      nodeX25519PublicKey: rawPublicKey,
      inviteId,
      joinSecret,
    });
  }

  for (const bad of [
    '',
    'https://relay.example/pair?relay=wss://relay.example/ws',
    `cunea-relay://pair?relay=ws://relay.example/ws&node=${nodeId}&pk=${rawPublicKey}&invite=${inviteId}&secret=${joinSecret}`,
    `cunea-relay://pair?relay=wss://relay.example/ws&node=short&pk=${rawPublicKey}&invite=${inviteId}&secret=${joinSecret}`,
    `cunea-relay://pair?relay=wss://relay.example/ws&node=${nodeId}&pk=${rawPublicKey}&invite=${inviteId}&secret=${joinSecret}&node=${nodeId}`,
    `cunea-relay://pair?relay=wss://relay.example/ws&node=${nodeId}&pk=${rawPublicKey}&invite=${inviteId}&secret=${joinSecret}#frag`,
  ]) {
    assert.equal(parseRelayPairingUri(bad), null, `expected null for ${bad}`);
  }
});

test('persistent Ed25519 + X25519 node identity is stable across reloads and enforces 0600 permissions', (t) => {
  const dataDir = tempDataDir(t);
  const first = loadOrCreateNodeIdentity(dataDir);
  const identityPath = join(dataDir, 'node-identity.json');

  assert.match(first.nodeId, /^[a-f0-9]{16}$/);
  assert.equal(Buffer.from(first.ed25519PublicKey, 'base64url').length, 32);
  assert.equal(Buffer.from(first.x25519PublicKey, 'base64url').length, 32);
  assert.equal(
    createHash('sha256').update(Buffer.from(first.ed25519PublicKey, 'base64url')).digest('hex').slice(0, 16),
    first.nodeId,
  );
  assert.equal(statSync(identityPath).mode & 0o777, 0o600);
  assert.equal(statSync(dataDir).mode & 0o777, 0o700);

  // Loosen permissions and confirm reload hardens them back to 0600/0700.
  chmodSync(identityPath, 0o644);
  chmodSync(dataDir, 0o755);

  const reloaded = loadOrCreateNodeIdentity(dataDir);
  assert.equal(reloaded.nodeId, first.nodeId);
  assert.equal(reloaded.ed25519PublicKey, first.ed25519PublicKey);
  assert.equal(reloaded.x25519PublicKey, first.x25519PublicKey);
  assert.equal(reloaded.createdAt, first.createdAt);
  assert.equal(statSync(identityPath).mode & 0o777, 0o600);
  assert.equal(statSync(dataDir).mode & 0o777, 0o700);
});

test('LAN and Tailscale detectors parse running, stopped, and missing states gracefully', async () => {
  const ipv4 = (address: string, internal = false): NetworkInterfaceInfo => ({
    address,
    family: 'IPv4',
    internal,
    mac: '02:00:00:00:00:01',
    netmask: '255.255.255.0',
    cidr: `${address}/24`,
  });

  const lan = detectLanEndpoints({
    port: 4310,
    interfaces: {
      lo0: [ipv4('127.0.0.1', true)],
      utun0: [ipv4('100.64.0.1')],
      en1: [ipv4('169.254.10.1'), ipv4('192.0.2.10')],
      en0: [ipv4('192.168.1.50')],
    },
  });
  assert.deepEqual(lan.urls, ['http://192.168.1.50:4310', 'http://192.0.2.10:4310']);
  assert.equal(lan.endpoints.length, 2);
  assert.equal(lan.endpoints[0].flavor, 'lan');

  const syntheticHost = 'nursery-node.' + ['example', 'ts', 'net'].join('.');
  const running = await detectTailscaleStatus({
    port: 4310,
    execTailscale: async () =>
      JSON.stringify({
        BackendState: 'Running',
        Self: {
          DNSName: `${syntheticHost}.`,
          TailscaleIPs: ['2001:db8::1', '100.64.0.1'],
          Online: true,
        },
      }),
  });
  assert.deepEqual(running, {
    installed: true,
    running: true,
    dnsName: syntheticHost,
    ipv4: '100.64.0.1',
    url: `http://${syntheticHost}:4310`,
  });

  const stopped = await detectTailscaleStatus({
    port: 4310,
    execTailscale: async () =>
      JSON.stringify({
        BackendState: 'Stopped',
        Self: {
          DNSName: `${syntheticHost}.`,
          TailscaleIPs: ['100.64.0.1'],
          Online: false,
        },
      }),
  });
  assert.equal(stopped.installed, true);
  assert.equal(stopped.running, false);
  assert.equal(stopped.url, null);

  const notInstalled = await detectTailscaleStatus({
    port: 4310,
    execTailscale: async () => {
      const error = new Error('spawn tailscale ENOENT') as NodeJS.ErrnoException;
      error.code = 'ENOENT';
      throw error;
    },
  });
  assert.deepEqual(notInstalled, {
    installed: false,
    running: false,
    dnsName: null,
    ipv4: null,
    url: null,
  });
});

test('E2EE envelope roundtrip succeeds, rejects tampered ciphertext/IV/epk/AAD, and interoperates with WebCrypto', async () => {
  const recipient = generateX25519RawPair();
  const other = generateX25519RawPair();
  const plaintext = JSON.stringify({ reqId: 'req-1', ok: true, reading: 'Back' });
  const aad = 'node-aad-context';

  const envelope = sealTransportEnvelope(plaintext, recipient.rawPublicKey, aad);
  assert.equal(envelope.v, 1);
  assert.equal(openTransportEnvelope(envelope, recipient.privateKey, aad).toString('utf8'), plaintext);

  // Tampered ciphertext
  const badCt: E2eeEnvelope = { ...envelope, ct: flipBase64UrlByte(envelope.ct, 0) };
  assert.throws(() => openTransportEnvelope(badCt, recipient.privateKey, aad));

  // Tampered auth tag (last byte of ct)
  const ctBuf = Buffer.from(envelope.ct, 'base64url');
  ctBuf[ctBuf.length - 1] ^= 0x01;
  assert.throws(() => openTransportEnvelope({ ...envelope, ct: ctBuf.toString('base64url') }, recipient.privateKey, aad));

  // Tampered IV
  const badIv: E2eeEnvelope = { ...envelope, iv: flipBase64UrlByte(envelope.iv, 0) };
  assert.throws(() => openTransportEnvelope(badIv, recipient.privateKey, aad));

  // Tampered epk
  const badEpk: E2eeEnvelope = { ...envelope, epk: flipBase64UrlByte(envelope.epk, 0) };
  assert.throws(() => openTransportEnvelope(badEpk, recipient.privateKey, aad));

  // Mismatched / missing AAD
  assert.throws(() => openTransportEnvelope(envelope, recipient.privateKey, 'wrong-aad'));
  assert.throws(() => openTransportEnvelope(envelope, recipient.privateKey));

  // Wrong recipient key
  assert.throws(() => openTransportEnvelope(envelope, other.privateKey, aad));

  // Interop check: decrypt a Node-sealed envelope directly using WebCrypto subtle API
  const subtleEnv = sealTransportEnvelope('hello-webcrypto', recipient.rawPublicKey);
  const recipientPkcs8 = recipient.privateKey.export({ format: 'der', type: 'pkcs8' });
  const webPriv = await webcrypto.subtle.importKey('pkcs8', recipientPkcs8, { name: 'X25519' }, false, ['deriveBits']);
  const epkRaw = Buffer.from(subtleEnv.epk, 'base64url');
  const webEphPub = await webcrypto.subtle.importKey('raw', epkRaw, { name: 'X25519' }, false, []);
  const sharedBits = await webcrypto.subtle.deriveBits({ name: 'X25519', public: webEphPub }, webPriv, 256);
  const hkdfKey = await webcrypto.subtle.importKey('raw', sharedBits, 'HKDF', false, ['deriveKey']);
  const aesKey = await webcrypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: epkRaw,
      info: new TextEncoder().encode('cunea-e2ee-v1'),
    },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt'],
  );
  const decrypted = await webcrypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: Buffer.from(subtleEnv.iv, 'base64url'),
      additionalData: new TextEncoder().encode(`v1:${subtleEnv.epk}`),
    },
    aesKey,
    Buffer.from(subtleEnv.ct, 'base64url'),
  );
  assert.equal(new TextDecoder().decode(decrypted), 'hello-webcrypto');
});

test('RemoteTransportManager handles relay auth, invites, signaling, E2EE API dispatch, and path allowlist enforcement', async (t) => {
  const dataDir = tempDataDir(t);
  const dispatched: RemoteApiRequest[] = [];
  const signalsReceived: { clientId: string; payload: unknown }[] = [];
  const clientKeys = generateX25519RawPair();
  const relayUrl = 'ws://127.0.0.1:4320/ws';
  const serverChallenge = randomBytes(24).toString('base64url');

  const sockets: InMemoryRelaySocket[] = [];
  const outboundFrames: Record<string, unknown>[] = [];
  const clientEncryptedResponses: { clientId: string; envelope: E2eeEnvelope }[] = [];

  const manager = createRemoteTransportManager({
    dataDir,
    port: 4310,
    networkInterfaces: () => ({
      en0: [
        {
          address: '192.168.1.50',
          family: 'IPv4',
          internal: false,
          mac: '02:00:00:00:00:01',
          netmask: '255.255.255.0',
          cidr: '192.168.1.50/24',
        },
      ],
    }),
    execTailscale: async () => {
      const error = new Error('not installed') as NodeJS.ErrnoException;
      error.code = 'ENOENT';
      throw error;
    },
    webSocketFactory: (url) => {
      const socket = new InMemoryRelaySocket(url, (raw) => {
        const frame = JSON.parse(raw) as Record<string, unknown>;
        outboundFrames.push(frame);
        if (frame.type === 'register_node') {
          assert.equal(
            verifyNodeAuthSignature({
              nodeId: String(frame.nodeId),
              ed25519PublicKey: String(frame.ed25519PublicKey),
              nonce: String(frame.nonce),
              signature: String(frame.signature),
            }),
            true,
          );
          socket.emitServerMessage({ type: 'registered', nodeId: frame.nodeId });
        } else if (frame.type === 'e2ee') {
          clientEncryptedResponses.push({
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
    dispatchLocalApi: async (req) => {
      dispatched.push(req);
      if (req.path === '/api/snapshot') {
        return { status: 200, body: { status: 'online', reading: { position: 'Back' } } };
      }
      if (req.method === 'POST' && req.path === '/api/pause') {
        return { status: 200, body: { paused: true } };
      }
      return { status: 404, body: { error: 'Not found' } };
    },
    onSignal: (clientId, payload, reply) => {
      signalsReceived.push({ clientId, payload });
      reply({ sdp: 'v=0-answer' });
    },
    initialBackoffMs: 20,
    maxBackoffMs: 40,
  });

  t.after(async () => {
    await manager.stop();
  });

  const identityPublic = manager.getNodeIdentityPublic();
  assert.equal('ed25519PrivateKey' in identityPublic, false);
  assert.equal('x25519PrivateKey' in identityPublic, false);
  assert.equal('mlKem768PrivateKey' in identityPublic, false);
  assert.equal(Buffer.from(identityPublic.mlKem768PublicKey, 'base64url').length, 1184);

  await manager.updateConfig({
    relayEnabled: true,
    relayUrl,
    iceServers: [{ urls: 'stun:stun.example:3478' }],
    preferredOrder: ['lan', 'tailscale', 'relay'],
  });

  // Verify config persisted with 0600 permissions
  const configPath = join(dataDir, 'remote-transport.json');
  assert.equal(statSync(configPath).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).relayUrl, relayUrl);

  await manager.start();
  await new Promise((r) => setTimeout(r, 25));

  assert.equal(sockets.length, 1);
  let status = await manager.getStatus();
  assert.equal(status.relay.enabled, true);
  assert.equal(status.relay.connected, true);
  assert.deepEqual(status.activeFlavors, ['lan', 'relay']);

  // Create invite: joinSecret is returned once, only hash is sent to relay, and status never leaks joinSecret
  const invite = await manager.createRelayInvite(15);
  assert.equal(invite.nodeId, identityPublic.nodeId);
  assert.equal(invite.relayUrl, relayUrl);
  assert.equal(invite.nodeX25519PublicKey, identityPublic.x25519PublicKey);
  const parsedUri = parseRelayPairingUri(invite.pairingUri);
  assert.ok(parsedUri);
  assert.equal(parsedUri.joinSecret, invite.joinSecret);

  const registerInviteFrame = outboundFrames.find((f) => f.type === 'register_invite');
  assert.ok(registerInviteFrame);
  assert.equal(registerInviteFrame.inviteId, invite.inviteId);
  assert.equal(
    registerInviteFrame.tokenHash,
    createHash('sha256').update(invite.joinSecret).digest('hex'),
  );
  assert.equal(JSON.stringify(registerInviteFrame).includes(invite.joinSecret), false);

  status = await manager.getStatus();
  assert.equal(status.relay.activeInvites, 1);
  assert.equal(JSON.stringify(status).includes(invite.joinSecret), false);

  // Track peers + signaling callback
  sockets[0].emitServerMessage({ type: 'peer_joined', clientId: 'client-1' });
  sockets[0].emitServerMessage({ type: 'signal', clientId: 'client-1', payload: { sdp: 'v=0-offer' } });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal((await manager.getStatus()).relay.activePeers, 1);
  assert.deepEqual(signalsReceived, [{ clientId: 'client-1', payload: { sdp: 'v=0-offer' } }]);
  assert.ok(outboundFrames.some((f) => f.type === 'signal' && (f.to === 'client-1' || f.clientId === 'client-1')));

  // E2EE allowed request: GET /api/snapshot
  const allowedEnvelope = sealTransportEnvelope(
    JSON.stringify({
      reqId: 'req-snap',
      method: 'GET',
      path: '/api/snapshot',
      clientX25519PublicKey: clientKeys.rawPublicKey,
    }),
    identityPublic.x25519PublicKey,
  );
  sockets[0].emitServerMessage({
    type: 'e2ee',
    clientId: 'client-1',
    envelope: allowedEnvelope,
  });

  // E2EE allowed control request: POST /api/pause
  const controlEnvelope = sealTransportEnvelope(
    JSON.stringify({
      reqId: 'req-pause',
      method: 'POST',
      path: '/api/pause',
      body: { reason: 'parent' },
      clientX25519PublicKey: clientKeys.rawPublicKey,
    }),
    identityPublic.x25519PublicKey,
  );
  sockets[0].emitServerMessage({
    type: 'e2ee',
    clientId: 'client-1',
    envelope: controlEnvelope,
  });

  // E2EE disallowed paths: SSRF, path traversal, admin endpoints
  const blockedRequests = [
    { reqId: 'bad-1', method: 'GET', path: '/etc/passwd' },
    { reqId: 'bad-2', method: 'GET', path: '/api/../../etc/passwd' },
    { reqId: 'bad-3', method: 'POST', path: '/api/mcp' },
    { reqId: 'bad-4', method: 'POST', path: '/api/mobile/pair/start' },
    { reqId: 'bad-5', method: 'POST', path: '/api/remote/config' },
    { reqId: 'bad-6', method: 'GET', path: 'http://127.0.0.1:4310/api/snapshot' },
    { reqId: 'bad-7', method: 'DELETE', path: '/api/snapshot' },
  ];
  for (const bad of blockedRequests) {
    assert.equal(isAllowedRemoteApiRequest(bad.method, bad.path), false);
    const env = sealTransportEnvelope(
      JSON.stringify({ ...bad, clientX25519PublicKey: clientKeys.rawPublicKey }),
      identityPublic.x25519PublicKey,
    );
    sockets[0].emitServerMessage({
      type: 'e2ee',
      clientId: 'client-1',
      envelope: env,
    });
  }

  await new Promise((r) => setTimeout(r, 25));

  // Only the two allowed requests reached dispatchLocalApi
  assert.deepEqual(
    dispatched.map((r) => `${r.method} ${r.path}`),
    ['GET /api/snapshot', 'POST /api/pause'],
  );

  // Decrypt all encrypted responses on client side
  const decryptedByReqId = new Map<string, { status: number; body: Record<string, unknown> }>();
  for (const resp of clientEncryptedResponses) {
    const plain = JSON.parse(openTransportEnvelope(resp.envelope, clientKeys.privateKey).toString('utf8')) as {
      reqId: string;
      status: number;
      body: Record<string, unknown>;
    };
    decryptedByReqId.set(plain.reqId, { status: plain.status, body: plain.body });
  }

  assert.deepEqual(decryptedByReqId.get('req-snap'), {
    status: 200,
    body: { status: 'online', reading: { position: 'Back' } },
  });
  assert.deepEqual(decryptedByReqId.get('req-pause'), {
    status: 200,
    body: { paused: true },
  });
  for (const bad of blockedRequests) {
    assert.equal(decryptedByReqId.get(bad.reqId)?.status, 403, `expected 403 for ${bad.path}`);
  }

  // Revoke invites
  const revoked = await manager.revokeAllInvites();
  assert.equal(revoked.revoked, 1);
  assert.equal((await manager.getStatus()).relay.activeInvites, 0);
  assert.ok(outboundFrames.some((f) => f.type === 'revoke_invite' && f.inviteId === invite.inviteId));

  // Unexpected close triggers reconnect backoff
  sockets[0].close(1006, 'network drop');
  assert.equal((await manager.getStatus()).relay.connected, false);
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(sockets.length >= 2, 'expected reconnect attempt after unexpected close');
  assert.equal((await manager.getStatus()).relay.connected, true);

  // Stop disconnects cleanly without further reconnects
  const countBeforeStop = sockets.length;
  await manager.stop();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(sockets.length, countBeforeStop);
  assert.equal((await manager.getStatus()).relay.connected, false);
});
