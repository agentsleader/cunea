import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { json } from 'node:stream/consumers';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { AuditEntry, GuestLinkSummary, GuestSnapshot, MonitorSnapshot, SleepSummary } from '@cunea/shared';

const receiveOffer = 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=recvonly\r\n';
const sendAnswer = receiveOffer.replace('recvonly', 'sendonly');
const urlFor = (file: string) => new URL(file, import.meta.url).href;
const viewerHeaders = { 'X-Cunea-Client': '1' };
type RelayMessage = { type: string; media?: string; offer?: string; guest?: boolean; bytes?: number };

async function availablePort() {
  const reservation = createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = (reservation.address() as AddressInfo).port;
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  return port;
}

async function openMonitor(t: TestContext, options: {
  env?: NodeJS.ProcessEnv; expectFailure?: RegExp; seed?: (directory: string) => Promise<void>;
} = {}) {
  const home = await mkdtemp(join(tmpdir(), 'cunea-studio-'));
  const directory = join(home, '.cunea');
  const index = join(home, 'index.html');
  await mkdir(directory);
  await writeFile(index, '<!doctype html><title>Cunea</title><div id="root"></div>');
  await options.seed?.(directory);
  const port = await availablePort();
  const origin = 'http://127.0.0.1:' + port;
  const entry = urlFor('../src/server.ts');
  const replacements = [
    [entry, 'node:fs', `
      import { createReadStream as read } from 'node:fs';
      export const createReadStream = (path, options) => read(
        path.endsWith('/apps/viewer/dist/index.html') ? ${JSON.stringify(index)} : path, options);
    `],
    [entry, 'node:fs/promises', `
      import { stat as inspect } from 'node:fs/promises';
      export { readFile } from 'node:fs/promises';
      export const stat = (path) => inspect(
        path.endsWith('/apps/viewer/dist/index.html') ? ${JSON.stringify(index)} : path);
    `],
    [entry, './rtsp-probe.ts', `
      export const verifyCameraStream = async () => 'rtsp://192.168.1.25/ch0';
      export const relayRtspTls = async () => { throw Error('Unexpected TLS relay'); };
    `],
    [entry, './go2rtc.ts', `
      export const startGo2rtc = async () => ({
        running: true, rtspUrl: 'rtsp://127.0.0.1:1/crib',
        async request(media, signal, offer, lifetime) {
          signal.throwIfAborted();
          process.send({ type: 'media', media, offer, guest: Boolean(lifetime) });
          lifetime?.addEventListener('abort', () => process.send({ type: 'guest-media-closed' }), { once: true });
          return new Response(${JSON.stringify(sendAnswer)}, {
            status: 201, headers: { 'Content-Type': 'application/sdp', Location: 'http://private-relay/peer' },
          });
        },
        async isTalkbackActive() { return process.env.TEST_TALK_ACTIVE === '1'; },
        async setSoothingAudio(audio) { process.send({ type: 'speaker', bytes: audio?.pcm.length ?? 0 }); },
        async stop() {},
      });
    `],
    ...(options.env?.TEST_NURSERY_AUDIO ? [[urlFor('../src/audio-monitor.ts'), 'node:child_process', `
      import { EventEmitter } from 'node:events';
      import { PassThrough } from 'node:stream';
      export const spawn = () => {
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        const timer = setTimeout(() => {
          const pcm = Buffer.alloc(3200 * 27);
          for (let i = 0; i < pcm.length; i += 2) pcm.writeInt16LE(15000, i);
          child.stdout.write(pcm);
        }, 250);
        child.kill = () => { clearTimeout(timer); setImmediate(() => child.emit('close')); return true; };
        return child;
      };
    `]] : []),
    [urlFor('../src/session.ts'), './ffmpeg.ts', `
      import { readFileSync } from 'node:fs';
      const jpeg = readFileSync(new URL(${JSON.stringify(urlFor('../../../fixtures/poster.jpg'))}));
      export const readFrames = (_input, _interval, onFrame) => {
        let frameMs = 0;
        const timer = setInterval(() => { onFrame({ jpeg, frameMs }); frameMs += 500; }, 50);
        return () => clearInterval(timer);
      };
    `],
  ];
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
    env: { HOME: home, PORT: String(port), ALERT_MAC_ENABLED: 'false', ...options.env },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill();
    await closed;
    await rm(home, { recursive: true, force: true });
  });
  let stderr = '';
  child.stderr!.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const messages: RelayMessage[] = [];
  child.on('message', (message: RelayMessage) => messages.push(message));

  if (options.expectFailure) {
    const [code] = await closed;
    assert.equal(code, 1);
    assert.match(stderr, options.expectFailure);
  } else {
    const ready = new Promise<void>((resolve, reject) => {
      let stdout = '';
      child.stdout!.setEncoding('utf8').on('data', (chunk) => {
        stdout += chunk;
        if (stdout.includes(origin)) resolve();
      });
      child.once('error', reject);
    });
    await Promise.race([ready, closed.then(() => { throw new Error(stderr); })]);
  }

  function call(path: string, init: RequestInit = {}) {
    return fetch(origin + path, { signal: AbortSignal.timeout(6_000), ...init });
  }
  function post(path: string, body: object, headers: Record<string, string> = viewerHeaders) {
    return call(path, { method: 'POST', body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', ...headers } });
  }
  async function addCamera(label = 'Nursery', host = '192.168.1.25') {
    const response = await post('/api/camera/devices', { name: label, host, scheme: 'http', kind: 'thingino' });
    assert.equal(response.status, 201);
    return (await response.json()).id as string;
  }
  function webrtc(token: string, offer = receiveOffer, headers: Record<string, string> = viewerHeaders) {
    return call('/api/guest/webrtc?token=' + token, {
      method: 'POST', body: offer, headers: { 'Content-Type': 'application/sdp', ...headers },
    });
  }
  return { origin, call, post, addCamera, messages, webrtc };
}

async function eventStream<T>(response: Response, matches: (event: T) => boolean = () => true) {
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream/);
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    assert(!done, 'The stream closed before an expected event.');
    buffer += value;
    let end = buffer.indexOf('\n\n');
    while (end !== -1) {
      const payload = /^data: (.*)$/m.exec(buffer.slice(0, end))?.[1];
      buffer = buffer.slice(end + 2);
      if (payload) {
        const event = JSON.parse(payload) as T;
        if (matches(event)) return { reader, event };
      }
      end = buffer.indexOf('\n\n');
    }
  }
}

