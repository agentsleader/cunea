import type { SleepSession } from '@cunea/shared';
import { analyzeSleepCoach } from './sleep-coach.ts';
import type { SleepLogEntry } from './sleep-log.ts';

export type TemperatureBand = '< 68°F' | '68–70°F' | '70–72°F' | '> 72°F';
export type HumidityBand = '< 40%' | '40–55%' | '> 55%';
export type SoundEnvironment = 'brown' | 'pink' | 'rain' | 'womb' | 'white_noise' | 'shush' | 'silence';
export type RecipeConfidence = 'high' | 'medium' | 'low';

export interface SoundHistoryEntry {
  timestamp: string;
  sound: string;
}

export interface SleepRecipeInput {
  sleepEntries: readonly SleepLogEntry[];
  sessions?: readonly SleepSession[];
  soundHistory?: readonly SoundHistoryEntry[];
  now?: number;
}

export interface SleepConditionBucket<T extends string = string> {
  bucket: T;
  sessionCount: number;
  avgStretchMinutes: number;
  avgWakeUps: number;
  confidence: RecipeConfidence;
  score: number;
}

export interface OptimalSleepCombo {
  temperatureBand: TemperatureBand | null;
  humidityBand: HumidityBand | null;
  sound: SoundEnvironment | null;
  sessionCount: number;
  avgStretchMinutes: number;
  avgWakeUps: number;
  confidence: RecipeConfidence;
}

export interface SleepRecipeReport {
  generatedAt: string;
  totalSessionsAnalyzed: number;
  confidence: RecipeConfidence;
  temperatureBuckets: SleepConditionBucket<TemperatureBand>[];
  humidityBuckets: SleepConditionBucket<HumidityBand>[];
  soundBuckets: SleepConditionBucket<SoundEnvironment>[];
  optimalTemperature: SleepConditionBucket<TemperatureBand> | null;
  optimalHumidity: SleepConditionBucket<HumidityBand> | null;
  optimalSound: SleepConditionBucket<SoundEnvironment> | null;
  optimalRecipe: OptimalSleepCombo | null;
  insights: string[];
}

const MINUTE_MS = 60_000;
const CLIMATE_LOOKBACK_MS = 30 * MINUTE_MS;
const SOUND_LOOKBACK_MS = 60 * MINUTE_MS;

interface TimedClimate {
  time: number;
  tempF?: number;
  humidityPct?: number;
}

interface TimedSound {
  time: number;
  sound: SoundEnvironment;
}

interface CorrelatedSession {
  durationMinutes: number;
  wakeCount: number;
  tempBand: TemperatureBand | null;
  humidityBand: HumidityBand | null;
  sound: SoundEnvironment | null;
}

interface BucketAccumulator {
  sessionCount: number;
  stretchSum: number;
  wakeSum: number;
}

const SOUND_LABELS: Record<SoundEnvironment, string> = {
  brown: 'brown noise',
  pink: 'pink noise',
  rain: 'rain sound',
  womb: 'womb sound',
  white_noise: 'white noise',
  shush: 'shushing',
  silence: 'silence',
};

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function confidenceForCount(count: number): RecipeConfidence {
  if (count >= 5) return 'high';
  if (count >= 2) return 'medium';
  return 'low';
}

export function classifyTemperatureBand(tempF: number): TemperatureBand {
  if (tempF < 68) return '< 68°F';
  if (tempF <= 70) return '68–70°F';
  if (tempF <= 72) return '70–72°F';
  return '> 72°F';
}

export function classifyHumidityBand(humidityPct: number): HumidityBand {
  if (humidityPct < 40) return '< 40%';
  if (humidityPct <= 55) return '40–55%';
  return '> 55%';
}

export function normalizeSoundEnvironment(raw: string): SoundEnvironment | null {
  const cleaned = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!cleaned || cleaned === 'none' || cleaned === 'off' || cleaned === 'silent' || cleaned === 'silence') {
    return 'silence';
  }
  if (cleaned === 'brown' || cleaned === 'brown_noise') return 'brown';
  if (cleaned === 'pink' || cleaned === 'pink_noise') return 'pink';
  if (cleaned === 'rain' || cleaned === 'rainfall') return 'rain';
  if (cleaned === 'womb' || cleaned === 'heartbeat') return 'womb';
  if (cleaned === 'white' || cleaned === 'white_noise') return 'white_noise';
  if (cleaned === 'shush' || cleaned === 'shushing') return 'shush';
  return null;
}

