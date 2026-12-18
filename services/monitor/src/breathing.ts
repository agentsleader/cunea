import { spawn } from 'node:child_process';
import type { SpawnOptionsWithStdioTuple } from 'node:child_process';
import type { Readable } from 'node:stream';
import type { BreathingReading, BreathingState, CribRoi } from '@cunea/shared';
export type { BreathingReading, BreathingState } from '@cunea/shared';

export interface GrayVideoFormat {
  width: number;
  height: number;
  fps: number;
}

export interface BreathingAnalyzerOptions extends Omit<GrayVideoFormat, 'fps'> {
  fps?: number;
  cribRoi?: CribRoi | null;
  windowSeconds?: number;
}

export const DEFAULT_BREATHING_VIDEO = Object.freeze({ width: 160, height: 90, fps: 5 });
const DEFAULT_ROI = { x: 0.2, y: 0.2, w: 0.6, h: 0.6 };
const MIN_WINDOW_SECONDS = 8;
const DEFAULT_WINDOW_SECONDS = 16;
const MIN_HZ = 0.30;
const MAX_HZ = 1.20;
const FREQUENCY_STEP_HZ = 0.02;
// Include both respiratory band edges and stop at the Nyquist limit for 3 fps.
const FREQUENCIES = [0.25, ...Array.from({ length: 63 }, (_, i) => (26 + 2 * i) / 100)];
const MIN_AMPLITUDE = 0.12; // Luma levels on the 0–255 scale, after spatial averaging.
const CALIBRATING_REASON = 'Collecting a quiet video window.';

interface PixelRect { left: number; top: number; right: number; bottom: number }
interface Patch extends PixelRect { area: number }

/** Include only pixels whose centers are inside the normalized ROI. */
export function cribPixelBounds(width: number, height: number, roi: CribRoi | null = null): PixelRect {
  const { x, y, w, h } = roi ?? DEFAULT_ROI;
  if (![x, y, w, h].every(Number.isFinite) || x < 0 || y < 0 || w <= 0 || h <= 0 || x + w > 1 || y + h > 1) {
    throw new RangeError('Crib ROI must have positive dimensions and fit within the normalized frame.');
  }
  const left = Math.ceil(x * width - 0.5);
  const top = Math.ceil(y * height - 0.5);
  const right = Math.ceil((x + w) * width - 0.5);
  const bottom = Math.ceil((y + h) * height - 0.5);
  if (left >= right || top >= bottom) throw new RangeError('Crib ROI must contain at least one pixel.');
  return { left, top, right, bottom };
}

function patchGrid({ left, top, right, bottom }: PixelRect): Patch[] {
  const columns = Math.min(4, right - left);
  const rows = Math.min(4, bottom - top);
  const patches: Patch[] = [];
  for (let row = 0; row < rows; row++) {
    const y0 = top + Math.floor(row * (bottom - top) / rows);
    const y1 = top + Math.floor((row + 1) * (bottom - top) / rows);
    for (let column = 0; column < columns; column++) {
      const x0 = left + Math.floor(column * (right - left) / columns);
      const x1 = left + Math.floor((column + 1) * (right - left) / columns);
      patches.push({ left: x0, right: x1, top: y0, bottom: y1, area: (x1 - x0) * (y1 - y0) });
    }
  }
  return patches;
}

interface SpectralBin {
  weightedCos: Float64Array;
  weightedSin: Float64Array;
  inverseCosEnergy: number;
  inverseSinEnergy: number;
}

function spectralPlan(count: number, fps: number) {
  const weights = Float64Array.from({ length: count }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (count - 1)));
  const time = Float64Array.from({ length: count }, (_, i) => (i - (count - 1) / 2) / fps);
  const weightSum = weights.reduce((sum, weight) => sum + weight, 0);
  const trendEnergy = weights.reduce((sum, weight, i) => sum + weight * time[i] ** 2, 0);
  const bins: SpectralBin[] = FREQUENCIES.map((frequency) => {
    const weightedCos = new Float64Array(count);
    const weightedSin = new Float64Array(count);
    let cosMean = 0;
    let sinTrend = 0;
    let cosEnergy = 0;
    let sinEnergy = 0;
    for (let i = 0; i < count; i++) {
      const phase = 2 * Math.PI * frequency * time[i];
      const cos = Math.cos(phase);
      const sin = Math.sin(phase);
      weightedCos[i] = weights[i] * cos;
      weightedSin[i] = weights[i] * sin;
      cosMean += weightedCos[i];
      sinTrend += weightedSin[i] * time[i];
      cosEnergy += weightedCos[i] * cos;
      sinEnergy += weightedSin[i] * sin;
    }
    // Normalize against the detrended bases. On the centered Hann grid, cosine
    // is even and sine is odd, so the two normalized projections are orthogonal.
    cosEnergy -= cosMean ** 2 / weightSum;
    sinEnergy -= sinTrend ** 2 / trendEnergy;
    return {
      weightedCos, weightedSin,
      inverseCosEnergy: cosEnergy > 1e-10 ? 1 / cosEnergy : 0,
      inverseSinEnergy: sinEnergy > 1e-10 ? 1 / sinEnergy : 0,
    };
  });
  return { weights, time, weightSum, trendEnergy, bins };
}

