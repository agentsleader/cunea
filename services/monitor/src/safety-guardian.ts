import { randomUUID } from 'node:crypto';
import type { PoseObservation } from './pose-engine.ts';

export type GuardianKeypointName =
  | 'nose'
  | 'leftEye'
  | 'rightEye'
  | 'leftShoulder'
  | 'rightShoulder'
  | 'leftHip'
  | 'rightHip'
  | 'leftKnee'
  | 'rightKnee'
  | 'leftAnkle'
  | 'rightAnkle';

export interface GuardianKeypoint {
  x: number;
  y: number;
  confidence: number;
}

export interface GuardianFrameInput {
  timestampMs: number;
  keypoints?: Partial<Record<GuardianKeypointName, GuardianKeypoint>>;
  torsoVisible?: boolean;
  adultPresent?: boolean;
  headTextureContrast?: number;
  insideCrib?: boolean;
}

export interface SafetyGuardianConfig {
  railLineY: number;
  climbVelocityThresholdPerSec: number;
  climbPredictHorizonSec: number;
  occlusionSeconds: number;
  cooldownSeconds: number;
}

export type SafetyGuardianAlertKind =
  | 'climb_warning'
  | 'climb_alert'
  | 'face_occlusion_check';

export type SafetyGuardianSeverity = 'warning' | 'critical';

export interface SafetyGuardianAlert {
  id: string;
  kind: SafetyGuardianAlertKind;
  severity: SafetyGuardianSeverity;
  message: string;
  predictedCrossSeconds?: number;
  occludedSeconds?: number;
  recordedAt: string;
}

export interface SafetyGuardianState {
  config: SafetyGuardianConfig;
  climbRiskScore: number;
  predictedCrossSeconds: number | null;
  faceOccludedSeconds: number;
  lastAlert: SafetyGuardianAlert | null;
  alerts: SafetyGuardianAlert[];
}

export const DEFAULT_SAFETY_GUARDIAN_CONFIG: Readonly<SafetyGuardianConfig> = Object.freeze({
  railLineY: 0.35,
  climbVelocityThresholdPerSec: 0.08,
  climbPredictHorizonSec: 2.0,
  occlusionSeconds: 15,
  cooldownSeconds: 30,
});

const LOWER_BODY_KEYS: readonly GuardianKeypointName[] = [
  'leftHip',
  'rightHip',
  'leftKnee',
  'rightKnee',
  'leftAnkle',
  'rightAnkle',
];

const FACE_KEYS: readonly GuardianKeypointName[] = ['nose', 'leftEye', 'rightEye'];

const GUARDIAN_KEYPOINT_SET = new Set<string>([
  'nose',
  'leftEye',
  'rightEye',
  'leftShoulder',
  'rightShoulder',
  'leftHip',
  'rightHip',
  'leftKnee',
  'rightKnee',
  'leftAnkle',
  'rightAnkle',
]);

const RAIL_PROXIMITY_MARGIN = 0.03;
const LOWER_BODY_MIN_CONFIDENCE = 0.2;
const FACE_SEEN_MIN_CONFIDENCE = 0.35;
const FACE_OCCLUDED_MAX_CONFIDENCE = 0.2;
const FLAT_HEAD_CONTRAST_THRESHOLD = 0.08;
const MAX_VELOCITY_GAP_SEC = 10;
const RECENT_FACE_WINDOW_MS = 300_000;
const MAX_STORED_ALERTS = 200;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function isUnitNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

function isValidKeypoint(kp: GuardianKeypoint | undefined): kp is GuardianKeypoint {
  return (
    kp !== undefined &&
    isUnitNumber(kp.x) &&
    isUnitNumber(kp.y) &&
    isUnitNumber(kp.confidence)
  );
}

function mergeConfig(
  base: SafetyGuardianConfig,
  patch?: Partial<SafetyGuardianConfig>,
): SafetyGuardianConfig {
  if (!patch) return { ...base };
  const railLineY =
    typeof patch.railLineY === 'number' && Number.isFinite(patch.railLineY)
      ? clamp(patch.railLineY, 0.01, 0.99)
      : base.railLineY;
  const climbVelocityThresholdPerSec =
    typeof patch.climbVelocityThresholdPerSec === 'number' &&
    Number.isFinite(patch.climbVelocityThresholdPerSec) &&
    patch.climbVelocityThresholdPerSec > 0
      ? patch.climbVelocityThresholdPerSec
      : base.climbVelocityThresholdPerSec;
  const climbPredictHorizonSec =
    typeof patch.climbPredictHorizonSec === 'number' &&
    Number.isFinite(patch.climbPredictHorizonSec) &&
    patch.climbPredictHorizonSec > 0
      ? patch.climbPredictHorizonSec
      : base.climbPredictHorizonSec;
  const occlusionSeconds =
    typeof patch.occlusionSeconds === 'number' &&
    Number.isFinite(patch.occlusionSeconds) &&
    patch.occlusionSeconds > 0
      ? patch.occlusionSeconds
      : base.occlusionSeconds;
  const cooldownSeconds =
    typeof patch.cooldownSeconds === 'number' &&
    Number.isFinite(patch.cooldownSeconds) &&
    patch.cooldownSeconds >= 0
      ? patch.cooldownSeconds
      : base.cooldownSeconds;

  return {
    railLineY,
    climbVelocityThresholdPerSec,
    climbPredictHorizonSec,
    occlusionSeconds,
    cooldownSeconds,
  };
}

