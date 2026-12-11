import assert from 'node:assert/strict';
import { test } from 'node:test';
import { UNKNOWN_POSITION } from '@cunea/shared';
import { analyzeSleepCoach } from '../src/sleep-coach.ts';
import type { SleepLogEntry } from '../src/sleep-log.ts';

const base = Date.parse('2026-12-10T00:00:00Z');
const minute = 60_000;
const at = (minutes: number) => base + minutes * minute;
const iso = (minutes: number) => new Date(at(minutes)).toISOString();

function entry(minutes: number, kind: SleepLogEntry['kind'], fields: Partial<SleepLogEntry> = {}): SleepLogEntry {
  return { cameraId: 'crib', timestamp: iso(minutes), kind, ...fields };
}

function positions(start: number, end: number, step = 10): SleepLogEntry[] {
  const result: SleepLogEntry[] = [];
  for (let time = start; time < end; time += step) {
    result.push(entry(time, 'position', { position: result.length % 2 ? 'Side' : 'Back' }));
  }
  return result;
}

function endedBout(start: number, end: number, step?: number): SleepLogEntry[] {
  return [...positions(start, end, step), entry(end, 'position', { position: UNKNOWN_POSITION })];
}

test('infers overnight and multi-nap sleep, filters micro-bouts, and blends wake windows', () => {
  const entries = [
    ...endedBout(-240, 360), ...endedBout(480, 510), ...endedBout(540, 548), ...endedBout(630, 670),
    entry(667, 'sound_alert', { detail: 'outside_rumble' }),
    entry(665, 'stirring'),
    entry(712, 'position', { position: 'Tummy' }), // Future readings cannot change the report.
  ].reverse();
  const report = analyzeSleepCoach(entries, { now: at(700), babyAgeMonths: 7 });
  assert.deepEqual(report.sessions, [
    { startIso: iso(-240), endIso: iso(360), durationMinutes: 600, kind: 'overnight', wakeCount: 1 },
    { startIso: iso(480), endIso: iso(510), durationMinutes: 30, kind: 'nap', wakeCount: 1 },
    {
      startIso: iso(630), endIso: iso(670), durationMinutes: 40, kind: 'nap', wakeCount: 2,
      wakingSound: 'outside_rumble',
    },
  ]);
  assert.equal(report.totalSleepMinutes24h, 670);
  assert.equal(report.longestStretchMinutes, 600);
  assert.equal(report.napCount24h, 2);
  assert.equal(report.averageWakeWindowMinutes, 120);
  assert.equal(report.currentlySleeping, false);
  assert.equal(report.currentStateSinceIso, iso(670));
  assert.equal(report.generatedAt, iso(700));
  assert.deepEqual(report.nextNapWindow, {
    wakeWindowMinutes: 143, confidence: 'medium',
    earliestIso: iso(798), idealIso: iso(813), latestIso: iso(828),
    rationale: 'Average of the baseline and observed pre-nap wake windows from the past seven days.',
  });
});

test('reports a current bout and withholds a prediction while the crib evidence remains fresh', () => {
  const entries = [...endedBout(410, 440), ...positions(600, 625)];
  const report = analyzeSleepCoach(entries, { now: at(635) });
  assert.equal(report.currentlySleeping, true);
  assert.equal(report.currentStateSinceIso, iso(600));
  assert.equal(report.nextNapWindow, null);
  assert.deepEqual(report.sessions.at(-1), {
    startIso: iso(600), endIso: iso(635), durationMinutes: 35, kind: 'nap', wakeCount: 0,
  });

  const stale = analyzeSleepCoach(entries, { now: at(636) });
  assert.equal(stale.currentlySleeping, false);
  assert.equal(stale.currentStateSinceIso, null);
  assert.equal(stale.nextNapWindow, null);
  assert.equal(stale.sessions.at(-1)?.endIso, iso(620));
});

test('brief crying counts as one disturbance and sustained crying and check-ins end bouts', () => {
  const cry = (time: number) => entry(time, 'sound_alert', { detail: 'baby_cry' });
  const entries = [
    ...positions(480, 560),
    cry(491), cry(495), // A short series does not split the first nap.
    cry(522), cry(527), cry(533),
    entry(561, 'parent_checkin'),
  ];
  const report = analyzeSleepCoach(entries, { now: at(570), babyAgeMonths: 1 });
  assert.deepEqual(report.sessions, [
    {
      startIso: iso(480), endIso: iso(522), durationMinutes: 42, kind: 'nap',
      wakingSound: 'baby_cry', wakeCount: 2,
    },
    { startIso: iso(540), endIso: iso(561), durationMinutes: 21, kind: 'nap', wakeCount: 1 },
  ]);
  assert.equal(report.currentStateSinceIso, iso(561));
});

test('a reading gap splits bouts and incidental activity from another camera does not fill it', () => {
  const report = analyzeSleepCoach([
    ...positions(480, 500),
    entry(501, 'position', { position: 'Tummy', cameraId: 'hall' }),
    entry(503, 'climate', { tempF: 70 }),
    ...endedBout(510, 535),
  ], { now: at(540) });
  assert.deepEqual(report.sessions.map(({ durationMinutes }) => durationMinutes), [10, 25]);
  assert.equal(report.sessions[0].endIso, iso(490));
  assert.equal(report.averageWakeWindowMinutes, null);
  assert.equal(report.nextNapWindow?.wakeWindowMinutes, 120);
});

test('clips totals at 24 hours, classifies long daytime sleep as overnight and honors UTC night hours', () => {
  const partial = analyzeSleepCoach(endedBout(-300, 180), { now: at(1380) });
  assert.equal(partial.sessions[0].durationMinutes, 480);
  assert.equal(partial.totalSleepMinutes24h, 240);
  assert.equal(partial.longestStretchMinutes, 240);
  assert.equal(partial.nextNapWindow?.idealIso, iso(300));
  const long = analyzeSleepCoach(endedBout(480, 720), { now: at(725) });
  assert.equal(long.sessions[0].kind, 'overnight');
  const short = analyzeSleepCoach(endedBout(660, 680), { now: at(685), nightStartHour: 11, nightEndHour: 12 });
  assert.equal(short.sessions[0].kind, 'overnight');
  const old = analyzeSleepCoach(endedBout(-300, 180), { now: at(1621) });
  assert.equal(old.nextNapWindow, null);
  assert.equal(old.currentStateSinceIso, null);
});

test('uses the baseline at each age threshold until enough observed naps exist', () => {
  for (const [babyAgeMonths, baseline] of [[0, 75], [2.9, 75], [3, 120], [6, 165], [9, 210], [14, 270]]) {
    const report = analyzeSleepCoach(endedBout(600, 620), { now: at(625), babyAgeMonths });
    assert.equal(report.nextNapWindow?.wakeWindowMinutes, baseline);
    assert.equal(report.nextNapWindow?.confidence, 'low');
  }
});

test('empty and unusable logs have no inferred sleep or wake state', () => {
  const expected = {
    sessions: [], totalSleepMinutes24h: 0, napCount24h: 0, longestStretchMinutes: 0,
    averageWakeWindowMinutes: null, currentlySleeping: false, currentStateSinceIso: null,
    nextNapWindow: null, generatedAt: iso(700),
  };
  assert.deepEqual(analyzeSleepCoach([], { now: at(700) }), expected);
  assert.deepEqual(analyzeSleepCoach([
    entry(620, 'position', { position: 'Back', timestamp: 'invalid' }),
    entry(680, 'sound_alert'), entry(696, 'position', { position: 'Back' }),
  ], { now: at(700) }), expected);
});