type SpectralPlan = ReturnType<typeof spectralPlan>;

interface Peak {
  frequency: number;
  phase: number;
  power: number;
  confidence: number;
}

function scorePatch(
  samples: Float64Array, start: number, plan: SpectralPlan, resolutionHz: number, values: Float64Array,
): Peak | undefined {
  const { weights, time, weightSum, trendEnergy, bins } = plan;
  let mean = 0;
  let slope = 0;
  for (let i = 0, index = start; i < weights.length; i++, index = (index + 1) % samples.length) {
    const weighted = samples[index] * weights[i];
    mean += weighted;
    slope += weighted * time[i];
    values[i] = samples[index];
  }
  mean /= weightSum;
  slope /= trendEnergy;
  let energy = 0;
  for (let i = 0; i < weights.length; i++) {
    values[i] -= mean + slope * time[i];
    energy += weights[i] * values[i] ** 2;
  }
  if (energy / weightSum < MIN_AMPLITUDE ** 2 / 4) return;

  const power = new Float64Array(bins.length);
  let best = -1;
  let bestCos = 0;
  let bestSin = 0;
  for (let bin = 0; bin < bins.length; bin++) {
    const { weightedCos, weightedSin, inverseCosEnergy, inverseSinEnergy } = bins[bin];
    let cos = 0;
    let sin = 0;
    for (let i = 0; i < weights.length; i++) {
      cos += values[i] * weightedCos[i];
      sin += values[i] * weightedSin[i];
    }
    power[bin] = cos ** 2 * inverseCosEnergy + sin ** 2 * inverseSinEnergy;
    if (best === -1 || power[bin] > power[best]) {
      best = bin;
      bestCos = cos * inverseCosEnergy;
      bestSin = sin * inverseSinEnergy;
    }
  }
  if (Math.hypot(bestCos, bestSin) < MIN_AMPLITUDE) return;

  let frequency = FREQUENCIES[best];
  if (frequency < MIN_HZ - FREQUENCY_STEP_HZ || frequency > MAX_HZ + FREQUENCY_STEP_HZ) return;
  const left = power[best - 1];
  const right = power[best + 1];
  const curvature = left - 2 * power[best] + right;
  if (curvature < 0) frequency += 0.5 * FREQUENCY_STEP_HZ * (left - right) / curvature;
  // Allow a quarter bin for interpolation error at the ends of the specified band.
  const edgeTolerance = FREQUENCY_STEP_HZ / 4;
  if (frequency < MIN_HZ - edgeTolerance || frequency > MAX_HZ + edgeTolerance) return;

  let outOfBandPeak = 0;
  const background: number[] = [];
  const peakLobeHz = 2 * resolutionHz;
  for (let bin = 0; bin < bins.length; bin++) {
    const hz = FREQUENCIES[bin];
    if (Math.abs(hz - frequency) < peakLobeHz) continue;
    background.push(power[bin]);
    if (hz < MIN_HZ || hz > MAX_HZ) outOfBandPeak = Math.max(outOfBandPeak, power[bin]);
  }
  const floor = median(background);
  const peakPower = power[best];
  const prominence = peakPower / Math.max(floor, 1e-12);
  // Residual energy also covers frequencies outside the scanned range, such as fan flicker.
  const purity = Math.min(1, peakPower / energy);
  if (prominence < 8 || purity < 0.65 || peakPower < 3 * outOfBandPeak) return;
  return {
    frequency: Math.max(MIN_HZ, Math.min(MAX_HZ, frequency)), phase: Math.atan2(bestSin, bestCos),
    power: peakPower / weightSum, confidence: purity * (1 - 1 / prominence),
  };
}

