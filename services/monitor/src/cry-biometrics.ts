import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fft } from './acoustic-lab.ts';

export type CryMood = 'hungry' | 'overtired' | 'discomfort' | 'gas_burp' | 'babble_happy' | 'quiet';
export type CryFeedbackMood = Exclude<CryMood, 'quiet'>;

export interface CryAcousticFeatures {
  f0Hz: number;
  f0Variability: number;
  hyperPhonationRatio: number;
  voicedDutyCycle: number;
  rmsDb: number;
  spectralTilt: number;
  onsetSharpness: number;
}

export interface CryClassification {
  mood: CryMood;
  confidence: number;
  personalized: boolean;
  features: CryAcousticFeatures;
  explanation: string;
  recordedAt: string;
}

export interface CryFeedbackEntry {
  id: string;
  mood: CryFeedbackMood;
  features: CryAcousticFeatures;
  recordedAt: string;
}

export interface CryProfileSummary {
  feedbackCount: number;
  calibratedMoods: CryFeedbackMood[];
  lastClassification: CryClassification | null;
  recentFeedback: CryFeedbackEntry[];
}

interface StoredCryProfile {
  version: 1;
  feedback: CryFeedbackEntry[];
}

const DEFAULT_SAMPLE_RATE = 16_000;
const PCM16_SCALE = 32_768;
const FLOOR_DB = -90;
const INFANT_MIN_F0_HZ = 220;
const INFANT_MAX_F0_HZ = 900;
const MAX_FEEDBACK_HISTORY = 200;
const RECENT_FEEDBACK_LIMIT = 20;
const PROFILE_FILENAME = 'cry-profile.json';

const ACTIVE_MOODS: readonly CryFeedbackMood[] = [
  'hungry',
  'overtired',
  'discomfort',
  'gas_burp',
  'babble_happy',
];

const ACTIVE_MOOD_SET = new Set<string>(ACTIVE_MOODS);

// Standardized feature scales so distances across heterogeneous units remain balanced.
const FEATURE_SCALES: Readonly<CryAcousticFeatures> = {
  f0Hz: 110,
  f0Variability: 0.1,
  hyperPhonationRatio: 0.22,
  voicedDutyCycle: 0.22,
  rmsDb: 12,
  spectralTilt: 6,
  onsetSharpness: 0.25,
};

