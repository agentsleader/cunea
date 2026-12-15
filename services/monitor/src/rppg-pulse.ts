import { fft } from './acoustic-lab.ts';

export type RppgAlgorithm = 'pos' | 'chrom';

export interface RppgSample {
  timestampMs: number;
  r: number;
  g: number;
  b: number;
  motionEnergy?: number;
  roiCoverage?: number;
}

export interface RppgEstimate {
  status: 'calibrating' | 'tracking' | 'motion_rejected' | 'low_signal';
  bpm: number | null;
  snrDb: number;
  confidence: 'high' | 'medium' | 'low';
  algorithm: RppgAlgorithm;
  sampleCount: number;
  windowSeconds: number;
  wellnessOnly: true;
  note: string;
}

export interface RppgPulseMonitorOptions {
  algorithm?: RppgAlgorithm;
  windowSeconds?: number;
  minWindowSeconds?: number;
  minBpm?: number;
  maxBpm?: number;
  minSnrDb?: number;
  maxMotionEnergy?: number;
}

const DEFAULT_ALGORITHM: RppgAlgorithm = 'pos';
const DEFAULT_WINDOW_SECONDS = 10;
const DEFAULT_MIN_WINDOW_SECONDS = 5;
const DEFAULT_MIN_BPM = 84;
const DEFAULT_MAX_BPM = 192;
const DEFAULT_MIN_SNR_DB = 3.5;
const DEFAULT_MAX_MOTION_ENERGY = 0.15;
const MIN_SAMPLES = 30;
const MIN_ROI_COVERAGE = 0.05;
const MIN_CHANNEL_MEAN = 1e-6;
const MIN_SIGNAL_STD = 1e-7;
const MIN_TARGET_FPS = 10;
const MAX_TARGET_FPS = 30;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function nextPowerOfTwo(n: number): number {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
}

function meanAndStd(values: Float64Array): { mean: number; std: number } {
  const n = values.length;
  if (n === 0) return { mean: 0, std: 0 };
  let sum = 0;
  for (let i = 0; i < n; i++) sum += values[i];
  const mean = sum / n;
  let sq = 0;
  for (let i = 0; i < n; i++) {
    const d = values[i] - mean;
    sq += d * d;
  }
  return { mean, std: Math.sqrt(sq / n) };
}

function linearDetrend(signal: Float64Array): Float64Array {
  const n = signal.length;
  const out = new Float64Array(n);
  if (n < 2) return out;

  const meanX = 0.5 * (n - 1);
  let sumY = 0;
  let sumXY = 0;
  let sumXX = 0;
  for (let i = 0; i < n; i++) {
    const dx = i - meanX;
    const y = signal[i];
    sumY += y;
    sumXY += dx * y;
    sumXX += dx * dx;
  }
  const meanY = sumY / n;
  const slope = sumXX > 0 ? sumXY / sumXX : 0;
  const intercept = meanY - slope * meanX;

  for (let i = 0; i < n; i++) {
    out[i] = signal[i] - (intercept + slope * i);
  }
  return out;
}

/**
 * Extracts mean RGB channel intensities from an interleaved RGBA byte buffer,
 * optionally restricted to a pixel ROI rectangle (clamped to image bounds).
 */
export function extractMeanRgbFromRgba(
  rgba: Uint8Array,
  width: number,
  height: number,
  roi?: { x: number; y: number; width: number; height: number },
): { r: number; g: number; b: number } {
  if (!Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(height) || height <= 0) {
    throw new RangeError('Image width and height must be positive integers.');
  }
  if (rgba.length < width * height * 4) {
    throw new RangeError('RGBA buffer is smaller than width * height * 4 bytes.');
  }

  const x0 = roi ? clamp(Math.floor(roi.x), 0, width) : 0;
  const y0 = roi ? clamp(Math.floor(roi.y), 0, height) : 0;
  const x1 = roi ? clamp(Math.ceil(roi.x + roi.width), 0, width) : width;
  const y1 = roi ? clamp(Math.ceil(roi.y + roi.height), 0, height) : height;

  if (x1 <= x0 || y1 <= y0) {
    return { r: 0, g: 0, b: 0 };
  }

  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let count = 0;

  for (let y = y0; y < y1; y++) {
    const rowOffset = y * width * 4;
    for (let x = x0; x < x1; x++) {
      const idx = rowOffset + x * 4;
      sumR += rgba[idx];
      sumG += rgba[idx + 1];
      sumB += rgba[idx + 2];
      count++;
    }
  }

  return count > 0
    ? { r: sumR / count, g: sumG / count, b: sumB / count }
    : { r: 0, g: 0, b: 0 };
}

