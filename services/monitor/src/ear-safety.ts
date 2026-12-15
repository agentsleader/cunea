import { fft } from './acoustic-lab.ts';

export const AAP_SAFE_LIMIT_DBA = 50;
export const AAP_CAUTION_LIMIT_DBA = 55;

export type EarSafetyTier = 'safe' | 'caution' | 'too_loud';

export interface AWeightedMeasurement {
  dba: number;
  unweightedDb: number;
  peakFreqHz: number;
}

export interface CribEarSafetyOptions {
  calibrationOffsetDb?: number;
  safeLimitDba?: number;
  cautionLimitDba?: number;
  windowHours?: number;
}

export interface EarSafetyReading {
  currentDba: number;
  leq8hDba: number;
  dosePct: number;
  tier: EarSafetyTier;
  recommendedGainScale: number;
  shouldThrottleCurtain: boolean;
  safeLimitDba: number;
  message: string;
  updatedAt: string;
}

interface ExposureSample {
  timestampMs: number;
  durationSec: number;
  weightedEnergy: number;
  dba: number;
}

const DEFAULT_SAMPLE_RATE = 16_000;
const DEFAULT_CALIBRATION_OFFSET_DB = 94;
const DEFAULT_WINDOW_HOURS = 8;
const PCM16_SCALE = 32_768;
const HOUR_MS = 3_600_000;

// IEC 61672-1 A-weighting pole constants (Hz).
const IEC_F1_SQ = 20.6 * 20.6;
const IEC_F2_SQ = 107.7 * 107.7;
const IEC_F3_SQ = 737.9 * 737.9;
const IEC_F4_SQ = 12_194 * 12_194;
const IEC_NORM_OFFSET_DB = 2.0;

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

/**
 * Exact IEC 61672-1 Class 1 A-weighting frequency response in dB:
 * `A(f) = 20 * log10(R_A(f)) + 2.0`
 * (~0.0 dB at 1000 Hz, ~-19.1 dB at 100 Hz, ~-39.4 dB at 31.5 Hz).
 */
export function iec61672AWeightingDb(freqHz: number): number {
  if (!Number.isFinite(freqHz) || freqHz <= 0) {
    return Number.NEGATIVE_INFINITY;
  }
  const f2 = freqHz * freqHz;
  const f4 = f2 * f2;
  const numerator = IEC_F4_SQ * f4;
  const denominator =
    (f2 + IEC_F1_SQ) *
    Math.sqrt((f2 + IEC_F2_SQ) * (f2 + IEC_F3_SQ)) *
    (f2 + IEC_F4_SQ);
  const ra = numerator / denominator;
  if (!(ra > 0)) return Number.NEGATIVE_INFINITY;
  return 20 * Math.log10(ra) + IEC_NORM_OFFSET_DB;
}

/**
 * Applies IEC 61672-1 A-weighting across the Parseval-normalized FFT power spectrum
 * to estimate calibrated `dBA` and unweighted `dB SPL` at the crib.
 */
