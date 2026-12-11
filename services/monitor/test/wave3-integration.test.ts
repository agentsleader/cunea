import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { CameraRegistry } from '../src/cameras.ts';
import type { CareDossierSummary, ParsedCareEvent } from '../src/care-logger.ts';
import type { AutopilotAction, AutopilotDeviceState, CircadianConfig, CircadianPhase } from '../src/circadian-autopilot.ts';
import { openFrameDelivery } from '../src/family-frame.ts';
import type { PairedFamilyFrame, SealedFrameDelivery, SharedMediaItem } from '../src/family-frame.ts';
import type { HeatmapSnapshot, SleepStageEstimate } from '../src/motion-heatmap.ts';
import type { NightShiftState, PendingEscalation } from '../src/night-shift.ts';
import type { PediatricDossier } from '../src/pediatric-dossier.ts';
import { SleepLog } from '../src/sleep-log.ts';
import type { SleepRecipeReport } from '../src/sleep-recipe.ts';
import type { DirectorDecision, SyncCaptureResult } from '../src/smart-director.ts';
import type { SmartZone } from '../src/smart-zones.ts';
import type { LearnedSoundProfile } from '../src/sound-learner.ts';
import type { SpatialQaAnswer } from '../src/spatial-qa.ts';

const exec = promisify(execFile);
const LOOPBACK = '127.0.0.1';
const pathTo = (file: string) => new URL(file, import.meta.url).href;
const VIEWER_HEADERS = { 'X-Cunea-Client': '1' };

async function listen(server: ReturnType<typeof createServer> | ReturnType<typeof createTcpServer>) {
  server.listen(0, LOOPBACK);
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

async function waitFor(check: () => unknown | Promise<unknown>, failure: string) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(40);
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

async function startMqttBroker(t: TestContext) {
  const messages = new Map<string, string>();
  const sockets = new Set<Socket>();
  const server = createTcpServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.once('close', () => sockets.delete(socket));
    let pending = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      for (let packet = mqttPacket(pending); packet; packet = mqttPacket(pending)) {
        pending = pending.subarray(packet.end);
        switch (packet.header >> 4) {
          case 1:
            socket.write(Buffer.from([0x20, 2, 0, 0]));
            break;
          case 3: {
            const topicEnd = 2 + packet.body.readUInt16BE(0);
            messages.set(
              packet.body.toString('utf8', 2, topicEnd),
              packet.body.toString('utf8', topicEnd),
            );
            break;
          }
          case 12:
            socket.write(Buffer.from([0xd0, 0]));
            break;
        }
      }
    });
  });
  const port = await listen(server);
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { url: `mqtt://${LOOPBACK}:${port}`, messages };
}

function generateX25519Keypair() {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const rawPublic = spki.subarray(spki.length - 32).toString('base64url');
  return { rawPublic, privateKey };
}

function makeSineFloat(freqHz: number, length = 2048, sampleRate = 16_000): number[] {
  const out = new Array<number>(length);
  for (let i = 0; i < length; i++) {
    out[i] = 0.6 * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
  }
  return out;
}

function makeSineInt16Base64(freqHz: number, length = 2048, sampleRate = 16_000): string {
  const buf = Buffer.alloc(length * 2);
  for (let i = 0; i < length; i++) {
    const val = Math.round(18_000 * Math.sin((2 * Math.PI * freqHz * i) / sampleRate));
    buf.writeInt16LE(val, i * 2);
  }
  return buf.toString('base64');
}

