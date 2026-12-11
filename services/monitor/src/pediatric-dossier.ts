import { UNKNOWN_POSITION } from '@cunea/shared';
import type { BreathingReading } from '@cunea/shared';
import type { CareDossierSummary } from './care-logger.ts';
import type { EventClipRecord } from './ring-buffer.ts';
import { analyzeSleepCoach } from './sleep-coach.ts';
import type { SleepCoachReport } from './sleep-coach.ts';
import type { SleepLogEntry } from './sleep-log.ts';

const HOUR = 3_600_000;
const WELLNESS = 'Wellness estimate only — not a medical device';

export interface DossierClimateReading {
  recordedAt: string;
  tempF?: number;
  tempC?: number;
  humidityPct?: number;
}

export type DossierBreathingReading = Pick<BreathingReading, 'updatedAt' | 'state' | 'breathsPerMinute'>;
type DossierClip = Pick<EventClipRecord, 'id' | 'createdAt' | 'durationSeconds'>;

export interface PediatricDossierInput {
  cameraName: string;
  windowHours?: number;
  generatedAt?: Date | string | number;
  sleepEntries: readonly SleepLogEntry[];
  sleepCoach?: SleepCoachReport;
  clips?: readonly DossierClip[];
  climate?: DossierClimateReading | readonly DossierClimateReading[];
  breathing?: DossierBreathingReading | readonly DossierBreathingReading[];
  notes?: string | readonly string[];
  careSummary?: CareDossierSummary;
}

interface MeasurementSummary {
  min: number;
  max: number;
  avg: number;
  samples: number;
}

type SymptomKind = 'coughOrGag' | 'cryAlerts' | 'rollAlerts' | 'wakeUps';

interface SymptomEvent {
  timestamp: string;
  kind: SymptomKind;
  label: string;
}

export interface PediatricDossier {
  generatedAt: string;
  windowHours: number;
  cameraName: string;
  summary: string;
  symptomCounts: Record<SymptomKind, number>;
  sleepHighlights: { totalSleepMinutes: number; napCount: number; longestStretchMinutes: number };
  climateSummary: { temperatureF: MeasurementSummary | null; humidityPct: MeasurementSummary | null };
  breathingSummary: {
    disclaimer: typeof WELLNESS;
    samples: number;
    breathsPerMinute: MeasurementSummary | null;
    latestState: string | null;
  };
  timeline: SymptomEvent[];
  attachedClips: Pick<DossierClip, 'id' | 'durationSeconds'>[];
  careSummary?: CareDossierSummary;
  html: string;
}

function arrayOf<T>(value: T | readonly T[] | undefined): readonly T[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value as T];
}

function measure(values: Iterable<number | null | undefined>): MeasurementSummary | null {
  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  let samples = 0;
  for (const value of values) {
    if (typeof value !== 'number' || !Number.isFinite(value)) continue;
    min = Math.min(min, value);
    max = Math.max(max, value);
    sum += value;
    samples++;
  }
  return samples ? { min, max, avg: sum / samples, samples } : null;
}

function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

function timestampLabel(timestamp: string): string {
  return timestamp.slice(0, 16).replace('T', ' ') + ' UTC';
}

function statsText(stats: MeasurementSummary | null, unit: string) {
  if (!stats) return 'No readings in this period.';
  return `Min ${stats.min.toFixed(1)} · Max ${stats.max.toFixed(1)} · Avg ${stats.avg.toFixed(1)} ${unit} (${stats.samples} readings)`;
}

const breathingStates: Record<BreathingReading['state'], string> = {
  calibrating: 'Calibrating', steady: 'Steady signal', motion: 'Motion detected',
  paused_or_uncertain: 'Signal paused or uncertain',
};

