import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { CameraWatchCredentials } from '@cunea/shared';
import { isThinginoApiKey, ThinginoError } from './thingino.ts';

export type StreamCredentials = Omit<CameraWatchCredentials, 'save'>;

export interface CameraSecretEntry {
  stream?: StreamCredentials;
  adminApiKey?: string;
}

export function readStreamCredentials(value: unknown): StreamCredentials {
  if (value !== null && typeof value === 'object' && !Array.isArray(value) &&
      Object.keys(value).every((key) => key === 'username' || key === 'password')) {
    const { username = '', password = '' } = value as Partial<StreamCredentials>;
    if (typeof username === 'string' && typeof password === 'string' &&
        username.length <= 256 && password.length <= 1024 && (!password || username) &&
        !/[\u0000-\u001f\u007f\p{Surrogate}]/u.test(username) &&
        !/[\u0000-\u001f\u007f\p{Surrogate}]/u.test(password)) return { username, password };
  }
  throw new ThinginoError(400, 'Enter a valid RTSP username and password. A password requires a username.');
}

export async function writePrivateJson(path: string, data: object) {
  const directory = dirname(path);
  const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
    await writeFile(temporary, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

export class CameraSecrets {
  #entries = new Map<string, CameraSecretEntry>();
  readonly #path?: string;

  constructor(path?: string) {
    this.#path = path;
  }

  static async open(path: string) {
    const store = new CameraSecrets(path);
    try {
      const contents = await readFile(path, 'utf8');
      await chmod(dirname(path), 0o700);
      await chmod(path, 0o600);
      const { version, secrets } = JSON.parse(contents);
      if (version !== 1 || !secrets || typeof secrets !== 'object' || Array.isArray(secrets)) throw new Error();
      for (const [id, value] of Object.entries(secrets)) {
        if (!/^[a-f0-9-]{36}$/.test(id) || !value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
        const { adminApiKey, ...stream } = value as Record<string, unknown>;
        if (adminApiKey !== undefined && !isThinginoApiKey(adminApiKey)) throw new Error();
        store.#entries.set(id, {
          ...(adminApiKey !== undefined && { adminApiKey }),
          ...((Object.keys(stream).length || adminApiKey === undefined) && { stream: readStreamCredentials(stream) }),
        });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Error('Cunea could not read the saved camera credentials.');
      }
    }
    return store;
  }

  get(id: string) {
    const entry = this.#entries.get(id);
    return entry && { ...entry, ...(entry.stream && { stream: { ...entry.stream } }) };
  }

  entries() {
    return new Map(this.#entries);
  }

  // The registry serializes writes to both camera files.
  async replace(entries: Map<string, CameraSecretEntry>) {
    try {
      if (this.#path) {
        const secrets = Object.fromEntries(Array.from(entries, ([id, { stream, adminApiKey }]) =>
          [id, { ...stream, adminApiKey }]));
        await writePrivateJson(this.#path, { version: 1, secrets });
      }
      this.#entries = new Map(entries);
    } catch {
      throw new ThinginoError(500, 'Cunea could not save the camera credentials.');
    }
  }
}