function buildClimateTimeline(entries: readonly SleepLogEntry[]): TimedClimate[] {
  const timeline: TimedClimate[] = [];
  for (const entry of entries) {
    const hasTemp = typeof entry.tempF === 'number' && Number.isFinite(entry.tempF);
    const hasHumidity = typeof entry.humidityPct === 'number' && Number.isFinite(entry.humidityPct);
    if (!hasTemp && !hasHumidity) continue;
    const time = Date.parse(entry.timestamp);
    if (!Number.isFinite(time)) continue;
    timeline.push({
      time,
      ...(hasTemp ? { tempF: entry.tempF } : {}),
      ...(hasHumidity ? { humidityPct: entry.humidityPct } : {}),
    });
  }
  timeline.sort((a, b) => a.time - b.time);
  return timeline;
}

function buildSoundTimeline(history: readonly SoundHistoryEntry[] | undefined): TimedSound[] {
  if (!history || history.length === 0) return [];
  const timeline: TimedSound[] = [];
  for (const item of history) {
    const time = Date.parse(item.timestamp);
    if (!Number.isFinite(time)) continue;
    const sound = normalizeSoundEnvironment(item.sound);
    if (!sound) continue;
    timeline.push({ time, sound });
  }
  timeline.sort((a, b) => a.time - b.time);
  return timeline;
}

function averageClimateForSession(
  timeline: readonly TimedClimate[],
  startMs: number,
  endMs: number,
): { avgTempF: number | null; avgHumidityPct: number | null } {
  let tempSum = 0;
  let tempCount = 0;
  let humSum = 0;
  let humCount = 0;
  let nearestPriorTemp: TimedClimate | undefined;
  let nearestPriorHum: TimedClimate | undefined;

  for (const point of timeline) {
    if (point.time > endMs) break;
    if (point.time >= startMs) {
      if (point.tempF !== undefined) {
        tempSum += point.tempF;
        tempCount++;
      }
      if (point.humidityPct !== undefined) {
        humSum += point.humidityPct;
        humCount++;
      }
    } else if (startMs - point.time <= CLIMATE_LOOKBACK_MS) {
      if (point.tempF !== undefined) nearestPriorTemp = point;
      if (point.humidityPct !== undefined) nearestPriorHum = point;
    }
  }

  return {
    avgTempF: tempCount > 0 ? tempSum / tempCount : (nearestPriorTemp?.tempF ?? null),
    avgHumidityPct: humCount > 0 ? humSum / humCount : (nearestPriorHum?.humidityPct ?? null),
  };
}

function resolveSoundForSession(
  timeline: readonly TimedSound[],
  startMs: number,
  endMs: number,
): SoundEnvironment | null {
  if (timeline.length === 0) return null;

  const counts = new Map<SoundEnvironment, number>();
  let latestInSession: SoundEnvironment | null = null;
  let latestBeforeSession: TimedSound | undefined;

  for (const item of timeline) {
    if (item.time > endMs) break;
    if (item.time >= startMs) {
      counts.set(item.sound, (counts.get(item.sound) ?? 0) + 1);
      latestInSession = item.sound;
    } else if (startMs - item.time <= SOUND_LOOKBACK_MS) {
      latestBeforeSession = item;
    }
  }

  if (counts.size > 0) {
    let bestSound = latestInSession!;
    let bestCount = counts.get(bestSound) ?? 0;
    for (const [sound, count] of counts.entries()) {
      if (count > bestCount) {
        bestSound = sound;
        bestCount = count;
      }
    }
    return bestSound;
  }

  if (latestBeforeSession) return latestBeforeSession.sound;
  return 'silence';
}

function scoreBucket(avgStretchMinutes: number, avgWakeUps: number): number {
  return roundTo(avgStretchMinutes / (1 + avgWakeUps * 0.35), 2);
}

