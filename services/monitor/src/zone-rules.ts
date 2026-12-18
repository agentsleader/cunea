import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { readPrivateJson, writePrivateJson } from './cloud-vision.ts';
import type { VisionRouter, VisionTier } from './cloud-vision.ts';

export interface ZoneRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type ZoneRuleAction =
  | 'alert'
  | 'camera_chime'
  | 'whatsapp_photo'
  | 'pause_other_cameras'
  | 'log_event';

export type ZoneRuleTriggerMode = 'motion_gated' | 'interval';

export interface ZoneRuleVerdict {
  subjectPresent: boolean;
  conditionMet: boolean;
  confidence: number;
  reason: string;
}

export interface VlmZoneRule {
  id: string;
  cameraId: string;
  name: string;
  naturalPrompt: string;
  zoneLabel: string;
  zoneRect: ZoneRect;
  evaluationPrompt: string;
  triggerMode: ZoneRuleTriggerMode;
  minConfidence: number;
  holdChecks: number;
  cooldownSeconds: number;
  action: ZoneRuleAction;
  enabled: boolean;
  providerPreference: 'auto' | 'local' | 'cloud';
  createdAt: string;
  updatedAt: string;
  lastEvaluatedAt: string | null;
  lastVerdict: ZoneRuleVerdict | null;
  triggerCount: number;
}

export interface ZoneGroundingResult {
  found: boolean;
  label: string;
  rect: ZoneRect;
  confidence: number;
  reason: string;
  tier: VisionTier;
  model: string;
}

export interface ZoneRuleEvaluationResult {
  ruleId: string;
  skippedByMotionGate: boolean;
  subjectPresent: boolean;
  conditionMet: boolean;
  shouldAlert: boolean;
  confidence: number;
  reason: string;
  consecutiveHits: number;
  croppedBytes: number;
  tier: VisionTier | null;
  model: string | null;
  latencyMs: number;
  evaluatedAt: string;
}

export interface CropJpegOptions {
  padding?: number;
  maxEdge?: number;
  timeoutMs?: number;
}

export interface GroundZoneOptions {
  preferTier?: 'auto' | 'local' | 'cloud';
  signal?: AbortSignal;
}

export interface CompileNaturalZoneRuleInput {
  cameraId: string;
  naturalPrompt: string;
  frameJpeg?: Uint8Array;
  zoneRect?: ZoneRect;
  preferTier?: 'auto' | 'local' | 'cloud';
  signal?: AbortSignal;
}

export interface EvaluateZoneRuleOptions {
  force?: boolean;
  minMotionDelta?: number;
  nowMs?: number;
  padding?: number;
  maxEdge?: number;
  signal?: AbortSignal;
}

interface StoredZoneRules {
  version: 1;
  rules: VlmZoneRule[];
}

interface RuleRuntimeState {
  lastSignature: Uint8Array | null;
  consecutiveHits: number;
  lastAlertAtMs: number | null;
}

const VALID_ACTIONS: readonly ZoneRuleAction[] = [
  'alert',
  'camera_chime',
  'whatsapp_photo',
  'pause_other_cameras',
  'log_event',
];
const VALID_TRIGGER_MODES: readonly ZoneRuleTriggerMode[] = ['motion_gated', 'interval'];
const VALID_PROVIDER_PREFS = ['auto', 'local', 'cloud'] as const;

const MAX_JPEG_BYTES = 16 * 1024 * 1024;
const DEFAULT_CROP_PADDING = 0.06;
const DEFAULT_MAX_EDGE = 1024;
const DEFAULT_FFMPEG_TIMEOUT_MS = 5_000;
const PATCH_GRID_SIZE = 16;
const PATCH_BYTE_LENGTH = PATCH_GRID_SIZE * PATCH_GRID_SIZE;
const DEFAULT_MIN_MOTION_DELTA = 0.02;
const MIN_ZONE_SPAN = 0.02;

const runtimeStateByStore = new WeakMap<ZoneRuleStore, Map<string, RuleRuntimeState>>();

function getRuntimeMap(store: ZoneRuleStore): Map<string, RuleRuntimeState> {
  let map = runtimeStateByStore.get(store);
  if (!map) {
    map = new Map<string, RuleRuntimeState>();
    runtimeStateByStore.set(store, map);
  }
  return map;
}

