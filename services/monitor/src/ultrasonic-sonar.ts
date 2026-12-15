import { fft } from './acoustic-lab.ts';

export const DEFAULT_SONAR_SAMPLE_RATE = 48_000;
export const DEFAULT_START_FREQ_HZ = 18_500;
export const DEFAULT_END_FREQ_HZ = 20_500;
export const SPEED_OF_SOUND_MPS = 343.0;

export interface SonarConfig {
  sampleRate: number;
  startFreqHz: number;
  endFreqHz: number;
  chirpSamples: number;
  amplitude: number;
  minRangeMeters: number;
  maxRangeMeters: number;
}

export interface SonarReading {
  presence: boolean;
  targetRangeMeters: number | null;
  breathingBpm: number | null;
  motionLevel: number;
  snrDb: number;
  zeroPixelMode: true;
  wellnessOnly: true;
  updatedAt: string;
}

const DEFAULT_CHIRP_SAMPLES = 2_400; // 50 ms at 48 kHz -> 20 Hz chirp rate
const DEFAULT_AMPLITUDE = 0.5;
const DEFAULT_MIN_RANGE_METERS = 0.25;
const DEFAULT_MAX_RANGE_METERS = 3.0;
const TUKEY_TAPER_ALPHA = 0.1;

const CLUTTER_EMA_ALPHA = 0.02;
const HISTORY_WINDOW_SECONDS = 12;
const PRESENCE_WINDOW_SECONDS = 4;
const MIN_BREATHING_WINDOW_SECONDS = 4;
const MIN_BREATHING_FRAMES = 20;
const MIN_BREATHING_HZ = 0.25; // 15 bpm
const MAX_BREATHING_HZ = 1.25; // 75 bpm
const MIN_PRESENCE_SNR_DB = 9.0;
const MIN_BREATHING_SNR_DB = 2.5;
const MIN_ORIGIN_CLEARANCE_RATIO = 0.12;

