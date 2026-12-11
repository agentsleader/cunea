import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fft } from './acoustic-lab.ts';

export type SoundPcmInput = Buffer | Int16Array;

export interface LearnedSoundProfile {
  id: string;
  name: string;
  sampleCount: number;
  centroid: number[];
  threshold: number;
  createdAt: string;
  updatedAt: string;
}

export interface SoundMatchResult {
  profileId: string;
  name: string;
  similarity: number;
  matchedAt: string;
}

export interface TrainSoundOptions {
  id?: string;
  sampleRate?: number;
  threshold?: number;
  nowMs?: number;
}

export interface MatchAudioOptions {
  sampleRate?: number;
  nowMs?: number;
}

export interface CustomSoundLearnerOptions {
  dataDir?: string;
  filePath?: string;
  sampleRate?: number;
  cooldownMs?: number;
  defaultThreshold?: number;
  onMatch?: (result: SoundMatchResult) => void;
}

export const DEFAULT_SAMPLE_RATE = 16_000;
export const MFCC_FRAME_SIZE = 512;
export const MFCC_HOP_SIZE = 256;
export const MEL_FILTER_COUNT = 24;
export const MFCC_COEFF_COUNT = 13;
export const SIGNATURE_DIMENSION = MFCC_COEFF_COUNT + 2; // 13 MFCCs + spectral centroid + ZCR

const PCM_SCALE = 32_768;
const MEL_MIN_HZ = 100;
const MEL_MAX_HZ = 7_600;
const ABS_SILENCE_RMS = 0.005; // ~ -46 dBFS
const RELATIVE_ACTIVE_RATIO = 0.15;
const DYNAMIC_RANGE_FLOOR = 1e-6;
const MIN_ENERGY_FLOOR = 1e-12;
const AUX_FEATURE_WEIGHT = 3.0;
const DEFAULT_COOLDOWN_MS = 10_000;
const DEFAULT_THRESHOLD = 0.88;
const MIN_ADAPTIVE_THRESHOLD = 0.8;
const MAX_ADAPTIVE_THRESHOLD = 0.92;
const MAX_PROFILES = 64;
const PROFILE_FILENAME = 'sound-fingerprints.json';
const STORAGE_VERSION = 1;

interface SparseMelFilter {
  startBin: number;
  endBin: number;
  weights: Float64Array;
}

// Precomputed 512-sample Hann window for zero-allocation frame windowing.
const HANN_WINDOW = Float64Array.from(
  { length: MFCC_FRAME_SIZE },
  (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (MFCC_FRAME_SIZE - 1)),
);

// Precomputed orthonormal Type-II DCT basis for cepstral coefficients c1..c13
// (omitting c0 removes uniform log-gain DC offset so unrelated tonal sounds cannot correlate via silence bins).
const DCT_MATRIX = (() => {
  const table = new Float64Array(MFCC_COEFF_COUNT * MEL_FILTER_COUNT);
  const scale = Math.sqrt(2 / MEL_FILTER_COUNT);
  for (let k = 1; k <= MFCC_COEFF_COUNT; k++) {
    const rowOffset = (k - 1) * MEL_FILTER_COUNT;
    for (let m = 0; m < MEL_FILTER_COUNT; m++) {
      table[rowOffset + m] = scale * Math.cos((Math.PI * k * (m + 0.5)) / MEL_FILTER_COUNT);
    }
  }
  return table;
})();

const melFilterbankCache = new Map<number, readonly SparseMelFilter[]>();

function validateSampleRate(sampleRate: number): void {
  if (!Number.isSafeInteger(sampleRate) || sampleRate < 4_000 || sampleRate > 192_000) {
    throw new RangeError('Sample rate must be an integer between 4,000 and 192,000 Hz.');
  }
}

function hzToMel(hz: number): number {
  return 2_595 * Math.log10(1 + hz / 700);
}

