import type { GestureCatalog, GestureEventSummary } from '@cunea/shared';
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
import type { CribRoi } from './motion.ts';

/** Normalized image coordinates with a top-left origin. */
export type HandPoint = { x: number; y: number; confidence?: number };

/** MediaPipe Hands order, also used by the Vision helper. */
export type HandLandmarks = readonly [
  wrist: HandPoint,
  thumbCmc: HandPoint, thumbMcp: HandPoint, thumbIp: HandPoint, thumbTip: HandPoint,
  indexMcp: HandPoint, indexPip: HandPoint, indexDip: HandPoint, indexTip: HandPoint,
  middleMcp: HandPoint, middlePip: HandPoint, middleDip: HandPoint, middleTip: HandPoint,
  ringMcp: HandPoint, ringPip: HandPoint, ringDip: HandPoint, ringTip: HandPoint,
  pinkyMcp: HandPoint, pinkyPip: HandPoint, pinkyDip: HandPoint, pinkyTip: HandPoint,
];

export interface HandDetection {
  landmarks: HandLandmarks;
  boundingBox: CribRoi;
  handedness?: 'left' | 'right' | 'unknown';
}

export type ParentGesture = GestureEventSummary['gesture'];
type StaticGesture = Exclude<ParentGesture, 'wave'>;

export const GESTURE_CATALOG = {
  open_palm: {
    icon: '✋', action: 'toggle_privacy', label: 'Privacy / Pause Alerts',
    description: 'Hold your open palm still with all fingers extended.',
  },
  thumbs_up: {
    icon: '👍', action: 'acknowledge_alert', label: "I've Got It — Dismiss Alert & Log Check-In",
    description: 'Point your thumb up and curl your other fingers.',
  },
  peace: {
    icon: '✌️', action: 'take_photo', label: 'Snap Full-Res Photo',
    description: 'Extend your index and middle fingers in a V.',
  },
  shush: {
    icon: '☝️', action: 'toggle_soothe', label: 'Toggle White Noise / Shush',
    description: 'Point your index finger up and curl your other fingers.',
  },
  wave: {
    icon: '👋', action: 'toggle_nightlight', label: 'Toggle Soft Nightlight 2 min',
    description: 'Wave your open palm from side to side, changing direction twice.',
  },
} as const satisfies GestureCatalog;

export interface GestureTriggerEvent extends GestureEventSummary {
  frameMs: number;
  confidence: number;
}

function normalized(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= 1;
}

function isHandPoint(value: unknown): value is HandPoint {
  if (typeof value !== 'object' || value === null) return false;
  const { x, y, confidence } = value as Partial<HandPoint>;
  return normalized(x) && normalized(y) && (confidence === undefined || normalized(confidence));
}

function hasLandmarks(value: unknown): value is HandLandmarks {
  if (!Array.isArray(value) || value.length !== 21) return false;
  for (const point of value) if (!isHandPoint(point)) return false;
  return true;
}

function validBox(box: CribRoi): boolean {
  return normalized(box.x) && normalized(box.y) && box.w > 0 && box.h > 0 &&
    box.x + box.w <= 1 + Number.EPSILON && box.y + box.h <= 1 + Number.EPSILON;
}

function distance(a: HandPoint, b: HandPoint): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function jointCosine(a: HandPoint, joint: HandPoint, b: HandPoint): number {
  return ((joint.x - a.x) * (b.x - joint.x) + (joint.y - a.y) * (b.y - joint.y)) /
    (distance(a, joint) * distance(joint, b));
}

type FingerState = 'extended' | 'curled' | 'unclear';

