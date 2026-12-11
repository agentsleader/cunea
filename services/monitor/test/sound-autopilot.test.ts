import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  CustomSoundLearner,
  SIGNATURE_DIMENSION,
  cosineSimilarity,
  extractMfccSignature,
} from '../src/sound-learner.ts';
import type { SoundMatchResult } from '../src/sound-learner.ts';
import {
  BEDTIME_AMBER_BRIGHTNESS_PCT,
  BEDTIME_AMBER_KELVIN,
  CircadianAutopilot,
  SUNRISE_END_KELVIN,
  SUNRISE_RAMP_MINUTES,
  SUNRISE_START_KELVIN,
} from '../src/circadian-autopilot.ts';
import type { AutopilotAction } from '../src/circadian-autopilot.ts';

const SAMPLE_RATE = 16_000;

function createPrng(seed = 42): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 31 - 1;
  };
}

function synthPcmBuffer(
  seconds: number,
  fn: (t: number, i: number) => number,
  sampleRate = SAMPLE_RATE,
): Buffer {
  const count = Math.round(seconds * sampleRate);
  const buf = Buffer.alloc(count * 2);
  for (let i = 0; i < count; i++) {
    const sample = Math.max(-1, Math.min(1, fn(i / sampleRate, i)));
    buf.writeInt16LE(Math.round(sample * 32_767), i * 2);
  }
  return buf;
}

function synthInt16Array(
  seconds: number,
  fn: (t: number, i: number) => number,
  sampleRate = SAMPLE_RATE,
): Int16Array {
  const count = Math.round(seconds * sampleRate);
  const arr = new Int16Array(count);
  for (let i = 0; i < count; i++) {
    const sample = Math.max(-1, Math.min(1, fn(i / sampleRate, i)));
    arr[i] = Math.round(sample * 32_767);
  }
  return arr;
}

/** Synthesizes a dual-tone doorbell chime (E5 659 Hz -> C5 523 Hz with soft overtones). */
function synthDoorbellChime(options: {
  gain?: number;
  noiseLevel?: number;
  seed?: number;
  detuneHz?: number;
} = {}): Buffer {
  const gain = options.gain ?? 0.65;
  const noiseLevel = options.noiseLevel ?? 0.005;
  const detune = options.detuneHz ?? 0;
  const rand = createPrng(options.seed ?? 101);
  return synthPcmBuffer(0.6, (t) => {
    const noise = noiseLevel * rand();
    if (t < 0.28) {
      const env = Math.exp(-t * 4.5);
      const f = 659.25 + detune;
      return gain * env * (0.75 * Math.sin(2 * Math.PI * f * t) + 0.25 * Math.sin(2 * Math.PI * 2 * f * t)) + noise;
    }
    const localT = t - 0.28;
    const env = Math.exp(-localT * 4.2);
    const f = 523.25 + detune;
    return gain * env * (0.75 * Math.sin(2 * Math.PI * f * localT) + 0.25 * Math.sin(2 * Math.PI * 2 * f * localT)) + noise;
  });
}

/** Synthesizes a rhythmic high-pitched washer completion beep at 2400 Hz. */
function synthWasherBeep(options: {
  gain?: number;
  noiseLevel?: number;
  seed?: number;
  detuneHz?: number;
} = {}): Buffer {
  const gain = options.gain ?? 0.6;
  const noiseLevel = options.noiseLevel ?? 0.005;
  const detune = options.detuneHz ?? 0;
  const rand = createPrng(options.seed ?? 202);
  const f = 2_400 + detune;
  return synthPcmBuffer(0.6, (t) => {
    const noise = noiseLevel * rand();
    const inBeep = (t >= 0.04 && t <= 0.18) || (t >= 0.26 && t <= 0.40) || (t >= 0.48 && t <= 0.58);
    if (!inBeep) return noise;
    return gain * Math.sin(2 * Math.PI * f * t) + noise;
  });
}