function getOrCreateRuntime(store: ZoneRuleStore, ruleId: string): RuleRuntimeState {
  const map = getRuntimeMap(store);
  let state = map.get(ruleId);
  if (!state) {
    state = { lastSignature: null, consecutiveHits: 0, lastAlertAtMs: null };
    map.set(ruleId, state);
  }
  return state;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function clampFinite(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return clamp(value, min, max);
}

function sanitizeText(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[\p{Cc}]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

function validateJpegBytes(jpegBytes: Uint8Array): void {
  if (!(jpegBytes instanceof Uint8Array)) {
    throw new TypeError('Frame bytes must be a Uint8Array.');
  }
  if (jpegBytes.byteLength < 4 || jpegBytes[0] !== 0xff || jpegBytes[1] !== 0xd8) {
    throw new TypeError('Input frame is not a valid JPEG (missing SOI header).');
  }
  if (jpegBytes.byteLength > MAX_JPEG_BYTES) {
    throw new RangeError(`JPEG frame exceeds maximum allowed size of ${MAX_JPEG_BYTES} bytes.`);
  }
}

export function clampZoneRect(rect: ZoneRect, padding = 0): ZoneRect {
  if (!rect || typeof rect !== 'object') {
    throw new TypeError('Zone rectangle must be an object with x, y, width, and height.');
  }
  if (
    !Number.isFinite(rect.x) ||
    !Number.isFinite(rect.y) ||
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height)
  ) {
    throw new TypeError('Zone rectangle coordinates must be finite numbers.');
  }
  if (!Number.isFinite(padding) || padding < 0 || padding > 0.5) {
    throw new RangeError('Zone padding must be a finite number between 0 and 0.5.');
  }

  const baseX = clamp(rect.x, 0, 1 - MIN_ZONE_SPAN);
  const baseY = clamp(rect.y, 0, 1 - MIN_ZONE_SPAN);
  const baseW = clamp(rect.width, MIN_ZONE_SPAN, 1 - baseX);
  const baseH = clamp(rect.height, MIN_ZONE_SPAN, 1 - baseY);

  const x = clamp(baseX - padding, 0, 1 - MIN_ZONE_SPAN);
  const y = clamp(baseY - padding, 0, 1 - MIN_ZONE_SPAN);
  const right = clamp(baseX + baseW + padding, x + MIN_ZONE_SPAN, 1);
  const bottom = clamp(baseY + baseH + padding, y + MIN_ZONE_SPAN, 1);

  return {
    x: Number(x.toFixed(6)),
    y: Number(y.toFixed(6)),
    width: Number(clamp(right - x, MIN_ZONE_SPAN, 1 - x).toFixed(6)),
    height: Number(clamp(bottom - y, MIN_ZONE_SPAN, 1 - y).toFixed(6)),
  };
}

function buildCropFilter(rect: ZoneRect): string {
  const x = rect.x.toFixed(6);
  const y = rect.y.toFixed(6);
  const w = rect.width.toFixed(6);
  const h = rect.height.toFixed(6);
  return (
    `crop=w='min(iw,max(16,round(iw*${w})))'` +
    `:h='min(ih,max(16,round(ih*${h})))'` +
    `:x='min(iw-ow,max(0,round(iw*${x})))'` +
    `:y='min(ih-oh,max(0,round(ih*${y})))'`
  );
}

function runFfmpegPipe(
  jpegBytes: Uint8Array,
  args: readonly string[],
  timeoutMs: number,
  maxOutputBytes: number,
): Promise<Buffer> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('ffmpeg', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outLength = 0;
    let settled = false;

    const finish = (error: Error | null, output?: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) rejectPromise(error);
      else resolvePromise(output!);
    };

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(new Error(`ffmpeg timed out after ${timeoutMs}ms.`));
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on('data', (chunk: Buffer) => {
      outLength += chunk.length;
      if (outLength > maxOutputBytes) {
        child.kill('SIGKILL');
        finish(new Error(`ffmpeg output exceeded ${maxOutputBytes} bytes.`));
        return;
      }
      outChunks.push(chunk);
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (errChunks.length < 16) errChunks.push(chunk);
    });

    child.on('error', (error) => {
      finish(new Error(`Failed to run ffmpeg: ${error.message}`));
    });

    child.on('close', (code) => {
      if (settled) return;
      if (code !== 0) {
        const detail = Buffer.concat(errChunks).toString('utf8').trim().slice(0, 240);
        finish(new Error(`ffmpeg exited with code ${code ?? 'unknown'}${detail ? `: ${detail}` : ''}.`));
        return;
      }
      finish(null, Buffer.concat(outChunks));
    });

    child.stdin.on('error', () => {
      /* Handled via child close/error. */
    });
    child.stdin.end(Buffer.from(jpegBytes.buffer, jpegBytes.byteOffset, jpegBytes.byteLength));
  });
}

