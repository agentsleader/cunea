import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  RppgPulseMonitor,
  extractMeanRgbFromRgba,
  type RppgAlgorithm,
} from '../src/rppg-pulse.ts';
import {
  DEFAULT_END_FREQ_HZ,
  DEFAULT_SONAR_SAMPLE_RATE,
  DEFAULT_START_FREQ_HZ,
  SPEED_OF_SOUND_MPS,
  UltrasonicSonarProcessor,
  generateFmcwChirp,
  type SonarConfig,
} from '../src/ultrasonic-sonar.ts';

function createPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function gaussianNoise(rand: () => number): number {
  const u1 = Math.max(1e-12, rand());
  const u2 = rand();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

function simulateDelayedChirpEcho(
  out: Float32Array,
  config: SonarConfig,
  rangeMeters: number,
  attenuation: number,
): void {
  const { sampleRate, startFreqHz, endFreqHz, chirpSamples, amplitude } = config;
  const durationSec = chirpSamples / sampleRate;
  const slope = (endFreqHz - startFreqHz) / durationSec;
  const delaySec = (2 * rangeMeters) / SPEED_OF_SOUND_MPS;
  const maxIdx = chirpSamples - 1;
  const edge = 0.5 * 0.1 * maxIdx;

  for (let n = 0; n < chirpSamples; n++) {
    const tDelayed = n / sampleRate - delaySec;
    if (tDelayed < 0 || tDelayed >= durationSec) continue;

    const delayedSample = tDelayed * sampleRate;
    let taper = 1;
    if (delayedSample < edge) {
      taper = 0.5 * (1 - Math.cos((Math.PI * delayedSample) / edge));
    } else if (delayedSample > maxIdx - edge) {
      taper = 0.5 * (1 - Math.cos((Math.PI * (maxIdx - delayedSample)) / edge));
    }

    const phase = 2 * Math.PI * (startFreqHz * tDelayed + 0.5 * slope * tDelayed * tDelayed);
    out[n] += attenuation * amplitude * taper * Math.cos(phase);
  }
}

describe('extractMeanRgbFromRgba', () => {
  it('computes mean RGB for full image and clamped ROI rectangles', () => {
    const width = 4;
    const height = 4;
    const rgba = new Uint8Array(width * height * 4);

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = (y * width + x) * 4;
        const inPatch = x >= 1 && x <= 2 && y >= 1 && y <= 2;
        rgba[idx] = inPatch ? 200 : 40;
        rgba[idx + 1] = inPatch ? 150 : 30;
        rgba[idx + 2] = inPatch ? 120 : 20;
        rgba[idx + 3] = 255;
      }
    }

    const roiMean = extractMeanRgbFromRgba(rgba, width, height, { x: 1, y: 1, width: 2, height: 2 });
    assert.equal(roiMean.r, 200);
    assert.equal(roiMean.g, 150);
    assert.equal(roiMean.b, 120);

    const fullMean = extractMeanRgbFromRgba(rgba, width, height);
    assert.equal(fullMean.r, (4 * 200 + 12 * 40) / 16);
    assert.equal(fullMean.g, (4 * 150 + 12 * 30) / 16);
    assert.equal(fullMean.b, (4 * 120 + 12 * 20) / 16);

    const outOfBounds = extractMeanRgbFromRgba(rgba, width, height, { x: 10, y: 10, width: 2, height: 2 });
    assert.deepEqual(outOfBounds, { r: 0, g: 0, b: 0 });
  });
});

