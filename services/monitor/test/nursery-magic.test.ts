import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { UNKNOWN_POSITION } from '@cunea/shared';
import type { AuditEntry, EventClipRecord, NurseryClimate, SleepLogEntry, SpatialNodeSummary } from '@cunea/shared';
import { AirGapTracker, TallyLightController } from '../src/privacy-telemetry.ts';
import {
  answerNurseryQuestion,
  createSpatialQaMcpHandler,
  SPATIAL_QA_MCP_TOOL,
} from '../src/spatial-qa.ts';
import type { SpatialQaContext } from '../src/spatial-qa.ts';
import {
  buildMorningHighlightReel,
  GrowthTimelapseStore,
  MAX_TIMELAPSE_FRAME_BYTES,
} from '../src/timelapse-reel.ts';

const exec = promisify(execFile);

async function makeScratchDir(t: TestContext, prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function makeSyntheticJpeg(dir: string, filename: string, color: string): Promise<Buffer> {
  const filePath = join(dir, filename);
  await exec('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-f', 'lavfi', '-i', `color=c=${color}:s=160x120:d=1`,
    '-frames:v', '1',
    '-q:v', '4',
    filePath,
  ]);
  return readFile(filePath);
}

async function makeSyntheticMp4(dir: string, filename: string, color: string, durationSeconds: number): Promise<string> {
  const filePath = join(dir, filename);
  await exec('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-f', 'lavfi', '-i', `color=c=${color}:s=160x120:r=15:d=${durationSeconds}`,
    '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${durationSeconds}`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-shortest',
    '-movflags', '+faststart',
    filePath,
  ]);
  return filePath;
}