export function measureAWeightedDba(
  pcm: Float32Array | Int16Array,
  sampleRate = DEFAULT_SAMPLE_RATE,
  calibrationOffsetDb = DEFAULT_CALIBRATION_OFFSET_DB,
): AWeightedMeasurement {
  validateSampleRate(sampleRate);
  if (!Number.isFinite(calibrationOffsetDb)) {
    throw new RangeError('calibrationOffsetDb must be a finite number.');
  }

  const samples = toNormalizedFloat64(pcm);
  if (samples.length < 2) {
    return { dba: 0, unweightedDb: 0, peakFreqHz: 0 };
  }

  const frameSize = Math.min(samples.length, 2_048);
  const hopSize = Math.max(1, Math.floor(frameSize / 2));
  const fftSize = Math.max(2_048, nextPowerOfTwo(frameSize));
  const halfBins = fftSize / 2;

  const hann = new Float64Array(frameSize);
  let windowEnergy = 0;
  for (let i = 0; i < frameSize; i++) {
    const w = frameSize > 1 ? 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (frameSize - 1)) : 1;
    hann[i] = w;
    windowEnergy += w * w;
  }
  if (windowEnergy <= 0) {
    return { dba: 0, unweightedDb: 0, peakFreqHz: 0 };
  }

  const real = new Float64Array(fftSize);
  const imag = new Float64Array(fftSize);
  const avgPowerSpectrum = new Float64Array(halfBins + 1);

  let frameCount = 0;
  for (let start = 0; start + frameSize <= samples.length; start += hopSize) {
    let sum = 0;
    for (let i = 0; i < frameSize; i++) sum += samples[start + i];
    const mean = sum / frameSize;

    real.fill(0);
    imag.fill(0);
    for (let i = 0; i < frameSize; i++) {
      real[i] = (samples[start + i] - mean) * hann[i];
    }
    fft(real, imag);

    const scale = 1 / (fftSize * windowEnergy);
    for (let bin = 1; bin < halfBins; bin++) {
      avgPowerSpectrum[bin] += 2 * (real[bin] * real[bin] + imag[bin] * imag[bin]) * scale;
    }
    avgPowerSpectrum[halfBins] +=
      (real[halfBins] * real[halfBins] + imag[halfBins] * imag[halfBins]) * scale;
    frameCount++;
  }

  if (frameCount === 0) {
    return { dba: 0, unweightedDb: 0, peakFreqHz: 0 };
  }

  const invFrames = 1 / frameCount;
  const binHz = sampleRate / fftSize;
  let unweightedPower = 0;
  let aWeightedPower = 0;
  let peakBin = 0;
  let peakBinPower = 0;

  for (let bin = 1; bin <= halfBins; bin++) {
    const binPower = avgPowerSpectrum[bin] * invFrames;
    avgPowerSpectrum[bin] = binPower;
    unweightedPower += binPower;
    const freqHz = bin * binHz;
    const weightDb = iec61672AWeightingDb(freqHz);
    if (Number.isFinite(weightDb)) {
      aWeightedPower += binPower * 10 ** (weightDb / 10);
    }
    if (binPower > peakBinPower) {
      peakBinPower = binPower;
      peakBin = bin;
    }
  }

  if (unweightedPower <= 1e-18) {
    return { dba: 0, unweightedDb: 0, peakFreqHz: 0 };
  }

  let peakFreqHz = peakBin * binHz;
  if (peakBin > 1 && peakBin < halfBins && peakBinPower > 0) {
    const p0 = Math.log(Math.max(avgPowerSpectrum[peakBin - 1], 1e-24));
    const p1 = Math.log(Math.max(avgPowerSpectrum[peakBin], 1e-24));
    const p2 = Math.log(Math.max(avgPowerSpectrum[peakBin + 1], 1e-24));
    const denom = p0 - 2 * p1 + p2;
    if (Math.abs(denom) > 1e-12) {
      const shift = clamp(0.5 * (p0 - p2) / denom, -0.5, 0.5);
      peakFreqHz = (peakBin + shift) * binHz;
    }
  }

  const unweightedDb = Math.max(0, calibrationOffsetDb + 10 * Math.log10(unweightedPower));
  const dba = aWeightedPower > 1e-18
    ? Math.max(0, calibrationOffsetDb + 10 * Math.log10(aWeightedPower))
    : 0;

  return {
    dba: roundTo(dba, 2),
    unweightedDb: roundTo(unweightedDb, 2),
    peakFreqHz: roundTo(peakFreqHz, 1),
  };
}

/**
 * AAP crib ear-safety monitor: tracks calibrated A-weighted sound pressure (`dBA`),
 * cumulative 8-hour `Leq` sound exposure dose, and Sound Curtain auto-throttle gain.
 */
export class CribEarSafetyMonitor {
  #calibrationOffsetDb: number;
  readonly #safeLimitDba: number;
  readonly #cautionLimitDba: number;
  readonly #windowHours: number;
  readonly #windowMs: number;
  #samples: ExposureSample[] = [];
  #currentDba = 0;
  #lastUpdatedMs: number | null = null;

  constructor(options: CribEarSafetyOptions = {}) {
    const calibrationOffsetDb = options.calibrationOffsetDb ?? DEFAULT_CALIBRATION_OFFSET_DB;
    const safeLimitDba = options.safeLimitDba ?? AAP_SAFE_LIMIT_DBA;
    const cautionLimitDba = options.cautionLimitDba ?? AAP_CAUTION_LIMIT_DBA;
    const windowHours = options.windowHours ?? DEFAULT_WINDOW_HOURS;

    if (!Number.isFinite(calibrationOffsetDb)) {
      throw new RangeError('calibrationOffsetDb must be a finite number.');
    }
    if (!Number.isFinite(safeLimitDba) || safeLimitDba <= 0) {
      throw new RangeError('safeLimitDba must be a positive finite number.');
    }
    if (!Number.isFinite(cautionLimitDba) || cautionLimitDba < safeLimitDba) {
      throw new RangeError('cautionLimitDba must be >= safeLimitDba.');
    }
    if (!Number.isFinite(windowHours) || windowHours <= 0) {
      throw new RangeError('windowHours must be a positive finite number.');
    }

    this.#calibrationOffsetDb = calibrationOffsetDb;
    this.#safeLimitDba = safeLimitDba;
    this.#cautionLimitDba = cautionLimitDba;
    this.#windowHours = windowHours;
    this.#windowMs = windowHours * HOUR_MS;
  }