function aggregateBuckets<T extends string>(
  sessions: readonly CorrelatedSession[],
  selector: (session: CorrelatedSession) => T | null,
): SleepConditionBucket<T>[] {
  const map = new Map<T, BucketAccumulator>();
  for (const session of sessions) {
    const key = selector(session);
    if (key === null) continue;
    const acc = map.get(key) ?? { sessionCount: 0, stretchSum: 0, wakeSum: 0 };
    acc.sessionCount++;
    acc.stretchSum += session.durationMinutes;
    acc.wakeSum += session.wakeCount;
    map.set(key, acc);
  }

  const buckets: SleepConditionBucket<T>[] = [];
  for (const [bucket, acc] of map.entries()) {
    const avgStretchMinutes = roundTo(acc.stretchSum / acc.sessionCount, 1);
    const avgWakeUps = roundTo(acc.wakeSum / acc.sessionCount, 2);
    buckets.push({
      bucket,
      sessionCount: acc.sessionCount,
      avgStretchMinutes,
      avgWakeUps,
      confidence: confidenceForCount(acc.sessionCount),
      score: scoreBucket(avgStretchMinutes, avgWakeUps),
    });
  }

  buckets.sort((a, b) => {
    const aQualified = a.sessionCount >= 2 ? 1 : 0;
    const bQualified = b.sessionCount >= 2 ? 1 : 0;
    if (aQualified !== bQualified) return bQualified - aQualified;
    if (b.score !== a.score) return b.score - a.score;
    if (b.avgStretchMinutes !== a.avgStretchMinutes) return b.avgStretchMinutes - a.avgStretchMinutes;
    if (a.avgWakeUps !== b.avgWakeUps) return a.avgWakeUps - b.avgWakeUps;
    return b.sessionCount - a.sessionCount;
  });

  return buckets;
}

function computeOptimalRecipe(
  sessions: readonly CorrelatedSession[],
  optimalTemp: SleepConditionBucket<TemperatureBand> | null,
  optimalHumidity: SleepConditionBucket<HumidityBand> | null,
  optimalSound: SleepConditionBucket<SoundEnvironment> | null,
): OptimalSleepCombo | null {
  if (!optimalTemp && !optimalHumidity && !optimalSound) return null;

  const matchingFull = sessions.filter((session) =>
    (optimalTemp === null || session.tempBand === optimalTemp.bucket) &&
    (optimalHumidity === null || session.humidityBand === optimalHumidity.bucket) &&
    (optimalSound === null || session.sound === optimalSound.bucket),
  );

  const matchingTempSound = sessions.filter((session) =>
    (optimalTemp === null || session.tempBand === optimalTemp.bucket) &&
    (optimalSound === null || session.sound === optimalSound.bucket),
  );

  const cohort = matchingFull.length >= 2
    ? matchingFull
    : matchingTempSound.length >= 2
      ? matchingTempSound
      : matchingFull.length > 0
        ? matchingFull
        : matchingTempSound;

  if (cohort.length > 0) {
    const avgStretchMinutes = roundTo(
      cohort.reduce((sum, item) => sum + item.durationMinutes, 0) / cohort.length,
      1,
    );
    const avgWakeUps = roundTo(
      cohort.reduce((sum, item) => sum + item.wakeCount, 0) / cohort.length,
      2,
    );
    return {
      temperatureBand: optimalTemp?.bucket ?? null,
      humidityBand: optimalHumidity?.bucket ?? null,
      sound: optimalSound?.bucket ?? null,
      sessionCount: cohort.length,
      avgStretchMinutes,
      avgWakeUps,
      confidence: confidenceForCount(cohort.length),
    };
  }

  const primary = optimalTemp ?? optimalSound ?? optimalHumidity!;
  return {
    temperatureBand: optimalTemp?.bucket ?? null,
    humidityBand: optimalHumidity?.bucket ?? null,
    sound: optimalSound?.bucket ?? null,
    sessionCount: primary.sessionCount,
    avgStretchMinutes: primary.avgStretchMinutes,
    avgWakeUps: primary.avgWakeUps,
    confidence: primary.confidence,
  };
}

function capitalize(text: string): string {
  return text ? text[0].toUpperCase() + text.slice(1) : text;
}

