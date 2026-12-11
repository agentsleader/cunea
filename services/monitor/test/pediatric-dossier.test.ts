import assert from 'node:assert/strict';
import { test } from 'node:test';
import { UNKNOWN_POSITION } from '@cunea/shared';
import { buildPediatricDossier } from '../src/pediatric-dossier.ts';
import type { SleepCoachReport } from '../src/sleep-coach.ts';
import type { SleepLogEntry } from '../src/sleep-log.ts';

const now = Date.parse('2026-12-10T12:00:00Z');
const hour = 3_600_000;
const iso = (hoursAgo: number) => new Date(now - hoursAgo * hour).toISOString();
const cameraName = 'Nursery';

function log(hoursAgo: number, kind: SleepLogEntry['kind'], fields: Partial<SleepLogEntry> = {}): SleepLogEntry {
  return { timestamp: iso(hoursAgo), cameraId: 'crib', kind, ...fields };
}

test('defaults to a 48-hour inclusive window and orders classified symptoms chronologically', () => {
  const sleepEntries = [
    log(1, 'sound_alert'),
    log(47, 'sound_alert', { detail: 'baby_cry' }),
    log(48, 'sound_alert', { detail: 'cough_or_gag' }),
    log(49, 'roll_alert'),
    log(-1, 'sound_alert', { detail: 'cough_or_gag' }),
    log(0, 'roll_alert'),
    log(30, 'sound_alert', { detail: 'white_noise' }),
    log(22, 'roll_alert'),
    log(19, 'stirring'),
    log(19, 'position', { position: 'Side' }),
    log(19.1, 'position', { position: 'Back' }),
    log(18, 'position', { position: UNKNOWN_POSITION }),
    log(17, 'parent_checkin'),
    log(16, 'custom_rule', { detail: 'This is not a symptom event' }),
    log(7, 'sound_alert', { detail: 'Coughing or gagging' }),
  ];
  const report = buildPediatricDossier({ cameraName, generatedAt: now, sleepEntries });
  assert.equal(report.generatedAt, iso(0));
  assert.equal(report.windowHours, 48);
  assert.equal(report.cameraName, cameraName);
  assert.deepEqual(report.symptomCounts, { coughOrGag: 2, cryAlerts: 2, rollAlerts: 2, wakeUps: 1 });
  assert.deepEqual(report.timeline.map(({ timestamp, kind }) => [timestamp, kind]), [
    [iso(48), 'coughOrGag'], [iso(47), 'cryAlerts'], [iso(22), 'rollAlerts'], [iso(19), 'wakeUps'],
    [iso(7), 'coughOrGag'], [iso(1), 'cryAlerts'], [iso(0), 'rollAlerts'],
  ]);
  assert.match(report.html, /2 possible cough or gag events/);
  assert.doesNotMatch(report.html, /This is not a symptom event/);
});

test('caps the window at fourteen days and includes only local clips recorded inside it', () => {
  const clips = [
    { id: '00000002', createdAt: iso(0), durationSeconds: 27.5 },
    { id: '00000001', createdAt: iso(336), durationSeconds: 12 },
    { id: '00000003', createdAt: iso(337), durationSeconds: 12 },
    { id: '00000004', createdAt: iso(-1), durationSeconds: 12 },
    { id: '../00000005', createdAt: iso(3), durationSeconds: 12 },
  ];
  const report = buildPediatricDossier({
    cameraName, generatedAt: iso(0), windowHours: 400, clips,
    sleepEntries: [log(336, 'roll_alert'), log(337, 'roll_alert')],
  });
  assert.equal(report.windowHours, 336);
  assert.equal(report.symptomCounts.rollAlerts, 1);
  assert.deepEqual(report.attachedClips, [
    { id: '00000001', durationSeconds: 12 }, { id: '00000002', durationSeconds: 27.5 },
  ]);
  assert.match(report.html, /<code>00000002<\/code> · 27\.5 seconds/);
});