export async function cropJpegToZone(
  jpegBytes: Uint8Array,
  rect: ZoneRect,
  options?: CropJpegOptions,
): Promise<Buffer> {
  validateJpegBytes(jpegBytes);
  const padding = options?.padding ?? DEFAULT_CROP_PADDING;
  const maxEdge = options?.maxEdge ?? DEFAULT_MAX_EDGE;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_FFMPEG_TIMEOUT_MS;

  if (!Number.isInteger(maxEdge) || maxEdge < 64 || maxEdge > 4_096) {
    throw new RangeError('maxEdge must be an integer between 64 and 4096.');
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 500 || timeoutMs > 30_000) {
    throw new RangeError('timeoutMs must be an integer between 500 and 30000.');
  }

  const padded = clampZoneRect(rect, padding);
  const filter = [
    buildCropFilter(padded),
    `scale='if(gte(iw,ih),min(${maxEdge},iw),-2)':'if(gte(iw,ih),-2,min(${maxEdge},ih))'`,
  ].join(',');

  const output = await runFfmpegPipe(
    jpegBytes,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'mjpeg',
      '-threads',
      '1',
      '-i',
      'pipe:0',
      '-filter_threads',
      '1',
      '-vf',
      filter,
      '-frames:v',
      '1',
      '-q:v',
      '3',
      '-f',
      'image2pipe',
      '-vcodec',
      'mjpeg',
      'pipe:1',
    ],
    timeoutMs,
    MAX_JPEG_BYTES,
  );

  if (output.length < 4 || output[0] !== 0xff || output[1] !== 0xd8) {
    throw new Error('ffmpeg did not produce a valid cropped JPEG.');
  }
  return output;
}

export async function computeJpegPatchSignature(
  jpegBytes: Uint8Array,
  rect: ZoneRect,
  options?: { timeoutMs?: number },
): Promise<Uint8Array> {
  validateJpegBytes(jpegBytes);
  const timeoutMs = options?.timeoutMs ?? DEFAULT_FFMPEG_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 500 || timeoutMs > 30_000) {
    throw new RangeError('timeoutMs must be an integer between 500 and 30000.');
  }

  const clamped = clampZoneRect(rect, 0);
  const filter = `${buildCropFilter(clamped)},scale=${PATCH_GRID_SIZE}:${PATCH_GRID_SIZE}:flags=area,format=gray`;

  const output = await runFfmpegPipe(
    jpegBytes,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'mjpeg',
      '-threads',
      '1',
      '-i',
      'pipe:0',
      '-filter_threads',
      '1',
      '-vf',
      filter,
      '-frames:v',
      '1',
      '-f',
      'rawvideo',
      'pipe:1',
    ],
    timeoutMs,
    PATCH_BYTE_LENGTH * 4,
  );

  if (output.length !== PATCH_BYTE_LENGTH) {
    throw new Error(`Expected ${PATCH_BYTE_LENGTH}-byte luma patch signature, got ${output.length}.`);
  }
  return new Uint8Array(output.buffer, output.byteOffset, output.byteLength);
}

export function computeSignatureDelta(a: Uint8Array, b: Uint8Array): number {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.length === 0 || a.length !== b.length) {
    throw new TypeError('Patch signatures must be non-empty Uint8Arrays of equal length.');
  }
  let totalDiff = 0;
  for (let i = 0; i < a.length; i++) {
    totalDiff += Math.abs(a[i] - b[i]);
  }
  return totalDiff / (255 * a.length);
}

