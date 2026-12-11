import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { writePrivateJson } from './camera-secrets.ts';

import type { ParentVoiceClip, SoothingSoundStats } from '@cunea/shared';
export type { ParentVoiceClip, SoothingSoundStats } from '@cunea/shared';

const defaultRoot = () => join(homedir(), '.cunea', 'soothe-clips');
const MAX_CLIPS = 12;
const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;
const MAX_CLIP_SECONDS = 15;
const SAMPLE_RATE = 16_000;
const BYTES_PER_SAMPLE = 2;
const BYTES_PER_SECOND = SAMPLE_RATE * BYTES_PER_SAMPLE;
const MAX_PCM_BYTES = MAX_CLIP_SECONDS * BYTES_PER_SECOND;
const MIN_PCM_BYTES = 0.5 * BYTES_PER_SECOND;
const FADE_SAMPLES = 0.03 * SAMPLE_RATE;
const CLIP_ID = /^[a-f0-9-]{8,64}$/;

// Serialize read-modify-write operations even when two instances share the same directory.
const pending = new Map<string, Promise<void>>();
async function serialize<T>(root: string, work: () => Promise<T>): Promise<T> {
  const result = (pending.get(root) ?? Promise.resolve()).then(work);
  const tail = result.then(() => undefined, () => undefined);
  pending.set(root, tail);
  try {
    return await result;
  } finally {
    if (pending.get(root) === tail) pending.delete(root);
  }
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
}

async function prepare(root: string) {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = await lstat(root);
  if (!directory.isDirectory()) throw new Error('Invalid voice bank directory.');
  if ((directory.mode & 0o777) !== 0o700) await chmod(root, 0o700);
}

