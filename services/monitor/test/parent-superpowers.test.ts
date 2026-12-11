import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { UNKNOWN_POSITION } from '@cunea/shared';
import type { SleepLogEntry, SleepSession } from '@cunea/shared';
import {
  CareLogStore,
  parseCareTranscript,
  transcribeLocalAudio,
} from '../src/care-logger.ts';
import {
  clampEscalationSeconds,
  NightShiftCoordinator,
} from '../src/night-shift.ts';
import type {
  CaregiverProfile,
  NightShiftConfig,
  PendingEscalation,
} from '../src/night-shift.ts';
import { analyzeSleepRecipe } from '../src/sleep-recipe.ts';

function makeTempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

interface FakeTimer {
  id: number;
  fireAt: number;
  fn: () => void;
  cleared: boolean;
}

function createFakeClock(startMs = Date.parse('2026-12-10T23:00:00Z')) {
  let nowMs = startMs;
  let nextId = 1;
  const timers: FakeTimer[] = [];

  return {
    now: () => nowMs,
    setTimer: (fn: () => void, delayMs: number): number => {
      const timer: FakeTimer = { id: nextId++, fireAt: nowMs + delayMs, fn, cleared: false };
      timers.push(timer);
      return timer.id;
    },
    clearTimer: (handle: unknown): void => {
      const match = timers.find((item) => item.id === handle);
      if (match) match.cleared = true;
    },
    advanceBy: (ms: number): void => {
      nowMs += ms;
      for (const timer of timers) {
        if (!timer.cleared && timer.fireAt <= nowMs) {
          timer.cleared = true;
          timer.fn();
        }
      }
    },
    activeTimerCount: () => timers.filter((item) => !item.cleared).length,
  };
}

const NIGHT_SHIFT_BASE_CONFIG: NightShiftConfig = {
  enabled: true,
  escalationSeconds: 45,
  autoSilenceOnAdultPresent: true,
  caregivers: [
    { id: 'alex', name: 'Alex', channel: 'pushover', contactHint: 'primary-phone' },
    { id: 'jordan', name: 'Jordan', channel: 'whatsapp', contactHint: 'partner-phone' },
  ],
  shifts: [
    { caregiverId: 'alex', startHour: 22, endHour: 2 },
    { caregiverId: 'jordan', startHour: 2, endHour: 6 },
  ],
};

// ---------------------------------------------------------------------------
// 1. NightShiftCoordinator tests
// ---------------------------------------------------------------------------

