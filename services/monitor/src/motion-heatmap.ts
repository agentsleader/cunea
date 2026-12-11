export const HEATMAP_COLS = 32;
export const HEATMAP_ROWS = 18;
const HEATMAP_CELLS = HEATMAP_COLS * HEATMAP_ROWS;
const DECAY_FLOOR = 1e-6;

export type HeatmapBBox =
  | { x: number; y: number; width: number; height: number }
  | { x: number; y: number; w: number; h: number };

export interface HeatmapPoint {
  x: number;
  y: number;
}

export interface HeatmapSnapshot {
  cols: number;
  rows: number;
  values: number[];
  maxValue: number;
  hotspot: HeatmapPoint | null;
  sampleCount: number;
  updatedAt: string;
}

export type SleepStage = 'deep' | 'active_rem' | 'stirring' | 'awake' | 'unknown';

export type SleepStageConfidence = 'high' | 'medium' | 'low';

export interface SleepStageSample {
  timestampMs: number;
  motionEnergy: number;
  breathingBpm?: number | null;
  soundDb?: number;
}

export interface SleepStageEstimate {
  stage: SleepStage;
  restlessnessIndex: number;
  breathingVariabilityBpm: number | null;
  confidence: SleepStageConfidence;
  windowMinutes: number;
  detail: string;
  wellnessOnly: true;
}

export interface SleepStageEstimatorOptions {
  /** Rolling analysis window in minutes. Defaults to 5. */
  windowMinutes?: number;
  /** Minimum samples required before classifying a stage. Defaults to 3. */
  minSamples?: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function extractBBoxSize(bbox: HeatmapBBox): { width: number; height: number } {
  if ('width' in bbox) {
    return { width: bbox.width, height: bbox.height };
  }
  return { width: bbox.w, height: bbox.h };
}

/**
 * Maintains a normalized 32×18 floating-point motion heatmap grid for a single camera,
 * using Gaussian kernel splats and exponential decay for 24-hour crib activity visualization.
 */
export class MotionHeatmapTracker {
  readonly #grid = new Float32Array(HEATMAP_CELLS);
  #sampleCount = 0;
  #updatedAtMs: number;

  constructor(nowMs = Date.now()) {
    this.#updatedAtMs = nowMs;
  }

  /** Splats a Gaussian kernel centered at normalized (x, y) in [0, 1]. */
  recordPoint(
    x: number,
    y: number,
    weight = 1,
    radiusCells = 1.6,
    nowMs = Date.now(),
  ): void {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(weight) || weight <= 0) {
      return;
    }
    const sigma = Number.isFinite(radiusCells) ? Math.max(0.25, radiusCells) : 1.6;
    this.#splatGaussian(clamp(x, 0, 1), clamp(y, 0, 1), weight, sigma, sigma, nowMs);
  }