function sanitizeCareSummary(summary: CareDossierSummary | undefined): CareDossierSummary | undefined {
  if (!summary || typeof summary !== 'object') return undefined;
  const num = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
  const iso = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value))
    ? new Date(Date.parse(value)).toISOString()
    : null;
  return {
    windowHours: num(summary.windowHours),
    generatedAt: iso(summary.generatedAt) ?? new Date().toISOString(),
    totalEntries: Math.floor(num(summary.totalEntries)),
    feedCount: Math.floor(num(summary.feedCount)),
    totalOz: num(summary.totalOz),
    totalMl: num(summary.totalMl),
    totalNursingMinutes: num(summary.totalNursingMinutes),
    diaperCount: Math.floor(num(summary.diaperCount)),
    wetDiapers: Math.floor(num(summary.wetDiapers)),
    dirtyDiapers: Math.floor(num(summary.dirtyDiapers)),
    bothDiapers: Math.floor(num(summary.bothDiapers)),
    medCount: Math.floor(num(summary.medCount)),
    noteCount: Math.floor(num(summary.noteCount)),
    lastFeedAt: iso(summary.lastFeedAt),
    lastDiaperAt: iso(summary.lastDiaperAt),
    lastMedsAt: iso(summary.lastMedsAt),
    lastMedSummary: typeof summary.lastMedSummary === 'string' && summary.lastMedSummary.trim()
      ? summary.lastMedSummary.trim().slice(0, 240)
      : null,
  };
}

function renderCareSummarySection(careSummary: CareDossierSummary | undefined): string {
  if (!careSummary) return '';
  const feedParts = [`${careSummary.feedCount} feed${careSummary.feedCount === 1 ? '' : 's'}`];
  if (careSummary.totalOz > 0) feedParts.push(`${careSummary.totalOz} oz (${careSummary.totalMl} ml)`);
  if (careSummary.totalNursingMinutes > 0) feedParts.push(`${careSummary.totalNursingMinutes} min nursing`);
  if (careSummary.lastFeedAt) feedParts.push(`last at ${timestampLabel(careSummary.lastFeedAt)}`);

  const diaperParts = [
    `${careSummary.diaperCount} diaper${careSummary.diaperCount === 1 ? '' : 's'}`,
    `${careSummary.wetDiapers} wet`,
    `${careSummary.dirtyDiapers} dirty`,
  ];
  if (careSummary.lastDiaperAt) diaperParts.push(`last at ${timestampLabel(careSummary.lastDiaperAt)}`);

  const medParts = [`${careSummary.medCount} dose${careSummary.medCount === 1 ? '' : 's'}`];
  if (careSummary.lastMedSummary) medParts.push(careSummary.lastMedSummary);
  if (careSummary.lastMedsAt) medParts.push(`last at ${timestampLabel(careSummary.lastMedsAt)}`);

  return `<section><h2>Care log</h2>
<p><strong>Feeds</strong> ${escapeHtml(feedParts.join(' · '))}</p>
<p><strong>Diapers</strong> ${escapeHtml(diaperParts.join(' · '))}</p>
<p><strong>Medications</strong> ${escapeHtml(medParts.join(' · '))}</p></section>`;
}