/**
 * Adapts a PoseObservation from the pose engine into a GuardianFrameInput.
 */
export function poseObservationToGuardianFrame(
  observation: PoseObservation,
  extra: Pick<GuardianFrameInput, 'torsoVisible' | 'headTextureContrast' | 'insideCrib'> = {},
): GuardianFrameInput {
  const keypoints: Partial<Record<GuardianKeypointName, GuardianKeypoint>> = {};
  for (const kp of observation.keypoints) {
    if (GUARDIAN_KEYPOINT_SET.has(kp.name)) {
      keypoints[kp.name as GuardianKeypointName] = {
        x: kp.x,
        y: kp.y,
        confidence: kp.confidence,
      };
    }
  }

  const hasTorsoLandmarks =
    (keypoints.leftShoulder?.confidence ?? 0) >= LOWER_BODY_MIN_CONFIDENCE ||
    (keypoints.rightShoulder?.confidence ?? 0) >= LOWER_BODY_MIN_CONFIDENCE ||
    (keypoints.leftHip?.confidence ?? 0) >= LOWER_BODY_MIN_CONFIDENCE ||
    (keypoints.rightHip?.confidence ?? 0) >= LOWER_BODY_MIN_CONFIDENCE;

  return {
    timestampMs: observation.timestampMs,
    keypoints,
    adultPresent: observation.adultPresent,
    torsoVisible: extra.torsoVisible ?? (hasTorsoLandmarks || observation.bbox !== null),
    ...(extra.headTextureContrast !== undefined
      ? { headTextureContrast: extra.headTextureContrast }
      : {}),
    ...(extra.insideCrib !== undefined ? { insideCrib: extra.insideCrib } : {}),
  };
}

/**
 * Zero-VLM safety guardian implementing predictive crib-climb physics and
 * continuous face-occlusion monitoring with adult-presence suppression and
 * per-kind alert cooldowns.
 */
export class SafetyGuardian {
  private config: SafetyGuardianConfig;
  private climbRiskScore = 0;
  private predictedCrossSeconds: number | null = null;
  private faceOccludedSeconds = 0;
  private lastAlert: SafetyGuardianAlert | null = null;
  private alerts: SafetyGuardianAlert[] = [];
  private readonly lastAlertAtByKind = new Map<SafetyGuardianAlertKind, number>();

  private lastTimestampMs: number | null = null;
  private prevLowerBodyY: number | null = null;
  private prevLowerBodyTsMs: number | null = null;
  private railSustainedFrames = 0;
  private lastFaceSeenMs: number | null = null;
  private occlusionStartMs: number | null = null;

  constructor(config?: Partial<SafetyGuardianConfig>) {
    this.config = mergeConfig({ ...DEFAULT_SAFETY_GUARDIAN_CONFIG }, config);
  }

  updateConfig(patch: Partial<SafetyGuardianConfig>): SafetyGuardianConfig {
    this.config = mergeConfig(this.config, patch);
    return { ...this.config };
  }

  evaluateFrame(frame: GuardianFrameInput): SafetyGuardianAlert[] {
    if (!Number.isFinite(frame.timestampMs)) {
      return [];
    }

    const timestampMs = frame.timestampMs;
    if (this.lastTimestampMs !== null && timestampMs < this.lastTimestampMs) {
      this.resetTransientTrackers();
    }
    this.lastTimestampMs = timestampMs;

    if (frame.adultPresent === true) {
      this.resetTransientTrackers();
      return [];
    }

    const emitted: SafetyGuardianAlert[] = [];

    const climbAlert = this.evaluateClimbPhysics(frame, timestampMs);
    if (climbAlert) {
      emitted.push(climbAlert);
    }

    const occlusionAlert = this.evaluateFaceOcclusion(frame, timestampMs);
    if (occlusionAlert) {
      emitted.push(occlusionAlert);
    }

    return emitted;
  }

