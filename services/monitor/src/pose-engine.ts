import { execFile, spawn } from 'node:child_process';
import type { ChildProcessByStdio } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

export interface PoseKeypoint {
  name: string;
  x: number;
  y: number;
  confidence: number;
}

export interface PoseBBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PoseObservation {
  timestampMs: number;
  keypoints: PoseKeypoint[];
  bbox: PoseBBox | null;
  adultPresent: boolean;
  engine: 'apple-vision' | 'motion-centroid';
}

export interface RollPhysicsState {
  shoulderAngleDeg: number | null;
  hipAngleDeg: number | null;
  rollVelocityDegPerSec: number;
  rollOnsetDetected: boolean;
  postureHint: 'supine_or_prone' | 'rolling' | 'sitting' | 'standing' | 'unknown';
  milestone?: 'first_roll' | 'sitting' | 'pull_to_stand';
}

export interface CenterStageFrame {
  zoom: number;
  panX: number;
  panY: number;
  targetFound: boolean;
  active: boolean;
}

export interface PosePhysicsOptions {
  /** Sliding window duration in milliseconds. Defaults to 3000 ms. */
  windowMs?: number;
  /** Angular velocity threshold in degrees/second to flag a roll onset. Defaults to 35 deg/s. */
  rollVelocityThresholdDegPerSec?: number;
  /** Minimum consecutive observations above threshold before declaring roll onset. Defaults to 2. */
  minSustainedSamples?: number;
  /** Minimum keypoint confidence to include in physics calculations. Defaults to 0.2. */
  minKeypointConfidence?: number;
  /** Maximum normalized head y (top-left origin) to qualify as crib-rail height for pull-to-stand. */
  standingRailMaxY?: number;
  /** Minimum normalized vertical span to qualify as full vertical extension for pull-to-stand. */
  standingMinHeight?: number;
}

interface PhysicsSample {
  timestampMs: number;
  shoulderAngleDeg: number | null;
  hipAngleDeg: number | null;
  velocityDegPerSec: number;
  aboveThreshold: boolean;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function isUnitNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

function shortestAngleDiffDeg(nextDeg: number, prevDeg: number): number {
  const diff = (((nextDeg - prevDeg + 180) % 360) + 360) % 360 - 180;
  return diff === -180 ? 180 : diff;
}

function segmentAngleDeg(a: PoseKeypoint | undefined, b: PoseKeypoint | undefined): number | null {
  if (!a || !b) return null;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  if (Math.hypot(dx, dy) < 1e-4) return null;
  return (Math.atan2(dy, dx) * 180) / Math.PI;
}

function midpoint(a: PoseKeypoint | undefined, b: PoseKeypoint | undefined): { x: number; y: number } | null {
  if (a && b) return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  if (a) return { x: a.x, y: a.y };
  if (b) return { x: b.x, y: b.y };
  return null;
}

function defaultPhysicsState(): RollPhysicsState {
  return {
    shoulderAngleDeg: null,
    hipAngleDeg: null,
    rollVelocityDegPerSec: 0,
    rollOnsetDetected: false,
    postureHint: 'unknown',
  };
}

/**
 * Tracks 2D torso rotation physics over a sliding window to detect rapid roll onset
 * and developmental posture milestones (first roll, sitting, pull-to-stand).
 */
export class PosePhysicsTracker {
  private readonly windowMs: number;
  private readonly rollVelocityThresholdDegPerSec: number;
  private readonly minSustainedSamples: number;
  private readonly minKeypointConfidence: number;
  private readonly standingRailMaxY: number;
  private readonly standingMinHeight: number;
  private samples: PhysicsSample[] = [];
  private latestState: RollPhysicsState = defaultPhysicsState();

  constructor({
    windowMs = 3000,
    rollVelocityThresholdDegPerSec = 35,
    minSustainedSamples = 2,
    minKeypointConfidence = 0.2,
    standingRailMaxY = 0.38,
    standingMinHeight = 0.32,
  }: PosePhysicsOptions = {}) {
    if (!Number.isFinite(windowMs) || windowMs <= 0) {
      throw new RangeError('windowMs must be a positive finite number.');
    }
    if (!Number.isFinite(rollVelocityThresholdDegPerSec) || rollVelocityThresholdDegPerSec <= 0) {
      throw new RangeError('rollVelocityThresholdDegPerSec must be a positive finite number.');
    }
    if (!Number.isInteger(minSustainedSamples) || minSustainedSamples < 1) {
      throw new RangeError('minSustainedSamples must be an integer >= 1.');
    }
    if (!isUnitNumber(minKeypointConfidence) || !isUnitNumber(standingRailMaxY) || !isUnitNumber(standingMinHeight)) {
      throw new RangeError('Confidence and normalized geometry thresholds must be within [0, 1].');
    }
    this.windowMs = windowMs;
    this.rollVelocityThresholdDegPerSec = rollVelocityThresholdDegPerSec;
    this.minSustainedSamples = minSustainedSamples;
    this.minKeypointConfidence = minKeypointConfidence;
    this.standingRailMaxY = standingRailMaxY;
    this.standingMinHeight = standingMinHeight;
  }

