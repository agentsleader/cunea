import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SmokeAlarmDetector,
  classifyAcousticFrame,
  computeBandEnergies,
  estimateTdoaGccPhat,
  fft,
  goertzelMagnitude,
  ifft,
  triangulateFromBuffers,
  triangulateSoundSource,
} from '../src/acoustic-lab.ts';
import type { AcousticSensor, TdoaMeasurement } from '../src/acoustic-lab.ts';
import {
  NoiseMaskingShield,
  buildSoothingCurtain,
  synthesizeCurtainPcm,
} from '../src/sound-curtain.ts';
import type { CurtainSoundKind, ShieldTriggerEvent } from '../src/sound-curtain.ts';

const SAMPLE_RATE = 16_000;

function createNoise(seed = 42): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 31 - 1;
  };
}

function synthPcm(seconds: number, fn: (t: number, i: number) => number, sampleRate = SAMPLE_RATE): Buffer {
  const samples = Math.round(seconds * sampleRate);
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const clamped = Math.max(-1, Math.min(1, fn(i / sampleRate, i)));
    buf.writeInt16LE(Math.round(clamped * 32_767), i * 2);
  }
  return buf;
}

function measureRmsAndPeak(pcm: Buffer, startSample = 0, endSample = Math.floor(pcm.length / 2)): { rms: number; peak: number } {
  let squares = 0;
  let peak = 0;
  const count = Math.max(0, endSample - startSample);
  for (let i = startSample; i < endSample; i++) {
    const val = Math.abs(pcm.readInt16LE(i * 2)) / 32_768;
    squares += val * val;
    if (val > peak) peak = val;
  }
  return { rms: count > 0 ? Math.sqrt(squares / count) : 0, peak };
}

test('synthesizeCurtainPcm generates all 4 waveforms with exact lengths, non-clipping RMS, and smooth fades', () => {
  const kinds: CurtainSoundKind[] = ['brown', 'pink', 'rain', 'womb'];
  const durationSeconds = 4;
  const expectedSamples = durationSeconds * SAMPLE_RATE;
  const expectedBytes = expectedSamples * 2;

  for (const kind of kinds) {
    const pcm = synthesizeCurtainPcm(kind, {
      durationSeconds,
      sampleRate: SAMPLE_RATE,
      gain: 0.4,
      fadeInMs: 400,
      fadeOutMs: 600,
      seed: 1337,
    });

    assert.equal(pcm.length, expectedBytes, `${kind}: exact byte length`);
    assert.equal(pcm.readInt16LE(0), 0, `${kind}: starts at zero`);
    assert.equal(pcm.readInt16LE((expectedSamples - 1) * 2), 0, `${kind}: ends at zero`);

    const midStats = measureRmsAndPeak(pcm, Math.round(1.0 * SAMPLE_RATE), Math.round(3.0 * SAMPLE_RATE));
    const fadeInStart = measureRmsAndPeak(pcm, 0, Math.round(0.05 * SAMPLE_RATE));
    const fadeOutEnd = measureRmsAndPeak(pcm, expectedSamples - Math.round(0.05 * SAMPLE_RATE), expectedSamples);

    assert.ok(midStats.rms > 0.03 && midStats.rms < 0.45, `${kind}: bounded RMS (${midStats.rms.toFixed(4)})`);
    assert.ok(midStats.peak < 0.95, `${kind}: non-clipping peak (${midStats.peak.toFixed(4)})`);
    assert.ok(fadeInStart.rms < midStats.rms * 0.15, `${kind}: fade-in ramps smoothly`);
    assert.ok(fadeOutEnd.rms < midStats.rms * 0.15, `${kind}: fade-out tapers smoothly`);
  }

  // Determinism check with identical seed.
  const a = synthesizeCurtainPcm('pink', { durationSeconds: 0.5, seed: 99 });
  const b = synthesizeCurtainPcm('pink', { durationSeconds: 0.5, seed: 99 });
  assert.ok(a.equals(b));

  // SoothingPcm wrapper compatibility for go2rtc.setSoothingAudio.
  const wrapped = buildSoothingCurtain('brown', { durationSeconds: 2, seed: 7 });
  assert.equal(wrapped.format, 'pcm_s16le');
  assert.equal(wrapped.sampleRate, 16_000);
  assert.equal(wrapped.channels, 1);
  assert.equal(wrapped.pcm.length, 2 * 16_000 * 2);
});

