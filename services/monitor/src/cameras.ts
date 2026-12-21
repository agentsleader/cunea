import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DEFAULT_CAMERA_STREAM } from '@cunea/shared';
import type { CameraDevice, CameraProfile, CameraStreamProfile } from '@cunea/shared';
import { CameraSecrets, readStreamCredentials, writePrivateJson } from './camera-secrets.ts';
import type { CameraSecretEntry, StreamCredentials } from './camera-secrets.ts';
import { isThinginoApiKey, resolveCameraAddress, ThinginoClient, ThinginoError, validateCameraHost } from './thingino.ts';
import type { CameraCertPins } from './tls-pin.ts';

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function allowedKeys(value: Record<string, unknown>, keys: readonly string[]) {
  return Object.keys(value).every((key) => keys.includes(key));
}

function readStream(value: unknown): CameraStreamProfile {
  if (value === undefined) return { ...DEFAULT_CAMERA_STREAM };
  if (object(value) && allowedKeys(value, ['scheme', 'port', 'path'])) {
    const { scheme, port, path } = value;
    if ((scheme === 'rtsp' || scheme === 'rtsps') && typeof port === 'number' &&
        Number.isInteger(port) && port >= 1 && port <= 65535 &&
        typeof path === 'string' && path.length <= 512 && path.startsWith('/') &&
        !/[\s?#\\\u0000-\u001f\u007f]|%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(path)) {
      return { scheme, port, path };
    }
  }
  throw new ThinginoError(400, 'Enter an RTSP or RTSPS port from 1 to 65535 and a stream path beginning with /.');
}

export function readProfile(value: unknown): CameraProfile {
  if (object(value) && allowedKeys(value, ['name', 'host', 'scheme', 'stream', 'kind'])) {
    const { name, host, scheme, stream, kind } = value;
    if (typeof name === 'string' && name.trim().length <= 64 && typeof host === 'string' &&
        (scheme === 'http' || scheme === 'https') &&
        (kind === undefined || kind === 'thingino' || kind === 'rtsp' || kind === 'onvif')) {
      return { name: name.trim(), host: validateCameraHost(host.trim()), scheme, stream: readStream(stream),
        ...(kind !== undefined && { kind }) };
    }
  }
  throw new ThinginoError(400, 'Enter a camera name of up to 64 characters, a local address, and HTTP or HTTPS.');
}

export function watchCredentials(value: unknown, saved?: StreamCredentials) {
  if (!object(value) || !allowedKeys(value, ['username', 'password', 'save'])) {
    throw new ThinginoError(400, 'Enter valid camera login details.');
  }
  if (!Object.keys(value).length) return { credentials: saved ?? { username: '', password: '' } };
  const { save = true, ...input } = value;
  if (typeof save !== 'boolean' || typeof input.username !== 'string' || typeof input.password !== 'string') {
    throw new ThinginoError(400, 'Enter a camera username and password.');
  }
  const credentials = readStreamCredentials(input);
  return { credentials, update: save ? credentials : null };
}

export async function cameraStreamUrl(profile: CameraProfile, input: unknown, resolve = resolveCameraAddress) {
  const { username, password } = readStreamCredentials(input);
  const address = await resolve(profile.host);
  const { scheme, port, path } = profile.stream;
  const url = new URL(scheme + '://' + address + ':' + port + path);
  url.username = encodeURIComponent(username);
  url.password = encodeURIComponent(password);
  return url.href;
}

interface RegisteredCamera {
  profile: CameraProfile & { id: string };
  client: ThinginoClient;
}

interface Change<T> {
  result: () => T;
  retired?: ThinginoClient;
  activeId?: string | null;
  secret?: { id: string; value: CameraSecretEntry | null };
  removeSecret?: string;
}

export class CameraRegistry {
  #devices = new Map<string, RegisteredCamera>();
  #pending = Promise.resolve();
  #activeId?: string;
  readonly #path?: string;
  readonly #client: (profile: CameraProfile) => ThinginoClient;
  readonly #secrets: CameraSecrets;

  constructor(path?: string, client = (profile: CameraProfile) =>
    new ThinginoClient({ host: profile.host, scheme: profile.scheme }), secrets = new CameraSecrets()) {
    this.#path = path;
    this.#client = client;
    this.#secrets = secrets;
  }

  static async open(path: string, pins?: CameraCertPins) {
    const secrets = await CameraSecrets.open(join(dirname(path), 'camera-secrets.json'));
    const cameras = new CameraRegistry(path, (profile) =>
      new ThinginoClient({ host: profile.host, scheme: profile.scheme, pins }), secrets);
    let contents: string;
    try {
      contents = await readFile(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return cameras;
      throw error;
    }
    try {
      const data: unknown = JSON.parse(contents);
      if (!object(data) || data.version !== 1 || !Array.isArray(data.devices)) throw new Error();
      for (const saved of data.devices as unknown[]) {
        if (!object(saved)) throw new Error();
        const { id, ...value } = saved;
        if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id) || cameras.#devices.has(id)) throw new Error();
        const profile = readProfile(value);
        const client = cameras.#client(profile);
        assertAvailable(cameras.#devices, client.host);
        const apiKey = secrets.get(id)?.adminApiKey;
        if (apiKey) client.useSavedAdminKey(apiKey);
        cameras.#devices.set(id, makeDevice(id, profile, client));
      }
      if (typeof data.activeCameraId === 'string' && cameras.#devices.has(data.activeCameraId)) {
        cameras.#activeId = data.activeCameraId;
      }
    } catch {
      throw new Error('Could not read the saved Cunea camera profiles in ' + path);
    }
    const entries = secrets.entries();
    const current = new Map(Array.from(entries).filter(([id]) => cameras.#devices.has(id)));
    if (current.size !== entries.size) await secrets.replace(current);
    return cameras;
  }

  list(): CameraDevice[] {
    return Array.from(this.#devices.values(), ({ profile }) => this.#publicProfile(profile));
  }

  profile(id: string) {
    const record = this.#devices.get(id);
    return record && this.#publicProfile(record.profile);
  }

  get selectedId() {
    return this.#activeId ?? this.startupId() ?? this.#devices.keys().next().value;
  }

  startupId() {
    if (this.#activeId && this.credentials(this.#activeId)) return this.#activeId;
    return Array.from(this.#devices.keys()).find((id) => this.credentials(id));
  }

  credentials(id: string) {
    if (this.#devices.has(id)) return this.#secrets.get(id)?.stream;
  }

  adminApiKey(id: string): string | undefined {
    if (this.#devices.has(id)) return this.#secrets.get(id)?.adminApiKey;
  }

  #publicProfile(profile: RegisteredCamera['profile']): CameraDevice {
    const entry = this.#secrets.get(profile.id);
    return { ...profile, stream: { ...profile.stream }, hasSavedCredentials: Boolean(entry?.stream),
      ...(entry?.adminApiKey && { hasPairedAdmin: true }) };
  }

  get(id: string | null): ThinginoClient | undefined {
    if (id !== null) return findDevice(this.#devices, id).client;
    if (this.#devices.size > 1) throw new ThinginoError(400, 'Select a camera first.');
    return this.#devices.values().next().value?.client;
  }

  add(value: unknown, watch?: { credentials: StreamCredentials | null }) {
    return this.#change((devices) => {
      const profile = readProfile(value);
      const client = this.#client(profile);
      assertAvailable(devices, client.host);
      const id = randomUUID();
      const record = makeDevice(id, profile, client);
      devices.set(id, record);
      return {
        result: () => this.#publicProfile(record.profile),
        ...(watch && { activeId: id, secret: { id, value: watch.credentials && { stream: watch.credentials } } }),
      };
    });
  }

  update(id: string | null, value: unknown) {
    return this.#change((devices) => {
      const previous = findDevice(devices, id);
      const read = readProfile(value);
      const kind = read.kind ?? previous.profile.kind;
      const profile = { ...read, ...(kind !== undefined && { kind }) };
      const next = this.#client(profile);
      assertAvailable(devices, next.host, previous.profile.id);
      const moved = next.host !== previous.client.host || next.scheme !== previous.client.scheme;
      const streamChanged = JSON.stringify(profile.stream) !== JSON.stringify(previous.profile.stream);
      // A request from a stale tab must never use a different endpoint.
      const updatedId = moved || streamChanged ? randomUUID() : previous.profile.id;
      const record = makeDevice(updatedId, profile, moved ? next : previous.client);
      const rotated = updatedId !== previous.profile.id;
      if (rotated) devices.delete(previous.profile.id);
      devices.set(updatedId, record);
      const entry = this.#secrets.get(previous.profile.id);
      // Only stream edits can carry the admin key to a new ID for the same admin endpoint.
      const migrated = moved ? entry?.stream && { stream: entry.stream } : entry;
      return {
        result: () => this.#publicProfile(record.profile), retired: moved ? previous.client : undefined,
        ...(rotated && this.#activeId === previous.profile.id && { activeId: updatedId }),
        ...(rotated && {
          removeSecret: previous.profile.id,
          ...(migrated && { secret: { id: updatedId, value: migrated } }),
        }),
      };
    });
  }

  remove(id: string | null) {
    return this.#change((devices) => {
      const { profile, client } = findDevice(devices, id);
      devices.delete(profile.id);
      return {
        result: () => undefined, retired: client, removeSecret: profile.id,
        ...(this.#activeId === profile.id && { activeId: null }),
      };
    });
  }

  activate(id: string, credentials?: StreamCredentials | null) {
    return this.#change((devices) => {
      const { profile } = findDevice(devices, id);
      const adminApiKey = this.#secrets.get(id)?.adminApiKey;
      return {
        activeId: id, result: () => this.#publicProfile(profile),
        ...(credentials !== undefined && {
          secret: { id, value: credentials || adminApiKey ? { stream: credentials ?? undefined, adminApiKey } : null },
        }),
      };
    }, true);
  }

  withAdminCamera<T>(id: string, run: (client: ThinginoClient) => T | Promise<T>): Promise<T> {
    return this.#serialize(() => run(findDevice(this.#devices, id).client));
  }

  pairAdmin(id: string, acquire: (client: ThinginoClient) => Promise<string>) {
    return this.#serialize(async () => {
      const previous = findDevice(this.#devices, id);
      // Keep the current client usable until the new key has been verified and saved.
      const client = this.#client(previous.profile);
      await this.#writeAdminKey(id, await acquire(client));
      this.#devices.set(id, { profile: previous.profile, client });
      previous.client.logout();
      return client.status();
    });
  }

  saveAdminKey(id: string, apiKey: string) {
    return this.withAdminCamera(id, async (client) => {
      await this.#writeAdminKey(id, apiKey);
      client.useSavedAdminKey(apiKey);
    });
  }

  async #writeAdminKey(id: string, apiKey: string) {
    if (!isThinginoApiKey(apiKey)) throw new ThinginoError(400, 'Enter a valid 64-character Thingino API key.');
    const entries = this.#secrets.entries();
    entries.set(id, { ...entries.get(id), adminApiKey: apiKey });
    await this.#secrets.replace(entries);
  }

  clearAdminKey(id: string) {
    return this.withAdminCamera(id, async (client) => {
      const entries = this.#secrets.entries();
      const entry = entries.get(id);
      if (entry?.adminApiKey) {
        if (entry.stream) entries.set(id, { stream: entry.stream });
        else entries.delete(id);
        await this.#secrets.replace(entries);
      }
      return client.logout();
    });
  }

  #change<T>(apply: (devices: Map<string, RegisteredCamera>) => Change<T>, activating = false): Promise<T> {
    return this.#serialize(async () => {
      const devices = new Map(this.#devices);
      const { result, retired, activeId, secret, removeSecret } = apply(devices);
      const selected = activeId === undefined ? this.#activeId : activeId ?? undefined;
      const previous = this.#secrets.entries();
      const next = new Map(previous);
      // Write the new key before publishing its profile. Retain the old key until the profile file has moved.
      const staged = Boolean(secret?.value);
      if (secret?.value) {
        next.set(secret.id, secret.value);
        await this.#secrets.replace(next);
      }
      const save = !activating || selected !== this.#activeId ? this.#path : undefined;
      let profilesSaved = false;
      try {
        if (save) {
          await saveProfiles(save, devices, selected);
          profilesSaved = true;
        }
        const stale = removeSecret ?? (secret?.value === null ? secret.id : undefined);
        if (stale && next.delete(stale)) await this.#secrets.replace(next);
      } catch (error) {
        if (profilesSaved && save) await saveProfiles(save, this.#devices, this.#activeId);
        if (staged) await this.#secrets.replace(previous);
        throw error;
      }
      this.#devices = devices;
      this.#activeId = selected;
      retired?.logout();
      return result();
    });
  }

  #serialize<T>(run: () => T | Promise<T>): Promise<T> {
    const work = this.#pending.then(run);
    this.#pending = work.then(() => undefined, () => undefined);
    return work;
  }
}

function makeDevice(id: string, profile: CameraProfile, client: ThinginoClient): RegisteredCamera {
  return { client, profile: { ...profile, id, name: profile.name || client.host, host: client.host } };
}

function findDevice(devices: Map<string, RegisteredCamera>, id: string | null) {
  const record = id === null ? undefined : devices.get(id);
  if (!record) throw new ThinginoError(404, 'This camera is no longer in the dashboard. Reopen Camera settings.');
  return record;
}

function assertAvailable(devices: Map<string, RegisteredCamera>, host: string, except?: string) {
  for (const { profile } of devices.values()) {
    if (profile.id !== except && profile.host === host) {
      throw new ThinginoError(409, 'A camera with this address is already in the dashboard.');
    }
  }
}

async function saveProfiles(path: string, devices: Map<string, RegisteredCamera>, activeCameraId?: string) {
  const data = { version: 1, activeCameraId, devices: Array.from(devices.values(), ({ profile }) => profile) };
  try {
    await writePrivateJson(path, data);
  } catch {
    throw new ThinginoError(500, 'Cunea could not save the camera profiles.');
  }
}
