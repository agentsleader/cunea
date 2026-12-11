import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, readdir, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { promisify } from 'node:util';
import { AdaptiveSoother, ParentVoiceBank } from '../src/voice-bank.ts';

const exec = promisify(execFile);
const PCM_BYTES_PER_SECOND = 32_000;

async function tempRoot(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'cunea-voice-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, root: join(dir, 'clips') };
}

async function ffmpeg(args: string[]) {
  return exec('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostdin', ...args], {
    encoding: 'buffer', timeout: 15_000, maxBuffer: 2 * 1024 * 1024,
  });
}

function tone(seconds: number) {
  return ['-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=44100:duration=${seconds}`];
}

async function wav(seconds: number) {
  return (await ffmpeg([...tone(seconds), '-ac', '2', '-f', 'wav', 'pipe:1'])).stdout;
}

function rawPcm(seconds: number, amplitude = 12_000) {
  const buffer = Buffer.alloc(seconds * PCM_BYTES_PER_SECOND);
  for (let offset = 0; offset < buffer.length; offset += 2) buffer.writeInt16LE(amplitude, offset);
  return buffer;
}

async function mode(path: string) {
  return (await stat(path)).mode & 0o777;
}

test('saves a real stereo WAV as faded 16 kHz mono s16le with exact metadata and private permissions', async (t) => {
  const { root } = await tempRoot(t);
  const bank = new ParentVoiceBank(root);
  const audioBuffer = await wav(1.25);
  const clip = await bank.saveClip({ label: '  Parent\u0000voice\n' + 'x'.repeat(45), audioBuffer, mimeType: 'audio/wav', ffmpegBin: 'ffmpeg' });
  assert.match(clip.id, /^[a-f0-9-]{8,64}$/);
  assert.equal(clip.label, 'Parent voice ' + 'x'.repeat(27));
  assert.equal(clip.durationSeconds, 1.25);
  assert.equal(clip.sizeBytes, 1.25 * PCM_BYTES_PER_SECOND);
  assert.equal(new Date(clip.createdAt).toISOString(), clip.createdAt);

  const persistedBank = new ParentVoiceBank(root);
  const pcm = await persistedBank.readClipPcm(clip.id);
  assert.equal(pcm.length, clip.sizeBytes);
  assert.equal(pcm.readInt16LE(0), 0);
  assert.equal(pcm.readInt16LE(pcm.length - 2), 0);
  assert.ok(pcm.subarray(4_000, 8_000).some((sample) => sample !== 0));
  assert.deepEqual(await persistedBank.listClips(), [clip]);
  assert.deepEqual(await readFile(join(root, clip.id + '.pcm')), pcm);
  assert.equal(await mode(root), 0o700);
  assert.equal(await mode(join(root, 'clips.json')), 0o600);
  assert.equal(await mode(join(root, clip.id + '.pcm')), 0o600);

  await chmod(join(root, clip.id + '.pcm'), 0o644);
  await persistedBank.readClipPcm(clip.id);
  assert.equal(await mode(join(root, clip.id + '.pcm')), 0o600);
});

test('decodes WebM, Ogg, and MP4 with metadata following the audio packets', { timeout: 30_000 }, async (t) => {
  const { dir, root } = await tempRoot(t);
  const bank = new ParentVoiceBank(root);
  const mp4Path = join(dir, 'browser.m4a');
  const [, webm, ogg] = await Promise.all([
    ffmpeg([...tone(0.75), '-c:a', 'aac', mp4Path]),
    ffmpeg([...tone(0.75), '-c:a', 'libopus', '-f', 'webm', 'pipe:1']),
    ffmpeg([...tone(0.75), '-c:a', 'libopus', '-f', 'ogg', 'pipe:1']),
  ]);
  const mp4 = await readFile(mp4Path);
  const mdat = mp4.indexOf('mdat');
  assert.ok(mdat > 0 && mp4.indexOf('moov') > mdat);
  for (const [mimeType, audioBuffer] of [['audio/webm', webm.stdout], ['audio/ogg', ogg.stdout], ['audio/mp4', mp4]] as const) {
    const clip = await bank.saveClip({ label: mimeType, mimeType, audioBuffer });
    assert.ok(Math.abs(clip.durationSeconds - 0.75) < 0.05, mimeType);
    assert.equal((await bank.readClipPcm(clip.id)).length, clip.durationSeconds * PCM_BYTES_PER_SECOND, mimeType);
  }
});

test('rejects empty, oversized, incomplete, and short recordings and caps long ones at 15 seconds', async (t) => {
  const { root } = await tempRoot(t);
  const bank = new ParentVoiceBank(root);
  const save = (audioBuffer: Buffer, mimeType = 'audio/pcm') => bank.saveClip({ label: 'Test clip', audioBuffer, mimeType });
  await assert.rejects(save(Buffer.alloc(0)), /Upload audio/);
  await assert.rejects(save(Buffer.alloc(2 * 1024 * 1024 + 1)), /2 MiB/);
  await assert.rejects(save(Buffer.alloc(17_001)), /complete 16-bit samples/);
  await assert.rejects(save(await wav(0.49), 'audio/wav'), /at least 0\.5 seconds/);
  await assert.rejects(save(Buffer.from('unrecognized audio'), 'audio/webm'), /Could not decode/);
  await assert.rejects(bank.saveClip({ label: ' \n\u0000 ', audioBuffer: rawPcm(1) }), /label/);
  assert.deepEqual(await readdir(root), []);

  const limited = await save(rawPcm(17));
  assert.equal(limited.durationSeconds, 15);
  const pcm = await bank.readClipPcm(limited.id);
  assert.equal(pcm.length, 15 * PCM_BYTES_PER_SECOND);
  assert.equal(pcm.readInt16LE(pcm.length - 2), 0);
  assert.deepEqual(await bank.listClips(), [limited]);
});

test('enforces the 12-clip cap during concurrent saves and lists newest first after reopening', async (t) => {
  const { root } = await tempRoot(t);
  const banks = [new ParentVoiceBank(root), new ParentVoiceBank(root)];
  const audioBuffer = rawPcm(0.5);
  const results = await Promise.allSettled(Array.from({ length: 13 }, (_, n) =>
    banks[n % 2].saveClip({ label: `Clip ${n + 1}`, audioBuffer, mimeType: 'audio/pcm' })));
  const saved = results.slice(0, 12).map((result) => {
    assert.equal(result.status, 'fulfilled');
    return result.value;
  });
  assert.equal(new Set(saved.map(({ id }) => id)).size, 12);
  const overflow = results[12];
  assert.equal(overflow.status, 'rejected');
  assert.match(String(overflow.reason), /12 clips/);
  assert.deepEqual(await new ParentVoiceBank(root).listClips(), [...saved].reverse());
  assert.equal((await readdir(root)).length, 13);
});

test('loops with a 30 ms crossfade, fades a shortened output, and caps output at 60 seconds', async (t) => {
  const { root } = await tempRoot(t);
  const bank = new ParentVoiceBank(root);
  const clip = await bank.saveClip({ label: 'Loop', audioBuffer: rawPcm(0.5), mimeType: 'audio/pcm' });
  const pcm = await bank.readClipPcm(clip.id);
  const looped = await bank.readClipPcm(clip.id, { loopToSeconds: 1.25 });
  assert.equal(looped.length, 1.25 * PCM_BYTES_PER_SECOND);
  assert.equal(looped.readInt16LE(0), 0);
  assert.equal(looped.readInt16LE(looped.length - 2), 0);

  const crossfadeSamples = 480;
  const seam = pcm.length / 2 - crossfadeSamples;
  const midpoint = (seam + crossfadeSamples / 2) * 2;
  assert.ok(looped.readInt16LE(midpoint) > 5_000);
  assert.ok(looped.readInt16LE(pcm.length) > 10_000);
  for (let offset = (seam - 1) * 2; offset <= pcm.length; offset += 2) {
    assert.ok(Math.abs(looped.readInt16LE(offset + 2) - looped.readInt16LE(offset)) < 60, `sample at ${offset}`);
  }
  const shortened = await bank.readClipPcm(clip.id, { loopToSeconds: 0.25 });
  assert.equal(shortened.length, 0.25 * PCM_BYTES_PER_SECOND);
  assert.equal(shortened.readInt16LE(shortened.length - 2), 0);
  assert.equal((await bank.readClipPcm(clip.id, { loopToSeconds: 61 })).length, 60 * PCM_BYTES_PER_SECOND);
  assert.equal((await bank.readClipPcm(clip.id, { loopToSeconds: 0 })).length, 0);
  await assert.rejects(bank.readClipPcm(clip.id, { loopToSeconds: NaN }), /loop duration/);
});

test('guards clip IDs and stored symlinks and removes both the PCM and index entry on delete', async (t) => {
  const { dir, root } = await tempRoot(t);
  const bank = new ParentVoiceBank(root);
  for (const id of ['../other', '/tmp/abcdef00', 'a'.repeat(65), 'ABCDEF00', 'abcdef00\n', '%2e%2e%2fabcdef00']) {
    await assert.rejects(bank.readClipPcm(id), /Invalid voice clip ID/);
    await assert.rejects(bank.deleteClip(id), /Invalid voice clip ID/);
  }

  const outside = join(dir, 'outside.pcm');
  await writeFile(outside, rawPcm(1), { mode: 0o644 });
  const clip = await bank.saveClip({ label: 'Delete me', audioBuffer: rawPcm(1), mimeType: 'audio/pcm' });
  const pcmPath = join(root, clip.id + '.pcm');
  await unlink(pcmPath);
  await symlink(outside, pcmPath);
  await assert.rejects(bank.readClipPcm(clip.id), { code: 'ELOOP' });
  assert.equal(await mode(outside), 0o644);
  assert.equal(await bank.deleteClip(clip.id), true);
  assert.equal(await bank.deleteClip(clip.id), false);
  await assert.rejects(stat(pcmPath), { code: 'ENOENT' });
  await assert.rejects(bank.readClipPcm(clip.id), /Voice clip not found/);
  assert.equal((await readFile(outside)).length, PCM_BYTES_PER_SECOND);
  assert.deepEqual(await new ParentVoiceBank(root).listClips(), []);
  assert.equal(await mode(join(root, 'clips.json')), 0o600);
});

test('learns which sounds settle each camera faster and persists concurrent outcomes privately', async (t) => {
  const { root } = await tempRoot(t);
  const soother = new AdaptiveSoother(root);
  const otherInstance = new AdaptiveSoother(root);
  const available = ['lullaby', 'shush', 'white_noise', 'clip:abcd-1234'] as const;
  assert.equal(await soother.recommendSound('nursery', available), 'lullaby');
  assert.equal(await soother.recommendSound('nursery', []), undefined);

  await Promise.all([
    soother.recordOutcome({ cameraId: 'nursery', sound: 'lullaby', settled: true, settleSeconds: 35, peakDropDb: 10 }),
    otherInstance.recordOutcome({ cameraId: 'nursery', sound: 'lullaby', settled: true, settleSeconds: 25 }),
    soother.recordOutcome({ cameraId: 'nursery', sound: 'shush', settled: true, settleSeconds: 2, peakDropDb: 10 }),
    otherInstance.recordOutcome({ cameraId: 'nursery', sound: 'shush', settled: true, settleSeconds: 4 }),
    soother.recordOutcome({ cameraId: 'nursery', sound: 'white_noise', settled: false, settleSeconds: 0, peakDropDb: 5 }),
    otherInstance.recordOutcome({ cameraId: 'other', sound: 'clip:abcd-1234', settled: true, settleSeconds: 8 }),
    otherInstance.recordOutcome({ cameraId: 'other', sound: 'clip:abcd-1234', settled: false }),
  ]);
  const reopened = new AdaptiveSoother(root);
  assert.equal(await reopened.recommendSound('nursery', available), 'shush');
  assert.equal(await reopened.recommendSound('nursery', ['clip:abcd-1234', 'lullaby']), 'lullaby');
  assert.equal(await reopened.recommendSound('other', available), 'clip:abcd-1234');
  assert.equal(await reopened.recommendSound('unknown', available), 'lullaby');
  assert.deepEqual(await reopened.getStats('unknown'), {});
  assert.deepEqual(await reopened.getStats('other'), { 'clip:abcd-1234': { trials: 2, settleRate: 0.5, avgSettleSeconds: 8 } });
  const stats = await reopened.getStats('nursery');
  assert.deepEqual(stats, {
    lullaby: { trials: 2, settleRate: 1, avgSettleSeconds: 30 },
    shush: { trials: 2, settleRate: 1, avgSettleSeconds: 3 },
    white_noise: { trials: 1, settleRate: 0, avgSettleSeconds: null },
  });
  stats.shush.trials = 999;
  assert.equal((await reopened.getStats('nursery')).shush.trials, 2);
  const path = join(root, 'soothe-stats.json');
  assert.equal(await mode(path), 0o600);
  assert.equal(JSON.parse(await readFile(path, 'utf8')).cameras.nursery.shush.meanPeakDropDb, 10);
  await assert.rejects(soother.recordOutcome({ cameraId: 'nursery', sound: 'clip:../evil', settled: true }), /Invalid soothing outcome/);
});

test('fades early once quiet has been continuous through the threshold', async (t) => {
  const { root } = await tempRoot(t);
  const { shouldFadeOut } = new AdaptiveSoother(root);
  assert.equal(shouldFadeOut({ quietSinceMs: null, nowMs: 50_000 }), false);
  assert.equal(shouldFadeOut({ nowMs: 50_000 }), false);
  assert.equal(shouldFadeOut({ quietSinceMs: 0, nowMs: 14_999 }), false);
  assert.equal(shouldFadeOut({ quietSinceMs: 0, nowMs: 15_000 }), true);
  assert.equal(shouldFadeOut({ quietSinceMs: 10_000, nowMs: 15_000 }), false);
  assert.equal(shouldFadeOut({ quietSinceMs: 10_000, nowMs: 15_000, fadeThresholdMs: 5_000 }), true);
  assert.equal(shouldFadeOut({ quietSinceMs: 16_000, nowMs: 15_000 }), false);
  assert.equal(shouldFadeOut({ quietSinceMs: 0, nowMs: Infinity }), false);
});