describe('RppgPulseMonitor', () => {
  for (const algorithm of ['pos', 'chrom'] as const satisfies readonly RppgAlgorithm[]) {
    it(`recovers 132 BPM pulse with illumination flicker and timestamp jitter using ${algorithm.toUpperCase()}`, () => {
      const monitor = new RppgPulseMonitor({
        algorithm,
        windowSeconds: 10,
        minWindowSeconds: 5,
      });

      const targetBpm = 132;
      const pulseHz = targetBpm / 60; // 2.2 Hz
      const rand = createPrng(algorithm === 'pos' ? 101 : 202);

      let tsMs = 1_000;
      let latest = monitor.estimate();
      assert.equal(latest.status, 'calibrating');
      assert.equal(latest.wellnessOnly, true);

      // 11 seconds at ~20 fps with realistic +/-8 ms camera frame jitter.
      for (let i = 0; i < 220; i++) {
        const tSec = (tsMs - 1_000) / 1_000;
        // Hemoglobin absorbs strongest in green, moderate in blue, weakest in red.
        const pulseWave = Math.sin(2 * Math.PI * pulseHz * tSec);
        // Strong multiplicative ambient illumination flicker + slow drift.
        const illumination =
          1 +
          0.06 * Math.sin(2 * Math.PI * 0.45 * tSec + 0.4) +
          0.03 * Math.sin(2 * Math.PI * 1.05 * tSec + 1.1);

        const r = 185 * illumination * (1 + 0.0018 * pulseWave) + 0.12 * gaussianNoise(rand);
        const g = 142 * illumination * (1 + 0.0065 * pulseWave) + 0.12 * gaussianNoise(rand);
        const b = 118 * illumination * (1 + 0.0032 * pulseWave) + 0.12 * gaussianNoise(rand);

        latest = monitor.pushSample({
          timestampMs: tsMs,
          r,
          g,
          b,
          motionEnergy: 0.03,
          roiCoverage: 0.85,
        });

        tsMs += 50 + Math.round((rand() - 0.5) * 16);
      }

      assert.equal(latest.status, 'tracking');
      assert.equal(latest.algorithm, algorithm);
      assert.equal(latest.wellnessOnly, true);
      assert.equal(latest.confidence, 'high');
      assert.ok(latest.snrDb >= 10, `expected high SNR (>= 10 dB), got ${latest.snrDb} dB`);
      assert.ok(latest.bpm !== null, 'expected non-null BPM');
      assert.ok(
        Math.abs(latest.bpm - targetBpm) <= 3,
        `expected ${algorithm.toUpperCase()} BPM within +/-3 of ${targetBpm}, got ${latest.bpm}`,
      );
    });
  }

  it('rejects windows with excessive motion artifacts', () => {
    const monitor = new RppgPulseMonitor({ maxMotionEnergy: 0.12 });

    let latest = monitor.estimate();
    for (let i = 0; i < 160; i++) {
      const tSec = i * 0.05;
      const pulse = Math.sin(2 * Math.PI * 2.2 * tSec);
      latest = monitor.pushSample({
        timestampMs: i * 50,
        r: 180 * (1 + 0.002 * pulse),
        g: 140 * (1 + 0.006 * pulse),
        b: 115 * (1 + 0.003 * pulse),
        motionEnergy: i >= 145 ? 0.42 : 0.02,
      });
    }

    assert.equal(latest.status, 'motion_rejected');
    assert.equal(latest.bpm, null);
    assert.equal(latest.confidence, 'low');
    assert.equal(latest.wellnessOnly, true);
  });

  it('reports low_signal on flat RGB channels and broadband white noise', () => {
    const flatMonitor = new RppgPulseMonitor({ algorithm: 'pos' });
    let flatEst = flatMonitor.estimate();
    for (let i = 0; i < 160; i++) {
      flatEst = flatMonitor.pushSample({
        timestampMs: i * 50,
        r: 150,
        g: 120,
        b: 100,
        motionEnergy: 0.01,
      });
    }
    assert.equal(flatEst.status, 'low_signal');
    assert.equal(flatEst.bpm, null);
    assert.equal(flatEst.wellnessOnly, true);

    const noiseMonitor = new RppgPulseMonitor({ algorithm: 'chrom' });
    const rand = createPrng(909);
    let noiseEst = noiseMonitor.estimate();
    for (let i = 0; i < 200; i++) {
      noiseEst = noiseMonitor.pushSample({
        timestampMs: i * 50,
        r: 160 + 2.5 * gaussianNoise(rand),
        g: 130 + 2.5 * gaussianNoise(rand),
        b: 105 + 2.5 * gaussianNoise(rand),
        motionEnergy: 0.01,
      });
    }
    assert.equal(noiseEst.status, 'low_signal');
    assert.equal(noiseEst.bpm, null);
    assert.equal(noiseEst.wellnessOnly, true);

    noiseMonitor.reset();
    assert.equal(noiseMonitor.estimate().status, 'calibrating');
  });
});