function validateSampleRate(sampleRate: number): void {
  if (!Number.isSafeInteger(sampleRate) || sampleRate < 1_000 || sampleRate > 384_000) {
    throw new RangeError('Audio sample rate must be an integer between 1,000 and 384,000 Hz.');
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function nextPowerOfTwo(n: number): number {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

function toNormalizedFloat64(pcm: Float32Array | Int16Array): Float64Array {
  const out = new Float64Array(pcm.length);
  if (pcm instanceof Int16Array) {
    for (let i = 0; i < pcm.length; i++) {
      out[i] = pcm[i] / PCM16_SCALE;
    }
  } else {
    for (let i = 0; i < pcm.length; i++) {
      const sample = pcm[i];
      out[i] = Number.isFinite(sample) ? sample : 0;
    }
  }
  return out;
}

function computeMeanAndPower(samples: Float64Array, start = 0, length = samples.length): { mean: number; power: number; db: number } {
  if (length <= 0) return { mean: 0, power: 0, db: FLOOR_DB };
  let sum = 0;
  let sq = 0;
  const end = start + length;
  for (let i = start; i < end; i++) {
    const v = samples[i];
    sum += v;
    sq += v * v;
  }
  const mean = sum / length;
  const power = Math.max(0, sq / length - mean * mean);
  const db = power > 0 ? Math.max(FLOOR_DB, 10 * Math.log10(power)) : FLOOR_DB;
  return { mean, power, db };
}

/**
 * Estimates fundamental frequency in [minHz, maxHz] via YIN cumulative mean
 * normalized difference function (CMNDF) with parabolic lag interpolation.
 */
function estimateFramePitchYin(
  samples: Float64Array,
  start: number,
  frameSize: number,
  mean: number,
  sampleRate: number,
  minHz: number,
  maxHz: number,
): { f0Hz: number; aperiodicity: number } | null {
  const half = Math.floor(frameSize / 2);
  const minLag = Math.max(2, Math.floor(sampleRate / maxHz));
  const maxLag = Math.min(half - 1, Math.ceil(sampleRate / minHz));
  if (maxLag <= minLag) return null;

  const diff = new Float64Array(maxLag + 1);
  for (let tau = 1; tau <= maxLag; tau++) {
    let sum = 0;
    for (let j = 0; j < half; j++) {
      const delta = (samples[start + j] - mean) - (samples[start + j + tau] - mean);
      sum += delta * delta;
    }
    diff[tau] = sum;
  }

  const cmndf = new Float64Array(maxLag + 1);
  cmndf[0] = 1;
  let runningSum = 0;
  for (let tau = 1; tau <= maxLag; tau++) {
    runningSum += diff[tau];
    cmndf[tau] = runningSum > 0 ? (diff[tau] * tau) / runningSum : 1;
  }

  // First local minimum below strict periodicity threshold avoids octave/subharmonic errors.
  let bestTau = -1;
  const strictThreshold = 0.2;
  for (let tau = minLag; tau <= maxLag; tau++) {
    if (cmndf[tau] < strictThreshold) {
      while (tau + 1 <= maxLag && cmndf[tau + 1] < cmndf[tau]) {
        tau++;
      }
      bestTau = tau;
      break;
    }
  }

  // Fallback to global minimum within infant vocal band if moderately periodic.
  if (bestTau === -1) {
    let minVal = 1;
    for (let tau = minLag; tau <= maxLag; tau++) {
      if (cmndf[tau] < minVal) {
        minVal = cmndf[tau];
        bestTau = tau;
      }
    }
    if (bestTau === -1 || minVal > 0.4) return null;
  }

  let refinedTau = bestTau;
  if (bestTau > minLag && bestTau < maxLag) {
    const s0 = cmndf[bestTau - 1];
    const s1 = cmndf[bestTau];
    const s2 = cmndf[bestTau + 1];
    const denom = 2 * (2 * s1 - s2 - s0);
    if (Math.abs(denom) > 1e-12) {
      refinedTau = bestTau + clamp((s2 - s0) / denom, -0.5, 0.5);
    }
  }

  const f0Hz = sampleRate / refinedTau;
  if (!Number.isFinite(f0Hz) || f0Hz < minHz || f0Hz > maxHz) return null;
  return { f0Hz, aperiodicity: cmndf[bestTau] };
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
}

function computeOnsetSharpness(samples: Float64Array, sampleRate: number): number {
  const envStep = Math.max(16, Math.round(sampleRate * 0.01)); // 10 ms sub-frames
  const count = Math.floor(samples.length / envStep);
  if (count < 2) return 0;

  const rmsEnv = new Float64Array(count);
  let peakRms = 0;
  for (let i = 0; i < count; i++) {
    const { power } = computeMeanAndPower(samples, i * envStep, envStep);
    const rms = Math.sqrt(power);
    rmsEnv[i] = rms;
    if (rms > peakRms) peakRms = rms;
  }

  if (peakRms < 1e-4) return 0;

  // Measure steepest 10 ms upward attack across the envelope (normalized to [0, 1]).
  let maxRise = 0;
  for (let i = 1; i < count; i++) {
    const rise = rmsEnv[i] - rmsEnv[i - 1];
    if (rise > maxRise) maxRise = rise;
  }
  return clamp(maxRise / peakRms, 0, 1);
}

/**
 * Pure DSP feature extractor for infant vocalizations.
 * Computes RMS dBFS, voiced duty cycle, YIN F0 pitch & variability (220–900 Hz),
 * FFT hyper-phonation ratio (1000–3500 Hz vs 250–1000 Hz), spectral tilt (dB/octave),
 * and attack/onset sharpness.
 */
export function extractCryFeatures(
  pcm: Float32Array | Int16Array,
  sampleRate = DEFAULT_SAMPLE_RATE,
): CryAcousticFeatures {
  validateSampleRate(sampleRate);
  const samples = toNormalizedFloat64(pcm);
  if (samples.length < 32) {
    return {
      f0Hz: 0,
      f0Variability: 0,
      hyperPhonationRatio: 0,
      voicedDutyCycle: 0,
      rmsDb: FLOOR_DB,
      spectralTilt: 0,
      onsetSharpness: 0,
    };
  }

  const overall = computeMeanAndPower(samples);
  const onsetSharpness = computeOnsetSharpness(samples, sampleRate);

  const frameSize = Math.min(samples.length, Math.max(256, Math.round(sampleRate * 0.032)));
  const hopSize = Math.max(64, Math.floor(frameSize / 2));
  const frameStarts: number[] = [];
  for (let start = 0; start + frameSize <= samples.length; start += hopSize) {
    frameStarts.push(start);
  }
  if (frameStarts.length === 0) frameStarts.push(0);

  const frameStats = frameStarts.map((start) => computeMeanAndPower(samples, start, frameSize));
  const peakFramePower = frameStats.reduce((max, s) => (s.power > max ? s.power : max), 0);
  const activePowerFloor = Math.max(10 ** (-48 / 10), peakFramePower * 0.02);

  const fftSize = Math.max(1_024, nextPowerOfTwo(frameSize));
  const real = new Float64Array(fftSize);
  const imag = new Float64Array(fftSize);
  const avgSpectrum = new Float64Array(fftSize / 2 + 1);
  const hann = Float64Array.from(
    { length: frameSize },
    (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / Math.max(1, frameSize - 1)),
  );

  const f0Values: number[] = [];
  let voicedFrames = 0;
  let activeFrames = 0;

  for (let idx = 0; idx < frameStarts.length; idx++) {
    const start = frameStarts[idx];
    const stat = frameStats[idx];
    if (stat.power < activePowerFloor) continue;
    activeFrames++;

    const pitch = estimateFramePitchYin(
      samples,
      start,
      frameSize,
      stat.mean,
      sampleRate,
      INFANT_MIN_F0_HZ,
      INFANT_MAX_F0_HZ,
    );
    if (pitch && pitch.aperiodicity <= 0.35) {
      voicedFrames++;
      f0Values.push(pitch.f0Hz);
    }

    real.fill(0);
    imag.fill(0);
    for (let i = 0; i < frameSize; i++) {
      real[i] = (samples[start + i] - stat.mean) * hann[i];
    }
    fft(real, imag);
    for (let bin = 1; bin < avgSpectrum.length; bin++) {
      avgSpectrum[bin] += real[bin] * real[bin] + imag[bin] * imag[bin];
    }
  }

  const voicedDutyCycle = frameStarts.length > 0 ? clamp(voicedFrames / frameStarts.length, 0, 1) : 0;

  let f0Hz = 0;
  let f0Variability = 0;
  if (f0Values.length > 0) {
    f0Hz = median(f0Values);
    if (f0Values.length >= 2) {
      const meanF0 = f0Values.reduce((sum, v) => sum + v, 0) / f0Values.length;
      const variance = f0Values.reduce((sum, v) => sum + (v - meanF0) ** 2, 0) / f0Values.length;
      f0Variability = meanF0 > 0 ? clamp(Math.sqrt(variance) / meanF0, 0, 1) : 0;
    }
  }

  let lowVocalEnergy = 0;
  let hyperPhonationEnergy = 0;
  let spectralTilt = 0;

  if (activeFrames > 0) {
    const binHz = sampleRate / fftSize;
    const invFrames = 1 / activeFrames;
    let maxBandBinPower = 0;
    const tiltX: number[] = [];
    const tiltY: number[] = [];

    for (let bin = 1; bin < avgSpectrum.length; bin++) {
      avgSpectrum[bin] *= invFrames;
      const hz = bin * binHz;
      const p = avgSpectrum[bin];
      if (hz >= 250 && hz <= 1_000) {
        lowVocalEnergy += p;
      } else if (hz > 1_000 && hz <= 3_500) {
        hyperPhonationEnergy += p;
      }
      if (hz >= 250 && hz <= 4_000 && p > maxBandBinPower) {
        maxBandBinPower = p;
      }
    }

    if (maxBandBinPower > 0) {
      const binFloor = maxBandBinPower * 1e-6;
      for (let bin = 1; bin < avgSpectrum.length; bin++) {
        const hz = bin * binHz;
        if (hz < 250 || hz > 4_000) continue;
        const p = Math.max(avgSpectrum[bin], binFloor);
        tiltX.push(Math.log2(hz / 250));
        tiltY.push(10 * Math.log10(p));
      }
      if (tiltX.length >= 2) {
        const n = tiltX.length;
        let sumX = 0;
        let sumY = 0;
        let sumXY = 0;
        let sumXX = 0;
        for (let i = 0; i < n; i++) {
          sumX += tiltX[i];
          sumY += tiltY[i];
          sumXY += tiltX[i] * tiltY[i];
          sumXX += tiltX[i] * tiltX[i];
        }
        const denom = n * sumXX - sumX * sumX;
        if (Math.abs(denom) > 1e-12) {
          spectralTilt = clamp((n * sumXY - sumX * sumY) / denom, -30, 30);
        }
      }
    }
  }

  const bandTotal = lowVocalEnergy + hyperPhonationEnergy;
  const hyperPhonationRatio = bandTotal > 0 ? clamp(hyperPhonationEnergy / bandTotal, 0, 1) : 0;

  return {
    f0Hz: roundTo(f0Hz, 2),
    f0Variability: roundTo(f0Variability, 4),
    hyperPhonationRatio: roundTo(hyperPhonationRatio, 4),
    voicedDutyCycle: roundTo(voicedDutyCycle, 4),
    rmsDb: roundTo(overall.db, 2),
    spectralTilt: roundTo(spectralTilt, 2),
    onsetSharpness: roundTo(onsetSharpness, 4),
  };
}

function gaussianAffinity(value: number, target: number, width: number): number {
  const z = (value - target) / width;
  return Math.exp(-0.5 * z * z);
}

function computeHeuristicScores(features: CryAcousticFeatures): Record<CryFeedbackMood, number> {
  // Discomfort: sharp attack, high hyper-phonation (1-3.5 kHz), higher pitch, loud, flatter/positive tilt.
  const discomfort = clamp(
    0.34 * clamp((features.hyperPhonationRatio - 0.25) / 0.45, 0, 1) +
      0.28 * clamp((features.onsetSharpness - 0.22) / 0.48, 0, 1) +
      0.16 * clamp((features.f0Hz - 460) / 220, 0, 1) +
      0.12 * clamp((features.rmsDb + 28) / 18, 0, 1) +
      0.1 * clamp((features.spectralTilt + 8) / 12, 0, 1),
    0,
    1,
  );

  // Babble / happy: high pitch variability (melodic glides), low hyper-phonation, warm harmonics.
  const babbleHappy = clamp(
    0.48 * clamp((features.f0Variability - 0.045) / 0.12, 0, 1) +
      0.24 * clamp((0.45 - features.hyperPhonationRatio) / 0.35, 0, 1) +
      0.16 * gaussianAffinity(features.f0Hz, 440, 170) +
      0.12 * gaussianAffinity(features.rmsDb, -20, 12),
    0,
    1,
  );

  // Hungry: rhythmic moderate-F0 voiced cadence, sustained duty cycle, low pitch variability, moderate onset.
  const hungry = clamp(
    0.3 * clamp((features.voicedDutyCycle - 0.38) / 0.42, 0, 1) +
      0.22 * gaussianAffinity(features.f0Hz, 420, 115) +
      0.18 * clamp((0.42 - features.hyperPhonationRatio) / 0.32, 0, 1) +
      0.15 * clamp((0.1 - features.f0Variability) / 0.09, 0, 1) +
      0.15 * clamp((features.rmsDb + 26) / 14, 0, 1) * clamp((0.55 - features.onsetSharpness) / 0.4, 0.25, 1),
    0,
    1,
  );

  // Overtired: lower energy, intermittent breathy vocalization, soft onset, lower hyper-phonation.
  const overtired = clamp(
    0.34 * clamp((-20 - features.rmsDb) / 18, 0, 1) +
      0.26 * clamp((0.6 - features.voicedDutyCycle) / 0.45, 0, 1) +
      0.22 * clamp((0.4 - features.onsetSharpness) / 0.35, 0, 1) +
      0.18 * clamp((0.42 - features.hyperPhonationRatio) / 0.32, 0, 1),
    0,
    1,
  );

  // Gas / burp: strained mid-burst with moderate hyper-phonation, bursty duty cycle, strained low-mid pitch.
  const gasBurp = clamp(
    0.26 * gaussianAffinity(features.hyperPhonationRatio, 0.42, 0.16) +
      0.24 * gaussianAffinity(features.voicedDutyCycle, 0.34, 0.18) +
      0.2 * gaussianAffinity(features.onsetSharpness, 0.38, 0.2) +
      0.16 * gaussianAffinity(features.f0Hz, 350, 110) +
      0.14 * clamp((features.rmsDb + 28) / 16, 0, 1),
    0,
    1,
  );

  return {
    hungry,
    overtired,
    discomfort,
    gas_burp: gasBurp,
    babble_happy: babbleHappy,
  };
}

function standardizedDistance(a: CryAcousticFeatures, b: CryAcousticFeatures): number {
  const diffs = [
    (a.f0Hz - b.f0Hz) / FEATURE_SCALES.f0Hz,
    (a.f0Variability - b.f0Variability) / FEATURE_SCALES.f0Variability,
    (a.hyperPhonationRatio - b.hyperPhonationRatio) / FEATURE_SCALES.hyperPhonationRatio,
    (a.voicedDutyCycle - b.voicedDutyCycle) / FEATURE_SCALES.voicedDutyCycle,
    (a.rmsDb - b.rmsDb) / FEATURE_SCALES.rmsDb,
    (a.spectralTilt - b.spectralTilt) / FEATURE_SCALES.spectralTilt,
    (a.onsetSharpness - b.onsetSharpness) / FEATURE_SCALES.onsetSharpness,
  ];
  let sumSq = 0;
  for (const d of diffs) sumSq += d * d;
  return Math.sqrt(sumSq);
}

function isValidFeatures(value: unknown): value is CryAcousticFeatures {
  if (!value || typeof value !== 'object') return false;
  const raw = value as Record<string, unknown>;
  const keys: ReadonlyArray<keyof CryAcousticFeatures> = [
    'f0Hz',
    'f0Variability',
    'hyperPhonationRatio',
    'voicedDutyCycle',
    'rmsDb',
    'spectralTilt',
    'onsetSharpness',
  ];
  return keys.every((key) => typeof raw[key] === 'number' && Number.isFinite(raw[key]));
}

function cloneFeatures(features: CryAcousticFeatures): CryAcousticFeatures {
  return {
    f0Hz: features.f0Hz,
    f0Variability: features.f0Variability,
    hyperPhonationRatio: features.hyperPhonationRatio,
    voicedDutyCycle: features.voicedDutyCycle,
    rmsDb: features.rmsDb,
    spectralTilt: features.spectralTilt,
    onsetSharpness: features.onsetSharpness,
  };
}

function parseStoredFeedbackEntry(value: unknown): CryFeedbackEntry | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.id !== 'string' ||
    !raw.id.trim() ||
    typeof raw.mood !== 'string' ||
    !ACTIVE_MOOD_SET.has(raw.mood) ||
    !isValidFeatures(raw.features) ||
    typeof raw.recordedAt !== 'string' ||
    !Number.isFinite(Date.parse(raw.recordedAt))
  ) {
    return null;
  }
  return {
    id: raw.id,
    mood: raw.mood as CryFeedbackMood,
    features: cloneFeatures(raw.features),
    recordedAt: raw.recordedAt,
  };
}

function ensurePrivateDir(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dirPath);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Refusing to use non-directory or symlink data path: ${dirPath}`);
  }
  chmodSync(dirPath, 0o700);
}

function readProfileNoFollow(filePath: string): CryFeedbackEntry[] {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    fd = openSync(filePath, flags);
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`Cry profile path is not a regular file: ${filePath}`);
    }
    const raw = readFileSync(fd, 'utf8');
    const parsed = JSON.parse(raw) as Partial<StoredCryProfile>;
    if (!parsed || !Array.isArray(parsed.feedback)) return [];
    const entries: CryFeedbackEntry[] = [];
    for (const item of parsed.feedback) {
      const valid = parseStoredFeedbackEntry(item);
      if (valid) entries.push(valid);
    }
    return entries.slice(-MAX_FEEDBACK_HISTORY);
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') return [];
    if (err.code === 'ELOOP') {
      throw new Error(`Refusing to read symlinked cry profile: ${filePath}`, { cause: error });
    }
    if (error instanceof SyntaxError) return [];
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function writeProfileAtomically(dataDir: string, filePath: string, entries: readonly CryFeedbackEntry[]): void {
  ensurePrivateDir(dataDir);
  try {
    const existing = lstatSync(filePath);
    if (existing.isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symlinked cry profile: ${filePath}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  const payload: StoredCryProfile = {
    version: 1,
    feedback: [...entries],
  };
  const serialized = JSON.stringify(payload, null, 2) + '\n';
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  const writeFlags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (fsConstants.O_NOFOLLOW ?? 0);

  let fd: number | undefined;
  try {
    fd = openSync(tempPath, writeFlags, 0o600);
    writeFileSync(fd, serialized, 'utf8');
    fchmodSync(fd, 0o600);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tempPath, filePath);
    chmodSync(filePath, 0o600);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Best-effort fd cleanup.
      }
    }
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // Best-effort temp cleanup.
    }
    throw error;
  }
}

function buildExplanation(mood: CryMood, features: CryAcousticFeatures, personalized: boolean): string {
  const prefix = personalized ? 'Personalized cry profile: ' : 'Acoustic baseline: ';
  switch (mood) {
    case 'quiet':
      return `Nursery audio is quiet (${features.rmsDb.toFixed(1)} dBFS).`;
    case 'discomfort':
      return `${prefix}sharp onset (${features.onsetSharpness.toFixed(2)}) and elevated hyper-phonation (${(features.hyperPhonationRatio * 100).toFixed(0)}%) around ${Math.round(features.f0Hz)} Hz.`;
    case 'hungry':
      return `${prefix}steady rhythmic vocal cadence (${(features.voicedDutyCycle * 100).toFixed(0)}% voiced) around ${Math.round(features.f0Hz)} Hz.`;
    case 'overtired':
      return `${prefix}softer intermittent vocalization (${features.rmsDb.toFixed(1)} dBFS, ${(features.voicedDutyCycle * 100).toFixed(0)}% voiced).`;
    case 'babble_happy':
      return `${prefix}melodic pitch variation (${(features.f0Variability * 100).toFixed(1)}%) with warm low hyper-phonation (${(features.hyperPhonationRatio * 100).toFixed(0)}%).`;
    case 'gas_burp':
      return `${prefix}strained mid-energy burst (${Math.round(features.f0Hz)} Hz, ${(features.hyperPhonationRatio * 100).toFixed(0)}% upper harmonics).`;
  }
}

/**
 * Self-learning per-baby cry biometrics classifier.
 * Blends acoustic F0 / hyper-phonation heuristics with parent-labeled prototype
 * centroids persisted privately in `<dataDir>/cry-profile.json`.
 */
export class PersonalCryLearner {
  readonly #dataDir: string;
  readonly #filePath: string;
  #feedback: CryFeedbackEntry[];
  #lastClassification: CryClassification | null = null;

  private constructor(dataDir: string, feedback: CryFeedbackEntry[]) {
    this.#dataDir = dataDir;
    this.#filePath = join(dataDir, PROFILE_FILENAME);
    this.#feedback = feedback;
  }

  static open(dataDir: string): PersonalCryLearner {
    if (typeof dataDir !== 'string' || !dataDir.trim()) {
      throw new Error('PersonalCryLearner.open requires a non-empty dataDir path.');
    }
    ensurePrivateDir(dataDir);
    const filePath = join(dataDir, PROFILE_FILENAME);
    const feedback = readProfileNoFollow(filePath);
    return new PersonalCryLearner(dataDir, feedback);
  }

  classify(
    pcm: Float32Array | Int16Array,
    sampleRate = DEFAULT_SAMPLE_RATE,
    nowMs = Date.now(),
  ): CryClassification {
    const features = extractCryFeatures(pcm, sampleRate);
    const recordedAt = new Date(Number.isFinite(nowMs) ? nowMs : Date.now()).toISOString();

    if (features.rmsDb < -45 || (features.voicedDutyCycle < 0.04 && features.rmsDb < -38)) {
      const confidence = clamp(0.85 + 0.13 * clamp((-45 - features.rmsDb) / 25, 0, 1), 0.85, 0.99);
      const classification: CryClassification = {
        mood: 'quiet',
        confidence: roundTo(confidence, 3),
        personalized: false,
        features,
        explanation: buildExplanation('quiet', features, false),
        recordedAt,
      };
      this.#lastClassification = classification;
      return classification;
    }

    const heuristicScores = computeHeuristicScores(features);
    const personalized = this.#feedback.length >= 2;
    const finalScores: Record<CryFeedbackMood, number> = { ...heuristicScores };

    if (personalized) {
      const centroids = this.#computeCentroids();
      const similarities = new Map<CryFeedbackMood, number>();
      let bestSimilarity = 0;

      for (const [mood, centroid] of centroids.entries()) {
        const dist = standardizedDistance(features, centroid);
        const sim = Math.exp(-0.5 * (dist * dist) / 2.2);
        similarities.set(mood, sim);
        if (sim > bestSimilarity) bestSimilarity = sim;
      }

      const alpha = Math.min(0.85, 0.5 + 0.08 * this.#feedback.length);
      for (const mood of ACTIVE_MOODS) {
        const sim = similarities.get(mood);
        if (sim !== undefined) {
          finalScores[mood] = (1 - alpha) * heuristicScores[mood] + alpha * sim;
        } else {
          finalScores[mood] = (1 - alpha * bestSimilarity) * heuristicScores[mood];
        }
      }
    }

    let bestMood: CryFeedbackMood = 'hungry';
    let bestScore = -1;
    let secondScore = -1;
    for (const mood of ACTIVE_MOODS) {
      const score = finalScores[mood];
      if (score > bestScore) {
        secondScore = bestScore;
        bestScore = score;
        bestMood = mood;
      } else if (score > secondScore) {
        secondScore = score;
      }
    }

    const margin = Math.max(0, bestScore - Math.max(0, secondScore));
    const confidence = clamp(0.45 + 0.35 * bestScore + 0.3 * margin, 0.35, 0.99);
    const classification: CryClassification = {
      mood: bestMood,
      confidence: roundTo(confidence, 3),
      personalized,
      features,
      explanation: buildExplanation(bestMood, features, personalized),
      recordedAt,
    };
    this.#lastClassification = classification;
    return classification;
  }

  recordFeedback(
    mood: CryFeedbackMood,
    features: CryAcousticFeatures,
    nowMs = Date.now(),
  ): CryFeedbackEntry {
    if (!ACTIVE_MOOD_SET.has(mood)) {
      throw new RangeError(`Unsupported cry feedback mood: ${String(mood)}`);
    }
    if (!isValidFeatures(features)) {
      throw new TypeError('Cry feedback requires finite acoustic features.');
    }

    const entry: CryFeedbackEntry = {
      id: randomUUID(),
      mood,
      features: cloneFeatures(features),
      recordedAt: new Date(Number.isFinite(nowMs) ? nowMs : Date.now()).toISOString(),
    };

    this.#feedback.push(entry);
    if (this.#feedback.length > MAX_FEEDBACK_HISTORY) {
      this.#feedback = this.#feedback.slice(-MAX_FEEDBACK_HISTORY);
    }

    writeProfileAtomically(this.#dataDir, this.#filePath, this.#feedback);
    return { ...entry, features: cloneFeatures(entry.features) };
  }

  getProfileSummary(): CryProfileSummary {
    const calibratedSet = new Set<CryFeedbackMood>();
    for (const entry of this.#feedback) {
      calibratedSet.add(entry.mood);
    }
    const calibratedMoods = ACTIVE_MOODS.filter((mood) => calibratedSet.has(mood));
    const recentFeedback = this.#feedback
      .slice(-RECENT_FEEDBACK_LIMIT)
      .reverse()
      .map((entry) => ({ ...entry, features: cloneFeatures(entry.features) }));

    return {
      feedbackCount: this.#feedback.length,
      calibratedMoods,
      lastClassification: this.#lastClassification
        ? {
            ...this.#lastClassification,
            features: cloneFeatures(this.#lastClassification.features),
          }
        : null,
      recentFeedback,
    };
  }

  #computeCentroids(): Map<CryFeedbackMood, CryAcousticFeatures> {
    const sums = new Map<CryFeedbackMood, { count: number; acc: CryAcousticFeatures }>();
    for (const entry of this.#feedback) {
      const existing = sums.get(entry.mood);
      if (!existing) {
        sums.set(entry.mood, { count: 1, acc: cloneFeatures(entry.features) });
      } else {
        existing.count++;
        existing.acc.f0Hz += entry.features.f0Hz;
        existing.acc.f0Variability += entry.features.f0Variability;
        existing.acc.hyperPhonationRatio += entry.features.hyperPhonationRatio;
        existing.acc.voicedDutyCycle += entry.features.voicedDutyCycle;
        existing.acc.rmsDb += entry.features.rmsDb;
        existing.acc.spectralTilt += entry.features.spectralTilt;
        existing.acc.onsetSharpness += entry.features.onsetSharpness;
      }
    }

    const centroids = new Map<CryFeedbackMood, CryAcousticFeatures>();
    for (const [mood, { count, acc }] of sums.entries()) {
      centroids.set(mood, {
        f0Hz: acc.f0Hz / count,
        f0Variability: acc.f0Variability / count,
        hyperPhonationRatio: acc.hyperPhonationRatio / count,
        voicedDutyCycle: acc.voicedDutyCycle / count,
        rmsDb: acc.rmsDb / count,
        spectralTilt: acc.spectralTilt / count,
        onsetSharpness: acc.onsetSharpness / count,
      });
    }
    return centroids;
  }
}