test('GrowthTimelapseStore handles daily dedup, 0600 permissions, path traversal rejection, and real FFmpeg MP4 export', { timeout: 25_000 }, async (t) => {
  const dataDir = await makeScratchDir(t, 'cunea-timelapse-data-');
  const mediaDir = await makeScratchDir(t, 'cunea-timelapse-media-');
  const store = new GrowthTimelapseStore(dataDir);

  const [jpgDay1, jpgDay2, jpgDay3, jpgBlack] = await Promise.all([
    makeSyntheticJpeg(mediaDir, 'day1.jpg', '0x4488cc'),
    makeSyntheticJpeg(mediaDir, 'day2.jpg', '0x66aa88'),
    makeSyntheticJpeg(mediaDir, 'day3.jpg', '0xcc8844'),
    makeSyntheticJpeg(mediaDir, 'black.jpg', 'black'),
  ]);

  // Reject invalid JPEG SOI and oversized frames.
  await assert.rejects(store.recordDailyFrame('Nursery Cam', Buffer.from('not-a-jpeg')), /SOI/);
  await assert.rejects(
    store.recordDailyFrame('Nursery Cam', Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(MAX_TIMELAPSE_FRAME_BYTES)])),
    /8 MiB/,
  );

  // Dark frame rejected when minLuminance threshold is set.
  const darkSkipped = await store.recordDailyFrame('Nursery Cam', jpgBlack, {
    date: new Date('2026-06-01T12:00:00Z'),
    minLuminance: 20,
  });
  assert.equal(darkSkipped.saved, false);
  assert.equal(darkSkipped.skippedReason, 'too_dark');

  // Record Day 1, then verify dedup skips second write unless force: true.
  const day1 = await store.recordDailyFrame('Nursery Cam', jpgDay1, { date: new Date('2026-06-01T09:00:00Z') });
  assert.equal(day1.saved, true);
  assert.equal(day1.cameraId, 'nursery-cam');
  assert.equal(day1.date, '2026-06-01');
  assert.equal((await stat(day1.path)).mode & 0o777, 0o600);
  assert.equal((await stat(join(dataDir, 'timelapse'))).mode & 0o777, 0o700);
  assert.equal((await stat(join(dataDir, 'timelapse', 'nursery-cam'))).mode & 0o777, 0o700);

  const dedup = await store.recordDailyFrame('Nursery Cam', jpgDay2, { date: new Date('2026-06-01T15:00:00Z') });
  assert.equal(dedup.saved, false);
  assert.equal(dedup.skippedReason, 'already_recorded');
  assert.deepEqual(await store.readDayFrame('Nursery Cam', '2026-06-01'), jpgDay1);

  const forced = await store.recordDailyFrame('Nursery Cam', jpgDay2, {
    date: new Date('2026-06-01T16:00:00Z'),
    force: true,
  });
  assert.equal(forced.saved, true);
  assert.deepEqual(await store.readDayFrame('Nursery Cam', '2026-06-01'), jpgDay2);

  // Record Day 2 and Day 3 (out of order to verify chronological listing).
  await store.recordDailyFrame('Nursery Cam', jpgDay3, { date: new Date('2026-06-03T10:00:00Z') });
  await store.recordDailyFrame('Nursery Cam', jpgDay1, { date: new Date('2026-06-02T10:00:00Z') });

  const listing = await store.listDays('Nursery Cam');
  assert.equal(listing.cameraId, 'nursery-cam');
  assert.equal(listing.totalDays, 3);
  assert.equal(listing.firstDate, '2026-06-01');
  assert.equal(listing.lastDate, '2026-06-03');
  assert.deepEqual(listing.days.map((d) => d.date), ['2026-06-01', '2026-06-02', '2026-06-03']);

  // Missing valid date returns null.
  assert.equal(await store.readDayFrame('Nursery Cam', '2026-06-04'), null);

  // Strict path traversal & invalid calendar date rejection.
  for (const badDate of ['../2026-06-01', '2026-06-01/../../etc/passwd', '2026-02-30', '2026-13-01', 'not-a-date', '2026-6-1']) {
    await assert.rejects(store.readDayFrame('Nursery Cam', badDate), /Invalid/);
  }

  // Symlinked day frame is never followed by readDayFrame.
  const decoy = join(mediaDir, 'decoy.jpg');
  await writeFile(decoy, jpgDay1);
  await symlink(decoy, join(dataDir, 'timelapse', 'nursery-cam', '2026-06-05.jpg'));
  assert.equal(await store.readDayFrame('Nursery Cam', '2026-06-05'), null);

  // Real FFmpeg MP4 export from the 3 daily JPEGs.
  const exported = await store.exportTimelapseMp4('Nursery Cam', { fps: 2 });
  assert.equal(exported.frameCount, 3);
  assert.equal(exported.fps, 2);
  assert.equal(exported.firstDate, '2026-06-01');
  assert.equal(exported.lastDate, '2026-06-03');
  assert.equal((await stat(exported.path)).mode & 0o777, 0o600);

  const mp4Bytes = await readFile(exported.path);
  assert.equal(mp4Bytes.toString('ascii', 4, 8), 'ftyp');
  assert.ok(mp4Bytes.indexOf('moov') > 0 && mp4Bytes.indexOf('moov') < mp4Bytes.indexOf('mdat'));

  const { stdout } = await exec('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=codec_name,pix_fmt:format=duration', '-of', 'json', exported.path,
  ]);
  const parsed = JSON.parse(stdout) as { streams: { codec_name: string; pix_fmt: string }[]; format: { duration: string } };
  assert.equal(parsed.streams[0]?.codec_name, 'h264');
  assert.equal(parsed.streams[0]?.pix_fmt, 'yuv420p');
  assert.ok(Number(parsed.format.duration) >= 1.0);
});