interface RangeFrameRecord {
  timestampMs: number;
  zRe: Float64Array;
  zIm: Float64Array;
  dRe: Float64Array;
  dIm: Float64Array;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function nextPowerOfTwo(n: number): number {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

function roundOneDecimal(value: number): number {
  return Math.round(value * 10) / 10;
}

function roundThreeDecimals(value: number): number {
  return Math.round(value * 1_000) / 1_000;
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
}

function wrapToPi(angle: number): number {
  let wrapped = angle;
  while (wrapped > Math.PI) wrapped -= 2 * Math.PI;
  while (wrapped <= -Math.PI) wrapped += 2 * Math.PI;
  return wrapped;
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

function resolveSonarConfig(partial: Partial<SonarConfig> = {}): SonarConfig {
  const config: SonarConfig = {
    sampleRate: partial.sampleRate ?? DEFAULT_SONAR_SAMPLE_RATE,
    startFreqHz: partial.startFreqHz ?? DEFAULT_START_FREQ_HZ,
    endFreqHz: partial.endFreqHz ?? DEFAULT_END_FREQ_HZ,
    chirpSamples: partial.chirpSamples ?? DEFAULT_CHIRP_SAMPLES,
    amplitude: partial.amplitude ?? DEFAULT_AMPLITUDE,
    minRangeMeters: partial.minRangeMeters ?? DEFAULT_MIN_RANGE_METERS,
    maxRangeMeters: partial.maxRangeMeters ?? DEFAULT_MAX_RANGE_METERS,
  };

  if (!Number.isSafeInteger(config.sampleRate) || config.sampleRate < 8_000 || config.sampleRate > 384_000) {
    throw new RangeError('Sonar sampleRate must be an integer between 8,000 and 384,000 Hz.');
  }
  if (!Number.isFinite(config.startFreqHz) || config.startFreqHz <= 0) {
    throw new RangeError('Sonar startFreqHz must be a positive finite number.');
  }
  if (!Number.isFinite(config.endFreqHz) || config.endFreqHz <= config.startFreqHz) {
    throw new RangeError('Sonar endFreqHz must be greater than startFreqHz.');
  }
  if (config.endFreqHz >= config.sampleRate / 2) {
    throw new RangeError(
      `Sonar endFreqHz (${config.endFreqHz} Hz) must be strictly below Nyquist (${config.sampleRate / 2} Hz).`,
    );
  }
  if (!Number.isSafeInteger(config.chirpSamples) || config.chirpSamples < 64) {
    throw new RangeError('Sonar chirpSamples must be an integer >= 64.');
  }
  if (!Number.isFinite(config.amplitude) || config.amplitude <= 0 || config.amplitude > 1) {
    throw new RangeError('Sonar amplitude must be in (0, 1].');
  }
  if (!Number.isFinite(config.minRangeMeters) || config.minRangeMeters < 0) {
    throw new RangeError('Sonar minRangeMeters must be a non-negative finite number.');
  }
  if (!Number.isFinite(config.maxRangeMeters) || config.maxRangeMeters <= config.minRangeMeters) {
    throw new RangeError('Sonar maxRangeMeters must be greater than minRangeMeters.');
  }

  return config;
}

function tukeyWindow(n: number, length: number, alpha = TUKEY_TAPER_ALPHA): number {
  if (length <= 1 || alpha <= 0) return 1;
  const maxIdx = length - 1;
  const edge = 0.5 * alpha * maxIdx;
  if (n < edge) {
    return 0.5 * (1 - Math.cos((Math.PI * n) / edge));
  }
  if (n > maxIdx - edge) {
    return 0.5 * (1 - Math.cos((Math.PI * (maxIdx - n)) / edge));
  }
  return 1;
}

/**
 * Generates a linear ultrasonic FMCW up-chirp (`startFreqHz` to `endFreqHz`)
 * shaped by a raised-cosine (Tukey) edge taper to prevent audible speaker clicks.
 */
export function generateFmcwChirp(config?: Partial<SonarConfig>): Float32Array {
  const resolved = resolveSonarConfig(config);
  const { sampleRate, startFreqHz, endFreqHz, chirpSamples, amplitude } = resolved;
  const durationSec = chirpSamples / sampleRate;
  const slope = (endFreqHz - startFreqHz) / durationSec;
  const chirp = new Float32Array(chirpSamples);

  for (let n = 0; n < chirpSamples; n++) {
    const t = n / sampleRate;
    const phase = 2 * Math.PI * (startFreqHz * t + 0.5 * slope * t * t);
    chirp[n] = amplitude * tukeyWindow(n, chirpSamples) * Math.cos(phase);
  }

  return chirp;
}

/**
 * Active ultrasonic FMCW sonar processor (18.5–20.5 kHz at 48 kHz) providing
 * zero-pixel presence, range, motion, and contact-free chest-rise breathing
 * estimation via analytic dechirping, static clutter cancellation, and
 * unwrapped carrier phase tracking.
 *
 * Wellness-only indicator; not a medical device.
 */
export class UltrasonicSonarProcessor {
  private readonly config: SonarConfig;
  private readonly referenceChirp: Float32Array;
  private readonly refCos: Float64Array;
  private readonly refSin: Float64Array;
  private readonly hannWindow: Float64Array;
  private readonly hannSum: number;
  private readonly fftSize: number;
  private readonly binHz: number;
  private readonly chirpSlopeHzPerSec: number;
  private readonly chirpDurationMs: number;
  private readonly centerWavelengthMeters: number;
  private readonly rangeResolutionMeters: number;
  private readonly binRangeMeters: number;
  private readonly minBin: number;
  private readonly maxBin: number;
  private readonly binCount: number;

  private clutterRe: Float64Array;
  private clutterIm: Float64Array;
  private frameCount = 0;
  private syntheticClockMs = 0;
  private history: RangeFrameRecord[] = [];
  private latestReading: SonarReading;

  constructor(config?: Partial<SonarConfig>) {
    this.config = resolveSonarConfig(config);
    this.referenceChirp = generateFmcwChirp(this.config);

    const { sampleRate, startFreqHz, endFreqHz, chirpSamples, minRangeMeters, maxRangeMeters } = this.config;
    const durationSec = chirpSamples / sampleRate;
    this.chirpDurationMs = durationSec * 1_000;
    this.chirpSlopeHzPerSec = (endFreqHz - startFreqHz) / durationSec;
    const centerFreqHz = 0.5 * (startFreqHz + endFreqHz);
    this.centerWavelengthMeters = SPEED_OF_SOUND_MPS / centerFreqHz;
    this.rangeResolutionMeters = SPEED_OF_SOUND_MPS / (2 * (endFreqHz - startFreqHz));

    this.refCos = new Float64Array(chirpSamples);
    this.refSin = new Float64Array(chirpSamples);
    this.hannWindow = new Float64Array(chirpSamples);

    const denom = chirpSamples > 1 ? chirpSamples - 1 : 1;
    let wSum = 0;
    for (let n = 0; n < chirpSamples; n++) {
      const t = n / sampleRate;
      const phase = 2 * Math.PI * (startFreqHz * t + 0.5 * this.chirpSlopeHzPerSec * t * t);
      this.refCos[n] = Math.cos(phase);
      this.refSin[n] = Math.sin(phase);
      const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / denom);
      this.hannWindow[n] = w;
      wSum += w;
    }
    this.hannSum = Math.max(wSum, 1);

    this.fftSize = nextPowerOfTwo(Math.max(2_048, chirpSamples * 2));
    this.binHz = sampleRate / this.fftSize;
    this.binRangeMeters = (this.binHz / this.chirpSlopeHzPerSec) * (SPEED_OF_SOUND_MPS / 2);

    const maxAllowedBin = Math.floor(this.fftSize / 4);
    const minFreqHz = ((2 * minRangeMeters) / SPEED_OF_SOUND_MPS) * this.chirpSlopeHzPerSec;
    const maxFreqHz = ((2 * maxRangeMeters) / SPEED_OF_SOUND_MPS) * this.chirpSlopeHzPerSec;
    this.minBin = Math.max(1, Math.floor(minFreqHz / this.binHz));
    this.maxBin = Math.min(maxAllowedBin, Math.max(this.minBin + 4, Math.ceil(maxFreqHz / this.binHz)));
    this.binCount = this.maxBin - this.minBin + 1;

    this.clutterRe = new Float64Array(this.binCount);
    this.clutterIm = new Float64Array(this.binCount);
    this.latestReading = this.createEmptyReading(new Date(0).toISOString());
  }

  getReferenceChirp(): Float32Array {
    return new Float32Array(this.referenceChirp);
  }

  getLatestReading(): SonarReading {
    return { ...this.latestReading };
  }

  reset(): void {
    this.clutterRe.fill(0);
    this.clutterIm.fill(0);
    this.frameCount = 0;
    this.syntheticClockMs = 0;
    this.history = [];
    this.latestReading = this.createEmptyReading(new Date(0).toISOString());
  }

  /**
   * Processes one synchronized microphone echo frame aligned to the transmitted
   * FMCW chirp and returns updated presence, range, motion, and breathing estimates.
   */
  processEchoFrame(rxFrame: Float32Array, timestampMs?: number): SonarReading {
    if (rxFrame.length === 0) {
      throw new RangeError('Echo frame must not be empty.');
    }

    const tsMs =
      timestampMs !== undefined && Number.isFinite(timestampMs)
        ? timestampMs
        : this.frameCount === 0
          ? 0
          : this.syntheticClockMs + this.chirpDurationMs;
    this.syntheticClockMs = tsMs;
    const updatedAt = new Date(tsMs).toISOString();

    // Analytic quadrature baseband dechirp: rx[n] * exp(+j * phi_tx[n]) * hann[n].
    const real = new Float64Array(this.fftSize);
    const imag = new Float64Array(this.fftSize);
    const sampleLen = Math.min(rxFrame.length, this.config.chirpSamples);

    for (let n = 0; n < sampleLen; n++) {
      const s = rxFrame[n] * this.hannWindow[n];
      real[n] = s * this.refCos[n];
      imag[n] = s * this.refSin[n];
    }

    fft(real, imag);

    const norm = 2 / this.hannSum;
    const zRe = new Float64Array(this.binCount);
    const zIm = new Float64Array(this.binCount);
    const dRe = new Float64Array(this.binCount);
    const dIm = new Float64Array(this.binCount);

    this.frameCount++;
    const emaAlpha = Math.max(CLUTTER_EMA_ALPHA, 1 / this.frameCount);

    for (let i = 0; i < this.binCount; i++) {
      const bin = this.minBin + i;
      const re = real[bin] * norm;
      const im = imag[bin] * norm;
      zRe[i] = re;
      zIm[i] = im;

      if (this.frameCount === 1) {
        this.clutterRe[i] = re;
        this.clutterIm[i] = im;
        dRe[i] = 0;
        dIm[i] = 0;
      } else {
        const diffRe = re - this.clutterRe[i];
        const diffIm = im - this.clutterIm[i];
        dRe[i] = diffRe;
        dIm[i] = diffIm;
        this.clutterRe[i] += emaAlpha * diffRe;
        this.clutterIm[i] += emaAlpha * diffIm;
      }
    }

    this.history.push({ timestampMs: tsMs, zRe, zIm, dRe, dIm });
    const historyCutoffMs = tsMs - HISTORY_WINDOW_SECONDS * 1_000;
    while (this.history.length > 0 && this.history[0].timestampMs < historyCutoffMs) {
      this.history.shift();
    }

    // Integrate clutter-subtracted range power over recent presence window.
    const presenceCutoffMs = tsMs - PRESENCE_WINDOW_SECONDS * 1_000;
    const binPower = new Float64Array(this.binCount);
    let presenceFrames = 0;

    for (let f = 0; f < this.history.length; f++) {
      const rec = this.history[f];
      if (rec.timestampMs < presenceCutoffMs) continue;
      // Skip initial calibration frame where clutter difference is identically zero.
      if (f === 0 && this.frameCount === this.history.length) continue;
      presenceFrames++;
      for (let i = 0; i < this.binCount; i++) {
        const dr = rec.dRe[i];
        const di = rec.dIm[i];
        binPower[i] += dr * dr + di * di;
      }
    }

    if (presenceFrames < 3) {
      this.latestReading = this.createEmptyReading(updatedAt);
      return this.getLatestReading();
    }

    let peakIdx = 0;
    let peakPower = 0;
    for (let i = 0; i < this.binCount; i++) {
      binPower[i] /= presenceFrames;
      if (binPower[i] > peakPower) {
        peakPower = binPower[i];
        peakIdx = i;
      }
    }

    const excludeHalfBins = Math.max(2, Math.ceil((2 * this.rangeResolutionMeters) / this.binRangeMeters));
    const bgPowers: number[] = [];
    for (let i = 0; i < this.binCount; i++) {
      if (Math.abs(i - peakIdx) > excludeHalfBins) {
        bgPowers.push(binPower[i]);
      }
    }

    const noiseFloor = bgPowers.length > 0 ? median(bgPowers) : 0;
    const peakRms = Math.sqrt(peakPower);
    const minDynamicRms = 1e-5 * this.config.amplitude;

    const rawRangeSnrDb =
      peakRms < minDynamicRms
        ? 0
        : clamp(10 * Math.log10(Math.max(peakPower, 1e-24) / Math.max(noiseFloor, 1e-24)), -30, 60);

    const presence = peakRms >= minDynamicRms && rawRangeSnrDb >= MIN_PRESENCE_SNR_DB;
    if (!presence) {
      this.latestReading = {
        presence: false,
        targetRangeMeters: null,
        breathingBpm: null,
        motionLevel: 0,
        snrDb: Math.max(0, roundOneDecimal(rawRangeSnrDb)),
        zeroPixelMode: true,
        wellnessOnly: true,
        updatedAt,
      };
      return this.getLatestReading();
    }

    // Sub-bin parabolic interpolation for range estimation.
    let rangeDelta = 0;
    if (peakIdx > 0 && peakIdx < this.binCount - 1) {
      const yLeft = Math.sqrt(binPower[peakIdx - 1]);
      const yCenter = Math.sqrt(binPower[peakIdx]);
      const yRight = Math.sqrt(binPower[peakIdx + 1]);
      const denom = yLeft - 2 * yCenter + yRight;
      if (denom < -1e-18) {
        rangeDelta = clamp((0.5 * (yLeft - yRight)) / denom, -0.5, 0.5);
      }
    }

    const exactBin = this.minBin + peakIdx + rangeDelta;
    const beatFreqHz = exactBin * this.binHz;
    const targetRangeMeters = roundThreeDecimals(
      clamp(
        (beatFreqHz / this.chirpSlopeHzPerSec) * (SPEED_OF_SOUND_MPS / 2),
        this.config.minRangeMeters,
        this.config.maxRangeMeters,
      ),
    );

    // Extract unwrapped carrier phase displacement trace at the dominant target bin.
    const displacement = this.extractDisplacementTrace(peakIdx);
    const motionLevel = this.computeMotionLevel(displacement);
    const breathingBpm = this.estimateBreathingBpm(displacement);

    this.latestReading = {
      presence: true,
      targetRangeMeters,
      breathingBpm,
      motionLevel: roundThreeDecimals(motionLevel),
      snrDb: roundOneDecimal(rawRangeSnrDb),
      zeroPixelMode: true,
      wellnessOnly: true,
      updatedAt,
    };
    return this.getLatestReading();
  }

  private extractDisplacementTrace(binIdx: number): Float64Array {
    const count = this.history.length;
    const cRe = new Float64Array(count);
    const cIm = new Float64Array(count);
    const baseRe = this.clutterRe[binIdx];
    const baseIm = this.clutterIm[binIdx];

    let minMag = Infinity;
    let maxMag = 0;
    for (let i = 0; i < count; i++) {
      const re = this.history[i].zRe[binIdx] - baseRe;
      const im = this.history[i].zIm[binIdx] - baseIm;
      cRe[i] = re;
      cIm[i] = im;
      const mag = Math.hypot(re, im);
      if (mag < minMag) minMag = mag;
      if (mag > maxMag) maxMag = mag;
    }

    const displacement = new Float64Array(count);
    const phaseToMeters = this.centerWavelengthMeters / (4 * Math.PI);

    if (maxMag <= 1e-12) {
      return displacement;
    }

    // For sub-millimeter excursions passing through the origin after clutter subtraction,
    // project along the dominant complex axis to avoid +/-pi phase-flip discontinuities.
    if (minMag / maxMag < MIN_ORIGIN_CLEARANCE_RATIO) {
      let sXX = 0;
      let sXY = 0;
      let sYY = 0;
      for (let i = 0; i < count; i++) {
        sXX += cRe[i] * cRe[i];
        sXY += cRe[i] * cIm[i];
        sYY += cIm[i] * cIm[i];
      }
      const axisAngle = 0.5 * Math.atan2(2 * sXY, sXX - sYY);
      const uRe = Math.cos(axisAngle);
      const uIm = Math.sin(axisAngle);
      for (let i = 0; i < count; i++) {
        const proj = (cRe[i] * uRe + cIm[i] * uIm) / maxMag;
        displacement[i] = phaseToMeters * proj;
      }
      return displacement;
    }

    // Standard unwrapped carrier phase: delta_d = lambda * delta_phi / (4 * pi).
    let prevAngle = Math.atan2(cIm[0], cRe[0]);
    let unwrapped = prevAngle;
    displacement[0] = 0;
    for (let i = 1; i < count; i++) {
      const angle = Math.atan2(cIm[i], cRe[i]);
      unwrapped += wrapToPi(angle - prevAngle);
      prevAngle = angle;
      displacement[i] = phaseToMeters * (unwrapped - Math.atan2(cIm[0], cRe[0]));
    }

    return displacement;
  }

  private computeMotionLevel(displacement: Float64Array): number {
    const count = displacement.length;
    if (count < 2) return 0;

    const latestTs = this.history[count - 1].timestampMs;
    const cutoffMs = latestTs - 2_000;
    let velSqSum = 0;
    let velCount = 0;

    for (let i = 1; i < count; i++) {
      if (this.history[i].timestampMs < cutoffMs) continue;
      const dtSec = (this.history[i].timestampMs - this.history[i - 1].timestampMs) / 1_000;
      if (dtSec <= 1e-4) continue;
      const velMps = (displacement[i] - displacement[i - 1]) / dtSec;
      velSqSum += velMps * velMps;
      velCount++;
    }

    if (velCount === 0) return 0;
    const rmsVelMps = Math.sqrt(velSqSum / velCount);
    return clamp(1 - Math.exp(-rmsVelMps / 0.02), 0, 1);
  }

  private estimateBreathingBpm(displacement: Float64Array): number | null {
    const count = this.history.length;
    if (count < MIN_BREATHING_FRAMES) return null;

    const t0 = this.history[0].timestampMs;
    const t1 = this.history[count - 1].timestampMs;
    const spanSec = (t1 - t0) / 1_000;
    if (spanSec < MIN_BREATHING_WINDOW_SECONDS) return null;

    const dts: number[] = [];
    for (let i = 1; i < count; i++) {
      const dtSec = (this.history[i].timestampMs - this.history[i - 1].timestampMs) / 1_000;
      if (dtSec > 0) dts.push(dtSec);
    }
    if (dts.length === 0) return null;

    const medianDt = median(dts);
    const targetFps = clamp(1 / Math.max(medianDt, 1e-4), 4, 40);
    const resampledLen = Math.floor(spanSec * targetFps) + 1;
    if (resampledLen < MIN_BREATHING_FRAMES) return null;

    const uniform = new Float64Array(resampledLen);
    let cursor = 0;
    for (let k = 0; k < resampledLen; k++) {
      const t = t0 + (k * 1_000) / targetFps;
      while (cursor + 1 < count - 1 && this.history[cursor + 1].timestampMs < t) {
        cursor++;
      }
      const leftTs = this.history[cursor].timestampMs;
      const rightIdx = Math.min(cursor + 1, count - 1);
      const rightTs = this.history[rightIdx].timestampMs;
      const dt = rightTs - leftTs;
      const frac = dt > 0 ? clamp((t - leftTs) / dt, 0, 1) : 0;
      uniform[k] = displacement[cursor] + (displacement[rightIdx] - displacement[cursor]) * frac;
    }

    const detrended = linearDetrend(uniform);
    const fftSize = nextPowerOfTwo(Math.max(512, resampledLen * 4));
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
    const minBin = Math.max(1, Math.floor(MIN_BREATHING_HZ / binHz));
    const maxBin = Math.min(halfBins - 1, Math.ceil(Math.min(MAX_BREATHING_HZ, targetFps / 2 - binHz) / binHz));
    if (maxBin <= minBin + 2) return null;

    const power = new Float64Array(halfBins + 1);
    let peakBin = minBin;
    let peakPower = 0;
    for (let k = minBin; k <= maxBin; k++) {
      const p = real[k] * real[k] + imag[k] * imag[k];
      power[k] = p;
      if (p > peakPower) {
        peakPower = p;
        peakBin = k;
      }
    }

    if (peakPower <= 1e-24) return null;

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
    const halfPeakHz = Math.max(0.08, 1.5 / spanSec);
    let signalPower = 0;
    let noisePower = 0;
    let noiseBins = 0;

    for (let k = minBin; k <= maxBin; k++) {
      if (Math.abs(k * binHz - peakFreqHz) <= halfPeakHz) {
        signalPower += power[k];
      } else {
        noisePower += power[k];
        noiseBins++;
      }
    }

    if (noiseBins === 0) return null;
    const breathSnrDb = 10 * Math.log10(Math.max(signalPower, 1e-24) / Math.max(noisePower, 1e-24));
    if (breathSnrDb < MIN_BREATHING_SNR_DB) return null;

    return roundOneDecimal(clamp(peakFreqHz * 60, MIN_BREATHING_HZ * 60, MAX_BREATHING_HZ * 60));
  }

  private createEmptyReading(updatedAt: string): SonarReading {
    return {
      presence: false,
      targetRangeMeters: null,
      breathingBpm: null,
      motionLevel: 0,
      snrDb: 0,
      zeroPixelMode: true,
      wellnessOnly: true,
      updatedAt,
    };
  }
}
