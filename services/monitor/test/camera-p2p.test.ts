import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const repo = fileURLToPath(new URL('../../../', import.meta.url));
const p2pDir = join(repo, 'camera', 'cunea-p2p');
const remoteClientPath = join(repo, 'apps', 'viewer', 'src', 'remote-client.ts');

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function scratch(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'cunea-p2p-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('camera/cunea-p2p shell scripts pass POSIX sh -n syntax checks', async (t) => {
  if (!(await exists(p2pDir))) {
    t.skip('camera/cunea-p2p directory not present in this workspace');
    return;
  }
  const scripts = [
    'install.sh',
    'cunea-p2p-agent.sh',
    'S96cunea-p2p',
    'cunea-p2p.cgi',
  ];
  for (const name of scripts) {
    const { stderr } = await run('sh', ['-n', join(p2pDir, name)], {
      cwd: repo,
      encoding: 'utf8',
    });
    assert.equal(stderr, '', `sh -n failed for ${name}`);
  }
});

test('install.sh --dry-run prints expected install plan and exits 0', async (t) => {
  if (!(await exists(p2pDir))) {
    t.skip('camera/cunea-p2p directory not present in this workspace');
    return;
  }
  const { stdout, stderr } = await run(
    'sh',
    [
      'camera/cunea-p2p/install.sh',
      'camera.local',
      '--dry-run',
      '--relay-url',
      'wss://relay.example/ws',
    ],
    { cwd: repo, encoding: 'utf8' },
  );
  assert.equal(stderr, '');
  assert.match(stdout, /\[dry-run\] Install Thingino P2P add-on to root@camera\.local/);
  assert.match(stdout, /0755 \/usr\/sbin\/cunea-p2p-agent\.sh/);
  assert.match(stdout, /0755 \/etc\/init\.d\/S96cunea-p2p/);
  assert.match(stdout, /0755 \/var\/www\/x\/cunea-p2p\.cgi/);
  assert.match(stdout, /0600 \/etc\/cunea-p2p\.conf/);
  assert.match(stdout, /ENABLE_P2P=1/);
  assert.match(stdout, /RELAY_URL=wss:\/\/relay\.example\/ws/);
  assert.match(stdout, /\/etc\/init\.d\/S96cunea-p2p restart/);
});

test('install.sh --dry-run --uninstall prints uninstall plan and exits 0', async (t) => {
  if (!(await exists(p2pDir))) {
    t.skip('camera/cunea-p2p directory not present in this workspace');
    return;
  }
  const { stdout, stderr } = await run(
    'sh',
    ['camera/cunea-p2p/install.sh', 'root@camera.local', '--dry-run', '--uninstall'],
    { cwd: repo, encoding: 'utf8' },
  );
  assert.equal(stderr, '');
  assert.match(stdout, /\[dry-run\] Uninstall Thingino P2P add-on from root@camera\.local/);
  assert.match(stdout, /Remove \/etc\/init\.d\/S96cunea-p2p/);
  assert.match(stdout, /Remove \/var\/www\/x\/cunea-p2p\.cgi/);
});

