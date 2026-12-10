import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { SleepLog, summarizeSleep } from '../src/sleep-log.ts';
import type { SleepLogEntry } from '../src/sleep-log.ts';

const minute = 60_000;
const retention = 14 * 24 * 60 * minute;
const start = Date.parse('2026-12-09T01:00:00Z');

function event(
  minutes: number, kind: SleepLogEntry['kind'], fields: Partial<SleepLogEntry> = {},
): SleepLogEntry {
  return { timestamp: new Date(start + minutes * minute).toISOString(), cameraId: 'crib', kind, ...fields };
}

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'cunea-sleep-log-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, '.cunea', 'sleep-log.jsonl');
}

test('sleep log appends private JSONL, survives reopening and reads by camera', async (t) => {
  const path = await fixture(t);
  const now = () => start + 60 * minute;
  const log = await SleepLog.open(path, now);
  assert.deepEqual(await log.read(), []);
  const entries = [
    event(0, 'position', { position: 'Back' }),
    event(1, 'climate', { cameraId: 'other', detail: 'Room warmed up', tempF: 75, humidityPct: 48 }),
    event(2, 'sound_alert', { detail: 'Possible crying\nAudio peaked', db: -19 }),
    event(3, 'gesture', { detail: 'Wave' }),
  ];
  await Promise.all(entries.map((entry) => log.append(entry)));
  await assert.rejects(log.append({ ...entries[0], timestamp: 'bad date' }), /invalid sleep log entry/i);
  const contents = await readFile(path, 'utf8');
  assert.ok(contents.endsWith('\n'));
  assert.deepEqual(contents.trimEnd().split('\n').map((line) => JSON.parse(line)), entries);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await stat(dirname(path))).mode & 0o777, 0o700);

  await chmod(path, 0o644);
  const reopened = await SleepLog.open(path, now);
  assert.deepEqual(await reopened.read(), entries);
  assert.deepEqual(await reopened.read('other'), [entries[1]]);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
});

test('sleep log prunes strictly older than 14 days on open, append sweeps and reads', async (t) => {
  const path = await fixture(t);
  await mkdir(dirname(path), { recursive: true });
  let now = start;
  const boundary = event(-retention / minute, 'position', { position: 'Back' });
  const older = { ...boundary, timestamp: new Date(start - retention - 1).toISOString() };
  const recent = event(0, 'parent_checkin');
  // Include a malformed last line to exercise recovery after an interrupted append.
  await writeFile(path, [older, boundary, recent].map((entry) => JSON.stringify(entry) + '\n').join('') + '{"ts":');
  const log = await SleepLog.open(path, () => now);
  assert.deepEqual(await log.read(), [boundary, recent]);
  assert.equal(await readFile(path, 'utf8'), [boundary, recent].map((entry) => JSON.stringify(entry) + '\n').join(''));
  await log.append(older);
  assert.deepEqual(await log.read(), [boundary, recent]);

  now += 60 * minute;
  const next = event(60, 'stirring');
  await log.append(next);
  assert.equal(await readFile(path, 'utf8'), [recent, next].map((entry) => JSON.stringify(entry) + '\n').join(''));
  now += retention;
  assert.deepEqual(await log.read(), [next]);
  now += 1;
  assert.deepEqual(await log.read(), []);
  assert.equal(await readFile(path, 'utf8'), '');
});

test('summary weights positions by time and counts in-window alerts and check-ins', () => {
  const entries = [
    event(90, 'position', { position: 'Tummy' }),
    event(45, 'position', { position: 'Can’t tell' }),
    event(7, 'parent_checkin'),
    event(9, 'roll_alert'),
    event(10, 'position', { position: 'Back' }),
    event(11, 'custom_rule'),
    event(0, 'sound_alert'),
    event(-15, 'roll_alert'),
    event(-10, 'position', { position: 'Back' }),
    event(30, 'position', { position: 'Side' }),
    event(51, 'position', { position: 'Tummy' }),
  ];
  const before = structuredClone(entries);
  const summary = summarizeSleep(entries, start, start + 60 * minute);
  assert.equal(summary.windowHours, 1);
  assert.equal(summary.totalTrackedMinutes, 60);
  assert.deepEqual(summary.positionBreakdown, { backPct: 50, sidePct: 25, tummyPct: 15, unknownPct: 10 });
  assert.equal(summary.rollAlerts, 1);
  assert.equal(summary.soundAlerts, 1);
  assert.equal(summary.parentCheckIns, 1);
  assert.equal(summary.customRuleAlerts, 1);
  assert.deepEqual(summary.wakeCorrelations, []);
  assert.deepEqual(summary.recentEntries, entries.filter(({ timestamp }) =>
    Date.parse(timestamp) >= start && Date.parse(timestamp) <= start + 60 * minute)
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp)));
  assert.deepEqual(entries, before);
});

test('summary correlates only earlier same-camera sounds within three minutes of a possible wake-up', () => {
  const entries = [
    event(-3, 'sound_alert'),
    event(-1, 'position', { position: 'Back' }),
    event(0, 'position', { position: 'Side' }),
    event(0, 'stirring'),
    event(4, 'climate', { db: -26 }),
    event(6, 'stirring'),
    event(9, 'sound_alert', { cameraId: 'other' }),
    event(9, 'climate', { db: -27 }),
    event(10, 'position', { position: 'Tummy' }),
    event(10, 'sound_alert'),
    event(10.5, 'position', { position: 'Can’t tell' }),
    event(11, 'position', { position: 'Side' }),
  ];
  const summary = summarizeSleep(entries, start, start + 20 * minute);
  assert.deepEqual(summary.wakeCorrelations, ['2 of 3 possible wake-ups followed a loud room sound']);
  assert.deepEqual(summarizeSleep([
    event(2, 'sound_alert'), event(2, 'stirring'), event(5.01, 'stirring'),
  ], start, start + 10 * minute).wakeCorrelations, []);
  assert.deepEqual(summarizeSleep([
    event(2, 'sound_alert'), event(3, 'sound_alert'), event(3, 'stirring'),
  ], start, start + 10 * minute).wakeCorrelations, ['1 possible wake-up followed a loud room sound']);
});

test('summary leaves unobserved time untracked and caps its recent list at 40 events', () => {
  const end = start + 60 * minute;
  const empty = summarizeSleep([event(2, 'gesture')], start, end);
  assert.equal(empty.totalTrackedMinutes, 0);
  assert.deepEqual(empty.positionBreakdown, { backPct: 0, sidePct: 0, tummyPct: 0, unknownPct: 0 });
  const entries = Array.from({ length: 45 }, (_, i) => event(i, 'climate'));
  const summary = summarizeSleep([...entries, event(40, 'position', { position: 'Back' })], start, end);
  assert.equal(summary.totalTrackedMinutes, 20);
  assert.equal(summary.positionBreakdown.backPct, 100);
  assert.equal(summary.recentEntries.length, 40);
  assert.deepEqual(summary.recentEntries[0], entries[44]);
  assert.deepEqual(summary.recentEntries.at(-1), entries[6]);
  assert.throws(() => summarizeSleep([], end, start), RangeError);
});
