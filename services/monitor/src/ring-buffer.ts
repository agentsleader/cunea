import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, mkdtempSync } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { EventClipRecord } from '@cunea/shared';
export type { EventClipRecord } from '@cunea/shared';


export const MAX_EVENT_CLIP_BYTES = 25 * 1024 * 1024;
const MAX_CLIPS = 40;
const CLIP_ID = /^[a-f0-9-]{8,64}$/;
const SEGMENT_COUNT = 16;
const MAX_SECONDS = 30;
const exec = promisify(execFile);
const pending = new Map<string, Promise<void>>();

type ClipDetails = Pick<EventClipRecord, 'cameraId' | 'reason' | 'label'> &
  Partial<Pick<EventClipRecord, 'durationSeconds' | 'milestone'>>;

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function requireId(id: string) {
  if (typeof id !== 'string' || !CLIP_ID.test(id)) throw new Error('Invalid event clip ID.');
}

function validateMp4(mp4: Buffer) {
  if (mp4.length > MAX_EVENT_CLIP_BYTES) throw new Error('The event clip exceeds 25 MiB.');
  if (mp4.length >= 16 && mp4.toString('latin1', 4, 8) === 'ftyp') {
    const length = mp4.readUInt32BE(0);
    if (length >= 16 && length <= mp4.length && length % 4 === 0) return;
    if (length === 1 && mp4.length >= 24) {
      const extended = mp4.readBigUInt64BE(8);
      if (extended >= 24n && extended <= BigInt(mp4.length) && extended % 4n === 0n) return;
    }
  }
  throw new Error('Expected an MP4 with a valid ftyp box.');
}

async function atomicWrite(path: string, contents: string | Buffer) {
  const temporary = path + '.' + randomUUID() + '.tmp';
  const handle = await open(temporary, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(contents);
    } finally {
      await handle.close();
    }
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function readIndex(root: string): Promise<EventClipRecord[]> {
  const path = join(root, 'index.json');
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((err) => {
    if (!missing(err)) throw err;
  });
  if (!handle) return [];
  try {
    const file = await handle.stat();
    if (!file.isFile()) throw new Error('Invalid event clip index.');
    if ((file.mode & 0o777) !== 0o600) await handle.chmod(0o600);
    const index = JSON.parse(await handle.readFile('utf8')) as { version?: unknown; clips?: unknown };
    if (index?.version !== 1 || !Array.isArray(index.clips) || index.clips.length > MAX_CLIPS) {
      throw new Error('Invalid event clip index.');
    }
    const ids = new Set<string>();
    const clips: EventClipRecord[] = [];
    for (const clip of index.clips) {
      if (!clip || typeof clip.id !== 'string' || !CLIP_ID.test(clip.id) || ids.has(clip.id) ||
          typeof clip.cameraId !== 'string' || typeof clip.reason !== 'string' || typeof clip.label !== 'string' ||
          typeof clip.createdAt !== 'string' || !Number.isFinite(Date.parse(clip.createdAt)) ||
          !Number.isFinite(clip.durationSeconds) || clip.durationSeconds < 0 ||
          !Number.isInteger(clip.sizeBytes) || clip.sizeBytes < 16 || clip.sizeBytes > MAX_EVENT_CLIP_BYTES ||
          typeof clip.milestone !== 'boolean') throw new Error('Invalid event clip metadata.');
      const { id, cameraId, reason, label, createdAt, durationSeconds, sizeBytes, milestone } = clip;
      clips.push({ id, cameraId, reason, label, createdAt, durationSeconds, sizeBytes, milestone });
      ids.add(id);
    }
    return clips.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  } finally {
    await handle.close();
  }
}

function writeIndex(root: string, clips: EventClipRecord[]) {
  return atomicWrite(join(root, 'index.json'), JSON.stringify({ version: 1, clips }) + '\n');
}

// Recover files left between the clip rename and index commit, or between commit and pruning.
async function removeUnindexedClips(root: string, clips: EventClipRecord[]) {
  const indexed = new Set(clips.map(({ id }) => id + '.mp4'));
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const { name } = entry;
    if ((entry.isFile() || entry.isSymbolicLink()) &&
        name.endsWith('.mp4') && CLIP_ID.test(name.slice(0, -4)) && !indexed.has(name)) {
      await rm(join(root, name), { force: true });
    }
  }
}

export class EventClipStore {
  readonly #directory: string;

  constructor(directory = join(homedir(), '.cunea', 'clips')) {
    this.#directory = resolve(directory);
  }