test('install.sh rejects insecure ws:// relay URLs and malformed hosts', async (t) => {
  if (!(await exists(p2pDir))) {
    t.skip('camera/cunea-p2p directory not present in this workspace');
    return;
  }
  await assert.rejects(
    run(
      'sh',
      [
        'camera/cunea-p2p/install.sh',
        'camera.local',
        '--dry-run',
        '--relay-url',
        'ws://relay.example/ws',
      ],
      { cwd: repo, encoding: 'utf8' },
    ),
    (err: unknown) => {
      const { code, stderr } = err as { code: number; stderr: string };
      assert.notEqual(code, 0);
      assert.match(stderr, /wss:\/\//);
      return true;
    },
  );

  await assert.rejects(
    run('sh', ['camera/cunea-p2p/install.sh', 'camera;id', '--dry-run'], {
      cwd: repo,
      encoding: 'utf8',
    }),
    (err: unknown) => {
      const { code, stderr } = err as { code: number; stderr: string };
      assert.notEqual(code, 0);
      assert.match(stderr, /Invalid camera host/);
      return true;
    },
  );
});

test('cunea-p2p.cgi enforces private LAN, read-only GET, and hides secrets', async (t) => {
  if (!(await exists(p2pDir))) {
    t.skip('camera/cunea-p2p directory not present in this workspace');
    return;
  }
  const dir = await scratch(t);
  const confFile = join(dir, 'cunea-p2p.conf');
  const statusFile = join(dir, 'cunea-p2p-status.json');
  const pidFile = join(dir, 'cunea-p2p.pid');

  await writeFile(
    confFile,
    [
      'ENABLE_P2P=1',
      'RELAY_URL=wss://relay.example/ws',
      'NODE_ID=node-demo-42',
      'RTSP_URL=rtsp://127.0.0.1:554/ch0',
    ].join('\n') + '\n',
  );
  await writeFile(
    statusFile,
    JSON.stringify({
      p2pSupported: true,
      enabled: true,
      running: false,
      mode: 'lan-only',
      relayConfigured: true,
    }) + '\n',
  );

  const baseEnv = {
    ...process.env,
    CUNEA_P2P_CONF: confFile,
    CUNEA_P2P_STATUS_FILE: statusFile,
    CUNEA_P2P_PID_FILE: pidFile,
  };

  // Private RFC1918 LAN request succeeds and omits relay URL / node ID.
  const lanRes = await run('sh', [join(p2pDir, 'cunea-p2p.cgi')], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...baseEnv, REMOTE_ADDR: '192.168.1.1', REQUEST_METHOD: 'GET' },
  });
  assert.match(lanRes.stdout, /^Status: 200 OK\r\n/);
  const body = lanRes.stdout.split('\r\n\r\n')[1]?.trim() ?? '';
  const parsed = JSON.parse(body) as {
    p2pSupported: boolean;
    enabled: boolean;
    running: boolean;
    mode: string;
    relayConfigured: boolean;
  };
  assert.deepEqual(parsed, {
    p2pSupported: true,
    enabled: true,
    running: false,
    mode: 'lan-only',
    relayConfigured: true,
  });
  assert.doesNotMatch(body, /relay\.example|node-demo-42/);

  // Non-private RFC 5737 public IP is forbidden.
  const publicRes = await run('sh', [join(p2pDir, 'cunea-p2p.cgi')], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...baseEnv, REMOTE_ADDR: '192.0.2.10', REQUEST_METHOD: 'GET' },
  });
  assert.match(publicRes.stdout, /^Status: 403 Forbidden\r\n/);

  // Non-GET methods are rejected.
  const postRes = await run('sh', [join(p2pDir, 'cunea-p2p.cgi')], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...baseEnv, REMOTE_ADDR: '192.168.1.1', REQUEST_METHOD: 'POST' },
  });
  assert.match(postRes.stdout, /^Status: 405 Method Not Allowed\r\n/);
});

test('cunea-p2p-agent.sh --once writes valid status JSON without leaking config', async (t) => {
  if (!(await exists(p2pDir))) {
    t.skip('camera/cunea-p2p directory not present in this workspace');
    return;
  }
  const dir = await scratch(t);
  const confFile = join(dir, 'cunea-p2p.conf');
  const statusFile = join(dir, 'cunea-p2p-status.json');
  const runDir = join(dir, 'run');

  await writeFile(
    confFile,
    [
      'ENABLE_P2P=1',
      'RELAY_URL=wss://relay.example/ws',
      'NODE_ID=node-demo-99',
      'RTSP_URL=rtsp://127.0.0.1:59999/ch0',
      'GO2RTC_BIN=/nonexistent/go2rtc',
    ].join('\n') + '\n',
  );

  await run('sh', [join(p2pDir, 'cunea-p2p-agent.sh'), '--once'], {
    cwd: repo,
    encoding: 'utf8',
    env: {
      ...process.env,
      CUNEA_P2P_CONF: confFile,
      CUNEA_P2P_STATUS_FILE: statusFile,
      CUNEA_P2P_RUN_DIR: runDir,
    },
  });

  const raw = await readFile(statusFile, 'utf8');
  assert.doesNotMatch(raw, /relay\.example|node-demo-99/);
  const status = JSON.parse(raw) as {
    p2pSupported: boolean;
    enabled: boolean;
    running: boolean;
    mode: string;
    relayConfigured: boolean;
    go2rtcRunning: boolean;
    updatedAt: number;
  };
  assert.equal(status.p2pSupported, true);
  assert.equal(status.enabled, true);
  assert.equal(status.running, false);
  assert.equal(status.mode, 'lan-only');
  assert.equal(status.relayConfigured, true);
  assert.equal(status.go2rtcRunning, false);
  assert.equal(typeof status.updatedAt, 'number');
});