  setCalibrationOffsetDb(offsetDb: number): void {
    if (!Number.isFinite(offsetDb) || offsetDb < -60 || offsetDb > 180) {
      throw new RangeError('Calibration offset must be a finite number between -60 and 180 dB.');
    }
    this.#calibrationOffsetDb = offsetDb;
  }

  pushAudio(
    pcm: Float32Array | Int16Array,
    sampleRate = DEFAULT_SAMPLE_RATE,
    nowMs = Date.now(),
  ): EarSafetyReading {
    const ts = Number.isFinite(nowMs) ? nowMs : Date.now();
    const measurement = measureAWeightedDba(pcm, sampleRate, this.#calibrationOffsetDb);
    const durationSec = Math.max(0.01, pcm.length / sampleRate);

    this.#currentDba = measurement.dba;
    this.#lastUpdatedMs = ts;
    this.#samples.push({
      timestampMs: ts,
      durationSec,
      dba: measurement.dba,
      weightedEnergy: durationSec * 10 ** (measurement.dba / 10),
    });

    return this.getStatus(ts);
  }

  getStatus(nowMs = Date.now()): EarSafetyReading {
    const ts = Number.isFinite(nowMs) ? nowMs : Date.now();
    const cutoff = ts - this.#windowMs;
    if (this.#samples.length > 0) {
      let firstValid = 0;
      while (firstValid < this.#samples.length && this.#samples[firstValid].timestampMs < cutoff) {
        firstValid++;
      }
      if (firstValid > 0) {
        this.#samples = this.#samples.slice(firstValid);
      }
    }

    let totalDurationSec = 0;
    let totalWeightedEnergy = 0;
    for (const sample of this.#samples) {
      totalDurationSec += sample.durationSec;
      totalWeightedEnergy += sample.weightedEnergy;
    }

    const currentDba = this.#samples.length > 0 ? this.#currentDba : 0;
    const leq8hDba = totalDurationSec > 0 && totalWeightedEnergy > 0
      ? Math.max(0, 10 * Math.log10(totalWeightedEnergy / totalDurationSec))
      : 0;

    const fullWindowAllowance = this.#windowHours * 3_600 * 10 ** (this.#safeLimitDba / 10);
    const dosePct = fullWindowAllowance > 0 ? (totalWeightedEnergy / fullWindowAllowance) * 100 : 0;

    const governingDba = Math.max(currentDba, leq8hDba);
    let tier: EarSafetyTier = 'safe';
    let shouldThrottleCurtain = false;
    let recommendedGainScale = 1;
    let message: string;

    if (governingDba >= this.#cautionLimitDba || dosePct >= 100) {
      tier = 'too_loud';
      shouldThrottleCurtain = true;
      const targetDba = Math.max(0, this.#safeLimitDba - 2);
      const excessDb = Math.max(1, governingDba - targetDba);
      recommendedGainScale = clamp(10 ** (-excessDb / 20), 0.1, 0.85);
      message = `Crib sound (${currentDba.toFixed(1)} dBA, ${this.#windowHours}h Leq ${leq8hDba.toFixed(1)} dBA) exceeds AAP ${this.#cautionLimitDba} dBA caution threshold; throttling Sound Curtain to ${(recommendedGainScale * 100).toFixed(0)}%.`;
    } else if (governingDba >= this.#safeLimitDba || dosePct >= 80) {
      tier = 'caution';
      shouldThrottleCurtain = true;
      const targetDba = Math.max(0, this.#safeLimitDba - 1);
      const excessDb = Math.max(0.5, governingDba - targetDba);
      recommendedGainScale = clamp(10 ** (-excessDb / 20), 0.35, 0.95);
      message = `Crib sound (${currentDba.toFixed(1)} dBA) is above the AAP ${this.#safeLimitDba} dBA safe guideline; gently reducing Sound Curtain gain.`;
    } else {
      message = `Crib sound (${currentDba.toFixed(1)} dBA, ${this.#windowHours}h Leq ${leq8hDba.toFixed(1)} dBA) is within the AAP ${this.#safeLimitDba} dBA safe zone.`;
    }

    const updatedAt = new Date(this.#lastUpdatedMs ?? ts).toISOString();

    return {
      currentDba: roundTo(currentDba, 2),
      leq8hDba: roundTo(leq8hDba, 2),
      dosePct: roundTo(dosePct, 2),
      tier,
      recommendedGainScale: roundTo(recommendedGainScale, 3),
      shouldThrottleCurtain,
      safeLimitDba: this.#safeLimitDba,
      message,
      updatedAt,
    };
  }
}