function buildInsights(
  sessions: readonly CorrelatedSession[],
  tempBuckets: readonly SleepConditionBucket<TemperatureBand>[],
  humidityBuckets: readonly SleepConditionBucket<HumidityBand>[],
  soundBuckets: readonly SleepConditionBucket<SoundEnvironment>[],
  optimalTemp: SleepConditionBucket<TemperatureBand> | null,
  optimalHumidity: SleepConditionBucket<HumidityBand> | null,
  optimalSound: SleepConditionBucket<SoundEnvironment> | null,
  optimalRecipe: OptimalSleepCombo | null,
): string[] {
  const insights: string[] = [];

  // 1. Primary optimal sleep recipe insight.
  if (optimalTemp && optimalSound) {
    const comboSessions = sessions.filter(
      (session) => session.tempBand === optimalTemp.bucket && session.sound === optimalSound.bucket,
    );
    const stretch = comboSessions.length >= 2
      ? Math.round(comboSessions.reduce((sum, item) => sum + item.durationMinutes, 0) / comboSessions.length)
      : Math.round(optimalRecipe?.avgStretchMinutes ?? optimalTemp.avgStretchMinutes);
    insights.push(
      `Longest stretches (${stretch} min avg) occur around ${optimalTemp.bucket} with ${SOUND_LABELS[optimalSound.bucket]}.`,
    );
  } else if (optimalTemp) {
    insights.push(
      `Longest stretches (${Math.round(optimalTemp.avgStretchMinutes)} min avg) occur in the ${optimalTemp.bucket} temperature band.`,
    );
  } else if (optimalSound) {
    insights.push(
      `Longest stretches (${Math.round(optimalSound.avgStretchMinutes)} min avg) occur with ${SOUND_LABELS[optimalSound.bucket]}.`,
    );
  } else if (optimalHumidity) {
    insights.push(
      `Longest stretches (${Math.round(optimalHumidity.avgStretchMinutes)} min avg) occur at ${optimalHumidity.bucket} humidity.`,
    );
  }

  // 2. High-temperature wake-up multiplier insight.
  const hotBucket = tempBuckets.find((item) => item.bucket === '> 72°F' && item.sessionCount >= 2);
  if (hotBucket && optimalTemp && hotBucket.bucket !== optimalTemp.bucket && hotBucket.avgWakeUps > optimalTemp.avgWakeUps) {
    if (optimalTemp.avgWakeUps > 0) {
      const multiplier = hotBucket.avgWakeUps / optimalTemp.avgWakeUps;
      if (multiplier >= 1.25) {
        insights.push(
          `Sessions above 72°F average ${multiplier.toFixed(1)}× more wake-ups (${hotBucket.avgWakeUps.toFixed(1)} vs ${optimalTemp.avgWakeUps.toFixed(1)} in ${optimalTemp.bucket}).`,
        );
      }
    } else if (hotBucket.avgWakeUps >= 1) {
      insights.push(
        `Sessions above 72°F average ${hotBucket.avgWakeUps.toFixed(1)} wake-ups compared to 0 in ${optimalTemp.bucket}.`,
      );
    }
  } else {
    const coldBucket = tempBuckets.find((item) => item.bucket === '< 68°F' && item.sessionCount >= 2);
    if (coldBucket && optimalTemp && coldBucket.bucket !== optimalTemp.bucket && coldBucket.avgWakeUps > optimalTemp.avgWakeUps && optimalTemp.avgWakeUps > 0) {
      const multiplier = coldBucket.avgWakeUps / optimalTemp.avgWakeUps;
      if (multiplier >= 1.25) {
        insights.push(
          `Sessions below 68°F average ${multiplier.toFixed(1)}× more wake-ups than ${optimalTemp.bucket}.`,
        );
      }
    }
  }

  // 3. Optimal humidity band insight.
  if (optimalHumidity && optimalHumidity.sessionCount >= 2) {
    const otherHumidity = humidityBuckets.find(
      (item) => item.bucket !== optimalHumidity.bucket && item.sessionCount >= 2,
    );
    if (otherHumidity && optimalHumidity.avgStretchMinutes - otherHumidity.avgStretchMinutes >= 15) {
      const gain = Math.round(optimalHumidity.avgStretchMinutes - otherHumidity.avgStretchMinutes);
      insights.push(
        `Humidity in ${optimalHumidity.bucket} averages ${gain} min longer stretches than ${otherHumidity.bucket} (${Math.round(optimalHumidity.avgStretchMinutes)} vs ${Math.round(otherHumidity.avgStretchMinutes)} min).`,
      );
    } else {
      insights.push(
        `Optimal nursery humidity is ${optimalHumidity.bucket} (${Math.round(optimalHumidity.avgStretchMinutes)} min avg stretch, ${optimalHumidity.avgWakeUps.toFixed(1)} avg wake-ups).`,
      );
    }
  }

  // 4. Sound curtain comparison insight.
  if (optimalSound && optimalSound.sessionCount >= 2) {
    const baselineSound = soundBuckets.find(
      (item) => item.bucket === 'silence' && item.bucket !== optimalSound.bucket && item.sessionCount >= 2,
    ) ?? soundBuckets.find(
      (item) => item.bucket !== optimalSound.bucket && item.sessionCount >= 2,
    );
    if (baselineSound && optimalSound.avgStretchMinutes - baselineSound.avgStretchMinutes >= 10) {
      const gain = Math.round(optimalSound.avgStretchMinutes - baselineSound.avgStretchMinutes);
      insights.push(
        `${capitalize(SOUND_LABELS[optimalSound.bucket])} adds ~${gain} min per stretch compared to ${SOUND_LABELS[baselineSound.bucket]} (${Math.round(optimalSound.avgStretchMinutes)} vs ${Math.round(baselineSound.avgStretchMinutes)} min).`,
      );
    }
  }

  if (insights.length === 0) {
    insights.push(
      'Log at least 2 sleep sessions with room climate or sound history to unlock personalized sleep recipe insights.',
    );
  }

  return insights.slice(0, 4);
}

