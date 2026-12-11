import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { parsePairingInput } from '@cunea/shared';
import type { MonitorSnapshot } from '@cunea/shared';

const lanIp = '192.168.1.25';
const freshJpeg = Buffer.from([255, 216, 42, 255, 217]);
const previewJpeg = Buffer.from([255, 216, 12, 255, 217]);
const pathTo = (path: string) => new URL(path, import.meta.url).href;
type Message = { type: string; bytes?: number; firstSample?: number; url?: string; frame?: number };

async function listen(server: ReturnType<typeof createServer>) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

async function close(server: ReturnType<typeof createServer>) {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function fixture(t: TestContext, handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>) {
  const errors: unknown[] = [];
  const server = createServer((req, res) => { void handler(req, res).catch((error) => {
    errors.push(error);
    res.writeHead(500).end();
  }); });
  const port = await listen(server);
  t.after(async () => { await close(server); assert.deepEqual(errors, []); });
  return 'http://127.0.0.1:' + port;
}

async function eventually(predicate: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 5_000;
  while (!await predicate()) {
    assert.ok(Date.now() < deadline, 'Timed out waiting for the monitor.');
    await delay(25);
  }
}

async function monitor(t: TestContext, env: NodeJS.ProcessEnv = {}) {
  const home = await mkdtemp(join(tmpdir(), 'cunea-nursery-v2-'));
  const reservation = createServer();
  const port = await listen(reservation);
  await close(reservation);
  const entry = pathTo('../src/server.ts');
  const root = 'http://127.0.0.1:' + port;
  const replacements = [
    [entry, 'node:fs/promises', `
      import { stat as fileStat } from 'node:fs/promises';
      export { readFile } from 'node:fs/promises';
      export const stat = (path) => path.endsWith('/apps/viewer/dist/index.html') ? Promise.resolve({}) : fileStat(path);
    `],
    [entry, 'node:http', `
      import { createServer as httpServer } from 'node:http';
      export const createServer = (listener) => httpServer((req, res) => {
        if (req.headers['x-fixture-lan']) Object.defineProperty(req.socket, 'remoteAddress', { value: ${JSON.stringify(lanIp)} });
        if (req.headers['x-fixture-host']) req.headers.host = req.headers['x-fixture-host'];
        listener(req, res);
      });
    `],
    [entry, './rtsp-probe.ts', `
      export const verifyCameraStream = async () => 'rtsp://' + ${JSON.stringify(lanIp)} + '/ch0';
      export const relayRtspTls = () => {};
    `],
    [pathTo('../src/mobile-pairing.ts'), 'node:os', `
      export { hostname, homedir } from 'node:os';
      export const networkInterfaces = () => ({ en0: [{ address: ${JSON.stringify(lanIp)}, family: 'IPv4', internal: false }] });
    `],
    [entry, './ffmpeg.ts', `
      export const captureLivePhoto = async (url, signal) => {
        signal.throwIfAborted();
        process.send({ type: 'capture', url });
        return Buffer.from(${JSON.stringify([...freshJpeg])});
      };
    `],
    [entry, './go2rtc.ts', `
      export const startGo2rtc = async () => ({
        running: true, rtspUrl: 'rtsp://127.0.0.1:8554/crib',
        async isTalkbackActive() { return false; },
        async setSoothingAudio(audio) {
          process.send({ type: 'speaker', bytes: audio?.pcm.length ?? 0, firstSample: audio?.pcm.readInt16LE(2048) });
        },
        async stop() {},
      });
    `],
    [pathTo('../src/session.ts'), './ffmpeg.ts', `
      export const readFrames = (_input, _sampleMs, onFrame) => {
        const jpeg = Buffer.from(${JSON.stringify([...previewJpeg])});
        let frameMs = 0;
        const timer = setInterval(() => { onFrame({ jpeg, frameMs }); frameMs += 500; }, 50);
        return () => clearInterval(timer);
      };
    `],
    [pathTo('../src/breathing.ts'), 'node:child_process', `
      import { EventEmitter } from 'node:events';
      import { PassThrough } from 'node:stream';
      export const spawn = (_file, args) => {
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        const timer = setInterval(() => child.stdout.write(Buffer.alloc(160 * 90, 112)), 50);
        process.send({ type: 'breathing-start', url: args[args.indexOf('-i') + 1] });
        child.kill = () => {
          clearInterval(timer);
          process.send({ type: 'breathing-stop' });
          setImmediate(() => child.emit('close'));
          return true;
        };
        return child;
      };
    `],
    [pathTo('../src/audio-monitor.ts'), 'node:child_process', `
      import { EventEmitter } from 'node:events';
      import { PassThrough } from 'node:stream';
      export const spawn = () => {
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        let pcm = Buffer.alloc(3200);
        const timer = setInterval(() => child.stdout.write(pcm), 100);
        const change = (message) => {
          if (message !== 'cry' && message !== 'quiet') return;
          pcm = Buffer.alloc(3200);
          if (message === 'cry') for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(12000, i);
        };
        process.on('message', change);
        child.kill = () => {
          clearInterval(timer);
          process.off('message', change);
          setImmediate(() => child.emit('close'));
          return true;
        };
        return child;
      };
    `],
    [pathTo('../src/nursery-monitor.ts'), './gestures.ts', `
      export { GestureEngine } from ${JSON.stringify(pathTo('../src/gestures.ts'))};
      const points = [
        [.46,.65], [.436,.616], [.411,.595], [.389,.577], [.365,.563],
        [.415,.566], [.410,.525], [.407,.501], [.405,.481],
        [.451,.559], [.451,.531], [.461,.541], [.465,.555],
        [.482,.567], [.482,.539], [.492,.549], [.496,.563],
        [.509,.579], [.525,.551], [.535,.534], [.543,.520],
      ];
      export class AppleVisionHandDetector {
        available = true;
        async close() {}
        async detect() {
          process.send({ type: 'vision' });
          return [{ handedness: 'left', boundingBox: { x: .365, y: .481, w: .178, h: .169 },
            landmarks: points.map(([x, y]) => ({ x, y, confidence: .94 })) }];
        }
      }
    `],
  ];
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { registerHooks } from 'node:module';
    if (process.env.FIXTURE_VISION === '1') Object.defineProperty(process, 'platform', { value: 'darwin' });
    const mocks = ${JSON.stringify(replacements)};
    registerHooks({ resolve(specifier, context, next) {
      const match = mocks.find(([parent, name]) => parent === context.parentURL && name === specifier);
      return match ? { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(match[2]) }
        : next(specifier, context);
    } });
    await import(${JSON.stringify(entry)});
  `], {
    env: { HOME: home, PORT: String(port), PATH: process.env.PATH, ALERT_MAC_ENABLED: 'false', ...env },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const exited = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
    await rm(home, { recursive: true, force: true });
  });
  const messages: Message[] = [];
  child.on('message', (message: Message) => messages.push(message));
  let output = '';
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
  await new Promise<void>((resolve, reject) => {
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      output += chunk;
      if (output.includes(root)) resolve();
    });
    child.once('error', reject);
    child.once('exit', () => reject(new Error(output)));
  });

  function call(path: string, options?: RequestInit) {
    return fetch(root + path, { signal: AbortSignal.timeout(5_000), ...options });
  }

  function post(path: string, body: unknown = {}, headers?: Record<string, string>) {
    return call(path, { method: 'POST', body: JSON.stringify(body),
      headers: { 'X-Cunea-Client': '1', 'Content-Type': 'application/json', ...headers } });
  }

  async function snapshot(): Promise<MonitorSnapshot> {
    const response = await call('/api/snapshot');
    assert.equal(response.status, 200);
    return response.json();
  }

  async function startCamera(patch?: object, host = lanIp) {
    const added = await post('/api/camera/devices', { name: 'Nursery', host, scheme: 'http', kind: 'thingino' });
    assert.equal(added.status, 201);
    const { id } = await added.json();
    if (patch) assert.equal((await post('/api/nursery/config?id=' + id, patch)).status, 200);
    assert.equal((await post('/api/camera/watch?id=' + id)).status, 201);
    await eventually(async () => (await snapshot()).status === 'online');
    return id as string;
  }

  return { call, post, snapshot, startCamera, messages, send: (message: string) => child.send(message), port, output: () => output };
}

test('LAN pairing protects every feed route and revocation closes existing streams', { timeout: 15_000 }, async (t) => {
  const app = await monitor(t, { LAN_BIND: '1' });
  const id = await app.startCamera();
  const peer = { 'X-Fixture-Host': lanIp + ':' + app.port, 'X-Fixture-Lan': '1', Connection: 'close' };
  const marker = { ...peer, 'X-Cunea-Client': '1' };
  for (const path of ['/api/snapshot', '/api/stream', '/api/nursery/config', '/api/snapshots',
    '/media/live.jpg', '/media/model.mp4', '/api/live/mp4', '/api/live/talk', '/api/guest/stream']) {
    assert.equal((await app.call(path, { headers: marker })).status, 401, path);
  }
  assert.equal((await app.call('/api/snapshot', { headers: { ...peer, 'X-Fixture-Host': 'localhost:' + app.port } })).status, 401);
  assert.equal((await app.call('/api/snapshot', { headers: { ...peer, 'X-Fixture-Host': 'outside.example:' + app.port } })).status, 403);
  assert.equal((await app.call('/api/mobile/devices')).status, 200);

  const issue = async () => {
    const response = await app.post('/api/mobile/pair/start');
    assert.equal(response.status, 200);
    return response.json();
  };
  const first = await issue();
  const wrong = first.code === '000000' ? '111111' : '000000';
  for (let attempt = 0; attempt < 8; attempt++) {
    assert.equal((await app.post('/api/mobile/claim', { code: wrong, deviceName: 'Phone' }, peer)).status, 403);
  }
  assert.equal((await app.post('/api/mobile/claim', { code: first.code, deviceName: 'Phone' }, peer)).status, 429);

  const pairing = await issue();
  assert.match(pairing.code, /^\d{6}$/);
  assert.ok(Date.parse(pairing.expiresAt) - Date.now() > 290_000);
  assert.deepEqual(parsePairingInput(pairing.qrPayloads[0].deepLink),
    { url: 'http://' + peer['X-Fixture-Host'], code: pairing.code, secret: pairing.secret });
  const claim = await app.post('/api/mobile/claim', { code: pairing.code, secret: pairing.secret, deviceName: 'Phone' }, peer);
  assert.equal(claim.status, 200);
  const { device, token } = await claim.json();
  assert.equal(device.name, 'Phone');
  assert.equal((await app.post('/api/mobile/claim', { code: pairing.code, deviceName: 'Second phone' }, peer)).status, 403);
  const headers = { ...peer, Authorization: 'Bearer ' + token };
  assert.equal((await (await app.call('/api/snapshot', { headers })).json()).liveCamera.id, id);
  assert.equal((await app.call('/api/nursery/config', { headers })).status, 200);
  assert.equal((await app.call('/media/live.jpg?frame=1', { headers })).status, 200);
  assert.equal((await app.call('/api/mobile/devices', { headers })).status, 403);

  const sse = await app.call('/api/stream', { headers });
  assert.equal(sse.status, 200);
  const reader = sse.body!.getReader();
  assert.match(Buffer.from((await reader.read()).value!).toString(), /^retry: 1000\ndata:/);
  const revoked = await app.call('/api/mobile/devices/' + device.id, {
    method: 'DELETE', headers: { 'X-Cunea-Client': '1' },
  });
  assert.equal(revoked.status, 200);
  assert.deepEqual(await revoked.json(), { revoked: true });
  await assert.rejects(async () => { while (!(await reader.read()).done) { /* Read any queued events before the stream disconnects. */ } });
  assert.equal((await app.call('/api/snapshot', { headers })).status, 401);
  assert.equal((await app.call('/api/nursery/config', { headers })).status, 401);
  assert.equal((await app.call('/media/live.jpg?frame=1', { headers })).status, 401);
  assert.ok(![token, pairing.secret].some((credential) => app.output().includes(credential)));
});

test('safe-sleep checks a fresh frame, writes an audit entry, and reports offline', { timeout: 12_000 }, async (t) => {
  const findings = [{ kind: 'loose_blanket', label: 'Loose blanket', severity: 'warn' }];
  const requests: string[] = [];
  const vlm = await fixture(t, async (req, res) => {
    assert.equal(req.url, '/v1/chat/completions');
    const { messages } = await json(req) as {
      messages: { content: { type: string; text?: string; image_url?: { url: string } }[] }[];
    };
    const prompt = messages[0].content.find(({ type }: { type: string }) => type === 'text')?.text ?? '';
    const check = prompt.startsWith('Inspect the crib sleep area');
    if (check) {
      assert.match(prompt, /x=0.2, y=0.2, width=0.5, height=0.5/);
      assert.equal(messages[0].content[1].image_url?.url, 'data:image/jpeg;base64,' + freshJpeg.toString('base64'));
      requests.push(prompt);
    }
    const result = check && requests.length === 2
      ? { status: 'caution', summary: 'Move the blanket', findings }
      : { status: 'clear', findings: [], summary: 'No hazards visible' };
    res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(result) } }] }));
  });
  const app = await monitor(t, { VLM_BASE_URL: vlm + '/v1', VLM_PROVIDER: 'openai-compatible', VLM_MODEL: 'fixture-model', BIND_HOST: '0.0.0.0' });
  assert.equal((await (await app.call('/api/mobile/devices')).json()).lanEnabled, false);
  assert.equal((await app.call('/api/snapshot', { headers: { 'X-Fixture-Host': lanIp + ':' + app.port } })).status, 403);
  const path = '/api/nursery/safe-sleep';
  assert.equal((await app.post(path)).status, 409);
  await app.startCamera({ cribRoi: { x: 0.2, y: 0.2, w: 0.5, h: 0.5 }, parentAutoPause: { enabled: false } });
  const clear = await (await app.post(path)).json();
  const caution = await (await app.post(path)).json();
  assert.equal(clear.status, 'clear');
  assert.equal(caution.status, 'caution');
  assert.deepEqual(caution.findings, findings);
  assert.deepEqual((await app.snapshot()).nursery?.lastSafeSleep, caution);
  const { entries } = await (await app.call('/api/nursery/audit')).json();
  assert.deepEqual(entries.filter(({ kind }: { kind: string }) => kind === 'safe_sleep_checked')
    .map(({ detail }: { detail: string }) => detail), ['caution', 'clear']);
  assert.equal(app.messages.filter(({ type }) => type === 'capture').length, 2);
  await app.post('/api/pause');
  assert.equal((await app.post(path)).status, 409);
});

function wav(pcm: Buffer) {
  const header = Buffer.alloc(44);
  header.write('RIFF');
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16_000, 24);
  header.writeUInt32LE(32_000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

test('voice bank accepts WAV and PCM, plays clips and adaptive soothe, and records a measured settle', { timeout: 15_000 }, async (t) => {
  const app = await monitor(t);
  const collection = '/api/nursery/voice-clips';
  const pcm = Buffer.alloc(32_000);
  for (let offset = 0; offset < pcm.length; offset += 2) pcm.writeInt16LE(1500, offset);
  async function upload(label: string, audio: Buffer, mimeType: string) {
    const response = await app.post(collection, { label, audioBase64: audio.toString('base64'), mimeType });
    assert.equal(response.status, 201, await response.clone().text());
    return (await response.json()).clip;
  }

  const first = await upload('Bedtime shush', wav(pcm), 'audio/wav');
  const second = await upload('Soft shush', pcm, 'audio/pcm');
  const overLimit = Buffer.alloc(2 * 1024 * 1024 + 1).toString('base64');
  assert.equal((await app.post(collection, { label: 'Long', audioBase64: overLimit, mimeType: 'audio/pcm' })).status, 413);
  const clip = 'clip:' + first.id;
  const id = await app.startCamera({ autoSoothe: { enabled: true, sound: clip, durationSeconds: 4 } });
  const sounds = async () => (await app.call(collection + '?id=' + id)).json();
  assert.deepEqual((await sounds()).clips.map(({ id }: { id: string }) => id), [second.id, first.id]);
  assert.equal((await app.snapshot()).voiceClips?.length, 2);
  assert.equal((await sounds()).recommendedSound, 'shush');

  const speaker = () => app.messages.filter(({ type }) => type === 'speaker');
  app.send('cry');
  await eventually(() => speaker().length === 1);
  assert.equal(speaker()[0].bytes, 128_000);
  assert.equal(speaker()[0].firstSample, 1500);
  app.send('quiet');
  await eventually(async () => (await sounds()).stats[clip]?.settleRate === 1);
  assert.equal((await sounds()).recommendedSound, clip);
  assert.equal((await app.post('/api/camera/soothe', { sound: 'adaptive', durationSeconds: 2 })).status, 200);
  await eventually(() => speaker().length === 2);
  assert.equal(speaker()[1].bytes, 64_000);
  assert.equal(speaker()[1].firstSample, 1500);
  assert.equal((await app.post('/api/camera/soothe', { sound: 'stop' })).status, 200);

  const remove = (clipId: string) => app.call(collection + '/' + clipId, { method: 'DELETE', headers: { 'X-Cunea-Client': '1' } });
  assert.equal((await remove(first.id)).status, 200);
  assert.equal((await remove(first.id)).status, 404);
  assert.equal((await app.post('/api/camera/soothe', { sound: clip })).status, 404);
  assert.deepEqual((await app.snapshot()).voiceClips, [second]);
  assert.equal((await sounds()).recommendedSound, 'shush');
});

test('breathing follows camera, pause, ROI and config changes', { timeout: 13_000 }, async (t) => {
  const app = await monitor(t);
  const id = await app.startCamera();
  assert.equal((await app.snapshot()).nursery?.breathingEnabled, false);
  assert.equal((await app.snapshot()).breathing, undefined);
  assert.equal(app.messages.some(({ type }) => type === 'breathing-start'), false);
  const configPath = '/api/nursery/config?id=' + id;
  assert.equal((await app.post(configPath, { breathingEnabled: true })).status, 200);
  await eventually(async () => (await app.snapshot()).nursery?.breathing?.wellnessOnly === true);
  assert.equal(app.messages.find(({ type }) => type === 'breathing-start')?.url, 'rtsp://127.0.0.1:8554/crib');

  const starts = () => app.messages.filter(({ type }) => type === 'breathing-start').length;
  const stops = () => app.messages.filter(({ type }) => type === 'breathing-stop').length;
  assert.equal((await app.post(configPath, { cribRoi: { x: 0, y: 0, w: 0.8, h: 0.8 } })).status, 200);
  await eventually(() => starts() === 2 && stops() === 1);
  await app.post('/api/pause');
  await eventually(() => stops() === 2);
  assert.equal((await app.snapshot()).breathing, undefined);
  await app.post('/api/resume');
  await eventually(async () => starts() === 3 && Boolean((await app.snapshot()).breathing));
  assert.equal((await app.post(configPath, { breathingEnabled: false })).status, 200);
  await eventually(() => stops() === 3);
  assert.equal((await app.snapshot()).breathing, undefined);
  await app.post(configPath, { breathingEnabled: true });
  await eventually(() => starts() === 4);
  const other = await app.startCamera(undefined, '192.168.1.20');
  await eventually(() => stops() === 4);
  assert.equal((await app.snapshot()).liveCamera?.id, other);
  assert.equal((await app.snapshot()).nursery?.breathingEnabled, false);
});