function synthWhiteNoise(seconds = 0.6, gain = 0.35, seed = 999): Buffer {
  const rand = createPrng(seed);
  return synthPcmBuffer(seconds, () => gain * rand());
}

function synthSilence(seconds = 0.6): Buffer {
  return Buffer.alloc(Math.round(seconds * SAMPLE_RATE) * 2);
}

function localTimestamp(year: number, monthIndex: number, day: number, hour: number, minute = 0): number {
  return new Date(year, monthIndex, day, hour, minute, 0, 0).getTime();
}

test('extractMfccSignature produces L2-normalized, gain-invariant, separable signatures under 2ms', () => {
  const doorbellLoud = synthDoorbellChime({ gain: 0.8, seed: 11 });
  const doorbellQuiet = synthDoorbellChime({ gain: 0.2, seed: 12 });
  const doorbellInt16 = synthInt16Array(0.6, (t) => {
    if (t < 0.28) {
      const env = Math.exp(-t * 4.5);
      return 0.65 * env * (0.75 * Math.sin(2 * Math.PI * 659.25 * t) + 0.25 * Math.sin(2 * Math.PI * 1318.5 * t));
    }
    const localT = t - 0.28;
    const env = Math.exp(-localT * 4.2);
    return 0.65 * env * (0.75 * Math.sin(2 * Math.PI * 523.25 * localT) + 0.25 * Math.sin(2 * Math.PI * 1046.5 * localT));
  });
  const washer = synthWasherBeep({ gain: 0.6, seed: 21 });
  const white = synthWhiteNoise(0.6, 0.35, 31);
  const silence = synthSilence(0.6);

  const sigLoud = extractMfccSignature(doorbellLoud, SAMPLE_RATE);
  const sigQuiet = extractMfccSignature(doorbellQuiet, SAMPLE_RATE);
  const sigInt16 = extractMfccSignature(doorbellInt16, SAMPLE_RATE);
  const sigWasher = extractMfccSignature(washer, SAMPLE_RATE);
  const sigWhite = extractMfccSignature(white, SAMPLE_RATE);
  const sigSilence = extractMfccSignature(silence, SAMPLE_RATE);

  assert.equal(sigLoud.length, SIGNATURE_DIMENSION);
  assert.equal(sigSilence.length, SIGNATURE_DIMENSION);

  const normLoud = Math.hypot(...sigLoud);
  const normSilence = Math.hypot(...sigSilence);
  assert.ok(Math.abs(normLoud - 1) < 1e-9, `expected unit norm, got ${normLoud}`);
  assert.equal(normSilence, 0, 'silence should yield a zero vector');

  // Buffer vs Int16Array and gain invariance
  const simGain = cosineSimilarity(sigLoud, sigQuiet);
  const simInt16 = cosineSimilarity(sigLoud, sigInt16);
  assert.ok(simGain > 0.98, `gain-invariant similarity should exceed 0.98, got ${simGain.toFixed(4)}`);
  assert.ok(simInt16 > 0.98, `Int16Array similarity should exceed 0.98, got ${simInt16.toFixed(4)}`);

  // Cross-sound and noise separability
  const simDoorbellVsWasher = cosineSimilarity(sigLoud, sigWasher);
  const simDoorbellVsWhite = cosineSimilarity(sigLoud, sigWhite);
  const simWasherVsWhite = cosineSimilarity(sigWasher, sigWhite);
  assert.ok(simDoorbellVsWasher < 0.5, `doorbell vs washer should be low, got ${simDoorbellVsWasher.toFixed(4)}`);
  assert.ok(simDoorbellVsWhite < 0.65, `doorbell vs white noise should be low, got ${simDoorbellVsWhite.toFixed(4)}`);
  assert.ok(simWasherVsWhite < 0.65, `washer vs white noise should be low, got ${simWasherVsWhite.toFixed(4)}`);
  assert.equal(cosineSimilarity(sigLoud, sigSilence), 0);

  // Latency check: warm up V8 then measure 250ms live frame extraction (< 2ms avg).
  const liveChunk = synthDoorbellChime({ gain: 0.5, seed: 55 }).subarray(0, SAMPLE_RATE * 2 * 0.25);
  for (let i = 0; i < 10; i++) extractMfccSignature(liveChunk, SAMPLE_RATE);
  const runs = 30;
  const startNs = process.hrtime.bigint();
  for (let i = 0; i < runs; i++) extractMfccSignature(liveChunk, SAMPLE_RATE);
  const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1e6;
  const avgMs = elapsedMs / runs;
  assert.ok(avgMs < 2.0, `expected <2ms live MFCC extraction, got ${avgMs.toFixed(3)}ms`);
});

