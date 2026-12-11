import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BreathingAnalyzer, BreathingMonitor } from '../src/breathing.ts';
import type { BreathingReading } from '../src/breathing.ts';

const width = 80;
const height = 45;
const fps = 5;
const roi = { x: 0.25, y: 0.2, w: 0.5, h: 0.6 };
const format = { width, height, fps };
const rtspUrl = 'rtsp://127.0.0.1:8554/crib';

function sequence(frequency: number, { noise = false, outside = false, amplitude = 4, sampleRate = fps } = {}) {
  let seed = 123_456;
  return (index: number) => {
    const frame = Buffer.alloc(width * height, 112);
    if (noise) {
      for (let i = 0; i < frame.length; i++) {
        seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
        frame[i] += (seed >>> 29) - 4;
      }
    }
    const signal = amplitude * Math.sin(2 * Math.PI * frequency * index / sampleRate);
    for (let y = 16; y < 22; y++) {
      for (let x = 30; x < 40; x++) {
        frame[y * width + (outside ? x - 20 : x)] += Math.floor(signal + ((x + 3 * y) % 16) / 16);
      }
    }
    return frame;
  };
}

function feed(analyzer: BreathingAnalyzer, makeFrame: (index: number) => Uint8Array, count = 120): BreathingReading {
  for (let index = 0; index < count; index++) analyzer.pushFrame(makeFrame(index));
  return analyzer.getReading();
}

function assertRate(reading: BreathingReading, expected: number): void {
  assert.equal(reading.state, 'steady', JSON.stringify(reading));
  assert.ok(reading.breathsPerMinute !== null && Math.abs(reading.breathsPerMinute - expected) <= 2,
    `Expected about ${expected} bpm, got ${reading.breathsPerMinute}`);
  assert.equal(reading.breathsPerMinute, Number(reading.breathsPerMinute.toFixed(1)));
  assert.ok(reading.confidence > 0.6 && reading.confidence <= 1);
  assert.equal(reading.wellnessOnly, true);
  assert.equal(reading.reason, undefined);
}

test('a sub-gray-level 30 bpm signal leaves calibration and survives ring rollover', () => {
  const analyzer = new BreathingAnalyzer({ ...format, cribRoi: roi });
  const frame = sequence(0.5, { amplitude: 0.4 });
  const initialTimestamp = 1_700_000_000_000;
  for (let i = 0; i < 39; i++) {
    const reading = analyzer.pushFrame(frame(i), initialTimestamp + i * 200);
    assert.equal(reading.state, 'calibrating');
    assert.equal(reading.breathsPerMinute, null);
    assert.ok(reading.reason);
  }
  assertRate(analyzer.pushFrame(frame(39), initialTimestamp + 39 * 200), 30);
  for (let i = 40; i < 120; i++) analyzer.pushFrame(frame(i), initialTimestamp + i * 200);
  const reading = analyzer.getReading();
  assertRate(reading, 30);
  assert.equal(reading.sampleCount, 80);
  assert.equal(reading.windowSeconds, 16);
  assert.equal(reading.updatedAt, new Date(initialTimestamp + 119 * 200).toISOString());
  analyzer.reset();
  assert.equal(analyzer.getReading().state, 'calibrating');
  assert.equal(analyzer.getReading().sampleCount, 0);
});

test('a 54 bpm signal remains visible with deterministic sensor noise', () => {
  const analyzer = new BreathingAnalyzer({ width, height });
  assertRate(feed(analyzer, sequence(0.9, { noise: true, amplitude: 2 })), 54);
});

test('rates at the respiratory band edges are measured at the supported fps limits', () => {
  for (const sampleRate of [3, 10]) {
    for (const frequency of [0.30, 1.20]) {
      const analyzer = new BreathingAnalyzer({ width, height, fps: sampleRate, cribRoi: roi, windowSeconds: 8 });
      assertRate(feed(analyzer, sequence(frequency, { sampleRate }), 12 * sampleRate), 60 * frequency);
    }
  }
});

test('static frames stay uncertain and a source that freezes loses its previous rate', () => {
  const analyzer = new BreathingAnalyzer({ ...format, cribRoi: roi });
  const frozen = Buffer.alloc(width * height, 112);
  let reading = feed(analyzer, () => frozen);
  assert.equal(reading.state, 'paused_or_uncertain');
  assert.equal(reading.breathsPerMinute, null);
  assert.ok(reading.reason);
  assertRate(feed(analyzer, sequence(0.5)), 30);
  reading = feed(analyzer, () => frozen, 11);
  assert.equal(reading.state, 'paused_or_uncertain');
  assert.equal(reading.breathsPerMinute, null);
  assert.equal(analyzer.pushFrame(sequence(0.5)(1)).state, 'calibrating');
});

