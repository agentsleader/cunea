import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, open, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { CameraSnapshot } from '@cunea/shared';

export const MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024;
const MAX_HISTORY = 100;
const JPEG_START = Buffer.from([0xff, 0xd8, 0xff]);

export class SnapshotError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function validSnapshotId(id: string): boolean {
  return id.length === 36 && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id);
}

function jpegDimensions(jpeg: Buffer) {
  if (jpeg.length > MAX_SNAPSHOT_BYTES) throw new SnapshotError(413, 'The photo is too large.');
  if (jpeg.subarray(0, 3).equals(JPEG_START) && jpeg.at(-2) === 0xff && jpeg.at(-1) === 0xd9) {
    let offset = 2;
    let dimensions: { width: number; height: number } | undefined;
    while (offset + 3 < jpeg.length && jpeg[offset++] === 0xff) {
      while (jpeg[offset] === 0xff) offset++;
      const marker = jpeg[offset++];
      if (offset + 2 > jpeg.length || marker === 0xd9) break;
      const length = jpeg.readUInt16BE(offset);
      if (length < 2 || offset + length > jpeg.length) break;
      if (marker === 0xda) {
        if (dimensions && length >= 8 && offset + length < jpeg.length - 2) return dimensions;
        break;
      }
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        if (length < 11 || length !== 8 + 3 * jpeg[offset + 7]) break;
        const height = jpeg.readUInt16BE(offset + 3);
        const width = jpeg.readUInt16BE(offset + 5);
        if (!width || !height) break;
        dimensions = { width, height };
      }
      offset += length;
    }
  }
  throw new SnapshotError(400, 'Expected a valid JPEG photo.');
}

export function snapshotDisposition(photo: CameraSnapshot, download: boolean): string {
  if (!download) return 'inline';
  const camera = photo.cameraName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 64);
  const time = new Date(photo.capturedAt).toISOString().replace(/[:.]/g, '-');
  return `attachment; filename="cunea-${camera || 'camera'}-${time}.jpg"`;
}

async function isDirectory(path: string) {
  try { return (await lstat(path)).isDirectory(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function readPrivateFile(path: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = await handle.stat();
    if (!file.isFile() || file.size > MAX_SNAPSHOT_BYTES) throw new Error('Invalid stored snapshot.');
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

export class SnapshotStore {
  readonly #directory: string;
  readonly #historyLimit: number;
  #pending: Promise<unknown> = Promise.resolve();

  constructor(directory = join(homedir(), '.cunea', 'snapshots'), historyLimit = MAX_HISTORY) {
    this.#directory = directory;
    this.#historyLimit = historyLimit;
  }

  async save(camera: { id: string; name: string }, jpeg: Buffer, capturedAt = new Date()): Promise<CameraSnapshot> {
    const dimensions = jpegDimensions(jpeg);
    const id = randomUUID();
    const photo: CameraSnapshot = {
      id, cameraId: camera.id, cameraName: camera.name, capturedAt: capturedAt.toISOString(),
      ...dimensions, bytes: jpeg.length, url: `/api/snapshots/${id}.jpg`,
    };
    return this.#serialize(async () => {
      await this.#prepare();
      const history = await this.#list();
      const staged = await mkdtemp(join(this.#directory, '.photo-'));
      try {
        await writeFile(join(staged, 'photo.jpg'), jpeg, { mode: 0o600, flag: 'wx' });
        await writeFile(join(staged, 'metadata.json'), JSON.stringify(photo), { mode: 0o600, flag: 'wx' });
        await rename(staged, join(this.#directory, id));
        for (const expired of history.slice(this.#historyLimit - 1)) await this.#remove(expired.id);
        return photo;
      } finally {
        await rm(staged, { recursive: true, force: true });
      }
    });
  }

  list(): Promise<CameraSnapshot[]> {
    return this.#serialize(async () => {
      await this.#prepare();
      return this.#list();
    });
  }

  read(id: string) {
    this.#requireId(id);
    return this.#serialize(async () => {
      await this.#prepare();
      const photo = await this.#metadata(id);
      if (!photo) return undefined;
      const jpeg = await readPrivateFile(join(this.#directory, id, 'photo.jpg'));
      return { photo, jpeg };
    });
  }

  delete(id: string) {
    this.#requireId(id);
    return this.#serialize(async () => {
      await this.#prepare();
      return this.#remove(id);
    });
  }

  #requireId(id: string) {
    if (!validSnapshotId(id)) throw new SnapshotError(404, 'Photo not found.');
  }

  #serialize<T>(work: () => Promise<T>): Promise<T> {
    const result = this.#pending.then(work);
    this.#pending = result.catch(() => undefined);
    return result;
  }

  async #prepare() {
    await mkdir(this.#directory, { recursive: true, mode: 0o700 });
    const directory = await lstat(this.#directory);
    if (!directory.isDirectory()) throw new Error('Invalid snapshot directory.');
    if ((directory.mode & 0o777) !== 0o700) await chmod(this.#directory, 0o700);
  }

  async #metadata(id: string): Promise<CameraSnapshot | undefined> {
    const directory = join(this.#directory, id);
    if (!(await isDirectory(directory))) return;
    const bytes = await readPrivateFile(join(directory, 'metadata.json'));
    const photo = JSON.parse(bytes.toString('utf8')) as CameraSnapshot;
    if (photo?.id !== id || typeof photo.cameraName !== 'string' ||
        !Number.isFinite(Date.parse(photo.capturedAt))) throw new Error('Invalid snapshot metadata.');
    return photo;
  }

  async #list() {
    const entries = await readdir(this.#directory, { withFileTypes: true });
    const photos: CameraSnapshot[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !validSnapshotId(entry.name)) continue;
      const photo = await this.#metadata(entry.name);
      if (photo) photos.push(photo);
    }
    return photos.sort((a, b) => b.capturedAt.localeCompare(a.capturedAt));
  }

  async #remove(id: string) {
    const directory = join(this.#directory, id);
    if (!(await isDirectory(directory))) return false;
    await rm(directory, { recursive: true, force: true });
    return true;
  }
}
