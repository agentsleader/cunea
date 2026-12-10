import type { NurseryClimate } from '@cunea/shared';

export interface NurseryClimateReading {
  tempC?: number;
  tempF?: number;
  humidityPct?: number;
  source?: string;
  recordedAt?: string;
}

const COMFORT_LABELS = {
  ideal: 'Comfortable',
  cool: 'A bit cool',
  warm: 'A bit warm',
  humid: 'A bit humid',
  dry: 'A bit dry',
} as const;

export type NurseryComfort = keyof typeof COMFORT_LABELS;

export type NurseryClimateStatus = NurseryClimate & { label: typeof COMFORT_LABELS[NurseryComfort] };

const STALE_AFTER_MS = 15 * 60_000;

function inRange(value: number, min: number, max: number): boolean {
  return Number.isFinite(value) && value >= min && value <= max;
}

function comfortFor(tempF?: number, humidityPct?: number): NurseryComfort {
  // Use Cunea's comfort targets. Give temperature priority when both readings are outside them.
  if (tempF !== undefined && tempF < 68) return 'cool';
  if (tempF !== undefined && tempF > 72) return 'warm';
  if (humidityPct !== undefined && humidityPct < 30) return 'dry';
  if (humidityPct !== undefined && humidityPct > 60) return 'humid';
  return 'ideal';
}

export class ClimateTracker {
  #reading?: Omit<NurseryClimateStatus, 'stale'>;
  #recordedAtMs = -Infinity;

  update({ tempC, tempF, humidityPct, source, recordedAt }: NurseryClimateReading): NurseryClimateStatus {
    if (tempC === undefined && tempF === undefined && humidityPct === undefined) {
      throw new TypeError('A climate reading needs a temperature or humidity.');
    }
    if ((tempC !== undefined && !inRange(tempC, -10, 50)) ||
        (tempF !== undefined && !inRange(tempF, 14, 122)) ||
        (humidityPct !== undefined && !inRange(humidityPct, 0, 100))) {
      throw new RangeError('Climate reading is out of range.');
    }
    if (tempC !== undefined && tempF !== undefined && Math.abs(tempC - (tempF - 32) * 5 / 9) > 0.3) {
      throw new RangeError('Celsius and Fahrenheit readings disagree.');
    }
    if (tempF === undefined && tempC !== undefined) tempF = tempC * 9 / 5 + 32;
    if (tempC === undefined && tempF !== undefined) tempC = (tempF - 32) * 5 / 9;

    const now = Date.now();
    const timestamp = recordedAt === undefined ? now : Date.parse(recordedAt);
    if (!Number.isFinite(timestamp)) throw new RangeError('Climate reading has an invalid timestamp.');
    const comfort = comfortFor(tempF, humidityPct);
    const reading = {
      ...(tempC !== undefined && { tempC, tempF }),
      ...(humidityPct !== undefined && { humidityPct }),
      ...(source !== undefined && { source }),
      recordedAt: new Date(timestamp).toISOString(),
      comfort,
      label: COMFORT_LABELS[comfort],
    };
    if (timestamp >= this.#recordedAtMs) {
      this.#reading = reading;
      this.#recordedAtMs = timestamp;
    }
    return { ...reading, stale: now - timestamp > STALE_AFTER_MS };
  }