function parseRectFromObject(obj: Record<string, unknown> | null): ZoneRect | null {
  if (!obj) return null;
  const nested = isPlainRecord(obj.zoneRect)
    ? obj.zoneRect
    : isPlainRecord(obj.rect)
      ? obj.rect
      : obj;

  const { x, y, width, height } = nested;
  if (
    typeof x === 'number' &&
    typeof y === 'number' &&
    typeof width === 'number' &&
    typeof height === 'number' &&
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width > 0 &&
    height > 0
  ) {
    return clampZoneRect({ x, y, width, height });
  }
  return null;
}

export async function groundZoneWithVlm(
  router: VisionRouter,
  jpegBytes: Uint8Array,
  zoneDescription: string,
  opts?: GroundZoneOptions,
): Promise<ZoneGroundingResult> {
  validateJpegBytes(jpegBytes);
  const description = sanitizeText(zoneDescription, 240);
  if (!description) {
    throw new TypeError('Zone description must be a non-empty string.');
  }

  const systemPrompt = [
    'You locate a specific region of interest in a home camera frame.',
    'Return ONLY valid JSON with keys:',
    'found (boolean), label (string), x (number 0..1), y (number 0..1),',
    'width (number 0..1), height (number 0..1), confidence (number 0..1), reason (string).',
    'Coordinates are normalized to image dimensions with (x, y) as top-left corner.',
  ].join(' ');

  const userPrompt = `Locate this zone in the image: "${description}". Return normalized [0..1] bounding box coordinates.`;

  const response = await router.callVisionJson({
    systemPrompt,
    userPrompt,
    imageJpeg: jpegBytes,
    maxTokens: 256,
    preferTier: opts?.preferTier ?? 'auto',
    signal: opts?.signal,
  });

  const parsed = response.parsed;
  const extractedRect = parseRectFromObject(parsed);
  const found = Boolean(parsed?.found) && extractedRect !== null;
  const rect = extractedRect ?? { x: 0, y: 0, width: 1, height: 1 };
  const label = sanitizeText(parsed?.label, 120) || description;
  const confidence = clampFinite(parsed?.confidence, 0, 1, found ? 0.5 : 0);
  const reason = sanitizeText(parsed?.reason, 300) || (found ? 'Located zone in frame.' : 'Zone not clearly found.');

  return {
    found,
    label,
    rect,
    confidence,
    reason,
    tier: response.tier,
    model: response.model,
  };
}

function parseAction(value: unknown): ZoneRuleAction {
  return typeof value === 'string' && VALID_ACTIONS.includes(value as ZoneRuleAction)
    ? (value as ZoneRuleAction)
    : 'alert';
}

function parseTriggerMode(value: unknown): ZoneRuleTriggerMode {
  return typeof value === 'string' && VALID_TRIGGER_MODES.includes(value as ZoneRuleTriggerMode)
    ? (value as ZoneRuleTriggerMode)
    : 'motion_gated';
}

