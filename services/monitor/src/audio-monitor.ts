import { spawn } from 'node:child_process';
import type { SpawnOptionsWithStdioTuple } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import { SOUND_ALERT_MESSAGE } from '@cunea/shared';
import { classifyNurseryAudio } from './nursery-sensors.ts';
import type { NurseryAudioClassification } from './nursery-sensors.ts';

export { SOUND_ALERT_MESSAGE };

const MIN_DB = -60;
const SAMPLE_RATE = 16_000;
const FRAME_MS = 100;
const FRAME_BYTES = SAMPLE_RATE * FRAME_MS / 1_000 * 2;
const LEVEL_INTERVAL_MS = 200;
const STREAM_GAP_MS = 1_000;
const INITIAL_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;
const STABLE_AUDIO_MS = 5_000;
const SILENCE = { level: 0, db: MIN_DB, loud: false };

export interface SoundLevel {
  level: number;
  db: number;
  loud: boolean;
}

export interface CryDetection {
  db: number;
  durationMs: number;
}

export interface SoundAlert extends CryDetection {
  id: string;
  message: string;
  detectedAt: string;
  classification?: NurseryAudioClassification;
}

export interface CryDetectorOptions {
  enabled?: boolean;
  thresholdDb?: number;
  sustainMs?: number;
  cooldownMs?: number;
  releaseMs?: number;
}

export class CryDetector {
  private readonly options: Required<CryDetectorOptions>;
  private meter: SoundLevel = SILENCE;
  private loudSince?: number;
  private quietSince?: number;
  private alerted = false;
  private lastAlertAt = -Infinity;

  constructor(options: CryDetectorOptions = {}) {
    this.options = {
      enabled: options.enabled ?? true,
      thresholdDb: options.thresholdDb ?? -26,
      sustainMs: options.sustainMs ?? 2_500,
      cooldownMs: options.cooldownMs ?? 30_000,
      releaseMs: options.releaseMs ?? 1_500,
    };
  }

  getLevel(): SoundLevel {
    return { ...this.meter };
  }

  reset({ preserveCooldown = false } = {}): void {
    this.meter = SILENCE;
    this.loudSince = undefined;
    this.quietSince = undefined;
    this.alerted = false;
    if (!preserveCooldown) this.lastAlertAt = -Infinity;
  }

  /** Pass complete PCM samples with monotonically increasing chunk timestamps. */
  process(pcm: Int16Array | Buffer, nowMs: number): CryDetection | undefined {
    if (!this.options.enabled || !Number.isFinite(nowMs)) return;
    let sampleCount: number;
    let squares = 0;
    if (Buffer.isBuffer(pcm)) {
      sampleCount = Math.floor(pcm.length / 2);
      for (let offset = 0; offset < sampleCount * 2; offset += 2) {
        const sample = pcm.readInt16LE(offset);
        squares += sample * sample;
      }
    } else {
      sampleCount = pcm.length;
      for (const sample of pcm) squares += sample * sample;
    }
    if (!sampleCount) return;

    const level = Math.sqrt(squares / sampleCount) / 32_768;
    const rawDb = 20 * Math.log10(level);
    const db = Math.max(MIN_DB, rawDb);
    const loud = rawDb >= this.options.thresholdDb;
    this.meter = { level, db, loud };

    if (this.quietSince !== undefined && nowMs - this.quietSince >= this.options.releaseMs) {
      this.alerted = false;
    }
    if (!loud) {
      this.quietSince ??= nowMs;
      this.loudSince = undefined;
      return;
    }
    this.quietSince = undefined;
    this.loudSince ??= nowMs;
    const durationMs = nowMs - this.loudSince;
    if (this.alerted || durationMs < this.options.sustainMs || nowMs - this.lastAlertAt < this.options.cooldownMs) return;

    this.alerted = true;
    this.lastAlertAt = nowMs;
    return { db, durationMs };
  }
}

interface AudioProcess {
  stdout: Readable;
  on(event: 'error', listener: (error: Error) => void): void;
  once(event: 'close', listener: () => void): void;
  kill(signal: NodeJS.Signals): boolean;
}

type SpawnAudioProcess = (
  file: string,
  args: string[],
  options: SpawnOptionsWithStdioTuple<'ignore', 'pipe', 'ignore'>,
) => AudioProcess;

export interface AudioMonitorOptions extends CryDetectorOptions {
  rtspUrl: string;
  onLevel?: (level: SoundLevel) => void;
  onSoundAlert?: (event: SoundAlert) => void;
  classifyAlerts?: boolean;
  spawn?: SpawnAudioProcess;
}

