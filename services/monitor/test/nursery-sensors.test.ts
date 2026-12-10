import assert from 'node:assert/strict';
import test from 'node:test';
import { ClimateTracker, classifyNurseryAudio } from '../src/nursery-sensors.ts';
import type { NurseryAudioKind, NurseryClimateReading } from '../src/nursery-sensors.ts';

const SAMPLE_RATE = 16_000;

function near(actual: number | undefined, expected: number): void {
  assert.ok(actual !== undefined && Math.abs(actual - expected) < 1e-9, `${actual} differs from ${expected}`);
}

test('climate readings normalize temperature in either direction and accept partial readings', () => {
  const tracker = new ClimateTracker();
  assert.equal(tracker.latest(), null);
  const celsius = tracker.update({ tempC: 21, humidityPct: 45, source: 'local sensor' });
  near(celsius.tempF, 69.8);
  assert.deepEqual(tracker.latest(), celsius);
  assert.equal(celsius.source, 'local sensor');
  assert.equal(celsius.humidityPct, 45);
  near(tracker.update({ tempF: 72 }).tempC, 22 + 2 / 9);
  const humidity = tracker.update({ humidityPct: 40 });
  assert.equal(humidity.tempC, undefined);
  assert.equal(humidity.comfort, 'ideal');
});

test('climate comfort uses inclusive temperature and humidity targets', () => {
  const tracker = new ClimateTracker();
  for (const [reading, comfort, label] of [
    [{ tempC: 20, humidityPct: 30 }, 'ideal', 'Comfortable'],
    [{ tempF: 72, humidityPct: 60 }, 'ideal', 'Comfortable'],
    [{ tempF: 67.9 }, 'cool', 'A bit cool'],
    [{ tempF: 72.1, humidityPct: 20 }, 'warm', 'A bit warm'],
    [{ tempC: 22, humidityPct: 61 }, 'humid', 'A bit humid'],
    [{ tempC: 21, humidityPct: 29 }, 'dry', 'A bit dry'],
  ] as const) {
    const status = tracker.update(reading);
    assert.equal(status.comfort, comfort);
    assert.equal(status.label, label);
  }
});

test('climate validation leaves the most recent valid reading intact', () => {
  const tracker = new ClimateTracker();
  const first = tracker.update({ tempC: -10, humidityPct: 0 });
  assert.equal(first.tempF, 14);
  const last = tracker.update({ tempF: 122, humidityPct: 100 });
  assert.equal(last.tempC, 50);
  for (const invalid of [
    {}, { tempC: -10.1 }, { tempF: 123 }, { tempF: Infinity }, { tempC: NaN },
    { humidityPct: -1 }, { humidityPct: 101 }, { humidityPct: NaN }, { tempF: 70, tempC: 10 },
    { tempC: 20, recordedAt: 'no date' },
  ] satisfies NurseryClimateReading[]) {
    assert.throws(() => tracker.update(invalid));
  }
  assert.deepEqual(tracker.latest(), last);
});

test('climate staleness changes after 15 minutes and old readings cannot override newer data', (t) => {
  const now = Date.parse('2026-01-01T00:00:00.000Z');
  t.mock.timers.enable({ apis: ['Date'], now });
  const tracker = new ClimateTracker();
  const current = tracker.update({ tempC: 20 });
  assert.equal(current.recordedAt, new Date(now).toISOString());
  const delayed = tracker.update({ tempC: 30, recordedAt: new Date(now - 16 * 60_000).toISOString() });
  assert.equal(delayed.stale, true);
  assert.deepEqual(tracker.latest(), current);
  t.mock.timers.tick(15 * 60_000);
  assert.equal(tracker.latest()?.stale, false);
  t.mock.timers.tick(1);
  assert.equal(tracker.latest()?.stale, true);
});

function pcm(seconds: number, signal: (t: number) => number, sampleRate = SAMPLE_RATE): Buffer {
  const samples = Math.round(seconds * sampleRate);
  const buffer = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    buffer.writeInt16LE(Math.round(32_767 * Math.max(-1, Math.min(1, signal(i / sampleRate)))), i * 2);
  }
  return buffer;
}

function tone(t: number, hz: number): number {
  return Math.sin(2 * Math.PI * hz * t);
}

function noise(): () => number {
  let seed = 74;
  return () => {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
    return seed / 2 ** 31 - 1;
  };
}

function expectAudio(buffer: Buffer, kind: NurseryAudioKind, shouldAlert: boolean, sampleRate?: number): void {
  const result = classifyNurseryAudio(buffer, sampleRate);
  assert.equal(result.kind, kind);
  assert.equal(result.shouldAlert, shouldAlert);
  assert.ok(result.confidence >= 0 && result.confidence <= 1);
}

test('quiet, DC offset and steady white noise suppress alerts', () => {
  expectAudio(Buffer.alloc(0), 'quiet', false);
  expectAudio(Buffer.alloc(3), 'quiet', false);
  expectAudio(pcm(0.5, () => 0), 'quiet', false);
  expectAudio(pcm(0.5, () => 0.4), 'quiet', false);
  const white = noise();
  expectAudio(pcm(1, () => 0.25 * white()), 'white_noise', false);
  const faint = noise();
  expectAudio(pcm(1, () => 0.001 * faint()), 'quiet', false);
});

test('sustained 800 Hz cry alerts while 120 Hz rumble is suppressed', () => {
  expectAudio(pcm(0.9, (t) => 0.38 * tone(t, 800)), 'baby_cry', true);
  const background = noise();
  expectAudio(pcm(1, (t) => (0.2 + 0.14 * tone(t, 4)) * tone(t, 800) + 0.025 * background()), 'baby_cry', true);
  expectAudio(pcm(0.8, (t) => 0.4 * tone(t, 120) + 0.06 * tone(t, 240)), 'outside_rumble', false);
  expectAudio(pcm(0.8, (t) => 0.4 * tone(t, 120), 8_000), 'outside_rumble', false, 8_000);
});

test('a single short door bang is suppressed while a sharp cough burst alerts', () => {
  const bangNoise = noise();
  expectAudio(pcm(0.7, (t) => {
    const local = t - 0.265;
    return local >= 0 && local < 0.035 ? 0.85 * Math.exp(-local * 80) * bangNoise() : 0;
  }), 'brief_bang', false);

  const coughNoise = noise();
  expectAudio(pcm(0.7, (t) => {
    const local = t - 0.28;
    if (local < 0 || local >= 0.14) return 0;
    const envelope = Math.min(1, local / 0.008) * Math.exp(-local * 10);
    return envelope * (0.45 * coughNoise() + 0.27 * tone(t, 1_300));
  }), 'cough_or_gag', true);
});

test('audio handles cropped or unaligned PCM and rejects invalid sample rates', () => {
  const cry = pcm(0.4, (t) => 0.3 * tone(t, 800), 24_000);
  const unaligned = Buffer.concat([Buffer.from([255]), cry, Buffer.from([255])]).subarray(1);
  expectAudio(unaligned, 'baby_cry', true, 24_000);
  for (const rate of [0, -1, 16_000.5, Infinity, NaN]) {
    assert.throws(() => classifyNurseryAudio(cry, rate), /sample rate/);
  }
});
