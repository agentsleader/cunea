import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { AudioMonitor, CryDetector, SOUND_ALERT_MESSAGE } from '../src/audio-monitor.ts';
import type { AudioMonitorOptions, SoundAlert, SoundLevel } from '../src/audio-monitor.ts';

const quiet = new Int16Array(4);
const loud = Int16Array.of(8192, -8192);
const loudDb = 20 * Math.log10(0.25);
const silence = { level: 0, db: -60, loud: false };
const rtspUrl = 'rtsp://127.0.0.1:8554/crib';

test('RMS and dBFS work for signed samples and unaligned little-endian buffers', () => {
  const detector = new CryDetector();
  assert.deepEqual(detector.getLevel(), silence);
  detector.process(Int16Array.of(16_384, -16_384, 0, 0), 0);
  const expected = Math.sqrt(0.125);
  assert.deepEqual(detector.getLevel(), { level: expected, db: 20 * Math.log10(expected), loud: true });

  detector.process(Buffer.from([0xff, 0x00, 0x80, 0xff]).subarray(1, 3), 100);
  assert.deepEqual(detector.getLevel(), { level: 1, db: 0, loud: true });
  detector.process(Buffer.alloc(0), 150);
  assert.equal(detector.getLevel().db, 0);
  detector.process(Int16Array.of(1, -1), 200);
  assert.deepEqual(detector.getLevel(), { level: 1 / 32_768, db: -60, loud: false });
  detector.process(quiet, 300);
  assert.deepEqual(detector.getLevel(), silence);
});

test('short loud spikes do not accumulate toward the default sustain period', () => {
  const detector = new CryDetector();
  for (let start = 0; start < 5_000; start += 500) {
    assert.equal(detector.process(loud, start), undefined);
    assert.equal(detector.getLevel().loud, true);
    assert.equal(detector.process(quiet, start + 100), undefined);
    assert.equal(detector.getLevel().loud, false);
  }
});

test('sustained sound alerts once, even past cooldown, until the full quiet interval', () => {
  const detector = new CryDetector();
  assert.equal(detector.process(loud, 0), undefined);
  assert.equal(detector.process(loud, 2_499), undefined);
  assert.deepEqual(detector.process(loud, 2_500), { db: loudDb, durationMs: 2_500 });
  assert.equal(detector.process(loud, 32_500), undefined);

  detector.process(quiet, 33_000);
  assert.equal(detector.process(loud, 34_499), undefined);
  assert.equal(detector.process(loud, 36_999), undefined);

  detector.process(quiet, 37_000);
  assert.equal(detector.process(loud, 38_500), undefined);
  assert.deepEqual(detector.process(loud, 41_000), { db: loudDb, durationMs: 2_500 });
});

test('default cooldown suppresses a distinct episode and expires at its boundary', () => {
  const detector = new CryDetector();
  detector.process(loud, 0);
  assert.ok(detector.process(loud, 2_500));
  detector.process(quiet, 3_000);

  detector.process(loud, 5_000);
  assert.equal(detector.process(loud, 7_500), undefined);
  assert.equal(detector.process(loud, 32_499), undefined);
  assert.deepEqual(detector.process(loud, 32_500), { db: loudDb, durationMs: 27_500 });
});

test('configuration overrides threshold and timing and reset clears the episode and meter', () => {
  const detector = new CryDetector({ thresholdDb: -40, sustainMs: 200, releaseMs: 100, cooldownMs: 0 });
  const soft = Int16Array.of(512);
  assert.equal(detector.process(soft, 0), undefined);
  assert.deepEqual(detector.process(soft, 200), { db: 20 * Math.log10(1 / 64), durationMs: 200 });
  detector.process(quiet, 250);
  assert.equal(detector.process(soft, 350), undefined);
  assert.ok(detector.process(soft, 550));
  detector.reset();
  assert.deepEqual(detector.getLevel(), silence);
  assert.equal(detector.process(soft, 600), undefined);
  assert.ok(detector.process(soft, 800));

  const sensitive = new CryDetector({ thresholdDb: -60, sustainMs: 0 });
  assert.equal(sensitive.process(quiet, 0), undefined);
  assert.deepEqual(sensitive.getLevel(), silence);
});

