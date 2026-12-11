import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmod, mkdtemp, readFile, readdir, rm, stat, symlink, truncate, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { EventClipStore, MAX_EVENT_CLIP_BYTES, RingBufferRecorder } from '../src/ring-buffer.ts';
import type { RingBufferRecorderOptions } from '../src/ring-buffer.ts';

const exec = promisify(execFile);
const fixture = fileURLToPath(new URL('../../../fixtures/staged-roll.mp4', import.meta.url));
const mp4Header = Buffer.from('000000186674797069736f6d0000020069736f6d6d703431', 'hex');
const event = { cameraId: 'crib', reason: 'roll_alert', label: 'First roll' };
const rtspUrl = 'rtsp://127.0.0.1:8554/crib';

async function scratch(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'event-clips-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('saves files and buffers privately, reopens the index and filters by camera newest first', async (t) => {
  const directory = await scratch(t);
  await chmod(directory, 0o755);
  const store = new EventClipStore(directory);
  const first = await store.saveFromFile({ ...event, mp4Path: fixture, durationSeconds: 12 });
  const second = await store.saveBuffer({ ...event, cameraId: 'nursery', mp4: mp4Header, milestone: true });
  const reopened = new EventClipStore(directory);
  assert.deepEqual(await reopened.list(), [second, first]);
  assert.deepEqual(await reopened.list('crib'), [first]);
  assert.match(first.id, /^[a-f0-9-]{36}$/);
  assert.equal(first.createdAt, new Date(first.createdAt).toISOString());
  assert.equal(first.durationSeconds, 12);
  assert.equal(first.milestone, false);
  assert.equal(second.milestone, true);

  const clip = await reopened.readClip(first.id);
  assert.ok(clip);
  assert.deepEqual(clip.record, first);
  assert.equal(clip.sizeBytes, (await stat(fixture)).size);
  assert.deepEqual(await readFile(clip.path), await readFile(fixture));
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  for (const path of [clip.path, join(directory, second.id + '.mp4'), join(directory, 'index.json')]) {
    assert.equal((await stat(path)).mode & 0o777, 0o600);
  }
  assert.equal(await reopened.delete(first.id), true);
  assert.equal(await reopened.delete(first.id), false);
  assert.equal(await reopened.readClip(first.id), null);
  assert.equal(await reopened.setMilestone(first.id, true), false);
  assert.deepEqual((await readdir(directory)).sort(), [second.id + '.mp4', 'index.json'].sort());
});

test('rejects invalid MP4s, oversize files, unsafe IDs and symlinked clips', async (t) => {
  const directory = await scratch(t);
  const store = new EventClipStore(directory);
  const truncated = mp4Header.subarray(0, -1);
  for (const mp4 of [Buffer.from('not an MP4'), Buffer.from('junkftypmorejunk'), truncated]) {
    await assert.rejects(store.saveBuffer({ ...event, mp4 }), /valid ftyp/);
  }
  await assert.rejects(store.saveBuffer({ ...event, mp4: Buffer.alloc(MAX_EVENT_CLIP_BYTES + 1) }), /25 MiB/);
  const invalid = join(directory, 'broken-video');
  await writeFile(invalid, truncated);
  await assert.rejects(store.saveFromFile({ ...event, mp4Path: invalid }), /valid ftyp/);
  await truncate(invalid, MAX_EVENT_CLIP_BYTES + 1);
  await assert.rejects(store.saveFromFile({ ...event, mp4Path: invalid }), /25 MiB/);
  const id = '01234567';
  for (const unsafeId of ['../' + id, '/' + id, id + '\n', id + '.mp4', '%2e%2e%2f' + id, 'ABCDEF12']) {
    assert.throws(() => store.readClip(unsafeId), /Invalid event clip ID/);
    assert.throws(() => store.setMilestone(unsafeId, true), /Invalid event clip ID/);
    assert.throws(() => store.delete(unsafeId), /Invalid event clip ID/);
  }
  const record = await store.saveBuffer({ ...event, mp4: mp4Header });
  const path = join(directory, record.id + '.mp4');
  await rm(path);
  await symlink(fixture, path);
  assert.equal(await store.readClip(record.id), null);
  assert.equal(await store.delete(record.id), true);
  assert.ok((await stat(fixture)).isFile());
});

