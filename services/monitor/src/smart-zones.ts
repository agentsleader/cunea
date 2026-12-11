import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export interface ZonePoint {
  x: number;
  y: number;
}

export type SmartZoneKind = 'keep_in' | 'keep_out' | 'doorway';

export interface SmartZone {
  id: string;
  cameraId: string;
  name: string;
  kind: SmartZoneKind;
  points: ZonePoint[];
  enabled: boolean;
  cooldownSeconds: number;
}

export type SmartZoneInput = Omit<SmartZone, 'id'> & { id?: string };

export type SmartZoneAlertEvent =
  | 'exited_keep_in'
  | 'entered_keep_out'
  | 'doorway_entered'
  | 'doorway_exited';

export interface SmartZoneAlert {
  id: string;
  zoneId: string;
  zoneName: string;
  kind: SmartZoneKind;
  event: SmartZoneAlertEvent;
  message: string;
  autoPauseAlerts: boolean;
  dwellSeconds?: number;
  recordedAt: string;
}

export interface EvaluatePointOptions {
  isAdult?: boolean;
  nowMs?: number;
}

export interface PolygonValidationResult {
  valid: boolean;
  reason?: string;
  area: number;
}

export interface SmartZoneEngineOptions {
  dataDir?: string;
}

interface ZoneRuntimeState {
  wasInside: boolean;
  doorwayEnteredAtMs: number | null;
  lastAlertAtMs: number | null;
}

const MIN_POLYGON_POINTS = 3;
const MAX_POLYGON_POINTS = 16;
const MIN_POLYGON_AREA = 1e-6;
const BOUNDARY_EPSILON = 1e-9;
const MAX_NAME_LENGTH = 80;
const CONTROL_CHAR_PATTERN = /\p{Cc}/u;

function isFiniteUnit(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

function clampUnit(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function isZoneKind(value: unknown): value is SmartZoneKind {
  return value === 'keep_in' || value === 'keep_out' || value === 'doorway';
}

function isPointOnSegment(point: ZonePoint, a: ZonePoint, b: ZonePoint): boolean {
  const cross = (point.y - a.y) * (b.x - a.x) - (point.x - a.x) * (b.y - a.y);
  if (Math.abs(cross) > BOUNDARY_EPSILON) return false;
  const minX = Math.min(a.x, b.x) - BOUNDARY_EPSILON;
  const maxX = Math.max(a.x, b.x) + BOUNDARY_EPSILON;
  const minY = Math.min(a.y, b.y) - BOUNDARY_EPSILON;
  const maxY = Math.max(a.y, b.y) + BOUNDARY_EPSILON;
  return point.x >= minX && point.x <= maxX && point.y >= minY && point.y <= maxY;
}

/** Computes unsigned polygon area via the shoelace formula. */
export function polygonArea(points: readonly ZonePoint[]): number {
  if (!Array.isArray(points) || points.length < MIN_POLYGON_POINTS) return 0;
  let signedDoubleArea = 0;
  for (let i = 0; i < points.length; i++) {
    const current = points[i];
    const next = points[(i + 1) % points.length];
    if (!current || !next || !Number.isFinite(current.x) || !Number.isFinite(current.y) ||
        !Number.isFinite(next.x) || !Number.isFinite(next.y)) {
      return 0;
    }
    signedDoubleArea += current.x * next.y - next.x * current.y;
  }
  return Math.abs(signedDoubleArea) * 0.5;
}

/** Validates a normalized polygon (3..16 vertices in [0, 1] with non-zero shoelace area). */
export function validatePolygon(points: readonly ZonePoint[]): PolygonValidationResult {
  if (!Array.isArray(points)) {
    return { valid: false, reason: 'Polygon points must be an array.', area: 0 };
  }
  if (points.length < MIN_POLYGON_POINTS || points.length > MAX_POLYGON_POINTS) {
    return {
      valid: false,
      reason: `Polygon must contain between ${MIN_POLYGON_POINTS} and ${MAX_POLYGON_POINTS} points.`,
      area: 0,
    };
  }
  for (let i = 0; i < points.length; i++) {
    const pt = points[i];
    if (!pt || typeof pt !== 'object' || !isFiniteUnit(pt.x) || !isFiniteUnit(pt.y)) {
      return {
        valid: false,
        reason: `Polygon point at index ${i} must have finite x and y coordinates in [0, 1].`,
        area: 0,
      };
    }
  }
  const area = polygonArea(points);
  if (!(area > MIN_POLYGON_AREA)) {
    return { valid: false, reason: 'Polygon must have a non-zero area.', area };
  }
  return { valid: true, area };
}

/** Computes the geometric centroid of a polygon using signed area weighting. */
export function polygonCentroid(points: readonly ZonePoint[]): ZonePoint {
  if (!Array.isArray(points) || points.length === 0) {
    throw new Error('Cannot compute centroid of an empty polygon.');
  }
  let signedDoubleArea = 0;
  let weightedX = 0;
  let weightedY = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    const cross = a.x * b.y - b.x * a.y;
    signedDoubleArea += cross;
    weightedX += (a.x + b.x) * cross;
    weightedY += (a.y + b.y) * cross;
  }
  if (Math.abs(signedDoubleArea) > BOUNDARY_EPSILON) {
    const factor = 1 / (3 * signedDoubleArea);
    return {
      x: clampUnit(weightedX * factor),
      y: clampUnit(weightedY * factor),
    };
  }
  let sumX = 0;
  let sumY = 0;
  for (const pt of points) {
    sumX += pt.x;
    sumY += pt.y;
  }
  return {
    x: clampUnit(sumX / points.length),
    y: clampUnit(sumY / points.length),
  };
}

/** Ray-casting point-in-polygon check supporting both convex and concave polygons. */
export function isPointInPolygon(point: ZonePoint, polygon: readonly ZonePoint[]): boolean {
  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return false;
  if (!Array.isArray(polygon) || polygon.length < MIN_POLYGON_POINTS) return false;

  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i];
    const b = polygon[j];
    if (!a || !b || !Number.isFinite(a.x) || !Number.isFinite(a.y) ||
        !Number.isFinite(b.x) || !Number.isFinite(b.y)) {
      return false;
    }
    if (isPointOnSegment(point, a, b)) return true;

    const crossesY = (a.y > point.y) !== (b.y > point.y);
    if (crossesY) {
      const intersectX = ((b.x - a.x) * (point.y - a.y)) / (b.y - a.y) + a.x;
      if (point.x < intersectX) {
        inside = !inside;
      }
    }
  }
  return inside;
}