  update(observation: PoseObservation): RollPhysicsState {
    if (!Number.isFinite(observation.timestampMs)) {
      return { ...this.latestState };
    }

    const previous = this.samples[this.samples.length - 1];
    if (previous && observation.timestampMs < previous.timestampMs) {
      this.samples = [];
    }

    const cutoffMs = observation.timestampMs - this.windowMs;
    this.samples = this.samples.filter((sample) => sample.timestampMs >= cutoffMs);

    const reliableMap = new Map<string, PoseKeypoint>();
    const reliableList: PoseKeypoint[] = [];
    for (const kp of observation.keypoints) {
      if (
        typeof kp.name === 'string' &&
        kp.name.length > 0 &&
        isUnitNumber(kp.x) &&
        isUnitNumber(kp.y) &&
        isUnitNumber(kp.confidence) &&
        kp.confidence >= this.minKeypointConfidence
      ) {
        reliableMap.set(kp.name, kp);
        reliableList.push(kp);
      }
    }

    const leftShoulder = reliableMap.get('leftShoulder');
    const rightShoulder = reliableMap.get('rightShoulder');
    const leftHip = reliableMap.get('leftHip');
    const rightHip = reliableMap.get('rightHip');

    const shoulderAngleDeg = segmentAngleDeg(leftShoulder, rightShoulder);
    const hipAngleDeg = segmentAngleDeg(leftHip, rightHip);

    const prior = this.samples[this.samples.length - 1];
    let velocityDegPerSec = 0;
    if (prior) {
      const dtSec = (observation.timestampMs - prior.timestampMs) / 1000;
      if (dtSec >= 0.001) {
        const velocities: number[] = [];
        if (shoulderAngleDeg !== null && prior.shoulderAngleDeg !== null) {
          velocities.push(Math.abs(shortestAngleDiffDeg(shoulderAngleDeg, prior.shoulderAngleDeg)) / dtSec);
        }
        if (hipAngleDeg !== null && prior.hipAngleDeg !== null) {
          velocities.push(Math.abs(shortestAngleDiffDeg(hipAngleDeg, prior.hipAngleDeg)) / dtSec);
        }
        if (velocities.length > 0) {
          velocityDegPerSec = Math.max(...velocities);
        }
      }
    }

    const aboveThreshold = velocityDegPerSec >= this.rollVelocityThresholdDegPerSec;
    if (!prior || observation.timestampMs > prior.timestampMs) {
      this.samples.push({
        timestampMs: observation.timestampMs,
        shoulderAngleDeg,
        hipAngleDeg,
        velocityDegPerSec,
        aboveThreshold,
      });
    }

    let sustainedFast = 0;
    for (let i = this.samples.length - 1; i >= 0; i--) {
      if (this.samples[i].aboveThreshold) sustainedFast++;
      else break;
    }

    const rollOnsetDetected = sustainedFast >= this.minSustainedSamples;
    const { postureHint, milestone } = this.classifyPosture(
      reliableMap,
      reliableList,
      observation.bbox,
      rollOnsetDetected,
    );

    const state: RollPhysicsState = {
      shoulderAngleDeg,
      hipAngleDeg,
      rollVelocityDegPerSec: velocityDegPerSec,
      rollOnsetDetected,
      postureHint,
      ...(milestone ? { milestone } : {}),
    };
    this.latestState = state;
    return { ...state };
  }

  getState(): RollPhysicsState {
    return { ...this.latestState };
  }

  reset(): void {
    this.samples = [];
    this.latestState = defaultPhysicsState();
  }