function median(values: number[]): number {
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}

function coherentEstimate(peaks: Peak[], resolutionHz: number): { bpm: number; confidence: number } | undefined {
  let bestWeight = 0;
  let bestFrequency = 0;
  let bestConfidence = 0;
  const totalWeight = peaks.reduce((sum, peak) => sum + peak.power * peak.confidence, 0);
  for (const reference of peaks) {
    let weight = 0;
    let frequency = 0;
    let confidence = 0;
    for (const peak of peaks) {
      // Moving edges can brighten one patch while darkening its neighbor.
      if (Math.abs(peak.frequency - reference.frequency) > resolutionHz ||
          Math.abs(Math.cos(peak.phase - reference.phase)) < 0.65) continue;
      const contribution = peak.power * peak.confidence;
      weight += contribution;
      frequency += contribution * peak.frequency;
      confidence += contribution * peak.confidence;
    }
    if (weight > bestWeight) {
      bestWeight = weight;
      bestFrequency = frequency / weight;
      bestConfidence = confidence / weight;
    }
  }
  if (!bestWeight || bestWeight < 0.65 * totalWeight) return;
  return { bpm: 60 * bestFrequency, confidence: bestConfidence * bestWeight / totalWeight };
}

function quietReading(state: Exclude<BreathingState, 'steady'>, reason: string, timestampMs: number,
  sampleCount = 0, windowSeconds = 0): BreathingReading {
  return {
    state, breathsPerMinute: null, confidence: 0, signalQuality: 'low', sampleCount, windowSeconds,
    updatedAt: new Date(timestampMs).toISOString(), wellnessOnly: true, reason,
  };
}

export class BreathingAnalyzer {
  private readonly width: number;
  private readonly frameBytes: number;
  private readonly fps: number;
  private readonly frameMs: number;
  private readonly capacity: number;
  private readonly minimumSamples: number;
  private readonly patches: Patch[];
  private readonly previousPixels: Uint8Array;
  private readonly patchMeans: Float64Array;
  private readonly patchSamples: Float64Array[];
  private readonly values: Float64Array;
  private plan?: SpectralPlan;
  private sampleCount = 0;
  private nextSample = 0;
  private previousTimestamp?: number;
  private identicalFrames = 0;
  private stillFramesNeeded = 0;
  private readonly recentRates: number[] = [];
  private reading = quietReading('calibrating', CALIBRATING_REASON, 0);

