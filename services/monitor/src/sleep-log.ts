import { randomUUID } from 'node:crypto';
import { appendFile, chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { POSITIONS, UNKNOWN_POSITION } from '@cunea/shared';
import type { Position, SleepLogEntry, SleepSummary } from '@cunea/shared';

const kinds = [
  'position', 'roll_alert', 'sound_alert', 'custom_rule', 'parent_checkin', 'gesture', 'climate', 'stirring',
] as const;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const RETENTION_MS = 14 * 24 * HOUR_MS;
const SOUND_LOOKBACK_MS = 3 * MINUTE_MS;
const LOUD_DB = -26; // Matches the live cry detector's default dBFS threshold.

export type { SleepLogEntry, SleepSummary } from '@cunea/shared';

interface CameraTimeline {
  position?: { value: Position; time: number };
  soundAt?: number;
  previousSoundAt?: number;
  transitionAt?: number;
}

/** Position readings hold until the next reading or the window end. Totals combine camera-minutes. */
export function summarizeSleep(
  entries: readonly SleepLogEntry[], windowStartMs: number, windowEndMs: number,
): SleepSummary {
  if (!Number.isFinite(windowStartMs) || !Number.isFinite(windowEndMs) || windowEndMs < windowStartMs) {
    throw new RangeError('Use a valid sleep summary window.');
  }
  const timeline = entries.map((entry) => ({ entry, time: Date.parse(entry.timestamp) }))
    .filter(({ time }) => time <= windowEndMs).sort((a, b) => a.time - b.time);
  const cameras = new Map<string, CameraTimeline>();
  const positionMs: Record<Position, number> = { Back: 0, Side: 0, Tummy: 0, [UNKNOWN_POSITION]: 0 };
  const windowEntries: SleepLogEntry[] = [];
  let transitions = 0;
  let transitionsAfcuneaund = 0;

  function track(position: CameraTimeline['position'], end: number) {
    if (position) positionMs[position.value] += Math.max(0, end - Math.max(position.time, windowStartMs));
  }

  for (const { entry, time } of timeline) {
    const camera = cameras.get(entry.cameraId) ?? {};
    cameras.set(entry.cameraId, camera);
    let transition = entry.kind === 'stirring';
    if (entry.kind === 'position' && entry.position) {
      const previous = camera.position;
      track(previous, time);
      transition = !!previous && previous.value !== UNKNOWN_POSITION &&
        entry.position !== UNKNOWN_POSITION && previous.value !== entry.position;
      camera.position = { value: entry.position, time };
    }

    if (time >= windowStartMs) {
      windowEntries.push(entry);
      if (transition && camera.transitionAt !== time) {
        camera.transitionAt = time;
        transitions++;
        const soundAt = camera.soundAt === time ? camera.previousSoundAt : camera.soundAt;
        if (soundAt !== undefined && time - soundAt <= SOUND_LOOKBACK_MS) transitionsAfcuneaund++;
      }
    }

    if ((entry.kind === 'sound_alert' || (entry.db !== undefined && entry.db >= LOUD_DB)) && camera.soundAt !== time) {
      camera.previousSoundAt = camera.soundAt;
      camera.soundAt = time;
    }
  }
  for (const camera of cameras.values()) track(camera.position, windowEndMs);

  const totalMs = Object.values(positionMs).reduce((sum, ms) => sum + ms, 0);
  const percent = (position: Position) => totalMs ? 100 * positionMs[position] / totalMs : 0;
  const count = (kind: SleepLogEntry['kind']) => windowEntries.filter((entry) => entry.kind === kind).length;
  const wakeCorrelations: string[] = [];
  if (transitionsAfcuneaund > 0) {
    wakeCorrelations.push(transitions === 1
      ? '1 possible wake-up followed a loud room sound'
      : `${transitionsAfcuneaund} of ${transitions} possible wake-ups followed a loud room sound`);
  }
  return {
    windowHours: (windowEndMs - windowStartMs) / HOUR_MS,
    totalTrackedMinutes: totalMs / MINUTE_MS,
    positionBreakdown: {
      backPct: percent('Back'), sidePct: percent('Side'), tummyPct: percent('Tummy'), unknownPct: percent(UNKNOWN_POSITION),
    },
    rollAlerts: count('roll_alert'),
    soundAlerts: count('sound_alert'),
    parentCheckIns: count('parent_checkin'),
    customRuleAlerts: count('custom_rule'),
    possibleWakeUps: transitions,
    wakeCorrelations,
    recentEntries: windowEntries.slice(-40).reverse().map((entry) => ({ ...entry })),
  };
}

function readEntry(value: unknown): SleepLogEntry | undefined {
  if (!value || typeof value !== 'object') return;
  const { timestamp, cameraId, kind, position, detail, db, tempF, humidityPct } = value as Record<string, unknown>;
  const validKind = kinds.find((candidate) => candidate === kind);
  const validPosition = POSITIONS.find((candidate) => candidate === position);
  if (!validKind || (position !== undefined && !validPosition) ||
      typeof timestamp !== 'string' || !Number.isFinite(Date.parse(timestamp)) ||
      typeof cameraId !== 'string' || !cameraId.trim() ||
      (detail !== undefined && typeof detail !== 'string') ||
      !isOptionalNumber(db) || !isOptionalNumber(tempF) || !isOptionalNumber(humidityPct)) return;
  return {
    timestamp, cameraId, kind: validKind,
    ...(validPosition !== undefined && { position: validPosition }),
    ...(detail !== undefined && { detail }),
    ...(db !== undefined && { db }),
    ...(tempF !== undefined && { tempF }),
    ...(humidityPct !== undefined && { humidityPct }),
  };
}

function isOptionalNumber(value: unknown): value is number | undefined {
  return value === undefined || (typeof value === 'number' && Number.isFinite(value));
}

export class SleepLog {
  readonly #path: string;
  readonly #now: () => number;
  #pending = Promise.resolve();
  #nextPruneMs = -Infinity;

  private constructor(path: string, now: () => number) {
    this.#path = path;
    this.#now = now;
  }

  static async open(path = join(homedir(), '.cunea', 'sleep-log.jsonl'), now = Date.now): Promise<SleepLog> {
    const log = new SleepLog(path, now);
    await log.read();
    return log;
  }

  async append(entry: SleepLogEntry): Promise<void> {
    const event = readEntry(entry);
    if (!event) throw new Error('Invalid sleep log entry.');
    await this.#serialize(async () => {
      const now = this.#now();
      if (now >= this.#nextPruneMs) await this.#readAndPrune(now);
      if (Date.parse(event.timestamp) < now - RETENTION_MS) return;
      try {
        await appendFile(this.#path, JSON.stringify(event) + '\n', { mode: 0o600 });
      } catch (error) {
        this.#nextPruneMs = -Infinity;
        throw error;
      }
    });
  }

  read(cameraId?: string): Promise<SleepLogEntry[]> {
    return this.#serialize(async () => {
      const entries = await this.#readAndPrune(this.#now());
      return cameraId === undefined ? entries : entries.filter((entry) => entry.cameraId === cameraId);
    });
  }

  async #readAndPrune(now: number): Promise<SleepLogEntry[]> {
    const directory = dirname(this.#path);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
    let contents: string;
    try {
      await chmod(this.#path, 0o600);
      contents = await readFile(this.#path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      this.#nextPruneMs = now + HOUR_MS;
      return [];
    }
    const lines = contents.split('\n');
    if (lines.at(-1) === '') lines.pop();
    const cutoff = now - RETENTION_MS;
    const retained = lines.flatMap((line) => {
      try {
        const entry = readEntry(JSON.parse(line));
        return entry && Date.parse(entry.timestamp) >= cutoff ? [entry] : [];
      } catch {
        return [];
      }
    });
    if (retained.length !== lines.length || (contents && !contents.endsWith('\n'))) {
      const temporary = this.#path + '.' + randomUUID() + '.tmp';
      try {
        const updated = retained.map((entry) => JSON.stringify(entry) + '\n').join('');
        await writeFile(temporary, updated, { mode: 0o600, flag: 'wx' });
        await rename(temporary, this.#path);
      } finally {
        await rm(temporary, { force: true }).catch(() => undefined);
      }
    }
    // Appending stays cheap between retention sweeps. Reads enforce the cutoff immediately.
    this.#nextPruneMs = now + HOUR_MS;
    return retained;
  }

  #serialize<T>(run: () => Promise<T>): Promise<T> {
    const operation = this.#pending.then(run);
    this.#pending = operation.then(() => undefined, () => undefined);
    return operation;
  }
}
