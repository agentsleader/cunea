import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { EventClipRecord } from '@cunea/shared';

export type { EventClipRecord } from '@cunea/shared';

export const MAX_TIMELAPSE_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_CLIP_BYTES = 25 * 1024 * 1024;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const FRAME_FILE_PATTERN = /^(\d{4}-\d{2}-\d{2})\.jpg$/;
const DEFAULT_FPS = 4;
const DEFAULT_HIGHLIGHT_WINDOW_HOURS = 14;
const DEFAULT_MAX_HIGHLIGHT_CLIPS = 8;
const DEFAULT_MAX_HIGHLIGHT_SECONDS = 60;
const FFMPEG_TIMEOUT_MS = 60_000;
const HOUR_MS = 60 * 60 * 1000;

const execFileAsync = promisify(execFile);
const pendingDirs = new Map<string, Promise<void>>();

export type ExecFileImpl = (
  file: string,
  args: string[],
  options: { timeout: number; killSignal: NodeJS.Signals; maxBuffer?: number },
) => Promise<{ stdout: string | Buffer; stderr: string | Buffer }>;

export interface RecordDailyFrameOptions {
  date?: Date;
  force?: boolean;
  minLuminance?: number;
}

export interface DailyFrameResult {
  saved: boolean;
  skippedReason?: 'already_recorded' | 'too_dark';
  cameraId: string;
  date: string;
  path: string;
  sizeBytes: number;
}

export interface TimelapseDayEntry {
  date: string;
  sizeBytes: number;
  path: string;
}

export interface TimelapseDayList {
  cameraId: string;
  totalDays: number;
  firstDate: string | null;
  lastDate: string | null;
  days: TimelapseDayEntry[];
}

export interface ExportTimelapseOptions {
  fps?: number;
  outPath?: string;
  execImpl?: ExecFileImpl;
}

export interface TimelapseExportResult {
  cameraId: string;
  path: string;
  frameCount: number;
  fps: number;
  durationSeconds: number;
  sizeBytes: number;
  firstDate: string;
  lastDate: string;
}

export interface HighlightReelOptions {
  resolveClipPath: (clip: EventClipRecord) => string | null | Promise<string | null>;
  outPath: string;
  windowHours?: number;
  maxClips?: number;
  maxDurationSeconds?: number;
  now?: number;
  normalizeVideo?: boolean;
  execImpl?: ExecFileImpl;
}

export interface HighlightReelResult {
  path: string;
  clipIds: string[];
  clipCount: number;
  durationSeconds: number;
  sizeBytes: number;
  windowHours: number;
  generatedAt: string;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

function isSymlinkError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === 'ELOOP' || code === 'EMLINK';
}

export function sanitizeCameraId(cameraId: string): string {
  if (typeof cameraId !== 'string') throw new Error('Invalid camera ID.');
  const cleaned = cameraId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  if (!cleaned) throw new Error('Invalid camera ID.');
  return cleaned;
}

function requireValidDate(date: string): string {
  if (typeof date !== 'string' || !DATE_PATTERN.test(date)) {
    throw new Error('Invalid timelapse date; expected YYYY-MM-DD.');
  }
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  const day = Number(date.slice(8, 10));
  const check = new Date(Date.UTC(year, month - 1, day));
  if (!Number.isFinite(check.getTime()) || check.toISOString().slice(0, 10) !== date) {
    throw new Error('Invalid calendar date.');
  }
  return date;
}

function formatUtcDate(date: Date): string {
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) {
    throw new Error('Invalid date provided for timelapse frame.');
  }
  return date.toISOString().slice(0, 10);
}

function validateJpegBuffer(jpeg: Buffer): void {
  if (!Buffer.isBuffer(jpeg) || jpeg.length < 4) {
    throw new Error('Expected a valid JPEG buffer.');
  }
  if (jpeg.length > MAX_TIMELAPSE_FRAME_BYTES) {
    throw new Error('Timelapse frame exceeds 8 MiB limit.');
  }
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) {
    throw new Error('Expected a JPEG starting with SOI marker (0xff 0xd8).');
  }
}

