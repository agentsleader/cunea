import { UNKNOWN_POSITION } from '@cunea/shared';
import type { SleepLogEntry } from './sleep-log.ts';
import type { NapWindowPrediction, SleepSession, SleepCoachReport } from '@cunea/shared';
export type { SleepSession, NapWindowPrediction, SleepCoachReport } from '@cunea/shared';


const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const MIN_BOUT = 10 * MINUTE;
const POSITION_GAP = 15 * MINUTE;
const SOUND_LOOKBACK = 3 * MINUTE;

interface SleepCoachOptions {
  now?: number;
  babyAgeMonths?: number;
  nightStartHour?: number;
  nightEndHour?: number;
}

interface TimedEntry {
  entry: SleepLogEntry;
  time: number;
}

interface Bout {
  start: number;
  lastPosition: number;
  disturbances: Set<number>;
}

interface TimedSession {
  start: number;
  end: number;
  session: SleepSession;
  observedWake: boolean;
}

function iso(time: number): string {
  return new Date(time).toISOString();
}

function isCry(entry: SleepLogEntry): boolean {
  return entry.kind === 'sound_alert' && (!entry.detail ||
    /\b(?:baby_cry|acute_distress_cry|cr(?:y|ies|ying))\b/i.test(entry.detail));
}

// SleepLog records individual alerts. A series of cries with no quiet gap over
// ten minutes provides evidence of an interruption once the series exceeds ten minutes.
function sustainedCries(timeline: TimedEntry[]): Map<number, number> {
  const runs = new Map<number, number>();
  let start = -Infinity;
  let last = -Infinity;
  for (const { entry, time } of timeline) {
    if (!isCry(entry)) continue;
    if (time - last > MIN_BOUT) start = time;
    last = time;
    if (last - start > MIN_BOUT) runs.set(start, last);
  }
  return runs;
}

function ageWindow(age?: number): number {
  if (age === undefined || !Number.isFinite(age) || age < 0) return 120;
  if (age < 3) return 75;
  if (age < 6) return 120;
  if (age < 9) return 165;
  if (age < 14) return 210;
  return 270;
}