describe('UltrasonicSonarProcessor', () => {
  it('generates click-free Tukey-tapered FMCW chirp and rejects frequencies >= Nyquist', () => {
    const chirp = generateFmcwChirp();
    assert.equal(chirp.length, 2_400);
    assert.ok(Math.abs(chirp[0]) < 1e-6, 'chirp start should taper cleanly to zero');
    assert.ok(Math.abs(chirp[chirp.length - 1]) < 1e-6, 'chirp end should taper cleanly to zero');

    let maxAbs = 0;
    for (let i = 0; i < chirp.length; i++) {
      maxAbs = Math.max(maxAbs, Math.abs(chirp[i]));
    }
    assert.ok(maxAbs > 0.45 && maxAbs <= 0.501);

    assert.throws(
      () => generateFmcwChirp({ sampleRate: 40_000, startFreqHz: 18_000, endFreqHz: 20_000 }),
      RangeError,
    );
    assert.throws(
      () => generateFmcwChirp({ sampleRate: 48_000, startFreqHz: 19_000, endFreqHz: 25_000 }),
      RangeError,
    );
  });

  it('detects presence, estimates 0.85 m target range, and recovers 30 BPM chest breathing amidst static wall clutter', () => {
    const config: SonarConfig = {
      sampleRate: DEFAULT_SONAR_SAMPLE_RATE,
      startFreqHz: DEFAULT_START_FREQ_HZ,
      endFreqHz: DEFAULT_END_FREQ_HZ,
      chirpSamples: 2_400, // 50 ms -> 20 Hz frame rate
      amplitude: 0.5,
      minRangeMeters: 0.25,
      maxRangeMeters: 3.0,
    };

    const processor = new UltrasonicSonarProcessor(config);
    assert.equal(processor.getReferenceChirp().length, config.chirpSamples);

    const targetRangeMeters = 0.85;
    const wallRangeMeters = 2.05;
    const breathingBpmTarget = 30;
    const breathingHz = breathingBpmTarget / 60; // 0.50 Hz
    const chestAmplitudeMeters = 0.003; // 3 mm chest displacement
    const frameDtMs = (config.chirpSamples / config.sampleRate) * 1_000;
    const rand = createPrng(4_242);

    let reading = processor.getLatestReading();
    // Simulate 10 seconds (200 chirp frames) of synchronized acoustic echoes.
    for (let f = 0; f < 200; f++) {
      const tsMs = 10_000 + f * frameDtMs;
      const tSec = (f * frameDtMs) / 1_000;
      const chestRange = targetRangeMeters + chestAmplitudeMeters * Math.sin(2 * Math.PI * breathingHz * tSec);

      const rx = new Float32Array(config.chirpSamples);
      // Strong static room wall clutter + direct mic leakage + moving chest echo + noise.
      simulateDelayedChirpEcho(rx, config, wallRangeMeters, 0.55);
      simulateDelayedChirpEcho(rx, config, 0.05, 0.35);
      simulateDelayedChirpEcho(rx, config, chestRange, 0.14);

      for (let n = 0; n < rx.length; n++) {
        rx[n] += 0.002 * gaussianNoise(rand);
      }

      reading = processor.processEchoFrame(rx, tsMs);
    }

    assert.equal(reading.presence, true);
    assert.equal(reading.zeroPixelMode, true);
    assert.equal(reading.wellnessOnly, true);
    assert.ok(reading.snrDb >= 15, `expected strong radar SNR (>= 15 dB), got ${reading.snrDb} dB`);
    assert.ok(reading.motionLevel > 0.05, `expected non-zero breathing motion level, got ${reading.motionLevel}`);
    assert.ok(reading.targetRangeMeters !== null, 'expected estimated target range');
    assert.ok(
      Math.abs(reading.targetRangeMeters - targetRangeMeters) <= 0.08,
      `expected range near ${targetRangeMeters} m, got ${reading.targetRangeMeters} m`,
    );
    assert.ok(reading.breathingBpm !== null, 'expected recovered breathing BPM');
    assert.ok(
      Math.abs(reading.breathingBpm - breathingBpmTarget) <= 3,
      `expected breathing BPM within +/-3 of ${breathingBpmTarget}, got ${reading.breathingBpm}`,
    );
  });

  it('reports presence: false in a static-only room with strong wall reflections and microphone noise', () => {
    const config: SonarConfig = {
      sampleRate: DEFAULT_SONAR_SAMPLE_RATE,
      startFreqHz: DEFAULT_START_FREQ_HZ,
      endFreqHz: DEFAULT_END_FREQ_HZ,
      chirpSamples: 2_400,
      amplitude: 0.5,
      minRangeMeters: 0.25,
      maxRangeMeters: 3.0,
    };

    const processor = new UltrasonicSonarProcessor(config);
    const frameDtMs = (config.chirpSamples / config.sampleRate) * 1_000;
    const rand = createPrng(7_777);

    let reading = processor.getLatestReading();
    for (let f = 0; f < 120; f++) {
      const rx = new Float32Array(config.chirpSamples);
      simulateDelayedChirpEcho(rx, config, 1.4, 0.45);
      simulateDelayedChirpEcho(rx, config, 2.35, 0.6);
      for (let n = 0; n < rx.length; n++) {
        rx[n] += 0.002 * gaussianNoise(rand);
      }
      reading = processor.processEchoFrame(rx, 20_000 + f * frameDtMs);
    }

    assert.equal(reading.presence, false);
    assert.equal(reading.targetRangeMeters, null);
    assert.equal(reading.breathingBpm, null);
    assert.equal(reading.motionLevel, 0);
    assert.equal(reading.zeroPixelMode, true);
    assert.equal(reading.wellnessOnly, true);

    processor.reset();
    assert.equal(processor.getLatestReading().presence, false);
  });
});