test('NightShiftCoordinator routes overnight shift wraps cleanly (22:00-02:00 vs 02:00-06:00)', async () => {
  const dir = await makeTempDir('cunea-night-shift-');
  try {
    const coordinator = new NightShiftCoordinator({
      dataDir: dir,
      initialConfig: NIGHT_SHIFT_BASE_CONFIG,
      getLocalHour: (ms) => new Date(ms).getUTCHours(),
    });

    const shiftAHours = ['2026-12-10T22:00:00Z', '2026-12-10T23:30:00Z', '2026-12-11T00:15:00Z', '2026-12-11T01:59:00Z'];
    for (const stamp of shiftAHours) {
      const duty = coordinator.getOnDuty(Date.parse(stamp));
      assert.equal(duty.primary?.id, 'alex', `expected alex on duty at ${stamp}`);
      assert.equal(duty.backup?.id, 'jordan', `expected jordan as backup at ${stamp}`);
    }

    const shiftBHours = ['2026-12-11T02:00:00Z', '2026-12-11T03:45:00Z', '2026-12-11T05:59:00Z'];
    for (const stamp of shiftBHours) {
      const duty = coordinator.getOnDuty(Date.parse(stamp));
      assert.equal(duty.primary?.id, 'jordan', `expected jordan on duty at ${stamp}`);
      assert.equal(duty.backup?.id, 'alex', `expected alex as backup at ${stamp}`);
    }

    // Outside configured night shift hours falls back cleanly to caregiver order.
    const daytime = coordinator.getOnDuty(Date.parse('2026-12-11T14:00:00Z'));
    assert.equal(daytime.activeSlot, null);
    assert.equal(daytime.primary?.id, 'alex');
    assert.equal(daytime.backup?.id, 'jordan');

    coordinator.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('NightShiftCoordinator clamps escalation timeout and auto-escalates to backup caregiver', async () => {
  assert.equal(clampEscalationSeconds(undefined), 45);
  assert.equal(clampEscalationSeconds(3), 10);
  assert.equal(clampEscalationSeconds(900), 600);
  assert.equal(clampEscalationSeconds(60), 60);

  const dir = await makeTempDir('cunea-night-shift-esc-');
  const clock = createFakeClock(Date.parse('2026-12-10T23:15:00Z'));
  const notifications: Array<{ caregiver: CaregiverProfile; alert: PendingEscalation; isEscalation: boolean }> = [];

  try {
    const coordinator = new NightShiftCoordinator({
      dataDir: dir,
      initialConfig: { ...NIGHT_SHIFT_BASE_CONFIG, escalationSeconds: 30 },
      now: clock.now,
      getLocalHour: (ms) => new Date(ms).getUTCHours(),
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      onNotify: (caregiver, alert, isEscalation) => {
        notifications.push({ caregiver, alert, isEscalation });
      },
    });

    const dispatched = coordinator.dispatchAlert({
      alertId: 'cry-1',
      kind: 'sound_alert',
      message: 'Sustained crying detected in nursery.',
    });

    assert.ok(dispatched);
    assert.equal(dispatched.primaryCaregiverId, 'alex');
    assert.equal(dispatched.backupCaregiverId, 'jordan');
    assert.equal(dispatched.escalated, false);
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].caregiver.id, 'alex');
    assert.equal(notifications[0].isEscalation, false);

    // Not yet escalated at 29 seconds.
    clock.advanceBy(29_000);
    assert.equal(notifications.length, 1);
    assert.equal(coordinator.getState().pending[0]?.escalated, false);

    // At 30 seconds, escalates automatically to Jordan.
    clock.advanceBy(1_000);
    assert.equal(notifications.length, 2);
    assert.equal(notifications[1].caregiver.id, 'jordan');
    assert.equal(notifications[1].isEscalation, true);
    assert.equal(notifications[1].alert.escalated, true);
    assert.equal(coordinator.getState().pending[0]?.escalated, true);

    coordinator.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('NightShiftCoordinator acknowledge ("I\'ve got it") cancels pending partner escalation', async () => {
  const dir = await makeTempDir('cunea-night-shift-ack-');
  const clock = createFakeClock(Date.parse('2026-12-11T03:10:00Z'));
  const notifications: Array<{ caregiverId: string; isEscalation: boolean }> = [];

  try {
    const coordinator = new NightShiftCoordinator({
      dataDir: dir,
      initialConfig: NIGHT_SHIFT_BASE_CONFIG,
      now: clock.now,
      getLocalHour: (ms) => new Date(ms).getUTCHours(),
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      onNotify: (caregiver, _alert, isEscalation) => {
        notifications.push({ caregiverId: caregiver.id, isEscalation });
      },
    });

    coordinator.dispatchAlert({
      alertId: 'roll-1',
      kind: 'roll_alert',
      message: 'Possible roll onto tummy.',
    });

    assert.equal(notifications.length, 1);
    assert.equal(notifications[0].caregiverId, 'jordan');
    assert.equal(clock.activeTimerCount(), 1);

    clock.advanceBy(15_000);
    const acked = coordinator.acknowledge('roll-1', 'Jordan', "I've got it");
    assert.equal(acked.length, 1);
    assert.equal(acked[0].acknowledgedBy, 'Jordan');
    assert.equal(acked[0].silencedReason, "I've got it");
    assert.equal(acked[0].escalated, false);
    assert.equal(clock.activeTimerCount(), 0);

    // Advancing past the original 45s escalation deadline must NOT wake Alex.
    clock.advanceBy(60_000);
    assert.equal(notifications.length, 1);
    assert.equal(coordinator.getState().pending.length, 0);
    assert.equal(coordinator.getState().history.length, 1);

    coordinator.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('NightShiftCoordinator auto-silences pending escalations when adult enters nursery', async () => {
  const dir = await makeTempDir('cunea-night-shift-adult-');
  const clock = createFakeClock(Date.parse('2026-12-10T22:30:00Z'));
  const notifications: Array<{ caregiverId: string; isEscalation: boolean }> = [];

  try {
    const coordinator = new NightShiftCoordinator({
      dataDir: dir,
      initialConfig: NIGHT_SHIFT_BASE_CONFIG,
      now: clock.now,
      getLocalHour: (ms) => new Date(ms).getUTCHours(),
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      onNotify: (caregiver, _alert, isEscalation) => {
        notifications.push({ caregiverId: caregiver.id, isEscalation });
      },
    });

    coordinator.dispatchAlert({ alertId: 'a1', kind: 'sound_alert', message: 'Crying' });
    coordinator.dispatchAlert({ alertId: 'a2', kind: 'roll_alert', message: 'Roll alert' });
    assert.equal(coordinator.getState().pending.length, 2);

    const silenced = coordinator.onAdultEnteredRoom();
    assert.equal(silenced.length, 2);
    for (const item of silenced) {
      assert.equal(item.silencedReason, 'adult_entered_room');
      assert.equal(item.escalated, false);
    }

    clock.advanceBy(120_000);
    assert.equal(notifications.length, 2);
    assert.equal(notifications.every((n) => !n.isEscalation), true);

    // When autoSilenceOnAdultPresent is disabled, escalations still fire.
    coordinator.updateConfig({ autoSilenceOnAdultPresent: false });
    coordinator.dispatchAlert({ alertId: 'a3', kind: 'sound_alert', message: 'Still crying' });
    assert.equal(coordinator.onAdultEnteredRoom().length, 0);
    clock.advanceBy(45_000);
    assert.equal(notifications.at(-1)?.isEscalation, true);
    assert.equal(notifications.at(-1)?.caregiverId, 'jordan');

    coordinator.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('NightShiftCoordinator persists config privately with 0600 file and 0700 directory permissions', async () => {
  const rootDir = await makeTempDir('cunea-night-shift-persist-');
  const dataDir = join(rootDir, 'private-data');
  try {
    const first = new NightShiftCoordinator({ dataDir });
    first.updateConfig({
      ...NIGHT_SHIFT_BASE_CONFIG,
      escalationSeconds: 5, // clamps to 10
    });
    first.dispose();

    const dirMode = (await stat(dataDir)).mode & 0o777;
    const fileMode = (await stat(join(dataDir, 'night-shift.json'))).mode & 0o777;
    assert.equal(dirMode, 0o700);
    assert.equal(fileMode, 0o600);

    const reloaded = new NightShiftCoordinator({ dataDir });
    const cfg = reloaded.getConfig();
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.escalationSeconds, 10);
    assert.equal(cfg.caregivers.length, 2);
    assert.equal(cfg.shifts.length, 2);
    reloaded.dispose();
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. parseCareTranscript, CareLogStore & transcribeLocalAudio tests
// ---------------------------------------------------------------------------

test('parseCareTranscript parses bottle feeds, nursing feeds, diapers, meds, and general notes', () => {
  const ts = '2026-12-11T03:15:00.000Z';

  const bottleOz = parseCareTranscript('Fed 4.5 ounces formula bottle', { recordedBy: 'Alex', recordedAt: ts });
  assert.equal(bottleOz.kind, 'feed');
  assert.equal(bottleOz.amountOz, 4.5);
  assert.equal(bottleOz.amountMl, undefined);
  assert.equal(bottleOz.recordedBy, 'Alex');
  assert.match(bottleOz.summary, /4\.5 oz/);

  const bottleMl = parseCareTranscript('120 ml pumped breast milk', { recordedAt: ts });
  assert.equal(bottleMl.kind, 'feed');
  assert.equal(bottleMl.amountMl, 120);
  assert.match(bottleMl.summary, /120 ml/);

  const nursingLeft = parseCareTranscript('Nursed 15 min on left side', { recordedAt: ts });
  assert.equal(nursingLeft.kind, 'feed');
  assert.equal(nursingLeft.durationMinutes, 15);
  assert.equal(nursingLeft.side, 'left');
  assert.match(nursingLeft.summary, /15 min/);
  assert.match(nursingLeft.summary, /left side/);

  const nursingBoth = parseCareTranscript('Breastfed both sides for 20 minutes', { recordedAt: ts });
  assert.equal(nursingBoth.kind, 'feed');
  assert.equal(nursingBoth.durationMinutes, 20);
  assert.equal(nursingBoth.side, 'both');

  const wetDiaper = parseCareTranscript('Changed a wet diaper', { recordedAt: ts });
  assert.equal(wetDiaper.kind, 'diaper');
  assert.equal(wetDiaper.diaperKind, 'wet');

  const dirtyDiaper = parseCareTranscript('Big poopy diaper blowout', { recordedAt: ts });
  assert.equal(dirtyDiaper.kind, 'diaper');
  assert.equal(dirtyDiaper.diaperKind, 'dirty');

  const bothDiaper = parseCareTranscript('Mixed wet and dirty diaper change', { recordedAt: ts });
  assert.equal(bothDiaper.kind, 'diaper');
  assert.equal(bothDiaper.diaperKind, 'both');

  const tylenol = parseCareTranscript('Gave 2.5 ml Tylenol for fever', { recordedAt: ts });
  assert.equal(tylenol.kind, 'meds');
  assert.equal(tylenol.medName, 'Tylenol');
  assert.equal(tylenol.dose, '2.5 ml');
  assert.match(tylenol.summary, /Tylenol 2\.5 ml/);

  const vitD = parseCareTranscript('Vitamin D 5 drops', { recordedAt: ts });
  assert.equal(vitD.kind, 'meds');
  assert.equal(vitD.medName, 'Vitamin D');
  assert.equal(vitD.dose, '5 drops');

  const motrin = parseCareTranscript('1.25 ml ibuprofen', { recordedAt: ts });
  assert.equal(motrin.kind, 'meds');
  assert.equal(motrin.medName, 'Ibuprofen');
  assert.equal(motrin.dose, '1.25 ml');

  const saline = parseCareTranscript('Saline spray before sleep', { recordedAt: ts });
  assert.equal(saline.kind, 'meds');
  assert.equal(saline.medName, 'Saline');

  const note = parseCareTranscript('Baby seemed slightly congested after waking up', { recordedAt: ts });
  assert.equal(note.kind, 'note');
  assert.equal(note.summary, 'Baby seemed slightly congested after waking up');
});

test('CareLogStore persists private 0600 JSONL, deletes entries, and builds 48h dossier summary', async () => {
  const rootDir = await makeTempDir('cunea-care-log-');
  const dataDir = join(rootDir, 'private');
  const nowMs = Date.parse('2026-12-11T08:00:00Z');
  const hour = 3_600_000;

  try {
    const store = await CareLogStore.open({ dataDir, now: () => nowMs });

    await store.logFromText('4 oz bottle', {
      recordedBy: 'Alex',
      recordedAt: new Date(nowMs - 10 * hour).toISOString(),
    });
    await store.logFromText('120 ml breast milk', {
      recordedBy: 'Jordan',
      recordedAt: new Date(nowMs - 6 * hour).toISOString(),
    });
    await store.logFromText('nursed 15 min right side', {
      recordedBy: 'Jordan',
      recordedAt: new Date(nowMs - 3 * hour).toISOString(),
    });
    await store.logFromText('wet diaper', {
      recordedAt: new Date(nowMs - 8 * hour).toISOString(),
    });
    await store.logFromText('poopy diaper', {
      recordedAt: new Date(nowMs - 4 * hour).toISOString(),
    });
    await store.logFromText('both wet and dirty diaper', {
      recordedAt: new Date(nowMs - 2 * hour).toISOString(),
    });
    const medAt = new Date(nowMs - 5 * hour).toISOString();
    await store.logFromText('Gave 2.5 ml Tylenol', {
      recordedBy: 'Alex',
      recordedAt: medAt,
    });
    const noteEntry = await store.logStructured({
      kind: 'note',
      summary: 'Calm after burping',
      recordedAt: new Date(nowMs - 1 * hour).toISOString(),
    });
    // Entry older than 48 hours must be excluded from 48h dossier summary.
    await store.logFromText('5 oz bottle', {
      recordedAt: new Date(nowMs - 60 * hour).toISOString(),
    });

    const fileMode = (await stat(store.filePath)).mode & 0o777;
    assert.equal(fileMode, 0o600);

    const recent24 = await store.recent(24, 5);
    assert.equal(recent24.length, 5);
    assert.equal(recent24[0].id, noteEntry.id);

    const summary = await store.summarizeForDossier(48);
    assert.equal(summary.feedCount, 3);
    // 4 oz + 120 ml (~4.06 oz) = 8.06 oz; 4 * 29.5735 + 120 = 238.3 ml
    assert.ok(summary.totalOz > 8.0 && summary.totalOz < 8.15);
    assert.ok(summary.totalMl > 238.0 && summary.totalMl < 238.5);
    assert.equal(summary.totalNursingMinutes, 15);
    assert.equal(summary.diaperCount, 3);
    assert.equal(summary.wetDiapers, 2); // 1 wet + 1 both
    assert.equal(summary.dirtyDiapers, 2); // 1 dirty + 1 both
    assert.equal(summary.bothDiapers, 1);
    assert.equal(summary.medCount, 1);
    assert.equal(summary.lastMedsAt, medAt);
    assert.equal(summary.lastMedSummary, 'Meds: Tylenol 2.5 ml');
    assert.equal(summary.noteCount, 1);

    const deleted = await store.deleteEntry(noteEntry.id);
    assert.equal(deleted, true);
    assert.equal(await store.deleteEntry('nonexistent-id'), false);

    const afterDelete = await store.summarizeForDossier(48);
    assert.equal(afterDelete.noteCount, 0);
    assert.equal((await stat(store.filePath)).mode & 0o777, 0o600);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
});

test('transcribeLocalAudio invokes whisper-cli cleanly and handles missing binary gracefully', async () => {
  const captured: Array<{ file: string; args: readonly string[] }> = [];
  const result = await transcribeLocalAudio('/tmp/sample-3am-voice.wav', {
    modelPath: '/tmp/ggml-base.en.bin',
    language: 'en',
    execImpl: async (file, args) => {
      captured.push({ file, args });
      return {
        stdout: '[00:00:00.000 --> 00:00:03.200]   Fed 4 oz bottle\n[00:00:03.200 --> 00:00:05.000]   wet diaper\n',
      };
    },
  });

  assert.equal(captured.length, 1);
  assert.equal(captured[0].file, 'whisper-cli');
  assert.deepEqual(captured[0].args, [
    '-f', '/tmp/sample-3am-voice.wav', '-nt', '-m', '/tmp/ggml-base.en.bin', '-l', 'en',
  ]);
  assert.equal(result.transcript, 'Fed 4 oz bottle wet diaper');

  await assert.rejects(
    () => transcribeLocalAudio('/tmp/sample-3am-voice.wav', {
      execImpl: async () => {
        const error = new Error('spawn whisper-cli ENOENT') as NodeJS.ErrnoException;
        error.code = 'ENOENT';
        throw error;
      },
    }),
    /not installed or not on PATH/i,
  );
});

// ---------------------------------------------------------------------------
// 3. analyzeSleepRecipe tests (synthetic 14-night dataset)
// ---------------------------------------------------------------------------

test('analyzeSleepRecipe identifies optimal temp, humidity, sound, and high-temp wake-up multiplier across 14 nights', () => {
  const baseMs = Date.parse('2026-11-26T22:00:00Z');
  const dayMs = 24 * 3_600_000;
  const minMs = 60_000;

  const sleepEntries: SleepLogEntry[] = [];
  const sessions: SleepSession[] = [];
  const soundHistory: Array<{ timestamp: string; sound: string }> = [];

  function addNight(
    nightIndex: number,
    durationMinutes: number,
    wakeCount: number,
    tempF: number,
    humidityPct: number,
    sound: string | null,
  ) {
    const startMs = baseMs + nightIndex * dayMs;
    const endMs = startMs + durationMinutes * minMs;
    sessions.push({
      startIso: new Date(startMs).toISOString(),
      endIso: new Date(endMs).toISOString(),
      durationMinutes,
      kind: 'overnight',
      wakeCount,
    });
    // Record two climate samples during the night.
    sleepEntries.push(
      {
        cameraId: 'crib',
        timestamp: new Date(startMs + 15 * minMs).toISOString(),
        kind: 'climate',
        tempF,
        humidityPct,
      },
      {
        cameraId: 'crib',
        timestamp: new Date(startMs + Math.floor(durationMinutes / 2) * minMs).toISOString(),
        kind: 'climate',
        tempF,
        humidityPct,
      },
    );
    if (sound !== null) {
      soundHistory.push({
        timestamp: new Date(startMs + 5 * minMs).toISOString(),
        sound,
      });
    }
  }

  // 6 optimal nights: 68-70°F, 40-55% humidity, brown noise -> 240 min avg, 1.0 avg wake-ups
  for (let i = 0; i < 6; i++) {
    addNight(i, 240, 1, 69, 48, 'brown');
  }
  // 4 warm-ish nights: 70-72°F, 40-55% humidity, pink noise -> 185 min avg, 1.5 avg wake-ups
  for (let i = 6; i < 10; i++) {
    addNight(i, 185, i % 2 === 0 ? 1 : 2, 71, 46, 'pink');
  }
  // 4 hot dry silent nights: > 72°F, < 40% humidity, silence -> 125 min avg, 2.25 avg wake-ups (2.25x wake-ups)
  for (let i = 10; i < 14; i++) {
    addNight(i, 125, i === 10 ? 3 : 2, 74, 34, null);
  }

  const report = analyzeSleepRecipe({
    sleepEntries,
    sessions,
    soundHistory,
    now: baseMs + 15 * dayMs,
  });

  assert.equal(report.totalSessionsAnalyzed, 14);
  assert.equal(report.confidence, 'high');

  // Optimal temperature band
  assert.equal(report.optimalTemperature?.bucket, '68–70°F');
  assert.equal(report.optimalTemperature?.sessionCount, 6);
  assert.equal(report.optimalTemperature?.avgStretchMinutes, 240);
  assert.equal(report.optimalTemperature?.avgWakeUps, 1);
  assert.equal(report.optimalTemperature?.confidence, 'high');

  // Optimal humidity band
  assert.equal(report.optimalHumidity?.bucket, '40–55%');
  assert.equal(report.optimalHumidity?.sessionCount, 10);
  assert.equal(report.optimalHumidity?.confidence, 'high');

  // Optimal sound curtain
  assert.equal(report.optimalSound?.bucket, 'brown');
  assert.equal(report.optimalSound?.sessionCount, 6);
  assert.equal(report.optimalSound?.avgStretchMinutes, 240);
  assert.equal(report.optimalSound?.confidence, 'high');

  // Silence bucket accurately captured for nights without sound entries
  const silenceBucket = report.soundBuckets.find((b) => b.bucket === 'silence');
  assert.ok(silenceBucket);
  assert.equal(silenceBucket.sessionCount, 4);
  assert.equal(silenceBucket.confidence, 'medium');

  // Optimal combined recipe
  assert.equal(report.optimalRecipe?.temperatureBand, '68–70°F');
  assert.equal(report.optimalRecipe?.humidityBand, '40–55%');
  assert.equal(report.optimalRecipe?.sound, 'brown');
  assert.equal(report.optimalRecipe?.avgStretchMinutes, 240);

  // Actionable insights (1-4 strings) include optimal stretch and > 72°F wake-up multiplier
  assert.ok(report.insights.length >= 2 && report.insights.length <= 4);
  assert.ok(
    report.insights.some((line) => /240 min/.test(line) && /68–70°F/.test(line) && /brown noise/i.test(line)),
    `expected optimal stretch insight, got: ${JSON.stringify(report.insights)}`,
  );
  assert.ok(
    report.insights.some((line) => /above 72°F/i.test(line) && /2\.3×/.test(line)),
    `expected high-temp wake-up multiplier insight, got: ${JSON.stringify(report.insights)}`,
  );
});

test('analyzeSleepRecipe derives sessions from raw SleepLogEntry logs and prevents 1-session outliers from winning', () => {
  const baseMs = Date.parse('2026-12-01T22:00:00Z');
  const minMs = 60_000;
  const dayMs = 24 * 3_600_000;
  const entries: SleepLogEntry[] = [];
  const soundHistory: Array<{ timestamp: string; sound: string }> = [];

  function addRawSleepNight(dayOffset: number, durationMinutes: number, tempF: number, sound: string) {
    const startMs = baseMs + dayOffset * dayMs;
    for (let m = 0; m < durationMinutes; m += 10) {
      entries.push({
        cameraId: 'crib',
        timestamp: new Date(startMs + m * minMs).toISOString(),
        kind: 'position',
        position: 'Back',
      });
    }
    entries.push(
      {
        cameraId: 'crib',
        timestamp: new Date(startMs + 10 * minMs).toISOString(),
        kind: 'climate',
        tempF,
        humidityPct: 48,
      },
      {
        cameraId: 'crib',
        timestamp: new Date(startMs + durationMinutes * minMs).toISOString(),
        kind: 'position',
        position: UNKNOWN_POSITION,
      },
    );
    soundHistory.push({ timestamp: new Date(startMs).toISOString(), sound });
  }

  // 2 solid nights at 69°F (200 min each) -> medium confidence
  addRawSleepNight(0, 200, 69, 'brown');
  addRawSleepNight(1, 200, 69, 'brown');
  // 1 outlier night at 66°F (300 min) -> low confidence; must NOT beat the >= 2 session bucket
  addRawSleepNight(2, 300, 66, 'rain');

  const report = analyzeSleepRecipe({
    sleepEntries: entries,
    soundHistory,
    now: baseMs + 4 * dayMs,
  });

  assert.equal(report.totalSessionsAnalyzed, 3);
  assert.equal(report.optimalTemperature?.bucket, '68–70°F');
  assert.equal(report.optimalTemperature?.confidence, 'medium');
  assert.equal(report.optimalSound?.bucket, 'brown');

  const empty = analyzeSleepRecipe({ sleepEntries: [], now: baseMs });
  assert.equal(empty.totalSessionsAnalyzed, 0);
  assert.equal(empty.optimalRecipe, null);
  assert.equal(empty.insights.length, 1);
});
