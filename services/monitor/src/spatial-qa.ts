import type {
  AuditEntry,
  EventClipRecord,
  NurseryClimate,
  SleepCoachReport,
  SleepLogEntry,
  SpatialNodeSummary,
} from '@cunea/shared';
import type { CareDossierSummary, ParsedCareEvent } from './care-logger.ts';
import { analyzeSleepCoach } from './sleep-coach.ts';

export type SpatialQaIntent =
  | 'sleep_summary'
  | 'next_nap'
  | 'events'
  | 'privacy_checkins'
  | 'climate'
  | 'spatial_nodes'
  | 'care_log'
  | 'general_summary';

export interface SpatialQaContext {
  cameraName: string;
  sleepEntries: readonly SleepLogEntry[];
  sleepCoach?: SleepCoachReport | null;
  clips?: readonly EventClipRecord[];
  auditEntries?: readonly AuditEntry[];
  climate?: NurseryClimate | null;
  nodes?: readonly SpatialNodeSummary[];
  careEvents?: readonly ParsedCareEvent[];
  careSummary?: CareDossierSummary | null;
  now?: number;
}

export interface SpatialQaAnswer {
  question: string;
  intent: SpatialQaIntent;
  answer: string;
  highlights: string[];
  matchingClipIds: string[];
  generatedAt: string;
}

export interface SpatialQaMcpResult {
  content: [{ type: 'text'; text: string }];
  structuredContent: SpatialQaAnswer;
}

export const SPATIAL_QA_MCP_TOOL = {
  name: 'ask_nursery',
  description:
    'Answer natural-language questions about local nursery sleep, nap windows, feeds/diapers/medications, sound/roll events, room climate, parent check-ins, and spatial sensors without leaving the local device.',
  inputSchema: {
    type: 'object',
    properties: {
      question: {
        type: 'string',
        description: 'Natural-language parent question about the nursery (e.g., "How many times did she wake up last night?").',
      },
    },
    required: ['question'],
  },
} as const;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const MAX_QUESTION_CHARS = 500;

function formatDuration(minutes: number): string {
  const rounded = Math.max(0, Math.round(minutes));
  const hours = Math.floor(rounded / 60);
  const mins = rounded % 60;
  if (hours === 0) return `${mins}m`;
  if (mins === 0) return `${hours}h`;
  return `${hours}h ${mins}m`;
}

function formatUtcTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const date = new Date(ms);
  const hour = date.getUTCHours();
  const minute = String(date.getUTCMinutes()).padStart(2, '0');
  const suffix = hour >= 12 ? 'PM' : 'AM';
  const hour12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${hour12}:${minute} ${suffix} UTC`;
}

function parseWindowMs(normalized: string, defaultMs: number): number {
  if (/\b(?:this week|past week|last week|7\s*days|seven days)\b/.test(normalized)) return 7 * DAY_MS;
  if (/\b(?:yesterday|48\s*h(?:ours?)?|two days)\b/.test(normalized)) return 48 * HOUR_MS;
  if (/\b(?:last night|overnight|tonight)\b/.test(normalized)) return 18 * HOUR_MS;
  if (/\b(?:today|24\s*h(?:ours?)?|past day)\b/.test(normalized)) return 24 * HOUR_MS;
  if (/\b(?:last hour|past hour|just now|right now)\b/.test(normalized)) return HOUR_MS;
  return defaultMs;
}

interface TimeOfDayQuery {
  hour24: number;
  minute: number;
  label: string;
}

function parseTimeOfDay(normalized: string): TimeOfDayQuery | null {
  const match = /\b(?:around|at|near|about)?\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/.exec(normalized);
  if (match) {
    const rawHour = Number(match[1]);
    const minute = match[2] ? Number(match[2]) : 0;
    if (rawHour >= 1 && rawHour <= 12 && minute >= 0 && minute <= 59) {
      const ampm = match[3];
      const hour24 = ampm === 'am' ? (rawHour === 12 ? 0 : rawHour) : (rawHour === 12 ? 12 : rawHour + 12);
      const label = `${rawHour}${match[2] ? ':' + match[2] : ''}${ampm}`;
      return { hour24, minute, label };
    }
  }
  const military = /\b(?:around|at|near)\s*([01]?\d|2[0-3]):([0-5]\d)\b/.exec(normalized);
  if (military) {
    const hour24 = Number(military[1]);
    const minute = Number(military[2]);
    return { hour24, minute, label: `${String(hour24).padStart(2, '0')}:${String(minute).padStart(2, '0')}` };
  }
  return null;
}

function matchesTimeOfDayUtc(iso: string, target: TimeOfDayQuery, toleranceMinutes = 75): boolean {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return false;
  const date = new Date(ms);
  const actualMins = date.getUTCHours() * 60 + date.getUTCMinutes();
  const targetMins = target.hour24 * 60 + target.minute;
  const directDiff = Math.abs(actualMins - targetMins);
  const wrappedDiff = 24 * 60 - directDiff;
  return Math.min(directDiff, wrappedDiff) <= toleranceMinutes;
}

function classifyIntent(normalized: string): SpatialQaIntent {
  if (!normalized) return 'general_summary';

  // 1. Privacy / check-ins / visitors / audit
  if (
    /\b(?:check[\s-]?in|checked\s+in|anyone\s+check|who\s+(?:viewed|watched|checked|accessed|visited)|viewer|viewers|visitor|visitors|guest|audit|privacy|live\s+view)\b/.test(
      normalized,
    )
  ) {
    return 'privacy_checkins';
  }

  // 2. Care log / feeds / diapers / medications
  if (
    /\b(?:feed\w*|fed\b|bottle\w*|formula|breast\s*milk|breastmilk|milk|nurs(?:e|ed|ing)|oz\b|ounces?|diaper\w*|nappy|wet|dirty|poop\w*|stool|blowout|meds?\b|medic(?:ine|ation)\w*|tylenol|acetaminophen|motrin|advil|ibuprofen|vitamin\s*d|gas\s+drops?|gripe\s+water|saline|amoxicillin|probiotic\w*|pepcid|famotidine|benadryl|dose\w*|dosed|care\s+log)\b/.test(
      normalized,
    )
  ) {
    return 'care_log';
  }

  // 2. Climate / temperature / humidity
  if (
    /\b(?:temp|temperature|warm|hot|cold|chilly|cool|humid|humidity|dry|climate|degrees|thermostat|comfort)\b/.test(
      normalized,
    )
  ) {
    return 'climate';
  }

  // 3. Next nap / wake window / awake duration
  if (
    /\b(?:next\s+nap|wake\s+window|how\s+long\s+(?:has\s+\w+\s+been\s+)?awake|when\s+(?:is|should)\b.*\bnap|nap\s+time|nap\s+window|been\s+awake|is\s+\w+\s+(?:asleep|sleeping)\s+(?:right\s+)?now)\b/.test(
      normalized,
    )
  ) {
    return 'next_nap';
  }

  // 4. Specific events / cough / cry / roll / sound / clips / milestones
  if (
    /\b(?:cough\w*|cr(?:y|ied|ies|ying)|roll\w*|tummy|babbl\w*|laugh\w*|giggl\w*|milestone\w*|sound\s+alert|alert\w*|clip\w*|gesture\w*|whimper\w*|sneez\w*|custom\s+rule)\b/.test(
      normalized,
    )
  ) {
    return 'events';
  }

  // 5. Spatial nodes / sensors / home status / quiet check
  if (
    /\b(?:sensor\w*|node\w*|online|offline|quiet|silent|home\s+status|device\w*|mmwave|companion|rooms?\s+status|everything\s+ok)\b/.test(
      normalized,
    )
  ) {
    return 'spatial_nodes';
  }

  // 6. Sleep summary / wake-ups / night recap
  if (
    /\b(?:wake[\s-]?up\w*|woke\s+up|wake\s+up|sleep|slept|overnight|last\s+night|longest\s+stretch|naps?\b|rest\b|stir\w*)\b/.test(
      normalized,
    )
  ) {
    return 'sleep_summary';
  }

  return 'general_summary';
}

function getSleepCoach(context: SpatialQaContext, now: number): SleepCoachReport {
  return context.sleepCoach ?? analyzeSleepCoach(context.sleepEntries, { now });
}

function answerSleepSummary(
  question: string,
  normalized: string,
  context: SpatialQaContext,
  now: number,
): SpatialQaAnswer {
  const coach = getSleepCoach(context, now);
  const windowMs = parseWindowMs(normalized, 24 * HOUR_MS);
  const cutoff = now - windowMs;
  const recentSessions = coach.sessions.filter((session) => Date.parse(session.endIso) >= cutoff);
  const overnightSessions = recentSessions.filter((session) => session.kind === 'overnight');
  const latestOvernight = overnightSessions.at(-1);

  const recentEntries = context.sleepEntries.filter((entry) => {
    const ms = Date.parse(entry.timestamp);
    return Number.isFinite(ms) && ms >= cutoff && ms <= now;
  });
  const stirringCount = recentEntries.filter((entry) => entry.kind === 'stirring').length;
  const checkInCount = recentEntries.filter((entry) => entry.kind === 'parent_checkin').length;

  const wakeCount = latestOvernight
    ? latestOvernight.wakeCount
    : recentSessions.reduce((sum, session) => sum + session.wakeCount, 0) || stirringCount;

  const matchingClipIds = (context.clips ?? [])
    .filter((clip) => {
      const ms = Date.parse(clip.createdAt);
      return Number.isFinite(ms) && ms >= cutoff && ms <= now &&
        /\b(?:wake|cry|stir|roll|sound)\b/i.test(`${clip.reason} ${clip.label}`);
    })
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .slice(0, 6)
    .map((clip) => clip.id);

  const highlights: string[] = [];
  if (latestOvernight) {
    highlights.push(
      `Overnight sleep: ${formatDuration(latestOvernight.durationMinutes)} (${formatUtcTime(latestOvernight.startIso)} – ${formatUtcTime(latestOvernight.endIso)})`,
    );
    highlights.push(`Wake-ups/disturbances: ${latestOvernight.wakeCount}`);
    if (latestOvernight.wakingSound) {
      highlights.push(`Waking sound: ${latestOvernight.wakingSound}`);
    }
  }
  if (coach.totalSleepMinutes24h > 0) {
    highlights.push(`Total sleep (24h): ${formatDuration(coach.totalSleepMinutes24h)} across ${coach.napCount24h} nap(s)`);
    highlights.push(`Longest stretch: ${formatDuration(coach.longestStretchMinutes)}`);
  }
  if (checkInCount > 0) {
    highlights.push(`Parent check-ins: ${checkInCount}`);
  }

  let answer: string;
  if (latestOvernight) {
    const wakePhrase =
      latestOvernight.wakeCount === 0
        ? 'slept straight through with 0 logged wake-ups'
        : `had ${latestOvernight.wakeCount} wake-up${latestOvernight.wakeCount === 1 ? '' : 's'}`;
    answer =
      `In ${context.cameraName}, baby ${wakePhrase} during the overnight stretch of ${formatDuration(latestOvernight.durationMinutes)} ` +
      `(total 24h sleep: ${formatDuration(coach.totalSleepMinutes24h)}, longest stretch: ${formatDuration(coach.longestStretchMinutes)}).`;
  } else if (coach.totalSleepMinutes24h > 0) {
    answer =
      `In ${context.cameraName}, total tracked sleep over the past 24h is ${formatDuration(coach.totalSleepMinutes24h)} ` +
      `with ${wakeCount} logged wake-up${wakeCount === 1 ? '' : 's'} and a longest stretch of ${formatDuration(coach.longestStretchMinutes)}.`;
  } else {
    answer = `There are no completed sleep sessions logged yet for ${context.cameraName}.`;
  }

  return {
    question,
    intent: 'sleep_summary',
    answer,
    highlights,
    matchingClipIds,
    generatedAt: new Date(now).toISOString(),
  };
}

function answerNextNap(question: string, context: SpatialQaContext, now: number): SpatialQaAnswer {
  const coach = getSleepCoach(context, now);
  const highlights: string[] = [];

  if (coach.currentlySleeping && coach.currentStateSinceIso) {
    const asleepMinutes = Math.max(0, (now - Date.parse(coach.currentStateSinceIso)) / MINUTE_MS);
    highlights.push(`Current state: asleep for ${formatDuration(asleepMinutes)} (since ${formatUtcTime(coach.currentStateSinceIso)})`);
    if (coach.averageWakeWindowMinutes !== null) {
      highlights.push(`Typical wake window: ${formatDuration(coach.averageWakeWindowMinutes)}`);
    }
    return {
      question,
      intent: 'next_nap',
      answer: `${context.cameraName} shows baby is currently asleep (${formatDuration(asleepMinutes)} so far, since ${formatUtcTime(coach.currentStateSinceIso)}). The next nap window will be predicted after waking.`,
      highlights,
      matchingClipIds: [],
      generatedAt: new Date(now).toISOString(),
    };
  }

  const awakeMinutes = coach.currentStateSinceIso
    ? Math.max(0, (now - Date.parse(coach.currentStateSinceIso)) / MINUTE_MS)
    : null;
  if (awakeMinutes !== null && coach.currentStateSinceIso) {
    highlights.push(`Awake for ${formatDuration(awakeMinutes)} (since ${formatUtcTime(coach.currentStateSinceIso)})`);
  }

  if (coach.nextNapWindow) {
    const { earliestIso, idealIso, latestIso, wakeWindowMinutes, confidence } = coach.nextNapWindow;
    const untilIdealMins = (Date.parse(idealIso) - now) / MINUTE_MS;
    highlights.push(`Predicted nap window: ${formatUtcTime(earliestIso)} – ${formatUtcTime(latestIso)} (ideal ${formatUtcTime(idealIso)})`);
    highlights.push(`Wake window: ${formatDuration(wakeWindowMinutes)} (${confidence} confidence)`);

    const timingNote =
      untilIdealMins > 5
        ? `in about ${formatDuration(untilIdealMins)}`
        : untilIdealMins >= -15
          ? 'right around now'
          : `about ${formatDuration(Math.abs(untilIdealMins))} ago (baby may be ready for sleep now)`;
    const awakePrefix = awakeMinutes !== null ? `Baby has been awake for ${formatDuration(awakeMinutes)}. ` : '';
    return {
      question,
      intent: 'next_nap',
      answer: `${awakePrefix}The ideal next nap is ${timingNote} (around ${formatUtcTime(idealIso)}, window ${formatUtcTime(earliestIso)} – ${formatUtcTime(latestIso)}).`,
      highlights,
      matchingClipIds: [],
      generatedAt: new Date(now).toISOString(),
    };
  }

  return {
    question,
    intent: 'next_nap',
    answer: `Not enough recent sleep/wake history in ${context.cameraName} yet to predict the next nap window.`,
    highlights,
    matchingClipIds: [],
    generatedAt: new Date(now).toISOString(),
  };
}

interface EventFilterSpec {
  label: string;
  pattern: RegExp;
  entryKinds: readonly SleepLogEntry['kind'][];
  milestonesOnly?: boolean;
}

function detectEventFilter(normalized: string): EventFilterSpec {
  if (/\bcough\w*\b/.test(normalized)) {
    return { label: 'cough', pattern: /\bcough\w*\b/i, entryKinds: ['sound_alert', 'custom_rule'] };
  }
  if (/\b(?:roll\w*|tummy)\b/.test(normalized)) {
    return { label: 'roll alert', pattern: /\b(?:roll\w*|tummy)\b/i, entryKinds: ['roll_alert', 'position'] };
  }
  if (/\bcr(?:y|ied|ies|ying)\b/.test(normalized)) {
    return { label: 'cry', pattern: /\b(?:baby_cry|acute_distress_cry|cr(?:y|ied|ies|ying))\b/i, entryKinds: ['sound_alert'] };
  }
  if (/\b(?:babbl\w*|laugh\w*|giggl\w*|coo\w*)\b/.test(normalized)) {
    return { label: 'babble/laugh', pattern: /\b(?:babbl\w*|laugh\w*|giggl\w*|coo\w*)\b/i, entryKinds: ['sound_alert', 'custom_rule'] };
  }
  if (/\bmilestone\w*\b/.test(normalized)) {
    return { label: 'milestone', pattern: /./, entryKinds: [], milestonesOnly: true };
  }
  if (/\bgesture\w*\b/.test(normalized)) {
    return { label: 'gesture', pattern: /\bgesture\w*\b/i, entryKinds: ['gesture'] };
  }
  return {
    label: 'event',
    pattern: /./,
    entryKinds: ['roll_alert', 'sound_alert', 'custom_rule', 'gesture', 'stirring'],
  };
}

function answerEvents(
  question: string,
  normalized: string,
  context: SpatialQaContext,
  now: number,
): SpatialQaAnswer {
  const filter = detectEventFilter(normalized);
  const defaultWindow = filter.label === 'cough' || filter.label === 'milestone' ? 7 * DAY_MS : 48 * HOUR_MS;
  const windowMs = parseWindowMs(normalized, defaultWindow);
  const cutoff = now - windowMs;
  const targetTime = parseTimeOfDay(normalized);

  const matchingClips = (context.clips ?? [])
    .filter((clip) => {
      const ms = Date.parse(clip.createdAt);
      if (!Number.isFinite(ms) || ms < cutoff || ms > now) return false;
      if (targetTime && !matchesTimeOfDayUtc(clip.createdAt, targetTime)) return false;
      if (filter.milestonesOnly) return clip.milestone;
      return filter.pattern.test(`${clip.reason} ${clip.label}`);
    })
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

  const matchingEntries = context.sleepEntries
    .filter((entry) => {
      const ms = Date.parse(entry.timestamp);
      if (!Number.isFinite(ms) || ms < cutoff || ms > now) return false;
      if (targetTime && !matchesTimeOfDayUtc(entry.timestamp, targetTime)) return false;
      if (filter.milestonesOnly) return false;
      if (!filter.entryKinds.includes(entry.kind)) return false;
      if (entry.kind === 'position') return entry.position === 'Tummy';
      if (entry.kind === 'roll_alert' && filter.label === 'roll alert') return true;
      return filter.pattern.test(`${entry.kind} ${entry.detail ?? ''} ${entry.position ?? ''}`);
    })
    .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));

  const matchingClipIds = matchingClips.map((clip) => clip.id);
  const highlights: string[] = [];

  for (const clip of matchingClips.slice(0, 5)) {
    highlights.push(`Clip: ${clip.label} (${formatUtcTime(clip.createdAt)}${clip.milestone ? ', milestone' : ''})`);
  }
  for (const entry of matchingEntries.slice(0, Math.max(0, 5 - highlights.length))) {
    highlights.push(`Log: ${entry.detail ?? entry.kind} at ${formatUtcTime(entry.timestamp)}`);
  }

  const totalMatches = Math.max(matchingClips.length, matchingEntries.length);
  const windowDays = Math.round(windowMs / DAY_MS);
  const windowDesc = windowDays >= 2 ? `the past ${windowDays} days` : `the past ${Math.round(windowMs / HOUR_MS)}h`;

  let answer: string;
  if (totalMatches === 0) {
    answer = `No ${filter.label} events were detected in ${context.cameraName} during ${windowDesc}.`;
  } else {
    const latestTime = matchingClips[0]?.createdAt ?? matchingEntries[0]?.timestamp;
    const clipNote =
      matchingClips.length > 0
        ? ` ${matchingClips.length} saved clip${matchingClips.length === 1 ? ' is' : 's are'} ready to replay.`
        : '';
    answer =
      `Found ${totalMatches} ${filter.label} event${totalMatches === 1 ? '' : 's'} in ${context.cameraName} over ${windowDesc}` +
      (latestTime ? ` (most recent at ${formatUtcTime(latestTime)}).` : '.') +
      clipNote;
  }

  return {
    question,
    intent: 'events',
    answer,
    highlights,
    matchingClipIds,
    generatedAt: new Date(now).toISOString(),
  };
}

function answerPrivacyCheckins(
  question: string,
  normalized: string,
  context: SpatialQaContext,
  now: number,
): SpatialQaAnswer {
  const windowMs = parseWindowMs(normalized, 24 * HOUR_MS);
  const cutoff = now - windowMs;
  const targetTime = parseTimeOfDay(normalized);

  const viewerAuditKinds = new Set<AuditEntry['kind']>([
    'viewer_connected',
    'guest_viewer_connected',
    'guest_link_created',
    'guest_link_revoked',
    'privacy_toggled',
    'photo_taken',
  ]);

  const audits = (context.auditEntries ?? [])
    .filter((entry) => {
      const ms = Date.parse(entry.recordedAt);
      if (!Number.isFinite(ms) || ms < cutoff || ms > now) return false;
      if (!viewerAuditKinds.has(entry.kind)) return false;
      if (targetTime && !matchesTimeOfDayUtc(entry.recordedAt, targetTime)) return false;
      return true;
    })
    .sort((a, b) => Date.parse(b.recordedAt) - Date.parse(a.recordedAt));

  const checkIns = context.sleepEntries
    .filter((entry) => {
      if (entry.kind !== 'parent_checkin') return false;
      const ms = Date.parse(entry.timestamp);
      if (!Number.isFinite(ms) || ms < cutoff || ms > now) return false;
      if (targetTime && !matchesTimeOfDayUtc(entry.timestamp, targetTime)) return false;
      return true;
    })
    .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));

  const highlights: string[] = [];
  for (const checkIn of checkIns.slice(0, 4)) {
    highlights.push(`Parent check-in at ${formatUtcTime(checkIn.timestamp)}${checkIn.detail ? ` (${checkIn.detail})` : ''}`);
  }
  for (const audit of audits.slice(0, 4)) {
    const actor = audit.actor ? ` by ${audit.actor}` : '';
    const detail = audit.detail ? ` — ${audit.detail}` : '';
    highlights.push(`${audit.kind.replace(/_/g, ' ')}${actor} at ${formatUtcTime(audit.recordedAt)}${detail}`);
  }

  const totalActivity = checkIns.length + audits.length;
  const timeQualifier = targetTime ? ` around ${targetTime.label}` : '';
  let answer: string;

  if (totalActivity === 0) {
    answer = `No parent check-ins or camera views were logged for ${context.cameraName}${timeQualifier}.`;
  } else {
    const parts: string[] = [];
    if (checkIns.length > 0) {
      parts.push(
        `${checkIns.length} parent check-in${checkIns.length === 1 ? '' : 's'} (latest at ${formatUtcTime(checkIns[0].timestamp)})`,
      );
    }
    if (audits.length > 0) {
      const actors = [...new Set(audits.map((entry) => entry.actor).filter(Boolean))];
      const actorSummary = actors.length > 0 ? ` (${actors.join(', ')})` : '';
      parts.push(`${audits.length} audit/viewer event${audits.length === 1 ? '' : 's'}${actorSummary}`);
    }
    answer = `Yes — logged ${parts.join(' and ')} in ${context.cameraName}${timeQualifier}.`;
  }

  return {
    question,
    intent: 'privacy_checkins',
    answer,
    highlights,
    matchingClipIds: [],
    generatedAt: new Date(now).toISOString(),
  };
}

function answerClimate(
  question: string,
  normalized: string,
  context: SpatialQaContext,
  now: number,
): SpatialQaAnswer {
  const windowMs = parseWindowMs(normalized, 24 * HOUR_MS);
  const cutoff = now - windowMs;
  const climateLogs = context.sleepEntries.filter((entry) => {
    const ms = Date.parse(entry.timestamp);
    return Number.isFinite(ms) && ms >= cutoff && ms <= now &&
      (entry.kind === 'climate' || entry.tempF !== undefined || entry.humidityPct !== undefined);
  });

  const temps = climateLogs.map((entry) => entry.tempF).filter((val): val is number => typeof val === 'number');
  const humidities = climateLogs.map((entry) => entry.humidityPct).filter((val): val is number => typeof val === 'number');
  const climate = context.climate ?? null;
  const highlights: string[] = [];

  if (climate) {
    const tempText = climate.tempF !== undefined
      ? `${climate.tempF.toFixed(1)}°F`
      : climate.tempC !== undefined
        ? `${climate.tempC.toFixed(1)}°C`
        : null;
    const humText = climate.humidityPct !== undefined ? `${Math.round(climate.humidityPct)}% humidity` : null;
    const readings = [tempText, humText].filter(Boolean).join(', ');
    highlights.push(`Current: ${readings || climate.label} (${climate.comfort}${climate.stale ? ', stale reading' : ''})`);
  }

  if (temps.length > 0) {
    const minT = Math.min(...temps).toFixed(1);
    const maxT = Math.max(...temps).toFixed(1);
    highlights.push(`Logged temp range: ${minT}°F – ${maxT}°F (${temps.length} readings)`);
  }
  if (humidities.length > 0) {
    const minH = Math.round(Math.min(...humidities));
    const maxH = Math.round(Math.max(...humidities));
    highlights.push(`Logged humidity range: ${minH}% – ${maxH}%`);
  }

  if (!climate && temps.length === 0 && humidities.length === 0) {
    return {
      question,
      intent: 'climate',
      answer: `No temperature or humidity sensor readings are available for ${context.cameraName} yet.`,
      highlights,
      matchingClipIds: [],
      generatedAt: new Date(now).toISOString(),
    };
  }

  const latestTemp = climate?.tempF ?? temps.at(-1);
  const latestHumidity = climate?.humidityPct ?? humidities.at(-1);
  const pieces: string[] = [];
  if (latestTemp !== undefined) pieces.push(`${latestTemp.toFixed(1)}°F`);
  if (latestHumidity !== undefined) pieces.push(`${Math.round(latestHumidity)}% humidity`);
  const comfortNote = climate ? ` (${climate.comfort} — ${climate.label})` : '';
  const rangeNote = temps.length >= 2 ? ` Over the recent window it ranged from ${Math.min(...temps).toFixed(1)}°F to ${Math.max(...temps).toFixed(1)}°F.` : '';

  return {
    question,
    intent: 'climate',
    answer: `${context.cameraName} is ${pieces.join(' with ')}${comfortNote}.${rangeNote}`,
    highlights,
    matchingClipIds: [],
    generatedAt: new Date(now).toISOString(),
  };
}

function answerSpatialNodes(
  question: string,
  normalized: string,
  context: SpatialQaContext,
  now: number,
): SpatialQaAnswer {
  const nodes = context.nodes ?? [];
  const online = nodes.filter((node) => node.status === 'online');
  const stale = nodes.filter((node) => node.status === 'stale');
  const offline = nodes.filter((node) => node.status === 'offline');

  const recentHourCutoff = now - HOUR_MS;
  const recentAlerts = context.sleepEntries.filter((entry) => {
    const ms = Date.parse(entry.timestamp);
    return Number.isFinite(ms) && ms >= recentHourCutoff && ms <= now &&
      (entry.kind === 'sound_alert' || entry.kind === 'roll_alert' || entry.kind === 'custom_rule');
  });

  const highlights: string[] = [];
  for (const node of nodes.slice(0, 6)) {
    highlights.push(`${node.name} (${node.room}, ${node.role}): ${node.status}`);
  }

  const askingQuiet = /\b(?:quiet|silent|calm|peaceful)\b/.test(normalized);
  const quietNote =
    recentAlerts.length === 0
      ? 'Everything has been quiet over the past hour with 0 alerts.'
      : `There ${recentAlerts.length === 1 ? 'was 1 alert' : `were ${recentAlerts.length} alerts`} in the past hour.`;

  if (nodes.length === 0) {
    return {
      question,
      intent: 'spatial_nodes',
      answer: askingQuiet
        ? `${quietNote} No additional spatial sensor nodes are paired beyond ${context.cameraName}.`
        : `No external spatial sensor nodes are paired yet (monitoring locally with ${context.cameraName}). ${quietNote}`,
      highlights,
      matchingClipIds: [],
      generatedAt: new Date(now).toISOString(),
    };
  }

  const nodeSummary = `${online.length} of ${nodes.length} spatial node${nodes.length === 1 ? '' : 's'} online` +
    (offline.length > 0 ? `, ${offline.length} offline` : '') +
    (stale.length > 0 ? `, ${stale.length} stale` : '');

  return {
    question,
    intent: 'spatial_nodes',
    answer: askingQuiet ? `${quietNote} Home mesh status: ${nodeSummary}.` : `Home spatial mesh: ${nodeSummary}. ${quietNote}`,
    highlights,
    matchingClipIds: [],
    generatedAt: new Date(now).toISOString(),
  };
}

function formatElapsedAgo(iso: string, now: number): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const diffMinutes = Math.max(0, (now - ms) / MINUTE_MS);
  if (diffMinutes < 1) return 'just now';
  return `${formatDuration(diffMinutes)} ago`;
}

function answerCareLog(
  question: string,
  normalized: string,
  context: SpatialQaContext,
  now: number,
): SpatialQaAnswer {
  const windowMs = parseWindowMs(normalized, 48 * HOUR_MS);
  const cutoff = now - windowMs;
  const allCare = (context.careEvents ?? [])
    .filter((entry) => {
      const ms = Date.parse(entry.recordedAt);
      return Number.isFinite(ms) && ms >= cutoff && ms <= now;
    })
    .sort((a, b) => Date.parse(b.recordedAt) - Date.parse(a.recordedAt));

  const askingMeds = /\b(?:meds?\b|medic(?:ine|ation)\w*|tylenol|acetaminophen|motrin|advil|ibuprofen|vitamin\s*d|gas\s+drops?|gripe\s+water|saline|amoxicillin|probiotic\w*|pepcid|famotidine|benadryl|dose\w*|dosed)\b/.test(
    normalized,
  );
  const askingDiaper = /\b(?:diaper\w*|nappy|wet|dirty|poop\w*|stool|blowout)\b/.test(normalized);
  const askingFeed = /\b(?:feed\w*|fed\b|bottle\w*|formula|breast\s*milk|breastmilk|milk|nurs(?:e|ed|ing)|oz\b|ounces?)\b/.test(
    normalized,
  );

  const specificMedMatch = normalized.match(
    /\b(tylenol|acetaminophen|motrin|advil|ibuprofen|vitamin\s*d3?|gas\s+drops?|gripe\s+water|saline|amoxicillin|probiotic\w*|pepcid|famotidine|benadryl)\b/,
  );
  const specificMed = specificMedMatch?.[1];

  const highlights: string[] = [];

  if (askingMeds) {
    const meds = allCare.filter((entry) => entry.kind === 'meds');
    const filteredMeds = specificMed
      ? meds.filter((entry) =>
        new RegExp(specificMed.replace(/\s+/g, '\\s+'), 'i').test(
          `${entry.medName ?? ''} ${entry.summary} ${entry.rawText}`,
        ))
      : meds;

    for (const entry of (filteredMeds.length > 0 ? filteredMeds : meds).slice(0, 5)) {
      highlights.push(`${entry.summary} at ${formatUtcTime(entry.recordedAt)} (${formatElapsedAgo(entry.recordedAt, now)})`);
    }

    if (filteredMeds.length > 0) {
      const latest = filteredMeds[0];
      return {
        question,
        intent: 'care_log',
        answer: `Last ${specificMed ? latest.medName ?? specificMed : 'medication'} was ${latest.summary} at ${formatUtcTime(latest.recordedAt)} (${formatElapsedAgo(latest.recordedAt, now)}). ${filteredMeds.length} matching dose${filteredMeds.length === 1 ? '' : 's'} logged.`,
        highlights,
        matchingClipIds: [],
        generatedAt: new Date(now).toISOString(),
      };
    }

    if (context.careSummary?.lastMedsAt && !specificMed) {
      return {
        question,
        intent: 'care_log',
        answer: `Last medication was ${context.careSummary.lastMedSummary ?? 'logged'} at ${formatUtcTime(context.careSummary.lastMedsAt)} (${formatElapsedAgo(context.careSummary.lastMedsAt, now)}).`,
        highlights,
        matchingClipIds: [],
        generatedAt: new Date(now).toISOString(),
      };
    }

    const otherNote = meds.length > 0
      ? ` Most recent other medication was ${meds[0].summary} at ${formatUtcTime(meds[0].recordedAt)}.`
      : '';
    return {
      question,
      intent: 'care_log',
      answer: `No ${specificMed ?? 'medication'} doses were logged for ${context.cameraName} in this window.${otherNote}`,
      highlights,
      matchingClipIds: [],
      generatedAt: new Date(now).toISOString(),
    };
  }

  if (askingDiaper) {
    const diapers = allCare.filter((entry) => entry.kind === 'diaper');
    let wetCount = 0;
    let dirtyCount = 0;
    for (const entry of diapers) {
      if (entry.diaperKind === 'wet') wetCount++;
      else if (entry.diaperKind === 'dirty') dirtyCount++;
      else if (entry.diaperKind === 'both') {
        wetCount++;
        dirtyCount++;
      }
    }
    for (const entry of diapers.slice(0, 5)) {
      highlights.push(`${entry.summary} at ${formatUtcTime(entry.recordedAt)} (${formatElapsedAgo(entry.recordedAt, now)})`);
    }

    if (diapers.length > 0) {
      const latest = diapers[0];
      return {
        question,
        intent: 'care_log',
        answer: `Last diaper change was ${latest.summary} at ${formatUtcTime(latest.recordedAt)} (${formatElapsedAgo(latest.recordedAt, now)}). Total logged: ${diapers.length} (${wetCount} wet, ${dirtyCount} dirty).`,
        highlights,
        matchingClipIds: [],
        generatedAt: new Date(now).toISOString(),
      };
    }

    if (context.careSummary?.lastDiaperAt) {
      return {
        question,
        intent: 'care_log',
        answer: `Last diaper change was at ${formatUtcTime(context.careSummary.lastDiaperAt)} (${formatElapsedAgo(context.careSummary.lastDiaperAt, now)}). Total: ${context.careSummary.diaperCount} (${context.careSummary.wetDiapers} wet, ${context.careSummary.dirtyDiapers} dirty).`,
        highlights,
        matchingClipIds: [],
        generatedAt: new Date(now).toISOString(),
      };
    }

    return {
      question,
      intent: 'care_log',
      answer: `No diaper changes were logged for ${context.cameraName} in this window.`,
      highlights,
      matchingClipIds: [],
      generatedAt: new Date(now).toISOString(),
    };
  }

  if (askingFeed) {
    const feeds = allCare.filter((entry) => entry.kind === 'feed');
    let totalOz = 0;
    let totalMin = 0;
    for (const entry of feeds) {
      if (entry.amountOz !== undefined) totalOz += entry.amountOz;
      if (entry.durationMinutes !== undefined) totalMin += entry.durationMinutes;
    }
    for (const entry of feeds.slice(0, 5)) {
      highlights.push(`${entry.summary} at ${formatUtcTime(entry.recordedAt)} (${formatElapsedAgo(entry.recordedAt, now)})`);
    }

    if (feeds.length > 0) {
      const latest = feeds[0];
      const volumeNote = totalOz > 0 ? ` (${Math.round(totalOz * 10) / 10} oz total)` : totalMin > 0 ? ` (${Math.round(totalMin)} min nursing total)` : '';
      return {
        question,
        intent: 'care_log',
        answer: `Last feed was ${latest.summary} at ${formatUtcTime(latest.recordedAt)} (${formatElapsedAgo(latest.recordedAt, now)}). ${feeds.length} feed${feeds.length === 1 ? '' : 's'} logged${volumeNote}.`,
        highlights,
        matchingClipIds: [],
        generatedAt: new Date(now).toISOString(),
      };
    }

    if (context.careSummary?.lastFeedAt) {
      return {
        question,
        intent: 'care_log',
        answer: `Last feed was at ${formatUtcTime(context.careSummary.lastFeedAt)} (${formatElapsedAgo(context.careSummary.lastFeedAt, now)}). ${context.careSummary.feedCount} feed${context.careSummary.feedCount === 1 ? '' : 's'} logged.`,
        highlights,
        matchingClipIds: [],
        generatedAt: new Date(now).toISOString(),
      };
    }

    return {
      question,
      intent: 'care_log',
      answer: `No feeds were logged for ${context.cameraName} in this window.`,
      highlights,
      matchingClipIds: [],
      generatedAt: new Date(now).toISOString(),
    };
  }

  for (const entry of allCare.slice(0, 5)) {
    highlights.push(`${entry.summary} at ${formatUtcTime(entry.recordedAt)} (${formatElapsedAgo(entry.recordedAt, now)})`);
  }
  if (allCare.length === 0) {
    return {
      question,
      intent: 'care_log',
      answer: `No care log entries were recorded for ${context.cameraName} in this window.`,
      highlights,
      matchingClipIds: [],
      generatedAt: new Date(now).toISOString(),
    };
  }
  const latest = allCare[0];
  return {
    question,
    intent: 'care_log',
    answer: `Logged ${allCare.length} care event${allCare.length === 1 ? '' : 's'} in ${context.cameraName}; most recent was ${latest.summary} at ${formatUtcTime(latest.recordedAt)} (${formatElapsedAgo(latest.recordedAt, now)}).`,
    highlights,
    matchingClipIds: [],
    generatedAt: new Date(now).toISOString(),
  };
}

function answerGeneralSummary(question: string, context: SpatialQaContext, now: number): SpatialQaAnswer {
  const coach = getSleepCoach(context, now);
  const clips = context.clips ?? [];
  const nodes = context.nodes ?? [];
  const onlineNodes = nodes.filter((node) => node.status === 'online').length;
  const highlights: string[] = [];

  const sleepStatus = coach.currentlySleeping
    ? 'currently asleep'
    : coach.totalSleepMinutes24h > 0
      ? `awake (${formatDuration(coach.totalSleepMinutes24h)} slept in last 24h)`
      : 'no active sleep session logged';
  highlights.push(`Sleep: ${sleepStatus}`);

  if (context.climate) {
    const temp = context.climate.tempF !== undefined ? `${context.climate.tempF.toFixed(1)}°F` : context.climate.label;
    highlights.push(`Climate: ${temp} (${context.climate.comfort})`);
  }
  if (clips.length > 0) {
    highlights.push(`Saved clips: ${clips.length}`);
  }
  if (nodes.length > 0) {
    highlights.push(`Spatial nodes: ${onlineNodes}/${nodes.length} online`);
  }
  const latestCare = (context.careEvents ?? [])
    .filter((entry) => Number.isFinite(Date.parse(entry.recordedAt)))
    .sort((a, b) => Date.parse(b.recordedAt) - Date.parse(a.recordedAt))[0];
  if (latestCare) {
    highlights.push(`Latest care log: ${latestCare.summary} (${formatUtcTime(latestCare.recordedAt)})`);
  }

  const recentClipIds = clips
    .filter((clip) => Number.isFinite(Date.parse(clip.createdAt)))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .slice(0, 3)
    .map((clip) => clip.id);

  return {
    question,
    intent: 'general_summary',
    answer: `${context.cameraName} status: baby is ${sleepStatus}.${context.climate ? ` Room is ${context.climate.label}.` : ''}${nodes.length > 0 ? ` ${onlineNodes}/${nodes.length} sensors online.` : ''}`,
    highlights,
    matchingClipIds: recentClipIds,
    generatedAt: new Date(now).toISOString(),
  };
}

export function answerNurseryQuestion(question: string, context: SpatialQaContext): SpatialQaAnswer {
  const safeQuestion = typeof question === 'string' ? question.trim().slice(0, MAX_QUESTION_CHARS) : '';
  const now = typeof context.now === 'number' && Number.isFinite(context.now) ? context.now : Date.now();
  const safeContext: SpatialQaContext = {
    ...context,
    cameraName: typeof context.cameraName === 'string' && context.cameraName.trim() ? context.cameraName.trim() : 'Nursery',
    sleepEntries: Array.isArray(context.sleepEntries) ? context.sleepEntries : [],
    now,
  };
  const normalized = safeQuestion.toLowerCase().replace(/\s+/g, ' ');
  const intent = classifyIntent(normalized);

  switch (intent) {
    case 'sleep_summary':
      return answerSleepSummary(safeQuestion, normalized, safeContext, now);
    case 'next_nap':
      return answerNextNap(safeQuestion, safeContext, now);
    case 'events':
      return answerEvents(safeQuestion, normalized, safeContext, now);
    case 'privacy_checkins':
      return answerPrivacyCheckins(safeQuestion, normalized, safeContext, now);
    case 'climate':
      return answerClimate(safeQuestion, normalized, safeContext, now);
    case 'spatial_nodes':
      return answerSpatialNodes(safeQuestion, normalized, safeContext, now);
    case 'care_log':
      return answerCareLog(safeQuestion, normalized, safeContext, now);
    case 'general_summary':
      return answerGeneralSummary(safeQuestion, safeContext, now);
  }
}

export function createSpatialQaMcpHandler(
  getContext: () => SpatialQaContext | Promise<SpatialQaContext>,
): (args: { question?: unknown }) => Promise<SpatialQaMcpResult> {
  return async (args) => {
    const question = typeof args?.question === 'string' ? args.question : '';
    const context = await getContext();
    const answer = answerNurseryQuestion(question, context);
    const lines = [answer.answer, ...answer.highlights.map((item) => `- ${item}`)];
    if (answer.matchingClipIds.length > 0) {
      lines.push(`Matching clips: ${answer.matchingClipIds.join(', ')}`);
    }
    return {
      content: [{ type: 'text', text: lines.join('\n') }],
      structuredContent: answer,
    };
  };
}
