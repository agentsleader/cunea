export type AcousticEventKind =
  | 'smoke_alarm'
  | 'co_alarm'
  | 'babble_laugh'
  | 'cry_hungry'
  | 'cry_discomfort'
  | 'cough_barking'
  | 'cough_dry';

export interface AcousticDetection {
  kind: AcousticEventKind;
  confidence: number;
  peakFreqHz: number;
  db: number;
  urgent: boolean;
  autoCapturePhoto: boolean;
  detail: string;
  detectedAt: string;
}

export interface BandSpec {
  name: string;
  minHz: number;
  maxHz: number;
  stepHz?: number;
}

export interface BandEnergyResult {
  totalEnergy: number;
  bands: Record<string, number>;
  ratios: Record<string, number>;
  peakFreqHz: number;
  peakMagnitude: number;
  db: number;
}

export interface SmokeAlarmDetectorOptions {
  enabled?: boolean;
  sampleRate?: number;
  minDb?: number;
  minTonalityRatio?: number;
  minBandPowerShare?: number;
  cooldownMs?: number;
  minPulseMs?: number;
  maxPulseMs?: number;
  minGapMs?: number;
  maxIntraGapMs?: number;
  t3PauseMs?: number;
}

export interface SmokeAlarmFrameMetrics {
  active: boolean;
  db: number;
  peakFreqHz: number;
  tonalityRatio: number;
  bandPowerShare: number;
}

export interface ClassifyAcousticOptions {
  sampleRate?: number;
  detectedAt?: string;
}

export interface GccPhatOptions {
  sampleRate?: number;
  maxLagSamples?: number;
  epsilon?: number;
}

export interface GccPhatResult {
  lagSamples: number;
  fractionalLagSamples: number;
  delaySec: number;
  peakValue: number;
  peakConfidence: number;
}

export interface AcousticSensor {
  id: string;
  x: number;
  y: number;
}

export interface TdoaMeasurement {
  sensorA: string;
  sensorB: string;
  /** Arrival time difference `t_B - t_A` in seconds (positive means sound reached `sensorA` first). */
  delaySec: number;
  weight?: number;
}

export interface TriangulationOptions {
  speedOfSound?: number;
  roomBounds?: { minX: number; maxX: number; minY: number; maxY: number };
  gridSteps?: number;
  maxIterations?: number;
}

export interface TriangulationResult {
  x: number;
  y: number;
  residualMeters: number;
  iterations: number;
  converged: boolean;
}

export type PcmInput = Int16Array | Buffer | Float64Array;

const DEFAULT_SAMPLE_RATE = 16_000;
const PCM_SCALE = 32_768;
const MIN_DB = -60;
const DEFAULT_SPEED_OF_SOUND = 343;

const DEFAULT_BANDS: readonly BandSpec[] = [
  { name: 'sub', minHz: 60, maxHz: 200, stepHz: 35 },
  { name: 'barkLow', minHz: 200, maxHz: 700, stepHz: 50 },
  { name: 'cryMid', minHz: 300, maxHz: 1_200, stepHz: 75 },
  { name: 'dryHigh', minHz: 800, maxHz: 2_400, stepHz: 100 },
  { name: 'alarmLowerGuard', minHz: 2_250, maxHz: 2_750, stepHz: 100 },
  { name: 'alarmBand', minHz: 3_000, maxHz: 3_300, stepHz: 50 },
  { name: 'alarmUpperGuard', minHz: 3_550, maxHz: 4_050, stepHz: 100 },
  { name: 'highAir', minHz: 4_200, maxHz: 6_800, stepHz: 260 },
];

const ALARM_PROBE_FREQS = [3_000, 3_050, 3_100, 3_150, 3_200, 3_250, 3_300];
const ALARM_GUARD_FREQS = [2_300, 2_500, 2_700, 3_600, 3_800, 4_000];