function fingerState(wrist: HandPoint, mcp: HandPoint, pip: HandPoint, dip: HandPoint, tip: HandPoint): FingerState {
  const length = distance(mcp, pip) + distance(pip, dip) + distance(dip, tip);
  const reach = distance(mcp, tip) / length;
  const pipAngle = jointCosine(mcp, pip, dip);
  const dipAngle = jointCosine(pip, dip, tip);
  if (!Number.isFinite(pipAngle) || !Number.isFinite(dipAngle)) return 'unclear';
  if (reach <= 0.73 || pipAngle <= 0.15 || dipAngle <= 0) return 'curled';
  if (reach >= 0.87 && pipAngle >= 0.55 && dipAngle >= 0.4 &&
      distance(wrist, tip) - distance(wrist, pip) >= 0.2 * length) return 'extended';
  return 'unclear';
}

function pointsUp(base: HandPoint, tip: HandPoint): boolean {
  return tip.y < base.y && base.y - tip.y >= 0.65 * distance(base, tip);
}

function landmarkConfidence(landmarks: HandLandmarks): number {
  return Math.min(...landmarks.map(({ confidence }) => confidence ?? 1));
}

function classifyLandmarks(p: HandLandmarks): StaticGesture | null {
  if (landmarkConfidence(p) < 0.25) return null;
  const wrist = p[0];
  const palmWidth = distance(p[5], p[17]);
  if (palmWidth === 0 || distance(wrist, p[9]) === 0) return null;

  const index = fingerState(wrist, p[5], p[6], p[7], p[8]);
  const middle = fingerState(wrist, p[9], p[10], p[11], p[12]);
  const ring = fingerState(wrist, p[13], p[14], p[15], p[16]);
  const pinky = fingerState(wrist, p[17], p[18], p[19], p[20]);

  const thumbAngle = jointCosine(p[2], p[3], p[4]);
  if (!Number.isFinite(thumbAngle)) return null;
  const thumbExtended = thumbAngle >= 0.45 && distance(wrist, p[4]) > 1.15 * distance(wrist, p[2]);
  const thumbSpread = distance(p[4], p[5]) >= 0.45 * palmWidth;
  const ringAndPinkyCurled = ring === 'curled' && pinky === 'curled';

  if (index === 'extended' && middle === 'extended' && ring === 'extended' && pinky === 'extended' &&
      thumbExtended && thumbSpread) return 'open_palm';
  if (!ringAndPinkyCurled) return null;
  if (index === 'curled' && middle === 'curled' && thumbExtended && pointsUp(p[2], p[4])) return 'thumbs_up';
  if (thumbExtended && thumbSpread) return null;
  if (index === 'extended' && middle === 'extended' && distance(p[8], p[12]) >= 0.24 * palmWidth) return 'peace';
  if (index === 'extended' && middle === 'curled' && pointsUp(p[5], p[8])) return 'shush';
  return null;
}

export function classifyHandPose(hand: HandDetection): StaticGesture | null {
  return hasLandmarks(hand.landmarks) ? classifyLandmarks(hand.landmarks) : null;
}

export interface GestureEngineOptions {
  minHandSize?: number;
  cribRoi?: CribRoi;
  /** Defaults to true when a crib ROI is supplied. The size guard always applies. */
  ignoreInsideCribRoi?: boolean;
  holdMs?: number;
  maxGapMs?: number;
  cooldownMs?: number;
}

interface PalmSample { x: number; frameMs: number }
interface Hold {
  gesture: StaticGesture;
  wrist: HandPoint;
  handedness: HandDetection['handedness'];
  startedAt: number;
  lastSeen: number;
  missed: boolean;
  consumed: boolean;
  palm: { quietSince: number; minX: number; maxX: number; recent: PalmSample[] };
}

const WAVE_DISTANCE = 0.04;
const WAVE_WINDOW_MS = 1800;

