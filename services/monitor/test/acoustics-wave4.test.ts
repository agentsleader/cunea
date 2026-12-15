import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  extractCryFeatures,
  PersonalCryLearner,
} from '../src/cry-biometrics.ts';
import {
  AAP_CAUTION_LIMIT_DBA,
  AAP_SAFE_LIMIT_DBA,
  CribEarSafetyMonitor,
  iec61672AWeightingDb,
  measureAWeightedDba,
} from '../src/ear-safety.ts';
import {
  evaluateAdultVoiceGate,
  parseWhisperCommand,
  WhisperCommandEngine,
} from '../src/whisper-commands.ts';

const SAMPLE_RATE = 16_000;

function makeSine(
  freqHz: number,
  durationSec: number,
  amplitude: number,
  sampleRate = SAMPLE_RATE,
): Float32Array {
  const n = Math.round(durationSec * sampleRate);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    out[i] = amplitude * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
  }
  return out;
}

function makeHarmonicSignal(
  f0Hz: number,
  harmonics: readonly number[],
  durationSec: number,
  amplitude: number,
  sampleRate = SAMPLE_RATE,
): Float32Array {
  const n = Math.round(durationSec * sampleRate);
  const out = new Float32Array(n);
  const weightSum = harmonics.reduce((acc, w) => acc + Math.abs(w), 0) || 1;
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    let sum = 0;
    for (let h = 0; h < harmonics.length; h++) {
      sum += harmonics[h] * Math.sin(2 * Math.PI * f0Hz * (h + 1) * t);
    }
    out[i] = (amplitude * sum) / weightSum;
  }
  return out;
}

function makeWhiteNoise(durationSec: number, amplitude: number, seed = 1337): Float32Array {
  const n = Math.round(durationSec * SAMPLE_RATE);
  const out = new Float32Array(n);
  let state = seed >>> 0;
  for (let i = 0; i < n; i++) {
    state = (1_664_525 * state + 1_013_904_223) >>> 0;
    const u = (state / 0xffffffff) * 2 - 1;
    out[i] = amplitude * u;
  }
  return out;
}

function makeHungryCry(durationSec = 1.6): Float32Array {
  const n = Math.round(durationSec * SAMPLE_RATE);
  const out = new Float32Array(n);
  // Rhythmic 420 Hz cry with gradual 120 ms attack and warm low harmonics (mostly 250-1000 Hz).
  const cycleSec = 0.52;
  const activeSec = 0.4;
  for (let i = 0; i < n; i++) {
    const t = i / SAMPLE_RATE;
    const phase = t % cycleSec;
    if (phase >= activeSec) continue;
    let env = 1;
    if (phase < 0.12) env = phase / 0.12;
    else if (phase > activeSec - 0.08) env = (activeSec - phase) / 0.08;
    const f0 = 420 + 6 * Math.sin(2 * Math.PI * 2 * t);
    const sig =
      0.72 * Math.sin(2 * Math.PI * f0 * t) +
      0.22 * Math.sin(2 * Math.PI * f0 * 2 * t) +
      0.04 * Math.sin(2 * Math.PI * f0 * 3 * t);
    out[i] = 0.32 * env * sig;
  }
  return out;
}

function makeDiscomfortCry(durationSec = 1.4): Float32Array {
  const n = Math.round(durationSec * SAMPLE_RATE);
  const out = new Float32Array(n);
  // Abrupt 5 ms onset + high 640 Hz pitch + strong hyper-phonation energy in 1000-3500 Hz.
  for (let i = 0; i < n; i++) {
    const t = i / SAMPLE_RATE;
    if (t < 0.12) continue;
    const activeT = t - 0.12;
    const env = activeT < 0.005 ? activeT / 0.005 : 1;
    const sig =
      0.2 * Math.sin(2 * Math.PI * 640 * t) +
      0.32 * Math.sin(2 * Math.PI * 1_280 * t) +
      0.28 * Math.sin(2 * Math.PI * 1_920 * t) +
      0.2 * Math.sin(2 * Math.PI * 2_560 * t);
    out[i] = 0.55 * env * sig;
  }
  return out;
}