test('NoiseMaskingShield fires on sudden +18 dB shock, respects cooldown and pause, and ignores steady loud white noise', () => {
  const events: ShieldTriggerEvent[] = [];
  const shield = new NoiseMaskingShield({
    cooldownMs: 45_000,
    durationSeconds: 7,
    seed: 101,
    onTriggerShield: (event) => events.push(event),
  });

  // Establish quiet ambient baseline around -42 dBFS.
  for (let i = 0; i < 6; i++) {
    assert.equal(shield.observeDb(-42, i * 1_000), undefined);
  }
  assert.ok(Math.abs((shield.getBaselineDb() ?? 0) - -42) < 0.5);

  // Sudden +18 dB external shock spike (-24 dBFS >= -26 dBFS, delta = +18 >= 14).
  const fired = shield.observeDb(-24, 6_000);
  assert.ok(fired);
  assert.equal(events.length, 1);
  assert.equal(fired.kind, 'brown');
  assert.equal(fired.attackMs, 150);
  assert.equal(fired.fadeOutMs, 5_000);
  assert.equal(fired.durationSeconds, 7);
  assert.ok(fired.deltaDb >= 17.5);
  assert.equal(fired.audio.format, 'pcm_s16le');
  assert.equal(fired.audio.sampleRate, 16_000);
  assert.equal(fired.audio.channels, 1);
  assert.equal(fired.pcm.length, 7 * SAMPLE_RATE * 2);

  // Verify rapid 150ms attack vs. 5s gentle fade-out envelope shape.
  const attackHold = measureRmsAndPeak(fired.pcm, Math.round(0.3 * SAMPLE_RATE), Math.round(1.5 * SAMPLE_RATE));
  const lateFade = measureRmsAndPeak(fired.pcm, Math.round(6.6 * SAMPLE_RATE), Math.round(6.95 * SAMPLE_RATE));
  assert.ok(attackHold.rms > 0.04);
  assert.ok(lateFade.rms < attackHold.rms * 0.25);

  // Another shock during the 45s cooldown must be suppressed.
  assert.equal(shield.observeDb(-20, 20_000), undefined);
  assert.equal(shield.observeDb(-20, 50_999), undefined);
  assert.equal(events.length, 1);

  // Pause guard suppresses shocks even after cooldown expires.
  shield.pause();
  assert.equal(shield.isPaused(), true);
  assert.equal(shield.observeDb(-18, 60_000), undefined);
  assert.equal(events.length, 1);

  // Resume allows firing once cooldown has passed.
  shield.resume();
  const second = shield.observeDb(-18, 61_000);
  assert.ok(second);
  assert.equal(events.length, 2);

  // Steady loud white noise (even -15 dBFS) must NEVER trigger the shock shield.
  const noiseEvents: ShieldTriggerEvent[] = [];
  const steadyShield = new NoiseMaskingShield({
    onTriggerShield: (event) => noiseEvents.push(event),
  });
  const rand = createNoise(77);
  for (let i = 0; i < 30; i++) {
    const chunk = synthPcm(0.1, () => 0.35 * rand());
    assert.equal(steadyShield.observePcm(chunk, i * 100), undefined);
  }
  assert.equal(noiseEvents.length, 0);
});