/**
 * Contact-free optical pulse rhythm estimator (rPPG) implementing POS and CHROM
 * chrominance projections with irregular-timestamp uniform resampling, motion
 * gating, zero-padded spectral peak interpolation, and in-band SNR rejection.
 *
 * Wellness-only indicator; not a medical device.
 */
export class RppgPulseMonitor {
  private readonly algorithm: RppgAlgorithm;
  private readonly windowSeconds: number;
  private readonly minWindowSeconds: number;
  private readonly minBpm: number;
  private readonly maxBpm: number;
  private readonly minSnrDb: number;
  private readonly maxMotionEnergy: number;

  private samples: RppgSample[] = [];
  private smoothedBpm: number | null = null;
  private lastEstimateTimestampMs: number | null = null;
  private lastTrackedTimestampMs: number | null = null;

  constructor(options: RppgPulseMonitorOptions = {}) {
    const algorithm = options.algorithm ?? DEFAULT_ALGORITHM;
    if (algorithm !== 'pos' && algorithm !== 'chrom') {
      throw new RangeError(`Unsupported rPPG algorithm: ${String(algorithm)}`);
    }

    const windowSeconds = options.windowSeconds ?? DEFAULT_WINDOW_SECONDS;
    const minWindowSeconds = options.minWindowSeconds ?? Math.min(DEFAULT_MIN_WINDOW_SECONDS, windowSeconds);
    const minBpm = options.minBpm ?? DEFAULT_MIN_BPM;
    const maxBpm = options.maxBpm ?? DEFAULT_MAX_BPM;
    const minSnrDb = options.minSnrDb ?? DEFAULT_MIN_SNR_DB;
    const maxMotionEnergy = options.maxMotionEnergy ?? DEFAULT_MAX_MOTION_ENERGY;

    if (!Number.isFinite(windowSeconds) || windowSeconds <= 0) {
      throw new RangeError('windowSeconds must be a positive finite number.');
    }
    if (!Number.isFinite(minWindowSeconds) || minWindowSeconds <= 0 || minWindowSeconds > windowSeconds) {
      throw new RangeError('minWindowSeconds must be positive and less than or equal to windowSeconds.');
    }
    if (!Number.isFinite(minBpm) || !Number.isFinite(maxBpm) || minBpm <= 0 || maxBpm <= minBpm) {
      throw new RangeError('BPM bounds must satisfy 0 < minBpm < maxBpm.');
    }
    if (!Number.isFinite(minSnrDb)) {
      throw new RangeError('minSnrDb must be finite.');
    }
    if (!Number.isFinite(maxMotionEnergy) || maxMotionEnergy < 0) {
      throw new RangeError('maxMotionEnergy must be a non-negative finite number.');
    }

    this.algorithm = algorithm;
    this.windowSeconds = windowSeconds;
    this.minWindowSeconds = minWindowSeconds;
    this.minBpm = minBpm;
    this.maxBpm = maxBpm;
    this.minSnrDb = minSnrDb;
    this.maxMotionEnergy = maxMotionEnergy;
  }

  reset(): void {
    this.samples = [];
    this.smoothedBpm = null;
    this.lastEstimateTimestampMs = null;
    this.lastTrackedTimestampMs = null;
  }