async function waitFor(check: () => boolean) {
  const deadline = Date.now() + 500;
  while (!check() && Date.now() < deadline) await delay(10);
  assert(check());
}

async function observeClose(reader: ReadableStreamDefaultReader<string>) {
  for (;;) {
    if ((await reader.read()).done) return;
  }
}

test('nursery settings, sleep history, climate, and audit use the local owner routes', { timeout: 12_000 }, async (t) => {
  const monitor = await openMonitor(t);
  const id = await monitor.addCamera();
  const otherId = await monitor.addCamera('Playroom', 'cam.local');
  const path = '/api/nursery/config?id=' + id;
  const defaults = await (await monitor.call(path)).json();
  assert.equal(defaults.cribRoi, null);
  assert.equal(defaults.gesturesEnabled, false);
  const nurseryConfig = {
    cribRoi: { x: 0.2, y: 0.2, w: 0.6, h: 0.6 },
    customRules: [{ id: 'crib-exit', text: 'Tell me if the toddler climbs out of the crib', enabled: true, cooldownMinutes: 4 }],
    gesturesEnabled: true,
  };
  assert.equal((await monitor.post(path, nurseryConfig, {})).status, 403);
  assert.equal((await monitor.post(path, nurseryConfig, { ...viewerHeaders, Origin: 'http://website.invalid' })).status, 403);
  assert.equal((await monitor.post(path, { cribRoi: { x: 0.9, y: 0, w: 0.5, h: 0.5 } })).status, 400);
  const savedResponse = await monitor.post(path, nurseryConfig);
  assert.equal(savedResponse.status, 200);
  const saved = await savedResponse.json();
  assert.deepEqual(saved, { ...defaults, ...nurseryConfig });
  assert.deepEqual(await (await monitor.call(path)).json(), saved);
  assert.deepEqual(await (await monitor.call('/api/nursery/config?id=' + otherId)).json(), defaults);
  const gestures = await (await monitor.call('/api/nursery/gestures')).json();
  assert.equal(gestures.available, process.platform === 'darwin');
  assert.deepEqual(Object.keys(gestures.catalog), ['open_palm', 'thumbs_up', 'peace', 'shush', 'wave']);

  assert.equal(await (await monitor.call('/api/nursery/climate')).json(), null);
  assert.equal((await monitor.post('/api/nursery/climate', { tempF: 150 })).status, 400);
  const climateResponse = await monitor.post('/api/nursery/climate?id=' + id, { tempF: 69, humidityPct: 48, source: 'Room sensor' });
  assert.equal(climateResponse.status, 200);
  const climate = await climateResponse.json();
  assert.equal(climate.tempF, 69);
  assert.equal(climate.comfort, 'ideal');
  assert.equal(climate.stale, false);
  assert.deepEqual(await (await monitor.call('/api/nursery/climate')).json(), climate);

  const summary = await (await monitor.call('/api/nursery/sleep?id=' + id + '&hours=12')).json() as SleepSummary;
  assert.equal(summary.windowHours, 12);
  assert.equal(summary.rollAlerts, 0);
  assert.deepEqual(summary.recentEntries, [{
    cameraId: id, kind: 'climate', timestamp: climate.recordedAt, tempF: 69, humidityPct: 48,
  }]);
  assert.equal((await monitor.call('/api/nursery/sleep?id=' + id + '&hours=bad')).status, 400);
  assert.equal((await monitor.call('/api/nursery/audit?limit=50', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);

  const { reader, event } = await eventStream<MonitorSnapshot>(await monitor.call('/api/stream'));
  assert.deepEqual(event.nursery?.climate, climate);
  await reader.cancel();
  const { entries } = await (await monitor.call('/api/nursery/audit?limit=1')).json() as { entries: AuditEntry[] };
  assert.equal(entries[0]?.kind, 'viewer_connected');
  assert.match(entries[0].hash, /^[a-f0-9]{64}$/);
});

test('guest links expose verified receive-only media for only the active camera and disconnect on revoke', { timeout: 12_000 }, async (t) => {
  const monitor = await openMonitor(t);
  const cameraId = await monitor.addCamera();
  const otherId = await monitor.addCamera('Playroom', 'cam.local');
  const create = await monitor.post('/api/guests', { cameraId, label: 'Grandma', ttlMinutes: 60 });
  assert.equal(create.status, 201);
  const { link, guestUrl } = await create.json() as { link: GuestLinkSummary; guestUrl: string };
  assert.equal(link.activeViewers, 0);
  assert.equal(link.cameraId, cameraId);
  assert.match(guestUrl, new RegExp('^' + monitor.origin + '/guest/[A-Za-z0-9_-]{43}$'));
  const guestPath = new URL(guestUrl).pathname;
  const token = guestPath.split('/').at(-1)!;
  const streamPath = '/api/guest/stream?token=' + token;

  assert.equal((await monitor.call('/guest/bad-token')).status, 403);
  const page = await monitor.call(guestPath);
  assert.equal(page.status, 200);
  if ((page.headers.get('content-type') ?? '').includes('text/html')) {
    assert.match(await page.text(), /<title>Cunea<\/title>/);
  } else {
    assert.deepEqual(await page.json(), { stream: streamPath, webrtc: '/api/guest/webrtc?token=' + token });
  }
  assert.equal(page.headers.get('Referrer-Policy'), 'no-referrer');
  const policy = page.headers.get('Content-Security-Policy') ?? '';
  assert.match(policy, /connect-src .*\/api\/guest\/stream .*\/api\/guest\/webrtc/);
  assert.doesNotMatch(policy, /talk|\/api\/nursery/);
  assert.equal((await monitor.post(guestPath, {})).status, 405);
  assert.equal((await monitor.call(streamPath, { headers: { Origin: 'http://example.invalid' } })).status, 403);
  assert.equal((await monitor.call('/api/guest/talk?token=' + token)).status, 404);
  assert.equal((await monitor.call('/api/guest/stream?token=invalid')).status, 403);

  assert.equal((await monitor.post('/api/camera/watch?id=' + otherId, {})).status, 201);
  const { reader: inactiveReader, event: inactive } = await eventStream<GuestSnapshot>(await monitor.call(streamPath));
  assert.deepEqual(inactive, { cameraName: 'Nursery', status: 'offline', position: null });
  assert.equal((await monitor.webrtc(token)).status, 403);
  assert.equal(monitor.messages.filter(({ type }) => type === 'media').length, 0);
  await inactiveReader.cancel();

  assert.equal((await monitor.post('/api/camera/watch?id=' + cameraId, {})).status, 201);
  const { reader, event } = await eventStream<GuestSnapshot>(await monitor.call(streamPath), ({ status }) => status === 'online');
  assert.deepEqual(event, {
    cameraName: 'Nursery', status: 'online', position: null, liveVideoUrls: { webrtc: '/api/guest/webrtc?token=' + token },
  });
  const owner = await eventStream<MonitorSnapshot>(await monitor.call('/api/stream'));
  assert.equal(owner.event.nursery?.activeGuests, 1);
  await owner.reader.cancel();

  for (const offer of [
    receiveOffer.replace('recvonly', 'sendrecv'),
    receiveOffer.replace('recvonly', 'SENDONLY'),
    receiveOffer.replace('a=recvonly', 'a=recvonly\r\na=sendonly'),
    receiveOffer + 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=recvonly\r\n',
  ]) assert.equal((await monitor.webrtc(token, offer)).status, 400);
  assert.equal((await monitor.webrtc(token, receiveOffer, {})).status, 403);
  assert.equal((await monitor.webrtc('invalid')).status, 403);
  const answer = await monitor.webrtc(token, receiveOffer + 'a=candidate:1 1 UDP 123 192.168.1.20 9 typ host\r\n');
  assert.equal(answer.status, 201);
  assert.equal(answer.headers.get('Location'), null);
  assert.equal(await answer.text(), sendAnswer);
  await waitFor(() => monitor.messages.some(({ type }) => type === 'media'));
  assert.deepEqual(monitor.messages.filter(({ type }) => type === 'media'), [
    { type: 'media', media: 'webrtc', offer: receiveOffer, guest: true },
  ]);

  const listed = await (await monitor.call('/api/guests')).json();
  assert.deepEqual(listed.links, [{ ...link, activeViewers: 1 }]);
  assert(!JSON.stringify(listed).includes(token));
  const revoke = '/api/guests/revoke?id=' + link.id;
  assert.equal((await monitor.post(revoke, {}, {})).status, 403);
  assert.equal((await monitor.post(revoke, {})).status, 200);
  await Promise.race([observeClose(reader), delay(500).then(() => { throw new Error('Guest did not disconnect immediately.'); })]);
  await waitFor(() => monitor.messages.some(({ type }) => type === 'guest-media-closed'));
  assert.equal((await monitor.call(guestPath)).status, 403);
  assert.equal((await monitor.call(streamPath)).status, 403);
  assert.equal((await monitor.webrtc(token)).status, 403);
  assert.deepEqual(await (await monitor.call('/api/guests')).json(), { links: [] });
  const { entries } = await (await monitor.call('/api/nursery/audit')).json() as { entries: AuditEntry[] };
  assert(entries.some(({ kind, detail }) => kind === 'guest_link_created' && detail === 'Grandma'));
  assert(entries.some(({ kind, actor }) => kind === 'guest_viewer_connected' && actor === 'Grandma'));
  assert(entries.some(({ kind }) => kind === 'guest_link_revoked'));
  assert(!JSON.stringify(entries).includes(token));
});

test('an open guest stream disconnects when the stored link expires', { timeout: 8_000 }, async (t) => {
  const cameraId = randomUUID();
  const token = randomBytes(32).toString('base64url');
  const monitor = await openMonitor(t, {
    seed: async (directory) => {
      const end = Date.now() + 2_000;
      await writeFile(join(directory, 'guest-links.json'), JSON.stringify({ version: 1, links: [{
        id: randomUUID(), label: 'Short visit', cameraId, createdAt: new Date(end - 900_000).toISOString(),
        expiresAt: new Date(end).toISOString(), tokenHash: createHash('sha256').update(token).digest('hex'),
      }] }), { mode: 0o600 });
      await writeFile(join(directory, 'cameras.json'), JSON.stringify({ version: 1, devices: [{
        id: cameraId, name: 'Nursery', host: '192.168.1.25', scheme: 'http',
        stream: { scheme: 'rtsp', path: '/ch0', port: 554 },
      }] }), { mode: 0o600 });
    },
  });
  const path = '/api/guest/stream?token=' + token;
  const { reader } = await eventStream(await monitor.call(path));
  await observeClose(reader);
  assert.equal((await monitor.call(path)).status, 403);
});

test('the server accepts a private VLM devbox only with VLM_ALLOW_PRIVATE=1', { timeout: 10_000 }, async (t) => {
  const env = { VLM_BASE_URL: 'http://devbox.local:8449/v1', VLM_MODEL: 'test-vision' };
  await openMonitor(t, { env, expectFailure: /opted-in private devbox/ });
  const monitor = await openMonitor(t, { env: { ...env, VLM_ALLOW_PRIVATE: '1' } });
  const { reader, event } = await eventStream<MonitorSnapshot>(await monitor.call('/api/stream'));
  assert.equal(event.modelAvailable, true);
  await reader.cancel();
  await openMonitor(t, { env: { ...env, VLM_BASE_URL: 'https://example.com/v1', VLM_ALLOW_PRIVATE: '1' },
    expectFailure: /opted-in private devbox/ });
});


test('live model results trigger custom watch rules and record caregiver auto-pause', { timeout: 10_000 }, async (t) => {
  const model = createServer((req, res) => {
    void json(req).then((input) => {
      const body = input as { response_format?: unknown };
      const content = body.response_format ? JSON.stringify({
        parentPresent: true, triggeredRules: [{ id: 'crib-exit', reason: 'Toddler is above the rail.' }],
      }) : 'front';
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
  }).listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(() => { model.closeAllConnections(); model.close(); });
  const vlmPort = (model.address() as AddressInfo).port;
  const monitor = await openMonitor(t, {
    env: { VLM_MODEL: 'test-vision', VLM_PROVIDER: 'openai-compatible', VLM_BASE_URL: 'http://127.0.0.1:' + vlmPort + '/v1', MOTION_GATE: '0' },
  });
  const cameraId = await monitor.addCamera();
  const configPath = '/api/nursery/config?id=' + cameraId;
  assert.equal((await monitor.post(configPath, {
    parentAutoPause: { enabled: false },
    customRules: [{ id: 'crib-exit', text: 'Toddler is climbing out', enabled: true, cooldownMinutes: 5 }],
  })).status, 200);
  assert.equal((await monitor.post('/api/camera/watch?id=' + cameraId, {})).status, 201);
  const rule = await eventStream<MonitorSnapshot>(await monitor.call('/api/stream'),
    ({ events, reading }) => reading?.position === 'Back' && events.some(({ kind }) => kind === 'rule'));
  assert.equal(rule.event.events.find(({ kind }) => kind === 'rule')?.message, 'Toddler is climbing out');
  await rule.reader.cancel();

  assert.equal((await monitor.post(configPath, { parentAutoPause: { enabled: true, pauseMinutes: 3 } })).status, 200);
  const paused = await eventStream<MonitorSnapshot>(await monitor.call('/api/stream'),
    (view) => Boolean(view.nursery?.parentPausedUntil));
  assert.equal(paused.event.events.filter(({ kind }) => kind === 'rule').length, 1);
  assert.equal(paused.event.events.at(-1)?.kind, 'checkin');
  assert(Date.parse(paused.event.nursery!.parentPausedUntil!) > Date.now());
  await paused.reader.cancel();
  const sleep = await (await monitor.call('/api/nursery/sleep?id=' + cameraId)).json() as SleepSummary;
  assert.equal(sleep.parentCheckIns, 1);
  assert.equal(sleep.customRuleAlerts, 1);
  assert(sleep.recentEntries.some(({ kind, position }) => kind === 'position' && position === 'Back'));
});

test('sound alerts log classification and auto-soothe respects the configured duration and talkback', { timeout: 10_000 }, async (t) => {
  for (const talkActive of [false, true]) {
    const monitor = await openMonitor(t, {
      env: { TEST_NURSERY_AUDIO: '1', TEST_TALK_ACTIVE: talkActive ? '1' : '0' },
    });
    const cameraId = await monitor.addCamera();
    assert.equal((await monitor.post('/api/nursery/config?id=' + cameraId, {
      autoSoothe: { enabled: true, durationSeconds: 2, sound: 'lullaby' },
    })).status, 200);
    assert.equal((await monitor.post('/api/camera/watch?id=' + cameraId, {})).status, 201);
    const alert = await eventStream<MonitorSnapshot>(await monitor.call('/api/stream'),
      ({ events }) => events.some(({ kind }) => kind === 'sound'));
    await alert.reader.cancel();
    if (talkActive) assert(!monitor.messages.some(({ type }) => type === 'speaker'));
    else await waitFor(() => monitor.messages.some(({ type, bytes }) => type === 'speaker' && bytes === 64_000));

    const sleep = await (await monitor.call('/api/nursery/sleep?id=' + cameraId)).json() as SleepSummary;
    assert.equal(sleep.soundAlerts, 1);
    const entry = sleep.recentEntries.find(({ kind }) => kind === 'sound_alert');
    assert(Number.isFinite(entry?.db));
    assert.equal(typeof entry?.detail, 'string');
  }
});