function waveConfirmed(samples: PalmSample[]): boolean {
  // Two reversals need three significant moves from at least four samples.
  if (samples.length < 4) return false;
  const firstX = samples[0].x;
  let low = firstX, high = firstX, extreme = firstX;
  let direction = 0;
  let reversals = 0;
  for (const { x } of samples) {
    if (direction === 0) {
      if (x - low >= WAVE_DISTANCE - Number.EPSILON) direction = 1;
      else if (high - x >= WAVE_DISTANCE - Number.EPSILON) direction = -1;
      low = Math.min(low, x);
      high = Math.max(high, x);
      extreme = x;
      continue;
    }
    const delta = x - extreme;
    if (direction * delta > 0) {
      extreme = x;
    } else if (Math.abs(delta) >= WAVE_DISTANCE - Number.EPSILON) {
      if (++reversals === 2) return true;
      direction = -direction;
      extreme = x;
    }
  }
  return false;
}

function isInside(box: CribRoi, roi: CribRoi): boolean {
  return box.x >= roi.x && box.y >= roi.y &&
    box.x + box.w <= roi.x + roi.w + Number.EPSILON && box.y + box.h <= roi.y + roi.h + Number.EPSILON;
}

function matchingDistance(hold: Hold, hand: HandDetection): number {
  const previous = hold.handedness;
  const current = hand.handedness;
  if (previous && previous !== 'unknown' && current && current !== 'unknown' && previous !== current) {
    return Infinity;
  }
  const wrist = hand.landmarks[0];
  if (Math.abs(wrist.x - hold.wrist.x) > 0.3 ||
      Math.abs(wrist.y - hold.wrist.y) > Math.max(0.1, hand.boundingBox.h / 2)) return Infinity;
  return distance(hold.wrist, wrist);
}

/** Tracks one parent gesture per stream. All state transitions use the supplied frame times. */
export class GestureEngine {
  private readonly options: Required<Omit<GestureEngineOptions, 'cribRoi'>>;
  private readonly cribRoi?: CribRoi;
  private readonly lastTrigger = new Map<ParentGesture, number>();
  private lastFrameMs = -Infinity;
  private hold?: Hold;

  constructor({
    minHandSize = 0.08, cribRoi, ignoreInsideCribRoi = true,
    holdMs = 1200, maxGapMs = 600, cooldownMs = 5000,
  }: GestureEngineOptions = {}) {
    if (!normalized(minHandSize) || (cribRoi && !validBox(cribRoi)) ||
        ![holdMs, maxGapMs, cooldownMs].every((ms) => Number.isFinite(ms) && ms >= 0)) {
      throw new RangeError('Gesture options require normalized geometry and non-negative durations.');
    }
    this.options = { minHandSize, ignoreInsideCribRoi, holdMs, maxGapMs, cooldownMs };
    this.cribRoi = cribRoi && { ...cribRoi };
  }