  private classifyPosture(
    keypoints: Map<string, PoseKeypoint>,
    reliableList: PoseKeypoint[],
    bbox: PoseBBox | null,
    rollOnsetDetected: boolean,
  ): Pick<RollPhysicsState, 'postureHint' | 'milestone'> {
    if (rollOnsetDetected) {
      return { postureHint: 'rolling', milestone: 'first_roll' };
    }

    const shoulderMid = midpoint(keypoints.get('leftShoulder'), keypoints.get('rightShoulder'));
    const hipMid = midpoint(keypoints.get('leftHip'), keypoints.get('rightHip'));
    if (!shoulderMid || !hipMid) {
      return { postureHint: 'unknown' };
    }

    const head = keypoints.get('nose') ?? keypoints.get('neck');
    const torsoDx = hipMid.x - shoulderMid.x;
    const torsoDy = hipMid.y - shoulderMid.y;
    const verticalTorso = torsoDy >= 0.07 && torsoDy >= Math.abs(torsoDx) * 1.3;
    const headY = head ? head.y : shoulderMid.y - 0.04;
    const headAboveShoulders = head ? head.y < shoulderMid.y : true;

    const lowerBody = [
      keypoints.get('leftKnee'),
      keypoints.get('rightKnee'),
      keypoints.get('leftAnkle'),
      keypoints.get('rightAnkle'),
    ].filter((kp): kp is PoseKeypoint => kp !== undefined);

    const lowestLegY = lowerBody.length > 0 ? Math.max(...lowerBody.map((kp) => kp.y)) : null;
    const legExtension = lowestLegY !== null ? lowestLegY - hipMid.y : 0;

    let kpHeight = 0;
    let kpWidth = 0;
    if (reliableList.length >= 2) {
      let minX = 1;
      let maxX = 0;
      let minY = 1;
      let maxY = 0;
      for (const kp of reliableList) {
        if (kp.x < minX) minX = kp.x;
        if (kp.x > maxX) maxX = kp.x;
        if (kp.y < minY) minY = kp.y;
        if (kp.y > maxY) maxY = kp.y;
      }
      kpWidth = Math.max(0, maxX - minX);
      kpHeight = Math.max(0, maxY - minY);
    }

    const spanHeight = Math.max(bbox?.height ?? 0, kpHeight);
    const spanWidth = Math.max(bbox?.width ?? 0, kpWidth);

    if (
      verticalTorso &&
      headAboveShoulders &&
      headY <= this.standingRailMaxY &&
      spanHeight >= this.standingMinHeight &&
      lowestLegY !== null &&
      legExtension >= torsoDy * 0.55 &&
      spanHeight >= spanWidth * 1.15
    ) {
      return { postureHint: 'standing', milestone: 'pull_to_stand' };
    }

    if (
      verticalTorso &&
      headAboveShoulders &&
      headY < 0.6 &&
      (lowestLegY === null || legExtension < torsoDy * 0.55)
    ) {
      return { postureHint: 'sitting', milestone: 'sitting' };
    }

    return { postureHint: 'supine_or_prone' };
  }
}

export interface MotionCentroidOptions {
  /** Minimum absolute luma delta (0..255) for a cell to count as active motion. Defaults to 18. */
  diffThreshold?: number;
  /** Minimum number of active cells required to produce a motion bounding box. Defaults to 2. */
  minActiveCells?: number;
}

/**
 * Pure cross-platform fallback that estimates a normalized motion bounding box
 * from consecutive grayscale luma grids (e.g. 32x32 motion thumbnails).
 */
export function estimateMotionCentroidFromGrid(
  prevLuma: Uint8Array | readonly number[],
  currLuma: Uint8Array | readonly number[],
  width: number,
  height: number,
  { diffThreshold = 18, minActiveCells = 2 }: MotionCentroidOptions = {},
): PoseBBox | null {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    return null;
  }
  const total = width * height;
  if (prevLuma.length < total || currLuma.length < total) {
    return null;
  }
  if (!Number.isFinite(diffThreshold) || diffThreshold < 0 || !Number.isInteger(minActiveCells) || minActiveCells < 1) {
    return null;
  }

  let activeCount = 0;
  let minCol = width;
  let maxCol = -1;
  let minRow = height;
  let maxRow = -1;

  for (let row = 0; row < height; row++) {
    const rowOffset = row * width;
    for (let col = 0; col < width; col++) {
      const idx = rowOffset + col;
      const diff = Math.abs(currLuma[idx] - prevLuma[idx]);
      if (diff >= diffThreshold) {
        activeCount++;
        if (col < minCol) minCol = col;
        if (col > maxCol) maxCol = col;
        if (row < minRow) minRow = row;
        if (row > maxRow) maxRow = row;
      }
    }
  }