function melToHz(mel: number): number {
  return 700 * (10 ** (mel / 2_595) - 1);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function getMelFilterbank(sampleRate: number): readonly SparseMelFilter[] {
  const cached = melFilterbankCache.get(sampleRate);
  if (cached) return cached;

  const nyquist = sampleRate / 2;
  const minHz = Math.min(MEL_MIN_HZ, nyquist * 0.1);
  const maxHz = Math.min(MEL_MAX_HZ, nyquist - 50);
  const minMel = hzToMel(minHz);
  const maxMel = hzToMel(maxHz);
  const melPoints = new Float64Array(MEL_FILTER_COUNT + 2);

  for (let i = 0; i < melPoints.length; i++) {
    melPoints[i] = melToHz(minMel + ((maxMel - minMel) * i) / (MEL_FILTER_COUNT + 1));
  }

  const binHz = sampleRate / MFCC_FRAME_SIZE;
  const maxBin = MFCC_FRAME_SIZE / 2;
  const filters: SparseMelFilter[] = [];

  for (let m = 0; m < MEL_FILTER_COUNT; m++) {
    const leftHz = melPoints[m];
    const centerHz = melPoints[m + 1];
    const rightHz = melPoints[m + 2];

    const startBin = Math.max(1, Math.floor(leftHz / binHz));
    const endBin = Math.min(maxBin, Math.ceil(rightHz / binHz));
    const length = Math.max(1, endBin - startBin + 1);
    const weights = new Float64Array(length);
    let weightSum = 0;

    for (let bin = startBin; bin <= endBin; bin++) {
      const freq = bin * binHz;
      let weight = 0;
      if (freq > leftHz && freq <= centerHz && centerHz > leftHz) {
        weight = (freq - leftHz) / (centerHz - leftHz);
      } else if (freq > centerHz && freq < rightHz && rightHz > centerHz) {
        weight = (rightHz - freq) / (rightHz - centerHz);
      }
      weights[bin - startBin] = weight;
      weightSum += weight;
    }

    // Fallback to nearest center bin if filter width falls between coarse bins at very high sample rates.
    if (weightSum <= 0) {
      const centerBin = clamp(Math.round(centerHz / binHz), startBin, endBin);
      weights[centerBin - startBin] = 1;
      weightSum = 1;
    }

    // Slaney-style unit-sum area normalization keeps broadband white noise flat across Mel bands.
    const invSum = 1 / weightSum;
    for (let i = 0; i < length; i++) {
      weights[i] *= invSum;
    }

    filters.push({ startBin, endBin, weights });
  }

  melFilterbankCache.set(sampleRate, filters);
  return filters;
}

function toNormalizedSamples(pcm: SoundPcmInput): Float64Array {
  if (Buffer.isBuffer(pcm)) {
    const count = Math.floor(pcm.length / 2);
    const out = new Float64Array(count);
    for (let i = 0; i < count; i++) {
      out[i] = pcm.readInt16LE(i * 2) / PCM_SCALE;
    }
    return out;
  }
  const out = new Float64Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) {
    out[i] = pcm[i] / PCM_SCALE;
  }
  return out;
}

function l2Normalize(vector: readonly number[]): number[] {
  let sumSq = 0;
  for (let i = 0; i < vector.length; i++) {
    const v = vector[i];
    sumSq += v * v;
  }
  if (sumSq <= 1e-24) {
    return new Array<number>(vector.length).fill(0);
  }
  const invNorm = 1 / Math.sqrt(sumSq);
  const normalized = new Array<number>(vector.length);
  for (let i = 0; i < vector.length; i++) {
    normalized[i] = vector[i] * invNorm;
  }
  return normalized;
}

function vectorNorm(vector: readonly number[]): number {
  let sumSq = 0;
  for (let i = 0; i < vector.length; i++) {
    sumSq += vector[i] * vector[i];
  }
  return Math.sqrt(sumSq);
}

/**
 * Extracts a 15-dimensional L2-normalized acoustic fingerprint from 16 kHz mono s16le PCM:
 * - Hann-windowed 512-sample frames (50% hop)
 * - Radix-2 FFT power spectrum
 * - 24 area-normalized triangular Mel filterbanks (100 Hz – 7600 Hz)
 * - Log-Mel energy + Type-II DCT (13 MFCCs averaged across active frames)
 * - Averaged normalized spectral centroid and zero-crossing rate
 *
 * Returns a zero vector when the audio clip contains only silence.
 */