  constructor({ width, height, fps = DEFAULT_BREATHING_VIDEO.fps, cribRoi, windowSeconds = DEFAULT_WINDOW_SECONDS }: BreathingAnalyzerOptions) {
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1 ||
        !Number.isSafeInteger(width * height)) throw new RangeError('Frame dimensions must be positive integers.');
    if (!Number.isFinite(fps) || fps < 3 || fps > 10) throw new RangeError('Sampling rate must be between 3 and 10 fps.');
    if (!Number.isFinite(windowSeconds) || windowSeconds < MIN_WINDOW_SECONDS) {
      throw new RangeError('Breathing window must be at least 8 seconds.');
    }
    this.width = width;
    this.frameBytes = width * height;
    this.fps = fps;
    this.frameMs = 1000 / fps;
    this.minimumSamples = Math.ceil(MIN_WINDOW_SECONDS * fps);
    this.capacity = Math.max(this.minimumSamples, Math.round(windowSeconds * fps));
    const bounds = cribPixelBounds(width, height, cribRoi);
    this.patches = patchGrid(bounds);
    this.previousPixels = new Uint8Array((bounds.right - bounds.left) * (bounds.bottom - bounds.top));
    this.patchMeans = new Float64Array(this.patches.length);
    this.patchSamples = this.patches.map(() => new Float64Array(this.capacity));
    this.values = new Float64Array(this.capacity);
  }

  getReading(): BreathingReading {
    return { ...this.reading };
  }

  reset(): void {
    this.clearWindow();
    this.previousTimestamp = undefined;
    this.identicalFrames = 0;
    this.stillFramesNeeded = 0;
    this.reading = quietReading('calibrating', CALIBRATING_REASON, 0);
  }

  /** Push uniformly sampled grayscale frames. With no timestamp, use a deterministic sample clock. */
  pushFrame(gray: Uint8Array, timestampMs = (this.previousTimestamp ?? -this.frameMs) + this.frameMs): BreathingReading {
    if (gray.length !== this.frameBytes) throw new RangeError(`Expected a ${this.frameBytes}-byte grayscale frame.`);
    if (!Number.isFinite(timestampMs) || Math.abs(timestampMs) > 8.64e15) throw new RangeError('Invalid frame timestamp.');
    if (this.previousTimestamp !== undefined &&
        (timestampMs < this.previousTimestamp || timestampMs - this.previousTimestamp > 2.5 * this.frameMs)) this.reset();

    const hasPrevious = this.previousTimestamp !== undefined;
    const { difference, largestPatchMad } = this.measure(gray);
    this.previousTimestamp = timestampMs;
    const freezeFrames = Math.ceil(2 * this.fps);
    if (this.identicalFrames >= freezeFrames && difference > 0) this.clearWindow();
    this.identicalFrames = hasPrevious && difference === 0 ? this.identicalFrames + 1 : 0;

    if (difference / this.previousPixels.length >= 8 || largestPatchMad >= 28) {
      this.clearWindow();
      this.stillFramesNeeded = Math.ceil(this.fps);
    } else if (this.stillFramesNeeded > 0) {
      this.stillFramesNeeded--;
    }

    if (this.stillFramesNeeded > 0) {
      this.reading = quietReading('motion', 'Recent movement obscures small changes in the crib.', timestampMs);
    } else {
      for (let patch = 0; patch < this.patches.length; patch++) {
        this.patchSamples[patch][this.nextSample] = this.patchMeans[patch];
      }
      this.nextSample = (this.nextSample + 1) % this.capacity;
      this.sampleCount = Math.min(this.sampleCount + 1, this.capacity);
      this.reading = this.estimate(timestampMs, this.identicalFrames >= freezeFrames);
    }
    return this.getReading();
  }

  private clearWindow(): void {
    this.sampleCount = 0;
    this.nextSample = 0;
    this.recentRates.length = 0;
  }

  private measure(gray: Uint8Array): { difference: number; largestPatchMad: number } {
    let difference = 0;
    let largestPatchMad = 0;
    let pixel = 0;
    for (const [index, patch] of this.patches.entries()) {
      let sum = 0;
      let patchDifference = 0;
      for (let y = patch.top; y < patch.bottom; y++) {
        for (let i = y * this.width + patch.left, end = y * this.width + patch.right; i < end; i++) {
          const luma = gray[i];
          sum += luma;
          patchDifference += Math.abs(luma - this.previousPixels[pixel]);
          this.previousPixels[pixel++] = luma;
        }
      }
      this.patchMeans[index] = sum / patch.area;
      difference += patchDifference;
      largestPatchMad = Math.max(largestPatchMad, patchDifference / patch.area);
    }
    if (this.previousTimestamp === undefined) return { difference: 0, largestPatchMad: 0 };
    return { difference, largestPatchMad };
  }

  private estimate(timestampMs: number, frozen: boolean): BreathingReading {
    const count = this.sampleCount;
    const seconds = count / this.fps;
    if (count < this.minimumSamples) return quietReading('calibrating', CALIBRATING_REASON, timestampMs, count, seconds);

    let estimate: ReturnType<typeof coherentEstimate>;
    if (!frozen) {
      if (this.plan?.weights.length !== count) this.plan = spectralPlan(count, this.fps);
      const start = (this.nextSample - count + this.capacity) % this.capacity;
      const resolutionHz = this.fps / (count - 1);
      const peaks: Peak[] = [];
      for (const series of this.patchSamples) {
        const peak = scorePatch(series, start, this.plan, resolutionHz, this.values);
        if (peak) peaks.push(peak);
      }
      estimate = coherentEstimate(peaks, resolutionHz);
    }
    if (!estimate) {
      this.recentRates.length = 0;
      return quietReading('paused_or_uncertain', frozen ? 'The crib image has stopped changing.' :
        'No clear periodic breathing signal is visible in the crib.', timestampMs, count, seconds);
    }

    const { bpm, confidence } = estimate;
    this.recentRates.push(bpm);
    if (this.recentRates.length > 3) this.recentRates.shift();
    return {
      state: 'steady', breathsPerMinute: Math.round(10 * median([...this.recentRates])) / 10,
      confidence, signalQuality: confidence >= 0.8 ? 'good' : 'fair', sampleCount: count, windowSeconds: seconds,
      updatedAt: new Date(timestampMs).toISOString(), wellnessOnly: true,
    };
  }
}