test('buildMorningHighlightReel prioritizes recent clips and stitches 2 synthetic MP4s into a playable faststart MP4', { timeout: 25_000 }, async (t) => {
  const dir = await makeScratchDir(t, 'cunea-highlight-test-');
  const [clipOldPath, clipBabblePath, clipMilestonePath] = await Promise.all([
    makeSyntheticMp4(dir, 'old.mp4', 'red', 2),
    makeSyntheticMp4(dir, 'babble.mp4', 'blue', 2),
    makeSyntheticMp4(dir, 'milestone.mp4', 'green', 2),
  ]);

  const now = Date.parse('2026-12-11T08:00:00Z');
  const clipFiles = new Map<string, string>([
    ['clip-old', clipOldPath],
    ['clip-babble', clipBabblePath],
    ['clip-milestone', clipMilestonePath],
  ]);

  const clips: EventClipRecord[] = [
    {
      id: 'clip-old',
      cameraId: 'crib',
      reason: 'sound_alert',
      label: 'Old evening clip',
      createdAt: '2026-12-10T12:00:00Z', // 20h ago -> outside 14h window
      durationSeconds: 2,
      sizeBytes: (await stat(clipOldPath)).size,
      milestone: true,
    },
    {
      id: 'clip-milestone',
      cameraId: 'crib',
      reason: 'roll_alert',
      label: 'First morning roll',
      createdAt: '2026-12-11T07:15:00Z',
      durationSeconds: 2,
      sizeBytes: (await stat(clipMilestonePath)).size,
      milestone: true,
    },
    {
      id: 'clip-babble',
      cameraId: 'crib',
      reason: 'sound_alert',
      label: 'Morning babble and laugh',
      createdAt: '2026-12-11T06:45:00Z',
      durationSeconds: 2,
      sizeBytes: (await stat(clipBabblePath)).size,
      milestone: false,
    },
  ];

  const outPath = join(dir, 'morning-reel.mp4');
  const reel = await buildMorningHighlightReel(clips, {
    resolveClipPath: (clip) => clipFiles.get(clip.id) ?? null,
    outPath,
    windowHours: 14,
    maxClips: 8,
    now,
  });

  // Chronological order of the 2 eligible recent clips; old clip excluded.
  assert.deepEqual(reel.clipIds, ['clip-babble', 'clip-milestone']);
  assert.equal(reel.clipCount, 2);
  assert.equal(reel.durationSeconds, 4);
  assert.equal((await stat(reel.path)).mode & 0o777, 0o600);

  const bytes = await readFile(reel.path);
  assert.equal(bytes.toString('ascii', 4, 8), 'ftyp');
  assert.ok(bytes.indexOf('moov') > 0 && bytes.indexOf('moov') < bytes.indexOf('mdat'));

  const { stdout } = await exec('ffprobe', [
    '-v', 'error', '-show_entries', 'stream=codec_name:format=duration', '-of', 'json', reel.path,
  ]);
  const info = JSON.parse(stdout) as { streams: { codec_name: string }[]; format: { duration: string } };
  assert.equal(info.streams[0]?.codec_name, 'h264');
  assert.ok(Number(info.format.duration) >= 3.5 && Number(info.format.duration) <= 4.6);
});

