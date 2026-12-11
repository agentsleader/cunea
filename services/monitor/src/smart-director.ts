import { randomUUID } from 'node:crypto';

export interface CameraActivitySignal {
  cameraId: string;
  online: boolean;
  motionLevel: number;
  audioDb: number;
  hasAlert?: boolean;
  hasPose?: boolean;
  updatedAtMs: number;
}

export interface DirectorDecision {
  activeCameraId: string | null;
  reason: string;
  scores: Record<string, number>;
  switched: boolean;
  heldUntilMs: number;
}

export interface SyncCaptureEntry {
  cameraId: string;
  clipId?: string;
  ok: boolean;
  error?: string;
}

export interface SyncCaptureResult {
  eventId: string;
  triggeredAt: string;
  captured: SyncCaptureEntry[];
}

export interface SmartDirectorOptions {
  /** Whether automatic camera switching is active. Defaults to true. */
  enabled?: boolean;
  /** Minimum score lead required to switch cameras (hysteresis). Defaults to 0.2. */
  switchMargin?: number;
  /** Minimum hold duration in ms before non-alert switches. Defaults to 5000. */
  minHoldMs?: number;
  /** Audio threshold in dBFS above which audio contributes to score. Defaults to -40. */
  audioFloorDb?: number;
  /** Audio saturation ceiling in dBFS. Defaults to -10. */
  audioCeilingDb?: number;
  /** Optional max signal age in ms before a camera signal is ignored as stale. */
  staleSignalMs?: number | null;
}

export type SyncCaptureHandler = (
  cameraId: string,
  eventId: string,
) => Promise<string | { clipId?: string } | void> | string | { clipId?: string } | void;

export interface SyncCaptureOptions {
  eventId?: string;
  nowMs?: number;
}