export async function compileNaturalZoneRule(
  router: VisionRouter,
  input: CompileNaturalZoneRuleInput,
): Promise<VlmZoneRule> {
  const cameraId = sanitizeText(input?.cameraId, 128);
  const naturalPrompt = sanitizeText(input?.naturalPrompt, 1_000);
  if (!cameraId) throw new TypeError('cameraId must be a non-empty string.');
  if (!naturalPrompt) throw new TypeError('naturalPrompt must be a non-empty string.');
  if (input.frameJpeg !== undefined) {
    validateJpegBytes(input.frameJpeg);
  }

  const wantsGroundingInCompile = Boolean(input.frameJpeg && !input.zoneRect);
  const systemPrompt = [
    'You compile a natural-language home monitoring rule into a structured VLM zone rule.',
    'Return ONLY valid JSON with keys:',
    'name (short rule title),',
    'zoneLabel (short name of the physical zone to watch),',
    'evaluationPrompt (clear visual check question for a cropped photo of just that zone),',
    'action (one of: "alert", "camera_chime", "whatsapp_photo", "pause_other_cameras", "log_event"),',
    'triggerMode (one of: "motion_gated", "interval"),',
    'minConfidence (number 0.3..0.99),',
    'holdChecks (integer 1..5 consecutive positive checks before alerting),',
    'cooldownSeconds (integer 5..3600 seconds between alerts)',
    wantsGroundingInCompile
      ? ', zoneRect ({ x, y, width, height } normalized 0..1 locating the zone in the provided camera frame).'
      : '.',
  ].join(' ');

  const userPrompt = [
    `User request: "${naturalPrompt}"`,
    wantsGroundingInCompile
      ? 'Also locate the described zone in the attached camera image and include zoneRect in normalized [0..1] coordinates.'
      : 'Extract the rule fields cleanly.',
  ].join('\n');

  const response = await router.callVisionJson({
    systemPrompt,
    userPrompt,
    imageJpeg: input.frameJpeg,
    maxTokens: 512,
    preferTier: input.preferTier ?? 'auto',
    signal: input.signal,
  });

  const parsed = response.parsed ?? {};
  const name = sanitizeText(parsed.name, 120) || naturalPrompt.slice(0, 80);
  const zoneLabel = sanitizeText(parsed.zoneLabel, 120) || name;
  const evaluationPrompt =
    sanitizeText(parsed.evaluationPrompt, 800) ||
    `Inspect the cropped "${zoneLabel}" zone and determine whether this condition holds: ${naturalPrompt}`;
  const action = parseAction(parsed.action);
  const triggerMode = parseTriggerMode(parsed.triggerMode);
  const minConfidence = Number(clampFinite(parsed.minConfidence, 0.1, 1, 0.7).toFixed(3));
  const holdChecks = Math.round(clampFinite(parsed.holdChecks, 1, 10, 2));
  const cooldownSeconds = Math.round(clampFinite(parsed.cooldownSeconds, 0, 86_400, 60));

  let zoneRect: ZoneRect;
  if (input.zoneRect) {
    zoneRect = clampZoneRect(input.zoneRect);
  } else {
    const inlineRect = parseRectFromObject(parsed);
    if (inlineRect) {
      zoneRect = inlineRect;
    } else if (input.frameJpeg) {
      const grounded = await groundZoneWithVlm(router, input.frameJpeg, zoneLabel, {
        preferTier: input.preferTier,
        signal: input.signal,
      });
      zoneRect = grounded.rect;
    } else {
      zoneRect = { x: 0, y: 0, width: 1, height: 1 };
    }
  }

  const nowIso = new Date().toISOString();
  return {
    id: randomUUID(),
    cameraId,
    name,
    naturalPrompt,
    zoneLabel,
    zoneRect,
    evaluationPrompt,
    triggerMode,
    minConfidence,
    holdChecks,
    cooldownSeconds,
    action,
    enabled: true,
    providerPreference: input.preferTier ?? 'auto',
    createdAt: nowIso,
    updatedAt: nowIso,
    lastEvaluatedAt: null,
    lastVerdict: null,
    triggerCount: 0,
  };
}

function validateVerdict(value: unknown): ZoneRuleVerdict | null {
  if (value === null || value === undefined) return null;
  if (!isPlainRecord(value)) throw new TypeError('Zone rule verdict must be an object or null.');
  return {
    subjectPresent: Boolean(value.subjectPresent),
    conditionMet: Boolean(value.conditionMet),
    confidence: clampFinite(value.confidence, 0, 1, 0),
    reason: sanitizeText(value.reason, 400),
  };
}