  /** Splats an anisotropic Gaussian matched to a normalized bounding box. */
  recordBBox(bbox: HeatmapBBox, weight = 1, nowMs = Date.now()): void {
    if (!bbox || !Number.isFinite(bbox.x) || !Number.isFinite(bbox.y) ||
        !Number.isFinite(weight) || weight <= 0) {
      return;
    }
    const { width, height } = extractBBoxSize(bbox);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return;
    }
    const cx = clamp(bbox.x + width * 0.5, 0, 1);
    const cy = clamp(bbox.y + height * 0.5, 0, 1);
    const sigmaX = clamp(width * HEATMAP_COLS * 0.35, 0.8, 6);
    const sigmaY = clamp(height * HEATMAP_ROWS * 0.35, 0.8, 6);
    this.#splatGaussian(cx, cy, weight, sigmaX, sigmaY, nowMs);
  }

  /** Multiplies all grid cells by a decay factor in [0, 1]. */
  applyDecay(factor = 0.995): void {
    if (!Number.isFinite(factor)) return;
    const clamped = clamp(factor, 0, 1);
    for (let i = 0; i < HEATMAP_CELLS; i++) {
      const next = this.#grid[i] * clamped;
      this.#grid[i] = next < DECAY_FLOOR ? 0 : next;
    }
  }

  /** Clears all accumulated heatmap energy and sample counters. */
  reset(nowMs = Date.now()): void {
    this.#grid.fill(0);
    this.#sampleCount = 0;
    this.#updatedAtMs = nowMs;
  }

  /** Returns a canvas-ready snapshot with values normalized to [0, 1]. */
  getSnapshot(): HeatmapSnapshot {
    let maxValue = 0;
    let peakIndex = -1;
    for (let i = 0; i < HEATMAP_CELLS; i++) {
      const val = this.#grid[i];
      if (val > maxValue) {
        maxValue = val;
        peakIndex = i;
      }
    }

    const values = new Array<number>(HEATMAP_CELLS);
    if (maxValue > 0) {
      for (let i = 0; i < HEATMAP_CELLS; i++) {
        values[i] = this.#grid[i] / maxValue;
      }
    } else {
      values.fill(0);
    }

    let hotspot: HeatmapPoint | null = null;
    if (peakIndex >= 0 && maxValue > 0) {
      const peakRow = Math.floor(peakIndex / HEATMAP_COLS);
      const peakCol = peakIndex % HEATMAP_COLS;
      let sumW = 0;
      let sumX = 0;
      let sumY = 0;
      const rMin = Math.max(0, peakRow - 1);
      const rMax = Math.min(HEATMAP_ROWS - 1, peakRow + 1);
      const cMin = Math.max(0, peakCol - 1);
      const cMax = Math.min(HEATMAP_COLS - 1, peakCol + 1);
      for (let row = rMin; row <= rMax; row++) {
        for (let col = cMin; col <= cMax; col++) {
          const w = this.#grid[row * HEATMAP_COLS + col];
          if (w <= 0) continue;
          sumW += w;
          sumX += ((col + 0.5) / HEATMAP_COLS) * w;
          sumY += ((row + 0.5) / HEATMAP_ROWS) * w;
        }
      }
      hotspot = sumW > 0
        ? { x: roundTo(clamp(sumX / sumW, 0, 1), 4), y: roundTo(clamp(sumY / sumW, 0, 1), 4) }
        : {
          x: roundTo((peakCol + 0.5) / HEATMAP_COLS, 4),
          y: roundTo((peakRow + 0.5) / HEATMAP_ROWS, 4),
        };
    }

    return {
      cols: HEATMAP_COLS,
      rows: HEATMAP_ROWS,
      values,
      maxValue: roundTo(maxValue, 6),
      hotspot,
      sampleCount: this.#sampleCount,
      updatedAt: new Date(this.#updatedAtMs).toISOString(),
    };
  }

  #splatGaussian(
    nx: number,
    ny: number,
    weight: number,
    sigmaX: number,
    sigmaY: number,
    nowMs: number,
  ): void {
    const gx = nx * HEATMAP_COLS - 0.5;
    const gy = ny * HEATMAP_ROWS - 0.5;
    const cutoffX = Math.ceil(sigmaX * 3);
    const cutoffY = Math.ceil(sigmaY * 3);
    const colStart = Math.max(0, Math.floor(gx - cutoffX));
    const colEnd = Math.min(HEATMAP_COLS - 1, Math.ceil(gx + cutoffX));
    const rowStart = Math.max(0, Math.floor(gy - cutoffY));
    const rowEnd = Math.min(HEATMAP_ROWS - 1, Math.ceil(gy + cutoffY));
    const invTwoSigmaX2 = 1 / (2 * sigmaX * sigmaX);
    const invTwoSigmaY2 = 1 / (2 * sigmaY * sigmaY);

    for (let row = rowStart; row <= rowEnd; row++) {
      const dy = row - gy;
      const dyTerm = dy * dy * invTwoSigmaY2;
      const rowOffset = row * HEATMAP_COLS;
      for (let col = colStart; col <= colEnd; col++) {
        const dx = col - gx;
        const kernel = Math.exp(-(dx * dx * invTwoSigmaX2 + dyTerm));
        if (kernel > DECAY_FLOOR) {
          this.#grid[rowOffset + col] += weight * kernel;
        }
      }
    }

    this.#sampleCount += 1;
    this.#updatedAtMs = nowMs;
  }
}

/**
 * Estimates non-diagnostic wellness sleep stages (deep, active/REM, stirring, awake)
 * over a rolling 5-minute window of motion energy, breathing BPM variance, and audio dBFS.
 */
export class SleepStageEstimator {
  readonly #windowMinutes: number;
  readonly #windowMs: number;
  readonly #minSamples: number;
  #samples: SleepStageSample[] = [];

  constructor(options: SleepStageEstimatorOptions = {}) {
    this.#windowMinutes = options.windowMinutes && options.windowMinutes > 0
      ? options.windowMinutes
      : 5;
    this.#windowMs = this.#windowMinutes * 60_000;
    this.#minSamples = options.minSamples && options.minSamples > 0
      ? Math.floor(options.minSamples)
      : 3;
  }

  addSample(sample: SleepStageSample): void {
    if (!sample || !Number.isFinite(sample.timestampMs) || !Number.isFinite(sample.motionEnergy)) {
      return;
    }
    const normalized: SleepStageSample = {
      timestampMs: sample.timestampMs,
      motionEnergy: clamp(sample.motionEnergy, 0, 1),
      ...(sample.breathingBpm !== undefined ? { breathingBpm: sample.breathingBpm } : {}),
      ...(sample.soundDb !== undefined && Number.isFinite(sample.soundDb) ? { soundDb: sample.soundDb } : {}),
    };
    this.#samples.push(normalized);
    if (this.#samples.length > 1 && this.#samples[this.#samples.length - 2].timestampMs > normalized.timestampMs) {
      this.#samples.sort((a, b) => a.timestampMs - b.timestampMs);
    }
    const latestMs = this.#samples[this.#samples.length - 1].timestampMs;
    this.#prune(latestMs);
  }

  reset(): void {
    this.#samples = [];
  }