const ALERT_SCORE_WEIGHT = 1.25;
const AUDIO_SCORE_WEIGHT = 0.55;
const MOTION_SCORE_WEIGHT = 0.30;
const POSE_SCORE_WEIGHT = 0.15;
const MARGIN_EPSILON = 1e-9;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function roundScore(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

/**
 * Multi-camera "Smart Director" that automatically follows the highest-priority nursery
 * angle with hysteresis and minimum hold times, and coordinates synchronized multi-angle
 * clip captures across cameras.
 */
export class SmartDirector {
  #enabled: boolean;
  #pinnedCameraId: string | null = null;
  #activeCameraId: string | null = null;
  #heldUntilMs = 0;
  readonly #switchMargin: number;
  readonly #minHoldMs: number;
  readonly #audioFloorDb: number;
  readonly #audioCeilingDb: number;
  readonly #staleSignalMs: number | null;

  constructor(options: SmartDirectorOptions = {}) {
    this.#enabled = options.enabled ?? true;
    this.#switchMargin =
      typeof options.switchMargin === 'number' && Number.isFinite(options.switchMargin) && options.switchMargin >= 0
        ? options.switchMargin
        : 0.2;
    this.#minHoldMs =
      typeof options.minHoldMs === 'number' && Number.isFinite(options.minHoldMs) && options.minHoldMs >= 0
        ? options.minHoldMs
        : 5_000;
    this.#audioFloorDb =
      typeof options.audioFloorDb === 'number' && Number.isFinite(options.audioFloorDb)
        ? options.audioFloorDb
        : -40;
    this.#audioCeilingDb =
      typeof options.audioCeilingDb === 'number' && Number.isFinite(options.audioCeilingDb) &&
      options.audioCeilingDb > this.#audioFloorDb
        ? options.audioCeilingDb
        : Math.max(-10, this.#audioFloorDb + 30);
    this.#staleSignalMs =
      typeof options.staleSignalMs === 'number' && Number.isFinite(options.staleSignalMs) && options.staleSignalMs > 0
        ? options.staleSignalMs
        : null;
  }

  setEnabled(enabled: boolean): void {
    this.#enabled = Boolean(enabled);
  }

  isEnabled(): boolean {
    return this.#enabled;
  }

  pinCamera(cameraId: string | null): void {
    if (cameraId === null || cameraId === '') {
      this.#pinnedCameraId = null;
      return;
    }
    this.#pinnedCameraId = cameraId.trim() || null;
  }

  getPinnedCameraId(): string | null {
    return this.#pinnedCameraId;
  }

  getActiveCameraId(): string | null {
    return this.#activeCameraId;
  }

  reset(): void {
    this.#activeCameraId = null;
    this.#heldUntilMs = 0;
  }

  scoreSignal(signal: CameraActivitySignal): number {
    if (!signal.online) return 0;
    const alertScore = signal.hasAlert ? ALERT_SCORE_WEIGHT : 0;
    const audioSpan = this.#audioCeilingDb - this.#audioFloorDb;
    const audioNorm = Number.isFinite(signal.audioDb) && signal.audioDb > this.#audioFloorDb
      ? clamp((signal.audioDb - this.#audioFloorDb) / audioSpan, 0, 1)
      : 0;
    const motionNorm = Number.isFinite(signal.motionLevel)
      ? clamp(signal.motionLevel, 0, 1)
      : 0;
    const poseScore = signal.hasPose ? POSE_SCORE_WEIGHT : 0;
    return roundScore(
      alertScore + audioNorm * AUDIO_SCORE_WEIGHT + motionNorm * MOTION_SCORE_WEIGHT + poseScore,
    );
  }

  evaluate(signals: readonly CameraActivitySignal[], nowMs = Date.now()): DirectorDecision {
    const scores: Record<string, number> = {};
    const onlineSignals: CameraActivitySignal[] = [];

    for (const signal of signals) {
      const isFresh = this.#staleSignalMs === null ||
        (Number.isFinite(signal.updatedAtMs) && (nowMs - signal.updatedAtMs) <= this.#staleSignalMs);
      if (signal.online && isFresh) {
        scores[signal.cameraId] = this.scoreSignal(signal);
        onlineSignals.push(signal);
      } else {
        scores[signal.cameraId] = 0;
      }
    }

    if (onlineSignals.length === 0) {
      const switched = this.#activeCameraId !== null;
      this.#activeCameraId = null;
      this.#heldUntilMs = nowMs;
      return {
        activeCameraId: null,
        reason: 'No online cameras available.',
        scores,
        switched,
        heldUntilMs: this.#heldUntilMs,
      };
    }

    if (this.#pinnedCameraId !== null) {
      const pinned = onlineSignals.find((s) => s.cameraId === this.#pinnedCameraId);
      if (pinned) {
        const switched = this.#activeCameraId !== pinned.cameraId;
        this.#activeCameraId = pinned.cameraId;
        if (switched) {
          this.#heldUntilMs = nowMs + this.#minHoldMs;
        }
        return {
          activeCameraId: pinned.cameraId,
          reason: `Pinned to camera "${pinned.cameraId}".`,
          scores,
          switched,
          heldUntilMs: this.#heldUntilMs,
        };
      }
    }

    const current = onlineSignals.find((s) => s.cameraId === this.#activeCameraId);

    if (!this.#enabled) {
      if (current) {
        return {
          activeCameraId: current.cameraId,
          reason: 'Auto-switching is disabled; retaining current camera.',
          scores,
          switched: false,
          heldUntilMs: this.#heldUntilMs,
        };
      }
      const fallback = this.#pickHighest(onlineSignals, scores);
      this.#activeCameraId = fallback.cameraId;
      this.#heldUntilMs = nowMs + this.#minHoldMs;
      return {
        activeCameraId: fallback.cameraId,
        reason: 'Auto-switching is disabled; selected available online camera.',
        scores,
        switched: true,
        heldUntilMs: this.#heldUntilMs,
      };
    }

    const best = this.#pickHighest(onlineSignals, scores);

    if (!current) {
      const previousWasOffline = this.#activeCameraId !== null;
      this.#activeCameraId = best.cameraId;
      this.#heldUntilMs = nowMs + this.#minHoldMs;
      return {
        activeCameraId: best.cameraId,
        reason: previousWasOffline
          ? `Previous camera went offline; switched to "${best.cameraId}".`
          : `Selected highest-activity camera "${best.cameraId}".`,
        scores,
        switched: true,
        heldUntilMs: this.#heldUntilMs,
      };
    }

    if (best.cameraId === current.cameraId) {
      return {
        activeCameraId: current.cameraId,
        reason: `Camera "${current.cameraId}" remains the highest-activity angle.`,
        scores,
        switched: false,
        heldUntilMs: this.#heldUntilMs,
      };
    }

    // Active alerts preempt the minimum hold window immediately.
    if (best.hasAlert && !current.hasAlert) {
      this.#activeCameraId = best.cameraId;
      this.#heldUntilMs = nowMs + this.#minHoldMs;
      return {
        activeCameraId: best.cameraId,
        reason: `Alert detected on "${best.cameraId}"; preempted hold window.`,
        scores,
        switched: true,
        heldUntilMs: this.#heldUntilMs,
      };
    }

    if (nowMs < this.#heldUntilMs) {
      return {
        activeCameraId: current.cameraId,
        reason: `Holding "${current.cameraId}" until minimum hold window expires.`,
        scores,
        switched: false,
        heldUntilMs: this.#heldUntilMs,
      };
    }

    const scoreDelta = scores[best.cameraId] - scores[current.cameraId];
    if (scoreDelta + MARGIN_EPSILON >= this.#switchMargin) {
      this.#activeCameraId = best.cameraId;
      this.#heldUntilMs = nowMs + this.#minHoldMs;
      const driver = best.hasAlert
        ? 'alert priority'
        : best.audioDb > this.#audioFloorDb
          ? 'higher audio activity'
          : 'higher motion/pose activity';
      return {
        activeCameraId: best.cameraId,
        reason: `Switched to "${best.cameraId}" due to ${driver} (+${roundScore(scoreDelta)}).`,
        scores,
        switched: true,
        heldUntilMs: this.#heldUntilMs,
      };
    }

    return {
      activeCameraId: current.cameraId,
      reason: `Retained "${current.cameraId}"; candidate "${best.cameraId}" did not exceed switch margin.`,
      scores,
      switched: false,
      heldUntilMs: this.#heldUntilMs,
    };
  }

  /**
   * Coordinates parallel clip captures across all specified camera angles, isolating
   * individual camera failures so healthy angles still succeed cleanly.
   */
  async triggerSynchronizedCapture(
    cameraIds: readonly string[],
    captureFn: SyncCaptureHandler,
    options: SyncCaptureOptions = {},
  ): Promise<SyncCaptureResult> {
    const eventId = options.eventId ?? randomUUID();
    const triggeredAt = new Date(options.nowMs ?? Date.now()).toISOString();
    const uniqueCameraIds: string[] = [];
    const seen = new Set<string>();

    for (const rawId of cameraIds) {
      const id = typeof rawId === 'string' ? rawId.trim() : '';
      if (!id || seen.has(id)) continue;
      seen.add(id);
      uniqueCameraIds.push(id);
    }

    const settled = await Promise.allSettled(
      uniqueCameraIds.map((cameraId) =>
        Promise.resolve().then(() => captureFn(cameraId, eventId)),
      ),
    );

    const captured: SyncCaptureEntry[] = settled.map((result, index) => {
      const cameraId = uniqueCameraIds[index];
      if (result.status === 'fulfilled') {
        const value = result.value;
        const clipId = typeof value === 'string'
          ? value
          : value && typeof value === 'object' && typeof value.clipId === 'string'
            ? value.clipId
            : undefined;
        return {
          cameraId,
          ...(clipId !== undefined ? { clipId } : {}),
          ok: true,
        };
      }
      const error = result.reason instanceof Error
        ? result.reason.message
        : String(result.reason);
      return {
        cameraId,
        ok: false,
        error,
      };
    });

    return {
      eventId,
      triggeredAt,
      captured,
    };
  }

  #pickHighest(
    onlineSignals: readonly CameraActivitySignal[],
    scores: Record<string, number>,
  ): CameraActivitySignal {
    let best = onlineSignals[0];
    let bestScore = scores[best.cameraId];
    for (let i = 1; i < onlineSignals.length; i++) {
      const candidate = onlineSignals[i];
      const candidateScore = scores[candidate.cameraId];
      if (
        candidateScore > bestScore ||
        (candidateScore === bestScore && candidate.cameraId === this.#activeCameraId)
      ) {
        best = candidate;
        bestScore = candidateScore;
      }
    }
    return best;
  }
}