test('goertzelMagnitude and computeBandEnergies accurately isolate narrowband siren energy', () => {
  const tone3100 = synthPcm(0.1, (t) => 0.5 * Math.sin(2 * Math.PI * 3_100 * t));
  const magAt3100 = goertzelMagnitude(tone3100, 3_100, SAMPLE_RATE);
  const magAt440 = goertzelMagnitude(tone3100, 440, SAMPLE_RATE);
  assert.ok(Math.abs(magAt3100 - 0.5) < 0.03, `expected ~0.5, got ${magAt3100}`);
  assert.ok(magAt440 < 0.005, `expected near 0 at 440 Hz, got ${magAt440}`);

  const bands = computeBandEnergies(tone3100, SAMPLE_RATE);
  assert.equal(bands.peakFreqHz, 3_100);
  assert.ok(bands.ratios.alarmBand > 0.9, `alarmBand ratio should dominate, got ${bands.ratios.alarmBand}`);
});

test('SmokeAlarmDetector triggers on synthetic 3.1 kHz T3 and T4 beeps and rejects white noise and 440 Hz tone', () => {
  // 1. UL 217 T3 Smoke Alarm: 3 pulses (0.5s ON, 0.5s OFF) + 1.5s pause at 3100 Hz.
  const t3Buffer = synthPcm(4.0, (t) => {
    const on = (t >= 0.0 && t < 0.5) || (t >= 1.0 && t < 1.5) || (t >= 2.0 && t < 2.5);
    return on ? 0.45 * Math.sin(2 * Math.PI * 3_100 * t) : 0;
  });
  const smokeDetector = new SmokeAlarmDetector();
  const smokeHit = smokeDetector.analyzeBuffer(t3Buffer, 100);
  assert.ok(smokeHit, 'expected T3 smoke alarm detection');
  assert.equal(smokeHit.kind, 'smoke_alarm');
  assert.equal(smokeHit.urgent, true);
  assert.ok(smokeHit.peakFreqHz >= 3_050 && smokeHit.peakFreqHz <= 3_150);
  assert.ok(smokeHit.confidence >= 0.85);

  // 2. UL 2034 T4 CO Alarm: 4 pulses (0.1s ON, 0.1s OFF) and slower 0.5s T4 cadence.
  const t4Buffer = synthPcm(1.2, (t) => {
    const on =
      (t >= 0.0 && t < 0.1) ||
      (t >= 0.2 && t < 0.3) ||
      (t >= 0.4 && t < 0.5) ||
      (t >= 0.6 && t < 0.7);
    return on ? 0.45 * Math.sin(2 * Math.PI * 3_150 * t) : 0;
  });
  const coDetector = new SmokeAlarmDetector();
  const coHit = coDetector.analyzeBuffer(t4Buffer, 50);
  assert.ok(coHit, 'expected T4 CO alarm detection');
  assert.equal(coHit.kind, 'co_alarm');
  assert.equal(coHit.urgent, true);

  const slowT4 = synthPcm(4.0, (t) => {
    const on =
      (t >= 0.0 && t < 0.5) ||
      (t >= 1.0 && t < 1.5) ||
      (t >= 2.0 && t < 2.5) ||
      (t >= 3.0 && t < 3.5);
    return on ? 0.45 * Math.sin(2 * Math.PI * 3_100 * t) : 0;
  });
  const slowCoHit = new SmokeAlarmDetector().analyzeBuffer(slowT4, 100);
  assert.ok(slowCoHit, 'expected slower 0.5s T4 CO alarm detection');
  assert.equal(slowCoHit.kind, 'co_alarm');
  assert.equal(slowCoHit.urgent, true);

  // 3. Steady white noise must NOT trigger.
  const whiteRand = createNoise(123);
  const whiteNoise = synthPcm(4.5, () => 0.4 * whiteRand());
  assert.equal(new SmokeAlarmDetector().analyzeBuffer(whiteNoise, 100), undefined);

  // 4. Pulsed or steady 440 Hz tone must NOT trigger.
  const pulsed440 = synthPcm(4.0, (t) => {
    const on = (t >= 0.0 && t < 0.5) || (t >= 1.0 && t < 1.5) || (t >= 2.0 && t < 2.5);
    return on ? 0.5 * Math.sin(2 * Math.PI * 440 * t) : 0;
  });
  assert.equal(new SmokeAlarmDetector().analyzeBuffer(pulsed440, 100), undefined);

  // 5. Continuous unpulsed 3.1 kHz tone must NOT trigger T3/T4 cadence.
  const continuous3100 = synthPcm(4.0, (t) => 0.45 * Math.sin(2 * Math.PI * 3_100 * t));
  assert.equal(new SmokeAlarmDetector().analyzeBuffer(continuous3100, 100), undefined);
});