test('answerNurseryQuestion handles all 6 natural-language intents, fallback, and MCP tool helper', async () => {
  const now = Date.parse('2026-12-11T09:00:00Z');
  const base = Date.parse('2026-12-10T21:00:00Z');
  const min = 60_000;
  const iso = (offsetMins: number) => new Date(base + offsetMins * min).toISOString();

  const sleepEntries: SleepLogEntry[] = [];
  // Overnight sleep from 21:00 to 07:00 (600 mins) with a 03:05 check-in / stirring and a cough.
  for (let m = 0; m < 600; m += 10) {
    sleepEntries.push({ cameraId: 'crib', timestamp: iso(m), kind: 'position', position: 'Back' });
  }
  sleepEntries.push(
    { cameraId: 'crib', timestamp: '2026-12-11T01:30:00Z', kind: 'stirring', detail: 'brief stir' },
    { cameraId: 'crib', timestamp: '2026-12-11T03:05:00Z', kind: 'parent_checkin', detail: 'checked diaper' },
    { cameraId: 'crib', timestamp: '2026-12-11T04:10:00Z', kind: 'sound_alert', detail: 'dry_cough detected' },
    { cameraId: 'crib', timestamp: '2026-12-11T06:58:00Z', kind: 'sound_alert', detail: 'baby_cry' },
    { cameraId: 'crib', timestamp: '2026-12-11T07:00:00Z', kind: 'position', position: UNKNOWN_POSITION },
    { cameraId: 'crib', timestamp: '2026-12-11T02:00:00Z', kind: 'climate', tempF: 68.5, humidityPct: 48 },
    { cameraId: 'crib', timestamp: '2026-12-11T08:30:00Z', kind: 'climate', tempF: 70.2, humidityPct: 51 },
    { cameraId: 'crib', timestamp: '2026-12-10T18:00:00Z', kind: 'roll_alert', detail: 'Possible roll onto tummy' },
  );

  const clips: EventClipRecord[] = [
    {
      id: 'clip-cough-1',
      cameraId: 'crib',
      reason: 'sound_alert',
      label: 'Dry cough detected',
      createdAt: '2026-12-11T04:10:00Z',
      durationSeconds: 12,
      sizeBytes: 120_000,
      milestone: false,
    },
    {
      id: 'clip-roll-1',
      cameraId: 'crib',
      reason: 'roll_alert',
      label: 'Possible tummy roll',
      createdAt: '2026-12-10T18:00:00Z',
      durationSeconds: 15,
      sizeBytes: 150_000,
      milestone: true,
    },
    {
      id: 'clip-cry-1',
      cameraId: 'crib',
      reason: 'sound_alert',
      label: 'Morning baby cry',
      createdAt: '2026-12-11T06:58:00Z',
      durationSeconds: 10,
      sizeBytes: 100_000,
      milestone: false,
    },
  ];

  const auditEntries: AuditEntry[] = [
    {
      kind: 'viewer_connected',
      actor: 'Parent Phone',
      detail: 'Mobile live view',
      cameraId: 'crib',
      recordedAt: '2026-12-11T03:02:00Z',
      sequence: 1,
      retainedFrom: 1,
      previousHash: null,
      hash: 'a'.repeat(64),
    },
    {
      kind: 'guest_viewer_connected',
      actor: 'Grandma',
      detail: 'Temporary guest link',
      cameraId: 'crib',
      recordedAt: '2026-12-11T08:15:00Z',
      sequence: 2,
      retainedFrom: 1,
      previousHash: 'a'.repeat(64),
      hash: 'b'.repeat(64),
    },
  ];

  const climate: NurseryClimate = {
    tempF: 70.2,
    tempC: 21.2,
    humidityPct: 51,
    comfort: 'ideal',
    label: 'Comfortable nursery',
    recordedAt: '2026-12-11T08:55:00Z',
    stale: false,
  };

  const nodes: SpatialNodeSummary[] = [
    {
      id: 'node-1',
      name: 'Crib Eye',
      role: 'eye',
      room: 'Nursery',
      dataTier: 'live_media',
      capabilities: ['video', 'audio'],
      status: 'online',
      pairedAt: '2026-12-01T00:00:00Z',
      lastSeenAt: '2026-12-11T08:59:00Z',
    },
    {
      id: 'node-2',
      name: 'Hallway Sense',
      role: 'sense',
      room: 'Hallway',
      dataTier: 'semantic_only',
      capabilities: ['mmwave_presence', 'climate'],
      status: 'offline',
      pairedAt: '2026-12-01T00:00:00Z',
      lastSeenAt: '2026-12-11T07:00:00Z',
    },
  ];

  const context: SpatialQaContext = {
    cameraName: 'Crib Cam',
    sleepEntries,
    clips,
    auditEntries,
    climate,
    nodes,
    now,
  };

  // 1. Sleep summary / wake-ups
  const t0 = performance.now();
  const sleepRes = answerNurseryQuestion('How many times did she wake up last night?', context);
  assert.equal(sleepRes.intent, 'sleep_summary');
  assert.match(sleepRes.answer, /wake-up/i);
  assert.ok(sleepRes.highlights.length >= 2);
  assert.ok(performance.now() - t0 < 50);

  // 2. Next nap / wake window
  const napRes = answerNurseryQuestion('When is the next nap?', context);
  assert.equal(napRes.intent, 'next_nap');
  assert.match(napRes.answer, /awake for 2h/i);
  assert.match(napRes.answer, /next nap/i);

  // 3. Events (cough, roll, cry) returning matchingClipIds
  const coughRes = answerNurseryQuestion('Any coughs this week?', context);
  assert.equal(coughRes.intent, 'events');
  assert.deepEqual(coughRes.matchingClipIds, ['clip-cough-1']);
  assert.match(coughRes.answer, /1 cough/i);

  const rollRes = answerNurseryQuestion('Show roll alerts', context);
  assert.equal(rollRes.intent, 'events');
  assert.deepEqual(rollRes.matchingClipIds, ['clip-roll-1']);

  const cryRes = answerNurseryQuestion('When did she cry?', context);
  assert.equal(cryRes.intent, 'events');
  assert.deepEqual(cryRes.matchingClipIds, ['clip-cry-1']);

  // 4. Privacy / check-ins around 3am + who viewed today
  const checkinRes = answerNurseryQuestion('Did anyone check in around 3am?', context);
  assert.equal(checkinRes.intent, 'privacy_checkins');
  assert.match(checkinRes.answer, /^Yes/i);
  assert.match(checkinRes.answer, /Parent Phone/);

  const viewersRes = answerNurseryQuestion('Who viewed the camera today?', context);
  assert.equal(viewersRes.intent, 'privacy_checkins');
  assert.match(viewersRes.answer, /Grandma/);

  // 5. Climate
  const climateRes = answerNurseryQuestion('How warm was the room and what is the humidity?', context);
  assert.equal(climateRes.intent, 'climate');
  assert.match(climateRes.answer, /70\.2°F/);
  assert.match(climateRes.answer, /51% humidity/);

  // 6. Spatial nodes / quiet check
  const nodesRes = answerNurseryQuestion('What sensors are online?', context);
  assert.equal(nodesRes.intent, 'spatial_nodes');
  assert.match(nodesRes.answer, /1 of 2 spatial nodes online/i);

  const quietRes = answerNurseryQuestion('Is everything quiet?', context);
  assert.equal(quietRes.intent, 'spatial_nodes');
  assert.match(quietRes.answer, /quiet/i);

  // 7. General summary fallback & weird input safety
  const fallbackRes = answerNurseryQuestion('??? 🚀', context);
  assert.equal(fallbackRes.intent, 'general_summary');
  assert.match(fallbackRes.answer, /Crib Cam status/i);

  // MCP tool helper
  assert.equal(SPATIAL_QA_MCP_TOOL.name, 'ask_nursery');
  const handler = createSpatialQaMcpHandler(() => context);
  const mcpOut = await handler({ question: 'Any coughs this week?' });
  assert.equal(mcpOut.structuredContent.intent, 'events');
  assert.deepEqual(mcpOut.structuredContent.matchingClipIds, ['clip-cough-1']);
  assert.match(mcpOut.content[0].text, /clip-cough-1/);
});