function validateRule(raw: unknown): VlmZoneRule {
  if (!isPlainRecord(raw)) throw new TypeError('Zone rule must be an object.');
  const id = sanitizeText(raw.id, 128);
  const cameraId = sanitizeText(raw.cameraId, 128);
  const name = sanitizeText(raw.name, 120);
  const naturalPrompt = sanitizeText(raw.naturalPrompt, 1_000);
  const zoneLabel = sanitizeText(raw.zoneLabel, 120);
  const evaluationPrompt = sanitizeText(raw.evaluationPrompt, 1_000);

  if (!id || !cameraId || !name || !naturalPrompt || !zoneLabel || !evaluationPrompt) {
    throw new TypeError('Zone rule is missing required text fields.');
  }
  if (!isPlainRecord(raw.zoneRect)) {
    throw new TypeError('Zone rule requires a valid zoneRect.');
  }
  const zoneRect = clampZoneRect(raw.zoneRect as unknown as ZoneRect);

  if (typeof raw.triggerMode !== 'string' || !VALID_TRIGGER_MODES.includes(raw.triggerMode as ZoneRuleTriggerMode)) {
    throw new TypeError('Zone rule triggerMode must be motion_gated or interval.');
  }
  if (typeof raw.action !== 'string' || !VALID_ACTIONS.includes(raw.action as ZoneRuleAction)) {
    throw new TypeError('Zone rule action is unsupported.');
  }
  if (
    typeof raw.providerPreference !== 'string' ||
    !VALID_PROVIDER_PREFS.includes(raw.providerPreference as (typeof VALID_PROVIDER_PREFS)[number])
  ) {
    throw new TypeError('Zone rule providerPreference must be auto, local, or cloud.');
  }

  const minConfidence = clampFinite(raw.minConfidence, 0, 1, -1);
  if (minConfidence < 0) throw new RangeError('Zone rule minConfidence must be between 0 and 1.');
  if (typeof raw.holdChecks !== 'number' || !Number.isInteger(raw.holdChecks) || raw.holdChecks < 1 || raw.holdChecks > 100) {
    throw new RangeError('Zone rule holdChecks must be an integer between 1 and 100.');
  }
  if (
    typeof raw.cooldownSeconds !== 'number' ||
    !Number.isFinite(raw.cooldownSeconds) ||
    raw.cooldownSeconds < 0 ||
    raw.cooldownSeconds > 86_400
  ) {
    throw new RangeError('Zone rule cooldownSeconds must be between 0 and 86400.');
  }
  if (typeof raw.enabled !== 'boolean') {
    throw new TypeError('Zone rule enabled must be a boolean.');
  }
  if (typeof raw.createdAt !== 'string' || !Number.isFinite(Date.parse(raw.createdAt))) {
    throw new TypeError('Zone rule createdAt must be a valid ISO timestamp.');
  }
  if (typeof raw.updatedAt !== 'string' || !Number.isFinite(Date.parse(raw.updatedAt))) {
    throw new TypeError('Zone rule updatedAt must be a valid ISO timestamp.');
  }
  const lastEvaluatedAt =
    raw.lastEvaluatedAt === null || raw.lastEvaluatedAt === undefined
      ? null
      : typeof raw.lastEvaluatedAt === 'string' && Number.isFinite(Date.parse(raw.lastEvaluatedAt))
        ? raw.lastEvaluatedAt
        : null;
  const triggerCount =
    typeof raw.triggerCount === 'number' && Number.isInteger(raw.triggerCount) && raw.triggerCount >= 0
      ? raw.triggerCount
      : 0;

  return {
    id,
    cameraId,
    name,
    naturalPrompt,
    zoneLabel,
    zoneRect,
    evaluationPrompt,
    triggerMode: raw.triggerMode as ZoneRuleTriggerMode,
    minConfidence,
    holdChecks: raw.holdChecks,
    cooldownSeconds: raw.cooldownSeconds,
    action: raw.action as ZoneRuleAction,
    enabled: raw.enabled,
    providerPreference: raw.providerPreference as 'auto' | 'local' | 'cloud',
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    lastEvaluatedAt,
    lastVerdict: validateVerdict(raw.lastVerdict),
    triggerCount,
  };
}

function cloneRule(rule: VlmZoneRule): VlmZoneRule {
  return {
    ...rule,
    zoneRect: { ...rule.zoneRect },
    lastVerdict: rule.lastVerdict ? { ...rule.lastVerdict } : null,
  };
}

function rectsEqual(a: ZoneRect, b: ZoneRect): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

export class ZoneRuleStore {
  readonly #filePath: string;
  #rules: Map<string, VlmZoneRule>;

  private constructor(filePath: string, rules: Map<string, VlmZoneRule>) {
    this.#filePath = filePath;
    this.#rules = rules;
  }