  /** Pass the Unix capture time as detectedAtMs when frameMs is stream-relative. */
  update(hands: readonly HandDetection[], frameMs: number, detectedAtMs = frameMs): GestureTriggerEvent | null {
    if (!Number.isFinite(frameMs) || frameMs <= this.lastFrameMs || !Number.isFinite(detectedAtMs) ||
        Math.abs(detectedAtMs) > 8.64e15) return null;
    this.lastFrameMs = frameMs;

    const { minHandSize, ignoreInsideCribRoi, holdMs, maxGapMs, cooldownMs } = this.options;
    if (this.hold && frameMs - this.hold.lastSeen > maxGapMs) this.hold = undefined;
    const eligible = hands.filter(({ boundingBox: box, landmarks }) =>
      validBox(box) && box.h >= minHandSize && hasLandmarks(landmarks) &&
      !(ignoreInsideCribRoi && this.cribRoi && isInside(box, this.cribRoi)));
    if (eligible.length === 0) {
      if (this.hold?.missed) this.hold = undefined;
      else if (this.hold) this.hold.missed = true;
      return null;
    }

    const previous = this.hold;
    let matched: { hand: HandDetection; gesture: StaticGesture | null } | undefined;
    let nearest = Infinity;
    let largest: typeof matched;
    for (const hand of eligible) {
      const gesture = classifyLandmarks(hand.landmarks);
      const separation = previous ? matchingDistance(previous, hand) : Infinity;
      if (separation < nearest) {
        matched = { hand, gesture };
        nearest = separation;
      }
      if (gesture && (!largest || hand.boundingBox.h > largest.hand.boundingBox.h)) largest = { hand, gesture };
    }
    const candidate = matched ?? largest;
    if (!candidate?.gesture) {
      this.hold = undefined;
      return null;
    }

    const { hand, gesture: pose } = candidate;
    const { x, y } = hand.landmarks[0];
    const sample = { x, frameMs };
    if (!matched || previous?.gesture !== pose) {
      this.hold = {
        gesture: pose, wrist: { x, y }, handedness: hand.handedness,
        startedAt: frameMs, lastSeen: frameMs, missed: false, consumed: false,
        palm: { quietSince: frameMs, minX: x, maxX: x, recent: [sample] },
      };
      return null;
    }
    const hold = previous;
    hold.wrist = { x, y };
    if (hand.handedness && hand.handedness !== 'unknown') hold.handedness = hand.handedness;
    hold.lastSeen = frameMs;
    hold.missed = false;
    if (hold.consumed) return null;

    let gesture: ParentGesture = pose;
    if (pose === 'open_palm') {
      const palm = hold.palm;
      palm.recent = palm.recent.filter((prior) => frameMs - prior.frameMs <= WAVE_WINDOW_MS);
      palm.recent.push(sample);
      palm.minX = Math.min(palm.minX, x);
      palm.maxX = Math.max(palm.maxX, x);
      if (palm.maxX - palm.minX >= WAVE_DISTANCE - Number.EPSILON) {
        palm.quietSince = frameMs;
        palm.minX = x;
        palm.maxX = x;
      }
      if (waveConfirmed(palm.recent)) gesture = 'wave';
      else if (frameMs - palm.quietSince < holdMs) return null;
    } else if (frameMs - hold.startedAt < holdMs) {
      return null;
    }

    // Consume the hold even in cooldown, and keep a confirmed wave from falling back to privacy.
    hold.consumed = true;
    if (frameMs - (this.lastTrigger.get(gesture) ?? -Infinity) < cooldownMs) return null;
    this.lastTrigger.set(gesture, frameMs);
    return {
      id: `${gesture}:${detectedAtMs}:${frameMs}`, gesture,
      action: GESTURE_CATALOG[gesture].action, label: GESTURE_CATALOG[gesture].label,
      detectedAt: new Date(detectedAtMs).toISOString(), frameMs,
      confidence: landmarkConfidence(hand.landmarks),
    };
  }
}

const execFileAsync = promisify(execFile);
const visionSource = new URL('./gestures-vision.swift', import.meta.url);
const visionTimeoutMs = 5000;
let cachedVisionBinary: Promise<string | undefined> | undefined;

async function buildVisionBinary(): Promise<string | undefined> {
  if (process.platform !== 'darwin') return undefined;
  await execFileAsync('swiftc', ['--version'], { timeout: visionTimeoutMs });
  const hash = createHash('sha256').update(await readFile(visionSource)).digest('hex');
  const cache = join(tmpdir(), 'cunea-vision-hands');
  await mkdir(cache, { recursive: true, mode: 0o700 });
  const binary = join(cache, `${process.arch}-${hash}`);
  if (await access(binary, constants.X_OK).then(() => true, () => false)) return binary;

  const build = await mkdtemp(join(cache, 'build-'));
  try {
    const output = join(build, 'hands');
    await execFileAsync('swiftc', ['-O', '-warnings-as-errors', fileURLToPath(visionSource), '-o', output],
      { timeout: 60_000 });
    await rename(output, binary);
    return binary;
  } finally {
    await rm(build, { recursive: true, force: true });
  }
}