async function readPrivateFile(path: string, maxBytes = Infinity): Promise<Buffer | undefined> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error) => {
    if (!missing(error)) throw error;
  });
  if (!handle) return;
  try {
    const file = await handle.stat();
    if (!file.isFile() || file.size > maxBytes) throw new Error('Invalid voice bank file.');
    if ((file.mode & 0o777) !== 0o600) await handle.chmod(0o600);
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

function cleanLabel(label: string): string {
  const cleaned = label.replace(/[\p{Cc}\p{Cs}\p{Bidi_Control}]/gu, ' ').replace(/\s+/gu, ' ').trim();
  return [...cleaned].slice(0, 40).join('').trimEnd();
}

function validClipSize(size: unknown): size is number {
  return typeof size === 'number' && size >= MIN_PCM_BYTES && size <= MAX_PCM_BYTES && size % BYTES_PER_SAMPLE === 0;
}

function requireClipId(id: string) {
  if (typeof id !== 'string' || !CLIP_ID.test(id)) throw new Error('Invalid voice clip ID.');
}

async function readClips(path: string): Promise<ParentVoiceClip[]> {
  const bytes = await readPrivateFile(path, 32 * 1024);
  if (!bytes) return [];
  const index = object(JSON.parse(bytes.toString('utf8')));
  if (index?.version !== 1 || !Array.isArray(index.clips) || index.clips.length > MAX_CLIPS) {
    throw new Error('Invalid voice clip index.');
  }
  const ids = new Set<string>();
  return (index.clips as unknown[]).map((value) => {
    const { id, label, createdAt, sizeBytes, durationSeconds } = object(value) ?? {};
    if (typeof id !== 'string' || !CLIP_ID.test(id) || ids.has(id) ||
        typeof label !== 'string' || !label || cleanLabel(label) !== label ||
        typeof createdAt !== 'string' || !Number.isFinite(Date.parse(createdAt)) ||
        !validClipSize(sizeBytes) || durationSeconds !== sizeBytes / BYTES_PER_SECOND) {
      throw new Error('Invalid voice clip metadata.');
    }
    ids.add(id);
    return { id, label, createdAt, sizeBytes, durationSeconds };
  });
}

function transcode(audio: Buffer, mimeType: string | undefined, ffmpegBin: string): Promise<Buffer> {
  const type = mimeType?.split(';', 1)[0].trim().toLowerCase();
  const raw = type === 'audio/pcm';
  if (raw && audio.length % BYTES_PER_SAMPLE !== 0) throw new Error('Raw PCM must contain complete 16-bit samples.');
  // MP4 recordings with metadata after their audio packets need a seekable input.
  const mp4 = !raw && (type === 'audio/mp4' || type === 'audio/x-m4a' || audio.toString('ascii', 4, 8) === 'ftyp');
  return new Promise((resolvePcm, reject) => {
    const child = spawn(ffmpegBin, [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-protocol_whitelist', mp4 ? 'pipe,cache' : 'pipe',
      ...(raw ? ['-f', 's16le', '-ar', String(SAMPLE_RATE), '-ac', '1'] : []),
      ...(mp4 ? ['-read_ahead_limit', String(MAX_UPLOAD_BYTES)] : []),
      '-i', mp4 ? 'cache:pipe:0' : 'pipe:0', '-map', '0:a:0', '-ac', '1', '-ar', String(SAMPLE_RATE),
      '-f', 's16le', '-t', String(MAX_CLIP_SECONDS), 'pipe:1',
    ], { stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    let length = 0;
    function fail() {
      child.kill('SIGKILL');
      reject(new Error('Could not decode the voice recording.'));
    }
    const timeout = setTimeout(fail, 15_000);
    timeout.unref();
    child.on('error', fail);
    child.stdin.on('error', (error: NodeJS.ErrnoException) => {
      // FFmpeg can stop reading once the 15-second output limit is reached.
      if (error.code !== 'EPIPE') fail();
    });
    child.stdout.on('error', fail);
    child.stdout.on('data', (chunk: Buffer) => {
      length += chunk.length;
      if (length > MAX_PCM_BYTES) fail();
      else chunks.push(chunk);
    });
    child.once('close', (code) => {
      clearTimeout(timeout);
      if (code !== 0 || length > MAX_PCM_BYTES || length % BYTES_PER_SAMPLE !== 0) {
        reject(new Error('Could not decode the voice recording.'));
      } else if (length < MIN_PCM_BYTES) {
        reject(new Error('Record at least 0.5 seconds of audio.'));
      } else {
        resolvePcm(Buffer.concat(chunks, length));
      }
    });
    child.stdin.end(audio);
  });
}

function fade(pcm: Buffer, atStart: boolean, atEnd: boolean) {
  const length = pcm.length / BYTES_PER_SAMPLE;
  const samples = Math.min(FADE_SAMPLES, length);
  for (let i = 0; i < samples; i++) {
    const gain = i / FADE_SAMPLES;
    if (atStart) {
      const start = i * BYTES_PER_SAMPLE;
      pcm.writeInt16LE(Math.round(pcm.readInt16LE(start) * gain), start);
    }
    if (atEnd) {
      const end = (length - 1 - i) * BYTES_PER_SAMPLE;
      pcm.writeInt16LE(Math.round(pcm.readInt16LE(end) * gain), end);
    }
  }
}

function loopPcm(pcm: Buffer, seconds: number): Buffer {
  if (!Number.isFinite(seconds) || seconds < 0) throw new RangeError('Choose a non-negative loop duration.');
  const length = Math.round(Math.min(seconds, 60) * SAMPLE_RATE) * BYTES_PER_SAMPLE;
  if (length === pcm.length) return pcm;
  const output = Buffer.alloc(length);
  let written = pcm.copy(output);
  const overlap = FADE_SAMPLES * BYTES_PER_SAMPLE;
  while (written < length) {
    const seam = written - overlap;
    for (let i = 0; i < FADE_SAMPLES; i++) {
      const offset = i * BYTES_PER_SAMPLE;
      const blend = i / (FADE_SAMPLES - 1);
      const mixed = output.readInt16LE(seam + offset) * (1 - blend) + pcm.readInt16LE(offset) * blend;
      output.writeInt16LE(Math.round(mixed), seam + offset);
    }
    written += pcm.copy(output, written, overlap);
  }
  fade(output, false, true);
  return output;
}

export class ParentVoiceBank {
  readonly #root: string;
  readonly #index: string;

  constructor(root = defaultRoot()) {
    this.#root = resolve(root);
    this.#index = join(this.#root, 'clips.json');
  }

  async saveClip({ label, audioBuffer, mimeType, ffmpegBin = 'ffmpeg' }: {
    label: string;
    audioBuffer: Buffer;
    mimeType?: string;
    ffmpegBin?: string;
  }): Promise<ParentVoiceClip> {
    label = cleanLabel(label);
    if (!label) throw new Error('Enter a label for the voice clip.');
    if (!audioBuffer.length || audioBuffer.length > MAX_UPLOAD_BYTES) throw new Error('Upload audio up to 2 MiB.');
    const audio = Buffer.from(audioBuffer);

    return serialize(this.#root, async () => {
      await prepare(this.#root);
      const clips = await readClips(this.#index);
      if (clips.length >= MAX_CLIPS) throw new Error('The voice bank is full (12 clips).');
      const pcm = await transcode(audio, mimeType, ffmpegBin);
      fade(pcm, true, true);
      const id = randomUUID();
      const clip = { id, label, durationSeconds: pcm.length / BYTES_PER_SECOND, createdAt: new Date().toISOString(), sizeBytes: pcm.length };
      const path = join(this.#root, id + '.pcm');
      const staged = path + '.tmp';
      try {
        await writeFile(staged, pcm, { mode: 0o600, flag: 'wx' });
        await rename(staged, path);
        try {
          await writePrivateJson(this.#index, { version: 1, clips: [clip, ...clips] });
        } catch (error) {
          await rm(path, { force: true });
          throw error;
        }
        return clip;
      } finally {
        await rm(staged, { force: true });
      }
    });
  }

  listClips(): Promise<ParentVoiceClip[]> {
    return serialize(this.#root, async () => {
      await prepare(this.#root);
      return (await readClips(this.#index)).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    });
  }

  async readClipPcm(id: string, { loopToSeconds }: { loopToSeconds?: number } = {}): Promise<Buffer> {
    requireClipId(id);
    return serialize(this.#root, async () => {
      await prepare(this.#root);
      const clip = (await readClips(this.#index)).find((entry) => entry.id === id);
      if (!clip) throw new Error('Voice clip not found.');
      const pcm = await readPrivateFile(join(this.#root, id + '.pcm'), MAX_PCM_BYTES);
      if (!pcm || pcm.length !== clip.sizeBytes) throw new Error('Invalid stored voice clip.');
      return loopToSeconds === undefined ? pcm : loopPcm(pcm, loopToSeconds);
    });
  }

  async deleteClip(id: string): Promise<boolean> {
    requireClipId(id);
    return serialize(this.#root, async () => {
      await prepare(this.#root);
      const clips = await readClips(this.#index);
      const remaining = clips.filter((clip) => clip.id !== id);
      const indexed = clips.length !== remaining.length;
      if (indexed) await writePrivateJson(this.#index, { version: 1, clips: remaining });
      try {
        // If a previous deletion stopped after updating the index, a retry also removes the PCM.
        await unlink(join(this.#root, id + '.pcm'));
        return true;
      } catch (error) {
        if (!missing(error)) throw error;
        return indexed;
      }
    });
  }
}

export type AdaptiveSound = 'white_noise' | 'shush' | 'lullaby' | `clip:${string}`;

export interface SoothingOutcome {
  cameraId: string;
  sound: AdaptiveSound;
  settled: boolean;
  settleSeconds?: number;
  peakDropDb?: number;
}

interface Totals {
  trials: number;
  settled: number;
  timedSettles: number;
  meanSettleSeconds: number;
  measuredDrops: number;
  meanPeakDropDb: number;
}

const emptyTotals: Totals = { trials: 0, settled: 0, timedSettles: 0, meanSettleSeconds: 0, measuredDrops: 0, meanPeakDropDb: 0 };

function validSound(sound: string): sound is AdaptiveSound {
  return sound === 'white_noise' || sound === 'shush' || sound === 'lullaby' ||
    (sound.startsWith('clip:') && CLIP_ID.test(sound.slice(5)));
}

function validCount(value: unknown, limit = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= limit;
}

function readTotals(value: unknown): Totals {
  const { trials, settled, timedSettles, meanSettleSeconds, measuredDrops, meanPeakDropDb } = object(value) ?? {};
  if (!validCount(trials) || trials === 0 || !validCount(settled, trials) || !validCount(timedSettles, settled) ||
      !validCount(measuredDrops, trials) || typeof meanSettleSeconds !== 'number' ||
      !Number.isFinite(meanSettleSeconds) || meanSettleSeconds < 0 ||
      typeof meanPeakDropDb !== 'number' || !Number.isFinite(meanPeakDropDb)) {
    throw new Error('Invalid saved soothing statistics.');
  }
  return { trials, settled, timedSettles, meanSettleSeconds, measuredDrops, meanPeakDropDb };
}

const summarize = (totals: Totals): SoothingSoundStats => ({
  trials: totals.trials,
  settleRate: totals.settled / totals.trials,
  avgSettleSeconds: totals.timedSettles ? totals.meanSettleSeconds : null,
});

function addSample(mean: number, count: number, sample: number): number {
  return mean * (count / (count + 1)) + sample / (count + 1);
}

export class AdaptiveSoother {
  readonly #root: string;
  readonly #path: string;

  constructor(root = defaultRoot()) {
    this.#root = resolve(root);
    this.#path = join(this.#root, 'soothe-stats.json');
  }

  async recordOutcome({ cameraId, sound, settled, settleSeconds, peakDropDb }: SoothingOutcome): Promise<void> {
    if (typeof cameraId !== 'string' || !cameraId.trim() || /\p{Cc}/u.test(cameraId) ||
        typeof sound !== 'string' || !validSound(sound) || typeof settled !== 'boolean' ||
        (settleSeconds !== undefined && (!Number.isFinite(settleSeconds) || settleSeconds < 0)) ||
        (peakDropDb !== undefined && !Number.isFinite(peakDropDb))) {
      throw new Error('Invalid soothing outcome.');
    }
    await serialize(this.#root, async () => {
      const cameras = await this.#read();
      const sounds = cameras.get(cameraId) ?? new Map<string, Totals>();
      const totals = { ...(sounds.get(sound) ?? emptyTotals) };
      if (totals.trials === Number.MAX_SAFE_INTEGER) throw new Error('Too many trials for this soothing sound.');
      totals.trials++;
      if (settled) totals.settled++;
      if (settled && settleSeconds !== undefined) {
        totals.meanSettleSeconds = addSample(totals.meanSettleSeconds, totals.timedSettles, settleSeconds);
        totals.timedSettles++;
      }
      if (peakDropDb !== undefined) {
        totals.meanPeakDropDb = addSample(totals.meanPeakDropDb, totals.measuredDrops, peakDropDb);
        totals.measuredDrops++;
      }
      sounds.set(sound, totals);
      cameras.set(cameraId, sounds);
      await writePrivateJson(this.#path, {
        version: 1, cameras: Object.fromEntries([...cameras].map(([id, sounds]) => [id, Object.fromEntries(sounds)])),
      });
    });
  }

  async recommendSound(cameraId: string, availableSounds: readonly string[]): Promise<string | undefined> {
    const available = [...new Set(availableSounds)];
    if (available.length < 2) return available[0];
    const sounds = await serialize(this.#root, async () => (await this.#read()).get(cameraId));
    const trials = available.reduce((sum, sound) => sum + (sounds?.get(sound)?.trials ?? 0), 0);
    if (!trials) return available[0];

    let best = available[0];
    let bestScore = -Infinity;
    for (const sound of available) {
      const totals = sounds?.get(sound);
      const stats = totals && summarize(totals);
      const speed = stats?.avgSettleSeconds == null ? 0.5 : Math.exp(-stats.avgSettleSeconds / 15);
      const drop = Math.max(-1, Math.min(1, (totals?.meanPeakDropDb ?? 0) / 30));
      // Reward success most, with a bounded deterministic exploration bonus for lesser-tried sounds.
      const bonus = Math.min(0.2, 0.15 * Math.sqrt(Math.log1p(trials) / ((stats?.trials ?? 0) + 1)));
      const score = (stats?.settleRate ?? 0) * (0.75 + 0.25 * speed) + 0.04 * drop + bonus;
      if (score > bestScore) {
        best = sound;
        bestScore = score;
      }
    }
    return best;
  }

  shouldFadeOut({ quietSinceMs, nowMs, fadeThresholdMs = 15_000 }: {
    quietSinceMs?: number | null;
    nowMs: number;
    fadeThresholdMs?: number;
  }): boolean {
    return typeof quietSinceMs === 'number' && Number.isFinite(quietSinceMs) && Number.isFinite(nowMs) &&
      Number.isFinite(fadeThresholdMs) && fadeThresholdMs >= 0 && nowMs - quietSinceMs >= fadeThresholdMs;
  }

  getStats(cameraId: string): Promise<Record<string, SoothingSoundStats>> {
    return serialize(this.#root, async () => {
      const sounds = (await this.#read()).get(cameraId);
      return Object.fromEntries([...(sounds ?? [])].map(([sound, totals]) => [sound, summarize(totals)]));
    });
  }

  async #read(): Promise<Map<string, Map<string, Totals>>> {
    await prepare(this.#root);
    const bytes = await readPrivateFile(this.#path);
    const result = new Map<string, Map<string, Totals>>();
    if (!bytes) return result;
    const data = object(JSON.parse(bytes.toString('utf8')));
    const cameras = object(data?.cameras);
    if (data?.version !== 1 || !cameras) throw new Error('Invalid saved soothing statistics.');
    for (const [cameraId, value] of Object.entries(cameras)) {
      const sounds = object(value);
      if (!sounds) throw new Error('Invalid saved soothing statistics.');
      const totals = new Map<string, Totals>();
      for (const [sound, value] of Object.entries(sounds)) {
        if (!validSound(sound)) throw new Error('Invalid saved soothing sound.');
        totals.set(sound, readTotals(value));
      }
      result.set(cameraId, totals);
    }
    return result;
  }
}