function cloneZone(zone: SmartZone): SmartZone {
  return {
    id: zone.id,
    cameraId: zone.cameraId,
    name: zone.name,
    kind: zone.kind,
    points: zone.points.map((pt) => ({ x: pt.x, y: pt.y })),
    enabled: zone.enabled,
    cooldownSeconds: zone.cooldownSeconds,
  };
}

function normalizeZone(input: SmartZoneInput): SmartZone {
  if (!input || typeof input !== 'object') {
    throw new Error('Smart zone must be an object.');
  }
  const id = input.id !== undefined ? input.id.trim() : randomUUID();
  if (!id || id.length > 128 || CONTROL_CHAR_PATTERN.test(id)) {
    throw new Error('Invalid smart zone ID.');
  }
  if (typeof input.cameraId !== 'string' || !input.cameraId.trim() ||
      input.cameraId.length > 128 || CONTROL_CHAR_PATTERN.test(input.cameraId)) {
    throw new Error('Invalid camera ID for smart zone.');
  }
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || [...name].length > MAX_NAME_LENGTH || CONTROL_CHAR_PATTERN.test(name)) {
    throw new Error(`Smart zone name must be 1 to ${MAX_NAME_LENGTH} printable characters.`);
  }
  if (!isZoneKind(input.kind)) {
    throw new Error('Smart zone kind must be keep_in, keep_out, or doorway.');
  }
  if (typeof input.enabled !== 'boolean') {
    throw new Error('Smart zone enabled flag must be a boolean.');
  }
  if (typeof input.cooldownSeconds !== 'number' || !Number.isFinite(input.cooldownSeconds) ||
      input.cooldownSeconds < 0) {
    throw new Error('Smart zone cooldownSeconds must be a finite non-negative number.');
  }
  const validation = validatePolygon(input.points);
  if (!validation.valid) {
    throw new Error(validation.reason ?? 'Invalid smart zone polygon.');
  }
  return {
    id,
    cameraId: input.cameraId.trim(),
    name,
    kind: input.kind,
    points: input.points.map((pt) => ({ x: pt.x, y: pt.y })),
    enabled: input.enabled,
    cooldownSeconds: input.cooldownSeconds,
  };
}

