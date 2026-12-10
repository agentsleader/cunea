import { execFile } from 'node:child_process';
import type { VideoFrame } from './detectors.ts';

import type { CribRoi } from '@cunea/shared';
export type { CribRoi } from '@cunea/shared';

export interface MotionGateOptions {
  roi?: CribRoi;
  /** Mean absolute luma change, normalized to [0, 1]. */
  threshold?: number;
  heartbeatMs?: number;
}

const gridSize = 32;

function cropFilter({ x, y, w, h }: CribRoi): string {
  if (![x, y, w, h].every(Number.isFinite) || x < 0 || y < 0 || w <= 0 || h <= 0 ||
      x + w > 1 || y + h > 1) {
    throw new RangeError('Crib ROI must have positive dimensions and fit within the normalized frame.');
  }
  const left = `floor(iw*${x})`;
  const top = `floor(ih*${y})`;
  const width = `max(1,ceil(iw*${x + w})-${left})`;
  const height = `max(1,ceil(ih*${y + h})-${top})`;
  return `crop=w='${width}':h='${height}':x=${left}:y=${top}:exact=1,`;
}

export class MotionGate {
  private readonly threshold: number;
  private readonly heartbeatMs: number;
  private readonly filter: string;
  private previous?: { jpeg: Buffer; gray: Buffer };
  private lastFrameMs?: number;
  private lastInferenceMs?: number;

  constructor({ roi, threshold = 0.015, heartbeatMs = 20_000 }: MotionGateOptions = {}) {
    if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
      throw new RangeError('Motion threshold must be between 0 and 1.');
    }
    if (!Number.isFinite(heartbeatMs) || heartbeatMs <= 0) {
      throw new RangeError('Motion heartbeat must be positive.');
    }
    this.threshold = threshold;
    this.heartbeatMs = heartbeatMs;
    this.filter = `${roi ? cropFilter(roi) : ''}scale=${gridSize}:${gridSize}:flags=area,format=gray`;
  }

  /** Check samples in order and record each successful inference at its frame timestamp. */
  async shouldInfer({ jpeg, frameMs }: VideoFrame, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    if (!Number.isFinite(frameMs)) throw new RangeError('Motion gate requires a finite frame timestamp.');
    if (this.lastFrameMs !== undefined && frameMs < this.lastFrameMs) this.reset();
    this.lastFrameMs = frameMs;
    const previous = this.previous;

    let gray: Buffer;
    try {
      gray = previous?.jpeg.equals(jpeg) ? previous.gray : await this.decode(jpeg, signal);
    } catch {
      signal.throwIfAborted();
      // Forward the frame when motion could not be measured.
      this.previous = undefined;
      return true;
    }
    signal.throwIfAborted();
    this.previous = { jpeg, gray };

    if (!previous || this.lastInferenceMs === undefined || frameMs - this.lastInferenceMs >= this.heartbeatMs) {
      return true;
    }
    if (gray === previous.gray) return false;

    let difference = 0;
    for (let i = 0; i < gray.length; i++) difference += Math.abs(gray[i] - previous.gray[i]);
    return difference / (255 * gray.length) > this.threshold;
  }

  recordInference(frameMs: number): void {
    this.lastInferenceMs = frameMs;
  }

  reset(): void {
    this.previous = undefined;
    this.lastFrameMs = undefined;
    this.lastInferenceMs = undefined;
  }

  private decode(jpeg: Buffer, signal: AbortSignal): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const child = execFile('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-nostdin', '-xerror',
        '-f', 'mjpeg', '-threads', '1', '-i', 'pipe:0', '-filter_threads', '1',
        '-vf', this.filter, '-frames:v', '1', '-threads', '1', '-f', 'rawvideo', 'pipe:1',
      ], { encoding: 'buffer', signal, timeout: 2_000 }, (error, stdout) => {
        if (error) reject(error);
        else if (stdout.length !== gridSize * gridSize) reject(new Error('Invalid motion thumbnail.'));
        else resolve(stdout);
      });
      child.stdin?.on('error', reject);
      child.stdin?.end(jpeg);
    });
  }
}