export function analyzeSleepRecipe(input: SleepRecipeInput): SleepRecipeReport {
  const now = input.now ?? Date.now();
  const generatedAt = new Date(now).toISOString();
  const rawSessions = input.sessions !== undefined
    ? input.sessions
    : analyzeSleepCoach(input.sleepEntries, { now }).sessions;

  const climateTimeline = buildClimateTimeline(input.sleepEntries);
  const soundTimeline = buildSoundTimeline(input.soundHistory);

  const correlated: CorrelatedSession[] = [];
  for (const session of rawSessions) {
    const startMs = Date.parse(session.startIso);
    const endMs = Date.parse(session.endIso);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) continue;
    const durationMinutes = Number.isFinite(session.durationMinutes) && session.durationMinutes > 0
      ? session.durationMinutes
      : (endMs - startMs) / MINUTE_MS;
    const wakeCount = Number.isFinite(session.wakeCount) && session.wakeCount >= 0 ? session.wakeCount : 0;

    const { avgTempF, avgHumidityPct } = averageClimateForSession(climateTimeline, startMs, endMs);
    const sound = resolveSoundForSession(soundTimeline, startMs, endMs);

    correlated.push({
      durationMinutes,
      wakeCount,
      tempBand: avgTempF !== null ? classifyTemperatureBand(avgTempF) : null,
      humidityBand: avgHumidityPct !== null ? classifyHumidityBand(avgHumidityPct) : null,
      sound,
    });
  }

  const temperatureBuckets = aggregateBuckets(correlated, (item) => item.tempBand);
  const humidityBuckets = aggregateBuckets(correlated, (item) => item.humidityBand);
  const soundBuckets = aggregateBuckets(correlated, (item) => item.sound);

  const optimalTemperature = temperatureBuckets[0] ?? null;
  const optimalHumidity = humidityBuckets[0] ?? null;
  const optimalSound = soundBuckets[0] ?? null;
  const optimalRecipe = computeOptimalRecipe(correlated, optimalTemperature, optimalHumidity, optimalSound);

  const insights = buildInsights(
    correlated,
    temperatureBuckets,
    humidityBuckets,
    soundBuckets,
    optimalTemperature,
    optimalHumidity,
    optimalSound,
    optimalRecipe,
  );

  return {
    generatedAt,
    totalSessionsAnalyzed: correlated.length,
    confidence: confidenceForCount(correlated.length),
    temperatureBuckets,
    humidityBuckets,
    soundBuckets,
    optimalTemperature,
    optimalHumidity,
    optimalSound,
    optimalRecipe,
    insights,
  };
}
