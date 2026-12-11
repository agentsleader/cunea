import assert from 'node:assert/strict';
import { createHash, createHmac, generateKeyPairSync } from 'node:crypto';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRelayServer } from '../../relay/src/server.ts';
import {
  createRemoteTransportManager,
  openTransportEnvelope,
  sealTransportEnvelope,
} from '../src/remote-transport.ts';
import type { E2eeEnvelope } from '../src/remote-transport.ts';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const remoteClientPath = join(repo, 'apps', 'viewer', 'src', 'remote-client.ts');
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');

function extractRawX25519(publicKey: ReturnType<typeof generateKeyPairSync>['publicKey']): string {
  const der = publicKey.export({ format: 'der', type: 'spki' });
  return der.subarray(X25519_SPKI_PREFIX.length).toString('base64url');
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition.');
}

test('End-to-end: Home Node RemoteTransportManager connects to real Blind Relay and serves blind E2EE API + WebRTC signals', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'cunea-relay-e2e-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const forwardedMeta: { from: string; to: string; byteLength: number }[] = [];
  const relay = createRelayServer({
    host: '127.0.0.1',
    port: 0,
    onEnvelopeForwarded: (meta) => {
      forwardedMeta.push(meta);
    },
  });
  const { port } = await relay.listen();
  t.after(() => relay.close());

  const relayUrl = `ws://127.0.0.1:${port}/ws`;
  const signalsReceived: unknown[] = [];

  const manager = createRemoteTransportManager({
    dataDir,
    port: 4310,
    execTailscale: async () => {
      const err = new Error('missing') as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    },
    dispatchLocalApi: async (req) => {
      if (req.method === 'GET' && req.path === '/api/snapshot') {
        return { status: 200, body: { secretNurseryMarker: 'baby-sleeping-peacefully', status: 'online' } };
      }
      if (req.method === 'POST' && req.path === '/api/pause') {
        return { status: 200, body: { paused: true } };
      }
      return { status: 404, body: { error: 'Not found' } };
    },
    onSignal: (_clientId, payload, reply) => {
      signalsReceived.push(payload);
      reply({ sdp: 'v=0\r\ns=cunea-answer' });
    },
  });
  t.after(() => manager.stop());

  await manager.updateConfig({ relayEnabled: true, relayUrl });
  await manager.start();
  await waitFor(async () => (await manager.getStatus()).relay.connected);

  const invite = await manager.createRelayInvite(15);
  await new Promise((r) => setTimeout(r, 30));

  // Connect a real remote WebSocket client using HMAC invite proof
  const clientKeyPair = generateKeyPairSync('x25519');
  const clientPubB64Url = extractRawX25519(clientKeyPair.publicKey);
  const clientId = 'remote-phone-1';
  const clientWs = new WebSocket(relayUrl);
  t.after(() => {
    try { clientWs.close(); } catch { /* ignore */ }
  });

  const receivedRawFrames: string[] = [];
  const receivedMessages: Record<string, unknown>[] = [];
  let registered = false;

  clientWs.addEventListener('message', (event) => {
    const raw = String(event.data);
    receivedRawFrames.push(raw);
    const msg = JSON.parse(raw) as Record<string, unknown>;
    receivedMessages.push(msg);
    if (msg.type === 'hello' && typeof msg.nonce === 'string') {
      const tokenHash = createHash('sha256').update(invite.joinSecret, 'utf8').digest('hex');
      const proof = createHmac('sha256', tokenHash)
        .update(`cunea-relay-invite-v1:${msg.nonce}:${invite.nodeId}:${clientId}`, 'utf8')
        .digest('hex');
      clientWs.send(JSON.stringify({
        type: 'connect_client',
        nodeId: invite.nodeId,
        clientId,
        clientX25519PublicKey: clientPubB64Url,
        inviteId: invite.inviteId,
        proof,
      }));
    } else if (msg.type === 'registered') {
      registered = true;
    }
  });

  await waitFor(() => registered);
  assert.equal((await manager.getStatus()).relay.activePeers, 1);

  // 1) Send E2EE GET /api/snapshot
  const snapEnvelope = sealTransportEnvelope(
    JSON.stringify({
      reqId: 'e2e-snap',
      method: 'GET',
      path: '/api/snapshot',
      clientX25519PublicKey: clientPubB64Url,
    }),
    invite.nodeX25519PublicKey,
  );
  clientWs.send(JSON.stringify({
    type: 'e2ee',
    to: invite.nodeId,
    requestId: 'e2e-snap',
    envelope: snapEnvelope,
  }));

  // 2) Send E2EE blocked path (/etc/passwd) -> must receive encrypted 403
  const blockedEnvelope = sealTransportEnvelope(
    JSON.stringify({
      reqId: 'e2e-blocked',
      method: 'GET',
      path: '/etc/passwd',
      clientX25519PublicKey: clientPubB64Url,
    }),
    invite.nodeX25519PublicKey,
  );
  clientWs.send(JSON.stringify({
    type: 'e2ee',
    to: invite.nodeId,
    requestId: 'e2e-blocked',
    envelope: blockedEnvelope,
  }));

  // 3) Send WebRTC offer signal -> receive answer
  clientWs.send(JSON.stringify({
    type: 'signal',
    to: invite.nodeId,
    signalType: 'offer',
    payload: { sdp: 'v=0\r\ns=client-offer' },
  }));

  await waitFor(() => {
    const e2eeCount = receivedMessages.filter((m) => m.type === 'e2ee').length;
    const signalCount = receivedMessages.filter((m) => m.type === 'signal').length;
    return e2eeCount >= 2 && signalCount >= 1;
  });

  const decryptedResponses = new Map<string, { status: number; body: Record<string, unknown> }>();
  for (const msg of receivedMessages.filter((m) => m.type === 'e2ee')) {
    const plain = JSON.parse(
      openTransportEnvelope(msg.envelope as E2eeEnvelope, clientKeyPair.privateKey).toString('utf8'),
    ) as { reqId: string; status: number; body: Record<string, unknown> };
    decryptedResponses.set(plain.reqId, { status: plain.status, body: plain.body });
  }

  assert.deepEqual(decryptedResponses.get('e2e-snap'), {
    status: 200,
    body: { secretNurseryMarker: 'baby-sleeping-peacefully', status: 'online' },
  });
  assert.equal(decryptedResponses.get('e2e-blocked')?.status, 403);
  assert.equal(signalsReceived.length, 1);

  // Verify relay forwarded envelopes and ZERO plaintext appeared on raw wire frames
  assert.ok(forwardedMeta.length >= 4);
  for (const raw of receivedRawFrames) {
    assert.equal(raw.includes('baby-sleeping-peacefully'), false);
    assert.equal(raw.includes('/api/snapshot'), false);
    assert.equal(raw.includes('/etc/passwd'), false);
  }
});