  if (activeCount < minActiveCells || maxCol < minCol || maxRow < minRow) {
    return null;
  }

  const x = clamp(minCol / width, 0, 1);
  const y = clamp(minRow / height, 0, 1);
  const right = clamp((maxCol + 1) / width, 0, 1);
  const bottom = clamp((maxRow + 1) / height, 0, 1);
  const boxWidth = Math.max(0, right - x);
  const boxHeight = Math.max(0, bottom - y);
  if (boxWidth <= 0 || boxHeight <= 0) return null;

  return { x, y, width: boxWidth, height: boxHeight };
}

export interface CenterStageOptions {
  /** Minimum digital zoom factor. Clamped to [1.0, 2.5]. Defaults to 1.0. */
  minZoom?: number;
  /** Maximum digital zoom factor. Clamped to [1.0, 2.5]. Defaults to 2.5. */
  maxZoom?: number;
  /** Desired fraction of the viewport filled by the subject's larger dimension. Defaults to 0.48. */
  targetFillFraction?: number;
  /** Exponential damping time constant (ms) while actively tracking. Defaults to 500 ms. */
  trackTauMs?: number;
  /** Exponential damping time constant (ms) when gently returning to 1x. Defaults to 1200 ms. */
  returnTauMs?: number;
  /** Normalized pan deadzone radius in [-1, 1] space to prevent micro-jitter wobble. Defaults to 0.05. */
  panDeadzone?: number;
  /** Zoom deadzone delta to prevent breathing/pumping on tiny bbox fluctuations. Defaults to 0.08. */
  zoomDeadzone?: number;
  /** Step duration (ms) assumed when timestampMs is omitted. Defaults to 200 ms. */
  defaultStepMs?: number;
  /** Whether Center Stage framing is enabled. Defaults to true. */
  enabled?: boolean;
}

function isPoseObservation(input: PoseObservation | PoseBBox): input is PoseObservation {
  return 'keypoints' in input && 'timestampMs' in input;
}

function sanitizeBBox(bbox: PoseBBox | null | undefined): PoseBBox | null {
  if (!bbox) return null;
  if (![bbox.x, bbox.y, bbox.width, bbox.height].every(Number.isFinite)) return null;
  const x = clamp(bbox.x, 0, 1);
  const y = clamp(bbox.y, 0, 1);
  const right = clamp(bbox.x + bbox.width, 0, 1);
  const bottom = clamp(bbox.y + bbox.height, 0, 1);
  const width = right - x;
  const height = bottom - y;
  if (width <= 0 || height <= 0) return null;
  return { x, y, width, height };
}

/**
 * Smoothly damped 2K digital "Center Stage" pan/zoom tracker with micro-jitter deadzone
 * and gentle return-to-1x when no subject is present.
 */
export class CenterStageTracker {
  private readonly minZoom: number;
  private readonly maxZoom: number;
  private readonly targetFillFraction: number;
  private readonly trackTauMs: number;
  private readonly returnTauMs: number;
  private readonly panDeadzone: number;
  private readonly zoomDeadzone: number;
  private readonly defaultStepMs: number;

  private enabled: boolean;
  private zoom: number;
  private panX = 0;
  private panY = 0;
  private targetFound = false;
  private hasAnchor = false;
  private anchorZoom: number;
  private anchorPanX = 0;
  private anchorPanY = 0;
  private lastTimestampMs: number | null = null;