function validateMp4Header(mp4: Buffer, maxBytes: number): void {
  if (!Buffer.isBuffer(mp4) || mp4.length > maxBytes) {
    throw new Error(`MP4 exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit.`);
  }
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

async function ensurePrivateDir(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (!info.isDirectory()) throw new Error('Expected a directory path.');
  if ((info.mode & 0o777) !== 0o700) await chmod(dir, 0o700);
  return realpath(dir);
}

async function atomicWritePrivate(targetPath: string, data: Buffer | string): Promise<void> {
  const tempPath = `${targetPath}.${randomUUID()}.tmp`;
  const handle = await open(tempPath, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(data);
    } finally {
      await handle.close();
    }
    await rename(tempPath, targetPath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function readRegularFileNoFollow(filePath: string, maxBytes: number): Promise<Buffer | null> {
  let handle;
  try {
    handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (isMissing(error) || isSymlinkError(error)) return null;
    throw error;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > maxBytes) return null;
    const buffer = Buffer.alloc(info.size);
    for (let offset = 0; offset < info.size;) {
      const { bytesRead } = await handle.read(buffer, offset, info.size - offset);
      if (!bytesRead) throw new Error('File changed while reading.');
      offset += bytesRead;
    }
    return buffer;
  } finally {
    await handle.close();
  }
}

async function measureJpegLuminance(jpeg: Buffer, execImpl: ExecFileImpl): Promise<number | null> {
  const staging = await mkdtemp(join(tmpdir(), 'cunea-luma-'));
  try {
    await chmod(staging, 0o700);
    const framePath = join(staging, 'frame.jpg');
    await writeFile(framePath, jpeg, { mode: 0o600, flag: 'wx' });
    const rawPath = join(staging, 'luma.gray');
    await execImpl('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-i', framePath,
      '-frames:v', '1',
      '-vf', 'scale=16:16,format=gray',
      '-f', 'rawvideo',
      rawPath,
    ], { timeout: 10_000, killSignal: 'SIGKILL' });
    const raw = await readRegularFileNoFollow(rawPath, 1024);
    if (!raw || raw.length === 0) return null;
    let sum = 0;
    for (const value of raw) sum += value;
    return sum / raw.length;
  } catch {
    return null;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function probeDimensions(filePath: string, execImpl: ExecFileImpl): Promise<{ width: number; height: number } | null> {
  try {
    const { stdout } = await execImpl('ffprobe', [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height',
      '-of', 'csv=s=x:p=0',
      filePath,
    ], { timeout: 10_000, killSignal: 'SIGKILL' });
    const match = /^(\d+)x(\d+)/.exec(String(stdout).trim());
    if (!match) return null;
    const width = Math.max(2, Number(match[1]) - (Number(match[1]) % 2));
    const height = Math.max(2, Number(match[2]) - (Number(match[2]) % 2));
    return { width, height };
  } catch {
    return null;
  }
}

function serializeByKey<T>(key: string, work: () => Promise<T>): Promise<T> {
  const result = (pendingDirs.get(key) ?? Promise.resolve()).then(work);
  const tail = result.then(() => undefined, () => undefined);
  pendingDirs.set(key, tail);
  return result.finally(() => {
    if (pendingDirs.get(key) === tail) pendingDirs.delete(key);
  });
}

export class GrowthTimelapseStore {
  readonly #timelapseRoot: string;
  readonly #exec: ExecFileImpl;

  constructor(dataDir = join(homedir(), '.cunea'), execImpl: ExecFileImpl = execFileAsync) {
    this.#timelapseRoot = join(resolve(dataDir), 'timelapse');
    this.#exec = execImpl;
  }

  async recordDailyFrame(
    cameraId: string,
    jpegBuffer: Buffer,
    options: RecordDailyFrameOptions = {},
  ): Promise<DailyFrameResult> {
    const safeCameraId = sanitizeCameraId(cameraId);
    validateJpegBuffer(jpegBuffer);
    const date = formatUtcDate(options.date ?? new Date());
    const force = options.force === true;
    const minLuminance = options.minLuminance;
    if (minLuminance !== undefined && (!Number.isFinite(minLuminance) || minLuminance < 0)) {
      throw new Error('Invalid minLuminance threshold.');
    }

    const cameraDir = join(this.#timelapseRoot, safeCameraId);
    return serializeByKey(cameraDir, async () => {
      await ensurePrivateDir(this.#timelapseRoot);
      const root = await ensurePrivateDir(cameraDir);
      const framePath = join(root, `${date}.jpg`);

      if (!force) {
        const existing = await lstat(framePath).catch((err) => {
          if (isMissing(err)) return null;
          throw err;
        });
        if (existing?.isFile()) {
          return {
            saved: false,
            skippedReason: 'already_recorded',
            cameraId: safeCameraId,
            date,
            path: framePath,
            sizeBytes: existing.size,
          };
        }
      }

      if (minLuminance !== undefined && minLuminance > 0) {
        const luma = await measureJpegLuminance(jpegBuffer, this.#exec);
        if (luma !== null) {
          const threshold = minLuminance <= 1 ? minLuminance * 255 : minLuminance;
          if (luma < threshold) {
            return {
              saved: false,
              skippedReason: 'too_dark',
              cameraId: safeCameraId,
              date,
              path: framePath,
              sizeBytes: 0,
            };
          }
        }
      }

      const payload = Buffer.from(jpegBuffer);
      await atomicWritePrivate(framePath, payload);
      return {
        saved: true,
        cameraId: safeCameraId,
        date,
        path: framePath,
        sizeBytes: payload.length,
      };
    });
  }

  async listDays(cameraId: string): Promise<TimelapseDayList> {
    const safeCameraId = sanitizeCameraId(cameraId);
    const cameraDir = join(this.#timelapseRoot, safeCameraId);
    return serializeByKey(cameraDir, async () => {
      const entries = await readdir(cameraDir, { withFileTypes: true }).catch((err) => {
        if (isMissing(err)) return null;
        throw err;
      });
      if (!entries) {
        return { cameraId: safeCameraId, totalDays: 0, firstDate: null, lastDate: null, days: [] };
      }

      const root = await realpath(cameraDir);
      const days: TimelapseDayEntry[] = [];
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const match = FRAME_FILE_PATTERN.exec(entry.name);
        if (!match) continue;
        const date = match[1];
        try {
          requireValidDate(date);
        } catch {
          continue;
        }
        const framePath = join(root, entry.name);
        const info = await lstat(framePath).catch(() => null);
        if (!info?.isFile() || info.size < 4 || info.size > MAX_TIMELAPSE_FRAME_BYTES) continue;
        days.push({ date, sizeBytes: info.size, path: framePath });
      }

      days.sort((a, b) => a.date.localeCompare(b.date));
      return {
        cameraId: safeCameraId,
        totalDays: days.length,
        firstDate: days[0]?.date ?? null,
        lastDate: days.at(-1)?.date ?? null,
        days,
      };
    });
  }

  async readDayFrame(cameraId: string, date: string): Promise<Buffer | null> {
    const safeCameraId = sanitizeCameraId(cameraId);
    const validDate = requireValidDate(date);
    const cameraDir = join(this.#timelapseRoot, safeCameraId);
    return serializeByKey(cameraDir, async () => {
      const framePath = join(cameraDir, `${validDate}.jpg`);
      const bytes = await readRegularFileNoFollow(framePath, MAX_TIMELAPSE_FRAME_BYTES);
      if (!bytes || bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
      return bytes;
    });
  }

  async exportTimelapseMp4(
    cameraId: string,
    options: ExportTimelapseOptions = {},
  ): Promise<TimelapseExportResult> {
    const safeCameraId = sanitizeCameraId(cameraId);
    const fps = options.fps ?? DEFAULT_FPS;
    if (!Number.isFinite(fps) || fps < 0.5 || fps > 60) {
      throw new Error('Timelapse fps must be between 0.5 and 60.');
    }
    const execImpl = options.execImpl ?? this.#exec;
    const listing = await this.listDays(safeCameraId);
    if (listing.days.length === 0) {
      throw new Error(`No daily timelapse frames recorded for camera "${safeCameraId}".`);
    }

    const staging = await mkdtemp(join(tmpdir(), 'cunea-timelapse-'));
    try {
      await chmod(staging, 0o700);
      const frameDuration = (1 / fps).toFixed(6);
      const concatLines: string[] = ['ffconcat version 1.0'];
      let stagedCount = 0;
      let firstStagedPath = '';

      for (const day of listing.days) {
        const bytes = await readRegularFileNoFollow(day.path, MAX_TIMELAPSE_FRAME_BYTES);
        if (!bytes || bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) continue;
        const name = `frame-${String(stagedCount).padStart(6, '0')}.jpg`;
        const stagedPath = join(staging, name);
        await writeFile(stagedPath, bytes, { mode: 0o600, flag: 'wx' });
        if (stagedCount === 0) firstStagedPath = stagedPath;
        concatLines.push(`file '${name}'`, `duration ${frameDuration}`);
        stagedCount++;
      }

      if (stagedCount === 0) {
        throw new Error(`No readable JPEG frames found for camera "${safeCameraId}".`);
      }
      // Repeat final frame without trailing duration so concat demuxer holds it for one full slot.
      concatLines.push(`file 'frame-${String(stagedCount - 1).padStart(6, '0')}.jpg'`);

      const listPath = join(staging, 'frames.ffconcat');
      const stagedOut = join(staging, 'timelapse.mp4');
      await writeFile(listPath, concatLines.join('\n') + '\n', { mode: 0o600, flag: 'wx' });

      const dims = await probeDimensions(firstStagedPath, execImpl);
      const vf = dims
        ? `scale=${dims.width}:${dims.height}:force_original_aspect_ratio=decrease:out_range=tv,pad=${dims.width}:${dims.height}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p`
        : 'scale=trunc(iw/2)*2:trunc(ih/2)*2:out_range=tv,format=yuv420p';

      await execImpl('ffmpeg', [
        '-hide_banner', '-loglevel', 'error', '-nostdin',
        '-protocol_whitelist', 'file',
        '-f', 'concat', '-safe', '1',
        '-i', listPath,
        '-vf', vf,
        '-r', String(fps),
        '-c:v', 'libx264',
        '-preset', 'fast',
        '-pix_fmt', 'yuv420p',
        '-color_range', 'tv',
        '-movflags', '+faststart',
        stagedOut,
      ], { timeout: FFMPEG_TIMEOUT_MS, killSignal: 'SIGKILL' });

      const mp4 = await readRegularFileNoFollow(stagedOut, 256 * 1024 * 1024);
      if (!mp4) throw new Error('Timelapse export produced no output file.');
      validateMp4Header(mp4, 256 * 1024 * 1024);

      const finalOutPath = options.outPath
        ? resolve(options.outPath)
        : join(await ensurePrivateDir(join(this.#timelapseRoot, safeCameraId)), 'timelapse.mp4');
      await mkdir(dirname(finalOutPath), { recursive: true });
      await atomicWritePrivate(finalOutPath, mp4);

      return {
        cameraId: safeCameraId,
        path: finalOutPath,
        frameCount: stagedCount,
        fps,
        durationSeconds: Math.round((stagedCount / fps) * 1000) / 1000,
        sizeBytes: mp4.length,
        firstDate: listing.firstDate!,
        lastDate: listing.lastDate!,
      };
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
}

const BABBLE_OR_LAUGH = /\b(?:babbl\w*|laugh\w*|giggl\w*|coo\w*|smil\w*|chatter|milestone)\b/i;
const WAKE_OR_MOVEMENT = /\b(?:wake|woke|morning|stir\w*|mov\w*|roll\w*|stretch\w*|stand\w*|sit\w*)\b/i;

function scoreHighlightClip(clip: EventClipRecord): number {
  let score = 50;
  if (clip.milestone) score += 1000;
  const text = `${clip.reason} ${clip.label}`;
  if (BABBLE_OR_LAUGH.test(text)) score += 500;
  if (WAKE_OR_MOVEMENT.test(text)) score += 250;
  return score;
}

export async function buildMorningHighlightReel(
  clips: readonly EventClipRecord[],
  options: HighlightReelOptions,
): Promise<HighlightReelResult> {
  const windowHours = options.windowHours ?? DEFAULT_HIGHLIGHT_WINDOW_HOURS;
  const maxClips = options.maxClips ?? DEFAULT_MAX_HIGHLIGHT_CLIPS;
  const maxDurationSeconds = options.maxDurationSeconds ?? DEFAULT_MAX_HIGHLIGHT_SECONDS;
  const now = options.now ?? Date.now();
  const execImpl = options.execImpl ?? execFileAsync;

  if (!Number.isFinite(windowHours) || windowHours <= 0) {
    throw new Error('Highlight reel windowHours must be a positive number.');
  }
  if (!Number.isInteger(maxClips) || maxClips < 1) {
    throw new Error('Highlight reel maxClips must be a positive integer.');
  }
  if (!Number.isFinite(maxDurationSeconds) || maxDurationSeconds <= 0) {
    throw new Error('Highlight reel maxDurationSeconds must be positive.');
  }
  if (!options.outPath || typeof options.outPath !== 'string') {
    throw new Error('Highlight reel outPath is required.');
  }

  const cutoff = now - windowHours * HOUR_MS;
  const eligible = clips
    .map((clip) => ({ clip, createdAtMs: Date.parse(clip.createdAt), score: scoreHighlightClip(clip) }))
    .filter(({ createdAtMs }) => Number.isFinite(createdAtMs) && createdAtMs >= cutoff && createdAtMs <= now)
    .sort((a, b) => b.score - a.score || b.createdAtMs - a.createdAtMs);

  const selected: { clip: EventClipRecord; createdAtMs: number; bytes: Buffer; duration: number }[] = [];
  let totalDuration = 0;

  for (const candidate of eligible) {
    if (selected.length >= maxClips) break;
    const duration = Number.isFinite(candidate.clip.durationSeconds) && candidate.clip.durationSeconds > 0
      ? candidate.clip.durationSeconds
      : 5;
    if (selected.length > 0 && totalDuration + duration > maxDurationSeconds + 0.001) continue;

    const resolvedPath = await options.resolveClipPath(candidate.clip);
    if (!resolvedPath) continue;
    const bytes = await readRegularFileNoFollow(resolvedPath, MAX_CLIP_BYTES);
    if (!bytes) continue;
    try {
      validateMp4Header(bytes, MAX_CLIP_BYTES);
    } catch {
      continue;
    }

    selected.push({ clip: candidate.clip, createdAtMs: candidate.createdAtMs, bytes, duration });
    totalDuration += duration;
  }

  if (selected.length === 0) {
    throw new Error('No eligible clips available for morning highlight reel.');
  }

  // Present the morning highlight story in chronological order.
  selected.sort((a, b) => a.createdAtMs - b.createdAtMs);

  const staging = await mkdtemp(join(tmpdir(), 'cunea-highlight-'));
  try {
    await chmod(staging, 0o700);
    const concatLines: string[] = ['ffconcat version 1.0'];
    for (const [index, item] of selected.entries()) {
      const name = `clip-${String(index).padStart(3, '0')}.mp4`;
      await writeFile(join(staging, name), item.bytes, { mode: 0o600, flag: 'wx' });
      concatLines.push(`file '${name}'`);
    }

    const listPath = join(staging, 'clips.ffconcat');
    const stagedOut = join(staging, 'morning-highlight.mp4');
    await writeFile(listPath, concatLines.join('\n') + '\n', { mode: 0o600, flag: 'wx' });

    const runCopy = () => execImpl('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-protocol_whitelist', 'file',
      '-f', 'concat', '-safe', '1',
      '-i', listPath,
      '-map', '0:v:0', '-map', '0:a:0?',
      '-c', 'copy',
      '-movflags', '+faststart',
      stagedOut,
    ], { timeout: FFMPEG_TIMEOUT_MS, killSignal: 'SIGKILL' });

    const runNormalized = () => execImpl('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-protocol_whitelist', 'file',
      '-f', 'concat', '-safe', '1',
      '-i', listPath,
      '-map', '0:v:0', '-map', '0:a:0?',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-movflags', '+faststart',
      stagedOut,
    ], { timeout: FFMPEG_TIMEOUT_MS, killSignal: 'SIGKILL' });

    if (options.normalizeVideo) {
      await runNormalized();
    } else {
      try {
        await runCopy();
      } catch {
        await rm(stagedOut, { force: true }).catch(() => undefined);
        await runNormalized();
      }
    }

    const mp4 = await readRegularFileNoFollow(stagedOut, 256 * 1024 * 1024);
    if (!mp4) throw new Error('Morning highlight reel export produced no output file.');
    validateMp4Header(mp4, 256 * 1024 * 1024);

    const finalOutPath = resolve(options.outPath);
    await mkdir(dirname(finalOutPath), { recursive: true });
    await atomicWritePrivate(finalOutPath, mp4);

    const fileInfo = await stat(finalOutPath);
    return {
      path: finalOutPath,
      clipIds: selected.map((item) => item.clip.id),
      clipCount: selected.length,
      durationSeconds: Math.round(totalDuration * 1000) / 1000,
      sizeBytes: fileInfo.size,
      windowHours,
      generatedAt: new Date(now).toISOString(),
    };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