test('a disabled detector suppresses measurement and alerts', () => {
  const detector = new CryDetector({ enabled: false, sustainMs: 0 });
  assert.equal(detector.process(loud, 0), undefined);
  detector.reset();
  assert.equal(detector.process(loud, 32_000), undefined);
  assert.deepEqual(detector.getLevel(), silence);
});

class FakeFfmpeg extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly signals: NodeJS.Signals[] = [];

  kill(signal: NodeJS.Signals): boolean {
    this.signals.push(signal);
    return true;
  }

  close(): void {
    this.stdout.destroy();
    this.emit('close');
  }
}

function stubFfmpeg(t: TestContext) {
  const children: FakeFfmpeg[] = [];
  const spawn = t.mock.fn((_file: string, _args: string[], _options: unknown) => {
    const child = new FakeFfmpeg();
    children.push(child);
    return child;
  });
  return { children, spawn };
}

function setupMonitor(t: TestContext, options: Partial<AudioMonitorOptions> = {}) {
  const ffmpeg = stubFfmpeg(t);
  const monitor = new AudioMonitor({ rtspUrl, spawn: ffmpeg.spawn, ...options });
  t.after(() => {
    monitor.dispose();
    for (const child of ffmpeg.children) child.close();
  });
  return { monitor, ...ffmpeg };
}

function pcmFrames(count: number, sample = 8192): Buffer {
  const bytes = Buffer.alloc(2);
  bytes.writeInt16LE(sample);
  return Buffer.alloc(count * 3_200, bytes);
}

test('monitor accepts only explicit loopback RTSP endpoints', (t) => {
  const { spawn } = stubFfmpeg(t);
  for (const url of [
    'rtsp://camera.local:8554/crib', 'rtsp://127.0.0.2:8554/crib', 'rtsp://localhost:8554/crib',
    'http://127.0.0.1:8554/crib', 'rtsp://127.0.0.1/crib', 'rtsp://127.0.0.1:0/crib',
    'rtsp://127.0.0.1:8554@camera.local/crib', 'rtsp://user@127.0.0.1:8554/crib',
  ]) {
    assert.throws(() => new AudioMonitor({ rtspUrl: url, spawn }), /requires a loopback RTSP URL/);
  }
  assert.equal(spawn.mock.callCount(), 0);
});

test('monitor spawns audio-only FFmpeg and disposes it immediately and idempotently', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const exitListeners = process.listenerCount('exit');
  const { monitor, children, spawn } = setupMonitor(t);
  assert.deepEqual(spawn.mock.calls[0].arguments, ['ffmpeg', [
    '-hide_banner', '-nostdin', '-nostats', '-rtsp_transport', 'tcp', '-timeout', '15000000',
    '-allowed_media_types', 'audio', '-i', rtspUrl,
    '-vn', '-sn', '-dn', '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1',
  ], { stdio: ['ignore', 'pipe', 'ignore'] }]);
  assert.equal(process.listenerCount('exit'), exitListeners + 1);
  monitor.dispose();
  monitor.dispose();
  assert.deepEqual(children[0].signals, ['SIGKILL']);
  assert.equal(children[0].stdout.destroyed, true);
  children[0].close();
  assert.equal(process.listenerCount('exit'), exitListeners);
  monitor.resume();
  t.mock.timers.tick(60_000);
  assert.equal(spawn.mock.callCount(), 1);
});