  pushSample(sample: RppgSample): RppgEstimate {
    if (
      !Number.isFinite(sample.timestampMs) ||
      !Number.isFinite(sample.r) ||
      !Number.isFinite(sample.g) ||
      !Number.isFinite(sample.b)
    ) {
      throw new RangeError('RppgSample timestampMs and RGB values must be finite numbers.');
    }

    const normalized: RppgSample = {
      timestampMs: sample.timestampMs,
      r: sample.r,
      g: sample.g,
      b: sample.b,
      motionEnergy: sample.motionEnergy,
      roiCoverage: sample.roiCoverage,
    };

    const count = this.samples.length;
    if (count > 0) {
      const last = this.samples[count - 1];
      if (normalized.timestampMs < last.timestampMs) {
        return this.estimate(last.timestampMs);
      }
      if (normalized.timestampMs === last.timestampMs) {
        this.samples[count - 1] = normalized;
      } else {
        this.samples.push(normalized);
      }
    } else {
      this.samples.push(normalized);
    }

    this.pruneOlderThan(normalized.timestampMs - this.windowSeconds * 1_000);
    return this.estimate(normalized.timestampMs);
  }

  estimate(nowMs?: number): RppgEstimate {
    if (this.samples.length === 0) {
      return this.makeEstimate('calibrating', null, 0, 'low', 0, 0, 'Waiting for ROI RGB samples.');
    }

    const latestBufferTs = this.samples[this.samples.length - 1].timestampMs;
    const refMs = nowMs !== undefined && Number.isFinite(nowMs) ? nowMs : latestBufferTs;
    const cutoffMs = refMs - this.windowSeconds * 1_000;

    if (refMs >= latestBufferTs) {
      this.pruneOlderThan(cutoffMs);
    }

    const active = this.samples.filter((s) => s.timestampMs >= cutoffMs && s.timestampMs <= refMs);
    const sampleCount = active.length;
    const spanSec =
      sampleCount >= 2 ? (active[sampleCount - 1].timestampMs - active[0].timestampMs) / 1_000 : 0;

    if (sampleCount < MIN_SAMPLES || spanSec < this.minWindowSeconds) {
      return this.makeEstimate(
        'calibrating',
        null,
        0,
        'low',
        sampleCount,
        spanSec,
        `Collecting baseline window (${sampleCount}/${MIN_SAMPLES} samples, ${spanSec.toFixed(1)}/${this.minWindowSeconds.toFixed(1)} s).`,
      );
    }

    // Gate on motion energy across recent tail and overall window.
    const latest = active[sampleCount - 1];
    const recentCutoffMs = latest.timestampMs - Math.min(1_500, this.windowSeconds * 250);
    let recentMotionSum = 0;
    let recentMotionCount = 0;
    let windowHighMotionCount = 0;
    let windowMotionCount = 0;
    let recentCoverageSum = 0;
    let recentCoverageCount = 0;

    for (let i = 0; i < sampleCount; i++) {
      const s = active[i];
      if (s.motionEnergy !== undefined && Number.isFinite(s.motionEnergy)) {
        windowMotionCount++;
        if (s.motionEnergy > this.maxMotionEnergy) windowHighMotionCount++;
        if (s.timestampMs >= recentCutoffMs) {
          recentMotionSum += s.motionEnergy;
          recentMotionCount++;
        }
      }
      if (s.roiCoverage !== undefined && Number.isFinite(s.roiCoverage) && s.timestampMs >= recentCutoffMs) {
        recentCoverageSum += s.roiCoverage;
        recentCoverageCount++;
      }
    }

    const latestMotionExceeded =
      latest.motionEnergy !== undefined &&
      Number.isFinite(latest.motionEnergy) &&
      latest.motionEnergy > this.maxMotionEnergy;
    const recentMotionMean = recentMotionCount > 0 ? recentMotionSum / recentMotionCount : 0;
    const highMotionRatio = windowMotionCount > 0 ? windowHighMotionCount / windowMotionCount : 0;

    if (latestMotionExceeded || recentMotionMean > this.maxMotionEnergy || highMotionRatio > 0.25) {
      return this.makeEstimate(
        'motion_rejected',
        null,
        0,
        'low',
        sampleCount,
        spanSec,
        `Motion energy exceeded threshold (${Math.max(latest.motionEnergy ?? 0, recentMotionMean).toFixed(3)} > ${this.maxMotionEnergy.toFixed(3)}).`,
      );
    }

    if (recentCoverageCount > 0 && recentCoverageSum / recentCoverageCount < MIN_ROI_COVERAGE) {
      return this.makeEstimate(
        'low_signal',
        null,
        0,
        'low',
        sampleCount,
        spanSec,
        'Insufficient skin ROI coverage for optical pulse extraction.',
      );
    }

    // Uniformly resample irregular timestamps via linear interpolation.
    const dts: number[] = [];
    for (let i = 1; i < sampleCount; i++) {
      const dtSec = (active[i].timestampMs - active[i - 1].timestampMs) / 1_000;
      if (dtSec > 0) dts.push(dtSec);
    }
    if (dts.length === 0) {
      return this.makeEstimate('low_signal', null, 0, 'low', sampleCount, spanSec, 'No positive sample intervals.');
    }

    const medianDt = median(dts);
    const targetFps = clamp(1 / Math.max(medianDt, 1e-4), MIN_TARGET_FPS, MAX_TARGET_FPS);
    const t0 = active[0].timestampMs;
    const t1 = active[sampleCount - 1].timestampMs;
    const resampledLen = Math.floor(((t1 - t0) / 1_000) * targetFps) + 1;
    if (resampledLen < MIN_SAMPLES) {
      return this.makeEstimate('calibrating', null, 0, 'low', sampleCount, spanSec, 'Insufficient resampled frames.');
    }

    const rArr = new Float64Array(resampledLen);
    const gArr = new Float64Array(resampledLen);
    const bArr = new Float64Array(resampledLen);

    let cursor = 0;
    for (let k = 0; k < resampledLen; k++) {
      const t = t0 + (k * 1_000) / targetFps;
      while (cursor + 1 < sampleCount - 1 && active[cursor + 1].timestampMs < t) {
        cursor++;
      }
      const left = active[cursor];
      const right = active[Math.min(cursor + 1, sampleCount - 1)];
      const dt = right.timestampMs - left.timestampMs;
      const frac = dt > 0 ? clamp((t - left.timestampMs) / dt, 0, 1) : 0;
      rArr[k] = left.r + (right.r - left.r) * frac;
      gArr[k] = left.g + (right.g - left.g) * frac;
      bArr[k] = left.b + (right.b - left.b) * frac;
    }

    const statsR = meanAndStd(rArr);
    const statsG = meanAndStd(gArr);
    const statsB = meanAndStd(bArr);
    if (statsR.mean <= MIN_CHANNEL_MEAN || statsG.mean <= MIN_CHANNEL_MEAN || statsB.mean <= MIN_CHANNEL_MEAN) {
      return this.makeEstimate('low_signal', null, 0, 'low', sampleCount, spanSec, 'ROI RGB channels are dark or zero.');
    }

    const rNorm = new Float64Array(resampledLen);
    const gNorm = new Float64Array(resampledLen);
    const bNorm = new Float64Array(resampledLen);
    for (let i = 0; i < resampledLen; i++) {
      rNorm[i] = rArr[i] / statsR.mean - 1;
      gNorm[i] = gArr[i] / statsG.mean - 1;
      bNorm[i] = bArr[i] / statsB.mean - 1;
    }

    const normVariation = meanAndStd(rNorm).std + meanAndStd(gNorm).std + meanAndStd(bNorm).std;
    if (normVariation < MIN_SIGNAL_STD) {
      return this.makeEstimate('low_signal', null, 0, 'low', sampleCount, spanSec, 'RGB channels are flat with no pulsatile modulation.');
    }

    // Chrominance projection: POS or CHROM.
    const pulse = new Float64Array(resampledLen);
    if (this.algorithm === 'pos') {
      const s1 = new Float64Array(resampledLen);
      const s2 = new Float64Array(resampledLen);
      for (let i = 0; i < resampledLen; i++) {
        s1[i] = gNorm[i] - bNorm[i];
        s2[i] = gNorm[i] + bNorm[i] - 2 * rNorm[i];
      }
      const std1 = meanAndStd(s1).std;
      const std2 = meanAndStd(s2).std;
      if (std1 < 1e-10 && std2 < 1e-10) {
        return this.makeEstimate('low_signal', null, 0, 'low', sampleCount, spanSec, 'No chrominance pulse component detected.');
      }
      const alpha = std2 > 1e-10 ? clamp(std1 / std2, 0, 10) : 0;
      for (let i = 0; i < resampledLen; i++) {
        pulse[i] = s1[i] + alpha * s2[i];
      }
    } else {
      const xs = new Float64Array(resampledLen);
      const ys = new Float64Array(resampledLen);
      for (let i = 0; i < resampledLen; i++) {
        xs[i] = 3 * rNorm[i] - 2 * gNorm[i];
        ys[i] = 1.5 * rNorm[i] + gNorm[i] - 1.5 * bNorm[i];
      }
      const stdX = meanAndStd(xs).std;
      const stdY = meanAndStd(ys).std;
      if (stdX < 1e-10 && stdY < 1e-10) {
        return this.makeEstimate('low_signal', null, 0, 'low', sampleCount, spanSec, 'No chrominance pulse component detected.');
      }
      const alpha = stdY > 1e-10 ? clamp(stdX / stdY, 0, 10) : 0;
      for (let i = 0; i < resampledLen; i++) {
        pulse[i] = xs[i] - alpha * ys[i];
      }
    }

    if (meanAndStd(pulse).std < 1e-10) {
      return this.makeEstimate('low_signal', null, 0, 'low', sampleCount, spanSec, 'Projected pulse trace is flat.');
    }

    // Detrend, apply Hann window, and run zero-padded Radix-2 FFT.
    const detrended = linearDetrend(pulse);
    const fftSize = nextPowerOfTwo(Math.max(1_024, resampledLen * 4));
    const real = new Float64Array(fftSize);
    const imag = new Float64Array(fftSize);
    const denom = resampledLen > 1 ? resampledLen - 1 : 1;

    for (let i = 0; i < resampledLen; i++) {
      const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / denom);
      real[i] = detrended[i] * w;
    }