function validateSampleRate(sampleRate: number): void {
  if (!Number.isSafeInteger(sampleRate) || sampleRate < 1_000 || sampleRate > 384_000) {
    throw new RangeError('Audio sample rate must be an integer between 1,000 and 384,000 Hz.');
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function toFloatSamples(pcm: PcmInput): Float64Array {
  if (pcm instanceof Float64Array) return pcm;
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

function computeStats(samples: Float64Array): { mean: number; power: number; db: number } {
  const n = samples.length;
  if (n === 0) return { mean: 0, power: 0, db: MIN_DB };
  let sum = 0;
  let squares = 0;
  for (let i = 0; i < n; i++) {
    const x = samples[i];
    sum += x;
    squares += x * x;
  }
  const mean = sum / n;
  const power = Math.max(0, squares / n - mean * mean);
  const db = power > 0 ? Math.max(MIN_DB, 10 * Math.log10(power)) : MIN_DB;
  return { mean, power, db };
}

function goertzelFloat(samples: Float64Array, targetFreqHz: number, sampleRate: number, mean = 0): number {
  const n = samples.length;
  if (n === 0 || targetFreqHz <= 0 || targetFreqHz >= sampleRate / 2) return 0;

  const omega = (2 * Math.PI * targetFreqHz) / sampleRate;
  const cosW = Math.cos(omega);
  const sinW = Math.sin(omega);
  const coeff = 2 * cosW;

  let s1 = 0;
  let s2 = 0;
  let windowSum = 0;
  const denom = n > 1 ? n - 1 : 1;

  for (let i = 0; i < n; i++) {
    const w = n > 1 ? 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / denom) : 1;
    windowSum += w;
    const s0 = (samples[i] - mean) * w + coeff * s1 - s2;
    s2 = s1;
    s1 = s0;
  }

  const real = s1 - s2 * cosW;
  const imag = s2 * sinW;
  return windowSum > 0 ? (2 * Math.hypot(real, imag)) / windowSum : 0;
}

/**
 * Pure Hann-windowed Goertzel single-frequency DFT magnitude normalized so a
 * full-scale sine wave of amplitude `A` at `targetFreqHz` returns `~A`.
 */
export function goertzelMagnitude(pcm: PcmInput, targetFreqHz: number, sampleRate = DEFAULT_SAMPLE_RATE): number {
  validateSampleRate(sampleRate);
  const samples = toFloatSamples(pcm);
  if (samples.length < 2) return 0;
  const { mean } = computeStats(samples);
  return goertzelFloat(samples, targetFreqHz, sampleRate, mean);
}

/**
 * Computes multi-band spectral energies and peak frequency using Goertzel probes
 * across configurable nursery frequency bands.
 */
export function computeBandEnergies(
  pcm: PcmInput,
  sampleRate = DEFAULT_SAMPLE_RATE,
  bands: readonly BandSpec[] = DEFAULT_BANDS,
): BandEnergyResult {
  validateSampleRate(sampleRate);
  const samples = toFloatSamples(pcm);
  const { mean, db } = computeStats(samples);
  const nyquist = sampleRate / 2;

  const bandEnergies: Record<string, number> = {};
  const ratios: Record<string, number> = {};
  let totalEnergy = 0;
  let peakFreqHz = 0;
  let peakMagnitude = 0;

  for (const band of bands) {
    const step = band.stepHz && band.stepHz > 0 ? band.stepHz : Math.max(25, (band.maxHz - band.minHz) / 6);
    const low = Math.max(1, band.minHz);
    const high = Math.min(nyquist - 1, band.maxHz);
    let sumEnergy = 0;
    let count = 0;

    for (let f = low; f <= high + 1e-6; f += step) {
      const mag = goertzelFloat(samples, f, sampleRate, mean);
      const energy = 0.5 * mag * mag;
      sumEnergy += energy;
      count++;
      if (mag > peakMagnitude) {
        peakMagnitude = mag;
        peakFreqHz = f;
      }
    }

    const meanEnergy = count > 0 ? sumEnergy / count : 0;
    bandEnergies[band.name] = meanEnergy;
    totalEnergy += meanEnergy;
  }

  for (const band of bands) {
    ratios[band.name] = totalEnergy > 0 ? bandEnergies[band.name] / totalEnergy : 0;
  }

  return { totalEnergy, bands: bandEnergies, ratios, peakFreqHz, peakMagnitude, db };
}

interface AlarmPulse {
  startMs: number;
  endMs: number;
  durationMs: number;
  peakFreqHz: number;
  db: number;
  tonalityRatio: number;
}

/**
 * UL 217 Smoke (Temporal-3) & UL 2034 CO (Temporal-4) narrowband 3.0–3.3 kHz siren detector.
 *
 * Uses Goertzel tonality checks against adjacent guard bands so broadband white noise,
 * baby cries, and 440 Hz tones cannot false-trigger.
 */
export class SmokeAlarmDetector {
  private readonly enabled: boolean;
  private readonly sampleRate: number;
  private readonly minDb: number;
  private readonly minTonalityRatio: number;
  private readonly minBandPowerShare: number;
  private readonly cooldownMs: number;
  private readonly minPulseMs: number;
  private readonly maxPulseMs: number;
  private readonly minGapMs: number;
  private readonly maxIntraGapMs: number;
  private readonly t3PauseMs: number;

  private inPulse = false;
  private pulseStartMs = 0;
  private pulseTooLong = false;
  private pulsePeakFreqHz = 3_100;
  private pulseMaxDb = MIN_DB;
  private pulseMaxTonality = 0;
  private pulses: AlarmPulse[] = [];
  private lastAlertAt = -Infinity;

  constructor(options: SmokeAlarmDetectorOptions = {}) {
    this.enabled = options.enabled ?? true;
    this.sampleRate = options.sampleRate ?? DEFAULT_SAMPLE_RATE;
    validateSampleRate(this.sampleRate);
    this.minDb = options.minDb ?? -34;
    this.minTonalityRatio = options.minTonalityRatio ?? 8;
    this.minBandPowerShare = options.minBandPowerShare ?? 0.25;
    this.cooldownMs = options.cooldownMs ?? 15_000;
    this.minPulseMs = options.minPulseMs ?? 75;
    this.maxPulseMs = options.maxPulseMs ?? 850;
    this.minGapMs = options.minGapMs ?? 60;
    this.maxIntraGapMs = options.maxIntraGapMs ?? 850;
    this.t3PauseMs = options.t3PauseMs ?? 850;
  }

  reset({ preserveCooldown = false } = {}): void {
    this.inPulse = false;
    this.pulseStartMs = 0;
    this.pulseTooLong = false;
    this.pulsePeakFreqHz = 3_100;
    this.pulseMaxDb = MIN_DB;
    this.pulseMaxTonality = 0;
    this.pulses = [];
    if (!preserveCooldown) this.lastAlertAt = -Infinity;
  }

  /** Evaluates a single PCM frame for narrowband 3.0–3.3 kHz piezo siren energy. */
  inspectFrame(pcm: PcmInput): SmokeAlarmFrameMetrics {
    const samples = toFloatSamples(pcm);
    if (samples.length < 32) {
      return { active: false, db: MIN_DB, peakFreqHz: 0, tonalityRatio: 0, bandPowerShare: 0 };
    }
    const { mean, power, db } = computeStats(samples);
    if (db < this.minDb || power <= 1e-12) {
      return { active: false, db, peakFreqHz: 0, tonalityRatio: 0, bandPowerShare: 0 };
    }

    let peakMag = 0;
    let peakFreqHz = 3_100;
    for (const freq of ALARM_PROBE_FREQS) {
      const mag = goertzelFloat(samples, freq, this.sampleRate, mean);
      if (mag > peakMag) {
        peakMag = mag;
        peakFreqHz = freq;
      }
    }

    let guardEnergySum = 0;
    for (const freq of ALARM_GUARD_FREQS) {
      const mag = goertzelFloat(samples, freq, this.sampleRate, mean);
      guardEnergySum += 0.5 * mag * mag;
    }

    const alarmEnergy = 0.5 * peakMag * peakMag;
    const guardMeanEnergy = guardEnergySum / ALARM_GUARD_FREQS.length;
    const tonalityRatio = alarmEnergy / Math.max(guardMeanEnergy, 1e-12);
    const bandPowerShare = alarmEnergy / power;
    const active = tonalityRatio >= this.minTonalityRatio && bandPowerShare >= this.minBandPowerShare;

    return { active, db, peakFreqHz, tonalityRatio, bandPowerShare };
  }

  /** Streams monotonic PCM frames (e.g. 50ms–100ms chunks) and emits on UL 217 T3 or UL 2034 T4 cadence. */
  process(pcm: PcmInput, nowMs: number): AcousticDetection | undefined {
    if (!this.enabled || !Number.isFinite(nowMs)) return undefined;

    const metrics = this.inspectFrame(pcm);

    if (metrics.active) {
      if (!this.inPulse) {
        // Start of a new alarm tone pulse.
        if (this.pulses.length > 0) {
          const prev = this.pulses[this.pulses.length - 1];
          const gap = nowMs - prev.endMs;
          if (gap > this.maxIntraGapMs) {
            this.pulses = [];
          } else if (gap < this.minGapMs) {
            // Brief dropout inside same pulse; merge cleanly.
            this.inPulse = true;
            this.pulseStartMs = prev.startMs;
            this.pulsePeakFreqHz = prev.peakFreqHz;
            this.pulseMaxDb = Math.max(prev.db, metrics.db);
            this.pulseMaxTonality = Math.max(prev.tonalityRatio, metrics.tonalityRatio);
            this.pulses.pop();
          }
        }
        if (!this.inPulse) {
          this.inPulse = true;
          this.pulseStartMs = nowMs;
          this.pulseTooLong = false;
          this.pulsePeakFreqHz = metrics.peakFreqHz;
          this.pulseMaxDb = metrics.db;
          this.pulseMaxTonality = metrics.tonalityRatio;
        }
      } else {
        if (metrics.db > this.pulseMaxDb) {
          this.pulseMaxDb = metrics.db;
          this.pulsePeakFreqHz = metrics.peakFreqHz;
        }
        this.pulseMaxTonality = Math.max(this.pulseMaxTonality, metrics.tonalityRatio);
        if (nowMs - this.pulseStartMs > this.maxPulseMs) {
          // Steady continuous tone cannot be a T3/T4 cadence.
          this.pulseTooLong = true;
          this.pulses = [];
        }
      }
      return undefined;
    }

    // Frame is NOT an active alarm tone.
    if (this.inPulse) {
      const durationMs = nowMs - this.pulseStartMs;
      const wasTooLong = this.pulseTooLong;
      this.inPulse = false;
      this.pulseTooLong = false;

      if (!wasTooLong && durationMs >= this.minPulseMs && durationMs <= this.maxPulseMs) {
        this.pulses.push({
          startMs: this.pulseStartMs,
          endMs: nowMs,
          durationMs,
          peakFreqHz: this.pulsePeakFreqHz,
          db: this.pulseMaxDb,
          tonalityRatio: this.pulseMaxTonality,
        });

        // 4 consecutive temporal pulses -> UL 2034 CO Alarm (T4).
        if (this.pulses.length >= 4) {
          return this.emitDetection('co_alarm', nowMs);
        }
      } else {
        this.pulses = [];
      }
    }

    // 3 consecutive pulses followed by the UL 217 inter-cycle pause -> Smoke Alarm (T3).
    if (this.pulses.length === 3) {
      const lastEnd = this.pulses[2].endMs;
      if (nowMs - lastEnd >= this.t3PauseMs) {
        return this.emitDetection('smoke_alarm', nowMs);
      }
    } else if (this.pulses.length > 0 && nowMs - this.pulses[this.pulses.length - 1].endMs > this.maxIntraGapMs + this.t3PauseMs) {
      this.pulses = [];
    }

    return undefined;
  }

  /** Convenience helper to scan a multi-second PCM buffer in fixed `frameMs` slices. */
  analyzeBuffer(pcm: PcmInput, frameMs = 100): AcousticDetection | undefined {
    const samples = toFloatSamples(pcm);
    const frameSamples = Math.max(32, Math.round((this.sampleRate * frameMs) / 1_000));
    let detected: AcousticDetection | undefined;
    for (let offset = 0, nowMs = 0; offset + frameSamples <= samples.length; offset += frameSamples, nowMs += frameMs) {
      const hit = this.process(samples.subarray(offset, offset + frameSamples), nowMs);
      if (hit) detected = hit;
    }
    return detected;
  }

  private emitDetection(kind: 'smoke_alarm' | 'co_alarm', nowMs: number): AcousticDetection | undefined {
    const group = this.pulses;
    this.pulses = [];
    if (nowMs - this.lastAlertAt < this.cooldownMs) return undefined;
    this.lastAlertAt = nowMs;

    const peakDb = Math.max(...group.map((p) => p.db));
    const avgFreq = group.reduce((sum, p) => sum + p.peakFreqHz, 0) / group.length;
    const avgTonality = group.reduce((sum, p) => sum + p.tonalityRatio, 0) / group.length;
    const confidence = clamp(0.8 + 0.19 * (1 - Math.exp(-avgTonality / 40)), 0, 0.99);
    const pattern = kind === 'smoke_alarm' ? 'T3 (3-pulse)' : 'T4 (4-pulse)';

    return {
      kind,
      confidence,
      peakFreqHz: Math.round(avgFreq),
      db: peakDb,
      urgent: true,
      autoCapturePhoto: false,
      detail: `${pattern} narrowband ${Math.round(avgFreq)} Hz alarm siren detected (tonality ${avgTonality.toFixed(1)}x).`,
      detectedAt: new Date().toISOString(),
    };
  }
}

/** In-place Radix-2 Cooley-Tukey FFT (`real.length === imag.length`, power of 2). */
export function fft(real: Float64Array, imag: Float64Array): void {
  const n = real.length;
  if (n !== imag.length || n === 0 || (n & (n - 1)) !== 0) {
    throw new RangeError('FFT requires equal-length Float64Arrays with a power-of-two length.');
  }

  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tmpR = real[i];
      real[i] = real[j];
      real[j] = tmpR;
      const tmpI = imag[i];
      imag[i] = imag[j];
      imag[j] = tmpI;
    }
  }

  for (let width = 2; width <= n; width <<= 1) {
    const half = width >> 1;
    const angle = (-2 * Math.PI) / width;
    const stepReal = Math.cos(angle);
    const stepImag = Math.sin(angle);
    for (let start = 0; start < n; start += width) {
      let phaseReal = 1;
      let phaseImag = 0;
      for (let even = start; even < start + half; even++) {
        const odd = even + half;
        const oddReal = phaseReal * real[odd] - phaseImag * imag[odd];
        const oddImag = phaseReal * imag[odd] + phaseImag * real[odd];
        real[odd] = real[even] - oddReal;
        imag[odd] = imag[even] - oddImag;
        real[even] += oddReal;
        imag[even] += oddImag;
        const nextReal = phaseReal * stepReal - phaseImag * stepImag;
        phaseImag = phaseReal * stepImag + phaseImag * stepReal;
        phaseReal = nextReal;
      }
    }
  }
}