test('TallyLightController transitions 0->1->2->1->0 with debounce and enable/disable toggle', async () => {
  const transitions: boolean[] = [];
  const controller = new TallyLightController({
    setLed: (state) => {
      transitions.push(state);
    },
    offDebounceMs: 60,
  });

  // 0 -> 1 turns LED on immediately.
  assert.deepEqual(controller.addViewer('v1', 'local'), { local: 1, mobile: 0, guest: 0, total: 1 });
  assert.deepEqual(transitions, [true]);
  assert.equal(controller.lit, true);

  // 1 -> 2 does not re-trigger setLed.
  assert.deepEqual(controller.addViewer('v2', 'mobile'), { local: 1, mobile: 1, guest: 0, total: 2 });
  assert.deepEqual(transitions, [true]);

  // 2 -> 1 keeps LED on without calling setLed.
  assert.deepEqual(controller.removeViewer('v1'), { local: 0, mobile: 1, guest: 0, total: 1 });
  assert.deepEqual(transitions, [true]);

  // 1 -> 0 starts debounce; quick reload (0 -> 1 within 60ms) cancels debounce and never blinks!
  controller.removeViewer('v2');
  assert.equal(controller.lit, true);
  assert.deepEqual(transitions, [true]);
  await delay(20);
  controller.addViewer('v3', 'guest');
  await delay(70);
  assert.equal(controller.lit, true);
  assert.deepEqual(transitions, [true]);

  // 1 -> 0 and wait past debounce turns LED off once.
  controller.removeViewer('v3');
  await delay(90);
  assert.equal(controller.lit, false);
  assert.deepEqual(transitions, [true, false]);

  // Disable toggle while lit turns LED off immediately and ignores viewers until re-enabled.
  controller.addViewer('v4', 'local');
  assert.deepEqual(transitions, [true, false, true]);
  controller.setEnabled(false);
  assert.equal(controller.enabled, false);
  assert.equal(controller.lit, false);
  assert.deepEqual(transitions, [true, false, true, false]);

  controller.addViewer('v5', 'mobile');
  assert.deepEqual(transitions, [true, false, true, false]);
  assert.equal(controller.viewerCounts().total, 2);

  // Re-enabling while viewers are present restores LED immediately.
  controller.setEnabled(true);
  assert.equal(controller.lit, true);
  assert.deepEqual(transitions, [true, false, true, false, true]);
  controller.dispose();
});

