import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer as createTcpServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { CameraNurseryConfig, MonitorSnapshot } from '@cunea/shared';
import { CameraRegistry } from '../src/cameras.ts';
import type { CareDossierSummary, ParsedCareEvent } from '../src/care-logger.ts';
import type { AutopilotDeviceState } from '../src/circadian-autopilot.ts';
import { CrdtSyncLedger, openSyncDelta, sealSyncDelta } from '../src/crdt-sync.ts';
import type { CrdtDeltaPacket, CrdtMergeResult, CrdtSyncSummary } from '../src/crdt-sync.ts';
import type { CryClassification, CryFeedbackEntry, CryProfileSummary } from '../src/cry-biometrics.ts';
import type { EarSafetyReading } from '../src/ear-safety.ts';
import type { MorningRecapCard } from '../src/morning-recap.ts';
import type { NightShiftState } from '../src/night-shift.ts';
import type { RppgEstimate } from '../src/rppg-pulse.ts';
import type { SafetyGuardianState } from '../src/safety-guardian.ts';
import { SleepLog } from '../src/sleep-log.ts';
import type { SmartLocationCalibration } from '../src/smart-location.ts';
import { generateFmcwChirp } from '../src/ultrasonic-sonar.ts';
import type { SonarReading } from '../src/ultrasonic-sonar.ts';
import type { WhisperCommandEngineState, WhisperCommandResult } from '../src/whisper-commands.ts';

const LOOPBACK = '127.0.0.1';
const pathTo = (file: string) => new URL(file, import.meta.url).href;
const VIEWER_HEADERS = { 'X-Cunea-Client': '1' };

async function listen(server: ReturnType<typeof createTcpServer>) {
  server.listen(0, LOOPBACK);
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

async function waitFor(check: () => unknown | Promise<unknown>, failure: string) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(50);
  }
  assert.fail(failure);
}

function generateX25519Keypair() {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const rawPublic = spki.subarray(spki.length - 32).toString('base64url');
  return { rawPublic, privateKey };
}

function makeSyntheticCribLuma(width = 160, height = 120): Buffer {
  const buf = Buffer.alloc(width * height, 36);
  const x0 = Math.round(width * 0.2);
  const x1 = Math.round(width * 0.8);
  const y0 = Math.round(height * 0.22);
  const y1 = Math.round(height * 0.82);
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const border = x - x0 < 3 || x1 - x < 3 || y - y0 < 3 || y1 - y < 3;
      buf[y * width + x] = border ? 235 : 140;
    }
  }
  return buf;
}

function makeInfantCryPcm(f0Hz = 440, sampleRate = 16_000, durationSec = 0.6): number[] {
  const count = Math.round(sampleRate * durationSec);
  const out = new Array<number>(count);
  for (let i = 0; i < count; i++) {
    const t = i / sampleRate;
    const env = Math.min(1, t / 0.04);
    out[i] = env * (
      0.45 * Math.sin(2 * Math.PI * f0Hz * t) +
      0.22 * Math.sin(2 * Math.PI * f0Hz * 2 * t) +
      0.1 * Math.sin(2 * Math.PI * f0Hz * 3 * t)
    );
  }
  return out;
}

function makeToneInt16Base64(freqHz: number, amplitude: number, sampleRate = 16_000, length = 4096): string {
  const buf = Buffer.alloc(length * 2);
  for (let i = 0; i < length; i++) {
    const sample = Math.round(amplitude * 32767 * Math.sin((2 * Math.PI * freqHz * i) / sampleRate));
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, sample)), i * 2);
  }
  return buf.toString('base64');
}

function float32ToBase64(values: Float32Array): string {
  const buf = Buffer.alloc(values.length * 4);
  for (let i = 0; i < values.length; i++) {
    buf.writeFloatLE(values[i], i * 4);
  }
  return buf.toString('base64');
}