test('slow drift and fan flicker at the default sample rate do not produce any steady readings', () => {
  for (const frequency of [0.10, 2.20]) {
    const analyzer = new BreathingAnalyzer({ ...format, cribRoi: roi });
    const frame = sequence(frequency);
    for (let i = 0; i < 120; i++) {
      const reading = analyzer.pushFrame(frame(i));
      assert.notEqual(reading.state, 'steady', `${frequency} Hz, frame ${i}`);
      assert.equal(reading.breathsPerMinute, null);
    }
    assert.equal(analyzer.getReading().state, 'paused_or_uncertain');
  }
});

test('gross movement clears a steady rate and requires a new quiet window', () => {
  const analyzer = new BreathingAnalyzer({ ...format, cribRoi: roi });
  const breath = sequence(0.5);
  assertRate(feed(analyzer, breath), 30);
  const burst = Buffer.alloc(width * height, 200);
  const reading = analyzer.pushFrame(burst);
  assert.equal(reading.state, 'motion');
  assert.equal(reading.breathsPerMinute, null);
  assert.ok(reading.reason);
  assert.equal(analyzer.pushFrame(breath(0)).state, 'motion');
  assert.equal(feed(analyzer, (i) => breath(i + 1), 10).state, 'calibrating');
  assertRate(feed(analyzer, (i) => breath(i + 11)), 30);
});

test('only pixels inside the crib ROI can affect the reading', () => {
  const analyzer = new BreathingAnalyzer({ ...format, cribRoi: roi });
  const outside = sequence(0.5, { outside: true, amplitude: 60 });
  const reading = feed(analyzer, outside);
  assert.equal(reading.state, 'paused_or_uncertain');
  assert.equal(reading.breathsPerMinute, null);
  const inside = sequence(0.5);
  assertRate(feed(analyzer, (i) => {
    const frame = outside(i);
    const source = inside(i);
    for (let y = 9; y < 36; y++) frame.set(source.subarray(y * width + 20, y * width + 60), y * width + 20);
    return frame;
  }), 30);
});

test('conflicting equally strong rates in different patches remain uncertain', () => {
  const analyzer = new BreathingAnalyzer({ ...format, cribRoi: roi });
  const first = sequence(0.5);
  const second = sequence(0.9);
  const reading = feed(analyzer, (i) => {
    const frame = first(i);
    const other = second(i);
    for (let y = 16; y < 22; y++) frame.set(other.subarray(y * width + 30, y * width + 40), y * width + 40);
    return frame;
  });
  assert.equal(reading.state, 'paused_or_uncertain');
  assert.equal(reading.breathsPerMinute, null);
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

function setupMonitor(t: TestContext) {
  const children: FakeFfmpeg[] = [];
  const readings: BreathingReading[] = [];
  const spawnImpl = t.mock.fn((_file: string, _args: string[]) => {
    const child = new FakeFfmpeg();
    children.push(child);
    return child;
  });
  const monitor = new BreathingMonitor({ ...format, rtspUrl, enabled: true, cribRoi: roi, spawnImpl,
    onReading: (reading) => readings.push(reading) });
  t.after(() => {
    monitor.dispose();
    for (const child of children) child.close();
  });
  return { monitor, children, readings, spawnImpl };
}

test('live monitor enforces explicit loopback RTSP endpoints', (t) => {
  const spawnImpl = t.mock.fn(() => new FakeFfmpeg());
  for (const address of [
    'rtsp://camera.local:8554/crib', 'rtsp://192.168.1.5:8554/crib', 'rtsp://127.0.0.2:8554/crib',
    'rtsp://localhost.evil.test:8554/crib', 'rtsp://[::ffff:127.0.0.1]:8554/crib',
    'http://127.0.0.1:8554/crib', 'rtsp://127.0.0.1/crib', 'rtsp://127.0.0.1:0/crib',
    'rtsp://user@127.0.0.1:8554/crib', 'rtsp://127.0.0.1:8554@camera.local/crib',
  ]) {
    assert.throws(() => new BreathingMonitor({ rtspUrl: address, enabled: true, spawnImpl, onReading: () => {} }),
      /requires a loopback RTSP URL/);
  }
  for (const host of ['127.0.0.1', 'localhost', '[::1]']) {
    const monitor = new BreathingMonitor({ rtspUrl: `rtsp://${host}:8554/crib`, enabled: false, spawnImpl, onReading: () => {} });
    monitor.resume();
    monitor.dispose();
  }
  assert.equal(spawnImpl.mock.callCount(), 0);
});

test('live monitor reassembles raw frames, coalesces callbacks and disposes idempotently', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const exitListeners = process.listenerCount('exit');
  const { monitor, children, readings, spawnImpl } = setupMonitor(t);
  const [child] = children;
  const [file, args] = spawnImpl.mock.calls[0].arguments;
  assert.equal(file, 'ffmpeg');
  assert.ok(args.includes(rtspUrl));
  assert.ok(args.includes('fps=5,scale=80:45:flags=area,format=gray'));

  const frame = sequence(0.5);
  const bytes = Buffer.concat(Array.from({ length: 120 }, (_, i) => frame(i)));
  const frameBytes = width * height;
  child.stdout.write(bytes.subarray(0, frameBytes - 1));
  assert.equal(readings.length, 0);
  child.stdout.write(bytes.subarray(frameBytes - 1, frameBytes + 13));
  assert.equal(readings.length, 1);
  assert.equal(readings[0].sampleCount, 1);
  for (let offset = frameBytes + 13; offset < bytes.length; offset += 10_009) {
    child.stdout.write(bytes.subarray(offset, offset + 10_009));
  }
  now = 999;
  t.mock.timers.tick(999);
  assert.equal(readings.length, 1);
  now = 1_000;
  t.mock.timers.tick(1);
  assert.equal(readings.length, 2);
  assertRate(readings[1], 30);

  child.stdout.write(frame(120));
  monitor.dispose();
  monitor.dispose();
  child.close();
  monitor.resume();
  t.mock.timers.tick(60_000);
  assert.equal(readings.length, 2);
  assert.equal(spawnImpl.mock.callCount(), 1);
  assert.deepEqual(child.signals, ['SIGKILL']);
  assert.equal(child.stdout.destroyed, true);
  assert.equal(process.listenerCount('exit'), exitListeners);
});

test('live pause waits for the old process and ROI changes reset the analyzer', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const { monitor, children, readings, spawnImpl } = setupMonitor(t);
  const frame = sequence(0.5);
  children[0].stdout.write(Buffer.concat(Array.from({ length: 80 }, (_, i) => frame(i))));
  assertRate(readings[0], 30);
  monitor.setCribRoi({ ...roi, x: 0.5 });
  const bytes = Buffer.concat(Array.from({ length: 80 }, (_, i) => frame(i)));
  children[0].stdout.write(bytes);
  now = 1_000;
  t.mock.timers.tick(1_000);
  assert.equal(readings[1].state, 'paused_or_uncertain');

  monitor.pause();
  monitor.resume();
  assert.equal(spawnImpl.mock.callCount(), 1);
  children[0].close();
  assert.equal(spawnImpl.mock.callCount(), 2);
  now = 2_000;
  children[1].stdout.write(frame(0));
  assert.equal(readings[2].state, 'calibrating');
  assert.equal(readings[2].sampleCount, 1);
});