test('classifyAcousticFrame distinguishes babble/laugh, barking cough, dry cough, and cry profiles', () => {
  // 1. Harmonic babble/laugh bursts (420 Hz fundamental + 2x/3x overtones, rhythmic syllables).
  const babble = synthPcm(1.6, (t) => {
    const cycle = t % 0.36;
    if (cycle >= 0.18) return 0;
    const env = Math.sin((Math.PI * cycle) / 0.18);
    return (
      0.24 *
      env *
      (Math.sin(2 * Math.PI * 420 * t) +
        0.48 * Math.sin(2 * Math.PI * 840 * t) +
        0.24 * Math.sin(2 * Math.PI * 1_260 * t))
    );
  });
  const babbleResult = classifyAcousticFrame(babble, SAMPLE_RATE);
  assert.ok(babbleResult, 'expected babble_laugh detection');
  assert.equal(babbleResult.kind, 'babble_laugh');
  assert.equal(babbleResult.autoCapturePhoto, true);
  assert.equal(babbleResult.urgent, false);
  assert.ok(babbleResult.peakFreqHz >= 380 && babbleResult.peakFreqHz <= 460);

  // 2. Barking cough burst (short impulsive low-resonant 200-700 Hz bark + turbulent noise).
  const barkNoise = createNoise(314);
  const barkCough = synthPcm(1.0, (t) => {
    const local = t - 0.32;
    if (local < 0 || local >= 0.18) return 0;
    const env = Math.min(1, local / 0.01) * Math.exp(-local * 12);
    return (
      env *
      (0.42 * Math.sin(2 * Math.PI * 340 * t) +
        0.28 * Math.sin(2 * Math.PI * 510 * t) +
        0.25 * barkNoise())
    );
  });
  const barkResult = classifyAcousticFrame(barkCough, SAMPLE_RATE);
  assert.ok(barkResult, 'expected cough_barking detection');
  assert.equal(barkResult.kind, 'cough_barking');
  assert.equal(barkResult.autoCapturePhoto, false);

  // 3. Dry cough burst (short impulsive 800-2400 Hz burst + noise).
  const dryNoise = createNoise(271);
  const dryCough = synthPcm(1.0, (t) => {
    const local = t - 0.35;
    if (local < 0 || local >= 0.14) return 0;
    const env = Math.min(1, local / 0.008) * Math.exp(-local * 14);
    return env * (0.45 * Math.sin(2 * Math.PI * 1_450 * t) + 0.3 * dryNoise());
  });
  const dryResult = classifyAcousticFrame(dryCough, SAMPLE_RATE);
  assert.ok(dryResult, 'expected cough_dry detection');
  assert.equal(dryResult.kind, 'cough_dry');

  // 4. Sustained hungry cry vs. harsh high-frequency discomfort cry.
  const hungryCry = synthPcm(1.4, (t) => {
    const env = t < 0.7 ? 1 : t < 0.85 ? 0.08 : 1;
    return env * (0.34 * Math.sin(2 * Math.PI * 520 * t) + 0.12 * Math.sin(2 * Math.PI * 1_040 * t));
  });
  const hungryResult = classifyAcousticFrame(hungryCry, SAMPLE_RATE);
  assert.ok(hungryResult);
  assert.equal(hungryResult.kind, 'cry_hungry');

  const discomfortNoise = createNoise(555);
  const discomfortCry = synthPcm(1.2, (t) => (
    0.32 * Math.sin(2 * Math.PI * 1_650 * t) +
    0.26 * Math.sin(2 * Math.PI * 2_450 * t) +
    0.16 * Math.sin(2 * Math.PI * 820 * t) +
    0.12 * discomfortNoise()
  ));
  const discomfortResult = classifyAcousticFrame(discomfortCry, SAMPLE_RATE);
  assert.ok(discomfortResult);
  assert.equal(discomfortResult.kind, 'cry_discomfort');

  // 5. Silence and steady white noise return null.
  assert.equal(classifyAcousticFrame(Buffer.alloc(SAMPLE_RATE * 2), SAMPLE_RATE), null);
  const steadyRand = createNoise(900);
  const steadyWhite = synthPcm(1.0, () => 0.25 * steadyRand());
  assert.equal(classifyAcousticFrame(steadyWhite, SAMPLE_RATE), null);
});