export function extractMfccSignature(pcm: SoundPcmInput, sampleRate = DEFAULT_SAMPLE_RATE): number[] {
  validateSampleRate(sampleRate);
  const samples = toNormalizedSamples(pcm);
  const totalSamples = samples.length;
  if (totalSamples < 64) {
    return new Array<number>(SIGNATURE_DIMENSION).fill(0);
  }

  const frameCount = totalSamples >= MFCC_FRAME_SIZE
    ? Math.floor((totalSamples - MFCC_FRAME_SIZE) / MFCC_HOP_SIZE) + 1
    : 1;

  const frameMeans = new Float64Array(frameCount);
  const frameRms = new Float64Array(frameCount);
  let peakRms = 0;

  for (let f = 0; f < frameCount; f++) {
    const start = f * MFCC_HOP_SIZE;
    const available = Math.min(MFCC_FRAME_SIZE, totalSamples - start);
    let sum = 0;
    let sumSq = 0;
    for (let i = 0; i < available; i++) {
      const s = samples[start + i];
      sum += s;
      sumSq += s * s;
    }
    const mean = sum / available;
    const variance = Math.max(0, sumSq / available - mean * mean);
    const rms = Math.sqrt(variance);
    frameMeans[f] = mean;
    frameRms[f] = rms;
    if (rms > peakRms) peakRms = rms;
  }

  if (peakRms < ABS_SILENCE_RMS) {
    return new Array<number>(SIGNATURE_DIMENSION).fill(0);
  }

  const activeThreshold = Math.max(ABS_SILENCE_RMS, peakRms * RELATIVE_ACTIVE_RATIO);
  const filters = getMelFilterbank(sampleRate);
  const halfBins = MFCC_FRAME_SIZE / 2;
  const binHz = sampleRate / MFCC_FRAME_SIZE;
  const nyquist = sampleRate / 2;

  const real = new Float64Array(MFCC_FRAME_SIZE);
  const imag = new Float64Array(MFCC_FRAME_SIZE);
  const power = new Float64Array(halfBins + 1);
  const melEnergies = new Float64Array(MEL_FILTER_COUNT);
  const logMel = new Float64Array(MEL_FILTER_COUNT);
  const mfccAccum = new Float64Array(MFCC_COEFF_COUNT);

  let centroidAccum = 0;
  let zcrAccum = 0;
  let activeFrames = 0;

  for (let f = 0; f < frameCount; f++) {
    const rms = frameRms[f];
    if (rms < activeThreshold) continue;

    const start = f * MFCC_HOP_SIZE;
    const available = Math.min(MFCC_FRAME_SIZE, totalSamples - start);
    const mean = frameMeans[f];
    const invRms = 1 / rms;

    imag.fill(0);
    let crossings = 0;
    let prevCentered = 0;

    for (let i = 0; i < available; i++) {
      const centered = (samples[start + i] - mean) * invRms;
      if (i > 0 && ((centered >= 0 && prevCentered < 0) || (centered < 0 && prevCentered >= 0))) {
        crossings++;
      }
      prevCentered = centered;
      real[i] = centered * HANN_WINDOW[i];
    }
    for (let i = available; i < MFCC_FRAME_SIZE; i++) {
      real[i] = 0;
    }

    fft(real, imag);

    let totalSpecPower = 0;
    let weightedFreqSum = 0;
    for (let bin = 1; bin <= halfBins; bin++) {
      const p = real[bin] * real[bin] + imag[bin] * imag[bin];
      power[bin] = p;
      totalSpecPower += p;
      weightedFreqSum += bin * binHz * p;
    }

    if (totalSpecPower <= MIN_ENERGY_FLOOR) continue;

    let maxMelEnergy = 0;
    for (let m = 0; m < MEL_FILTER_COUNT; m++) {
      const filter = filters[m];
      let energy = 0;
      const weights = filter.weights;
      for (let bin = filter.startBin, wi = 0; bin <= filter.endBin; bin++, wi++) {
        energy += power[bin] * weights[wi];
      }
      melEnergies[m] = energy;
      if (energy > maxMelEnergy) maxMelEnergy = energy;
    }

    const energyFloor = Math.max(maxMelEnergy * DYNAMIC_RANGE_FLOOR, MIN_ENERGY_FLOOR);
    for (let m = 0; m < MEL_FILTER_COUNT; m++) {
      logMel[m] = Math.log(Math.max(melEnergies[m], energyFloor));
    }

    for (let k = 0; k < MFCC_COEFF_COUNT; k++) {
      const rowOffset = k * MEL_FILTER_COUNT;
      let sum = 0;
      for (let m = 0; m < MEL_FILTER_COUNT; m++) {
        sum += DCT_MATRIX[rowOffset + m] * logMel[m];
      }
      mfccAccum[k] += sum;
    }

    const centroidNorm = clamp((weightedFreqSum / totalSpecPower) / nyquist, 0, 1);
    const zcr = available > 1 ? crossings / (available - 1) : 0;

    centroidAccum += centroidNorm;
    zcrAccum += zcr;
    activeFrames++;
  }

  if (activeFrames === 0) {
    return new Array<number>(SIGNATURE_DIMENSION).fill(0);
  }

  const invFrames = 1 / activeFrames;
  const raw = new Array<number>(SIGNATURE_DIMENSION);
  for (let k = 0; k < MFCC_COEFF_COUNT; k++) {
    raw[k] = mfccAccum[k] * invFrames;
  }
  raw[MFCC_COEFF_COUNT] = (centroidAccum * invFrames * 2 - 1) * AUX_FEATURE_WEIGHT;
  raw[MFCC_COEFF_COUNT + 1] = (zcrAccum * invFrames * 2 - 1) * AUX_FEATURE_WEIGHT;

  return l2Normalize(raw);
}