export class AudioMonitor {
  private readonly detector: CryDetector;
  private readonly options: AudioMonitorOptions;
  private paused = false;
  private disposed = false;
  private stopStream?: () => void;
  private retry?: NodeJS.Timeout;
  private retryMs = INITIAL_RETRY_MS;
  private lastFrameAt = -Infinity;
  private lastLevelAt = -Infinity;

  constructor(options: AudioMonitorOptions) {
    const url = URL.parse(options.rtspUrl);
    if (url?.protocol !== 'rtsp:' || url.hostname !== '127.0.0.1' || !Number(url.port) || url.username || url.password) {
      throw new Error('Nursery audio requires a loopback RTSP URL with an explicit port.');
    }
    this.options = { ...options, rtspUrl: url.href };
    this.detector = new CryDetector(options);
    this.connect();
  }

  getLevel(): SoundLevel {
    return this.detector.getLevel();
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

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stop();
  }

  private get active(): boolean {
    return this.options.enabled !== false && !this.paused && !this.disposed;
  }

  private stop(): void {
    clearTimeout(this.retry);
    this.retry = undefined;
    this.retryMs = INITIAL_RETRY_MS;
    this.detector.reset({ preserveCooldown: true });
    this.stopStream?.();
  }

  private connect(): void {
    if (!this.active || this.stopStream || this.retry) return;
    const spawnAudio = this.options.spawn ?? spawn;
    let child: AudioProcess;
    try {
      child = spawnAudio('ffmpeg', [
        '-hide_banner', '-nostdin', '-nostats', '-rtsp_transport', 'tcp', '-timeout', '15000000',
        '-allowed_media_types', 'audio', '-i', this.options.rtspUrl,
        '-vn', '-sn', '-dn', '-ac', '1', '-ar', String(SAMPLE_RATE), '-f', 's16le', 'pipe:1',
      ], { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      this.scheduleRetry();
      return;
    }

    let stopping = false;
    const stopStream = () => {
      if (stopping) return;
      stopping = true;
      child.kill('SIGKILL');
      child.stdout.destroy();
    };
    this.stopStream = stopStream;
    process.once('exit', stopStream);

    // The child emits close after spawn errors and after stdout has closed.
    child.on('error', () => {});
    child.stdout.once('error', () => {
      if (!stopping) child.kill('SIGKILL');
    });
    child.once('close', () => {
      process.off('exit', stopStream);
      this.stopStream = undefined;
      this.detector.reset({ preserveCooldown: true });
      if (stopping) this.connect();
      else this.scheduleRetry();
    });

    const frame = Buffer.alloc(FRAME_BYTES);
    let filled = 0;
    let nextFrameAt: number | undefined;
    let lastReadAt = -Infinity;
    let audioMs = 0;
    const recentFrames: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => {
      if (stopping) return;
      const now = performance.now();
      if (now - lastReadAt >= STREAM_GAP_MS) {
        this.detector.reset({ preserveCooldown: true });
        nextFrameAt = undefined;
        audioMs = 0;
        recentFrames.length = 0;
      }
      lastReadAt = now;
      const frames = Math.floor((filled + chunk.length) / FRAME_BYTES);
      for (let offset = 0; offset < chunk.length && !stopping;) {
        const copied = chunk.copy(frame, filled, offset, offset + FRAME_BYTES - filled);
        filled += copied;
        offset += copied;
        if (filled !== FRAME_BYTES) continue;
        filled = 0;
        // PCM sample time preserves duration across arbitrary pipe reads and FFmpeg bursts.
        const frameAt = nextFrameAt ?? Math.max(this.lastFrameAt + FRAME_MS, now - (frames - 1) * FRAME_MS);
        nextFrameAt = frameAt + FRAME_MS;
        this.lastFrameAt = frameAt;
        audioMs += FRAME_MS;
        if (audioMs >= STABLE_AUDIO_MS) this.retryMs = INITIAL_RETRY_MS;
        if (this.options.classifyAlerts) {
          recentFrames.push(Buffer.from(frame));
          if (recentFrames.length > 30) recentFrames.shift();
        }
        const alert = this.detector.process(frame, frameAt);
        if (alert) {
          this.options.onSoundAlert?.({
            ...alert,
            ...(recentFrames.length && { classification: classifyNurseryAudio(Buffer.concat(recentFrames), SAMPLE_RATE) }),
            id: randomUUID(),
            message: SOUND_ALERT_MESSAGE,
            detectedAt: new Date().toISOString(),
          });
        }
      }
      if (!stopping && frames && now - this.lastLevelAt >= LEVEL_INTERVAL_MS) {
        this.lastLevelAt = now;
        this.options.onLevel?.(this.detector.getLevel());
      }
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
}