  getState(): SafetyGuardianState {
    return {
      config: { ...this.config },
      climbRiskScore: this.climbRiskScore,
      predictedCrossSeconds: this.predictedCrossSeconds,
      faceOccludedSeconds: this.faceOccludedSeconds,
      lastAlert: this.lastAlert ? { ...this.lastAlert } : null,
      alerts: this.alerts.map((alert) => ({ ...alert })),
    };
  }

  reset(): void {
    this.climbRiskScore = 0;
    this.predictedCrossSeconds = null;
    this.faceOccludedSeconds = 0;
    this.lastAlert = null;
    this.alerts = [];
    this.lastAlertAtByKind.clear();
    this.lastTimestampMs = null;
    this.prevLowerBodyY = null;
    this.prevLowerBodyTsMs = null;
    this.railSustainedFrames = 0;
    this.lastFaceSeenMs = null;
    this.occlusionStartMs = null;
  }

  private resetTransientTrackers(): void {
    this.climbRiskScore = 0;
    this.predictedCrossSeconds = null;
    this.faceOccludedSeconds = 0;
    this.prevLowerBodyY = null;
    this.prevLowerBodyTsMs = null;
    this.railSustainedFrames = 0;
    this.occlusionStartMs = null;
  }

  private evaluateClimbPhysics(
    frame: GuardianFrameInput,
    timestampMs: number,
  ): SafetyGuardianAlert | null {
    if (frame.insideCrib === false) {
      this.prevLowerBodyY = null;
      this.prevLowerBodyTsMs = null;
      this.railSustainedFrames = 0;
      this.climbRiskScore = 0;
      this.predictedCrossSeconds = null;
      return null;
    }

    const keypoints = frame.keypoints;
    let currY: number | null = null;
    if (keypoints) {
      for (const name of LOWER_BODY_KEYS) {
        const kp = keypoints[name];
        if (isValidKeypoint(kp) && kp.confidence >= LOWER_BODY_MIN_CONFIDENCE) {
          if (currY === null || kp.y < currY) {
            currY = kp.y;
          }
        }
      }
    }

    if (currY === null) {
      this.railSustainedFrames = 0;
      this.predictedCrossSeconds = null;
      if (
        this.prevLowerBodyTsMs !== null &&
        (timestampMs - this.prevLowerBodyTsMs) / 1000 > MAX_VELOCITY_GAP_SEC
      ) {
        this.prevLowerBodyY = null;
        this.prevLowerBodyTsMs = null;
        this.climbRiskScore = 0;
      }
      return null;
    }

    let vy = 0;
    if (this.prevLowerBodyY !== null && this.prevLowerBodyTsMs !== null) {
      const dtSec = (timestampMs - this.prevLowerBodyTsMs) / 1000;
      if (dtSec > 0 && dtSec <= MAX_VELOCITY_GAP_SEC) {
        vy = (this.prevLowerBodyY - currY) / dtSec;
      }
    }

    this.prevLowerBodyY = currY;
    this.prevLowerBodyTsMs = timestampMs;

    const { railLineY, climbVelocityThresholdPerSec, climbPredictHorizonSec } = this.config;
    const atOrAboveRail = currY <= railLineY + RAIL_PROXIMITY_MARGIN;

    if (atOrAboveRail) {
      this.railSustainedFrames += 1;
      this.climbRiskScore = 1;
      this.predictedCrossSeconds = 0;

      const crossedDuringClimb = currY <= railLineY && vy > 0;
      if (this.railSustainedFrames >= 2 || crossedDuringClimb) {
        return this.emitAlert({
          kind: 'climb_alert',
          severity: 'critical',
          message: 'Lower body reached crib rail height — check crib immediately.',
          predictedCrossSeconds: 0,
          timestampMs,
        });
      }
      return null;
    }

    this.railSustainedFrames = 0;

    if (vy > 0) {
      const predictedSec = (currY - railLineY) / vy;
      const roundedPredicted = roundTo(predictedSec, 2);
      this.predictedCrossSeconds = roundedPredicted;

      const timeUrgency = clamp(
        1 - predictedSec / Math.max(0.5, climbPredictHorizonSec * 2),
        0,
        1,
      );
      const velocityRatio = clamp(vy / climbVelocityThresholdPerSec, 0, 1.5);

      if (vy >= climbVelocityThresholdPerSec && predictedSec <= climbPredictHorizonSec) {
        this.climbRiskScore = roundTo(
          clamp(Math.max(0.65, 0.55 + timeUrgency * 0.4), 0, 0.95),
          2,
        );
        return this.emitAlert({
          kind: 'climb_warning',
          severity: 'warning',
          message: `Upward crib climb trajectory detected — predicted rail crossing in ${roundedPredicted.toFixed(1)}s.`,
          predictedCrossSeconds: roundedPredicted,
          timestampMs,
        });
      }

      this.climbRiskScore = roundTo(clamp(timeUrgency * 0.5 * velocityRatio, 0, 0.6), 2);
      return null;
    }

    this.predictedCrossSeconds = null;
    const baselineY = Math.min(0.95, railLineY + 0.35);
    const proximity =
      currY < baselineY
        ? clamp((baselineY - currY) / Math.max(0.05, baselineY - railLineY), 0, 1) * 0.35
        : 0;
    this.climbRiskScore = roundTo(proximity, 2);
    return null;
  }