function makePlayfulBabble(durationSec = 1.6): Float32Array {
  const n = Math.round(durationSec * SAMPLE_RATE);
  const out = new Float32Array(n);
  // Distinct melodic syllables with strong pitch variation (320 -> 540 -> 360 -> 600 Hz) and warm spectrum.
  const syllables = [
    { start: 0.05, end: 0.35, f0: 320 },
    { start: 0.45, end: 0.75, f0: 540 },
    { start: 0.85, end: 1.15, f0: 360 },
    { start: 1.25, end: 1.55, f0: 600 },
  ];
  let phaseAcc = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SAMPLE_RATE;
    const syl = syllables.find((s) => t >= s.start && t <= s.end);
    if (!syl) continue;
    const u = (t - syl.start) / (syl.end - syl.start);
    const env = Math.sin(Math.PI * u);
    const instF0 = syl.f0 * (0.94 + 0.12 * u);
    phaseAcc += (2 * Math.PI * instF0) / SAMPLE_RATE;
    const sig = 0.75 * Math.sin(phaseAcc) + 0.2 * Math.sin(2 * phaseAcc);
    out[i] = 0.16 * env * sig;
  }
  return out;
}

function makeQuietRoom(durationSec = 0.8): Float32Array {
  return makeWhiteNoise(durationSec, 0.0005, 42);
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('cry-biometrics extracts distinct features and classifies synthetic cry/discomfort/babble/quiet signals', () => {
  const dir = makeTempDir('cunea-cry-test-');
  try {
    const learner = PersonalCryLearner.open(dir);

    const quiet = learner.classify(makeQuietRoom(), SAMPLE_RATE, 1_700_000_000_000);
    assert.equal(quiet.mood, 'quiet');
    assert.equal(quiet.personalized, false);
    assert.ok(quiet.features.rmsDb < -45);

    const discomfort = learner.classify(makeDiscomfortCry(), SAMPLE_RATE, 1_700_000_001_000);
    assert.equal(discomfort.mood, 'discomfort');
    assert.equal(discomfort.personalized, false);
    assert.ok(discomfort.features.hyperPhonationRatio > 0.55, `expected high hyperPhonationRatio, got ${discomfort.features.hyperPhonationRatio}`);
    assert.ok(discomfort.features.onsetSharpness > 0.5, `expected sharp onset, got ${discomfort.features.onsetSharpness}`);
    assert.ok(discomfort.features.f0Hz >= 580 && discomfort.features.f0Hz <= 700, `expected ~640 Hz, got ${discomfort.features.f0Hz}`);

    const hungry = learner.classify(makeHungryCry(), SAMPLE_RATE, 1_700_000_002_000);
    assert.equal(hungry.mood, 'hungry');
    assert.ok(hungry.features.f0Hz >= 380 && hungry.features.f0Hz <= 460, `expected ~420 Hz, got ${hungry.features.f0Hz}`);
    assert.ok(hungry.features.hyperPhonationRatio < 0.25, `expected low hyperPhonationRatio, got ${hungry.features.hyperPhonationRatio}`);

    const babble = learner.classify(makePlayfulBabble(), SAMPLE_RATE, 1_700_000_003_000);
    assert.equal(babble.mood, 'babble_happy');
    assert.ok(babble.features.f0Variability > 0.12, `expected high pitch variability, got ${babble.features.f0Variability}`);

    // Verify Int16Array input is supported cleanly.
    const hungryFloat = makeHungryCry(1.0);
    const hungryPcm16 = new Int16Array(hungryFloat.length);
    for (let i = 0; i < hungryFloat.length; i++) {
      hungryPcm16[i] = Math.round(hungryFloat[i] * 32_767);
    }
    const pcm16Features = extractCryFeatures(hungryPcm16, SAMPLE_RATE);
    assert.ok(pcm16Features.f0Hz >= 380 && pcm16Features.f0Hz <= 460);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cry-biometrics PersonalCryLearner adapts via parent feedback and persists securely with 0600 permissions', () => {
  const dir = makeTempDir('cunea-cry-persist-');
  try {
    const learner = PersonalCryLearner.open(dir);
    const sample = makeHungryCry();
    const baseline = learner.classify(sample, SAMPLE_RATE, 1_700_000_010_000);
    assert.equal(baseline.mood, 'hungry');
    assert.equal(baseline.personalized, false);

    // Parent teaches the model that for their baby, this exact cadence means gas_burp.
    learner.recordFeedback('gas_burp', baseline.features, 1_700_000_011_000);
    const afterOne = learner.classify(sample, SAMPLE_RATE, 1_700_000_012_000);
    assert.equal(afterOne.personalized, false);

    learner.recordFeedback('gas_burp', baseline.features, 1_700_000_013_000);
    const afterTwo = learner.classify(sample, SAMPLE_RATE, 1_700_000_014_000);
    assert.equal(afterTwo.personalized, true);
    assert.equal(afterTwo.mood, 'gas_burp');

    const profilePath = join(dir, 'cry-profile.json');
    const dirMode = statSync(dir).mode & 0o777;
    const fileMode = statSync(profilePath).mode & 0o777;
    assert.equal(dirMode, 0o700);
    assert.equal(fileMode, 0o600);

    // Reload from disk and verify learned centroids & summary survive restart.
    const reloaded = PersonalCryLearner.open(dir);
    const summary = reloaded.getProfileSummary();
    assert.equal(summary.feedbackCount, 2);
    assert.deepEqual(summary.calibratedMoods, ['gas_burp']);
    assert.equal(summary.recentFeedback.length, 2);

    const reloadedResult = reloaded.classify(sample, SAMPLE_RATE, 1_700_000_015_000);
    assert.equal(reloadedResult.personalized, true);
    assert.equal(reloadedResult.mood, 'gas_burp');

    // Verify O_NOFOLLOW rejects symlinked profile file.
    const symlinkDir = makeTempDir('cunea-cry-symlink-');
    try {
      symlinkSync(profilePath, join(symlinkDir, 'cry-profile.json'));
      assert.throws(() => PersonalCryLearner.open(symlinkDir), /symlink/i);
    } finally {
      rmSync(symlinkDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ear-safety implements exact IEC 61672-1 A-weighting curve and frequency-weighted dBA measurement', () => {
  assert.equal(AAP_SAFE_LIMIT_DBA, 50);
  assert.equal(AAP_CAUTION_LIMIT_DBA, 55);

  const w1000 = iec61672AWeightingDb(1_000);
  const w100 = iec61672AWeightingDb(100);
  const w31_5 = iec61672AWeightingDb(31.5);

  assert.ok(Math.abs(w1000 - 0.0) <= 0.1, `expected ~0.0 dB at 1000 Hz, got ${w1000}`);
  assert.ok(Math.abs(w100 - (-19.1)) <= 0.5, `expected ~-19.1 dB at 100 Hz, got ${w100}`);
  assert.ok(Math.abs(w31_5 - (-39.4)) <= 0.5, `expected ~-39.4 dB at 31.5 Hz, got ${w31_5}`);
  assert.equal(iec61672AWeightingDb(0), Number.NEGATIVE_INFINITY);

  // Equal-amplitude 100 Hz low rumble must produce ~19 dB lower dBA than 1000 Hz tone.
  const amp = 0.05;
  const tone1k = makeSine(1_000, 0.5, amp);
  const rumble100 = makeSine(100, 0.5, amp);

  const m1k = measureAWeightedDba(tone1k, SAMPLE_RATE, 94);
  const m100 = measureAWeightedDba(rumble100, SAMPLE_RATE, 94);

  assert.ok(Math.abs(m1k.peakFreqHz - 1_000) <= 10, `expected peak ~1000 Hz, got ${m1k.peakFreqHz}`);
  assert.ok(Math.abs(m100.peakFreqHz - 100) <= 10, `expected peak ~100 Hz, got ${m100.peakFreqHz}`);
  assert.ok(Math.abs(m1k.unweightedDb - m100.unweightedDb) <= 1.0, 'equal amplitude tones should have similar unweighted dB');
  assert.ok(Math.abs(m1k.dba - m1k.unweightedDb) <= 0.5, '1000 Hz dBA should match unweighted dB');

  const dbaDrop = m1k.dba - m100.dba;
  assert.ok(dbaDrop >= 17 && dbaDrop <= 21, `expected ~19.1 dBA drop at 100 Hz, got ${dbaDrop.toFixed(2)} dB`);
});

test('ear-safety CribEarSafetyMonitor tracks 8h Leq dose and throttles Sound Curtain when too_loud', () => {
  const monitor = new CribEarSafetyMonitor({ calibrationOffsetDb: 94 });
  const baseMs = 1_700_000_100_000;

  // Quiet ~42 dBA signal (amplitude ~0.0035 -> rmsDb ~ -52 dBFS -> ~42 dBA at 94 offset).
  const safeTone = makeSine(1_000, 1.0, 0.0035);
  const safeStatus = monitor.pushAudio(safeTone, SAMPLE_RATE, baseMs);
  assert.equal(safeStatus.tier, 'safe');
  assert.equal(safeStatus.shouldThrottleCurtain, false);
  assert.equal(safeStatus.recommendedGainScale, 1);
  assert.ok(safeStatus.currentDba < AAP_SAFE_LIMIT_DBA);

  // Loud ~68 dBA signal (amplitude 0.07 -> ~68 dBA at 94 offset) triggers too_loud throttle.
  const loudTone = makeSine(1_000, 1.0, 0.07);
  const loudStatus = monitor.pushAudio(loudTone, SAMPLE_RATE, baseMs + 1_000);
  assert.equal(loudStatus.tier, 'too_loud');
  assert.equal(loudStatus.shouldThrottleCurtain, true);
  assert.ok(loudStatus.recommendedGainScale < 1 && loudStatus.recommendedGainScale >= 0.1);
  assert.ok(loudStatus.currentDba >= AAP_CAUTION_LIMIT_DBA);
  assert.ok(loudStatus.leq8hDba > safeStatus.leq8hDba);
  assert.ok(loudStatus.dosePct > 0);

  // Adjusting calibration offset shifts subsequent readings cleanly.
  monitor.setCalibrationOffsetDb(74);
  const recalibrated = monitor.pushAudio(loudTone, SAMPLE_RATE, baseMs + 9 * 3_600_000);
  assert.equal(recalibrated.tier, 'safe');
  assert.equal(recalibrated.shouldThrottleCurtain, false);
  assert.equal(recalibrated.recommendedGainScale, 1);
});

test('whisper-commands evaluateAdultVoiceGate accepts 140 Hz adult speech and rejects 520 Hz baby cry & white noise', () => {
  const adultVoice = makeHarmonicSignal(140, [1.0, 0.7, 0.45, 0.25, 0.15], 0.5, 0.25);
  const adultGate = evaluateAdultVoiceGate(adultVoice, SAMPLE_RATE);
  assert.equal(adultGate.isAdultSpeechCandidate, true, adultGate.reason);
  assert.ok(adultGate.estimatedF0Hz >= 130 && adultGate.estimatedF0Hz <= 150, `expected ~140 Hz, got ${adultGate.estimatedF0Hz}`);

  const babyCry = makeHarmonicSignal(520, [1.0, 0.65, 0.4], 0.5, 0.35);
  const cryGate = evaluateAdultVoiceGate(babyCry, SAMPLE_RATE);
  assert.equal(cryGate.isAdultSpeechCandidate, false, cryGate.reason);
  assert.ok(cryGate.estimatedF0Hz > 380, `expected > 380 Hz baby cry pitch, got ${cryGate.estimatedF0Hz}`);

  const whiteNoise = makeWhiteNoise(0.5, 0.25, 999);
  const noiseGate = evaluateAdultVoiceGate(whiteNoise, SAMPLE_RATE);
  assert.equal(noiseGate.isAdultSpeechCandidate, false, noiseGate.reason);

  const silence = makeQuietRoom(0.4);
  const silenceGate = evaluateAdultVoiceGate(silence, SAMPLE_RATE);
  assert.equal(silenceGate.isAdultSpeechCandidate, false, silenceGate.reason);
});

test('whisper-commands parseWhisperCommand and WhisperCommandEngine parse 3 AM commands & care logs', () => {
  const nowMs = 1_700_000_200_000;

  const pause = parseWhisperCommand('Hey Cunea, pause 20 minutes', { requireWakeWord: true, nowMs });
  assert.equal(pause.recognized, true);
  assert.equal(pause.wakeWordMatched, true);
  assert.equal(pause.action, 'pause_alerts');
  assert.equal(pause.params.durationMinutes, 20);

  const rejectedNoWake = parseWhisperCommand('pause 20 minutes', { requireWakeWord: true, nowMs });
  assert.equal(rejectedNoWake.recognized, false);
  assert.equal(rejectedNoWake.wakeWordMatched, false);
  assert.equal(rejectedNoWake.action, 'unknown');

  const resume = parseWhisperCommand('resume alerts', { nowMs });
  assert.equal(resume.recognized, true);
  assert.equal(resume.action, 'resume_alerts');

  const brownNoise = parseWhisperCommand('cunea brown noise', { nowMs });
  assert.equal(brownNoise.recognized, true);
  assert.equal(brownNoise.wakeWordMatched, true);
  assert.equal(brownNoise.action, 'soothe_start');
  assert.equal(brownNoise.params.preset, 'brown_noise');

  const rain = parseWhisperCommand('rain sound', { nowMs });
  assert.equal(rain.recognized, true);
  assert.equal(rain.action, 'soothe_start');
  assert.equal(rain.params.preset, 'rain');

  const stop = parseWhisperCommand('stop sound', { nowMs });
  assert.equal(stop.recognized, true);
  assert.equal(stop.action, 'soothe_stop');

  const amber = parseWhisperCommand('amber light', { nowMs });
  assert.equal(amber.recognized, true);
  assert.equal(amber.action, 'amber_light');
  assert.equal(amber.params.enabled, true);

  const ack = parseWhisperCommand('I got it', { nowMs });
  assert.equal(ack.recognized, true);
  assert.equal(ack.action, 'ack_shift');

  const escalate = parseWhisperCommand('wake backup', { nowMs });
  assert.equal(escalate.recognized, true);
  assert.equal(escalate.action, 'escalate_backup');

  const bottle = parseWhisperCommand('4 oz bottle', { nowMs });
  assert.equal(bottle.recognized, true);
  assert.equal(bottle.action, 'care_log');
  assert.equal(bottle.careEvent?.kind, 'feed');
  assert.equal(bottle.careEvent?.amountOz, 4);

  const diaper = parseWhisperCommand('nursery, wet diaper', { nowMs });
  assert.equal(diaper.recognized, true);
  assert.equal(diaper.wakeWordMatched, true);
  assert.equal(diaper.action, 'care_log');
  assert.equal(diaper.careEvent?.kind, 'diaper');
  assert.equal(diaper.careEvent?.diaperKind, 'wet');

  const meds = parseWhisperCommand('tylenol 2.5 ml', { nowMs });
  assert.equal(meds.recognized, true);
  assert.equal(meds.action, 'care_log');
  assert.equal(meds.careEvent?.kind, 'meds');
  assert.equal(meds.careEvent?.medName, 'Tylenol');
  assert.equal(meds.careEvent?.dose, '2.5 ml');

  // Verify WhisperCommandEngine tracks enablement, wake-word policy, and last-25 rolling history.
  const engine = new WhisperCommandEngine({ enabled: true, requireWakeWord: false });
  for (let i = 0; i < 30; i++) {
    engine.processTranscript('shush on', { nowMs: nowMs + i * 1_000 });
  }
  const state = engine.getState();
  assert.equal(state.enabled, true);
  assert.equal(state.requireWakeWord, false);
  assert.equal(state.historyCount, 25);
  assert.equal(state.recentCommands.length, 25);
  assert.equal(state.lastCommand?.action, 'soothe_start');

  engine.setEnabled(false);
  const disabledResult = engine.processTranscript('pause alerts', { nowMs: nowMs + 40_000 });
  assert.equal(disabledResult.recognized, false);
  assert.equal(engine.getState().enabled, false);
});
