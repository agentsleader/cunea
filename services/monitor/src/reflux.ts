import { randomUUID } from 'node:crypto';
import type { VideoFrame } from './detectors.ts';

export const REFLUX_ALERT_MESSAGE = 'Possible reflux or spit-up cue. Check live view.';
export const DEFAULT_REFLUX_MODEL = 'qwen3-vl:8b';

const visualLabels = ['none', 'spit_up_visible', 'arching_distress', 'gagging_posture', 'unclear'] as const;
const visualConfidences = ['low', 'medium', 'high'] as const;
export type RefluxVisualLabel = typeof visualLabels[number];
export type RefluxVisualConfidence = typeof visualConfidences[number];

export interface RefluxVisualReading {
  label: RefluxVisualLabel;
  confidence?: RefluxVisualConfidence;
  reason?: string;
}

export interface RefluxVisualCue extends RefluxVisualReading {
  kind: 'visual';
  frameMs: number;
}

export interface RefluxVisualAnalyzer {
  analyze(current: VideoFrame, baseline?: VideoFrame, signal?: AbortSignal): Promise<RefluxVisualReading>;
}

function isVisualLabel(value: unknown): value is RefluxVisualLabel {
  return visualLabels.some((label) => label === value);
}

function isVisualConfidence(value: unknown): value is RefluxVisualConfidence {
  return visualConfidences.some((confidence) => confidence === value);
}

export function parseRefluxVlmResponse(text: unknown): RefluxVisualReading {
  if (typeof text !== 'string') return { label: 'unclear' };
  const trimmed = text.trim();
  const content = /^```(?:json)?[^\S\n]*\n([\s\S]*?)\n[^\S\n]*```$/i.exec(trimmed)?.[1]?.trim() ?? trimmed;
  let result: unknown;
  try {
    result = JSON.parse(content);
  } catch {
    // Accept only a standalone fallback label. Cue names in prose may be negated or hypothetical.
    const label = /^(?:label\s*:\s*)?([a-z_]+)\.?$/i.exec(content)?.[1]?.toLowerCase();
    return { label: isVisualLabel(label) ? label : 'unclear' };
  }
  if (isVisualLabel(result)) return { label: result };
  if (!result || typeof result !== 'object' || !('label' in result) || !isVisualLabel(result.label)) {
    return { label: 'unclear' };
  }
  const reading: RefluxVisualReading = { label: result.label };
  if ('confidence' in result) {
    if (!isVisualConfidence(result.confidence)) return { label: 'unclear' };
    reading.confidence = result.confidence;
  }
  if ('reason' in result) {
    if (typeof result.reason !== 'string') return { label: 'unclear' };
    const reason = result.reason.replace(/\s+/g, ' ').trim().slice(0, 160);
    if (reason) reading.reason = reason;
  }
  return reading;
}

const visualInstructions = [
  'Review visible evidence from an overhead crib camera. Assume an ordinary scene unless a specific cue is clearly visible.',
  'Use only the images. Do not infer reflux, illness, gagging sounds, or distress from context.',
  'Return one label for the CURRENT image:',
  'spit_up_visible: a clearly visible milky liquid or residue at the mouth, on the cheek, or on the nearby sheet.',
  'With a usable baseline, require a newly appearing visible patch or clear additional liquid. A static pale mark does not qualify.',
  'Without a usable baseline require clear liquid or residue evidence in the current image and do not claim it appeared recently.',
  'arching_distress: pronounced back arch with visible body tension and distress. With a baseline, compare posture and describe whether the arch remains visible across both views.',
  'Two still images cannot establish continuous duration. A routine stretch, roll, or sleep posture does not qualify.',
  'gagging_posture: a clearly visible strained mouth and neck or upper-body posture. Mouth opening alone may be a yawn.',
  'none: adequate view with no qualifying visible cue, including ordinary sleep or movement, pacifiers, patterned bedding, shadows, and glare.',
  'unclear: the relevant area is too dark, blurred, covered, out of view, or otherwise ambiguous.',
  'Use the reason to describe the visible evidence in one short sentence. Return only a JSON object with label, confidence (low, medium, or high), and reason.',
].join('\n');

export class RefluxVlmAnalyzer implements RefluxVisualAnalyzer {
  private readonly endpoint: URL;
  private readonly model: string;