/** In-place Radix-2 Inverse FFT (`1/N` normalized). */
export function ifft(real: Float64Array, imag: Float64Array): void {
  const n = real.length;
  if (n !== imag.length || n === 0 || (n & (n - 1)) !== 0) {
    throw new RangeError('IFFT requires equal-length Float64Arrays with a power-of-two length.');
  }

  for (let i = 0; i < n; i++) imag[i] = -imag[i];
  fft(real, imag);
  const invN = 1 / n;
  for (let i = 0; i < n; i++) {
    real[i] *= invN;
    imag[i] = -imag[i] * invN;
  }
}

function nextPowerOfTwo(n: number): number {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

/**
 * Classifies nursery vocalizations and respiratory events from a 16 kHz PCM window:
 * - `babble_laugh` (`autoCapturePhoto: true`): harmonic 280–650 Hz pitch bursts with overtones & rhythmic modulation
 * - `cry_hungry` / `cry_discomfort`: sustained rhythmic vocal cry vs. harsh high-frequency discomfort cry
 * - `cough_barking` / `cough_dry`: impulsive 200–700 Hz resonant bark vs. 800–2400 Hz dry cough
 */
export function classifyAcousticFrame(
  pcm: PcmInput,
  sampleRateOrOptions: number | ClassifyAcousticOptions = DEFAULT_SAMPLE_RATE,
): AcousticDetection | null {
  const sampleRate = typeof sampleRateOrOptions === 'number'
    ? sampleRateOrOptions
    : (sampleRateOrOptions.sampleRate ?? DEFAULT_SAMPLE_RATE);
  const detectedAt = typeof sampleRateOrOptions === 'number'
    ? new Date().toISOString()
    : (sampleRateOrOptions.detectedAt ?? new Date().toISOString());

  validateSampleRate(sampleRate);
  const samples = toFloatSamples(pcm);
  const totalSamples = samples.length;
  if (totalSamples < Math.round(sampleRate * 0.06)) return null;

  const frameMs = 20;
  const frameSize = Math.max(32, Math.round((sampleRate * frameMs) / 1_000));
  const frameCount = Math.floor(totalSamples / frameSize);
  if (frameCount < 2) return null;

  const framePowers = new Float64Array(frameCount);
  const frameMeans = new Float64Array(frameCount);
  let peakPower = 0;
  let totalPowerSum = 0;

  for (let f = 0; f < frameCount; f++) {
    const start = f * frameSize;
    let sum = 0;
    let sq = 0;
    for (let i = 0; i < frameSize; i++) {
      const v = samples[start + i];
      sum += v;
      sq += v * v;
    }
    const mean = sum / frameSize;
    const power = Math.max(0, sq / frameSize - mean * mean);
    frameMeans[f] = mean;
    framePowers[f] = power;
    if (power > peakPower) peakPower = power;
    totalPowerSum += power;
  }

  const meanPower = totalPowerSum / frameCount;
  const db = meanPower > 0 ? Math.max(MIN_DB, 10 * Math.log10(meanPower)) : MIN_DB;
  const peakDb = peakPower > 0 ? Math.max(MIN_DB, 10 * Math.log10(peakPower)) : MIN_DB;

  const quietPower = 10 ** (-45 / 10);
  const sharpPeakPower = 10 ** (-35 / 10);
  if (meanPower < quietPower && peakPower < sharpPeakPower) return null;

  // Envelope modulation (coefficient of variation of frame power).
  let varSum = 0;
  for (let f = 0; f < frameCount; f++) {
    const diff = framePowers[f] - meanPower;
    varSum += diff * diff;
  }
  const modulation = meanPower > 0 ? Math.sqrt(varSum / frameCount) / meanPower : 0;

  // Active frame detection & averaged Hann-windowed power spectrum (zero-padded to >= 1024).
  const activeThreshold = Math.max(quietPower, peakPower * 0.06);
  const fftSize = Math.max(1_024, nextPowerOfTwo(frameSize));
  const real = new Float64Array(fftSize);
  const imag = new Float64Array(fftSize);
  const spectrum = new Float64Array(fftSize / 2 + 1);
  const window = Float64Array.from(
    { length: frameSize },
    (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (frameSize - 1)),
  );

  let activeFrames = 0;
  let burstCount = 0;
  let currentRun = 0;
  let longestRunFrames = 0;

  for (let f = 0; f < frameCount; f++) {
    if (framePowers[f] < activeThreshold) {
      currentRun = 0;
      continue;
    }
    if (currentRun === 0) burstCount++;
    currentRun++;
    if (currentRun > longestRunFrames) longestRunFrames = currentRun;
    activeFrames++;

    const start = f * frameSize;
    const mean = frameMeans[f];
    real.fill(0);
    imag.fill(0);
    for (let i = 0; i < frameSize; i++) {
      real[i] = (samples[start + i] - mean) * window[i];
    }
    fft(real, imag);
    for (let bin = 1; bin < spectrum.length; bin++) {
      spectrum[bin] += real[bin] * real[bin] + imag[bin] * imag[bin];
    }
  }

  if (activeFrames === 0) return null;

  const activeMs = activeFrames * frameMs;
  const longestRunMs = longestRunFrames * frameMs;
  const dutyCycle = activeFrames / frameCount;
  const binHz = sampleRate / fftSize;

  let specTotal = 0;
  let logSum = 0;
  let centroidNum = 0;
  let lowSub = 0;
  let barkBand = 0;
  let cryMidBand = 0;
  let dryCoughBand = 0;
  let harshHighBand = 0;
  let peakBin = 1;
  let peakBinPower = 0;

  for (let bin = 1; bin < spectrum.length; bin++) {
    const p = spectrum[bin];
    const hz = bin * binHz;
    specTotal += p;
    logSum += Math.log(Math.max(p, 1e-24));
    centroidNum += hz * p;
    if (hz >= 80 && hz <= 4_500 && p > peakBinPower) {
      peakBinPower = p;
      peakBin = bin;
    }
    if (hz >= 60 && hz < 200) lowSub += p;
    if (hz >= 200 && hz <= 700) barkBand += p;
    if (hz >= 300 && hz <= 1_200) cryMidBand += p;
    if (hz >= 800 && hz <= 2_400) dryCoughBand += p;
    if (hz >= 1_400 && hz <= 4_000) harshHighBand += p;
  }

  if (specTotal <= 1e-18) return null;

  const meanSpecPower = specTotal / (spectrum.length - 1);
  const flatness = Math.exp(logSum / (spectrum.length - 1)) / meanSpecPower;
  const spectralCentroidHz = centroidNum / specTotal;
  const peakFreqHz = Math.round(peakBin * binHz);

  const lowSubRatio = lowSub / specTotal;
  const barkRatio = barkBand / specTotal;
  const cryMidRatio = cryMidBand / specTotal;
  const dryCoughRatio = dryCoughBand / specTotal;
  const harshHighRatio = harshHighBand / specTotal;

  // Reject steady broadband noise (white/pink/rain curtains) and low mechanical rumble.
  if (flatness > 0.42 && modulation < 0.35 && activeMs >= 120) return null;
  if (lowSubRatio > 0.62 && barkRatio < 0.35 && modulation < 0.45) return null;

  // Estimate fundamental pitch f0 in 260–680 Hz and harmonic overtone support.
  const bandNeighborhoodEnergy = (hz: number): number => {
    const center = Math.round(hz / binHz);
    let e = 0;
    for (let b = Math.max(1, center - 2); b <= Math.min(spectrum.length - 1, center + 2); b++) {
      e += spectrum[b];
    }
    return e;
  };

  let bestF0Hz = 0;
  let bestF0Score = 0;
  let bestFundEnergy = 0;
  let bestOvertoneEnergy = 0;
  const minF0Bin = Math.max(1, Math.floor(260 / binHz));
  const maxF0Bin = Math.min(spectrum.length - 1, Math.ceil(680 / binHz));

  for (let b = minF0Bin; b <= maxF0Bin; b++) {
    const f0 = b * binHz;
    const e1 = bandNeighborhoodEnergy(f0);
    // Require genuine fundamental energy (prevents sub-harmonic false locks).
    if (e1 < 0.14 * specTotal) continue;
    const e2 = bandNeighborhoodEnergy(f0 * 2);
    const e3 = bandNeighborhoodEnergy(f0 * 3);
    const e4 = f0 * 4 < sampleRate / 2 ? bandNeighborhoodEnergy(f0 * 4) : 0;
    const score = e1 + 0.9 * e2 + 0.7 * e3 + 0.4 * e4;
    if (score > bestF0Score) {
      bestF0Score = score;
      bestF0Hz = f0;
      bestFundEnergy = e1;
      bestOvertoneEnergy = e2 + e3 + e4;
    }
  }

  const overtoneRatio = bestFundEnergy > 0 ? bestOvertoneEnergy / bestFundEnergy : 0;
  const harmonicRatio = (bestFundEnergy + bestOvertoneEnergy) / specTotal;

  // 1. Babble / Laugh: harmonic 280–650 Hz pitch bursts with overtones, rhythmic modulation, moderate level.
  if (
    bestF0Hz >= 260 &&
    bestF0Hz <= 680 &&
    harmonicRatio >= 0.48 &&
    overtoneRatio >= 0.08 &&
    flatness < 0.28 &&
    harshHighRatio < 0.35 &&
    db >= -42 &&
    db <= -6 &&
    ((burstCount >= 2 && longestRunMs <= 520) || (burstCount >= 3 && modulation >= 0.28))
  ) {
    const confidence = clamp(
      0.62 + 0.18 * harmonicRatio + 0.12 * Math.min(1, overtoneRatio * 2) + 0.07 * Math.min(1, modulation),
      0,
      0.99,
    );
    return {
      kind: 'babble_laugh',
      confidence,
      peakFreqHz: Math.round(bestF0Hz),
      db,
      urgent: false,
      autoCapturePhoto: true,
      detail: `Harmonic babble/laugh bursts around ${Math.round(bestF0Hz)} Hz (${burstCount} syllables, overtone ratio ${overtoneRatio.toFixed(2)}).`,
      detectedAt,
    };
  }

  // 2. Impulsive Cough bursts: barking (200–700 Hz resonant) vs. dry (800–2400 Hz).
  const isImpulsive =
    peakPower >= sharpPeakPower &&
    activeMs >= 40 &&
    activeMs <= 620 &&
    longestRunMs <= 340 &&
    (modulation >= 0.42 || dutyCycle <= 0.55);

  if (isImpulsive) {
    if (barkRatio >= 0.38 && barkRatio > dryCoughRatio) {
      const confidence = clamp(0.62 + 0.24 * barkRatio + 0.1 * Math.min(1, modulation), 0, 0.98);
      return {
        kind: 'cough_barking',
        confidence,
        peakFreqHz,
        db,
        urgent: false,
        autoCapturePhoto: false,
        detail: `Impulsive low-resonant barking cough burst (${peakFreqHz} Hz peak, ${activeMs} ms active).`,
        detectedAt,
      };
    }
    if (dryCoughRatio >= 0.35 && dryCoughRatio >= barkRatio) {
      const confidence = clamp(0.6 + 0.24 * dryCoughRatio + 0.1 * Math.min(1, modulation), 0, 0.98);
      return {
        kind: 'cough_dry',
        confidence,
        peakFreqHz,
        db,
        urgent: false,
        autoCapturePhoto: false,
        detail: `Impulsive dry cough burst (${peakFreqHz} Hz peak, ${activeMs} ms active).`,
        detectedAt,
      };
    }
  }

  // 3. Sustained Cry profiles: harsh high-frequency discomfort vs. rhythmic tonal hungry cry.
  if (activeMs >= 260 && longestRunMs >= 200 && flatness < 0.48) {
    if (db >= -28 && (harshHighRatio >= 0.32 || spectralCentroidHz >= 1_450 || peakFreqHz >= 1_300)) {
      const confidence = clamp(0.62 + 0.22 * harshHighRatio + 0.12 * (1 - flatness), 0, 0.99);
      return {
        kind: 'cry_discomfort',
        confidence,
        peakFreqHz,
        db,
        urgent: false,
        autoCapturePhoto: false,
        detail: `Sustained high-intensity discomfort cry (${peakFreqHz} Hz peak, centroid ${Math.round(spectralCentroidHz)} Hz).`,
        detectedAt,
      };
    }

    if (db >= -34 && cryMidRatio >= 0.45 && flatness < 0.42) {
      const confidence = clamp(0.6 + 0.26 * cryMidRatio + 0.1 * (1 - flatness), 0, 0.98);
      return {
        kind: 'cry_hungry',
        confidence,
        peakFreqHz,
        db,
        urgent: false,
        autoCapturePhoto: false,
        detail: `Sustained rhythmic tonal cry (${peakFreqHz} Hz peak, ${activeMs} ms active).`,
        detectedAt,
      };
    }
  }

  return null;
}

/**
 * Estimates Time-Difference-of-Arrival (TDOA) between two synchronized PCM buffers
 * using Generalized Cross-Correlation with Phase Transform (GCC-PHAT).
 *
 * Sign convention: positive `lagSamples` / `delaySec` means `signalB` is delayed
 * relative to `signalA` (`signalB[n] ≈ signalA[n - lag]`, i.e., `t_B - t_A > 0`).
 */
export function estimateTdoaGccPhat(
  signalA: PcmInput,
  signalB: PcmInput,
  options: GccPhatOptions = {},
): GccPhatResult {
  const sampleRate = options.sampleRate ?? DEFAULT_SAMPLE_RATE;
  validateSampleRate(sampleRate);
  const epsilon = options.epsilon ?? 1e-12;

  const a = toFloatSamples(signalA);
  const b = toFloatSamples(signalB);
  const length = Math.max(a.length, b.length);
  if (length < 4) {
    throw new RangeError('GCC-PHAT requires at least 4 samples in each signal.');
  }

  const fftSize = nextPowerOfTwo(length * 2);
  const realA = new Float64Array(fftSize);
  const imagA = new Float64Array(fftSize);
  const realB = new Float64Array(fftSize);
  const imagB = new Float64Array(fftSize);

  const statsA = computeStats(a);
  const statsB = computeStats(b);
  for (let i = 0; i < a.length; i++) realA[i] = a[i] - statsA.mean;
  for (let i = 0; i < b.length; i++) realB[i] = b[i] - statsB.mean;

  fft(realA, imagA);
  fft(realB, imagB);

  // Cross-power spectrum G_BA(k) = B(k) * conj(A(k)).
  const realC = new Float64Array(fftSize);
  const imagC = new Float64Array(fftSize);
  const mags = new Float64Array(fftSize);
  let maxMag = 0;

  for (let k = 0; k < fftSize; k++) {
    const cr = realB[k] * realA[k] + imagB[k] * imagA[k];
    const ci = imagB[k] * realA[k] - realB[k] * imagA[k];
    const mag = Math.hypot(cr, ci);
    realC[k] = cr;
    imagC[k] = ci;
    mags[k] = mag;
    if (mag > maxMag) maxMag = mag;
  }

  const floor = Math.max(epsilon, maxMag * 1e-6);
  for (let k = 0; k < fftSize; k++) {
    const denom = Math.max(mags[k], floor);
    realC[k] /= denom;
    imagC[k] /= denom;
  }

  ifft(realC, imagC);

  const maxLag = Math.min(
    options.maxLagSamples ?? Math.floor(length / 2),
    Math.floor(fftSize / 2) - 1,
  );

  let bestLag = 0;
  let bestVal = -Infinity;
  for (let lag = -maxLag; lag <= maxLag; lag++) {
    const idx = (lag + fftSize) % fftSize;
    const val = realC[idx];
    if (val > bestVal) {
      bestVal = val;
      bestLag = lag;
    }
  }

  // 3-point parabolic interpolation for sub-sample precision.
  let delta = 0;
  if (bestLag > -maxLag && bestLag < maxLag) {
    const yLeft = realC[(bestLag - 1 + fftSize) % fftSize];
    const yCenter = bestVal;
    const yRight = realC[(bestLag + 1 + fftSize) % fftSize];
    const denom = yLeft - 2 * yCenter + yRight;
    if (denom < -1e-12) {
      delta = clamp((0.5 * (yLeft - yRight)) / denom, -0.5, 0.5);
    }
  }

  // Estimate peak prominence vs. background correlation floor.
  let bgSquares = 0;
  let bgCount = 0;
  for (let lag = -maxLag; lag <= maxLag; lag++) {
    if (Math.abs(lag - bestLag) <= 2) continue;
    const val = realC[(lag + fftSize) % fftSize];
    bgSquares += val * val;
    bgCount++;
  }
  const bgRms = bgCount > 0 ? Math.sqrt(bgSquares / bgCount) : 0;
  const snr = bestVal > 0 ? bestVal / Math.max(bgRms, 1e-12) : 0;
  const peakConfidence = bestVal <= 0 ? 0 : clamp(1 - Math.exp(-Math.max(0, snr - 2) / 5), 0, 1);

  const fractionalLagSamples = bestLag + delta;
  return {
    lagSamples: bestLag,
    fractionalLagSamples,
    delaySec: fractionalLagSamples / sampleRate,
    peakValue: bestVal,
    peakConfidence,
  };
}

/**
 * Solves 2D room sound source coordinates `(x, y)` in meters from 3+ sensor coordinates
 * and pairwise TDOA measurements via coarse grid initialization + damped Gauss-Newton
 * (Levenberg-Marquardt) hyperbolic multilateration.
 */
export function triangulateSoundSource(
  sensors: readonly AcousticSensor[],
  measurements: readonly TdoaMeasurement[],
  options: TriangulationOptions = {},
): TriangulationResult {
  const speedOfSound = options.speedOfSound ?? DEFAULT_SPEED_OF_SOUND;
  const gridSteps = options.gridSteps ?? 24;
  const maxIterations = options.maxIterations ?? 40;

  if (!Number.isFinite(speedOfSound) || speedOfSound <= 0) {
    throw new RangeError('speedOfSound must be a positive finite number.');
  }
  if (sensors.length < 3) {
    throw new RangeError('Acoustic triangulation requires at least 3 sensors.');
  }

  const sensorMap = new Map<string, AcousticSensor>();
  for (const sensor of sensors) {
    if (!Number.isFinite(sensor.x) || !Number.isFinite(sensor.y)) {
      throw new RangeError(`Sensor ${sensor.id} has non-finite coordinates.`);
    }
    sensorMap.set(sensor.id, sensor);
  }
  if (sensorMap.size < 3) {
    throw new RangeError('Acoustic triangulation requires at least 3 distinct sensor IDs.');
  }

  interface ResolvedPair {
    a: AcousticSensor;
    b: AcousticSensor;
    targetDiff: number;
    weight: number;
  }

  const pairs: ResolvedPair[] = [];
  for (const m of measurements) {
    const a = sensorMap.get(m.sensorA);
    const b = sensorMap.get(m.sensorB);
    if (!a || !b || a.id === b.id || !Number.isFinite(m.delaySec)) continue;
    const weight = m.weight === undefined ? 1 : Math.max(0, m.weight);
    if (weight === 0) continue;
    pairs.push({ a, b, targetDiff: m.delaySec * speedOfSound, weight });
  }

  if (pairs.length < 2) {
    throw new RangeError('Acoustic triangulation requires at least 2 valid pairwise TDOA measurements.');
  }

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const s of sensors) {
    if (s.x < minX) minX = s.x;
    if (s.x > maxX) maxX = s.x;
    if (s.y < minY) minY = s.y;
    if (s.y > maxY) maxY = s.y;
  }
  const margin = Math.max(2, Math.max(maxX - minX, maxY - minY) * 0.6);
  const bounds = options.roomBounds ?? {
    minX: minX - margin,
    maxX: maxX + margin,
    minY: minY - margin,
    maxY: maxY + margin,
  };

  const evaluateCost = (x: number, y: number): number => {
    let cost = 0;
    for (const p of pairs) {
      const dA = Math.hypot(x - p.a.x, y - p.a.y);
      const dB = Math.hypot(x - p.b.x, y - p.b.y);
      const r = (dB - dA) - p.targetDiff;
      cost += 0.5 * p.weight * r * r;
    }
    return cost;
  };

  // Stage 1: Coarse 2D grid search to pick top starting candidates and avoid local minima.
  const candidates: Array<{ x: number; y: number; cost: number }> = [];
  for (let gx = 0; gx <= gridSteps; gx++) {
    const x = bounds.minX + ((bounds.maxX - bounds.minX) * gx) / gridSteps;
    for (let gy = 0; gy <= gridSteps; gy++) {
      const y = bounds.minY + ((bounds.maxY - bounds.minY) * gy) / gridSteps;
      candidates.push({ x, y, cost: evaluateCost(x, y) });
    }
  }
  candidates.sort((u, v) => u.cost - v.cost);

  const refine = (startX: number, startY: number): TriangulationResult & { cost: number } => {
    let x = startX;
    let y = startY;
    let cost = evaluateCost(x, y);
    let lambda = 1e-3;
    let converged = false;
    let iterations = 0;

    for (let iter = 0; iter < maxIterations; iter++) {
      iterations = iter + 1;
      let h00 = 0;
      let h01 = 0;
      let h11 = 0;
      let g0 = 0;
      let g1 = 0;

      for (const p of pairs) {
        const dxA = x - p.a.x;
        const dyA = y - p.a.y;
        const dxB = x - p.b.x;
        const dyB = y - p.b.y;
        const dA = Math.max(Math.hypot(dxA, dyA), 1e-9);
        const dB = Math.max(Math.hypot(dxB, dyB), 1e-9);
        const r = (dB - dA) - p.targetDiff;
        const jx = dxB / dB - dxA / dA;
        const jy = dyB / dB - dyA / dA;

        h00 += p.weight * jx * jx;
        h01 += p.weight * jx * jy;
        h11 += p.weight * jy * jy;
        g0 += p.weight * jx * r;
        g1 += p.weight * jy * r;
      }

      const a00 = h00 + lambda;
      const a11 = h11 + lambda;
      const det = a00 * a11 - h01 * h01;
      if (Math.abs(det) < 1e-18) {
        lambda *= 10;
        continue;
      }

      const stepX = -(a11 * g0 - h01 * g1) / det;
      const stepY = -(-h01 * g0 + a00 * g1) / det;
      const nextX = x + stepX;
      const nextY = y + stepY;
      const nextCost = evaluateCost(nextX, nextY);

      if (nextCost <= cost) {
        x = nextX;
        y = nextY;
        cost = nextCost;
        lambda = Math.max(1e-7, lambda * 0.35);
        if (Math.hypot(stepX, stepY) < 1e-7) {
          converged = true;
          break;
        }
      } else {
        lambda = Math.min(1e6, lambda * 5);
      }
    }

    let residualSq = 0;
    for (const p of pairs) {
      const dA = Math.hypot(x - p.a.x, y - p.a.y);
      const dB = Math.hypot(x - p.b.x, y - p.b.y);
      const r = (dB - dA) - p.targetDiff;
      residualSq += r * r;
    }

    return {
      x,
      y,
      residualMeters: Math.sqrt(residualSq / pairs.length),
      iterations,
      converged,
      cost,
    };
  };

  // Stage 2: Refine top 3 grid candidates and pick the global minimum.
  let best = refine(candidates[0].x, candidates[0].y);
  for (let i = 1; i < Math.min(3, candidates.length); i++) {
    const candidate = refine(candidates[i].x, candidates[i].y);
    if (candidate.cost < best.cost) best = candidate;
  }

  return {
    x: best.x,
    y: best.y,
    residualMeters: best.residualMeters,
    iterations: best.iterations,
    converged: best.converged,
  };
}