test('prunes the oldest unpinned clip across stores and protects all 40 milestones', async (t) => {
  const directory = await scratch(t);
  const store = new EventClipStore(directory);
  const other = new EventClipStore(directory);
  const first = await store.saveBuffer({ ...event, mp4: mp4Header });
  assert.equal(await other.setMilestone(first.id, true), true);
  const second = await store.saveBuffer({ ...event, mp4: mp4Header });
  await Promise.all(Array.from({ length: 39 }, (_, index) =>
    (index % 2 ? store : other).saveBuffer({ ...event, mp4: mp4Header, milestone: true })));
  assert.equal((await store.list()).length, 40);
  assert.equal((await other.readClip(first.id))?.record.milestone, true);
  assert.equal(await other.readClip(second.id), null);
  await assert.rejects(stat(join(directory, second.id + '.mp4')), { code: 'ENOENT' });
  await assert.rejects(store.saveBuffer({ ...event, mp4: mp4Header }), /All 40 event clips are pinned/);
  assert.equal((await readdir(directory)).length, 41);

  await store.setMilestone(first.id, false);
  const next = await other.saveBuffer({ ...event, mp4: mp4Header });
  assert.equal((await store.list())[0].id, next.id);
  assert.equal(await store.readClip(first.id), null);
});

class FakeSegmenter extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly signals: NodeJS.Signals[] = [];
  #closed = false;
  autoClose = true;

  kill(signal: NodeJS.Signals): boolean {
    this.signals.push(signal);
    if (this.autoClose) queueMicrotask(() => this.close());
    return true;
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.stdout.end();
    this.emit('close');
  }
}

function setupRecorder(t: TestContext, options: Partial<RingBufferRecorderOptions> = {}) {
  const children: FakeSegmenter[] = [];
  const spawn = t.mock.fn((_file: string, _args: string[], _options: unknown) => {
    const child = new FakeSegmenter();
    children.push(child);
    return child;
  });
  const recorder = new RingBufferRecorder({ rtspUrl, spawnImpl: spawn, ...options });
  t.after(async () => {
    const disposed = recorder.dispose();
    for (const child of children) child.close();
    await disposed;
  });
  const args = spawn.mock.calls[0].arguments[1];
  const output = args.at(-1)!;
  return { recorder, children, spawn, args, directory: dirname(output), output };
}

test('requires an explicit loopback RTSP endpoint before launching FFmpeg', async (t) => {
  const spawnImpl = t.mock.fn(() => new FakeSegmenter());
  for (const url of [
    'rtsp://192.168.1.25:8554/crib', 'rtsp://cam.local:8554/crib', 'http://127.0.0.1:8554/crib',
    'rtsp://127.0.0.1/crib', 'rtsp://127.0.0.1:0/crib', 'rtsp://127.0.0.1:8554/crib#fragment',
    'rtsp://' + ['localhost:8554', '\\@', 'cam.local/crib'].join(''),
    'rtsp://' + ['user', '@', '127.0.0.1:8554/crib'].join(''),
  ]) assert.throws(() => new RingBufferRecorder({ rtspUrl: url, spawnImpl }), /loopback RTSP URL/);
  assert.equal(spawnImpl.mock.callCount(), 0);
  for (const host of ['127.0.0.1', 'localhost', '[::1]']) {
    const url = 'rtsp://' + host + ':8554/crib';
    const { recorder, args, directory } = setupRecorder(t, { rtspUrl: url });
    assert.equal(args[args.indexOf('-i') + 1], url);
    assert.equal(args[args.indexOf('-rtsp_transport') + 1], 'tcp');
    assert.equal(args[args.indexOf('-c') + 1], 'copy');
    assert.equal(args[args.indexOf('-segment_time') + 1], '2');
    assert.equal(args[args.indexOf('-segment_wrap') + 1], '16');
    assert.equal((await stat(directory)).mode & 0o777, 0o700);
    await recorder.dispose();
  }
});

test('captures the newest 30 completed seconds and excludes the active wrapped segment', async (t) => {
  let remuxed: string[] = [];
  const store = new EventClipStore(await scratch(t));
  const { recorder, children: [child], directory } = setupRecorder(t, {
    execImpl: async (file, args) => {
      assert.equal(file, 'ffmpeg');
      assert.equal(args[args.indexOf('-movflags') + 1], '+faststart');
      const list = args[args.indexOf('-i') + 1];
      remuxed = (await readFile(list, 'utf8')).trim().split('\n');
      await writeFile(args.at(-1)!, mp4Header);
    },
  });
  const names = Array.from({ length: 16 }, (_, index) => 'seg-' + String(index).padStart(2, '0') + '.ts');
  for (const [index, name] of names.entries()) {
    const path = join(directory, name);
    await writeFile(path, 'synthetic segment');
    await utimes(path, index, index);
    child.stdout.write(name + ',' + index * 2 + ',' + (index + 1) * 2 + '\n');
  }
  await writeFile(join(directory, names[0]), 'unfinished wrapped segment');
  const record = await recorder.captureEvent({ ...event, postRollMs: 0, store, milestone: true });
  assert.deepEqual(remuxed, names.slice(1).map((name) => "file '" + name + "'"));
  assert.equal(record.durationSeconds, 30);
  assert.equal(record.milestone, true);
  assert.deepEqual(await store.list(), [record]);
  assert.equal((await readdir(directory)).length, 16);
});