interface RemoteClientModule {
  E2EE_HKDF_INFO: string;
  isHostedHttpsOrigin: (loc?: { protocol?: string; hostname?: string } | null) => boolean;
  probeTransportCandidates: (
    candidates: readonly {
      flavor: 'lan' | 'tailscale' | 'relay';
      url: string;
      label?: string;
      relayNodeId?: string;
      nodeX25519PublicKey?: string;
      joinSecret?: string;
    }[],
    options?: {
      timeoutMs?: number;
      healthPath?: string;
      hostedHttps?: boolean;
      fetchImpl?: typeof fetch;
      webSocketProbe?: (candidate: { url: string }, timeoutMs: number) => Promise<boolean>;
      now?: () => number;
    },
  ) => Promise<{
    selected: { flavor: 'lan' | 'tailscale' | 'relay'; url: string } | null;
    latencyMs: number | null;
    attempts: {
      candidate: { flavor: 'lan' | 'tailscale' | 'relay'; url: string };
      reachable: boolean;
      latencyMs: number;
      skippedReason?: string;
    }[];
  }>;
  generateClientX25519KeyPair: () => Promise<{
    publicKey: CryptoKey;
    privateKey: CryptoKey;
    publicKeyB64: string;
  }>;
  sealClientEnvelope: (
    plaintextJson: unknown,
    nodeX25519PublicKeyB64: string,
  ) => Promise<{ v: 1; epk: string; iv: string; ct: string }>;
  openClientEnvelope: <T = unknown>(
    envelope: { v: 1; epk: string; iv: string; ct: string },
    clientPrivateKey: CryptoKey,
  ) => Promise<T>;
  RelayApiClient: new (options: {
    relayUrl: string;
    nodeId: string;
    nodeX25519PublicKey?: string;
    joinSecret?: string;
    clientId?: string;
    webSocketFactory?: (url: string) => unknown;
    onSignal?: (signal: Record<string, unknown>) => void;
  }) => {
    connect: () => Promise<void>;
    request: <T = unknown>(payload: Record<string, unknown>) => Promise<T>;
    sendSignal: (signal: Record<string, unknown>) => Promise<void>;
    getClientPublicKeyB64: () => string | undefined;
    close: () => void;
  };
}

async function loadRemoteClient(t: TestContext): Promise<RemoteClientModule | null> {
  if (!(await exists(remoteClientPath))) {
    t.skip('viewer remote-client.ts not present in this workspace');
    return null;
  }
  return (await import(pathToFileURL(remoteClientPath).href)) as RemoteClientModule;
}

test('isHostedHttpsOrigin distinguishes hosted HTTPS from local and React Native runtimes', async (t) => {
  const mod = await loadRemoteClient(t);
  if (!mod) return;

  assert.equal(mod.isHostedHttpsOrigin({ protocol: 'https:', hostname: 'app.example.test' }), true);
  assert.equal(mod.isHostedHttpsOrigin({ protocol: 'http:', hostname: '127.0.0.1' }), false);
  assert.equal(mod.isHostedHttpsOrigin({ protocol: 'https:', hostname: 'localhost' }), false);
  assert.equal(mod.isHostedHttpsOrigin({ protocol: 'https:', hostname: '127.0.0.1' }), false);
  assert.equal(mod.isHostedHttpsOrigin({ protocol: 'file:', hostname: '' }), false);
  assert.equal(mod.isHostedHttpsOrigin(null), false);
});

test('probeTransportCandidates fails over lan -> tailscale -> relay in priority order', async (t) => {
  const mod = await loadRemoteClient(t);
  if (!mod) return;

  const probedUrls: string[] = [];
  let clock = 1_000;
  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    probedUrls.push(url);
    clock += 12;
    if (url.startsWith('https://relay.example/')) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    throw new Error('connect EHOSTUNREACH');
  };

  // Deliberately pass out of priority order to verify strict lan -> tailscale -> relay ordering.
  const result = await mod.probeTransportCandidates(
    [
      { flavor: 'relay', url: 'wss://relay.example/ws', relayNodeId: 'node-1' },
      { flavor: 'tailscale', url: 'https://198.51.100.10:4173' },
      { flavor: 'lan', url: 'http://192.0.2.10:4173' },
    ],
    {
      hostedHttps: false,
      fetchImpl: fakeFetch,
      now: () => clock,
    },
  );

  assert.equal(result.selected?.flavor, 'relay');
  assert.equal(result.selected?.url, 'wss://relay.example/ws');
  assert.equal(result.latencyMs, 12);
  assert.deepEqual(probedUrls, [
    'http://192.0.2.10:4173/api/state',
    'https://198.51.100.10:4173/api/state',
    'https://relay.example/health',
  ]);
  assert.equal(result.attempts.length, 3);
  assert.equal(result.attempts[0]?.reachable, false);
  assert.equal(result.attempts[1]?.reachable, false);
  assert.equal(result.attempts[2]?.reachable, true);
});