  latest(): NurseryClimateStatus | null {
    if (!this.#reading) return null;
    return { ...this.#reading, stale: Date.now() - this.#recordedAtMs > STALE_AFTER_MS };
  }
}

export type NurseryAudioKind = 'quiet' | 'white_noise' | 'baby_cry' | 'cough_or_gag' | 'outside_rumble' | 'brief_bang';

export interface NurseryAudioClassification {
  kind: NurseryAudioKind;
  confidence: number;
  shouldAlert: boolean;
}

interface PcmFrame {
  start: number;
  count: number;
  mean: number;
  power: number;
}

const PCM_SCALE = 32_768;
const FRAME_MS = 20;
const QUIET_POWER = 10 ** (-48 / 10);
const SHARP_PEAK_POWER = 10 ** (-37 / 10);

function measureFrames(pcm: Buffer, samples: number, frameSize: number): PcmFrame[] {
  const frames: PcmFrame[] = [];
  for (let start = 0; start < samples; start += frameSize) {
    const count = Math.min(frameSize, samples - start);
    let sum = 0;
    let squares = 0;
    for (let i = start; i < start + count; i++) {
      const value = pcm.readInt16LE(i * 2) / PCM_SCALE;
      sum += value;
      squares += value * value;
    }
    const mean = sum / count;
    frames.push({ start, count, mean, power: Math.max(0, squares / count - mean * mean) });
  }
  return frames;
}

/** In-place radix-2 FFT of one Hann-windowed frame. */
function fft(real: Float64Array, imag: Float64Array): void {
  for (let i = 1, j = 0; i < real.length; i++) {
    let bit = real.length >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const value = real[i];
      real[i] = real[j];
      real[j] = value;
    }
  }

  for (let width = 2; width <= real.length; width *= 2) {
    const half = width / 2;
    const angle = -2 * Math.PI / width;
    const stepReal = Math.cos(angle);
    const stepImag = Math.sin(angle);
    for (let start = 0; start < real.length; start += width) {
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

function analyzeActiveFrames(pcm: Buffer, frames: PcmFrame[], frameSize: number, sampleRate: number, floor: number) {
  const fftSize = 2 ** Math.ceil(Math.log2(frameSize));
  const real = new Float64Array(fftSize);
  const imag = new Float64Array(fftSize);
  const spectrum = new Float64Array(fftSize / 2 + 1);
  const window = Float64Array.from({ length: frameSize }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (frameSize - 1)));
  let activeSamples = 0;
  let crossings = 0;
  let comparisons = 0;
  let run = 0;
  let longestRun = 0;
  let bursts = 0;
  for (const { start, count, mean, power } of frames) {
    if (power < floor) {
      run = 0;
      continue;
    }

    if (run === 0) bursts++;
    run += count;
    longestRun = Math.max(longestRun, run);
    activeSamples += count;
    comparisons += count - 1;
    real.fill(0);
    imag.fill(0);
    let previous = 0;
    for (let i = 0; i < count; i++) {
      const value = pcm.readInt16LE((start + i) * 2) / PCM_SCALE - mean;
      if (i && (value < 0) !== (previous < 0)) crossings++;
      previous = value;
      real[i] = value * window[i];
    }
    fft(real, imag);
    for (let bin = 1; bin < spectrum.length; bin++) spectrum[bin] += real[bin] ** 2 + imag[bin] ** 2;
  }

  let low = 0;
  let vocal = 0;
  let high = 0;
  let total = 0;
  let logPower = 0;
  for (let bin = 1; bin < spectrum.length; bin++) {
    const power = spectrum[bin];
    const hz = bin * sampleRate / fftSize;
    total += power;
    logPower += Math.log(Math.max(power, 1e-20));
    if (hz < 300) low += power;
    else if (hz > 2_500) high += power;
    else if (hz >= 350) vocal += power;
  }
  const meanPower = total / (spectrum.length - 1);
  return {
    activeMs: activeSamples * 1_000 / sampleRate,
    longestMs: longestRun * 1_000 / sampleRate,
    bursts,
    zcr: crossings / Math.max(1, comparisons),
    low: total ? low / total : 0,
    vocal: total ? vocal / total : 0,
    high: total ? high / total : 0,
    flatness: meanPower ? Math.exp(logPower / (spectrum.length - 1)) / meanPower : 0,
  };
}

function classification(kind: NurseryAudioKind, confidence: number): NurseryAudioClassification {
  return { kind, confidence: Math.min(1, Math.max(0, confidence)), shouldAlert: kind === 'baby_cry' || kind === 'cough_or_gag' };
}

/** Classify signed 16-bit little-endian mono PCM. Confidence is a heuristic score. */
export function classifyNurseryAudio(pcm: Buffer, sampleRate = 16_000): NurseryAudioClassification {
  if (!Number.isSafeInteger(sampleRate) || !inRange(sampleRate, 1_000, 384_000)) {
    throw new RangeError('Audio sample rate must be an integer between 1,000 and 384,000 Hz.');
  }
  const samples = Math.floor(pcm.length / 2);
  if (samples < 2) return classification('quiet', 1);

  const frameSize = Math.round(sampleRate * FRAME_MS / 1_000);
  const frames = measureFrames(pcm, samples, frameSize);
  let peak = 0;
  let total = 0;
  let squares = 0;
  for (const { count, power } of frames) {
    peak = Math.max(peak, power);
    total += power * count;
    squares += power * power * count;
  }
  const mean = total / samples;
  const db = 10 * Math.log10(mean);
  if (db < -48 && peak < SHARP_PEAK_POWER) return classification('quiet', 0.98);
  const modulation = Math.sqrt(Math.max(0, squares / samples - mean * mean)) / mean;
  const durationMs = samples * 1_000 / sampleRate;
  const { activeMs, longestMs, bursts, zcr, low, vocal, high, flatness } = analyzeActiveFrames(
    pcm, frames, frameSize, sampleRate, Math.max(QUIET_POWER, peak * 0.04),
  );

  // Duration and envelope distinguish a transient from continuous noise with the same spectrum.
  if (low >= 0.65 && zcr < 0.12 && (longestMs >= 120 || (activeMs >= 80 && modulation < 0.45))) {
    return classification('outside_rumble', 0.68 + 0.29 * low);
  }
  if (flatness > 0.45 && high > low && zcr > 0.25 && modulation < 0.45 && activeMs >= 60) {
    return classification('white_noise', 0.63 + 0.34 * flatness);
  }
  if (activeMs >= 240 && longestMs >= 120 && vocal >= 0.48 && flatness < 0.45) {
    return classification('baby_cry', 0.6 + 0.28 * vocal + 0.08 * Math.min(1, modulation));
  }
  const coughDuration = (longestMs >= 80 && activeMs <= 320) || (bursts >= 2 && longestMs >= 40 && activeMs <= 400);
  const coughSpectrum = (vocal >= 0.28 && low < 0.55) || (high >= 0.35 && flatness > 0.35 && zcr > 0.22);
  if (peak >= SHARP_PEAK_POWER && coughDuration && coughSpectrum &&
      (modulation >= 0.45 || (durationMs <= 200 && vocal >= 0.45))) {
    return classification('cough_or_gag', 0.62 + 0.16 * Math.max(vocal, flatness) + 0.12 * Math.min(1, modulation));
  }
  if (activeMs <= 220 && (modulation >= 0.45 || durationMs <= 70)) {
    return classification('brief_bang', activeMs <= 60 ? 0.9 : 0.65);
  }
  return classification('white_noise', 0.48 + 0.3 * flatness + 0.14 * high);
}