test('pause interrupts post-roll, resume waits for close and disposal removes the ring', async (t) => {
  const store = new EventClipStore(await scratch(t));
  const { recorder, children, spawn, directory } = setupRecorder(t);
  await assert.rejects(recorder.captureEvent({ ...event, postRollMs: 0, store }), /No recent completed/);
  children[0].autoClose = false;
  const pending = assert.rejects(recorder.captureEvent({ ...event, store }), { name: 'AbortError' });
  recorder.pause();
  recorder.pause();
  await pending;
  await assert.rejects(recorder.captureEvent({ ...event, store }), /inactive/);
  assert.deepEqual(children[0].signals, ['SIGKILL']);
  recorder.resume();
  assert.equal(spawn.mock.callCount(), 1);
  children[0].close();
  assert.equal(spawn.mock.callCount(), 2);
  await assert.rejects(recorder.captureEvent({ ...event, postRollMs: 0, store }), /No recent completed/);
  const disposed = recorder.dispose();
  assert.equal(disposed, recorder.dispose());
  await disposed;
  assert.deepEqual(children[1].signals, ['SIGKILL']);
  recorder.resume();
  assert.equal(spawn.mock.callCount(), 2);
  await assert.rejects(stat(directory), { code: 'ENOENT' });
});

test('cleans staging after a remux failure and can capture again', async (t) => {
  const store = new EventClipStore(await scratch(t));
  const execImpl = t.mock.fn(async (_file: string, args: string[]) => {
    await writeFile(args.at(-1)!, mp4Header);
    if (execImpl.mock.callCount() === 1) throw new Error('Synthetic remux failure');
  });
  const { recorder, children: [child], directory } = setupRecorder(t, { execImpl });
  await writeFile(join(directory, 'seg-00.ts'), 'synthetic segment');
  child.stdout.write('seg-00.ts,0,2\n');
  await assert.rejects(recorder.captureEvent({ ...event, postRollMs: 0, store }), /Could not remux/);
  assert.deepEqual(await readdir(directory), ['seg-00.ts']);
  assert.deepEqual(await store.list(), []);
  const record = await recorder.captureEvent({ ...event, postRollMs: 0, store });
  assert.deepEqual(await store.list(), [record]);
});

test('real FFmpeg remuxes staged H.264 segments and synthetic AAC into fast-start MP4', { timeout: 15_000 }, async (t) => {
  const store = new EventClipStore(await scratch(t));
  const { recorder, children: [child], args, directory, output } = setupRecorder(t);
  const { stdout: completed } = await exec('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-i', fixture,
    '-f', 'lavfi', '-i', 'sine=frequency=400:sample_rate=48000',
    '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'libx264', '-preset', 'ultrafast',
    '-force_key_frames', 'expr:gte(t,n_forced*2)', '-c:a', 'aac', '-shortest',
    ...args.slice(args.indexOf('-f'), -1), output,
  ]);
  assert.ok(completed.trim().split('\n').length >= 2);
  child.stdout.write(completed.slice(0, 7));
  child.stdout.write(completed.slice(7));
  const record = await recorder.captureEvent({ ...event, postRollMs: 0, store });
  assert.ok(record.durationSeconds >= 11 && record.durationSeconds <= 13);
  const clip = await store.readClip(record.id);
  assert.ok(clip);
  const bytes = await readFile(clip.path);
  assert.equal(bytes.toString('ascii', 4, 8), 'ftyp');
  assert.ok(bytes.indexOf('moov') > 0 && bytes.indexOf('moov') < bytes.indexOf('mdat'));
  const { stdout } = await exec('ffprobe', [
    '-v', 'error', '-show_entries', 'stream=codec_name:format=duration', '-of', 'json', clip.path,
  ]);
  const { streams, format } = JSON.parse(stdout);
  assert.deepEqual(streams.map((stream: { codec_name: string }) => stream.codec_name), ['h264', 'aac']);
  assert.ok(Math.abs(Number(format.duration) - record.durationSeconds) < 0.5);
  assert.equal((await readdir(directory)).some((name) => name.startsWith('capture-')), false);
});