test('live FFmpeg failures back off and disposal cancels pending retries', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { monitor, children, readings, spawnImpl } = setupMonitor(t);
  children[0].emit('error', new Error('FFmpeg unavailable'));
  children[0].close();
  assert.equal(readings[0].state, 'paused_or_uncertain');
  t.mock.timers.tick(999);
  assert.equal(spawnImpl.mock.callCount(), 1);
  t.mock.timers.tick(1);
  assert.equal(spawnImpl.mock.callCount(), 2);
  children[1].close();
  t.mock.timers.tick(1_999);
  assert.equal(spawnImpl.mock.callCount(), 2);
  t.mock.timers.tick(1);
  assert.equal(spawnImpl.mock.callCount(), 3);
  children[2].close();
  monitor.dispose();
  t.mock.timers.tick(60_000);
  assert.equal(spawnImpl.mock.callCount(), 3);
});

test('a stalled live stream clears its previous estimate and recalibrates when frames return', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const { children, readings } = setupMonitor(t);
  const frame = sequence(0.5);
  children[0].stdout.write(Buffer.concat(Array.from({ length: 80 }, (_, i) => frame(i))));
  assertRate(readings[0], 30);

  now = 3_000;
  t.mock.timers.tick(3_000);
  assert.equal(readings[1].state, 'paused_or_uncertain');
  assert.equal(readings[1].breathsPerMinute, null);
  now = 4_000;
  children[0].stdout.write(frame(80));
  assert.equal(readings[2].state, 'calibrating');
  assert.equal(readings[2].sampleCount, 1);
});

test('offline CLI reports about 36 bpm in both JSON and its human summary', () => {
  const cli = fileURLToPath(new URL('../src/breathing-cli.ts', import.meta.url));
  const result = spawnSync(process.execPath, [cli, '--simulated', '--bpm', '36'], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  const reading = JSON.parse(result.stdout) as BreathingReading & { mode: string };
  assert.equal(reading.mode, 'simulated');
  assertRate(reading, 36);
  assert.match(result.stderr, /steady.*36(?:\.\d)? breaths\/min.*confidence/);
});