function roundSeconds(ms: number): number {
  return Math.max(0, Math.round((ms / 1000) * 100) / 100);
}

/**
 * Multi-polygon smart zone engine for crib climb-out (keep-in), danger fences (keep-out),
 * and doorway check-ins with automatic alert pause and dwell tracking.
 */
export class SmartZoneEngine {
  readonly #filePath: string | null;
  readonly #zones = new Map<string, SmartZone>();
  readonly #state = new Map<string, ZoneRuntimeState>();

  constructor(dataDirOrOptions?: string | SmartZoneEngineOptions) {
    const dataDir = typeof dataDirOrOptions === 'string'
      ? dataDirOrOptions
      : dataDirOrOptions?.dataDir;
    this.#filePath = dataDir ? join(resolve(dataDir), 'smart-zones.json') : null;
    if (this.#filePath) {
      this.#loadFromDisk(this.#filePath);
    }
  }

  static open(dataDir: string): SmartZoneEngine {
    return new SmartZoneEngine(dataDir);
  }

  get filePath(): string | null {
    return this.#filePath;
  }

  listZones(cameraId?: string): SmartZone[] {
    const results: SmartZone[] = [];
    for (const zone of this.#zones.values()) {
      if (cameraId === undefined || zone.cameraId === cameraId) {
        results.push(cloneZone(zone));
      }
    }
    return results;
  }

  getZone(zoneId: string): SmartZone | undefined {
    const zone = this.#zones.get(zoneId);
    return zone ? cloneZone(zone) : undefined;
  }

  upsertZone(zone: SmartZoneInput): SmartZone {
    const normalized = normalizeZone(zone);
    const previous = this.#zones.get(normalized.id);
    this.#zones.set(normalized.id, normalized);

    if (previous && (
      previous.cameraId !== normalized.cameraId ||
      previous.kind !== normalized.kind ||
      !normalized.enabled
    )) {
      this.#state.delete(normalized.id);
    }

    this.#persist();
    return cloneZone(normalized);
  }