async function startMonitor(
  t: TestContext,
  home: string,
  options: { mockClimbingPose?: boolean; env?: NodeJS.ProcessEnv } = {},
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

  if (options.mockClimbingPose) {
    const realPoseUrl = pathTo('../src/pose-engine.ts');
    replacements.push([
      entry,
      './pose-engine.ts',
      `
        export { CenterStageTracker, PosePhysicsTracker } from ${JSON.stringify(realPoseUrl)};
        export class ApplePoseRuntime {
          #step = 0;
          available = true;
          async start() { return true; }
          async dispose() {}
          async detect(_jpeg, nowMs) {
            const hipY = Math.max(0.28, 0.72 - this.#step * 0.22);
            this.#step++;
            return {
              timestampMs: nowMs,
              adultPresent: false,
              bbox: { x: 0.35, y: hipY - 0.15, width: 0.3, height: 0.35 },
              keypoints: [
                { name: 'nose', x: 0.5, y: Math.max(0.08, hipY - 0.12), confidence: 0.9 },
                { name: 'leftShoulder', x: 0.45, y: Math.max(0.12, hipY - 0.06), confidence: 0.9 },
                { name: 'rightShoulder', x: 0.55, y: Math.max(0.12, hipY - 0.06), confidence: 0.9 },
                { name: 'leftHip', x: 0.46, y: hipY, confidence: 0.9 },
                { name: 'rightHip', x: 0.54, y: hipY, confidence: 0.9 },
              ],
            };
          }
        }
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
    return fetch(origin + path, { signal: AbortSignal.timeout(10_000), ...init });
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

test('Wave-4 monitor HTTP routes end-to-end integration', { timeout: 60_000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'wave4-integration-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dataDir = join(home, '.cunea');

  // Seed a camera and overnight sleep log bouts + climate telemetry for Morning Recap.
  const registry = await CameraRegistry.open(join(dataDir, 'cameras.json'));
  const cribCam = await registry.add(
    { name: 'Nursery Crib', host: 'cam.local', scheme: 'http', kind: 'rtsp' },
    { credentials: null },
  );
  await registry.activate(cribCam.id);

  const sleepLog = await SleepLog.open(join(dataDir, 'sleep-log.jsonl'));
  const now = Date.now();
  const minMs = 60_000;
  const hourMs = 60 * minMs;
  await sleepLog.append({
    cameraId: cribCam.id,
    kind: 'climate',
    tempF: 69.4,
    humidityPct: 48,
    timestamp: new Date(now - 9 * hourMs).toISOString(),
  });
  await sleepLog.append({
    cameraId: cribCam.id,
    kind: 'climate',
    tempF: 68.8,
    humidityPct: 50,
    timestamp: new Date(now - 2 * hourMs).toISOString(),
  });
  for (let m = 0; m <= 180; m += 10) {
    await sleepLog.append({
      cameraId: cribCam.id,
      kind: 'position',
      position: 'Back',
      timestamp: new Date(now - 8 * hourMs + m * minMs).toISOString(),
    });
  }
  await sleepLog.append({
    cameraId: cribCam.id,
    kind: 'position',
    position: 'Can’t tell',
    timestamp: new Date(now - 5 * hourMs + 5 * minMs).toISOString(),
  });
  for (let m = 0; m <= 120; m += 10) {
    await sleepLog.append({
      cameraId: cribCam.id,
      kind: 'position',
      position: 'Back',
      timestamp: new Date(now - 4 * hourMs + m * minMs).toISOString(),
    });
  }

  const mon = await startMonitor(t, home, { mockClimbingPose: true });

  await waitFor(async () => {
    const snap = await mon.api<MonitorSnapshot>('/api/snapshot');
    return snap.status === 'online';
  }, 'Active camera did not reach online state.');

  await t.test('1. Smart Location Auto-Calibration scan (luma, JPEG, live frame) & apply', async () => {
    const empty = await mon.api<{
      calibration: SmartLocationCalibration | null;
      calibrations: SmartLocationCalibration[];
    }>(`/api/camera/smart-location?cameraId=${cribCam.id}`);
    assert.equal(empty.calibration, null);
    assert.deepEqual(empty.calibrations, []);

    // Scan with explicit lumaBase64 synthetic crib geometry.
    const luma = makeSyntheticCribLuma(160, 120);
    const scannedLuma = await mon.api<{ calibration: SmartLocationCalibration & { applied?: boolean } }>(
      '/api/camera/smart-location/scan',
      200,
      'POST',
      { cameraId: cribCam.id, width: 160, height: 120, lumaBase64: luma.toString('base64') },
    );
    assert.equal(scannedLuma.calibration.cameraId, cribCam.id);
    assert.equal(scannedLuma.calibration.homography.length, 9);
    assert.ok(scannedLuma.calibration.placementScore >= 50);

    // Scan with explicit jpegBase64 (decoded via ffmpeg -> decodeJpegToLuma).
    const posterBytes = await readFile(new URL('../../../fixtures/poster.jpg', import.meta.url));
    const scannedJpeg = await mon.api<{ calibration: SmartLocationCalibration }>(
      '/api/camera/smart-location/scan',
      200,
      'POST',
      { cameraId: cribCam.id, jpegBase64: posterBytes.toString('base64') },
    );
    assert.equal(scannedJpeg.calibration.cameraId, cribCam.id);

    // Scan omitting image payload -> grabs live camera JPEG automatically.
    const scannedLive = await mon.api<{ calibration: SmartLocationCalibration }>(
      '/api/camera/smart-location/scan',
      200,
      'POST',
      { cameraId: cribCam.id },
    );
    assert.equal(scannedLive.calibration.cameraId, cribCam.id);
    assert.ok(scannedLive.calibration.railLineY >= 0 && scannedLive.calibration.railLineY <= 1);

    // Re-scan with synthetic crib luma so ROI & railLineY are deterministic before applying.
    const finalScan = await mon.api<{ calibration: SmartLocationCalibration }>(
      '/api/camera/smart-location/scan',
      200,
      'POST',
      { cameraId: cribCam.id, width: 160, height: 120, lumaBase64: luma.toString('base64') },
    );

    const fetched = await mon.api<{
      calibration: SmartLocationCalibration | null;
      calibrations: SmartLocationCalibration[];
    }>(`/api/camera/smart-location?cameraId=${cribCam.id}`);
    assert.equal(fetched.calibration?.cameraId, cribCam.id);
    assert.equal(fetched.calibrations.length, 1);

    // Apply calibration -> updates cribConfig ROI and safetyGuardian railLineY.
    const applied = await mon.api<{ applied: boolean; calibration: SmartLocationCalibration }>(
      '/api/camera/smart-location/apply',
      200,
      'POST',
      { cameraId: cribCam.id },
    );
    assert.equal(applied.applied, true);
    assert.equal(applied.calibration.cameraId, cribCam.id);

    const nurseryCfg = await mon.api<CameraNurseryConfig>(`/api/nursery/config?id=${cribCam.id}`);
    assert.ok(nurseryCfg.cribRoi !== null);
    assert.ok(Math.abs(nurseryCfg.cribRoi.x - finalScan.calibration.cribRoi.x) < 0.01);

    const guardian = await mon.api<SafetyGuardianState>('/api/nursery/safety-guardian');
    assert.ok(Math.abs(guardian.config.railLineY - finalScan.calibration.railLineY) < 0.02);
  });

  await t.test('2. Biometrics, rPPG pulse, Ultrasonic Sonar, AAP Ear-Safety dBA & Safety Guardian', async () => {
    // Push synthetic 135 BPM (2.25 Hz) pulsatile RGB series at 20 fps over 6 seconds.
    const targetHz = 135 / 60;
    const baseMs = 1_700_000_000_000;
    const rppgSamples = [];
    for (let i = 0; i < 120; i++) {
      const tSec = i / 20;
      const pulse = Math.sin(2 * Math.PI * targetHz * tSec);
      rppgSamples.push({
        timestampMs: baseMs + i * 50,
        r: 140 + 0.4 * pulse,
        g: 115 + 2.2 * pulse,
        b: 95 + 0.6 * pulse,
        motionEnergy: 0.02,
        roiCoverage: 0.4,
      });
    }
    const rppgResp = await mon.api<{ rppg: RppgEstimate }>('/api/nursery/rppg/sample', 200, 'POST', {
      samples: rppgSamples,
    });
    assert.equal(rppgResp.rppg.wellnessOnly, true);
    assert.equal(rppgResp.rppg.status, 'tracking');
    assert.ok(rppgResp.rppg.bpm !== null && Math.abs(rppgResp.rppg.bpm - 135) < 5);

    // Push one additional single sample via direct { r, g, b } body.
    const singleRppg = await mon.api<{ rppg: RppgEstimate }>('/api/nursery/rppg/sample', 200, 'POST', {
      timestampMs: baseMs + 120 * 50,
      r: 140,
      g: 115,
      b: 95,
      motionEnergy: 0.01,
      roiCoverage: 0.4,
    });
    assert.equal(singleRppg.rppg.wellnessOnly, true);

    // Toggle ultrasonic sonar on and feed both array & base64 Float32 echo frames.
    const chirp = generateFmcwChirp();
    const sonarOn = await mon.api<{ enabled: boolean; reading: SonarReading }>('/api/nursery/sonar', 200, 'POST', {
      enabled: true,
      echo: Array.from(chirp.subarray(0, 512)),
      timestampMs: 1_000,
    });
    assert.equal(sonarOn.enabled, true);
    assert.equal(sonarOn.reading.zeroPixelMode, true);
    assert.equal(sonarOn.reading.wellnessOnly, true);

    const sonarB64 = await mon.api<{ enabled: boolean; reading: SonarReading }>('/api/nursery/sonar', 200, 'POST', {
      echo: float32ToBase64(chirp),
      timestampMs: 1_050,
    });
    assert.equal(sonarB64.enabled, true);
    assert.equal(sonarB64.reading.zeroPixelMode, true);

    // Calibrate & measure AAP ear-safety dBA with quiet and loud 1 kHz tones.
    const quietTone = makeToneInt16Base64(1000, 0.002);
    const quietEar = await mon.api<{ earSafety: EarSafetyReading & { status: string; peakDba: number } }>(
      '/api/nursery/ear-safety/calibrate',
      200,
      'POST',
      { calibrationOffsetDb: 94, samples: quietTone, sampleRate: 16_000 },
    );
    assert.equal(quietEar.earSafety.tier, 'safe');
    assert.equal(quietEar.earSafety.status, 'safe');
    assert.equal(quietEar.earSafety.shouldThrottleCurtain, false);

    const loudTone = makeToneInt16Base64(1000, 0.25);
    const loudEar = await mon.api<{ earSafety: EarSafetyReading & { status: string; peakDba: number } }>(
      '/api/nursery/ear-safety/calibrate',
      200,
      'POST',
      { samples: loudTone, sampleRate: 16_000 },
    );
    assert.equal(loudEar.earSafety.tier, 'too_loud');
    assert.equal(loudEar.earSafety.shouldThrottleCurtain, true);
    assert.ok(loudEar.earSafety.currentDba > 55);

    // Read & update Safety Guardian config.
    const updatedGuardian = await mon.api<SafetyGuardianState>('/api/nursery/safety-guardian', 200, 'POST', {
      railLineY: 0.42,
      occlusionSeconds: 12,
      cooldownSeconds: 0,
    });
    assert.equal(updatedGuardian.config.railLineY, 0.42);
    assert.equal(updatedGuardian.config.occlusionSeconds, 12);

    // Verify aggregated GET /api/nursery/biometrics matches both backend & Wave4Panel schema.
    const biometrics = await mon.api<{
      rppg: RppgEstimate;
      sonar: { enabled: boolean; reading: SonarReading; presence: boolean; status: string };
      earSafety: EarSafetyReading & { status: string; peakDba: number };
      safetyGuardian: SafetyGuardianState;
      guardian: SafetyGuardianState & { faceOccluded: boolean; status: string; summary: string };
    }>('/api/nursery/biometrics');
    assert.equal(biometrics.rppg.wellnessOnly, true);
    assert.equal(biometrics.sonar.enabled, true);
    assert.equal(biometrics.sonar.reading.zeroPixelMode, true);
    assert.equal(biometrics.earSafety.tier, 'too_loud');
    assert.equal(biometrics.safetyGuardian.config.railLineY, 0.42);
    assert.equal(biometrics.guardian.config.railLineY, 0.42);
  });

  await t.test('3. Live pose hook evaluates Safety Guardian and emits climb alert', async () => {
    await mon.api('/api/nursery/safety-guardian', 200, 'POST', {
      reset: true,
      railLineY: 0.45,
      cooldownSeconds: 0,
    });
    await mon.api('/api/nursery/pose', 200, 'POST', { enabled: true });

    await waitFor(async () => {
      const state = await mon.api<SafetyGuardianState>('/api/nursery/safety-guardian');
      return state.alerts.some((a) => a.kind === 'climb_warning' || a.kind === 'climb_alert');
    }, 'Live pose hook did not trigger a SafetyGuardian climb alert.');

    await mon.api('/api/nursery/pose', 200, 'POST', { enabled: false });
  });

  await t.test('4. Self-learning Cry Biometrics analyze + 1-tap feedback', async () => {
    const crySamples = makeInfantCryPcm(460);
    const analyzed = await mon.api<{ classification: CryClassification }>(
      '/api/nursery/cry-biometrics/analyze',
      200,
      'POST',
      { samples: crySamples, sampleRate: 16_000 },
    );
    assert.notEqual(analyzed.classification.mood, 'quiet');
    assert.ok(analyzed.classification.features.f0Hz > 300);

    // Feedback omitting features -> falls back to lastClassification.features.
    const fb1 = await mon.api<{ entry: CryFeedbackEntry; profile: CryProfileSummary }>(
      '/api/nursery/cry-biometrics/feedback',
      200,
      'POST',
      { mood: 'hungry' },
    );
    assert.equal(fb1.entry.mood, 'hungry');
    assert.equal(fb1.profile.feedbackCount, 1);

    // Feedback using Wave4Panel chip alias ({ label: 'gas' } -> 'gas_burp').
    const fb2 = await mon.api<{ entry: CryFeedbackEntry; profile: CryProfileSummary }>(
      '/api/nursery/cry-biometrics/feedback',
      200,
      'POST',
      { label: 'gas' },
    );
    assert.equal(fb2.entry.mood, 'gas_burp');
    assert.equal(fb2.profile.feedbackCount, 2);
    assert.ok(fb2.profile.calibratedMoods.includes('hungry'));
    assert.ok(fb2.profile.calibratedMoods.includes('gas_burp'));

    const summary = await mon.api<CryProfileSummary & { latest: CryClassification | null }>(
      '/api/nursery/cry-biometrics',
    );
    assert.equal(summary.feedbackCount, 2);
    assert.ok(summary.lastClassification !== null);
    assert.ok(summary.latest !== null);
  });

  await t.test('5. 3 AM Camera-Mic Whisper Commands (all actions + config)', async () => {
    // Enable night shift so escalate_backup and ack_shift exercise real shift state.
    await mon.api<NightShiftState>('/api/nursery/shift', 200, 'POST', {
      enabled: true,
      escalationSeconds: 30,
      caregivers: [
        { id: 'alex', name: 'Alex', channel: 'mac' },
        { id: 'sam', name: 'Sam', channel: 'pushover' },
      ],
      shifts: [
        { caregiverId: 'alex', startHour: 0, endHour: 12 },
        { caregiverId: 'sam', startHour: 12, endHour: 24 },
      ],
    });
    // Set autopilot cooldown to 0 so amber_light evaluation always acts.
    await mon.api('/api/nursery/autopilot', 200, 'POST', { enabled: true, deviceCooldownSeconds: 0 });

    const cfg = await mon.api<WhisperCommandEngineState>('/api/nursery/whisper/config', 200, 'POST', {
      enabled: true,
      requireWakeWord: true,
    });
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.requireWakeWord, true);

    // Without wake word -> not recognized.
    const rejected = await mon.api<{ result: WhisperCommandResult; executed: boolean }>(
      '/api/nursery/whisper/command',
      200,
      'POST',
      { transcript: 'pause alerts for 10 minutes' },
    );
    assert.equal(rejected.result.recognized, false);
    assert.equal(rejected.executed, false);

    // 1) pause_alerts
    const paused = await mon.api<{ result: WhisperCommandResult; executed: boolean }>(
      '/api/nursery/whisper/command',
      200,
      'POST',
      { transcript: 'Hey Cunea pause alerts for 20 minutes' },
    );
    assert.equal(paused.result.action, 'pause_alerts');
    assert.equal(paused.executed, true);
    const snapPaused = await mon.api<MonitorSnapshot>('/api/snapshot');
    assert.ok(snapPaused.nursery?.parentPausedUntil !== null);

    // 2) resume_alerts
    const resumed = await mon.api<{ result: WhisperCommandResult; executed: boolean }>(
      '/api/nursery/whisper/command',
      200,
      'POST',
      { transcript: 'Hey Cunea resume alerts' },
    );
    assert.equal(resumed.result.action, 'resume_alerts');
    assert.equal(resumed.executed, true);
    const snapResumed = await mon.api<MonitorSnapshot>('/api/snapshot');
    assert.equal(snapResumed.nursery?.parentPausedUntil, null);

    // 3) soothe_start & soothe_stop
    const sootheOn = await mon.api<{ result: WhisperCommandResult; executed: boolean }>(
      '/api/nursery/whisper/command',
      200,
      'POST',
      { transcript: 'Hey Cunea play brown noise' },
    );
    assert.equal(sootheOn.result.action, 'soothe_start');
    assert.equal(sootheOn.executed, true);

    const sootheOff = await mon.api<{ result: WhisperCommandResult; executed: boolean }>(
      '/api/nursery/whisper/command',
      200,
      'POST',
      { transcript: 'Hey Cunea stop sound' },
    );
    assert.equal(sootheOff.result.action, 'soothe_stop');
    assert.equal(sootheOff.executed, true);

    // 4) care_log
    const careCmd = await mon.api<{ result: WhisperCommandResult; executed: boolean }>(
      '/api/nursery/whisper/command',
      200,
      'POST',
      { transcript: 'Hey Cunea log 4 oz bottle' },
    );
    assert.equal(careCmd.result.action, 'care_log');
    assert.equal(careCmd.executed, true);
    const careList = await mon.api<{ entries: ParsedCareEvent[]; summary: CareDossierSummary }>('/api/nursery/care');
    assert.ok(careList.entries.some((e) => e.kind === 'feed' && e.amountOz === 4 && e.recordedBy === 'whisper'));

    // 5) amber_light
    const amber = await mon.api<{ result: WhisperCommandResult; executed: boolean }>(
      '/api/nursery/whisper/command',
      200,
      'POST',
      { transcript: 'Hey Cunea amber light on' },
    );
    assert.equal(amber.result.action, 'amber_light');
    assert.equal(amber.executed, true);
    const autoState = await mon.api<{ deviceState: AutopilotDeviceState }>('/api/nursery/autopilot');
    assert.equal(autoState.deviceState.lightMode, 'bedtime_amber');

    // 6) escalate_backup & ack_shift
    const esc = await mon.api<{ result: WhisperCommandResult; executed: boolean }>(
      '/api/nursery/whisper/command',
      200,
      'POST',
      { transcript: 'Hey Cunea wake backup' },
    );
    assert.equal(esc.result.action, 'escalate_backup');
    assert.equal(esc.executed, true);

    const ack = await mon.api<{ result: WhisperCommandResult; executed: boolean }>(
      '/api/nursery/whisper/command',
      200,
      'POST',
      { transcript: 'Hey Cunea I got it' },
    );
    assert.equal(ack.result.action, 'ack_shift');
    assert.equal(ack.executed, true);

    // Disable wake word and verify Wave4Panel { text } payload shape works too.
    await mon.api('/api/nursery/whisper/config', 200, 'POST', { requireWakeWord: false });
    const uiCmd = await mon.api<{ result: WhisperCommandResult; executed: boolean; reply: string }>(
      '/api/nursery/whisper/command',
      200,
      'POST',
      { text: 'Shush gently' },
    );
    assert.equal(uiCmd.result.action, 'soothe_start');
    assert.equal(uiCmd.executed, true);
    assert.ok(uiCmd.reply.length > 0);

    const whisperState = await mon.api<WhisperCommandEngineState & { recent: Array<{ transcript: string }> }>(
      '/api/nursery/whisper',
    );
    assert.ok(whisperState.historyCount >= 8);
    assert.ok(whisperState.recent.length > 0);
  });

  await t.test('6. Morning Recap visual night story (JSON, SVG, HTML + CSP headers)', async () => {
    // Also add a wet diaper so careTotals has both feeds and diapers.
    await mon.api('/api/nursery/care', 201, 'POST', { text: 'wet diaper' });

    const jsonRecap = await mon.api<MorningRecapCard & { previewUrl: string }>(
      `/api/nursery/morning-recap?cameraId=${cribCam.id}`,
    );
    assert.ok(jsonRecap.stats.totalSleepHours >= 4);
    assert.ok(jsonRecap.stats.feeds >= 1);
    assert.ok(jsonRecap.stats.totalOz >= 4);
    assert.ok(jsonRecap.stats.diapers >= 1);
    assert.ok(jsonRecap.stats.avgTempF !== null);
    assert.ok(jsonRecap.svg.startsWith('<svg'));
    assert.ok(jsonRecap.svg.includes('data:image/jpeg;base64,'));
    assert.ok(jsonRecap.previewUrl.includes('format=html'));

    const svgRes = await mon.rawFetch(`/api/nursery/morning-recap?cameraId=${cribCam.id}&format=svg`);
    assert.equal(svgRes.status, 200);
    assert.match(svgRes.headers.get('content-type') ?? '', /^image\/svg\+xml/i);
    assert.match(svgRes.headers.get('content-security-policy') ?? '', /default-src 'none'/);
    const svgText = await svgRes.text();
    assert.ok(svgText.startsWith('<svg'));

    const htmlRes = await mon.rawFetch(`/api/nursery/morning-recap?cameraId=${cribCam.id}&format=html`);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers.get('content-type') ?? '', /^text\/html/i);
    assert.match(htmlRes.headers.get('content-security-policy') ?? '', /default-src 'none'/);
    const htmlText = await htmlRes.text();
    assert.match(htmlText, /^<!DOCTYPE html>/i);
    assert.ok(htmlText.includes('<svg'));
  });

  await t.test('7. Zero-Cloud CRDT Family Sync (auto-mirroring + delta + merge + E2EE)', async () => {
    // Add a smart zone to verify smart_zones collection mirroring as well.
    await mon.api('/api/nursery/zones', 201, 'POST', {
      cameraId: cribCam.id,
      name: 'Crib Safe Zone',
      kind: 'keep_in',
      points: [
        { x: 0.2, y: 0.2 },
        { x: 0.8, y: 0.2 },
        { x: 0.8, y: 0.8 },
        { x: 0.2, y: 0.8 },
      ],
    });

    const status = await mon.api<CrdtSyncSummary & { peers: string[]; peerCount: number }>('/api/sync/status');
    assert.ok(status.nodeId.length > 0);
    assert.ok(status.collections.care_log >= 2);
    assert.ok(status.collections.night_shift >= 1);
    assert.ok(status.collections.smart_zones >= 1);
    assert.ok(status.collections.calibrations >= 1);
    assert.ok(status.collections.cry_profile >= 2);

    // Fetch full delta since empty clock, then verify incremental delta is empty.
    const fullDelta = await mon.api<CrdtDeltaPacket>('/api/sync/delta', 200, 'POST', { clock: {} });
    assert.equal(fullDelta.fromNodeId, status.nodeId);
    assert.ok(fullDelta.operations.length >= 7);

    const emptyDelta = await mon.api<CrdtDeltaPacket>('/api/sync/delta', 200, 'POST', { clock: fullDelta.clock });
    assert.equal(emptyDelta.operations.length, 0);

    // Create a peer ledger, seal/open delta over E2EE, and merge remote peer write into monitor.
    const peerDir = await mkdtemp(join(tmpdir(), 'wave4-crdt-peer-'));
    t.after(() => rm(peerDir, { recursive: true, force: true }));
    const peerLedger = CrdtSyncLedger.open(peerDir, { nodeId: 'partner-phone-01' });
    peerLedger.mergeDelta(fullDelta);
    peerLedger.put('care_log', 'remote-feed-1', { id: 'remote-feed-1', kind: 'feed', amountOz: 5 });

    const outboundDelta = peerLedger.getDeltaSince(fullDelta.clock);
    const { rawPublic, privateKey } = generateX25519Keypair();
    const sealed = sealSyncDelta(outboundDelta, rawPublic);
    const opened = openSyncDelta(sealed, privateKey);

    const merged = await mon.api<CrdtMergeResult>('/api/sync/merge', 200, 'POST', opened);
    assert.equal(merged.applied, 1);

    const afterMerge = await mon.api<CrdtSyncSummary & { peers: string[]; peerCount: number }>('/api/sync/status');
    assert.ok(afterMerge.peersSeen.includes('partner-phone-01'));
    assert.ok(afterMerge.peers.includes('partner-phone-01'));
    assert.equal(afterMerge.peerCount, 1);
  });

  await t.test('8. Rejects unauthenticated Wave-4 write requests with 403', async () => {
    for (const path of [
      '/api/camera/smart-location/scan',
      '/api/camera/smart-location/apply',
      '/api/nursery/rppg/sample',
      '/api/nursery/sonar',
      '/api/nursery/ear-safety/calibrate',
      '/api/nursery/safety-guardian',
      '/api/nursery/cry-biometrics/analyze',
      '/api/nursery/cry-biometrics/feedback',
      '/api/nursery/whisper/config',
      '/api/nursery/whisper/command',
      '/api/sync/delta',
      '/api/sync/merge',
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

test('POST /api/camera/smart-location/scan returns 400 when no camera image is available', { timeout: 20_000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'wave4-no-image-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const mon = await startMonitor(t, home);

  const missing = await mon.api<{ error: string }>(
    '/api/camera/smart-location/scan',
    400,
    'POST',
    {},
  );
  assert.match(missing.error, /no camera image|jpegBase64|lumaBase64/i);
  await mon.stop();
});
