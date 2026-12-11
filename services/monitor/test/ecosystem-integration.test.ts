import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import type { Server as HttpServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import type { Socket } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { EventClipRecord, MonitorSnapshot, SleepCoachReport, SpatialEvent, SpatialNodeSummary } from '@cunea/shared';
import { CameraRegistry } from '../src/cameras.ts';
import type { PediatricDossier } from '../src/pediatric-dossier.ts';
import { SleepLog } from '../src/sleep-log.ts';

const exec = promisify(execFile);
const local = '127.0.0.1';
const pathTo = (file: string) => new URL(file, import.meta.url).href;
const mqttPrefix = 'fixture/nursery';

async function listen(server: HttpServer | ReturnType<typeof createTcpServer>) {
  server.listen(0, local);
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address === 'object');
  return address.port;
}

async function waitFor(check: () => unknown | Promise<unknown>, failure: string) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(50);
  }
  assert.fail(failure);
}

function mqttPacket(buffer: Buffer) {
  let size = 0;
  for (let i = 1; i < Math.min(5, buffer.length); i++) {
    const digit = buffer[i];
    size += (digit & 127) * 128 ** (i - 1);
    if (digit & 128) continue;
    const end = i + 1 + size;
    if (buffer.length >= end) return { header: buffer[0], body: buffer.subarray(i + 1, end), end };
    return;
  }
}

async function broker(t: TestContext) {
  const messages = new Map<string, string>();
  const sockets = new Set<Socket>();
  let attempts = 0;
  let disconnected = false;
  const server = createTcpServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.once('close', () => sockets.delete(socket));
    // A failed initial connection verifies that the bridge retries without affecting the API.
    if (++attempts === 1) { socket.destroy(); return; }
    let pending = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      for (let packet = mqttPacket(pending); packet; packet = mqttPacket(pending)) {
        pending = pending.subarray(packet.end);
        switch (packet.header >> 4) {
          case 1: socket.write(Buffer.from([0x20, 2, 0, 0])); break;
          case 3: {
            const topicEnd = 2 + packet.body.readUInt16BE(0);
            messages.set(packet.body.toString('utf8', 2, topicEnd), packet.body.toString('utf8', topicEnd));
            break;
          }
          case 12: socket.write(Buffer.from([0xd0, 0])); break;
          case 14: disconnected = true; break;
        }
      }
    });
  });
  const port = await listen(server);
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { url: 'mqtt://' + local + ':' + port, messages, disconnected: () => disconnected };
}