    fft(real, imag);

    const halfBins = fftSize / 2;
    const binHz = targetFps / fftSize;
    const minFreqHz = this.minBpm / 60;
    const maxFreqHz = Math.min(this.maxBpm / 60, targetFps / 2 - binHz);
    const minBin = Math.max(1, Math.floor(minFreqHz / binHz));
    const maxBin = Math.min(halfBins - 1, Math.ceil(maxFreqHz / binHz));

    if (maxBin <= minBin + 2) {
      return this.makeEstimate('low_signal', null, 0, 'low', sampleCount, spanSec, 'Cardiac band cannot be resolved at current frame rate.');
    }

    const power = new Float64Array(halfBins + 1);
    let peakBin = minBin;
    let peakPower = -1;
    for (let k = minBin; k <= maxBin; k++) {
      const p = real[k] * real[k] + imag[k] * imag[k];
      power[k] = p;
      if (p > peakPower) {
        peakPower = p;
        peakBin = k;
      }
    }

    if (peakPower <= 1e-24) {
      return this.makeEstimate('low_signal', null, 0, 'low', sampleCount, spanSec, 'No cardiac-band spectral energy.');
    }

    // 3-point parabolic peak interpolation for sub-bin BPM precision.
    let delta = 0;
    if (peakBin > minBin && peakBin < maxBin) {
      const yLeft = power[peakBin - 1];
      const yCenter = power[peakBin];
      const yRight = power[peakBin + 1];
      const pDenom = yLeft - 2 * yCenter + yRight;
      if (pDenom < -1e-24) {
        delta = clamp((0.5 * (yLeft - yRight)) / pDenom, -0.5, 0.5);
      }
    }