  private evaluateFaceOcclusion(
    frame: GuardianFrameInput,
    timestampMs: number,
  ): SafetyGuardianAlert | null {
    if (frame.torsoVisible === false || frame.insideCrib === false) {
      this.occlusionStartMs = null;
      this.faceOccludedSeconds = 0;
      return null;
    }

    let maxFaceConfidence = 0;
    if (frame.keypoints) {
      for (const name of FACE_KEYS) {
        const kp = frame.keypoints[name];
        if (isValidKeypoint(kp) && kp.confidence > maxFaceConfidence) {
          maxFaceConfidence = kp.confidence;
        }
      }
    }

    const flatTexture =
      typeof frame.headTextureContrast === 'number' &&
      Number.isFinite(frame.headTextureContrast) &&
      frame.headTextureContrast <= FLAT_HEAD_CONTRAST_THRESHOLD;

    if (maxFaceConfidence >= FACE_SEEN_MIN_CONFIDENCE && !flatTexture) {
      this.lastFaceSeenMs = timestampMs;
      this.occlusionStartMs = null;
      this.faceOccludedSeconds = 0;
      return null;
    }

    const faceOccluded = maxFaceConfidence < FACE_OCCLUDED_MAX_CONFIDENCE || flatTexture;
    if (!faceOccluded) {
      this.occlusionStartMs = null;
      this.faceOccludedSeconds = 0;
      return null;
    }

    const faceRecentlySeen =
      this.occlusionStartMs !== null ||
      (this.lastFaceSeenMs !== null && timestampMs - this.lastFaceSeenMs <= RECENT_FACE_WINDOW_MS);

    if (!faceRecentlySeen) {
      this.faceOccludedSeconds = 0;
      return null;
    }

    if (this.occlusionStartMs === null) {
      this.occlusionStartMs = timestampMs;
    }

    const elapsedSeconds = Math.max(0, (timestampMs - this.occlusionStartMs) / 1000);
    this.faceOccludedSeconds = roundTo(elapsedSeconds, 1);

    if (elapsedSeconds >= this.config.occlusionSeconds) {
      return this.emitAlert({
        kind: 'face_occlusion_check',
        severity: 'warning',
        message: `Face landmarks continuously occluded for ${this.faceOccludedSeconds.toFixed(1)}s — visual check recommended.`,
        occludedSeconds: this.faceOccludedSeconds,
        timestampMs,
      });
    }

    return null;
  }

  private emitAlert(params: {
    kind: SafetyGuardianAlertKind;
    severity: SafetyGuardianSeverity;
    message: string;
    predictedCrossSeconds?: number;
    occludedSeconds?: number;
    timestampMs: number;
  }): SafetyGuardianAlert | null {
    const cooldownMs = this.config.cooldownSeconds * 1000;
    const previousAlertMs = this.lastAlertAtByKind.get(params.kind);
    if (previousAlertMs !== undefined && params.timestampMs - previousAlertMs < cooldownMs) {
      return null;
    }

    const alert: SafetyGuardianAlert = {
      id: randomUUID(),
      kind: params.kind,
      severity: params.severity,
      message: params.message,
      ...(params.predictedCrossSeconds !== undefined
        ? { predictedCrossSeconds: params.predictedCrossSeconds }
        : {}),
      ...(params.occludedSeconds !== undefined
        ? { occludedSeconds: params.occludedSeconds }
        : {}),
      recordedAt: new Date(params.timestampMs).toISOString(),
    };

    this.lastAlertAtByKind.set(params.kind, params.timestampMs);
    this.lastAlert = alert;
    this.alerts.push(alert);
    if (this.alerts.length > MAX_STORED_ALERTS) {
      this.alerts.splice(0, this.alerts.length - MAX_STORED_ALERTS);
    }
    return { ...alert };
  }
}