  constructor({ baseUrl = 'http://127.0.0.1:11434', model = DEFAULT_REFLUX_MODEL } = {}) {
    const url = new URL(baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) ||
        !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) || url.username || url.password) {
      throw new Error('The reflux VLM requires a loopback Ollama HTTP(S) URL.');
    }
    if (!model.trim()) throw new Error('The reflux VLM requires a model name.');
    this.endpoint = new URL('/api/chat', url);
    this.model = model;
  }

  async analyze(current: VideoFrame, baseline?: VideoFrame, signal?: AbortSignal): Promise<RefluxVisualReading> {
    const ageMs = baseline ? current.frameMs - baseline.frameMs : NaN;
    const earlier = baseline && ageMs >= 10_000 && ageMs <= 30_000 ? baseline : undefined;
    const timeout = AbortSignal.timeout(45_000);
    const response = await fetch(this.endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: this.model,
        stream: false,
        think: false,
        format: 'json',
        options: { temperature: 0 },
        messages: [{
          role: 'user',
          content: earlier
            ? `Image 1 is the BASELINE from ${Math.round(ageMs / 1000)} seconds earlier. Image 2 is CURRENT.\n${visualInstructions}`
            : `The only image is CURRENT.\n${visualInstructions}`,
          images: (earlier ? [earlier, current] : [current]).map(({ jpeg }) => jpeg.toString('base64')),
        }],
      }),
    });
    if (!response.ok) throw new Error(`Ollama returned HTTP ${response.status}.`);
    const result = await response.json() as { message?: { content?: unknown } } | null;
    return parseRefluxVlmResponse(result?.message?.content);
  }
}

export class SimulatedRefluxAnalyzer implements RefluxVisualAnalyzer {
  private readonly readings: ReadonlyMap<number, RefluxVisualReading>;

  constructor(readings: ReadonlyMap<number, RefluxVisualReading> = new Map()) {
    this.readings = readings;
  }

  async analyze({ frameMs }: VideoFrame): Promise<RefluxVisualReading> {
    return { ...(this.readings.get(frameMs) ?? { label: 'none' }) };
  }
}

export type RefluxAcousticLabel = 'cough_gag_burst' | 'acute_distress_cry';

export interface RefluxAcousticCue {
  kind: 'acoustic';
  label: RefluxAcousticLabel;
  onsetMs: number;
  frameMs: number;
  peakDb: number;
  noiseFloorDb: number;
}

export const REFLUX_PCM_SAMPLE_RATE = 16_000;
export const REFLUX_PCM_FRAME_MS = 20;
export const REFLUX_PCM_FRAME_BYTES = REFLUX_PCM_SAMPLE_RATE * REFLUX_PCM_FRAME_MS / 1000 * 2;

const bytesPerMs = REFLUX_PCM_SAMPLE_RATE * 2 / 1000;
const calibrationFrames = 1000 / REFLUX_PCM_FRAME_MS;
const noiseHistoryFrames = 5000 / REFLUX_PCM_FRAME_MS;
const coughWindowMs = 6000;
const minRiseDb = 6;

interface AudioEpisode {
  onsetMs: number;
  peakDb: number;
  noiseFloorDb: number;
  frames: number;
  sharpFrames: number;
  tonalFrames: number;
  cryReported: boolean;
}

interface Pulse {
  onsetMs: number;
  peakDb: number;
  noiseFloorDb: number;
}

function measurePcm(frame: Buffer) {
  const count = frame.length / 2;
  let sum = 0;
  let squareSum = 0;
  let differenceSquares = 0;
  let crossings = 0;
  let previous = frame.readInt16LE(0);
  for (let offset = 0; offset < frame.length; offset += 2) {
    const sample = frame.readInt16LE(offset);
    sum += sample;
    squareSum += sample * sample;
    differenceSquares += (sample - previous) ** 2;
    if ((sample < 0) !== (previous < 0)) crossings++;
    previous = sample;
  }
  const energy = Math.max(0, squareSum - sum * sum / count);
  return {
    db: Math.max(-90, 10 * Math.log10(energy / count / 32_768 ** 2)),
    zeroCrossingRate: crossings / (count - 1),
    // A first-difference filter emphasizes high frequencies. The ratio is near 1 for white noise.
    highFrequencyRatio: differenceSquares / Math.max(1, 2 * energy),
  };
}