    const peakFreqHz = (peakBin + delta) * binHz;
    const rawBpm = clamp(peakFreqHz * 60, this.minBpm, this.maxBpm);

    // Compute in-band SNR (dB): integrated mainlobe peak power vs out-of-peak noise floor.
    const halfPeakHz = Math.max(0.15, 1.5 / spanSec);
    let signalPower = 0;
    let outOfPeakSum = 0;
    const noiseBins: number[] = [];

    for (let k = minBin; k <= maxBin; k++) {
      const freq = k * binHz;
      if (Math.abs(freq - peakFreqHz) <= halfPeakHz) {
        signalPower += power[k];
      } else {
        outOfPeakSum += power[k];
        noiseBins.push(power[k]);
      }
    }

    if (noiseBins.length === 0) {
      return this.makeEstimate('low_signal', null, 0, 'low', sampleCount, spanSec, 'Insufficient cardiac-band bins for SNR estimation.');
    }

    const medianNoiseFloor = median(noiseBins) * noiseBins.length;
    const noiseBandPower = Math.max(outOfPeakSum, medianNoiseFloor, 1e-24);
    const snrDb = clamp(10 * Math.log10(Math.max(signalPower, 1e-24) / noiseBandPower), -30, 60);

    if (snrDb < this.minSnrDb) {
      return this.makeEstimate(
        'low_signal',
        null,
        roundOneDecimal(snrDb),
        'low',
        sampleCount,
        spanSec,
        `In-band pulse SNR too low (${snrDb.toFixed(1)} dB < ${this.minSnrDb.toFixed(1)} dB).`,
      );
    }