async function startMonitor(
  t: TestContext,
  home: string,
  options: { segment?: string; env?: NodeJS.ProcessEnv } = {},
) {
  const reservation = createTcpServer();
  const port = await listen(reservation);
  await new Promise<void>((resolve) => reservation.close(() => resolve()));
  const entry = pathTo('../src/server.ts');
  const replacements: [string, string, string][] = [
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
        running: true,
        rtspUrl: 'rtsp://127.0.0.1:8554/fixture',
        stop: async () => {},
        setSoothingAudio: async (audio) => {
          process.send?.({ type: 'soothe', bytes: audio?.pcm?.length ?? 0 });
        },
      });
    `],
    [pathTo('../src/session.ts'), './ffmpeg.ts', `
      import { readFileSync } from 'node:fs';
      const jpeg = readFileSync(new URL(${JSON.stringify(pathTo('../../../fixtures/poster.jpg'))}));
      export const readFrames = (_input, sampleMs, onFrame) => {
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
        child.kill = () => { queueMicrotask(() => child.emit('close')); return true; };
        return child;
      };
    `],
  ];

  if (options.segment) {
    replacements.push([
      pathTo('../src/ring-buffer.ts'),
      'node:child_process',
      `
        export { execFile } from 'node:child_process';
        import { EventEmitter } from 'node:events';
        import { copyFileSync, utimesSync } from 'node:fs';
        import { dirname, join } from 'node:path';
        import { PassThrough } from 'node:stream';
        export const spawn = (_file, args) => {
          const child = new EventEmitter();
          child.stdout = new PassThrough();
          let stopped = false;
          child.kill = () => {
            if (!stopped) {
              stopped = true;
              queueMicrotask(() => { child.stdout.end(); child.emit('close'); });
            }
            return true;
          };
          const directory = dirname(args.at(-1));
          for (let i = 0; i < 6; i++) {
            const name = 'seg-' + String(i).padStart(2, '0') + '.ts';
            const file = join(directory, name);
            copyFileSync(${JSON.stringify(options.segment)}, file);
            utimesSync(file, i + 1, i + 1);
            child.stdout.write(name + ',' + i * 2 + ',' + (i + 1) * 2 + '\\n');
          }
          process.send?.({ type: 'ring-started' });
          return child;
        };
      `,
    ]);
  }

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
    env: {
      HOME: home,
      PORT: String(port),
      PATH: process.env.PATH,
      ALERT_MAC_ENABLED: 'false',
      ...options.env,
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });

  const closed = once(child, 'close');
  t.after(async () => {
    child.kill();
    await closed;
  });

  const ipcEvents: Record<string, unknown>[] = [];
  child.on('message', (msg: Record<string, unknown>) => ipcEvents.push(msg));
  const { stdout, stderr } = child;
  assert(stdout && stderr);
  let errors = '';
  stderr.setEncoding('utf8').on('data', (chunk) => { errors += chunk; });

  const origin = `http://${LOOPBACK}:${port}`;
  await new Promise<void>((resolve, reject) => {
    let output = '';
    stdout.setEncoding('utf8').on('data', (chunk) => {
      output += chunk;
      if (output.includes(origin)) resolve();
    });
    child.once('error', reject);
    child.once('exit', () => reject(new Error(errors || 'Monitor exited before listening.')));
  });

  function rawFetch(path: string, init: RequestInit = {}) {
    return fetch(origin + path, { signal: AbortSignal.timeout(8_000), ...init });
  }

  async function api<T>(
    path: string,
    expectedStatus = 200,
    method = 'GET',
    body?: unknown,
    headers: Record<string, string> = VIEWER_HEADERS,
  ): Promise<T> {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const response = await rawFetch(path, {
      method,
      body: payload,
      headers: {
        ...(payload !== undefined && { 'Content-Type': 'application/json' }),
        ...headers,
      },
    });
    const data = await response.json();
    assert.equal(response.status, expectedStatus, `${method} ${path} => ${response.status}: ${JSON.stringify(data)}`);
    return data as T;
  }

  return {
    origin,
    ipcEvents,
    rawFetch,
    api,
    async stop() {
      child.kill();
      assert.deepEqual(await closed, [0, null], errors);
    },
  };
}