test('CustomSoundLearner trains distinct home sounds, matches live audio, rejects noise/silence, respects cooldown, and persists 0600', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'cunea-sound-learner-'));
  try {
    const callbacks: SoundMatchResult[] = [];
    const learner = new CustomSoundLearner({
      dataDir,
      cooldownMs: 10_000,
      onMatch: (hit) => callbacks.push(hit),
    });

    // Rejects silence-only training samples.
    assert.throws(() => learner.trainSound('Empty Room', [synthSilence(), synthSilence()]), /non-silent/i);
    assert.throws(() => learner.trainSound('No Samples', []), /At least one/i);

    const doorbellProfile = learner.trainSound('Front Doorbell', [
      synthDoorbellChime({ gain: 0.75, noiseLevel: 0.004, seed: 1, detuneHz: -2 }),
      synthDoorbellChime({ gain: 0.55, noiseLevel: 0.008, seed: 2, detuneHz: 0 }),
      synthDoorbellChime({ gain: 0.4, noiseLevel: 0.01, seed: 3, detuneHz: 2 }),
      synthDoorbellChime({ gain: 0.65, noiseLevel: 0.006, seed: 4, detuneHz: 1 }),
    ]);

    const washerProfile = learner.trainSound('Washer Done Beep', [
      synthWasherBeep({ gain: 0.7, noiseLevel: 0.005, seed: 10, detuneHz: -5 }),
      synthWasherBeep({ gain: 0.5, noiseLevel: 0.008, seed: 11, detuneHz: 0 }),
      synthWasherBeep({ gain: 0.35, noiseLevel: 0.01, seed: 12, detuneHz: 5 }),
      synthWasherBeep({ gain: 0.6, noiseLevel: 0.006, seed: 13, detuneHz: 2 }),
    ]);

    assert.equal(doorbellProfile.sampleCount, 4);
    assert.equal(washerProfile.sampleCount, 4);
    assert.equal(learner.listProfiles().length, 2);

    // File must exist with private 0600 permissions.
    const persistedPath = join(dataDir, 'sound-fingerprints.json');
    const mode = statSync(persistedPath).mode & 0o777;
    assert.equal(mode, 0o600, `expected 0600 mode on sound-fingerprints.json, got ${mode.toString(8)}`);

    // Live doorbell recording matches doorbell accurately.
    const t0 = 1_700_000_000_000;
    const liveDoorbell = synthDoorbellChime({ gain: 0.3, noiseLevel: 0.012, seed: 77, detuneHz: -1 });
    const doorbellHit = learner.matchAudio(liveDoorbell, { nowMs: t0 });
    assert.ok(doorbellHit, 'expected live doorbell match');
    assert.equal(doorbellHit.profileId, doorbellProfile.id);
    assert.equal(doorbellHit.name, 'Front Doorbell');
    assert.ok(doorbellHit.similarity >= doorbellProfile.threshold);
    assert.ok(doorbellHit.similarity > 0.92, `expected high similarity, got ${doorbellHit.similarity.toFixed(4)}`);

    // Per-profile cooldown blocks immediate repeat of doorbell...
    assert.equal(learner.matchAudio(liveDoorbell, { nowMs: t0 + 5_000 }), null);

    // ...but washer beep STILL triggers immediately during doorbell's cooldown!
    const liveWasher = synthWasherBeep({ gain: 0.42, noiseLevel: 0.012, seed: 88, detuneHz: 3 });
    const washerHit = learner.matchAudio(liveWasher, { nowMs: t0 + 5_000 });
    assert.ok(washerHit, 'expected live washer beep match');
    assert.equal(washerHit.profileId, washerProfile.id);
    assert.equal(washerHit.name, 'Washer Done Beep');
    assert.ok(washerHit.similarity > 0.92, `expected high similarity, got ${washerHit.similarity.toFixed(4)}`);

    // After cooldown expires, doorbell matches again.
    const doorbellHitAfterCooldown = learner.matchAudio(liveDoorbell, { nowMs: t0 + 10_001 });
    assert.ok(doorbellHitAfterCooldown);
    assert.equal(doorbellHitAfterCooldown.profileId, doorbellProfile.id);

    // Rejects white noise and silence cleanly.
    assert.equal(learner.matchAudio(synthWhiteNoise(0.6, 0.4, 501), { nowMs: t0 + 30_000 }), null);
    assert.equal(learner.matchAudio(synthSilence(0.6), { nowMs: t0 + 30_000 }), null);
    assert.equal(callbacks.length, 3);

    // Reload from disk in a fresh learner instance and verify deletion persists.
    const reloaded = new CustomSoundLearner({ dataDir });
    assert.equal(reloaded.listProfiles().length, 2);
    const reloadedHit = reloaded.matchAudio(liveWasher, { nowMs: t0 + 60_000 });
    assert.ok(reloadedHit);
    assert.equal(reloadedHit.profileId, washerProfile.id);

    assert.equal(reloaded.deleteProfile(doorbellProfile.id), true);
    assert.equal(reloaded.deleteProfile('non-existent-id'), false);
    const afterDelete = new CustomSoundLearner({ dataDir });
    assert.equal(afterDelete.listProfiles().length, 1);
    assert.equal(afterDelete.listProfiles()[0].id, washerProfile.id);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('CircadianAutopilot handles bedtime 1800K amber, wake sunrise ramp, climate hysteresis, anti-short-cycle cooldown, and 0600 persistence', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'cunea-circadian-'));
  try {
    const emitted: AutopilotAction[] = [];
    const autopilot = new CircadianAutopilot({
      dataDir,
      config: {
        enabled: true,
        bedtimeHour: 19,
        wakeHour: 7,
        targetTempMinF: 68,
        targetTempMaxF: 72,
        targetHumidityMinPct: 40,
        targetHumidityMaxPct: 55,
        deviceCooldownSeconds: 300,
      },
      onAction: (action) => emitted.push(action),
    });

    // Config file must be written privately with 0600 permissions.
    const configPath = join(dataDir, 'circadian-autopilot.json');
    const mode = statSync(configPath).mode & 0o777;
    assert.equal(mode, 0o600, `expected 0600 mode on circadian-autopilot.json, got ${mode.toString(8)}`);

    // 1. Midday comfortable baseline -> phase 'day', zero spurious commands.
    const noon = localTimestamp(2026, 5, 15, 12, 0);
    const noonEval = autopilot.evaluate({ nowMs: noon, tempF: 70, humidityPct: 48 });
    assert.equal(noonEval.phase, 'day');
    assert.equal(noonEval.actions.length, 0);

    // 2. Bedtime hour (19:30) -> warm 1800K amber dim light (15% brightness, zero blue light).
    const bedtime = localTimestamp(2026, 5, 15, 19, 30);
    const bedEval = autopilot.evaluate({ nowMs: bedtime, tempF: 70.5, humidityPct: 46 });
    assert.equal(bedEval.phase, 'bedtime');
    assert.equal(bedEval.actions.length, 1);
    const amber = bedEval.actions[0];
    assert.equal(amber.device, 'light');
    assert.equal(amber.command, 'bedtime_amber');
    assert.equal(amber.payload.kelvin, BEDTIME_AMBER_KELVIN);
    assert.equal(amber.payload.brightnessPct, BEDTIME_AMBER_BRIGHTNESS_PCT);
    assert.equal(amber.payload.blueLightPct, 0);

    // 3. Sleeping with steady comfortable climate -> does NOT re-emit duplicate light command.
    const asleep = localTimestamp(2026, 5, 15, 22, 0);
    const sleepEval = autopilot.evaluate({ nowMs: asleep, isSleeping: true, tempF: 72.3, humidityPct: 38.5 });
    assert.equal(sleepEval.phase, 'sleeping');
    // 72.3°F is inside +0.5°F fan hysteresis (72.5°F) and 38.5% is inside -3% humidifier hysteresis (37%).
    assert.equal(sleepEval.actions.length, 0);

    // 4. Temp exceeds targetTempMaxF + 0.5°F (73.0°F) -> fan turns ON.
    const hotTime = asleep + 60_000;
    const hotEval = autopilot.evaluate({ nowMs: hotTime, isSleeping: true, tempF: 73.0, humidityPct: 38.5 });
    assert.equal(hotEval.actions.length, 1);
    assert.equal(hotEval.actions[0].device, 'fan');
    assert.equal(hotEval.actions[0].command, 'on');
    assert.equal(autopilot.getDeviceState().fanOn, true);

    // 5. Strict anti-short-cycle cooldown: sudden drop to 70.0°F only 60s later MUST be suppressed for fan!
    //    Meanwhile, humidity dropping to 36% (<= 40 - 3) STILL triggers humidifier immediately (per-device cooldown)!
    const shortCycleTime = hotTime + 60_000;
    const shortCycleEval = autopilot.evaluate({
      nowMs: shortCycleTime,
      isSleeping: true,
      tempF: 70.0,
      humidityPct: 36.0,
    });
    assert.ok(shortCycleEval.suppressedDevices.includes('fan'), 'fan off must be suppressed during 300s cooldown');
    assert.equal(autopilot.getDeviceState().fanOn, true, 'fan remains on while cooldown suppresses off');
    assert.equal(shortCycleEval.actions.length, 1);
    assert.equal(shortCycleEval.actions[0].device, 'humidifier');
    assert.equal(shortCycleEval.actions[0].command, 'on');
    assert.equal(autopilot.getDeviceState().humidifierOn, true);

    // 6. After 300s fan cooldown: temp at 71.4°F is still above off-band (72.0 - 1.0 = 71.0°F) -> fan stays ON.
    //    Humidity at 43% is still below off-band (40 + 5 = 45%) -> humidifier stays ON.
    const afterFanCooldown = hotTime + 305_000;
    const midBandEval = autopilot.evaluate({
      nowMs: afterFanCooldown,
      isSleeping: true,
      tempF: 71.4,
      humidityPct: 43.0,
    });
    assert.equal(midBandEval.actions.length, 0);
    assert.equal(autopilot.getDeviceState().fanOn, true);
    assert.equal(autopilot.getDeviceState().humidifierOn, true);

    // 7. Once temp < 71.0°F (70.8°F) and humidity >= 45% (45.5%) after both cooldowns -> fan & humidifier turn OFF.
    const cooledTime = shortCycleTime + 310_000;
    const offEval = autopilot.evaluate({
      nowMs: cooledTime,
      isSleeping: true,
      tempF: 70.8,
      humidityPct: 45.5,
    });
    assert.equal(offEval.actions.length, 2);
    const fanOff = offEval.actions.find((a) => a.device === 'fan');
    const humOff = offEval.actions.find((a) => a.device === 'humidifier');
    assert.ok(fanOff && fanOff.command === 'off');
    assert.ok(humOff && humOff.command === 'off');
    assert.equal(autopilot.getDeviceState().fanOn, false);
    assert.equal(autopilot.getDeviceState().humidifierOn, false);

    // 8. Wake-up event -> gentle 10-minute sunrise ramp (2000K -> 4000K).
    const wakeTime = localTimestamp(2026, 5, 16, 6, 50);
    const wakeEval = autopilot.evaluate({ nowMs: wakeTime, justWokeUp: true, tempF: 70, humidityPct: 47 });
    assert.equal(wakeEval.phase, 'sunrise');
    assert.equal(wakeEval.actions.length, 1);
    const sunrise = wakeEval.actions[0];
    assert.equal(sunrise.device, 'light');
    assert.equal(sunrise.command, 'sunrise_ramp');
    assert.equal(sunrise.payload.startKelvin, SUNRISE_START_KELVIN);
    assert.equal(sunrise.payload.endKelvin, SUNRISE_END_KELVIN);
    assert.equal(sunrise.payload.rampMinutes, SUNRISE_RAMP_MINUTES);

    // 9. Verify onAction callback captured every emitted action cleanly.
    assert.equal(emitted.length, 6);

    // 10. Update config, verify disabled mode suppresses all emissions, and verify disk reload.
    autopilot.updateConfig({ enabled: false, bedtimeHour: 20, deviceCooldownSeconds: 420 });
    const disabledEval = autopilot.evaluate({
      nowMs: wakeTime + 600_000,
      isSleeping: true,
      tempF: 76,
      humidityPct: 30,
    });
    assert.equal(disabledEval.phase, 'sleeping');
    assert.equal(disabledEval.actions.length, 0);

    const reloaded = new CircadianAutopilot({ dataDir });
    const loadedConfig = reloaded.getConfig();
    assert.equal(loadedConfig.enabled, false);
    assert.equal(loadedConfig.bedtimeHour, 20);
    assert.equal(loadedConfig.deviceCooldownSeconds, 420);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('CircadianAutopilot handles daytime nap amber lighting, scheduled sunrise window, and sleep sound curtain', () => {
  const autopilot = new CircadianAutopilot({
    config: {
      bedtimeHour: 20,
      wakeHour: 7,
      deviceCooldownSeconds: 300,
    },
  });

  // Afternoon nap at 14:00 with loud ambient noise (-22 dBFS) -> sleeping amber light + sound curtain.
  const napStart = localTimestamp(2026, 5, 16, 14, 0);
  const napEval = autopilot.evaluate({ nowMs: napStart, isSleeping: true, ambientDb: -22 });
  assert.equal(napEval.phase, 'sleeping');
  assert.equal(napEval.actions.length, 2);
  assert.ok(napEval.actions.some((a) => a.device === 'light' && a.command === 'bedtime_amber'));
  assert.ok(napEval.actions.some((a) => a.device === 'sound_curtain' && a.command === 'on'));

  // Scheduled sunrise window at 07:15 next morning (without explicit justWokeUp) -> sunrise ramp + sound curtain off.
  const scheduledSunrise = localTimestamp(2026, 5, 17, 7, 15);
  const sunriseEval = autopilot.evaluate({ nowMs: scheduledSunrise, ambientDb: -45 });
  assert.equal(sunriseEval.phase, 'sunrise');
  assert.equal(sunriseEval.actions.length, 2);
  assert.ok(sunriseEval.actions.some((a) => a.device === 'light' && a.command === 'sunrise_ramp'));
  assert.ok(sunriseEval.actions.some((a) => a.device === 'sound_curtain' && a.command === 'off'));

  // Transition to day at 09:00 -> ends sunrise lighting cleanly.
  const morningDay = localTimestamp(2026, 5, 17, 9, 0);
  const dayEval = autopilot.evaluate({ nowMs: morningDay });
  assert.equal(dayEval.phase, 'day');
  assert.equal(dayEval.actions.length, 1);
  assert.equal(dayEval.actions[0].device, 'light');
  assert.equal(dayEval.actions[0].command, 'daylight_off');
});