/** Pass one crib's log. If logs are combined, the latest crib position selects the camera. Night hours use UTC. */
export function analyzeSleepCoach(
  entries: readonly SleepLogEntry[],
  { now = Date.now(), babyAgeMonths, nightStartHour = 19, nightEndHour = 7 }: SleepCoachOptions = {},
): SleepCoachReport {
  const generatedAt = iso(now);
  const sorted = entries.map((entry) => ({ entry, time: Date.parse(entry.timestamp) }))
    .filter(({ time }) => time <= now).sort((a, b) => a.time - b.time);
  const camera = sorted.filter(({ entry }) => entry.kind === 'position' && entry.position).at(-1)?.entry.cameraId;
  const timeline = sorted.filter(({ entry }) => entry.cameraId === camera);
  const sustained = sustainedCries(timeline);
  const sessions: TimedSession[] = [];
  let bout: Bout | undefined;
  let wakeAt: number | undefined;
  let cryingThrough = -Infinity;
  let latestCry = -Infinity;
  let sound: { time: number; label: string } | undefined;

  function finish(end: number, observedWake: boolean) {
    if (!bout) return;
    const { start, disturbances } = bout;
    bout = undefined;
    if (!observedWake) wakeAt = undefined;
    if (end - start < MIN_BOUT) return;
    if (observedWake) {
      wakeAt = end;
      disturbances.add(end);
    }
    const hour = new Date(start).getUTCHours();
    const night = nightStartHour > nightEndHour ? hour >= nightStartHour || hour < nightEndHour
      : hour >= nightStartHour && hour < nightEndHour;
    const session: SleepSession = {
      startIso: iso(start), endIso: iso(end), durationMinutes: (end - start) / MINUTE,
      kind: night || end - start >= 4 * HOUR ? 'overnight' : 'nap',
      wakeCount: [...disturbances].filter((time) => time <= end).length,
    };
    if (observedWake && sound && sound.time <= end && end - sound.time <= SOUND_LOOKBACK) {
      session.wakingSound = sound.label;
    }
    sessions.push({ start, end, session, observedWake });
  }

  for (const { entry, time } of timeline) {
    if (bout && time - bout.lastPosition > POSITION_GAP) finish(bout.lastPosition, false);
    if (entry.kind === 'sound_alert') {
      sound = { time, label: entry.detail || 'Unclassified sound alert' };
      if (isCry(entry)) {
        if (time - latestCry > MIN_BOUT) bout?.disturbances.add(time);
        latestCry = time;
      }
    }
    const endOfCrying = sustained.get(time);
    if (endOfCrying !== undefined) {
      cryingThrough = endOfCrying;
      finish(time, true);
    }

    if (entry.kind === 'parent_checkin' || (entry.kind === 'position' && entry.position === UNKNOWN_POSITION)) {
      finish(time, true);
      continue;
    }
    if (entry.kind === 'stirring') bout?.disturbances.add(time);
    if (entry.kind === 'position' && (entry.position === 'Back' || entry.position === 'Side' || entry.position === 'Tummy') &&
        time > cryingThrough) {
      bout ??= { start: time, lastPosition: time, disturbances: new Set() };
      bout.lastPosition = time;
    }
  }

  if (bout && now - bout.lastPosition > POSITION_GAP) finish(bout.lastPosition, false);
  const sleepingSince = bout && now - bout.start >= MIN_BOUT ? bout.start : undefined;
  if (sleepingSince !== undefined) finish(now, false);

  const cutoff = now - DAY;
  const recentWake = wakeAt !== undefined && wakeAt >= cutoff ? wakeAt : undefined;
  let totalSleepMinutes24h = 0;
  let napCount24h = 0;
  let longestStretchMinutes = 0;
  let rollingNaps = 0;
  const wakeWindows: number[] = [];

  for (const [index, { start, end, session }] of sessions.entries()) {
    const minutes = (end - Math.max(start, cutoff)) / MINUTE;
    if (minutes > 0) {
      totalSleepMinutes24h += minutes;
      longestStretchMinutes = Math.max(longestStretchMinutes, minutes);
      if (session.kind === 'nap') napCount24h++;
    }
    if (start < now - 7 * DAY || session.kind !== 'nap') continue;
    rollingNaps++;
    const previous = sessions[index - 1];
    if (previous?.observedWake && previous.end < start) wakeWindows.push((start - previous.end) / MINUTE);
  }

  const averageWakeWindowMinutes = wakeWindows.length
    ? wakeWindows.reduce((sum, minutes) => sum + minutes, 0) / wakeWindows.length : null;
  let nextNapWindow: NapWindowPrediction | null = null;
  if (sleepingSince === undefined && recentWake !== undefined) {
    const baseline = ageWindow(babyAgeMonths);
    const personal = rollingNaps >= 2 && averageWakeWindowMinutes !== null;
    const wakeWindowMinutes = personal ? Math.round((baseline + averageWakeWindowMinutes) / 2) : baseline;
    const ideal = recentWake + wakeWindowMinutes * MINUTE;
    nextNapWindow = {
      earliestIso: iso(ideal - 15 * MINUTE), idealIso: iso(ideal), latestIso: iso(ideal + 15 * MINUTE),
      wakeWindowMinutes, confidence: personal ? (wakeWindows.length >= 3 ? 'high' : 'medium') : 'low',
      rationale: personal ? 'Average of the baseline and observed pre-nap wake windows from the past seven days.'
        : 'Baseline wake window. More observed naps are needed to personalize it.',
    };
  }

  const stateSince = sleepingSince ?? recentWake;
  return {
    sessions: sessions.map(({ session }) => session), totalSleepMinutes24h, napCount24h, longestStretchMinutes,
    averageWakeWindowMinutes, currentlySleeping: sleepingSince !== undefined,
    currentStateSinceIso: stateSince === undefined ? null : iso(stateSince), nextNapWindow, generatedAt,
  };
}