interface LoadedRelayApiClient {
  connect(): Promise<void>;
  getStatus(): string;
  request<T>(payload: { method: string; path: string; body?: unknown }): Promise<T>;
  close(): void;
}

interface LoadedRemoteClientModule {
  RelayApiClient: new (options: {
    relayUrl: string;
    nodeId: string;
    nodeX25519PublicKey?: string;
    inviteId?: string;
    joinSecret?: string;
  }) => LoadedRelayApiClient;
}

test('End-to-end: Viewer RelayApiClient <-> real Blind Relay <-> Home Node RemoteTransportManager', async (t) => {
  try {
    await access(remoteClientPath);
  } catch {
    t.skip('apps/viewer/src/remote-client.ts not present in headless export');
    return;
  }

  const { RelayApiClient } = await import(pathToFileURL(remoteClientPath).href) as LoadedRemoteClientModule;

  const dataDir = await mkdtemp(join(tmpdir(), 'cunea-viewer-relay-e2e-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const relay = createRelayServer({ host: '127.0.0.1', port: 0 });
  const { port } = await relay.listen();
  t.after(() => relay.close());

  const relayUrl = `ws://127.0.0.1:${port}/ws`;
  const manager = createRemoteTransportManager({
    dataDir,
    port: 4310,
    execTailscale: async () => {
      const err = new Error('missing') as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    },
    dispatchLocalApi: async (req) => {
      if (req.method === 'GET' && req.path === '/api/snapshot') {
        return { status: 200, body: { status: 'online', via: 'blind-e2ee-relay' } };
      }
      return { status: 404, body: { error: 'Not found' } };
    },
  });
  t.after(() => manager.stop());

  await manager.updateConfig({ relayEnabled: true, relayUrl });
  await manager.start();
  await waitFor(async () => (await manager.getStatus()).relay.connected);

  const invite = await manager.createRelayInvite(15);
  await new Promise((r) => setTimeout(r, 30));

  const client = new RelayApiClient({
    relayUrl,
    nodeId: invite.nodeId,
    nodeX25519PublicKey: invite.nodeX25519PublicKey,
    inviteId: invite.inviteId,
    joinSecret: invite.joinSecret,
  });
  t.after(() => client.close());

  await client.connect();
  assert.equal(client.getStatus(), 'connected');

  const response = await client.request<{ status: number; body: { status: string; via: string } }>({
    method: 'GET',
    path: '/api/snapshot',
  });
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, { status: 'online', via: 'blind-e2ee-relay' });
});