test('Wave-3 monitor HTTP routes end-to-end integration', { timeout: 45_000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'wave3-integration-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dataDir = join(home, '.cunea');

  // Seed two cameras (one active online, one secondary offline) and sleep log data for Sleep Recipe.
  const registry = await CameraRegistry.open(join(dataDir, 'cameras.json'));
  const cribCam = await registry.add(
    { name: 'Nursery Crib', host: 'cam.local', scheme: 'http', kind: 'rtsp' },
    { credentials: null },
  );
  const hallCam = await registry.add(
    { name: 'Play Corner', host: 'other.local', scheme: 'http', kind: 'rtsp' },
    { credentials: null },
  );
  await registry.activate(cribCam.id);

  const sleepLog = await SleepLog.open(join(dataDir, 'sleep-log.jsonl'));
  const now = Date.now();
  const minMs = 60_000;
  const hourMs = 60 * minMs;
  async function seedSession(startAgoMs: number, durationMin: number, tempF: number, humidityPct: number, stirringAtMin?: number) {
    await sleepLog.append({ cameraId: cribCam.id, kind: 'climate', tempF, humidityPct, timestamp: new Date(now - startAgoMs).toISOString() });
    for (let m = 0; m < durationMin; m += 10) {
      await sleepLog.append({
        cameraId: cribCam.id,
        kind: 'position',
        position: 'Back',
        timestamp: new Date(now - startAgoMs + m * minMs).toISOString(),
      });
    }
    if (stirringAtMin !== undefined) {
      await sleepLog.append({
        cameraId: cribCam.id,
        kind: 'stirring',
        timestamp: new Date(now - startAgoMs + stirringAtMin * minMs).toISOString(),
      });
    }
    await sleepLog.append({
      cameraId: cribCam.id,
      kind: 'position',
      position: 'Can’t tell',
      timestamp: new Date(now - startAgoMs + durationMin * minMs).toISOString(),
    });
  }
  // Session 1 & 2: cool comfortable room (69°F, 48% RH), 120 min unbroken
  await seedSession(30 * hourMs, 120, 69, 48);
  await seedSession(18 * hourMs, 120, 69.5, 46);
  // Session 3 & 4: warm dry room (75°F, 35% RH), 40 min with stirring
  await seedSession(10 * hourMs, 40, 75, 35, 20);
  await seedSession(5 * hourMs, 40, 74.5, 34, 15);

  // Create a real tiny MPEG-TS segment for ring-buffer sync-capture tests.
  const segment = join(home, 'segment.ts');
  await exec('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=navy:s=64x64:r=5',
    '-t', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-f', 'mpegts', segment,
  ]);

  const mqtt = await startMqttBroker(t);
  const mon = await startMonitor(t, home, {
    segment,
    env: {
      MQTT_BROKER_URL: mqtt.url,
      MQTT_TOPIC_PREFIX: 'fixture/wave3',
    },
  });

  await waitFor(
    () => mon.ipcEvents.some((ev) => ev.type === 'ring-started'),
    'Active camera did not start ring buffer.',
  );

  await t.test('1. Family Frame E2EE sync routes + decryption', async () => {
    const initial = await mon.api<{ frames: PairedFamilyFrame[]; sharedItems: SharedMediaItem[] }>('/api/frames');
    assert.deepEqual(initial.frames, []);
    assert.deepEqual(initial.sharedItems, []);

    const { rawPublic, privateKey } = generateX25519Keypair();
    const { frame } = await mon.api<{ frame: PairedFamilyFrame }>('/api/frames', 201, 'POST', {
      label: 'Grandma Kitchen Frame',
      x25519PublicKey: rawPublic,
      autoSyncDaily: true,
    });
    assert.equal(frame.label, 'Grandma Kitchen Frame');
    assert.equal(frame.autoSyncDaily, true);

    const toggledOff = await mon.api<{ frame: PairedFamilyFrame }>(
      `/api/frames/${frame.id}/autosync`,
      200,
      'POST',
      { enabled: false },
    );
    assert.equal(toggledOff.frame.autoSyncDaily, false);

    // Send explicit base64 photo to the specific frame and decrypt with frame's X25519 private key.
    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9]);
    const sent = await mon.api<{ deliveries: SealedFrameDelivery[] }>('/api/frames/send', 200, 'POST', {
      itemId: 'photo-smile-01',
      kind: 'photo',
      caption: 'Morning smile!',
      mimeType: 'image/jpeg',
      dataBase64: fakeJpeg.toString('base64'),
      targetFrameIds: [frame.id],
      approvedBy: 'Mom',
    });
    assert.equal(sent.deliveries.length, 1);
    const opened = openFrameDelivery(sent.deliveries[0], privateKey);
    assert.equal(opened.itemId, 'photo-smile-01');
    assert.equal(opened.caption, 'Morning smile!');
    assert.equal(opened.mimeType, 'image/jpeg');
    assert.deepEqual(Buffer.from(opened.dataBase64, 'base64'), fakeJpeg);

    // Re-enable autoSyncDaily and send omitting dataBase64 -> grabs live camera snapshot automatically.
    await mon.api(`/api/frames/${frame.id}/autosync`, 200, 'POST', { enabled: true });
    const liveSend = await mon.api<{ deliveries: SealedFrameDelivery[] }>('/api/frames/send', 200, 'POST', {
      caption: 'Live snapshot test',
    });
    assert.equal(liveSend.deliveries.length, 1);
    const openedLive = openFrameDelivery(liveSend.deliveries[0], privateKey);
    const liveBytes = Buffer.from(openedLive.dataBase64, 'base64');
    assert.equal(liveBytes[0], 0xff);
    assert.equal(liveBytes[1], 0xd8);

    const afterSend = await mon.api<{ frames: PairedFamilyFrame[]; sharedItems: SharedMediaItem[] }>('/api/frames');
    assert.equal(afterSend.frames.length, 1);
    assert.equal(afterSend.frames[0].itemCount, 2);
    assert.equal(afterSend.sharedItems.length, 2);

    const revoked = await mon.api<{ revoked: boolean }>(`/api/frames/${frame.id}`, 200, 'DELETE');
    assert.equal(revoked.revoked, true);
    await mon.api(`/api/frames/${frame.id}`, 404, 'DELETE');
  });

  await t.test('2. Co-parent night-shift handoff config, escalate, and ack', async () => {
    const initial = await mon.api<NightShiftState>('/api/nursery/shift');
    assert.equal(initial.config.enabled, false);

    const updated = await mon.api<NightShiftState>('/api/nursery/shift', 200, 'POST', {
      enabled: true,
      escalationSeconds: 30,
      autoSilenceOnAdultPresent: true,
      caregivers: [
        { id: 'alex', name: 'Alex', channel: 'mac' },
        { id: 'sam', name: 'Sam', channel: 'pushover' },
      ],
      shifts: [
        { caregiverId: 'alex', startHour: 0, endHour: 12 },
        { caregiverId: 'sam', startHour: 12, endHour: 24 },
      ],
    });
    assert.equal(updated.config.enabled, true);
    assert.ok(updated.onDuty.primary !== null);
    assert.ok(updated.onDuty.backup !== null);

    const esc = await mon.api<{
      escalated: boolean;
      alertId: string;
      escalation: PendingEscalation | null;
      state: NightShiftState;
    }>('/api/nursery/shift/escalate', 200, 'POST', {
      alertId: 'alert-shift-1',
      kind: 'cry',
      message: 'Baby fussing in nursery',
    });
    assert.equal(esc.escalated, true);
    assert.equal(esc.escalation?.alertId, 'alert-shift-1');
    assert.equal(esc.state.pending.length, 1);

    const acked = await mon.api<{ acknowledged: PendingEscalation[]; state: NightShiftState }>(
      '/api/nursery/shift/ack',
      200,
      'POST',
      { caregiver: 'Alex', reason: 'Handling feeding' },
    );
    assert.equal(acked.acknowledged.length, 1);
    assert.equal(acked.acknowledged[0].acknowledgedBy, 'Alex');
    assert.equal(acked.state.pending.length, 0);
    assert.equal(acked.state.history.length, 1);
  });

  await t.test('3. Voice care logger + dossier integration + Spatial QA care answers', async () => {
    const feed1 = await mon.api<{ entry: ParsedCareEvent }>('/api/nursery/care', 201, 'POST', {
      text: '4 oz bottle left side',
      recordedBy: 'Alex',
    });
    assert.equal(feed1.entry.kind, 'feed');
    assert.equal(feed1.entry.amountOz, 4);

    const diaper1 = await mon.api<{ entry: ParsedCareEvent }>('/api/nursery/care', 201, 'POST', {
      text: 'wet and dirty diaper',
    });
    assert.equal(diaper1.entry.kind, 'diaper');
    assert.equal(diaper1.entry.diaperKind, 'both');

    const med1 = await mon.api<{ entry: ParsedCareEvent }>('/api/nursery/care', 201, 'POST', {
      text: 'gave 2.5 ml Tylenol',
    });
    assert.equal(med1.entry.kind, 'meds');
    assert.equal(med1.entry.medName, 'Tylenol');
    assert.equal(med1.entry.dose, '2.5 ml');

    const structured = await mon.api<{ entry: ParsedCareEvent }>('/api/nursery/care', 201, 'POST', {
      kind: 'feed',
      amountOz: 3,
      recordedBy: 'Sam',
    });
    assert.equal(structured.entry.kind, 'feed');
    assert.equal(structured.entry.amountOz, 3);

    const listed = await mon.api<{ entries: ParsedCareEvent[]; summary: CareDossierSummary }>(
      '/api/nursery/care?hours=48&limit=20',
    );
    assert.equal(listed.entries.length, 4);
    assert.equal(listed.summary.feedCount, 2);
    assert.equal(listed.summary.totalOz, 7);
    assert.equal(listed.summary.diaperCount, 1);
    assert.equal(listed.summary.medCount, 1);

    // Dossier JSON + HTML include careSummary
    const dossier = await mon.api<PediatricDossier>(`/api/nursery/dossier?cameraId=${cribCam.id}&format=json`);
    assert.equal(dossier.careSummary?.feedCount, 2);
    assert.equal(dossier.careSummary?.totalOz, 7);
    assert.equal(dossier.careSummary?.medCount, 1);
    assert.match(dossier.html, /<h2>Care log<\/h2>/);
    assert.match(dossier.html, /Tylenol 2\.5 ml/);

    // Spatial QA answers feed, diaper, and medication questions accurately
    const feedQa = await mon.api<SpatialQaAnswer>('/api/nursery/ask', 200, 'POST', {
      question: 'When was the last feed?',
      cameraId: cribCam.id,
    });
    assert.equal(feedQa.intent, 'care_log');
    assert.match(feedQa.answer, /Last feed was/i);
    assert.match(feedQa.answer, /7 oz total/i);

    const medQa = await mon.api<SpatialQaAnswer>('/api/nursery/ask', 200, 'POST', {
      question: 'When did we give Tylenol?',
      cameraId: cribCam.id,
    });
    assert.equal(medQa.intent, 'care_log');
    assert.match(medQa.answer, /Tylenol/i);
    assert.match(medQa.answer, /2\.5 ml/i);

    const diaperQa = await mon.api<SpatialQaAnswer>('/api/nursery/ask', 200, 'POST', {
      question: 'How many diapers today?',
      cameraId: cribCam.id,
    });
    assert.equal(diaperQa.intent, 'care_log');
    assert.match(diaperQa.answer, /1 \(1 wet, 1 dirty\)/);

    const deleted = await mon.api<{ deleted: boolean }>(`/api/nursery/care/${structured.entry.id}`, 200, 'DELETE');
    assert.equal(deleted.deleted, true);
    await mon.api(`/api/nursery/care/${structured.entry.id}`, 404, 'DELETE');
  });

  await t.test('4. Local Optimal Sleep Recipe Correlator', async () => {
    const recipe = await mon.api<SleepRecipeReport>(`/api/nursery/sleep-recipe?cameraId=${cribCam.id}`);
    assert.ok(recipe.totalSessionsAnalyzed >= 2);
    assert.ok(recipe.temperatureBuckets.length >= 2);
    assert.equal(recipe.optimalTemperature?.bucket, '68–70°F');
    assert.equal(recipe.optimalHumidity?.bucket, '40–55%');
    assert.ok(recipe.insights.length > 0);
  });

  await t.test('5. Smart Zones + Motion Heatmap + Sleep Stage routes', async () => {
    const created = await mon.api<{ zone: SmartZone }>('/api/nursery/zones', 201, 'POST', {
      cameraId: cribCam.id,
      name: 'Crib Interior',
      kind: 'keep_in',
      points: [
        { x: 0.2, y: 0.2 },
        { x: 0.8, y: 0.2 },
        { x: 0.8, y: 0.8 },
        { x: 0.2, y: 0.8 },
      ],
      enabled: true,
      cooldownSeconds: 20,
    });
    assert.equal(created.zone.name, 'Crib Interior');

    const listed = await mon.api<{ zones: SmartZone[] }>(`/api/nursery/zones?cameraId=${cribCam.id}`);
    assert.equal(listed.zones.length, 1);
    assert.equal(listed.zones[0].id, created.zone.id);

    const deleted = await mon.api<{ deleted: boolean }>(`/api/nursery/zones/${created.zone.id}`, 200, 'DELETE');
    assert.equal(deleted.deleted, true);
    await mon.api(`/api/nursery/zones/${created.zone.id}`, 404, 'DELETE');

    const heatmapResp = await mon.api<{ heatmap: HeatmapSnapshot; sleepStage: SleepStageEstimate }>(
      `/api/nursery/heatmap?cameraId=${cribCam.id}`,
    );
    assert.equal(heatmapResp.heatmap.cols, 32);
    assert.equal(heatmapResp.heatmap.rows, 18);
    assert.equal(heatmapResp.heatmap.values.length, 32 * 18);
    assert.equal(heatmapResp.sleepStage.wellnessOnly, true);

    const stage = await mon.api<SleepStageEstimate>(`/api/nursery/sleep-stage?cameraId=${cribCam.id}`);
    assert.equal(stage.wellnessOnly, true);

    const reset = await mon.api<{ reset: boolean; heatmap: HeatmapSnapshot }>(
      '/api/nursery/heatmap/reset',
      200,
      'POST',
      { cameraId: cribCam.id },
    );
    assert.equal(reset.reset, true);
    assert.equal(reset.heatmap.sampleCount, 0);
  });

  await t.test('6. Multi-camera Smart Director & synchronized clip capture', async () => {
    const initial = await mon.api<{
      decision: DirectorDecision;
      enabled: boolean;
      pinnedCameraId: string | null;
    }>('/api/director');
    assert.equal(initial.enabled, true);
    assert.equal(initial.pinnedCameraId, null);
    assert.equal(initial.decision.activeCameraId, cribCam.id);

    const pinned = await mon.api<{
      decision: DirectorDecision;
      enabled: boolean;
      pinnedCameraId: string | null;
    }>('/api/director', 200, 'POST', {
      enabled: false,
      pinnedCameraId: cribCam.id,
    });
    assert.equal(pinned.enabled, false);
    assert.equal(pinned.pinnedCameraId, cribCam.id);
    assert.equal(pinned.decision.activeCameraId, cribCam.id);

    const syncResult = await mon.api<SyncCaptureResult>('/api/director/sync-capture', 200, 'POST', {
      cameraIds: [cribCam.id, hallCam.id],
    });
    assert.equal(syncResult.captured.length, 2);
    const activeEntry = syncResult.captured.find((entry) => entry.cameraId === cribCam.id);
    const offlineEntry = syncResult.captured.find((entry) => entry.cameraId === hallCam.id);
    assert.equal(activeEntry?.ok, true);
    assert.ok(activeEntry?.clipId);
    assert.equal(offlineEntry?.ok, false);
    assert.ok(offlineEntry?.error);
  });

  await t.test('7. Self-Calibrating Custom Sound Learner (numeric & base64 PCM)', async () => {
    const trainedFloat = await mon.api<{ profile: LearnedSoundProfile }>('/api/nursery/sounds', 201, 'POST', {
      name: 'Smoke Alarm Beep',
      samples: [makeSineFloat(3100), makeSineFloat(3120)],
      sampleRate: 16_000,
      action: 'alert',
      alertMessage: 'Nursery smoke alarm detected!',
    });
    assert.equal(trainedFloat.profile.name, 'Smoke Alarm Beep');
    assert.equal(trainedFloat.profile.sampleCount, 2);

    const trainedB64 = await mon.api<{ profile: LearnedSoundProfile }>('/api/nursery/sounds', 201, 'POST', {
      name: 'Doorbell Chime',
      samples: [makeSineInt16Base64(880), makeSineInt16Base64(890)],
      sampleRate: 16_000,
    });
    assert.equal(trainedB64.profile.name, 'Doorbell Chime');

    const listed = await mon.api<{ profiles: LearnedSoundProfile[] }>('/api/nursery/sounds');
    assert.equal(listed.profiles.length, 2);

    const deleted = await mon.api<{ deleted: boolean }>(`/api/nursery/sounds/${trainedFloat.profile.id}`, 200, 'DELETE');
    assert.equal(deleted.deleted, true);
    await mon.api(`/api/nursery/sounds/${trainedFloat.profile.id}`, 404, 'DELETE');
  });

  await t.test('8. Closed-Loop Circadian Room Autopilot + MQTT action forwarding', async () => {
    const initial = await mon.api<{
      config: CircadianConfig;
      phase: CircadianPhase;
      deviceState: AutopilotDeviceState;
      recentActions: AutopilotAction[];
    }>('/api/nursery/autopilot');
    assert.equal(initial.config.enabled, true);

    const updated = await mon.api<{
      config: CircadianConfig;
      phase: CircadianPhase;
      deviceState: AutopilotDeviceState;
      recentActions: AutopilotAction[];
      evaluation?: { phase: CircadianPhase; actions: AutopilotAction[] };
    }>('/api/nursery/autopilot', 200, 'POST', {
      enabled: true,
      targetTempMaxF: 71,
      targetHumidityMinPct: 42,
      deviceCooldownSeconds: 0,
      lightTopic: 'fixture/wave3/light/set',
      fanTopic: 'fixture/wave3/fan/set',
      humidifierTopic: 'fixture/wave3/humidifier/set',
      evaluate: true,
      isSleeping: true,
      tempF: 74,
      humidityPct: 34,
    });

    assert.equal(updated.phase, 'sleeping');
    assert.equal(updated.deviceState.lightMode, 'bedtime_amber');
    assert.equal(updated.deviceState.fanOn, true);
    assert.equal(updated.deviceState.humidifierOn, true);
    assert.ok((updated.evaluation?.actions.length ?? 0) >= 3);
    assert.ok(updated.recentActions.length >= 3);

    // Verify MQTT broker received forwarded autopilot commands.
    await waitFor(
      () => mqtt.messages.has('fixture/wave3/fan/set') && mqtt.messages.has('fixture/wave3/light/set'),
      'MQTT broker did not receive forwarded circadian autopilot actions.',
    );
    const fanMsg = JSON.parse(mqtt.messages.get('fixture/wave3/fan/set')!) as { command: string };
    assert.equal(fanMsg.command, 'on');
  });

  await t.test('9. Hardware tap-button & pebble-eink companion CNP auth compatibility', async () => {
    const pair = await mon.api<{ code: string; secret: string }>('/api/nodes/pair/start', 201, 'POST');
    const claimed = await mon.api<{ node: { id: string }; token: string }>('/api/nodes/claim', 201, 'POST', {
      code: pair.code,
      secret: pair.secret,
      name: 'Crib Tap Button',
      role: 'sense',
      room: 'Nursery',
      capabilities: ['button'],
      dataTier: 'semantic_only',
      firmware: 'tap-0.1.0',
    }, {});

    // Hardware firmware sends ONLY Authorization: Bearer <token> (no X-Cunea-Client header).
    const hwHeaders = { Authorization: 'Bearer ' + claimed.token };

    const snap = await mon.api<{ status: string }>('/api/snapshot', 200, 'GET', undefined, hwHeaders);
    assert.equal(snap.status, 'online');

    const posture = await mon.api<{ airGapped: boolean }>('/api/privacy/posture', 200, 'GET', undefined, hwHeaders);
    assert.equal(typeof posture.airGapped, 'boolean');

    const paused = await mon.api<{ pausedMinutes: number }>('/api/nursery/pause', 200, 'POST', { minutes: 15 }, hwHeaders);
    assert.equal(paused.pausedMinutes, 15);

    const tapCare = await mon.api<{ entry: ParsedCareEvent }>(
      '/api/nursery/care',
      201,
      'POST',
      { text: 'Parent check-in via tap button' },
      hwHeaders,
    );
    assert.equal(tapCare.entry.kind, 'note');

    const tapEsc = await mon.api<{ escalated: boolean; kind: string; message: string }>(
      '/api/nursery/shift/escalate',
      200,
      'POST',
      { source: 'tap-button', reason: 'Quiet caregiver escalation' },
      hwHeaders,
    );
    assert.equal(tapEsc.escalated, true);
    assert.equal(tapEsc.kind, 'tap-button');
    assert.equal(tapEsc.message, 'Quiet caregiver escalation');

    const soothe = await mon.api<{ status: string }>(
      '/api/camera/soothe',
      200,
      'POST',
      { sound: 'brown', durationSeconds: 60 },
      hwHeaders,
    );
    assert.equal(soothe.status, 'ok');
  });

  await t.test('10. Rejects unauthorized write requests cleanly', async () => {
    for (const path of [
      '/api/frames',
      '/api/director',
      '/api/nursery/care',
      '/api/nursery/shift',
      '/api/nursery/zones',
      '/api/nursery/sounds',
      '/api/nursery/autopilot',
    ]) {
      const response = await mon.rawFetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(response.status, 403, `Expected 403 for unauthenticated POST ${path}`);
    }
  });

  await mon.stop();
});

test('POST /api/frames/send returns 400 when dataBase64 is omitted and no snapshot exists', { timeout: 15_000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'wave3-no-snap-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const mon = await startMonitor(t, home);

  const { rawPublic } = generateX25519Keypair();
  await mon.api('/api/frames', 201, 'POST', {
    label: 'Empty Monitor Frame',
    x25519PublicKey: rawPublic,
  });

  const missing = await mon.api<{ error: string }>('/api/frames/send', 400, 'POST', {
    caption: 'No photo available',
  });
  assert.match(missing.error, /dataBase64|snapshot/i);
  await mon.stop();
});