  constructor({
    minZoom = 1.0,
    maxZoom = 2.5,
    targetFillFraction = 0.48,
    trackTauMs = 500,
    returnTauMs = 1200,
    panDeadzone = 0.05,
    zoomDeadzone = 0.08,
    defaultStepMs = 200,
    enabled = true,
  }: CenterStageOptions = {}) {
    if (!Number.isFinite(minZoom) || !Number.isFinite(maxZoom) || minZoom < 1.0 || maxZoom > 2.5 || minZoom > maxZoom) {
      throw new RangeError('Center Stage zoom bounds must satisfy 1.0 <= minZoom <= maxZoom <= 2.5.');
    }
    if (!Number.isFinite(targetFillFraction) || targetFillFraction <= 0 || targetFillFraction > 1) {
      throw new RangeError('targetFillFraction must be in (0, 1].');
    }
    if (![trackTauMs, returnTauMs, defaultStepMs].every((v) => Number.isFinite(v) && v > 0)) {
      throw new RangeError('Center Stage timing parameters must be positive finite numbers.');
    }
    if (![panDeadzone, zoomDeadzone].every((v) => Number.isFinite(v) && v >= 0)) {
      throw new RangeError('Deadzone parameters must be non-negative finite numbers.');
    }

    this.minZoom = minZoom;
    this.maxZoom = maxZoom;
    this.targetFillFraction = targetFillFraction;
    this.trackTauMs = trackTauMs;
    this.returnTauMs = returnTauMs;
    this.panDeadzone = panDeadzone;
    this.zoomDeadzone = zoomDeadzone;
    this.defaultStepMs = defaultStepMs;
    this.enabled = enabled;
    this.zoom = minZoom;
    this.anchorZoom = minZoom;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.hasAnchor = false;
      this.targetFound = false;
      this.zoom = this.minZoom;
      this.panX = 0;
      this.panY = 0;
    }
  }

  update(
    input: PoseObservation | PoseBBox | null | undefined,
    timestampMs?: number,
  ): CenterStageFrame {
    const resolvedTs =
      timestampMs ??
      (input && isPoseObservation(input) ? input.timestampMs : undefined);

    if (!this.enabled) {
      if (resolvedTs !== undefined && Number.isFinite(resolvedTs)) {
        this.lastTimestampMs = resolvedTs;
      }
      return this.getFrame();
    }

    let dtMs = this.defaultStepMs;
    if (resolvedTs !== undefined && Number.isFinite(resolvedTs)) {
      if (this.lastTimestampMs !== null && resolvedTs >= this.lastTimestampMs) {
        dtMs = resolvedTs - this.lastTimestampMs;
      }
      this.lastTimestampMs = resolvedTs;
    } else if (this.lastTimestampMs !== null) {
      this.lastTimestampMs += this.defaultStepMs;
    }

    const rawBBox = input ? (isPoseObservation(input) ? input.bbox : input) : null;
    const bbox = sanitizeBBox(rawBBox);

    let desiredZoom = this.minZoom;
    let desiredPanX = 0;
    let desiredPanY = 0;
    let tauMs = this.returnTauMs;

    if (bbox) {
      this.targetFound = true;
      tauMs = this.trackTauMs;

      const cx = clamp(bbox.x + bbox.width / 2, 0, 1);
      const cy = clamp(bbox.y + bbox.height / 2, 0, 1);
      const rawPanX = clamp((cx - 0.5) * 2, -1, 1);
      const rawPanY = clamp((cy - 0.5) * 2, -1, 1);
      const span = Math.max(bbox.width, bbox.height, 0.05);
      const rawZoom = clamp(this.targetFillFraction / span, this.minZoom, this.maxZoom);

      if (!this.hasAnchor) {
        this.anchorPanX = rawPanX;
        this.anchorPanY = rawPanY;
        this.anchorZoom = rawZoom;
        this.hasAnchor = true;
      } else {
        if (Math.hypot(rawPanX - this.anchorPanX, rawPanY - this.anchorPanY) > this.panDeadzone) {
          this.anchorPanX = rawPanX;
          this.anchorPanY = rawPanY;
        }
        if (Math.abs(rawZoom - this.anchorZoom) > this.zoomDeadzone) {
          this.anchorZoom = rawZoom;
        }
      }

      desiredZoom = this.anchorZoom;
      desiredPanX = this.anchorPanX;
      desiredPanY = this.anchorPanY;
    } else {
      this.targetFound = false;
      this.hasAnchor = false;
      desiredZoom = this.minZoom;
      desiredPanX = 0;
      desiredPanY = 0;
    }

    const alpha = dtMs > 0 ? 1 - Math.exp(-dtMs / tauMs) : 0;
    this.zoom = clamp(this.zoom + (desiredZoom - this.zoom) * alpha, this.minZoom, this.maxZoom);
    this.panX = clamp(this.panX + (desiredPanX - this.panX) * alpha, -1, 1);
    this.panY = clamp(this.panY + (desiredPanY - this.panY) * alpha, -1, 1);

    if (!this.targetFound) {
      if (Math.abs(this.zoom - this.minZoom) < 1e-4) this.zoom = this.minZoom;
      if (Math.abs(this.panX) < 1e-4) this.panX = 0;
      if (Math.abs(this.panY) < 1e-4) this.panY = 0;
    }

    return this.getFrame();
  }

  getFrame(): CenterStageFrame {
    const settledAtRest =
      Math.abs(this.zoom - this.minZoom) <= 0.005 &&
      Math.abs(this.panX) <= 0.005 &&
      Math.abs(this.panY) <= 0.005;
    return {
      zoom: this.zoom,
      panX: this.panX,
      panY: this.panY,
      targetFound: this.targetFound,
      active: this.enabled && (this.targetFound || !settledAtRest),
    };
  }

  reset(): void {
    this.zoom = this.minZoom;
    this.panX = 0;
    this.panY = 0;
    this.targetFound = false;
    this.hasAnchor = false;
    this.anchorZoom = this.minZoom;
    this.anchorPanX = 0;
    this.anchorPanY = 0;
    this.lastTimestampMs = null;
  }
}

