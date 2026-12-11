import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { SOUND_ALERT_MESSAGE } from '@cunea/shared';
import type { MonitorSnapshot } from '@cunea/shared';

const host = '192.168.1.25';
const profile = { name: 'Nursery', host, scheme: 'http', kind: 'thingino' };
const pathTo = (file: string) => new URL(file, import.meta.url).href;
const offer = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 0\r\na=sendonly\r\n';
const answer = offer.replace('sendonly', 'recvonly');

async function listen(server: ReturnType<typeof createServer>) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

async function fixture(t: TestContext, handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>) {
  const failures: unknown[] = [];
  const server = createServer((req, res) => {
    void Promise.resolve().then(() => handler(req, res)).catch((error) => {
      failures.push(error);
      res.writeHead(500).end();
    });
  });
  const port = await listen(server);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    assert.deepEqual(failures, []);
  });
  return port;
}

async function monitor(t: TestContext, env: NodeJS.ProcessEnv = {}, cameraPort?: number) {
  const home = await mkdtemp(join(tmpdir(), 'cunea-nursery-test-'));
  const reservation = createServer();
  const port = await listen(reservation);
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  const entry = pathTo('../src/server.ts');
  const monitorSession = pathTo('../src/session.ts');
  const tlsPins = pathTo('../src/tls-pin.ts');
  const thingino = pathTo('../src/thingino.ts');
  const audioMonitor = pathTo('../src/audio-monitor.ts');
  const replacements = [
    [entry, 'node:fs/promises', 'export { readFile } from "node:fs/promises"; export const stat = async () => ({});'],
    [entry, './rtsp-probe.ts', 'export const verifyCameraStream = async () => "rtsp://192.168.1.25/ch0"; export const relayRtspTls = () => {};'],
    [entry, './tls-pin.ts', `
      export { CameraCertPins, verifyPinnedPeerCertificate } from ${JSON.stringify(tlsPins)};
      let probes = 0;
      export const probeTlsCertificate = async (host, port) => {
        process.send({ type: 'probe', host, port });
        return { fingerprint256: (++probes === 1 ? 'a1' : 'b2').repeat(32) };
      };
    `],
    [entry, './go2rtc.ts', `
      export const startGo2rtc = async () => ({
        running: true, rtspUrl: 'rtsp://127.0.0.1:1/crib',
        async request(media, signal, offer) {
          signal.throwIfAborted();
          process.send({ type: 'offer', media, offer });
          return new Response(${JSON.stringify(answer)}, { status: 201, headers: { 'Content-Type': 'application/sdp' } });
        },
        async setSoothingAudio(audio) { process.send({ type: 'speaker', bytes: audio?.pcm.length ?? 0 }); },
        async stop() { process.send({ type: 'router-stopped' }); },
      });
    `],
    [monitorSession, './ffmpeg.ts', `
      import { readFileSync } from 'node:fs';
      const jpeg = readFileSync(new URL(${JSON.stringify(pathTo('../../../fixtures/poster.jpg'))}));
      export const readFrames = (_input, _sampleMs, onFrame) => {
        let frameMs = 0;
        const interval = setInterval(() => { onFrame({ jpeg, frameMs }); frameMs += 250; }, 100);
        return () => clearInterval(interval);
      };
    `],
    [audioMonitor, 'node:child_process', `
      import { EventEmitter } from 'node:events';
      import { PassThrough } from 'node:stream';
      export const spawn = (_file, args) => {
        process.send({ type: 'audio-start', url: args[args.indexOf('-i') + 1] });
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.kill = (signal) => {
          process.send({ type: 'audio-stop', signal });
          setImmediate(() => child.emit('close'));
          return true;
        };
        const pcm = Buffer.alloc(3200 * 26);
        for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(15000, i);
        setImmediate(() => child.stdout.write(pcm));
        return child;
      };
    `],
    ...(cameraPort === undefined ? [] : [[thingino, 'node:http', `
      import { request as httpRequest } from 'node:http';
      export const request = (options, callback) =>
        httpRequest({ ...options, hostname: '127.0.0.1', port: ${cameraPort}, lookup: undefined }, callback);
    `]]),
  ];
  // Exercise the real server, session and auth client with controlled camera I/O.
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { registerHooks } from 'node:module';
    const replacements = ${JSON.stringify(replacements)};
    registerHooks({ resolve(specifier, context, next) {
      const match = replacements.find(([parent, name]) => parent === context.parentURL && name === specifier);
      return match ? { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(match[2]) }
        : next(specifier, context);
    } });
    await import(${JSON.stringify(entry)});
  `], {
    env: { HOME: home, PORT: String(port), PATH: process.env.PATH, ALERT_MAC_ENABLED: 'false', ...env },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const closed = once(child, 'close');
  async function stop() { child.kill(); await closed; }
  t.after(async () => { await stop(); await rm(home, { force: true, recursive: true }); });
  const { stderr, stdout } = child;
  assert(stderr && stdout);
  let errors = '';
  stderr.setEncoding('utf8').on('data', (chunk) => { errors += chunk; });
  const messages: Record<string, unknown>[] = [];
  child.on('message', (message: Record<string, unknown>) => messages.push(message));
  const origin = 'http://127.0.0.1:' + port;
  await new Promise<void>((resolve, reject) => {
    let output = '';
    stdout.setEncoding('utf8').on('data', (chunk) => {
      output += chunk;
      if (output.includes(origin)) resolve();
    });
    child.once('error', reject);
    child.once('exit', () => reject(new Error(errors)));
  });

  function call(path: string, init?: RequestInit) {
    return fetch(origin + path, { signal: AbortSignal.timeout(5_000), ...init });
  }
  function post(path: string, body: object, headers: Record<string, string> = {}) {
    return call(path, {
      method: 'POST', body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', 'X-Cunea-Client': '1', ...headers },
    });
  }
  async function snapshot(): Promise<MonitorSnapshot> {
    const response = await call('/api/stream');
    let body = '';
    for await (const chunk of response.body!) {
      body += Buffer.from(chunk).toString();
      const data = /^data: (.*)$/m.exec(body)?.[1];
      if (data && body.includes('\n\n')) return JSON.parse(data);
    }
    throw new Error('No snapshot received.');
  }
  return { call, post, snapshot, home, origin, messages, stop };
}

async function until(condition: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 4_000;
  while (!await condition()) {
    assert.ok(Date.now() < deadline, 'Timed out waiting for monitor state.');
    await delay(30);
  }
}

test('talk accepts one send-only audio track and forwards the original SDP', { timeout: 12_000 }, async (t) => {
  const app = await monitor(t);
  const { id } = await (await app.post('/api/camera/devices', profile)).json();
  assert.equal((await app.post('/api/camera/watch?id=' + id, {})).status, 201);
  assert.equal((await app.snapshot()).liveVideoUrls?.talk, '/api/live/talk');
  function talk(body: string, headers: Record<string, string> = {}) {
    return app.call('/api/live/talk', { method: 'POST', body,
      headers: { 'X-Cunea-Client': '1', 'Content-Type': 'application/sdp', ...headers } });
  }

  assert.equal((await app.call('/api/live/talk')).status, 405);
  assert.equal((await talk(offer, { 'X-Cunea-Client': '0' })).status, 403);
  assert.equal((await talk(offer, { Origin: 'https://outside.example' })).status, 403);
  assert.equal((await talk(offer, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await talk(offer, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await talk(offer + 'a=x:' + 'é'.repeat(33_000))).status, 413);
  for (const invalid of [
    '', offer.replace('audio', 'video'), offer.replace('sendonly', 'sendrecv'), offer.replace('sendonly', 'recvonly'),
    offer + 'm=audio 9 UDP/TLS/RTP/SAVPF 0\r\na=sendonly\r\n',
    offer + 'm=video 0 UDP/TLS/RTP/SAVPF 0\r\n', offer + 'a=recvonly\r\n',
    offer + 'a=recvonly:unexpected\r\n',
    offer.replace('m=audio', 'a=sendrecv\r\nm=audio'), offer.replace('m=audio 9', 'm=audio 0'),
  ]) assert.equal((await talk(invalid)).status, 400, invalid);
  const accepted = await talk(offer, { Origin: app.origin, 'Sec-Fetch-Site': 'same-origin' });
  assert.equal(accepted.status, 201);
  assert.equal(accepted.headers.get('Content-Type'), 'application/sdp');
  assert.equal(await accepted.text(), answer);
  assert.deepEqual(app.messages.filter(({ type }) => type === 'offer'), [{ type: 'offer', media: 'talk', offer }]);

  await until(async () => (await app.snapshot()).status === 'online');
  const sound = '/api/camera/controls/sound?id=' + id;
  assert.equal((await app.post(sound, { sound: 'remote-file' })).status, 400);
  assert.equal((await app.post(sound, { sound: 'white_noise' })).status, 200);
  assert.equal((await app.post(sound, { sound: 'lullaby' })).status, 200);
  assert.equal((await app.post(sound, { sound: 'stop' })).status, 200);
  assert.deepEqual(app.messages.filter(({ type }) => type === 'speaker').map(({ bytes }) => bytes), [256000, 256000, 0]);
});

test('cry alerts default on, publish meter and sound events, and stop with playback', { timeout: 12_000 }, async (t) => {
  const alerts: unknown[] = [];
  const port = await fixture(t, async (req, res) => {
    alerts.push(await json(req));
    res.writeHead(204).end();
  });
  const app = await monitor(t, { ALERT_WEBHOOK_URL: 'http://127.0.0.1:' + port });
  const toggle = '/api/audio/toggle';
  assert.equal((await app.snapshot()).audio?.enabled, true);
  assert.equal((await app.call(toggle)).status, 405);
  assert.equal((await app.post(toggle, { enabled: false }, { 'X-Cunea-Client': '0' })).status, 403);
  assert.equal((await app.post(toggle, { enabled: true }, { Origin: 'https://outside.example' })).status, 403);
  assert.equal((await app.post(toggle, { enabled: 'false' })).status, 400);

  const { id } = await (await app.post('/api/camera/devices', profile)).json();
  assert.equal((await app.post('/api/camera/watch?id=' + id, {})).status, 201);
  await until(() => alerts.length === 1);
  const loud = await app.snapshot();
  assert.equal(loud.audio?.loud, true);
  assert.ok(loud.audio.level > 0);
  assert.equal(loud.events.at(-1)?.kind, 'sound');
  assert.equal(loud.events.at(-1)?.message, SOUND_ALERT_MESSAGE);
  assert.equal((alerts[0] as Record<string, unknown>).id, loud.events.at(-1)?.id);
  assert.equal((alerts[0] as Record<string, unknown>).kind, 'sound');
  assert.deepEqual((await (await app.post(toggle, { enabled: false })).json()).audio,
    { enabled: false, level: 0, db: -60, loud: false });
  await until(() => app.messages.filter(({ type }) => type === 'audio-stop').length === 1);

  await app.post('/api/pause', {});
  await app.post(toggle, { enabled: true });
  assert.equal(app.messages.filter(({ type }) => type === 'audio-start').length, 1);
  await app.post('/api/resume', {});
  await until(() => app.messages.filter(({ type }) => type === 'audio-start').length === 2);
  assert.ok(app.messages.filter(({ type }) => type === 'audio-start').every(({ url }) => url === 'rtsp://127.0.0.1:1/crib'));
  await app.stop();
  assert.equal(app.messages.filter(({ type }) => type === 'audio-stop').length, 2);
  assert.ok(app.messages.some(({ type }) => type === 'router-stopped'));
});

test('nursery controls use camera credentials and TLS routes persist and forget pins', { timeout: 12_000 }, async (t) => {
  const session = 'a'.repeat(32);
  let privacy = false;
  const writes: { path: string; method?: string; body: object }[] = [];
  const port = await fixture(t, async (req, res) => {
    const url = new URL(req.url!, 'http://camera.local');
    const path = url.searchParams.get('agent_path') ?? url.pathname;
    function reply(data: object) { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(data)); }
    if (path === '/x/login.cgi') {
      assert.deepEqual(await json(req),
        { username: 'root', password: Buffer.from('camera-admin').toString('base64'), encoding: 'base64' });
      res.setHeader('Set-Cookie', 'thingino_session=' + session + '; Path=/');
      return reply({ success: true });
    }
    assert.equal(req.headers.cookie, 'thingino_session=' + session);
    if (req.method === 'POST' || req.method === 'PATCH') {
      const body = await json(req) as { enabled?: boolean };
      writes.push({ path, method: req.method, body });
      if (path === '/api/v1/actions/privacy') privacy = body.enabled === true;
      return reply({ status: 'accepted', resource: body });
    }
    if (path === '/api/v1/config') return reply({ privacy: { enabled: privacy }, image: { hflip: false, vflip: false },
      streams: [{ osd: { enabled: true } }] });
    if (path === '/api/v1/capabilities/privacy') return reply({ enabled: true });
    if (path === '/api/v1/runtime/heartbeat') return reply({ white_state: 0 });
    if (path === '/api/v1/settings/motion/enabled') return reply({ enabled: false });
    res.writeHead(404).end();
  });
  const app = await monitor(t, {}, port);
  const { id } = await (await app.post('/api/camera/devices', profile)).json();
  const query = '?id=' + id;
  const controls = '/api/camera/controls';
  const tls = '/api/camera/tls';
  assert.equal((await app.call(controls + query)).status, 401);
  assert.equal((await app.post(controls + query, {})).status, 405);
  assert.equal((await app.post('/api/camera/auth' + query, { password: 'camera-admin' })).status, 200);
  const controlState = (await (await app.call(controls + query)).json());
  assert.deepEqual(controlState.privacy, { supported: true, enabled: false });
  assert.deepEqual(controlState.nightlight, { supported: true, enabled: false });
  assert.equal(controlState.zoom.supported, false);
  assert.equal((await app.post(controls + '/privacy' + query, { enabled: 'yes' })).status, 400);
  assert.equal((await app.post(controls + '/privacy' + query, { enabled: true }, { Origin: 'https://outside.example' })).status, 403);
  assert.equal((await app.post(controls + '/privacy' + query, { enabled: true })).status, 200);
  assert.equal((await app.post(controls + '/image' + query, { hflip: true, vflip: true })).status, 200);
  assert.equal((await app.post(controls + '/zoom' + query, { factor: 2 })).status, 400);
  assert.equal((await app.post(controls + '/motion' + query, { enabled: true })).status, 200);
  assert.deepEqual(writes, [
    { path: '/api/v1/actions/privacy', method: 'POST', body: { enabled: true } },
    { path: '/api/v1/settings/image/hflip', method: 'PATCH', body: { hflip: true } },
    { path: '/api/v1/settings/image/vflip', method: 'PATCH', body: { vflip: true } },
    { path: '/api/v1/settings/motion/enabled', method: 'PATCH', body: { enabled: true } },
  ]);
  assert.equal((await (await app.call(controls + query)).json()).privacy.enabled, true);

  assert.equal((await app.call(tls + '?id=missing')).status, 404);
  assert.equal((await app.post(tls + '/trust' + query, {}, { 'X-Cunea-Client': '0' })).status, 403);
  assert.deepEqual(await (await app.call(tls + query)).json(), { host, pinned: false });
  const trustedResponse = await app.post(tls + '/trust' + query, {});
  assert.equal(trustedResponse.status, 200);
  const trusted = await trustedResponse.json();
  assert.deepEqual(trusted, { host, pinned: true, sha256: 'A1'.repeat(32), firstSeenAt: trusted.firstSeenAt });
  assert.equal(new Date(trusted.firstSeenAt).toISOString(), trusted.firstSeenAt);
  assert.equal((await app.post(tls + '/trust' + query, {})).status, 409);
  assert.deepEqual(await (await app.call(tls + query)).json(), trusted);
  const file = join(app.home, '.cunea', 'camera-certs.json');
  assert.equal(JSON.parse(await readFile(file, 'utf8')).pins[host].sha256, trusted.sha256);
  assert.deepEqual(await (await app.post(tls + '/forget' + query, {})).json(), { host, pinned: false });
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).pins, {});

  const { id: encryptedId } = await (await app.post('/api/camera/devices', {
    ...profile, host: '10.0.0.12', stream: { scheme: 'rtsps', port: 322, path: '/ch0' },
  })).json();
  assert.equal((await app.post(tls + '/trust?id=' + encryptedId, {})).status, 200);
  assert.deepEqual(app.messages.filter(({ type }) => type === 'probe').map(({ port }) => port), [443, 443, 322]);
});

test('server gates inference on unchanged frames by default and allows MOTION_GATE=0', { timeout: 15_000 }, async (t) => {
  let calls = 0;
  const port = await fixture(t, (req, res) => {
    req.resume();
    calls++;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content: 'front' } }] }));
  });
  const env = { VLM_MODEL: 'fixture', VLM_PROVIDER: 'openai-compatible', VLM_BASE_URL: 'http://127.0.0.1:' + port + '/v1' };
  const gated = await monitor(t, env);
  assert.equal((await gated.post('/api/run?mode=model', {})).status, 201);
  await until(async () => ((await gated.snapshot()).reading?.frameMs ?? 0) >= 1000);
  assert.equal(calls, 1);
  await gated.stop();

  calls = 0;
  const ungated = await monitor(t, { ...env, MOTION_GATE: '0' });
  assert.equal((await ungated.post('/api/run?mode=model', {})).status, 201);
  await until(() => calls >= 4);
});