function median(levels: readonly number[]): number {
  const sorted = [...levels].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

export class AcousticRefluxDetector {
  private tail: Buffer = Buffer.alloc(0);
  private nextChunkMs?: number;
  private readonly noiseHistory: number[] = [];
  private historyIndex = 0;
  private floor?: number;
  private readonly recentLevels: number[] = [];
  private episode?: AudioEpisode;
  private firstPulse?: Pulse;

  get noiseFloorDb(): number | undefined {
    return this.floor;
  }

  /** Pass whole signed little-endian samples and the clip time of the first sample in each chunk. */
  process(pcm: Buffer, startMs: number): RefluxAcousticCue[] {
    if (!Number.isFinite(startMs) || startMs < 0 || pcm.length % 2 !== 0) {
      throw new Error('PCM chunks require a nonnegative timestamp and whole 16-bit samples.');
    }
    if (!pcm.length) return [];
    if (this.nextChunkMs !== undefined && Math.abs(startMs - this.nextChunkMs) > 0.5) this.reset();
    const chunkMs = this.nextChunkMs ?? startMs;
    const bufferMs = chunkMs - this.tail.length / bytesPerMs;
    this.nextChunkMs = chunkMs + pcm.length / bytesPerMs;
    const buffer = this.tail.length ? Buffer.concat([this.tail, pcm]) : pcm;
    const cues: RefluxAcousticCue[] = [];
    let offset = 0;
    for (; offset + REFLUX_PCM_FRAME_BYTES <= buffer.length; offset += REFLUX_PCM_FRAME_BYTES) {
      const cue = this.processFrame(
        buffer.subarray(offset, offset + REFLUX_PCM_FRAME_BYTES), bufferMs + offset / bytesPerMs,
      );
      if (cue) cues.push(cue);
    }
    this.tail = Buffer.from(buffer.subarray(offset));
    return cues;
  }

  reset(): void {
    this.tail = Buffer.alloc(0);
    this.nextChunkMs = undefined;
    this.noiseHistory.length = 0;
    this.historyIndex = 0;
    this.floor = undefined;
    this.recentLevels.length = 0;
    this.episode = undefined;
    this.firstPulse = undefined;
  }

  private trackFloor(db: number): void {
    if (this.floor === undefined) {
      this.noiseHistory.push(db);
      if (this.noiseHistory.length === calibrationFrames) {
        this.floor = median(this.noiseHistory);
        this.noiseHistory.length = noiseHistoryFrames;
        this.noiseHistory.fill(this.floor, calibrationFrames);
      }
      return;
    }
    this.noiseHistory[this.historyIndex] = db;
    this.historyIndex = (this.historyIndex + 1) % noiseHistoryFrames;
    if (this.historyIndex % 5 === 0) this.floor += 0.25 * (median(this.noiseHistory) - this.floor);
  }

  private processFrame(pcm: Buffer, startMs: number): RefluxAcousticCue | undefined {
    const { db, zeroCrossingRate, highFrequencyRatio } = measurePcm(pcm);
    const before = this.recentLevels[0] ?? db;
    const recentPeak = Math.max(...this.recentLevels);
    this.recentLevels.push(db);
    if (this.recentLevels.length > 3) this.recentLevels.shift();
    const floor = this.floor;
    this.trackFloor(db);
    if (floor === undefined) return;

    const frameMs = startMs + REFLUX_PCM_FRAME_MS;
    if (this.firstPulse && frameMs - this.firstPulse.onsetMs > coughWindowMs) this.firstPulse = undefined;
    if (db <= floor + 10) {
      const episode = this.episode;
      this.episode = undefined;
      const durationMs = (episode?.frames ?? 0) * REFLUX_PCM_FRAME_MS;
      if (!episode || durationMs < 100 || durationMs > 600 ||
          recentPeak - db < minRiseDb || episode.sharpFrames < episode.frames / 3) return;
      const first = this.firstPulse;
      if (!first) {
        this.firstPulse = episode;
        return;
      }
      this.firstPulse = undefined;
      return {
        kind: 'acoustic', label: 'cough_gag_burst', onsetMs: first.onsetMs, frameMs,
        peakDb: Math.max(first.peakDb, episode.peakDb), noiseFloorDb: first.noiseFloorDb,
      };
    }

    if (!this.episode && db - before >= minRiseDb) {
      this.episode = {
        onsetMs: startMs, peakDb: db, noiseFloorDb: floor,
        frames: 0, sharpFrames: 0, tonalFrames: 0, cryReported: false,
      };
    }
    const episode = this.episode;
    if (!episode) return;
    episode.frames++;
    episode.peakDb = Math.max(episode.peakDb, db);
    if (zeroCrossingRate >= 0.12 || highFrequencyRatio >= 0.24) episode.sharpFrames++;
    if (zeroCrossingRate < 0.25 && highFrequencyRatio < 0.40) episode.tonalFrames++;
    if (!episode.cryReported && episode.frames * REFLUX_PCM_FRAME_MS >= 2000 &&
        episode.tonalFrames >= episode.frames * 0.75) {
      episode.cryReported = true;
      return {
        kind: 'acoustic', label: 'acute_distress_cry', onsetMs: episode.onsetMs, frameMs,
        peakDb: episode.peakDb, noiseFloorDb: episode.noiseFloorDb,
      };
    }
  }
}

export type RefluxCue = RefluxVisualCue | RefluxAcousticCue;

export interface RefluxEvent {
  id: string;
  message: typeof REFLUX_ALERT_MESSAGE;
  confidence: 'high' | 'medium';
  cues: readonly RefluxCue[];
  frameMs: number;
  detectedAt: string;
  summary: string;
}

interface RefluxFusionOptions {
  correlationMs?: number;
  cooldownMs?: number;
}

function visualGroup({ label, confidence }: RefluxVisualCue): 'spit-up' | 'posture' | undefined {
  if (confidence === 'low') return;
  if (label === 'spit_up_visible') return 'spit-up';
  if (label === 'arching_distress' || label === 'gagging_posture') return 'posture';
}

export class RefluxFusionEngine {
  private readonly correlationMs: number;
  private readonly cooldownMs: number;
  private latestVisual?: RefluxVisualCue;
  private latestAudio?: RefluxAcousticCue;
  private latestCough?: RefluxAcousticCue;
  private previousReading?: RefluxVisualCue;
  private consecutive = 0;
  private lastFrameMs = -Infinity;
  private lastAlertMs = -Infinity;

  constructor({ correlationMs = 15_000, cooldownMs = 60_000 }: RefluxFusionOptions = {}) {
    if (!Number.isFinite(correlationMs) || correlationMs <= 0 || !Number.isFinite(cooldownMs) || cooldownMs < 0) {
      throw new Error('Fusion requires a positive correlation window and nonnegative cooldown.');
    }
    this.correlationMs = correlationMs;
    this.cooldownMs = cooldownMs;
  }

  /** Submit cue confirmation times in ascending clip order. The modalities may share a timestamp. */
  ingest(cue: RefluxCue): RefluxEvent | undefined {
    const { frameMs } = cue;
    if (!Number.isFinite(frameMs) || frameMs < 0 || frameMs < this.lastFrameMs) {
      throw new Error('Reflux cues require nonnegative timestamps in clip order.');
    }
    this.lastFrameMs = frameMs;

    if (cue.kind === 'visual') {
      const previous = this.previousReading;
      if (previous?.frameMs === frameMs) return;
      this.previousReading = cue;
      const group = visualGroup(cue);
      if (!group) {
        this.consecutive = 0;
        return;
      }
      const follows = previous && visualGroup(previous) === group && this.correlates(previous, frameMs);
      this.consecutive = follows ? Math.min(3, this.consecutive + 1) : 1;
      this.latestVisual = cue;
      if (this.correlates(this.latestAudio, frameMs)) {
        return this.emit('high', [this.latestAudio, cue], 'Acoustic and visual cues occurred close together.');
      }
      if (this.consecutive === 2 && previous) {
        return group === 'spit-up'
          ? this.emit('high', [previous, cue], 'Two consecutive readings showed possible visible spit-up.')
          : this.emit('medium', [previous, cue], 'Two consecutive readings showed a distress posture cue.');
      }
      return;
    }

    if (this.latestAudio?.frameMs === frameMs && this.latestAudio.label === cue.label) return;
    this.latestAudio = cue;
    const previousCough = this.latestCough;
    if (cue.label === 'cough_gag_burst') this.latestCough = cue;
    if (this.correlates(this.latestVisual, frameMs)) {
      return this.emit('high', [this.latestVisual, cue], 'Acoustic and visual cues occurred close together.');
    }
    if (cue.label === 'cough_gag_burst' && this.correlates(previousCough, frameMs) &&
        cue.onsetMs >= previousCough.frameMs) {
      return this.emit('medium', [previousCough, cue], 'Two distinct cough or gag clusters occurred close together.');
    }
  }

  private correlates<T extends RefluxCue>(previous: T | undefined, frameMs: number): previous is T {
    return previous !== undefined && frameMs - previous.frameMs <= this.correlationMs;
  }

  private emit(confidence: RefluxEvent['confidence'], cues: readonly RefluxCue[], summary: string): RefluxEvent | undefined {
    const frameMs = this.lastFrameMs;
    if (frameMs - this.lastAlertMs < this.cooldownMs) return;
    this.lastAlertMs = frameMs;
    return { id: randomUUID(), message: REFLUX_ALERT_MESSAGE, confidence, cues, frameMs, detectedAt: new Date().toISOString(), summary };
  }
}