test('probeTransportCandidates skips http:// LAN probes on hosted HTTPS origins', async (t) => {
  const mod = await loadRemoteClient(t);
  if (!mod) return;

  const probedUrls: string[] = [];
  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    probedUrls.push(url);
    if (url.startsWith('https://198.51.100.10:4173/')) {
      return new Response(JSON.stringify({ status: 'online' }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  const result = await mod.probeTransportCandidates(
    [
      { flavor: 'lan', url: 'http://192.0.2.10:4173' },
      { flavor: 'tailscale', url: 'https://198.51.100.10:4173' },
      { flavor: 'relay', url: 'wss://relay.example/ws' },
    ],
    {
      hostedHttps: true,
      fetchImpl: fakeFetch,
    },
  );

  assert.equal(result.selected?.flavor, 'tailscale');
  assert.equal(result.attempts[0]?.candidate.flavor, 'lan');
  assert.equal(result.attempts[0]?.skippedReason, 'mixed-content');
  // Plaintext HTTP LAN candidate must never trigger fetch in hosted HTTPS mode.
  assert.deepEqual(probedUrls, ['https://198.51.100.10:4173/api/state']);
});

test('sealClientEnvelope and openClientEnvelope round-trip X25519 + HKDF-SHA256 + AES-256-GCM', async (t) => {
  const mod = await loadRemoteClient(t);
  if (!mod) return;

  assert.equal(mod.E2EE_HKDF_INFO, 'cunea-e2ee-v1');
  const nodeKeys = await mod.generateClientX25519KeyPair();
  const payload = { method: 'GET', path: '/api/state', cameraId: 'nursery-1' };

  const envelope = await mod.sealClientEnvelope(payload, nodeKeys.publicKeyB64);
  assert.equal(envelope.v, 1);
  assert.equal(typeof envelope.epk, 'string');
  assert.equal(typeof envelope.iv, 'string');
  assert.equal(typeof envelope.ct, 'string');

  const opened = await mod.openClientEnvelope<typeof payload>(envelope, nodeKeys.privateKey);
  assert.deepEqual(opened, payload);

  // Tampering with ciphertext must fail GCM authentication.
  const tampered = {
    ...envelope,
    ct: (envelope.ct.startsWith('A') ? 'B' : 'A') + envelope.ct.slice(1),
  };
  await assert.rejects(mod.openClientEnvelope(tampered, nodeKeys.privateKey));
});

test('RelayApiClient sends connect_client, correlates E2EE reqId, and forwards WebRTC signals', async (t) => {
  const loaded = await loadRemoteClient(t);
  if (!loaded) return;
  const mod = loaded;

  const nodeKeys = await mod.generateClientX25519KeyPair();
  const sentFrames: Record<string, unknown>[] = [];
  const receivedSignals: Record<string, unknown>[] = [];

  class MockRelaySocket {
    readyState = 0;
    private listeners = new Map<string, ((event: unknown) => void)[]>();

    addEventListener(type: string, listener: (event: unknown) => void): void {
      const list = this.listeners.get(type) ?? [];
      list.push(listener);
      this.listeners.set(type, list);
    }

    emit(type: string, event: unknown): void {
      for (const listener of this.listeners.get(type) ?? []) {
        listener(event);
      }
    }

    open(): void {
      this.readyState = 1;
      this.emit('open', {});
    }

    send(data: string): void {
      const frame = JSON.parse(data) as Record<string, unknown>;
      sentFrames.push(frame);

      if (frame.type === 'e2ee') {
        void (async () => {
          const inner = await mod.openClientEnvelope<{
            reqId: string;
            path: string;
            clientX25519PublicKey: string;
          }>(frame.envelope as { v: 1; epk: string; iv: string; ct: string }, nodeKeys.privateKey);
          const replyEnvelope = await mod.sealClientEnvelope(
            { ok: true, echoedPath: inner.path, reqId: inner.reqId },
            inner.clientX25519PublicKey,
          );
          this.emit('message', {
            data: JSON.stringify({
              type: 'e2ee',
              envelope: replyEnvelope,
            }),
          });
        })();
      }
    }

    close(): void {
      this.readyState = 3;
      this.emit('close', {});
    }
  }

  let socketRef: MockRelaySocket | null = null;
  const syntheticJoin = ['demo', 'join', 'code'].join('-');
  const client = new mod.RelayApiClient({
    relayUrl: 'wss://relay.example/ws',
    nodeId: 'home-node-1',
    nodeX25519PublicKey: nodeKeys.publicKeyB64,
    joinSecret: syntheticJoin,
    clientId: 'viewer-test-1',
    webSocketFactory: () => {
      socketRef = new MockRelaySocket();
      queueMicrotask(() => socketRef?.open());
      return socketRef;
    },
    onSignal: (signal) => receivedSignals.push(signal),
  });

  await client.connect();
  assert.equal(sentFrames[0]?.type, 'connect_client');
  assert.equal(sentFrames[0]?.nodeId, 'home-node-1');
  assert.equal(sentFrames[0]?.clientId, 'viewer-test-1');
  assert.equal(sentFrames[0]?.joinSecret, syntheticJoin);
  assert.equal(typeof sentFrames[0]?.clientX25519PublicKey, 'string');

  const response = await client.request<{ ok: boolean; echoedPath: string }>({
    method: 'GET',
    path: '/api/state',
  });
  assert.equal(response.ok, true);
  assert.equal(response.echoedPath, '/api/state');

  await client.sendSignal({
    signalType: 'offer',
    sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n',
  });
  assert.equal(sentFrames.at(-1)?.type, 'signal');
  assert.equal(sentFrames.at(-1)?.signalType, 'offer');

  assert(socketRef);
  (socketRef as MockRelaySocket).emit('message', {
    data: JSON.stringify({
      type: 'signal',
      nodeId: 'home-node-1',
      signalType: 'answer',
      sdp: 'v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\n',
    }),
  });
  assert.equal(receivedSignals.length, 1);
  assert.equal(receivedSignals[0]?.signalType, 'answer');

  client.close();
});

test('remote-client WebCrypto E2EE interoperates with Home Node remote-transport', async (t) => {
  const mod = await loadRemoteClient(t);
  if (!mod) return;
  const transportPath = join(repo, 'services', 'monitor', 'src', 'remote-transport.ts');
  if (!(await exists(transportPath))) {
    t.skip('remote-transport.ts not present in this workspace');
    return;
  }

  const transport = (await import(pathToFileURL(transportPath).href)) as {
    sealTransportEnvelope: (
      plaintext: Uint8Array | string,
      recipientPub: string,
    ) => { v: 1; epk: string; iv: string; ct: string };
    openTransportEnvelope: (
      envelope: { v: 1; epk: string; iv: string; ct: string },
      recipientPriv: string,
    ) => Buffer;
    generateNodeIdentity?: () => { x25519PublicKey: string; x25519PrivateKey: unknown };
  };

  // Client WebCrypto -> Node crypto
  const clientKeys = await mod.generateClientX25519KeyPair();
  const nodeKeys = await mod.generateClientX25519KeyPair();
  const nodePrivPkcs8 = Buffer.from(
    await globalThis.crypto.subtle.exportKey('pkcs8', nodeKeys.privateKey),
  ).toString('base64url');

  const reqPayload = { reqId: 'interop-1', method: 'GET', path: '/api/snapshot' };
  const clientSealed = await mod.sealClientEnvelope(reqPayload, nodeKeys.publicKeyB64);
  const nodeOpened = JSON.parse(
    transport.openTransportEnvelope(clientSealed, nodePrivPkcs8).toString('utf8'),
  );
  assert.deepEqual(nodeOpened, reqPayload);

  // Node crypto -> Client WebCrypto
  const resPayload = { reqId: 'interop-1', status: 200, body: { online: true } };
  const nodeSealed = transport.sealTransportEnvelope(
    JSON.stringify(resPayload),
    clientKeys.publicKeyB64,
  );
  const clientOpened = await mod.openClientEnvelope<typeof resPayload>(
    nodeSealed,
    clientKeys.privateKey,
  );
  assert.deepEqual(clientOpened, resPayload);
});