  deleteZone(zoneId: string): boolean {
    if (!this.#zones.has(zoneId)) return false;
    this.#zones.delete(zoneId);
    this.#state.delete(zoneId);
    this.#persist();
    return true;
  }

  resetState(cameraId?: string): void {
    if (cameraId === undefined) {
      this.#state.clear();
      return;
    }
    for (const [zoneId, zone] of this.#zones) {
      if (zone.cameraId === cameraId) {
        this.#state.delete(zoneId);
      }
    }
  }

  evaluatePoint(
    cameraId: string,
    point: ZonePoint,
    options: EvaluatePointOptions = {},
  ): SmartZoneAlert[] {
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
      return [];
    }
    const nowMs = options.nowMs ?? Date.now();
    const isAdult = options.isAdult ?? false;
    const recordedAt = new Date(nowMs).toISOString();
    const alerts: SmartZoneAlert[] = [];

    for (const zone of this.#zones.values()) {
      if (zone.cameraId !== cameraId || !zone.enabled) continue;

      let state = this.#state.get(zone.id);
      if (!state) {
        state = { wasInside: false, doorwayEnteredAtMs: null, lastAlertAtMs: null };
        this.#state.set(zone.id, state);
      }

      const inside = isPointInPolygon(point, zone.points);
      const cooldownMs = zone.cooldownSeconds * 1000;
      const canAlert = state.lastAlertAtMs === null || (nowMs - state.lastAlertAtMs) >= cooldownMs;

      if (zone.kind === 'keep_in') {
        if (isAdult) continue;
        if (inside) {
          state.wasInside = true;
        } else if (state.wasInside) {
          state.wasInside = false;
          if (canAlert) {
            state.lastAlertAtMs = nowMs;
            alerts.push({
              id: randomUUID(),
              zoneId: zone.id,
              zoneName: zone.name,
              kind: zone.kind,
              event: 'exited_keep_in',
              message: `Exited keep-in zone "${zone.name}".`,
              autoPauseAlerts: false,
              recordedAt,
            });
          }
        }
      } else if (zone.kind === 'keep_out') {
        if (isAdult) continue;
        if (inside) {
          if (canAlert) {
            state.lastAlertAtMs = nowMs;
            alerts.push({
              id: randomUUID(),
              zoneId: zone.id,
              zoneName: zone.name,
              kind: zone.kind,
              event: 'entered_keep_out',
              message: `Entered keep-out zone "${zone.name}".`,
              autoPauseAlerts: false,
              recordedAt,
            });
          }
          state.wasInside = true;
        } else {
          state.wasInside = false;
        }
      } else if (zone.kind === 'doorway') {
        if (inside) {
          if (state.doorwayEnteredAtMs === null && canAlert) {
            state.doorwayEnteredAtMs = nowMs;
            state.lastAlertAtMs = nowMs;
            state.wasInside = true;
            alerts.push({
              id: randomUUID(),
              zoneId: zone.id,
              zoneName: zone.name,
              kind: zone.kind,
              event: 'doorway_entered',
              message: isAdult
                ? `Adult entered doorway "${zone.name}" — alerts auto-paused.`
                : `Entered doorway "${zone.name}" — alerts auto-paused.`,
              autoPauseAlerts: true,
              dwellSeconds: 0,
              recordedAt,
            });
          } else {
            state.wasInside = true;
          }
        } else {
          if (state.doorwayEnteredAtMs !== null) {
            const dwellSeconds = roundSeconds(nowMs - state.doorwayEnteredAtMs);
            state.doorwayEnteredAtMs = null;
            state.wasInside = false;
            alerts.push({
              id: randomUUID(),
              zoneId: zone.id,
              zoneName: zone.name,
              kind: zone.kind,
              event: 'doorway_exited',
              message: `Exited doorway "${zone.name}" after ${dwellSeconds}s.`,
              autoPauseAlerts: false,
              dwellSeconds,
              recordedAt,
            });
          } else {
            state.wasInside = false;
          }
        }
      }
    }

    return alerts;
  }

  #loadFromDisk(filePath: string): void {
    let raw: string;
    try {
      const fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (!fstatSync(fd).isFile()) {
          throw new Error('Smart zones path must be a regular file.');
        }
        fchmodSync(fd, 0o600);
        raw = readFileSync(fd, 'utf8');
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }

    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid smart-zones.json format.');
    }
    const record = parsed as Record<string, unknown>;
    if (record.version !== 1 || !record.cameras || typeof record.cameras !== 'object' || Array.isArray(record.cameras)) {
      throw new Error('Invalid smart-zones.json schema.');
    }

    for (const [cameraId, list] of Object.entries(record.cameras as Record<string, unknown>)) {
      if (!Array.isArray(list)) {
        throw new Error(`Invalid smart zone list for camera "${cameraId}".`);
      }
      for (const entry of list) {
        const zone = normalizeZone(entry as SmartZoneInput);
        if (zone.cameraId !== cameraId) {
          throw new Error(`Mismatched cameraId in smart-zones.json for zone "${zone.id}".`);
        }
        this.#zones.set(zone.id, zone);
      }
    }
  }

  #persist(): void {
    if (!this.#filePath) return;

    const cameras: Record<string, SmartZone[]> = {};
    for (const zone of this.#zones.values()) {
      const existing = cameras[zone.cameraId];
      if (existing) {
        existing.push(cloneZone(zone));
      } else {
        cameras[zone.cameraId] = [cloneZone(zone)];
      }
    }

    const payload = JSON.stringify({ version: 1, cameras }, null, 2) + '\n';
    const dir = dirname(this.#filePath);
    const temporary = `${this.#filePath}.${randomUUID()}.tmp`;
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
      writeFileSync(temporary, payload, { mode: 0o600, flag: 'wx', flush: true });
      chmodSync(temporary, 0o600);
      renameSync(temporary, this.#filePath);
    } catch (error) {
      try {
        rmSync(temporary, { force: true });
      } catch {
        // Preserve original persistence error.
      }
      throw error;
    }
  }
}