test('monitor detects buffered PCM across odd byte boundaries and throttles level callbacks', (t) => {
  let now = 500;
  t.mock.method(performance, 'now', () => now);
  const levels: SoundLevel[] = [];
  const alerts: SoundAlert[] = [];
  const { children, monitor } = setupMonitor(t, {
    sustainMs: 200, onLevel: (level) => levels.push(level), onSoundAlert: (event) => alerts.push(event),
  });
  const pcm = pcmFrames(3);
  children[0].stdout.write(pcm.subarray(0, 3));
  assert.deepEqual(levels, []);
  children[0].stdout.write(pcm.subarray(3));
  assert.deepEqual(levels, [{ level: 0.25, db: loudDb, loud: true }]);
  assert.equal(alerts.length, 1);
  const [alert] = alerts;
  assert.equal(alert.message, 'Possible crying or loud sound in nursery. Check live view.');
  assert.equal(alert.message, SOUND_ALERT_MESSAGE);
  assert.equal(alert.db, loudDb);
  assert.equal(alert.durationMs, 200);
  assert.match(alert.id, /^[0-9a-f-]{36}$/);
  assert.equal(new Date(alert.detectedAt).toISOString(), alert.detectedAt);

  now = 699;
  children[0].stdout.write(pcmFrames(1, 0));
  assert.equal(levels.length, 1);
  assert.deepEqual(monitor.getLevel(), silence);
  now = 700;
  children[0].stdout.write(pcmFrames(1, 0));
  assert.deepEqual(levels[1], silence);
  assert.equal(alerts.length, 1);
});

test('a stream gap breaks sustained sound even when the child stays open', (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const onSoundAlert = t.mock.fn();
  const { children } = setupMonitor(t, { sustainMs: 200, onSoundAlert });
  children[0].stdout.write(pcmFrames(2));
  now = 1_500;
  children[0].stdout.write(pcmFrames(2));
  assert.equal(onSoundAlert.mock.callCount(), 0);
  now = 1_700;
  children[0].stdout.write(pcmFrames(1));
  assert.equal(onSoundAlert.mock.callCount(), 1);
});

test('pause discards pending sound and resume waits for the previous process to close', (t) => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const onSoundAlert = t.mock.fn();
  const onLevel = t.mock.fn();
  const { monitor, children, spawn } = setupMonitor(t, { sustainMs: 200, onLevel, onSoundAlert });
  children[0].stdout.write(pcmFrames(2));
  monitor.pause();
  monitor.pause();
  assert.deepEqual(monitor.getLevel(), silence);
  assert.deepEqual(children[0].signals, ['SIGKILL']);
  assert.equal(children[0].stdout.destroyed, true);
  now = 500;
  children[0].stdout.emit('data', pcmFrames(3));
  assert.equal(onLevel.mock.callCount(), 1);
  assert.equal(onSoundAlert.mock.callCount(), 0);
  monitor.resume();
  assert.equal(spawn.mock.callCount(), 1);
  children[0].close();
  assert.equal(spawn.mock.callCount(), 2);
  children[1].stdout.write(pcmFrames(2));
  assert.equal(onSoundAlert.mock.callCount(), 0);
  now = 700;
  children[1].stdout.write(pcmFrames(1));
  assert.equal(onSoundAlert.mock.callCount(), 1);

  monitor.pause();
  children[1].close();
  monitor.resume();
  now = 1_000;
  children[2].stdout.write(pcmFrames(3));
  assert.equal(onSoundAlert.mock.callCount(), 1);
});

test('disabled monitor never starts a child or publishes meter or alert callbacks', (t) => {
  const onSoundAlert = t.mock.fn();
  const onLevel = t.mock.fn();
  const { monitor, spawn } = setupMonitor(t, { enabled: false, onLevel, onSoundAlert });
  monitor.pause();
  monitor.resume();
  assert.deepEqual(monitor.getLevel(), silence);
  assert.equal(spawn.mock.callCount(), 0);
  assert.equal(onLevel.mock.callCount(), 0);
  assert.equal(onSoundAlert.mock.callCount(), 0);
});

test('failed FFmpeg attempts back off and pause cancels a scheduled retry', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { monitor, children, spawn } = setupMonitor(t);
  children[0].emit('error', new Error('FFmpeg unavailable'));
  children[0].close();
  t.mock.timers.tick(999);
  assert.equal(spawn.mock.callCount(), 1);
  t.mock.timers.tick(1);
  assert.equal(spawn.mock.callCount(), 2);

  children[1].close();
  t.mock.timers.tick(1_999);
  assert.equal(spawn.mock.callCount(), 2);
  t.mock.timers.tick(1);
  assert.equal(spawn.mock.callCount(), 3);

  children[2].close();
  monitor.pause();
  t.mock.timers.tick(60_000);
  assert.equal(spawn.mock.callCount(), 3);
  monitor.resume();
  assert.equal(spawn.mock.callCount(), 4);
});