test('summarizes climate measurements and in-window steady breathing estimates', () => {
  const report = buildPediatricDossier({
    cameraName, generatedAt: new Date(now),
    sleepEntries: [log(1, 'climate', { tempF: 70, humidityPct: 50 }), log(20, 'climate', { humidityPct: 46 }),
      log(50, 'climate', { tempF: 90, humidityPct: 80 })],
    climate: [
      { recordedAt: iso(1), tempF: 70, humidityPct: 50 },
      { recordedAt: iso(2), tempC: 20, humidityPct: 60 },
      { recordedAt: iso(4), tempF: 72, humidityPct: 40 },
      { recordedAt: iso(-1), tempF: 99 },
    ],
    breathing: [
      { updatedAt: iso(3), state: 'steady', breathsPerMinute: 26 },
      { updatedAt: iso(1), state: 'paused_or_uncertain', breathsPerMinute: null },
      { updatedAt: iso(2), state: 'steady', breathsPerMinute: 30 },
      { updatedAt: iso(49), state: 'steady', breathsPerMinute: 80 },
      { updatedAt: iso(1.5), state: 'motion', breathsPerMinute: 90 },
    ],
  });
  assert.deepEqual(report.climateSummary, {
    temperatureF: { min: 68, max: 72, avg: 70, samples: 3 },
    humidityPct: { min: 40, max: 60, avg: 49, samples: 4 },
  });
  assert.deepEqual(report.breathingSummary, {
    disclaimer: 'Wellness estimate only — not a medical device', samples: 4,
    breathsPerMinute: { min: 26, max: 30, avg: 28, samples: 2 }, latestState: 'Signal paused or uncertain',
  });
  assert.match(report.html, /Wellness estimate only — not a medical device/);
  assert.match(report.html, /Avg 70\.0 °F/);
  assert.match(report.html, /Avg 28\.0 breaths\/min/);
});

test('clips sleep highlights to the dossier period and can infer them from positions', () => {
  const sleepCoach: SleepCoachReport = {
    sessions: [
      { startIso: iso(2), endIso: iso(0.5), durationMinutes: 90, kind: 'nap', wakeCount: 1 },
      { startIso: iso(8), endIso: iso(3), durationMinutes: 300, kind: 'overnight', wakeCount: 1 },
    ],
    totalSleepMinutes24h: 390, napCount24h: 1, longestStretchMinutes: 300, averageWakeWindowMinutes: null,
    currentlySleeping: false, currentStateSinceIso: iso(0.5), nextNapWindow: null, generatedAt: iso(0),
  };
  const report = buildPediatricDossier({ cameraName, generatedAt: now, windowHours: 1, sleepEntries: [], sleepCoach });
  assert.deepEqual(report.sleepHighlights, { totalSleepMinutes: 30, napCount: 1, longestStretchMinutes: 30 });
  const inferred = buildPediatricDossier({
    cameraName, generatedAt: now,
    sleepEntries: [log(1, 'position', { position: 'Back' }), log(0.8, 'position', { position: 'Back' }),
      log(0.6, 'position', { position: UNKNOWN_POSITION })],
  });
  assert.deepEqual(inferred.sleepHighlights, { totalSleepMinutes: 24, napCount: 1, longestStretchMinutes: 24 });
});

test('strictly escapes display text and omits unknown, private and raw source fields', () => {
  const privateValue = 'dossier-private-canary';
  const payload = '<script>alert("x" & \'y\')</script>';
  const input = {
    cameraName: 'Crib ' + payload,
    notes: [payload, '<img src=x onerror=alert(1)>'],
    generatedAt: now,
    sleepEntries: [log(1, 'sound_alert', { detail: 'cough_or_gag ' + privateValue, cameraId: privateValue })],
    cameraProfile: { host: '192.168.1.20', username: privateValue, password: privateValue },
    climate: { recordedAt: iso(1), tempF: 71, source: privateValue },
    breathing: { updatedAt: iso(2), state: 'steady' as const, breathsPerMinute: 30, reason: privateValue },
    clips: [{ id: 'aabbccdd', durationSeconds: 12, createdAt: iso(1), path: privateValue, label: privateValue }],
  };
  const report = buildPediatricDossier(input);
  assert.equal(report.symptomCounts.coughOrGag, 1);
  assert.match(report.html, /&lt;script&gt;alert\(&quot;x&quot; &amp; &#39;y&#39;\)&lt;\/script&gt;/);
  assert.match(report.html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(report.html, /<(?:script|img|iframe|link)\b|https?:\/\//i);
  assert.match(report.html, /@media print/);
  assert.match(report.html, /default-src 'none'/);
  assert.ok(!JSON.stringify(report).includes(privateValue));
  assert.ok(!JSON.stringify(report).includes(input.cameraProfile.host));
});

test('empty dossiers still render printable sections with unavailable measurements', () => {
  const report = buildPediatricDossier({ cameraName, generatedAt: iso(0), sleepEntries: [] });
  assert.deepEqual(report.timeline, []);
  assert.deepEqual(report.attachedClips, []);
  assert.deepEqual(report.climateSummary, { temperatureF: null, humidityPct: null });
  assert.equal(report.breathingSummary.samples, 0);
  assert.equal(report.breathingSummary.breathsPerMinute, null);
  assert.match(report.html, /No symptom events in this period/);
  assert.match(report.html, /Wellness estimate only — not a medical device/);
});