  estimate(nowMs?: number): SleepStageEstimate {
    const referenceMs = nowMs ?? (this.#samples.length > 0 ? this.#samples[this.#samples.length - 1].timestampMs : Date.now());
    const cutoffMs = referenceMs - this.#windowMs;
    const windowSamples = this.#samples.filter(
      (sample) => sample.timestampMs >= cutoffMs && sample.timestampMs <= referenceMs,
    );

    if (windowSamples.length < this.#minSamples) {
      return {
        stage: 'unknown',
        restlessnessIndex: 0,
        breathingVariabilityBpm: null,
        confidence: 'low',
        windowMinutes: this.#windowMinutes,
        detail: `Need at least ${this.#minSamples} samples in the last ${this.#windowMinutes} minutes to estimate sleep stage.`,
        wellnessOnly: true,
      };
    }

    let motionSum = 0;
    let peakMotion = 0;
    let highMotionCount = 0;
    let burstMotionCount = 0;
    let loudSoundCount = 0;
    let moderateSoundCount = 0;
    let soundSampleCount = 0;
    const breathingValues: number[] = [];

    for (const sample of windowSamples) {
      motionSum += sample.motionEnergy;
      if (sample.motionEnergy > peakMotion) peakMotion = sample.motionEnergy;
      if (sample.motionEnergy >= 0.45) highMotionCount += 1;
      if (sample.motionEnergy >= 0.22) burstMotionCount += 1;

      if (typeof sample.breathingBpm === 'number' && Number.isFinite(sample.breathingBpm) && sample.breathingBpm > 0) {
        breathingValues.push(sample.breathingBpm);
      }
      if (typeof sample.soundDb === 'number' && Number.isFinite(sample.soundDb)) {
        soundSampleCount += 1;
        if (sample.soundDb >= -28) loudSoundCount += 1;
        if (sample.soundDb >= -36) moderateSoundCount += 1;
      }
    }

    const count = windowSamples.length;
    const meanMotion = motionSum / count;
    const highMotionRatio = highMotionCount / count;
    const burstMotionRatio = burstMotionCount / count;
    const loudSoundRatio = soundSampleCount > 0 ? loudSoundCount / soundSampleCount : 0;
    const moderateSoundRatio = soundSampleCount > 0 ? moderateSoundCount / soundSampleCount : 0;

    let breathingVariabilityBpm: number | null = null;
    if (breathingValues.length >= 2) {
      const meanBpm = breathingValues.reduce((acc, v) => acc + v, 0) / breathingValues.length;
      const variance = breathingValues.reduce((acc, v) => acc + (v - meanBpm) ** 2, 0) / breathingValues.length;
      breathingVariabilityBpm = roundTo(Math.sqrt(variance), 2);
    }

    const breathingComponent = breathingVariabilityBpm !== null
      ? clamp(breathingVariabilityBpm / 12, 0, 1) * 0.1
      : 0;
    const restlessnessIndex = roundTo(
      clamp(meanMotion * 0.55 + peakMotion * 0.25 + breathingComponent + loudSoundRatio * 0.1, 0, 1),
      3,
    );

    let stage: SleepStage;
    let detail: string;

    if (meanMotion >= 0.45 || highMotionRatio >= 0.5 || loudSoundRatio >= 0.25) {
      stage = 'awake';
      detail = loudSoundRatio >= 0.25
        ? 'Sustained vocalization or crying detected in the recent window.'
        : 'Sustained high movement indicates baby is likely awake.';
    } else if (meanMotion >= 0.18 || peakMotion >= 0.35 || burstMotionRatio >= 0.25 || moderateSoundRatio >= 0.4) {
      stage = 'stirring';
      detail = 'Moderate movement bursts suggest light stirring or transition between cycles.';
    } else if (
      meanMotion >= 0.05 ||
      (breathingVariabilityBpm !== null && breathingVariabilityBpm >= 3.5)
    ) {
      stage = 'active_rem';
      detail = breathingVariabilityBpm !== null && breathingVariabilityBpm >= 3.5
        ? `Subtle micro-movements with variable breathing (${breathingVariabilityBpm} bpm SD) align with active/REM sleep.`
        : 'Low-to-moderate micro-twitches align with active/REM sleep.';
    } else {
      stage = 'deep';
      detail = breathingVariabilityBpm !== null
        ? `Still posture and steady breathing (${breathingVariabilityBpm} bpm SD) align with deep sleep.`
        : 'Near-zero movement in a quiet room aligns with deep sleep.';
    }

    let confidence: SleepStageConfidence;
    if (
      (count >= 8 && breathingValues.length >= 4) ||
      (stage === 'awake' && count >= 6)
    ) {
      confidence = 'high';
    } else if (count >= 4) {
      confidence = 'medium';
    } else {
      confidence = 'low';
    }

    return {
      stage,
      restlessnessIndex,
      breathingVariabilityBpm,
      confidence,
      windowMinutes: this.#windowMinutes,
      detail,
      wellnessOnly: true,
    };
  }

  #prune(referenceMs: number): void {
    const cutoffMs = referenceMs - this.#windowMs;
    if (this.#samples.length > 0 && this.#samples[0].timestampMs < cutoffMs) {
      this.#samples = this.#samples.filter((sample) => sample.timestampMs >= cutoffMs);
    }
  }
}