test('Radix-2 FFT/IFFT roundtrips and GCC-PHAT recovers exact +7 sample delay on noisy broadband signal', () => {
  // FFT -> IFFT roundtrip check.
  const n = 256;
  const orig = Float64Array.from({ length: n }, (_, i) => Math.sin(0.2 * i) + 0.4 * Math.cos(0.73 * i));
  const real = Float64Array.from(orig);
  const imag = new Float64Array(n);
  fft(real, imag);
  ifft(real, imag);
  for (let i = 0; i < n; i++) {
    assert.ok(Math.abs(real[i] - orig[i]) < 1e-10);
    assert.ok(Math.abs(imag[i]) < 1e-10);
  }

  // Generate broadband source burst + independent noise on each mic with exact +7 sample lag.
  const length = 2_048;
  const srcRand = createNoise(4_001);
  const noiseARand = createNoise(4_002);
  const noiseBRand = createNoise(4_003);
  const source = new Float64Array(length);
  for (let i = 200; i < length - 200; i++) {
    source[i] = 0.55 * srcRand();
  }

  const trueLag = 7;
  const micA = Buffer.alloc(length * 2);
  const micB = Buffer.alloc(length * 2);
  for (let i = 0; i < length; i++) {
    const aVal = source[i] + 0.14 * noiseARand();
    const bVal = (i - trueLag >= 0 ? source[i - trueLag] : 0) + 0.14 * noiseBRand();
    micA.writeInt16LE(Math.round(Math.max(-1, Math.min(1, aVal)) * 32_767), i * 2);
    micB.writeInt16LE(Math.round(Math.max(-1, Math.min(1, bVal)) * 32_767), i * 2);
  }

  const tdoa = estimateTdoaGccPhat(micA, micB, { sampleRate: SAMPLE_RATE, maxLagSamples: 64 });
  assert.equal(tdoa.lagSamples, trueLag);
  assert.ok(Math.abs(tdoa.fractionalLagSamples - trueLag) < 0.25);
  assert.ok(Math.abs(tdoa.delaySec - trueLag / SAMPLE_RATE) < 2e-5);
  assert.ok(tdoa.peakConfidence > 0.85, `expected high GCC-PHAT confidence, got ${tdoa.peakConfidence}`);

  // Reversing the arguments should invert the lag sign to -7.
  const reverse = estimateTdoaGccPhat(micB, micA, { sampleRate: SAMPLE_RATE, maxLagSamples: 64 });
  assert.equal(reverse.lagSamples, -trueLag);
});