async function startMonitor(t: TestContext, home: string, segment: string, env: NodeJS.ProcessEnv) {
  const reservation = createTcpServer();
  const port = await listen(reservation);
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  const entry = pathTo('../src/server.ts');
  const replacements = [
    [entry, 'node:fs/promises', `
      export { readFile } from 'node:fs/promises';
      import { stat as realStat } from 'node:fs/promises';
      export const stat = (path) => path.endsWith('/viewer/dist/index.html') ? Promise.resolve({}) : realStat(path);
    `],
    [entry, './rtsp-probe.ts', `
      export const verifyCameraStream = async () => 'rtsp://127.0.0.1:8554/fixture';
      export const relayRtspTls = async () => {};
    `],
    [entry, './go2rtc.ts', `
      export const startGo2rtc = async () => ({
        running: true, rtspUrl: 'rtsp://127.0.0.1:8554/fixture', stop: async () => {},
        setSoothingAudio: async () => {},
      });
    `],
    [pathTo('../src/session.ts'), './ffmpeg.ts', `
      import { readFileSync } from 'node:fs';
      const jpeg = readFileSync(new URL(${JSON.stringify(pathTo('../../../fixtures/poster.jpg'))}));
      export const readFrames = (input, sampleMs, onFrame) => {
        let frameMs = 0;
        const timer = setInterval(() => { onFrame({ jpeg, frameMs }); frameMs += sampleMs; }, 50);
        return () => clearInterval(timer);
      };
    `],
    [pathTo('../src/audio-monitor.ts'), 'node:child_process', `
      import { EventEmitter } from 'node:events';
      import { PassThrough } from 'node:stream';
      export const spawn = () => {
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        const playCry = (message) => {
          if (message !== 'play-cry') return;
          const pcm = Buffer.alloc(3200 * 27);
          for (let i = 0; i < pcm.length / 2; i++) {
            pcm.writeInt16LE(Math.round(15000 * Math.sin(2 * Math.PI * i * 800 / 16000)), i * 2);
          }
          child.stdout.write(pcm);
        };
        process.on('message', playCry);
        child.kill = () => {
          process.off('message', playCry);
          queueMicrotask(() => child.emit('close'));
          return true;
        };
        return child;
      };
    `],
    [pathTo('../src/ring-buffer.ts'), 'node:child_process', `
      export { execFile } from 'node:child_process';
      import { EventEmitter } from 'node:events';
      import { copyFileSync, utimesSync } from 'node:fs';
      import { dirname, join } from 'node:path';
      import { PassThrough } from 'node:stream';
      export const spawn = (file, args) => {
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        let stopped = false;
        child.kill = () => {
          if (!stopped) {
            stopped = true;
            process.send('ring-stopped');
            queueMicrotask(() => { child.stdout.end(); child.emit('close'); });
          }
          return true;
        };
        const directory = dirname(args.at(-1));
        for (let i = 0; i < 15; i++) {
          const name = 'seg-' + String(i).padStart(2, '0') + '.ts';
          const path = join(directory, name);
          copyFileSync(${JSON.stringify(segment)}, path);
          utimesSync(path, i + 1, i + 1);
          child.stdout.write(name + ',' + i * 2 + ',' + (i + 1) * 2 + '\\n');
        }
        process.send('ring-started');
        return child;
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
    env: { HOME: home, PORT: String(port), PATH: process.env.PATH, ALERT_MAC_ENABLED: 'false', ...env },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const closed = once(child, 'close');
  t.after(async () => { child.kill(); await closed; });
  const marks: string[] = [];
  child.on('message', (message: string) => marks.push(message));
  const { stdout, stderr } = child;
  assert(stdout && stderr);
  let errors = '';
  stderr.setEncoding('utf8').on('data', (chunk: string) => { errors += chunk; });
  const origin = 'http://' + local + ':' + port;
  await new Promise<void>((resolve, reject) => {
    let output = '';
    stdout.setEncoding('utf8').on('data', (chunk: string) => {
      output += chunk;
      if (output.includes(origin)) resolve();
    });
    child.once('error', reject);
    child.once('exit', () => reject(new Error(errors || 'The test monitor exited before listening.')));
  });

  const lanHost = hostname().toLowerCase().split('.')[0] + '.local:' + port;
  function request(path: string, method = 'GET', body?: object, headers?: Record<string, string>) {
    const url = origin + path;
    const payload = body && JSON.stringify(body);
    const fields = { 'X-Cunea-Client': '1', ...(payload && { 'Content-Type': 'application/json' }), ...headers };
    if (!headers?.Host) return fetch(url, { method, headers: fields, body: payload });
    // The low-level HTTP client preserves the LAN authority while connecting to the test listener.
    return new Promise<Response>((resolve, reject) => {
      const outgoing = httpRequest(url, { method, headers: fields }, (incoming) => {
        const chunks: Buffer[] = [];
        incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
        incoming.on('error', reject);
        incoming.on('end', () => {
          const headers = new Headers();
          for (const [key, value] of Object.entries(incoming.headers)) {
            if (typeof value === 'string') headers.set(key, value);
          }
          resolve(new Response(Buffer.concat(chunks), { status: incoming.statusCode, headers }));
        });
      });
      outgoing.on('error', reject);
      outgoing.end(payload);
    });
  }

  async function api<T>(path: string, status = 200, method = 'GET', body?: object, headers?: Record<string, string>) {
    const response = await request(path, method, body, headers);
    const data = await response.json();
    assert.equal(response.status, status, path + ' ' + JSON.stringify(response.ok ? null : data));
    return data as T;
  }

  return {
    api, request, lanHost, marks, playCry: () => child.send('play-cry'),
    async stop() {
      child.kill();
      assert.deepEqual(await closed, [0, null], errors);
    },
  };
}

test('serves the Stage 1 ecosystem through the monitor HTTP API', { timeout: 35_000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'cunea-ecosystem-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const directory = join(home, '.cunea');
  const cameras = await CameraRegistry.open(join(directory, 'cameras.json'));
  const camera = await cameras.add({ name: '<Crib> & care', host: 'cam.local', scheme: 'http', kind: 'rtsp' },
    { credentials: null });
  const other = await cameras.add({ name: 'Other room', host: 'other.local', scheme: 'http', kind: 'rtsp' },
    { credentials: null });
  await cameras.activate(camera.id);
  const log = await SleepLog.open(join(directory, 'sleep-log.jsonl'));
  const now = Date.now();
  for (const [minutes, position] of [[55, 'Back'], [45, 'Back'], [35, 'Back'], [32, 'Can’t tell']] as const) {
    await log.append({ cameraId: camera.id, kind: 'position', position, timestamp: new Date(now - minutes * 60_000).toISOString() });
  }
  await log.append({ cameraId: camera.id, kind: 'sound_alert', detail: 'cough_or_gag', timestamp: new Date(now - 30 * 60_000).toISOString() });
  const segment = join(home, 'fixture.ts');
  await exec('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=64x64:r=5',
    '-t', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-f', 'mpegts', segment]);

  let text = 'unclear';
  const modelRoutes: string[] = [];
  const model = createServer((req, res) => {
    modelRoutes.push(req.url ?? '');
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ text }));
  });
  const modelPort = await listen(model);
  t.after(async () => {
    model.closeAllConnections();
    await new Promise<void>((resolve) => model.close(() => resolve()));
  });
  const mqtt = await broker(t);
  const monitor = await startMonitor(t, home, segment, {
    LAN_BIND: '1', VLM_PROVIDER: 'mlx', VLM_MODEL: 'fixture-vlm', MOTION_GATE: '0',
    VLM_BASE_URL: 'http://' + local + ':' + modelPort,
    MQTT_BROKER_URL: mqtt.url, MQTT_TOPIC_PREFIX: mqttPrefix,
  });
  const { api, request } = monitor;
  const snapshot = () => api<MonitorSnapshot>('/api/snapshot');
  const clips = (id = camera.id) => api<{ clips: EventClipRecord[] }>('/api/clips?cameraId=' + id);
  const rpc = (method: string, params?: object) =>
    api<{ result: { protocolVersion?: string; tools?: { name: string }[]; content?: { text: string }[] } }>(
      '/api/mcp', 200, 'POST', { jsonrpc: '2.0', id: 1, method, params });
  async function tool<R>(name: string): Promise<R> {
    const response = await rpc('tools/call', { name });
    assert(response.result.content?.[0]);
    return JSON.parse(response.result.content[0].text);
  }

  await t.test('MLX, live recording, playback, pins and deletion', async () => {
    await waitFor(() => monitor.marks.includes('ring-started'), 'The active relay did not start the event ring.');
    assert.equal((await snapshot()).modelAvailable, true);
    await waitFor(() => modelRoutes.includes('/generate'), 'The MLX server did not receive a model request.');
    const { clip } = await api<{ clip: EventClipRecord }>('/api/clips/capture', 201, 'POST');
    assert.equal(clip.durationSeconds, 30);
    assert.equal(clip.cameraId, camera.id);
    assert.deepEqual((await clips()).clips, [clip]);
    assert.deepEqual((await clips(other.id)).clips, []);
    const clipPath = '/api/clips/' + clip.id;
    const video = await request(clipPath + '/video');
    assert.equal(video.status, 200);
    assert.equal(video.headers.get('content-type'), 'video/mp4');
    assert.equal(video.headers.get('cache-control'), 'no-store');
    const bytes = Buffer.from(await video.arrayBuffer());
    assert.equal(bytes.length, clip.sizeBytes);
    assert.equal(bytes.toString('ascii', 4, 8), 'ftyp');
    const videoPath = join(home, 'fixture.mp4');
    await writeFile(videoPath, bytes);
    const { stdout } = await exec('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries',
      'stream=codec_name', '-of', 'default=nw=1', videoPath]);
    assert.match(stdout, /codec_name=h264/);
    const range = await request(clipPath + '/video', 'GET', undefined, { Range: 'bytes=0-15' });
    assert.equal(range.status, 206);
    assert.deepEqual(Buffer.from(await range.arrayBuffer()), bytes.subarray(0, 16));
    assert.equal((await request('/api/clips/invalid%2fid/video')).status, 404);
    await api(clipPath + '/milestone', 200, 'POST', { milestone: true });
    assert.equal((await snapshot()).clips?.[0].milestone, true);

    const dossier = await api<PediatricDossier>('/api/nursery/dossier?cameraId=' + camera.id + '&format=json');
    assert.deepEqual(dossier.attachedClips, [{ id: clip.id, durationSeconds: 30 }]);
    await api(clipPath, 200, 'DELETE');
    assert.deepEqual((await clips()).clips, []);
    assert.equal((await request(clipPath + '/video')).status, 404);
  });

  await t.test('sleep coach and private printable dossier', async () => {
    const report = await api<SleepCoachReport>('/api/nursery/sleep-coach?cameraId=' + camera.id + '&babyAgeMonths=4');
    assert.equal(report.currentlySleeping, false);
    assert.equal(report.nextNapWindow?.wakeWindowMinutes, 120);
    assert.ok(report.totalSleepMinutes24h >= 20);
    const path = '/api/nursery/dossier?cameraId=' + camera.id + '&hours=48&format=';
    const response = await request(path + 'html', 'GET', undefined, { 'Sec-Fetch-Site': 'none' });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(response.headers.get('content-security-policy'), "default-src 'none'; style-src 'unsafe-inline'");
    const html = await response.text();
    assert.match(html, /Pediatrician symptom dossier/);
    assert.match(html, /&lt;Crib&gt; &amp; care/);
    assert.doesNotMatch(html, /<Crib>/);
    const dossier = await api<PediatricDossier>(path + 'json');
    assert.equal(dossier.cameraName, '<Crib> & care');
    assert.equal(dossier.windowHours, 48);
    assert.equal(dossier.symptomCounts.coughOrGag, 1);
    assert.match(dossier.breathingSummary.disclaimer, /Wellness estimate/);
  });

  await t.test('LAN node enrollment, automations, packs, MQTT state, and local MCP', async () => {
    const lan = { Host: monitor.lanHost };
    assert.equal((await request('/api/nodes/pair/start', 'POST', undefined, lan)).status, 403);
    assert.equal((await request('/api/mcp', 'POST', {}, lan)).status, 403);
    assert.equal((await request('/api/clips', 'GET', undefined, lan)).status, 401);
    const pair = await api<{ code: string; secret: string; expiresAt: string }>('/api/nodes/pair/start', 201, 'POST');
    assert.match(pair.code, /^\d{6}$/);
    assert.match(pair.secret, /^[\w-]{43}$/);
    const pending = await api<{ pairing: object }>('/api/nodes');
    assert.deepEqual(pending.pairing, { expiresAt: pair.expiresAt });
    const profile = { name: 'Room sensor', role: 'sense', room: '<Crib> & care', capabilities: ['climate', 'door'] };
    const { node, token } = await api<{ node: SpatialNodeSummary; token: string }>(
      '/api/nodes/claim', 201, 'POST', { ...pair, ...profile }, lan);
    assert.match(token, /^[\w-]{43}$/);
    assert.ok(!(await readFile(join(directory, 'nodes.json'), 'utf8')).includes(token));
    assert.equal((await api<{ pairing: null }>('/api/nodes')).pairing, null);
    const nodePath = '/api/nodes/' + node.id;
    const telemetry = nodePath + '/telemetry';
    await api(telemetry, 401, 'POST', { tempC: 21 }, lan);
    const { rule } = await api<{ rule: { id: string } }>('/api/automations', 201, 'POST', {
      name: 'Door notice', triggerKind: 'door_opened', action: { type: 'notify', message: 'Nursery door opened' },
    });
    assert.deepEqual((await api<{ rules: unknown[] }>('/api/automations')).rules, [rule]);

    const bearer = { ...lan, Authorization: 'Bearer ' + token };
    await api(telemetry, 200, 'POST', { tempC: 21, humidityPct: 45, doorOpen: true }, bearer);
    assert.equal((await snapshot()).nursery?.climate?.tempC, 21);
    assert.equal((await snapshot()).nursery?.climate?.humidityPct, 45);

    const { packs } = await api<{ packs: { id: string; enabled: boolean }[] }>('/api/packs');
    assert.deepEqual(packs.map(({ id }) => id), ['nursery', 'home-security', 'elder-care', 'pet-watch']);
    await api('/api/packs/pet-watch', 200, 'POST', { enabled: true });
    assert.equal((await snapshot()).packs?.find(({ id }) => id === 'pet-watch')?.enabled, true);

    assert.equal((await rpc('initialize')).result.protocolVersion, '2024-11-05');
    const tools = (await rpc('tools/list')).result.tools?.map(({ name }) => name);
    assert.ok(tools?.includes('get_home_state') && tools.includes('list_nodes'));
    const state = await tool<{ cameraStatus: string; climate: { tempC: number } }>('get_home_state');
    assert.equal(state.cameraStatus, 'online');
    assert.equal(state.climate.tempC, 21);
    const listed = await tool<SpatialNodeSummary[]>('list_nodes');
    assert.equal(listed[0].id, node.id);
    assert.equal(listed[0].status, 'online');
    assert.ok(!JSON.stringify(listed).includes(token));
    const events = await tool<SpatialEvent[]>('get_recent_events');
    assert.ok(events.some(({ kind, payload }) => kind === 'climate' && payload.humidityPct === 45));
    assert.ok(events.some(({ kind, summary }) => kind === 'automation_notification' && summary === 'Nursery door opened'));

    await waitFor(() => mqtt.messages.get(mqttPrefix + '/temperature') === '21', 'No MQTT climate publication after reconnect.');
    assert.equal(mqtt.messages.get(mqttPrefix + '/humidity'), '45');
    assert.equal(mqtt.messages.get(mqttPrefix + '/camera_online'), 'ON');
    assert.ok([...mqtt.messages.keys()].some((topic) => topic.startsWith('homeassistant/') && topic.endsWith('/config')));
    assert.ok(!JSON.stringify([...mqtt.messages]).includes(token));

    await api('/api/automations/' + rule.id, 200, 'DELETE');
    assert.deepEqual((await api<{ rules: unknown[] }>('/api/automations')).rules, []);
    await api(nodePath, 403, 'DELETE', undefined, lan);
    await api(nodePath, 200, 'DELETE');
    await api(telemetry, 401, 'POST', { tempC: 22 }, bearer);
    assert.deepEqual(await tool('list_nodes'), []);
  });

  await t.test('captures roll and sound alerts and stops the ring when playback changes', async () => {
    text = 'front';
    await waitFor(async () => (await snapshot()).positions.at(-1)?.position === 'Back', 'No steady back position.');
    text = 'back';
    await waitFor(async () => (await snapshot()).events.some(({ kind }) => kind === undefined), 'No roll alert.');
    monitor.playCry();
    await waitFor(async () => (await snapshot()).events.some(({ kind }) => kind === 'sound'), 'No sound alert.');
    await waitFor(async () => {
      const reasons = (await clips()).clips.map(({ reason }) => reason);
      return reasons.includes('roll') && reasons.includes('sound');
    }, 'Missing automatic roll or sound clip.');
    await api('/api/pause', 200, 'POST');
    await waitFor(() => monitor.marks.includes('ring-stopped'), 'The ring did not pause.');
    await api('/api/clips/capture', 409, 'POST');
    await api('/api/resume', 200, 'POST');
    await waitFor(() => monitor.marks.filter((mark) => mark === 'ring-started').length === 2, 'The ring did not resume.');
    await api('/api/camera/watch?id=' + other.id, 201, 'POST', {});
    await waitFor(() => monitor.marks.filter((mark) => mark === 'ring-started').length === 3, 'The switched camera did not start its ring.');
    assert.equal(monitor.marks.filter((mark) => mark === 'ring-stopped').length, 2);
    await monitor.stop();
    assert.equal(monitor.marks.filter((mark) => mark === 'ring-stopped').length, 3);
    await waitFor(() => mqtt.disconnected(), 'MQTT did not disconnect cleanly.');
    assert.equal(mqtt.messages.get(mqttPrefix + '/availability'), 'offline');
  });
});