/**
 * End-to-end multi-mic localization: computes pairwise GCC-PHAT TDOAs across 3+ synchronized
 * sensor buffers and solves 2D room coordinates `(x, y)` weighted by cross-correlation confidence.
 */
export function triangulateFromBuffers(
  sensors: readonly (AcousticSensor & { pcm: PcmInput })[],
  options: TriangulationOptions & { sampleRate?: number } = {},
): TriangulationResult {
  const sampleRate = options.sampleRate ?? DEFAULT_SAMPLE_RATE;
  const speedOfSound = options.speedOfSound ?? DEFAULT_SPEED_OF_SOUND;
  const measurements: TdoaMeasurement[] = [];

  for (let i = 0; i < sensors.length; i++) {
    for (let j = i + 1; j < sensors.length; j++) {
      const sA = sensors[i];
      const sB = sensors[j];
      const dist = Math.hypot(sB.x - sA.x, sB.y - sA.y);
      const maxLagSamples = Math.ceil((dist / speedOfSound) * sampleRate) + 4;
      const tdoa = estimateTdoaGccPhat(sA.pcm, sB.pcm, { sampleRate, maxLagSamples });
      measurements.push({
        sensorA: sA.id,
        sensorB: sB.id,
        delaySec: tdoa.delaySec,
        weight: Math.max(0.05, tdoa.peakConfidence),
      });
    }
  }

  return triangulateSoundSource(sensors, measurements, options);
}