/** Computes cosine similarity in [-1, 1] between two feature vectors (0 if either is silent/empty). */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  const len = a.length;
  if (len === 0 || len !== b.length) return 0;

  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i++) {
    const va = a[i];
    const vb = b[i];
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  if (normA <= 1e-24 || normB <= 1e-24) return 0;
  return clamp(dot / Math.sqrt(normA * normB), -1, 1);
}

function validateProfileName(name: string): string {
  if (typeof name !== 'string') {
    throw new TypeError('Sound profile name must be a string.');
  }
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed.length > 80 || /\p{Cc}/u.test(trimmed)) {
    throw new RangeError('Sound profile name must be 1–80 characters without control characters.');
  }
  return trimmed;
}

function validateProfileId(id: string): string {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)) {
    throw new RangeError('Sound profile ID must be 1–64 alphanumeric, hyphen, or underscore characters.');
  }
  return id;
}

function parseStoredProfile(raw: unknown): LearnedSoundProfile {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid sound profile entry.');
  }
  const obj = raw as Record<string, unknown>;
  const id = validateProfileId(obj.id as string);
  const name = validateProfileName(obj.name as string);
  const sampleCount = obj.sampleCount;
  const threshold = obj.threshold;
  const centroid = obj.centroid;
  const createdAt = obj.createdAt;
  const updatedAt = obj.updatedAt;

  if (
    typeof sampleCount !== 'number' ||
    !Number.isSafeInteger(sampleCount) ||
    sampleCount < 1 ||
    typeof threshold !== 'number' ||
    !Number.isFinite(threshold) ||
    threshold <= 0 ||
    threshold > 1 ||
    !Array.isArray(centroid) ||
    centroid.length !== SIGNATURE_DIMENSION ||
    !centroid.every((v) => typeof v === 'number' && Number.isFinite(v)) ||
    typeof createdAt !== 'string' ||
    typeof updatedAt !== 'string'
  ) {
    throw new Error('Invalid sound profile payload.');
  }

  return {
    id,
    name,
    sampleCount,
    centroid: l2Normalize(centroid as number[]),
    threshold,
    createdAt,
    updatedAt,
  };
}

function cloneProfile(profile: LearnedSoundProfile): LearnedSoundProfile {
  return {
    ...profile,
    centroid: [...profile.centroid],
  };
}

function writePrivateJsonSync(filePath: string, data: object): void {
  const dir = dirname(filePath);
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    writeFileSync(tempPath, JSON.stringify(data, null, 2) + '\n', {
      mode: 0o600,
      flag: 'wx',
      flush: true,
    });
    chmodSync(tempPath, 0o600);
    renameSync(tempPath, filePath);
  } catch (error) {
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // Preserve the original write failure.
    }
    throw error;
  }
}