/** Reassemble rawvideo frames. Consume each frame synchronously before the buffer is reused. */
export class GrayFrameReader {
  private readonly frame: Uint8Array;
  private filled = 0;

  constructor(frameBytes: number) {
    if (!Number.isSafeInteger(frameBytes) || frameBytes <= 0) throw new RangeError('Grayscale frame size must be positive.');
    this.frame = new Uint8Array(frameBytes);
  }

  get remainingBytes(): number {
    return this.filled;
  }

  push(chunk: Uint8Array, onFrame: (frame: Uint8Array) => void): void {
    for (let offset = 0; offset < chunk.length;) {
      const end = Math.min(chunk.length, offset + this.frame.length - this.filled);
      this.frame.set(chunk.subarray(offset, end), this.filled);
      this.filled += end - offset;
      offset = end;
      if (this.filled === this.frame.length) {
        this.filled = 0;
        onFrame(this.frame);
      }
    }
  }
}

export function grayVideoOutputArgs({ width, height, fps }: GrayVideoFormat): string[] {
  return [
    '-map', '0:v:0', '-an', '-sn', '-dn', '-filter_threads', '1',
    '-vf', `fps=${fps},scale=${width}:${height}:flags=area,format=gray`,
    '-threads', '1', '-c:v', 'rawvideo', '-f', 'rawvideo', 'pipe:1',
  ];
}

interface VideoProcess {
  stdout: Readable;
  on(event: 'error', listener: (error: Error) => void): void;
  once(event: 'close', listener: () => void): void;
  kill(signal: NodeJS.Signals): boolean;
}

export interface BreathingMonitorOptions extends Partial<GrayVideoFormat> {
  rtspUrl: string;
  enabled: boolean;
  cribRoi?: CribRoi | null;
  onReading: (reading: BreathingReading) => void;
  spawnImpl?: (file: string, args: string[], options: SpawnOptionsWithStdioTuple<'ignore', 'pipe', 'ignore'>) => VideoProcess;
}

const INITIAL_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;
const READING_INTERVAL_MS = 1_000;
const STREAM_GAP_MS = 1_500;
const NO_FRAME_TIMEOUT_MS = 3_000;

export class BreathingMonitor {
  private readonly options: BreathingMonitorOptions;
  private readonly format: GrayVideoFormat;
  private analyzer: BreathingAnalyzer;
  private paused = false;
  private disposed = false;
  private stopStream?: () => void;
  private retry?: NodeJS.Timeout;
  private retryMs = INITIAL_RETRY_MS;
  private lastReadingAt = -Infinity;
  private pendingReading?: BreathingReading;
  private readingTimer?: NodeJS.Timeout;

  constructor(options: BreathingMonitorOptions) {
    const url = URL.parse(options.rtspUrl);
    if (!url || url.protocol !== 'rtsp:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname.toLowerCase()) ||
        !Number(url.port) || url.username || url.password) {
      throw new Error('Breathing monitoring requires a loopback RTSP URL with an explicit port.');
    }
    this.options = { ...options, rtspUrl: url.href };
    const { width = DEFAULT_BREATHING_VIDEO.width, height = DEFAULT_BREATHING_VIDEO.height, fps = DEFAULT_BREATHING_VIDEO.fps } = options;
    this.format = { width, height, fps };
    this.analyzer = new BreathingAnalyzer({ ...this.format, cribRoi: options.cribRoi });
    this.connect();
  }

  pause(): void {
    if (this.paused || this.disposed) return;
    this.paused = true;
    this.stop();
  }

  resume(): void {
    if (!this.paused || this.disposed) return;
    this.paused = false;
    this.connect();
  }

  setCribRoi(cribRoi: CribRoi | null): void {
    if (this.disposed) return;
    this.analyzer = new BreathingAnalyzer({ ...this.format, cribRoi });
    if (this.active) this.publish(quietReading('calibrating', CALIBRATING_REASON, Date.now()));
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stop();
  }

  private get active(): boolean {
    return this.options.enabled && !this.paused && !this.disposed;
  }

  private stop(): void {
    clearTimeout(this.retry);
    clearTimeout(this.readingTimer);
    this.retry = undefined;
    this.readingTimer = undefined;
    this.pendingReading = undefined;
    this.retryMs = INITIAL_RETRY_MS;
    this.analyzer.reset();
    this.stopStream?.();
  }