type VisionChild = ChildProcessByStdio<Writable, Readable, null>;
interface VisionDaemon {
  child: VisionChild;
  exited: Promise<void>;
  reply?: (line?: string) => void;
}

function isVisionHand(value: unknown): value is HandDetection {
  if (typeof value !== 'object' || value === null) return false;
  const { landmarks, boundingBox: box, handedness } = value as Partial<HandDetection>;
  return hasLandmarks(landmarks) && !!box && validBox(box) &&
    (handedness === undefined || handedness === 'left' || handedness === 'right' || handedness === 'unknown');
}

/** Compiles on first use and shares one persistent Vision process across detections. */
export class AppleVisionHandDetector {
  private daemon?: VisionDaemon;
  private starting?: Promise<boolean>;
  private pending = Promise.resolve();
  private closing?: Promise<void>;
  private closed = false;

  /** True once start() or detect() has successfully launched the helper. */
  get available(): boolean {
    return !this.closed && this.daemon !== undefined;
  }

  start(): Promise<boolean> {
    if (this.closed) return Promise.resolve(false);
    if (this.daemon) return Promise.resolve(true);
    this.starting ??= this.launch().catch(() => false).finally(() => { this.starting = undefined; });
    return this.starting;
  }

  detect(jpeg: Buffer): Promise<HandDetection[]> {
    const result = this.pending.then(async () => {
      if (!await this.start() || this.closed || !this.daemon) return [];
      const daemon = this.daemon;
      const line = await new Promise<string | undefined>((resolve) => {
        const deadline = setTimeout(() => {
          this.forget(daemon);
          daemon.child.kill('SIGKILL');
        }, visionTimeoutMs);
        daemon.reply = (response) => {
          clearTimeout(deadline);
          daemon.reply = undefined;
          resolve(response);
        };
        daemon.child.stdin.write(JSON.stringify({ jpegBase64: jpeg.toString('base64') }) + '\n');
      });
      if (!line) return [];
      const { hands } = JSON.parse(line) as { hands?: unknown };
      return Array.isArray(hands) ? hands.filter(isVisionHand) : [];
    }).catch(() => []);
    this.pending = result.then(() => undefined);
    return result;
  }

  /** Closes stdin so the daemon exits cleanly after its last in-flight frame. */
  close(): Promise<void> {
    this.closed = true;
    this.closing ??= this.shutdown();
    return this.closing;
  }

  private async launch(): Promise<boolean> {
    cachedVisionBinary ??= buildVisionBinary().catch(() => undefined);
    const binary = await cachedVisionBinary;
    if (!binary || this.closed) return false;

    const child = spawn(binary, ['--daemon'], { stdio: ['pipe', 'pipe', 'ignore'] });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const daemon: VisionDaemon = {
      child,
      exited: new Promise<void>((resolve) => child.once('close', resolve)),
    };
    lines.on('line', (line) => daemon.reply?.(line));
    child.once('close', () => {
      lines.close();
      this.forget(daemon);
    });
    const fail = () => {
      this.forget(daemon);
      child.kill('SIGKILL');
    };
    lines.on('error', fail);
    child.stdin.on('error', fail);
    return new Promise<boolean>((resolve) => {
      child.on('error', () => {
        this.forget(daemon);
        resolve(false);
      });
      child.once('spawn', () => {
        this.daemon = daemon;
        resolve(!this.closed);
      });
    });
  }

  private forget(daemon: VisionDaemon): void {
    if (this.daemon === daemon) this.daemon = undefined;
    daemon.reply?.();
  }

  private async shutdown(): Promise<void> {
    await this.starting;
    await this.pending;
    const daemon = this.daemon;
    if (!daemon) return;
    const deadline = setTimeout(() => daemon.child.kill('SIGKILL'), visionTimeoutMs);
    daemon.child.stdin.end();
    await daemon.exited;
    clearTimeout(deadline);
  }
}