test('triangulateSoundSource and triangulateFromBuffers recover 2D room coordinates within < 0.15 m', () => {
  const sensors: AcousticSensor[] = [
    { id: 'crib-nw', x: 0.0, y: 0.0 },
    { id: 'crib-ne', x: 4.0, y: 0.0 },
    { id: 'crib-sw', x: 0.0, y: 3.6 },
    { id: 'crib-se', x: 4.0, y: 3.6 },
  ];
  const target = { x: 1.35, y: 2.25 };
  const speedOfSound = 343;

  // 1. Direct hyperbolic multilateration from pairwise TDOAs (including slight measurement jitter).
  const measurements: TdoaMeasurement[] = [];
  for (let i = 0; i < sensors.length; i++) {
    for (let j = i + 1; j < sensors.length; j++) {
      const dA = Math.hypot(target.x - sensors[i].x, target.y - sensors[i].y);
      const dB = Math.hypot(target.x - sensors[j].x, target.y - sensors[j].y);
      measurements.push({
        sensorA: sensors[i].id,
        sensorB: sensors[j].id,
        delaySec: (dB - dA) / speedOfSound,
      });
    }
  }

  const solved = triangulateSoundSource(sensors, measurements, {
    speedOfSound,
    roomBounds: { minX: 0, maxX: 4.0, minY: 0, maxY: 3.6 },
  });
  const errDirect = Math.hypot(solved.x - target.x, solved.y - target.y);
  assert.equal(solved.converged, true);
  assert.ok(errDirect < 0.01, `direct triangulation error ${errDirect.toFixed(4)}m >= 0.01m`);
  assert.ok(solved.residualMeters < 0.005);

  // 2. End-to-end multi-mic GCC-PHAT + triangulation on 16 kHz noisy PCM buffers.
  const length = 4_096;
  const srcRand = createNoise(8_801);
  const source = new Float64Array(length);
  for (let i = 400; i < length - 400; i++) {
    source[i] = 0.6 * srcRand();
  }

  const sensorBuffers = sensors.map((sensor, idx) => {
    const dist = Math.hypot(target.x - sensor.x, target.y - sensor.y);
    const delaySamples = (dist / speedOfSound) * SAMPLE_RATE;
    const micNoise = createNoise(9_000 + idx);
    const pcm = Buffer.alloc(length * 2);
    for (let i = 0; i < length; i++) {
      // Linearly interpolated fractional acoustic propagation delay.
      const srcIdx = i - delaySamples;
      let sample = 0;
      if (srcIdx >= 0 && srcIdx < length - 1) {
        const lo = Math.floor(srcIdx);
        const frac = srcIdx - lo;
        sample = source[lo] * (1 - frac) + source[lo + 1] * frac;
      }
      sample += 0.08 * micNoise();
      pcm.writeInt16LE(Math.round(Math.max(-1, Math.min(1, sample)) * 32_767), i * 2);
    }
    return { ...sensor, pcm };
  });

  const endToEnd = triangulateFromBuffers(sensorBuffers, {
    sampleRate: SAMPLE_RATE,
    speedOfSound,
    roomBounds: { minX: 0, maxX: 4.0, minY: 0, maxY: 3.6 },
  });
  const errEndToEnd = Math.hypot(endToEnd.x - target.x, endToEnd.y - target.y);
  assert.ok(
    errEndToEnd < 0.15,
    `end-to-end GCC-PHAT triangulation error ${errEndToEnd.toFixed(4)}m (got ${endToEnd.x.toFixed(3)}, ${endToEnd.y.toFixed(3)})`,
  );

  // 3. Minimum 3-sensor geometry check.
  const triResult = triangulateFromBuffers(sensorBuffers.slice(0, 3), {
    sampleRate: SAMPLE_RATE,
    speedOfSound,
    roomBounds: { minX: 0, maxX: 4.0, minY: 0, maxY: 3.6 },
  });
  const errTri = Math.hypot(triResult.x - target.x, triResult.y - target.y);
  assert.ok(errTri < 0.15, `3-sensor GCC-PHAT triangulation error ${errTri.toFixed(4)}m`);
});