  private connect(): void {
    if (!this.active || this.stopStream || this.retry) return;
    const spawnVideo = this.options.spawnImpl ?? spawn;
    let child: VideoProcess;
    try {
      const decodeArgs = process.platform === 'darwin'
        ? ['-analyzeduration', '500000', '-probesize', '524288', '-flags', 'low_delay', '-flags2', 'fast',
           '-hwaccel', 'videotoolbox', '-skip_loop_filter:v', 'all', '-skip_frame:v', 'bidir']
        : ['-fflags', 'nobuffer', '-flags', 'low_delay', '-flags2', 'fast',
           '-skip_loop_filter:v', 'all', '-skip_frame:v', 'bidir'];
      child = spawnVideo('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-nostdin', '-nostats',
        '-rtsp_transport', 'tcp', '-timeout', '15000000', '-allowed_media_types', 'video',
        ...decodeArgs,
        '-threads', '1', '-i', this.options.rtspUrl, ...grayVideoOutputArgs(this.format),
      ], { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      this.scheduleRetry();
      return;
    }

    let stopping = false;
    let frameDeadline: NodeJS.Timeout | undefined;
    const stopStream = () => {
      if (stopping) return;
      stopping = true;
      clearTimeout(frameDeadline);
      process.off('exit', stopStream);
      child.kill('SIGKILL');
      child.stdout.destroy();
    };
    this.stopStream = stopStream;
    process.once('exit', stopStream);
    child.on('error', () => {}); // Node emits close after a spawn error.
    child.stdout.once('error', () => { if (!stopping) child.kill('SIGKILL'); });
    child.once('close', () => {
      clearTimeout(frameDeadline);
      process.off('exit', stopStream);
      this.stopStream = undefined;
      if (stopping) {
        this.connect();
      } else {
        this.analyzer.reset();
        this.scheduleRetry();
        this.publish(quietReading('paused_or_uncertain', 'The camera stream was interrupted.', Date.now()));
      }
    });

    const { width, height, fps } = this.format;
    const frames = new GrayFrameReader(width * height);
    let lastFrameAt = -Infinity;
    let sampleEpochMs = 0;
    let sampleIndex = 0;
    child.stdout.on('data', (chunk: Buffer) => {
      if (stopping) return;
      const now = performance.now();
      const receivedAt = Date.now();
      if (now - lastFrameAt >= STREAM_GAP_MS) {
        this.analyzer.reset();
        sampleEpochMs = receivedAt;
        sampleIndex = 0;
      }
      let reading: BreathingReading | undefined;
      frames.push(chunk, (gray) => {
        // Preserve the fixed sample spacing regardless of pipe chunk boundaries.
        reading = this.analyzer.pushFrame(gray, sampleEpochMs + sampleIndex * 1000 / fps);
        sampleIndex++;
      });
      if (!reading) return;
      lastFrameAt = now;
      if (sampleIndex >= MIN_WINDOW_SECONDS * fps) this.retryMs = INITIAL_RETRY_MS;
      clearTimeout(frameDeadline);
      frameDeadline = setTimeout(() => {
        this.analyzer.reset();
        this.publish(quietReading('paused_or_uncertain', 'The camera has stopped delivering frames.', Date.now()));
      }, NO_FRAME_TIMEOUT_MS);
      frameDeadline.unref();
      this.publish({ ...reading, updatedAt: new Date(receivedAt).toISOString() });
    });
  }

  private scheduleRetry(): void {
    if (!this.active) return;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      this.connect();
    }, this.retryMs);
    this.retry.unref();
    this.retryMs = Math.min(this.retryMs * 2, MAX_RETRY_MS);
  }

  private publish(reading: BreathingReading): void {
    if (!this.active) return;
    this.pendingReading = reading;
    if (this.readingTimer) return;
    const remainingMs = READING_INTERVAL_MS - (performance.now() - this.lastReadingAt);
    if (remainingMs <= 0) {
      this.flushReading();
    } else {
      this.readingTimer = setTimeout(() => {
        this.readingTimer = undefined;
        this.flushReading();
      }, Math.ceil(remainingMs));
      this.readingTimer.unref();
    }
  }

  private flushReading(): void {
    const reading = this.pendingReading;
    this.pendingReading = undefined;
    if (!reading || !this.active) return;
    this.lastReadingAt = performance.now();
    this.options.onReading(reading);
  }
}