  static open(dataDir: string): ZoneRuleStore {
    const filePath = join(resolve(dataDir), 'zone-rules.json');
    const raw = readPrivateJson(filePath);
    const rules = new Map<string, VlmZoneRule>();
    if (raw !== undefined) {
      if (!isPlainRecord(raw) || raw.version !== 1 || !Array.isArray(raw.rules)) {
        throw new Error('Invalid saved zone rules store.');
      }
      for (const entry of raw.rules) {
        const rule = validateRule(entry);
        rules.set(rule.id, rule);
      }
    }
    return new ZoneRuleStore(filePath, rules);
  }

  listRules(cameraId?: string): VlmZoneRule[] {
    const out: VlmZoneRule[] = [];
    for (const rule of this.#rules.values()) {
      if (cameraId !== undefined && rule.cameraId !== cameraId) continue;
      out.push(cloneRule(rule));
    }
    return out;
  }

  getRule(id: string): VlmZoneRule | undefined {
    const found = this.#rules.get(id);
    return found ? cloneRule(found) : undefined;
  }

  saveRule(rule: VlmZoneRule): VlmZoneRule {
    const validated = validateRule(rule);
    const prev = this.#rules.get(validated.id);
    const nextMap = new Map(this.#rules);
    nextMap.set(validated.id, validated);
    this.#persist(nextMap);
    if (prev && !rectsEqual(prev.zoneRect, validated.zoneRect)) {
      getRuntimeMap(this).delete(validated.id);
    }
    return cloneRule(validated);
  }

  updateRule(id: string, patch: Partial<Omit<VlmZoneRule, 'id' | 'createdAt'>>): VlmZoneRule {
    const existing = this.#rules.get(id);
    if (!existing) {
      throw new Error(`Zone rule "${id}" not found.`);
    }
    if (!isPlainRecord(patch)) {
      throw new TypeError('Zone rule patch must be an object.');
    }
    const merged = validateRule({
      ...existing,
      ...patch,
      id: existing.id,
      createdAt: existing.createdAt,
      updatedAt: new Date().toISOString(),
    });
    const nextMap = new Map(this.#rules);
    nextMap.set(id, merged);
    this.#persist(nextMap);
    if (!rectsEqual(existing.zoneRect, merged.zoneRect)) {
      getRuntimeMap(this).delete(id);
    }
    return cloneRule(merged);
  }

  deleteRule(id: string): boolean {
    if (!this.#rules.has(id)) return false;
    const nextMap = new Map(this.#rules);
    nextMap.delete(id);
    this.#persist(nextMap);
    getRuntimeMap(this).delete(id);
    return true;
  }

  recordVerdict(id: string, verdict: ZoneRuleVerdict, alerted: boolean, nowMs = Date.now()): VlmZoneRule {
    const existing = this.#rules.get(id);
    if (!existing) {
      throw new Error(`Zone rule "${id}" not found.`);
    }
    const iso = new Date(nowMs).toISOString();
    const cleanedVerdict = validateVerdict(verdict);
    const updated: VlmZoneRule = {
      ...existing,
      updatedAt: iso,
      lastEvaluatedAt: iso,
      lastVerdict: cleanedVerdict,
      triggerCount: existing.triggerCount + (alerted ? 1 : 0),
    };
    const nextMap = new Map(this.#rules);
    nextMap.set(id, updated);
    this.#persist(nextMap);
    return cloneRule(updated);
  }

  #persist(nextRules: Map<string, VlmZoneRule>): void {
    const payload: StoredZoneRules = {
      version: 1,
      rules: Array.from(nextRules.values()),
    };
    writePrivateJson(this.#filePath, payload);
    this.#rules = nextRules;
  }
}

export async function evaluateZoneRule(
  router: VisionRouter,
  store: ZoneRuleStore,
  ruleId: string,
  fullFrameJpeg: Uint8Array,
  opts?: EvaluateZoneRuleOptions,
): Promise<ZoneRuleEvaluationResult> {
  validateJpegBytes(fullFrameJpeg);
  const rule = store.getRule(ruleId);
  if (!rule) {
    throw new Error(`Zone rule "${ruleId}" not found.`);
  }

  const nowMs = opts?.nowMs ?? Date.now();
  const evaluatedAt = new Date(nowMs).toISOString();
  const startedMs = Date.now();
  const minMotionDelta = opts?.minMotionDelta ?? DEFAULT_MIN_MOTION_DELTA;
  if (!Number.isFinite(minMotionDelta) || minMotionDelta < 0 || minMotionDelta > 1) {
    throw new RangeError('minMotionDelta must be between 0 and 1.');
  }

  const runtime = getOrCreateRuntime(store, rule.id);

  if (!rule.enabled && !opts?.force) {
    return {
      ruleId: rule.id,
      skippedByMotionGate: false,
      subjectPresent: false,
      conditionMet: false,
      shouldAlert: false,
      confidence: 0,
      reason: 'Rule is disabled.',
      consecutiveHits: runtime.consecutiveHits,
      croppedBytes: 0,
      tier: null,
      model: null,
      latencyMs: 0,
      evaluatedAt,
    };
  }

  if (rule.triggerMode === 'motion_gated') {
    const signature = await computeJpegPatchSignature(fullFrameJpeg, rule.zoneRect);
    if (!opts?.force && runtime.lastSignature !== null) {
      const delta = computeSignatureDelta(runtime.lastSignature, signature);
      if (delta < minMotionDelta) {
        return {
          ruleId: rule.id,
          skippedByMotionGate: true,
          subjectPresent: rule.lastVerdict?.subjectPresent ?? false,
          conditionMet: false,
          shouldAlert: false,
          confidence: 0,
          reason: `Skipped by zone motion gate (delta ${delta.toFixed(4)} < ${minMotionDelta}).`,
          consecutiveHits: runtime.consecutiveHits,
          croppedBytes: 0,
          tier: null,
          model: null,
          latencyMs: Math.max(0, Date.now() - startedMs),
          evaluatedAt,
        };
      }
    }
    runtime.lastSignature = signature;
  }

  const cropped = await cropJpegToZone(fullFrameJpeg, rule.zoneRect, {
    padding: opts?.padding,
    maxEdge: opts?.maxEdge,
  });

  const systemPrompt = [
    'You evaluate a single safety/monitoring rule on a cropped home camera zone.',
    'Analyze ONLY what is visibly present in the cropped image.',
    'Return ONLY valid JSON with keys:',
    'subjectPresent (boolean: whether the relevant subject/person/baby/object is present in this zone),',
    'conditionMet (boolean: whether the alert/rule condition is actively occurring),',
    'confidence (number 0..1),',
    'reason (concise 1-sentence visual explanation).',
  ].join(' ');

  const userPrompt = [
    `Zone: ${rule.zoneLabel}`,
    `Check: ${rule.evaluationPrompt}`,
    'Return strict JSON with subjectPresent, conditionMet, confidence, and reason.',
  ].join('\n');

  const response = await router.callVisionJson({
    systemPrompt,
    userPrompt,
    imageJpeg: cropped,
    maxTokens: 256,
    preferTier: rule.providerPreference,
    signal: opts?.signal,
  });

  const parsed = response.parsed ?? {};
  const subjectPresent = Boolean(parsed.subjectPresent);
  const conditionMet = Boolean(parsed.conditionMet);
  const confidence = clampFinite(parsed.confidence, 0, 1, 0);
  const reason = sanitizeText(parsed.reason, 400) || 'No visual explanation returned.';

  const qualifies = conditionMet && confidence >= rule.minConfidence;
  const consecutiveHits = qualifies ? runtime.consecutiveHits + 1 : 0;
  runtime.consecutiveHits = consecutiveHits;

  const inCooldown =
    runtime.lastAlertAtMs !== null && nowMs - runtime.lastAlertAtMs < rule.cooldownSeconds * 1_000;
  const shouldAlert = qualifies && consecutiveHits >= rule.holdChecks && !inCooldown;
  if (shouldAlert) {
    runtime.lastAlertAtMs = nowMs;
  }

  store.recordVerdict(rule.id, { subjectPresent, conditionMet, confidence, reason }, shouldAlert, nowMs);

  return {
    ruleId: rule.id,
    skippedByMotionGate: false,
    subjectPresent,
    conditionMet,
    shouldAlert,
    confidence,
    reason,
    consecutiveHits,
    croppedBytes: cropped.byteLength,
    tier: response.tier,
    model: response.model,
    latencyMs: response.latencyMs,
    evaluatedAt,
  };
}