function render(report: Omit<PediatricDossier, 'html'>, start: number, notes: readonly string[]): string {
  const {
    cameraName, generatedAt, summary, timeline, attachedClips, sleepHighlights, climateSummary, breathingSummary,
    careSummary,
  } = report;
  const rows = timeline.map(({ timestamp, label }) =>
    `<tr><td>${escapeHtml(timestampLabel(timestamp))}</td><td>${escapeHtml(label)}</td></tr>`).join('\n');
  const clips = attachedClips.map(({ id, durationSeconds }) =>
    `<li><code>${escapeHtml(id)}</code> · ${escapeHtml(String(durationSeconds))} seconds</li>`).join('\n');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Pediatrician symptom dossier</title>
<style>
:root { font-family: system-ui, sans-serif; color: #1b2936; background: #f2f4f6; line-height: 1.55; }
body { margin: 0; }
main { box-sizing: border-box; max-width: 54rem; margin: 0 auto; padding: 2rem; background: white; }
header { border-bottom: 2px solid #1b2936; padding-bottom: 1rem; }
h1, h2, p { margin: 0 0 .55rem; }
h1 { font-size: 1.9rem; }
h2 { font-size: 1.15rem; }
section { margin-top: 1.25rem; overflow-wrap: anywhere; }
table { width: 100%; border-collapse: collapse; }
th, td { border-bottom: 1px solid #c8ced3; padding: .45rem .65rem; text-align: left; }
th:first-child, td:first-child { width: 12rem; }
.note { white-space: pre-wrap; }
@media print {
  @page { margin: 16mm; }
  :root { color: black; background: white; font-size: 10pt; }
  main { padding: 0; max-width: none; }
  h2 { break-after: avoid; }
  tr { break-inside: avoid; }
  thead { display: table-header-group; }
}
</style>
</head>
<body><main>
<header><h1>Pediatrician symptom dossier</h1>
<p>${escapeHtml(cameraName)}</p>
<p>${escapeHtml(timestampLabel(new Date(start).toISOString()))} to ${escapeHtml(timestampLabel(generatedAt))}</p>
</header>
<section><h2>Observations</h2><p>${escapeHtml(summary)}</p></section>
<section><h2>Estimated sleep</h2>
<p>${escapeHtml(sleepHighlights.totalSleepMinutes.toFixed(0))} minutes of sleep · ${escapeHtml(String(sleepHighlights.napCount))} naps · Longest stretch ${escapeHtml(sleepHighlights.longestStretchMinutes.toFixed(0))} minutes</p></section>
<section><h2>Room climate</h2>
<p><strong>Temperature</strong> ${escapeHtml(statsText(climateSummary.temperatureF, '°F'))}</p>
<p><strong>Humidity</strong> ${escapeHtml(statsText(climateSummary.humidityPct, '%'))}</p></section>
<section><h2>Breathing</h2><p><strong>${escapeHtml(breathingSummary.disclaimer)}</strong></p>
<p>${escapeHtml(breathingSummary.latestState ?? 'No breathing observations in this period.')}</p>
${breathingSummary.breathsPerMinute ? `<p>${escapeHtml(statsText(breathingSummary.breathsPerMinute, 'breaths/min'))}</p>` : ''}</section>
<section><h2>Symptom timeline</h2>
${rows ? `<table><thead><tr><th scope="col">Time</th><th scope="col">Observation</th></tr></thead><tbody>${rows}</tbody></table>`
    : '<p>No symptom events in this period.</p>'}</section>
${renderCareSummarySection(careSummary)}
<section><h2>Local clips</h2>${clips ? `<ul>${clips}</ul>` : '<p>No clips attached.</p>'}</section>
${notes.length ? `<section><h2>Caregiver notes</h2>${notes.map((note) => `<p class="note">${escapeHtml(note)}</p>`).join('')}</section>` : ''}
</main></body>
</html>`;
}

export function buildPediatricDossier(input: PediatricDossierInput): PediatricDossier {
  const { cameraName, sleepEntries } = input;
  const now = new Date(input.generatedAt ?? Date.now()).getTime();
  const generatedAt = new Date(now).toISOString();
  const requestedHours = input.windowHours ?? 48;
  const windowHours = Number.isFinite(requestedHours) && requestedHours > 0 ? Math.min(requestedHours, 336) : 48;
  const start = now - HOUR * windowHours;
  const inWindow = (time: number) => time >= start && time <= now;
  const entries = sleepEntries.map((entry) => ({ entry, time: Date.parse(entry.timestamp) }))
    .filter(({ time }) => time <= now).sort((a, b) => a.time - b.time);
  const symptomCounts = { coughOrGag: 0, cryAlerts: 0, rollAlerts: 0, wakeUps: 0 };
  const timeline: SymptomEvent[] = [];
  const add = (time: number, kind: SymptomKind, label: string) => {
    symptomCounts[kind]++;
    timeline.push({ timestamp: new Date(time).toISOString(), kind, label });
  };
  const climate = new Map<string, DossierClimateReading>();
  const addClimate = (time: number, tempF?: number, humidityPct?: number) => {
    if (inWindow(time)) climate.set(JSON.stringify([time, tempF, humidityPct]), {
      recordedAt: new Date(time).toISOString(), tempF, humidityPct,
    });
  };
  const lastPosition = new Map<string, { value: SleepLogEntry['position']; time: number }>();
  const lastWake = new Map<string, number>();

  for (const { entry, time } of entries) {
    let possibleWake = entry.kind === 'stirring';
    if (entry.kind === 'position' && entry.position) {
      const previous = lastPosition.get(entry.cameraId);
      possibleWake = !!previous && time - previous.time <= 15 * 60_000 && previous.value !== UNKNOWN_POSITION &&
        entry.position !== UNKNOWN_POSITION && previous.value !== entry.position;
      lastPosition.set(entry.cameraId, { value: entry.position, time });
    }
    if (!inWindow(time)) continue;
    if (entry.kind === 'roll_alert') add(time, 'rollAlerts', 'Roll alert');
    if (entry.kind === 'sound_alert') {
      const detail = entry.detail?.replaceAll('_', ' ');
      if (detail && /\b(?:cough|coughing|gag|gagging)\b/i.test(detail)) {
        add(time, 'coughOrGag', 'Possible cough or gag');
      } else if (!detail || /\bcr(?:y|ies|ying)\b/i.test(detail)) {
        add(time, 'cryAlerts', detail ? 'Possible crying' : 'Possible crying or loud sound');
      }
    }
    if (possibleWake && lastWake.get(entry.cameraId) !== time) {
      lastWake.set(entry.cameraId, time);
      add(time, 'wakeUps', 'Possible wake-up');
    }
    if (entry.kind === 'climate') addClimate(time, entry.tempF, entry.humidityPct);
  }

  for (const reading of arrayOf(input.climate)) {
    const temp = reading.tempF ?? (reading.tempC === undefined ? undefined : reading.tempC * 9 / 5 + 32);
    addClimate(Date.parse(reading.recordedAt), temp, reading.humidityPct);
  }
  const readings = [...climate.values()];
  const climateSummary = {
    temperatureF: measure(readings.map(({ tempF }) => tempF)),
    humidityPct: measure(readings.map(({ humidityPct }) => humidityPct)),
  };
  const breathing = arrayOf(input.breathing).map((reading) => ({ reading, time: Date.parse(reading.updatedAt) }))
    .filter(({ time }) => inWindow(time)).sort((a, b) => a.time - b.time);
  const latest = breathing.at(-1)?.reading;
  const breathingSummary: PediatricDossier['breathingSummary'] = {
    disclaimer: WELLNESS,
    samples: breathing.length,
    breathsPerMinute: measure(breathing.filter(({ reading }) => reading.state === 'steady' && (reading.breathsPerMinute ?? 0) > 0)
      .map(({ reading }) => reading.breathsPerMinute)),
    latestState: latest && Object.hasOwn(breathingStates, latest.state) ? breathingStates[latest.state] : null,
  };
  const attachedClips = (input.clips ?? []).filter((clip) => /^[a-f0-9-]{8,64}$/.test(clip.id) &&
    Number.isFinite(clip.durationSeconds) && clip.durationSeconds >= 0 && inWindow(Date.parse(clip.createdAt)))
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
    .map(({ id, durationSeconds }) => ({ id, durationSeconds }));
  const sleepHighlights = { totalSleepMinutes: 0, napCount: 0, longestStretchMinutes: 0 };
  for (const session of (input.sleepCoach ?? analyzeSleepCoach(sleepEntries, { now })).sessions) {
    const minutes = (Math.min(now, Date.parse(session.endIso)) - Math.max(start, Date.parse(session.startIso))) / 60_000;
    if (!(minutes > 0)) continue;
    sleepHighlights.totalSleepMinutes += minutes;
    if (session.kind === 'nap') sleepHighlights.napCount++;
    sleepHighlights.longestStretchMinutes = Math.max(sleepHighlights.longestStretchMinutes, minutes);
  }
  const careSummary = sanitizeCareSummary(input.careSummary);
  const summary = `${symptomCounts.coughOrGag} possible cough or gag events · ${symptomCounts.cryAlerts} crying or loud-sound alerts · ${symptomCounts.rollAlerts} roll alerts · ${symptomCounts.wakeUps} possible wake-ups`;
  const report: Omit<PediatricDossier, 'html'> = {
    generatedAt, windowHours, cameraName, summary, symptomCounts, sleepHighlights, climateSummary,
    breathingSummary, timeline, attachedClips,
    ...(careSummary !== undefined && { careSummary }),
  };
  return { ...report, html: render(report, start, arrayOf(input.notes)) };
}