export interface RawPosePerson {
  keypoints: PoseKeypoint[];
  bbox: PoseBBox | null;
  adultPresent?: boolean;
}

export interface RawPoseFrameResult {
  ok: boolean;
  elapsedMs?: number;
  people?: RawPosePerson[];
  error?: string;
}

export interface PoseVisionRunner {
  start?(): Promise<boolean>;
  detect(request: { jpegBase64?: string; imagePath?: string }): Promise<string | RawPoseFrameResult | null>;
  dispose(): Promise<void>;
}

export interface ApplePoseRuntimeOptions {
  /** Optional injectable runner for deterministic testing or custom backends. */
  runner?: PoseVisionRunner;
  /** Override platform detection (defaults to process.platform). */
  platform?: NodeJS.Platform;
  /** Per-frame timeout in milliseconds. Defaults to 5000 ms. */
  timeoutMs?: number;
  /** Normalized bounding-box height threshold for flagging adult presence. Defaults to 0.55. */
  adultHeightThreshold?: number;
  /** Normalized bounding-box area threshold for flagging adult presence. Defaults to 0.26. */
  adultAreaThreshold?: number;
}

const execFileAsync = promisify(execFile);
const poseVisionSource = new URL('./pose-vision.swift', import.meta.url);
const defaultVisionTimeoutMs = 5000;
let cachedPoseBinary: Promise<string | undefined> | undefined;

async function buildPoseVisionBinary(): Promise<string | undefined> {
  if (process.platform !== 'darwin') return undefined;
  await execFileAsync('swiftc', ['--version'], { timeout: defaultVisionTimeoutMs });
  const hash = createHash('sha256').update(await readFile(poseVisionSource)).digest('hex');
  const cacheDir = join(tmpdir(), 'cunea-vision-pose');
  await mkdir(cacheDir, { recursive: true, mode: 0o700 });
  const binary = join(cacheDir, `${process.arch}-${hash}`);
  if (await access(binary, constants.X_OK).then(() => true, () => false)) return binary;

  const buildDir = await mkdtemp(join(cacheDir, 'build-'));
  try {
    const output = join(buildDir, 'pose');
    await execFileAsync(
      'swiftc',
      ['-O', '-warnings-as-errors', fileURLToPath(poseVisionSource), '-o', output],
      { timeout: 60_000 },
    );
    await rename(output, binary);
    return binary;
  } finally {
    await rm(buildDir, { recursive: true, force: true });
  }
}

type PoseVisionChild = ChildProcessByStdio<Writable, Readable, null>;

interface PoseDaemon {
  child: PoseVisionChild;
  exited: Promise<void>;
  reply?: (line?: string) => void;
}

function sanitizeKeypoint(value: unknown): PoseKeypoint | null {
  if (typeof value !== 'object' || value === null) return null;
  const { name, x, y, confidence } = value as Partial<PoseKeypoint>;
  if (
    typeof name !== 'string' ||
    name.length === 0 ||
    !isUnitNumber(x) ||
    !isUnitNumber(y) ||
    !isUnitNumber(confidence)
  ) {
    return null;
  }
  return { name, x, y, confidence };
}