test('AirGapTracker reports zero-cloud posture and flips airGapped on external transfer', () => {
  const tally = new TallyLightController({ setLed: () => undefined, offDebounceMs: 100 });
  const tracker = new AirGapTracker({
    tallyLight: tally,
    startedAt: '2026-12-11T00:00:00Z',
    auditChainValid: true,
  });

  tracker.recordLocal(1_048_576);
  tracker.recordLocal(524_288);
  tally.addViewer('parent-1', 'local');
  tally.addViewer('guest-1', 'guest');

  const localOnly = tracker.getPosture();
  assert.equal(localOnly.airGapped, true);
  assert.equal(localOnly.externalCloudBytes, 0);
  assert.equal(localOnly.localBytes, 1_572_864);
  assert.deepEqual(localOnly.externalDestinations, []);
  assert.deepEqual(localOnly.activeViewers, { local: 1, mobile: 0, guest: 1, total: 2 });
  assert.equal(localOnly.guestCount, 1);
  assert.equal(localOnly.auditChainValid, true);
  assert.equal(localOnly.tallyLightEnabled, true);
  assert.equal(localOnly.tallyLightLit, true);
  assert.equal(localOnly.startedAt, '2026-12-11T00:00:00.000Z');

  // External transfer breaks air-gap and dedupes destination labels.
  tracker.recordExternal(2048, 'whatsapp-relay');
  tracker.recordExternal(1024, 'whatsapp-relay');
  tracker.recordExternal(512, 'custom-webhook');
  tracker.setAuditChainStatus(false);

  const withExternal = tracker.getPosture();
  assert.equal(withExternal.airGapped, false);
  assert.equal(withExternal.externalCloudBytes, 3584);
  assert.deepEqual(withExternal.externalDestinations, ['whatsapp-relay', 'custom-webhook']);
  assert.equal(withExternal.auditChainValid, false);
  tally.dispose();
});