    // Gentle EMA smoothing across consecutive valid readings (guarded against duplicate estimate calls).
    const latestTs = latest.timestampMs;
    if (latestTs !== this.lastEstimateTimestampMs) {
      if (
        this.smoothedBpm === null ||
        (this.lastTrackedTimestampMs !== null && latestTs - this.lastTrackedTimestampMs > this.windowSeconds * 1_000)
      ) {
        this.smoothedBpm = rawBpm;
      } else {
        const emaAlpha = Math.abs(rawBpm - this.smoothedBpm) > 20 ? 0.5 : 0.3;
        this.smoothedBpm = emaAlpha * rawBpm + (1 - emaAlpha) * this.smoothedBpm;
      }
      this.lastEstimateTimestampMs = latestTs;
      this.lastTrackedTimestampMs = latestTs;
    }

    const finalBpm = roundOneDecimal(this.smoothedBpm ?? rawBpm);
    const confidence: 'high' | 'medium' | 'low' = snrDb >= 10 ? 'high' : snrDb >= 5 ? 'medium' : 'low';

    return this.makeEstimate(
      'tracking',
      finalBpm,
      roundOneDecimal(snrDb),
      confidence,
      sampleCount,
      spanSec,
      `Tracking optical pulse rhythm via ${this.algorithm.toUpperCase()} (${finalBpm.toFixed(1)} bpm, SNR ${snrDb.toFixed(1)} dB; wellness indicator only).`,
    );
  }

  private pruneOlderThan(cutoffMs: number): void {
    let firstKeep = 0;
    while (firstKeep < this.samples.length && this.samples[firstKeep].timestampMs < cutoffMs) {
      firstKeep++;
    }
    if (firstKeep > 0) {
      this.samples = this.samples.slice(firstKeep);
    }
  }

  private makeEstimate(
    status: RppgEstimate['status'],
    bpm: number | null,
    snrDb: number,
    confidence: RppgEstimate['confidence'],
    sampleCount: number,
    windowSeconds: number,
    note: string,
  ): RppgEstimate {
    return {
      status,
      bpm,
      snrDb,
      confidence,
      algorithm: this.algorithm,
      sampleCount,
      windowSeconds: Math.round(windowSeconds * 100) / 100,
      wellnessOnly: true,
      note,
    };
  }
}

function roundOneDecimal(value: number): number {
  return Math.round(value * 10) / 10;
}