function sanitizePerson(
  value: unknown,
  adultHeightThreshold: number,
  adultAreaThreshold: number,
): { keypoints: PoseKeypoint[]; bbox: PoseBBox | null; adultPresent: boolean } | null {
  if (typeof value !== 'object' || value === null) return null;
  const raw = value as Partial<RawPosePerson>;
  if (!Array.isArray(raw.keypoints)) return null;
  const keypoints: PoseKeypoint[] = [];
  for (const entry of raw.keypoints) {
    const clean = sanitizeKeypoint(entry);
    if (clean) keypoints.push(clean);
  }
  const bbox = sanitizeBBox(raw.bbox);
  const derivedAdult =
    bbox !== null &&
    (bbox.height >= adultHeightThreshold || bbox.width * bbox.height >= adultAreaThreshold);
  const adultPresent = raw.adultPresent === true || derivedAdult;
  return { keypoints, bbox, adultPresent };
}

function averageConfidence(keypoints: readonly PoseKeypoint[]): number {
  if (keypoints.length === 0) return 0;
  let sum = 0;
  for (const kp of keypoints) sum += kp.confidence;
  return sum / keypoints.length;
}

function parseRawPoseResponse(
  raw: string | RawPoseFrameResult | null,
  timestampMs: number,
  adultHeightThreshold: number,
  adultAreaThreshold: number,
): { observation: PoseObservation; elapsedMs: number | null } | null {
  if (raw === null) return null;

  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      return null;
    }
  }

  if (typeof parsed !== 'object' || parsed === null) return null;
  const frame = parsed as Partial<RawPoseFrameResult>;
  if (frame.ok !== true || !Array.isArray(frame.people)) return null;

  const people = frame.people
    .map((entry) => sanitizePerson(entry, adultHeightThreshold, adultAreaThreshold))
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

  const elapsedMs =
    typeof frame.elapsedMs === 'number' && Number.isFinite(frame.elapsedMs) && frame.elapsedMs >= 0
      ? frame.elapsedMs
      : null;

  if (people.length === 0) {
    return {
      elapsedMs,
      observation: {
        timestampMs,
        keypoints: [],
        bbox: null,
        adultPresent: false,
        engine: 'apple-vision',
      },
    };
  }

  const adultPresent = people.some((person) => person.adultPresent);
  const nonAdults = people.filter((person) => !person.adultPresent);
  const candidates = nonAdults.length > 0 ? nonAdults : people;
  let primary = candidates[0];
  for (let i = 1; i < candidates.length; i++) {
    const candidate = candidates[i];
    if (
      candidate.keypoints.length > primary.keypoints.length ||
      (candidate.keypoints.length === primary.keypoints.length &&
        averageConfidence(candidate.keypoints) > averageConfidence(primary.keypoints))
    ) {
      primary = candidate;
    }
  }

  return {
    elapsedMs,
    observation: {
      timestampMs,
      keypoints: primary.keypoints,
      bbox: primary.bbox,
      adultPresent,
      engine: 'apple-vision',
    },
  };
}

/**
 * Manages the compiled Apple Neural Engine `pose-vision.swift` persistent child process on macOS,
 * with injectable runner support for tests, per-frame timeout protection, and automatic no-op
 * disablement on non-macOS hosts.
 */
export class ApplePoseRuntime {
  private readonly customRunner?: PoseVisionRunner;
  private readonly platform: NodeJS.Platform;
  private readonly timeoutMs: number;
  private readonly adultHeightThreshold: number;
  private readonly adultAreaThreshold: number;

  private daemon?: PoseDaemon;
  private runnerReady = false;
  private starting?: Promise<boolean>;
  private pending: Promise<void> = Promise.resolve();
  private disposing?: Promise<void>;
  private disposed = false;
  private lastFrameElapsedMs: number | null = null;