  async saveFromFile({ mp4Path, ...details }: ClipDetails & { mp4Path: string }): Promise<EventClipRecord> {
    const handle = await open(mp4Path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let mp4: Buffer;
    try {
      const file = await handle.stat();
      const { size } = file;
      if (!file.isFile()) throw new Error('Expected a regular MP4 file.');
      if (size > MAX_EVENT_CLIP_BYTES) throw new Error('The event clip exceeds 25 MiB.');
      mp4 = Buffer.alloc(size);
      for (let offset = 0; offset < size;) {
        const { bytesRead } = await handle.read(mp4, offset, size - offset);
        if (!bytesRead) throw new Error('The event clip changed while reading.');
        offset += bytesRead;
      }
      const after = await handle.stat();
      if (after.size !== size || after.ctimeMs !== file.ctimeMs) throw new Error('The event clip changed while reading.');
    } finally {
      await handle.close();
    }
    return this.saveBuffer({ ...details, mp4 });
  }

  async saveBuffer({ cameraId, reason, label, mp4, durationSeconds = 0, milestone = false }:
    ClipDetails & { mp4: Buffer }): Promise<EventClipRecord> {
    validateMp4(mp4);
    if (!Number.isFinite(durationSeconds) || durationSeconds < 0) throw new Error('Invalid event clip duration.');
    const contents = Buffer.from(mp4);
    return this.#serialize(async (root, clips) => {
      const expired = clips.length >= MAX_CLIPS ? clips.filter((clip) => !clip.milestone).at(-1) : undefined;
      if (clips.length >= MAX_CLIPS && !expired) throw new Error('All 40 event clips are pinned.');
      await removeUnindexedClips(root, clips);
      const record = {
        id: randomUUID(), cameraId, reason, label, createdAt: new Date().toISOString(),
        durationSeconds, sizeBytes: contents.length, milestone,
      };
      const path = join(root, record.id + '.mp4');
      await atomicWrite(path, contents);
      try {
        await writeIndex(root, [record, ...clips.filter((clip) => clip !== expired)]);
      } catch (error) {
        await rm(path, { force: true });
        throw error;
      }
      if (expired) await rm(join(root, expired.id + '.mp4'), { force: true });
      return record;
    });
  }

  list(cameraId?: string): Promise<EventClipRecord[]> {
    return this.#serialize(async (_root, clips) =>
      cameraId === undefined ? clips : clips.filter((clip) => clip.cameraId === cameraId));
  }

  readClip(id: string): Promise<{ record: EventClipRecord; path: string; sizeBytes: number } | null> {
    requireId(id);
    return this.#serialize(async (root, clips) => {
      const record = clips.find((clip) => clip.id === id);
      if (!record) return null;
      const path = join(root, id + '.mp4');
      const file = await lstat(path).catch((err) => {
        if (!missing(err)) throw err;
      });
      if (!file?.isFile() || file.size !== record.sizeBytes) return null;
      return { record, path, sizeBytes: file.size };
    });
  }

  setMilestone(id: string, milestone: boolean): Promise<boolean> {
    requireId(id);
    return this.#serialize(async (root, clips) => {
      const record = clips.find((clip) => clip.id === id);
      if (!record) return false;
      if (record.milestone !== milestone) {
        record.milestone = milestone;
        await writeIndex(root, clips);
      }
      return true;
    });
  }

  delete(id: string): Promise<boolean> {
    requireId(id);
    return this.#serialize(async (root, clips) => {
      const index = clips.findIndex((clip) => clip.id === id);
      if (index < 0) return false;
      clips.splice(index, 1);
      await writeIndex(root, clips);
      await rm(join(root, id + '.mp4'), { force: true });
      return true;
    });
  }

  async #serialize<T>(work: (root: string, clips: EventClipRecord[]) => Promise<T>): Promise<T> {
    await mkdir(this.#directory, { recursive: true, mode: 0o700 });
    const directory = await lstat(this.#directory);
    if (!directory.isDirectory()) throw new Error('Invalid event clip directory.');
    if ((directory.mode & 0o777) !== 0o700) await chmod(this.#directory, 0o700);
    const root = await realpath(this.#directory);
    const result = (pending.get(root) ?? Promise.resolve()).then(async () => work(root, await readIndex(root)));
    const tail = result.then(() => undefined, () => undefined);
    pending.set(root, tail);
    try {
      return await result;
    } finally {
      if (pending.get(root) === tail) pending.delete(root);
    }
  }
}

interface SegmentProcess {
  stdout: Readable;
  on(event: 'error', listener: (error: Error) => void): void;
  once(event: 'close', listener: () => void): void;
  kill(signal: NodeJS.Signals): boolean;
}

export interface RingBufferRecorderOptions {
  rtspUrl: string;
  portableMp4?: boolean;
  spawnImpl?: (file: string, args: string[], options: { stdio: ['ignore', 'pipe', 'ignore'] }) => SegmentProcess;
  execImpl?: (file: string, args: string[], options: {
    signal: AbortSignal; timeout: number; killSignal: NodeJS.Signals;
  }) => Promise<unknown>;
}

type CaptureOptions = Omit<ClipDetails, 'durationSeconds'> & { store: EventClipStore; postRollMs?: number };

interface Segment {
  slot: number;
  filename: string;
  duration: number;
}

interface Recording {
  controller: AbortController;
  segments: Map<number, Segment>;
  activeSlot: number;
  stopped: Promise<void>;
  stopRequested: boolean;
}

// Match the authority as written so URL normalization never widens the allowlist.
function loopbackUrl(input: string): string {
  const url = URL.parse(input);
  if (!/^rtsp:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+(?=[/?]|$)/i.test(input) || !url ||
      !Number(url.port) || url.hash || /[\s\\\p{Cc}]/u.test(input)) {
    throw new Error('Event recording requires a loopback RTSP URL with an explicit port.');
  }
  return url.href;
}

export class RingBufferRecorder {
  readonly #directory: string;
  readonly #url: string;
  readonly #spawn: NonNullable<RingBufferRecorderOptions['spawnImpl']>;
  readonly #exec: NonNullable<RingBufferRecorderOptions['execImpl']>;
  readonly #portableMp4: boolean;
  readonly #captures = new Set<Promise<EventClipRecord>>();
  #paused = false;
  #recording?: Recording;
  #retry?: NodeJS.Timeout;
  #disposal?: Promise<void>;

  constructor({ rtspUrl, portableMp4 = false, spawnImpl = spawn, execImpl = exec }: RingBufferRecorderOptions) {
    this.#url = loopbackUrl(rtspUrl);
    this.#spawn = spawnImpl;
    this.#exec = execImpl;
    this.#portableMp4 = portableMp4;
    this.#directory = mkdtempSync(join(tmpdir(), 'cunea-ring-'));
    this.#connect();
  }

  pause(): void {
    this.#paused = true;
    clearTimeout(this.#retry);
    this.#retry = undefined;
    if (this.#recording) {
      this.#recording.stopRequested = true;
      this.#recording.controller.abort();
    }
  }

  resume(): void {
    if (this.#disposal) return;
    this.#paused = false;
    this.#connect();
  }

  dispose(): Promise<void> {
    if (!this.#disposal) {
      this.#paused = true;
      this.#disposal = this.#cleanup();
    }
    return this.#disposal;
  }

  async #cleanup() {
    this.pause();
    await Promise.allSettled([this.#recording?.stopped, ...this.#captures]);
    await rm(this.#directory, { recursive: true, force: true });
  }

  async captureEvent({ postRollMs = 4000, ...options }: CaptureOptions): Promise<EventClipRecord> {
    const recording = this.#recording;
    if (this.#paused || !recording || recording.controller.signal.aborted) throw new Error('Event recording is inactive.');
    if (!Number.isFinite(postRollMs) || postRollMs < 0 || postRollMs > 2_147_483_647) {
      throw new Error('Invalid event clip post-roll.');
    }
    const capture = this.#capture(recording, postRollMs, options);
    this.#captures.add(capture);
    try {
      return await capture;
    } finally {
      this.#captures.delete(capture);
    }
  }

  async #capture(recording: Recording, postRollMs: number, { store, ...details }: Omit<CaptureOptions, 'postRollMs'>) {
    const { signal } = recording.controller;
    if (postRollMs) await delay(postRollMs, undefined, { signal });
    signal.throwIfAborted();
    const completed = [...recording.segments.values()].reverse().filter(({ slot }) => slot !== recording.activeSlot);
    const ordered = await Promise.all(completed.map(async (segment) => ({
      segment, file: await lstat(join(this.#directory, segment.filename), { bigint: true }),
    })));
    ordered.sort((a, b) => a.file.mtimeNs > b.file.mtimeNs ? -1 : a.file.mtimeNs < b.file.mtimeNs ? 1 : 0);
    const staging = await mkdtemp(join(this.#directory, 'capture-'));
    try {
      const files: string[] = [];
      let durationSeconds = 0;
      for (const { segment, file } of ordered) {
        signal.throwIfAborted();
        if (!file.isFile() || file.size === 0n || durationSeconds + segment.duration > MAX_SECONDS + 0.001) break;
        const source = join(this.#directory, segment.filename);
        const name = segment.filename;
        await copyFile(source, join(staging, name));
        const after = await lstat(source, { bigint: true });
        const overwritten = recording.activeSlot === segment.slot || recording.segments.get(segment.slot) !== segment ||
          after.ino !== file.ino || after.ctimeNs !== file.ctimeNs || after.size !== file.size;
        if (overwritten) break;
        files.unshift(name);
        durationSeconds += segment.duration;
      }
      if (!files.length) throw new Error('No recent completed video segments are available.');
      const list = join(staging, 'segments.ffconcat');
      const output = join(staging, 'clip.mp4');
      await writeFile(list, files.map((name) => "file '" + name + "'").join('\n') + '\n', { mode: 0o600 });
      signal.throwIfAborted();
      try {
        let videoCodec = ['-c:v', 'copy'];
        if (this.#portableMp4) {
          const { stdout } = await exec('ffprobe', [
            '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,pix_fmt',
            '-of', 'default=nw=1', join(staging, files[0]),
          ], { signal, timeout: 5_000, killSignal: 'SIGKILL' });
          if (!stdout.includes('codec_name=h264') || !/^pix_fmt=yuv420p$/m.test(stdout)) {
            videoCodec = ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p'];
          }
        }
        await this.#exec('ffmpeg', [
          '-hide_banner', '-loglevel', 'error', '-nostdin', '-protocol_whitelist', 'file', '-f', 'concat', '-safe', '1',
          '-i', list, '-map', '0:v:0', '-map', '0:a:0?', ...videoCodec,
          '-c:a', this.#portableMp4 ? 'aac' : 'copy', '-movflags', '+faststart', output,
        ], { signal, timeout: this.#portableMp4 ? 30_000 : 15_000, killSignal: 'SIGKILL' });
      } catch {
        signal.throwIfAborted();
        throw new Error('Could not remux the event clip.');
      }
      signal.throwIfAborted();
      return await store.saveFromFile({ ...details, mp4Path: output, durationSeconds: Math.round(durationSeconds * 1000) / 1000 });
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  #connect(): void {
    if (this.#paused || this.#recording || this.#retry) return;
    let child: SegmentProcess;
    try {
      child = this.#spawn('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-nostdin', '-rtsp_transport', 'tcp', '-timeout', '15000000',
        '-i', this.#url, '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy', '-f', 'segment',
        '-segment_time', '2', '-segment_wrap', String(SEGMENT_COUNT), '-reset_timestamps', '1',
        '-segment_list', 'pipe:1', '-segment_list_type', 'csv', join(this.#directory, 'seg-%02d.ts'),
      ], { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      this.#scheduleRetry();
      return;
    }
    const controller = new AbortController();
    let closed!: () => void;
    const stopped = new Promise<void>((resolveStopped) => { closed = resolveStopped; });
    const recording: Recording = { controller, stopped, segments: new Map(), activeSlot: 0, stopRequested: false };
    this.#recording = recording;
    const stop = () => { child.kill('SIGKILL'); };
    controller.signal.addEventListener('abort', stop, { once: true });
    process.once('exit', stop);
    child.on('error', () => {});
    child.stdout.on('error', () => controller.abort());
    const segmentList = createInterface({ input: child.stdout, crlfDelay: Infinity });
    segmentList.on('error', () => controller.abort());
    segmentList.on('line', (line) => {
      const match = /^(seg-(\d{2})\.ts),([\d.]+),([\d.]+)$/.exec(line);
      if (!match) return;
      const [, filename, number, start, end] = match;
      const slot = Number(number);
      const duration = Number(end) - Number(start);
      if (slot >= SEGMENT_COUNT || !Number.isFinite(duration) || duration <= 0) return;
      recording.activeSlot = (slot + 1) % SEGMENT_COUNT;
      recording.segments.delete(slot);
      recording.segments.set(slot, { slot, filename, duration });
    });
    child.once('close', () => {
      segmentList.close();
      process.off('exit', stop);
      controller.signal.removeEventListener('abort', stop);
      controller.abort();
      this.#recording = undefined;
      closed();
      if (recording.stopRequested) this.#connect();
      else this.#scheduleRetry();
    });
  }

  #scheduleRetry(): void {
    if (this.#paused) return;
    this.#retry = setTimeout(() => {
      this.#retry = undefined;
      this.#connect();
    }, 1000);
    this.#retry.unref();
  }
}