/**
 * Self-calibrating custom home sound learner powered by pure-TS MFCC fingerprinting.
 * Persists learned sound profiles privately (`0600` atomic write) under `<dataDir>/sound-fingerprints.json`.
 */
export class CustomSoundLearner {
  readonly #filePath?: string;
  readonly #sampleRate: number;
  readonly #cooldownMs: number;
  readonly #defaultThreshold: number;
  readonly #onMatch?: (result: SoundMatchResult) => void;
  readonly #profiles = new Map<string, LearnedSoundProfile>();
  readonly #lastMatchedAt = new Map<string, number>();

  constructor(options: CustomSoundLearnerOptions = {}) {
    this.#sampleRate = options.sampleRate ?? DEFAULT_SAMPLE_RATE;
    validateSampleRate(this.#sampleRate);

    this.#cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    if (!Number.isFinite(this.#cooldownMs) || this.#cooldownMs < 0) {
      throw new RangeError('Cooldown must be a non-negative finite number of milliseconds.');
    }

    this.#defaultThreshold = options.defaultThreshold ?? DEFAULT_THRESHOLD;
    if (!Number.isFinite(this.#defaultThreshold) || this.#defaultThreshold <= 0 || this.#defaultThreshold > 1) {
      throw new RangeError('Default threshold must be in (0, 1].');
    }

    this.#onMatch = options.onMatch;

    if (options.filePath) {
      this.#filePath = resolve(options.filePath);
    } else if (options.dataDir) {
      this.#filePath = resolve(options.dataDir, PROFILE_FILENAME);
    }

    if (this.#filePath) {
      this.#loadFromDisk(this.#filePath);
    }
  }

  static open(
    dataDir: string,
    options: Omit<CustomSoundLearnerOptions, 'dataDir' | 'filePath'> = {},
  ): CustomSoundLearner {
    return new CustomSoundLearner({ ...options, dataDir });
  }

  get filePath(): string | undefined {
    return this.#filePath;
  }

  /**
   * Trains (or updates) a custom sound profile from 1 or more PCM recordings (recommended 3–5).
   * Rejects silence-only inputs, computes an L2-normalized centroid and adaptive similarity threshold,
   * and atomically persists the profile table with `0600` permissions.
   */
  trainSound(
    name: string,
    pcmSamples: readonly SoundPcmInput[],
    options: TrainSoundOptions = {},
  ): LearnedSoundProfile {
    const cleanName = validateProfileName(name);
    if (!Array.isArray(pcmSamples) || pcmSamples.length === 0) {
      throw new RangeError('At least one audio sample is required to train a sound profile.');
    }

    const sampleRate = options.sampleRate ?? this.#sampleRate;
    validateSampleRate(sampleRate);

    if (
      options.threshold !== undefined &&
      (!Number.isFinite(options.threshold) || options.threshold <= 0.5 || options.threshold > 1)
    ) {
      throw new RangeError('Custom threshold must be in (0.5, 1].');
    }

    const signatures: number[][] = [];
    for (const sample of pcmSamples) {
      const sig = extractMfccSignature(sample, sampleRate);
      if (vectorNorm(sig) > 0.5) {
        signatures.push(sig);
      }
    }

    if (signatures.length === 0) {
      throw new Error('At least one non-silent audio sample is required to train a sound profile.');
    }

    const sum = new Array<number>(SIGNATURE_DIMENSION).fill(0);
    for (const sig of signatures) {
      for (let i = 0; i < SIGNATURE_DIMENSION; i++) {
        sum[i] += sig[i];
      }
    }
    const centroid = l2Normalize(sum);

    let threshold = options.threshold;
    if (threshold === undefined) {
      if (signatures.length === 1) {
        threshold = this.#defaultThreshold;
      } else {
        let minSim = 1;
        let simSum = 0;
        const sims = new Array<number>(signatures.length);
        for (let i = 0; i < signatures.length; i++) {
          const s = cosineSimilarity(signatures[i], centroid);
          sims[i] = s;
          simSum += s;
          if (s < minSim) minSim = s;
        }
        const meanSim = simSum / signatures.length;
        let varSum = 0;
        for (let i = 0; i < sims.length; i++) {
          const diff = sims[i] - meanSim;
          varSum += diff * diff;
        }
        const stdSim = Math.sqrt(varSum / signatures.length);
        const adaptive = Math.min(minSim - 0.05, meanSim - Math.max(0.04, 2 * stdSim));
        threshold = clamp(adaptive, MIN_ADAPTIVE_THRESHOLD, MAX_ADAPTIVE_THRESHOLD);
      }
    }

    const id = options.id ? validateProfileId(options.id) : randomUUID();
    const existing = this.#profiles.get(id);
    if (!existing && this.#profiles.size >= MAX_PROFILES) {
      throw new RangeError(`At most ${MAX_PROFILES} custom sound profiles are supported.`);
    }

    const nowIso = new Date(options.nowMs ?? Date.now()).toISOString();
    const profile: LearnedSoundProfile = {
      id,
      name: cleanName,
      sampleCount: signatures.length,
      centroid,
      threshold,
      createdAt: existing ? existing.createdAt : nowIso,
      updatedAt: nowIso,
    };

    this.#profiles.set(id, profile);
    this.#persist();
    return cloneProfile(profile);
  }

  listProfiles(): LearnedSoundProfile[] {
    return Array.from(this.#profiles.values(), cloneProfile);
  }

  getProfile(id: string): LearnedSoundProfile | undefined {
    const profile = this.#profiles.get(id);
    return profile ? cloneProfile(profile) : undefined;
  }

  deleteProfile(id: string): boolean {
    const existed = this.#profiles.delete(id);
    if (!existed) return false;
    this.#lastMatchedAt.delete(id);
    this.#persist();
    return true;
  }

  /**
   * Scores live PCM audio against all learned sound profiles in <2ms and returns the
   * highest-scoring profile exceeding its calibrated threshold, respecting per-profile cooldowns.
   */
  matchAudio(pcm: SoundPcmInput, options: MatchAudioOptions = {}): SoundMatchResult | null {
    if (this.#profiles.size === 0) return null;

    const sampleRate = options.sampleRate ?? this.#sampleRate;
    const signature = extractMfccSignature(pcm, sampleRate);
    if (vectorNorm(signature) <= 0.5) return null;

    let bestProfile: LearnedSoundProfile | undefined;
    let bestSimilarity = -1;

    for (const profile of this.#profiles.values()) {
      const similarity = cosineSimilarity(signature, profile.centroid);
      if (similarity >= profile.threshold && similarity > bestSimilarity) {
        bestSimilarity = similarity;
        bestProfile = profile;
      }
    }

    if (!bestProfile) return null;

    const nowMs = options.nowMs ?? Date.now();
    const lastMatched = this.#lastMatchedAt.get(bestProfile.id);
    if (lastMatched !== undefined && nowMs - lastMatched < this.#cooldownMs) {
      return null;
    }

    this.#lastMatchedAt.set(bestProfile.id, nowMs);
    const result: SoundMatchResult = {
      profileId: bestProfile.id,
      name: bestProfile.name,
      similarity: bestSimilarity,
      matchedAt: new Date(nowMs).toISOString(),
    };
    this.#onMatch?.(result);
    return result;
  }

  #loadFromDisk(filePath: string): void {
    let raw: string;
    try {
      const fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (!fstatSync(fd).isFile()) {
          throw new Error('Sound fingerprints path is not a regular file.');
        }
        fchmodSync(fd, 0o600);
        raw = readFileSync(fd, 'utf8');
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw new Error('Could not read saved sound fingerprints.');
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('Saved sound fingerprints file contains invalid JSON.');
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid sound fingerprints file format.');
    }
    const { version, profiles } = parsed as Record<string, unknown>;
    if (version !== STORAGE_VERSION || !Array.isArray(profiles)) {
      throw new Error('Unsupported sound fingerprints file version.');
    }
    for (const entry of profiles) {
      const profile = parseStoredProfile(entry);
      this.#profiles.set(profile.id, profile);
    }
  }

  #persist(): void {
    if (!this.#filePath) return;
    const payload = {
      version: STORAGE_VERSION,
      profiles: Array.from(this.#profiles.values(), cloneProfile),
    };
    writePrivateJsonSync(this.#filePath, payload);
  }
}