  constructor({
    runner,
    platform = process.platform,
    timeoutMs = defaultVisionTimeoutMs,
    adultHeightThreshold = 0.55,
    adultAreaThreshold = 0.26,
  }: ApplePoseRuntimeOptions = {}) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new RangeError('timeoutMs must be a positive finite number.');
    }
    if (!isUnitNumber(adultHeightThreshold) || !isUnitNumber(adultAreaThreshold)) {
      throw new RangeError('Adult scale thresholds must be within [0, 1].');
    }
    this.customRunner = runner;
    this.platform = platform;
    this.timeoutMs = timeoutMs;
    this.adultHeightThreshold = adultHeightThreshold;
    this.adultAreaThreshold = adultAreaThreshold;
  }

  get available(): boolean {
    if (this.disposed) return false;
    if (this.customRunner) return this.runnerReady;
    return this.daemon !== undefined;
  }

  get lastElapsedMs(): number | null {
    return this.lastFrameElapsedMs;
  }

  start(): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    if (this.customRunner) {
      if (this.runnerReady) return Promise.resolve(true);
      this.starting ??= (this.customRunner.start ? this.customRunner.start() : Promise.resolve(true))
        .then((ok) => {
          this.runnerReady = ok && !this.disposed;
          return this.runnerReady;
        })
        .catch(() => {
          this.runnerReady = false;
          return false;
        })
        .finally(() => {
          this.starting = undefined;
        });
      return this.starting;
    }

    if (this.platform !== 'darwin') return Promise.resolve(false);
    if (this.daemon) return Promise.resolve(true);
    this.starting ??= this.launchDaemon()
      .catch(() => false)
      .finally(() => {
        this.starting = undefined;
      });
    return this.starting;
  }

  detect(input: Buffer | string, timestampMs = Date.now()): Promise<PoseObservation | null> {
    const requestPayload =
      typeof input === 'string'
        ? { imagePath: input }
        : { jpegBase64: input.toString('base64') };

    const result = this.pending
      .then(async (): Promise<PoseObservation | null> => {
        if (this.disposed) return null;
        if (!(await this.start()) || this.disposed) return null;

        const raw = this.customRunner
          ? await this.runWithCustomRunner(requestPayload)
          : await this.runWithDaemon(requestPayload);

        const parsed = parseRawPoseResponse(
          raw,
          timestampMs,
          this.adultHeightThreshold,
          this.adultAreaThreshold,
        );
        if (!parsed) return null;
        this.lastFrameElapsedMs = parsed.elapsedMs;
        return parsed.observation;
      })
      .catch(() => null);

    this.pending = result.then(() => undefined);
    return result;
  }

  dispose(): Promise<void> {
    this.disposed = true;
    this.runnerReady = false;
    this.disposing ??= this.shutdown();
    return this.disposing;
  }

  private async runWithCustomRunner(
    request: { jpegBase64?: string; imagePath?: string },
  ): Promise<string | RawPoseFrameResult | null> {
    const runner = this.customRunner;
    if (!runner) return null;

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeoutPromise = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), this.timeoutMs);
      });
      return await Promise.race([runner.detect(request), timeoutPromise]);
    } catch {
      return null;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async runWithDaemon(
    request: { jpegBase64?: string; imagePath?: string },
  ): Promise<string | null> {
    const daemon = this.daemon;
    if (!daemon) return null;

    const line = await new Promise<string | undefined>((resolve) => {
      const deadline = setTimeout(() => {
        this.forgetDaemon(daemon);
        daemon.child.kill('SIGKILL');
      }, this.timeoutMs);

      daemon.reply = (response) => {
        clearTimeout(deadline);
        daemon.reply = undefined;
        resolve(response);
      };

      daemon.child.stdin.write(JSON.stringify(request) + '\n');
    });

    return line ?? null;
  }

  private async launchDaemon(): Promise<boolean> {
    cachedPoseBinary ??= buildPoseVisionBinary().catch(() => undefined);
    const binary = await cachedPoseBinary;
    if (!binary || this.disposed) return false;

    const child = spawn(binary, ['--daemon'], { stdio: ['pipe', 'pipe', 'ignore'] });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const daemon: PoseDaemon = {
      child,
      exited: new Promise<void>((resolve) => child.once('close', resolve)),
    };

    lines.on('line', (line) => daemon.reply?.(line));
    child.once('close', () => {
      lines.close();
      this.forgetDaemon(daemon);
    });

    const fail = () => {
      this.forgetDaemon(daemon);
      child.kill('SIGKILL');
    };
    lines.on('error', fail);
    child.stdin.on('error', fail);

    return new Promise<boolean>((resolve) => {
      child.on('error', () => {
        this.forgetDaemon(daemon);
        resolve(false);
      });
      child.once('spawn', () => {
        this.daemon = daemon;
        resolve(!this.disposed);
      });
    });
  }

  private forgetDaemon(daemon: PoseDaemon): void {
    if (this.daemon === daemon) this.daemon = undefined;
    daemon.reply?.();
  }

  private async shutdown(): Promise<void> {
    await this.starting;
    await this.pending;
    if (this.customRunner) {
      await this.customRunner.dispose().catch(() => undefined);
      return;
    }
    const daemon = this.daemon;
    if (!daemon) return;
    const deadline = setTimeout(() => daemon.child.kill('SIGKILL'), this.timeoutMs);
    daemon.child.stdin.end();
    await daemon.exited;
    clearTimeout(deadline);
    this.daemon = undefined;
  }
}
