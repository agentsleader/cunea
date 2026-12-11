import type { MobileDeviceSummary, MobilePairingSummary } from '@cunea/shared';
import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fchmodSync, fstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { homedir, hostname, networkInterfaces } from 'node:os';
import type { NetworkInterfaceInfo } from 'node:os';
import { dirname, resolve } from 'node:path';

const DEFAULT_TTL_SECONDS = 300;
const MAX_TTL_SECONDS = 900;
const LAST_SEEN_WRITE_MS = 60_000;
const CODE_FORMAT = /^\d{6}$/;
const TOKEN_FORMAT = /^[A-Za-z0-9_-]{43}$/;
const HOST_FORMAT = /^(?=.{1,253}$)[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?)*$/i;

export type MobileDeviceRecord = MobileDeviceSummary;
export type { MobileDeviceSummary } from '@cunea/shared';

export interface PairingSession {
  code: string;
  secret: string;
  expiresAt: string;
}

interface StoredDevice extends MobileDeviceRecord {
  tokenHash: Buffer;
}

interface PendingPairing {
  codeHash: Buffer;
  secretHash: Buffer;
  expiresAt: number;
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function deviceSummary({ id, name, createdAt, lastSeenAt, revokedAt }: StoredDevice): MobileDeviceSummary {
  return { id, name, createdAt, lastSeenAt, ...(revokedAt !== undefined && { revokedAt }) };
}

function validName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128 && value.trim().length > 0 &&
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value) && !/[A-Za-z0-9_-]{43}/.test(value);
}

function validTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function readStoredDevice(value: unknown): StoredDevice {
  if (!value || typeof value !== 'object') throw new Error('Invalid mobile device.');
  const { id, name, createdAt, lastSeenAt, revokedAt, tokenHash } = value as Record<string, unknown>;
  if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id) || !validName(name) ||
      !validTimestamp(createdAt) || !validTimestamp(lastSeenAt) || Date.parse(lastSeenAt) < Date.parse(createdAt) ||
      (revokedAt !== undefined && !validTimestamp(revokedAt)) ||
      typeof tokenHash !== 'string' || !/^[a-f0-9]{64}$/.test(tokenHash)) {
    throw new Error('Invalid mobile device.');
  }
  return { id, name, createdAt, lastSeenAt, revokedAt, tokenHash: Buffer.from(tokenHash, 'hex') };
}

function secureDirectory(directory: string): void {
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const { mode } = fstatSync(fd);
    if (mode & 0o1000) throw new Error('Use a private directory for mobile devices.');
    if ((mode & 0o777) !== 0o700) fchmodSync(fd, 0o700);
  } finally {
    closeSync(fd);
  }
}

export class MobilePairingStore {
  readonly #path: string;
  #devices = new Map<string, StoredDevice>();
  #pending?: PendingPairing;
  #lastWriteAt = -Infinity;

  /** Use one store per file and keep the file in a directory dedicated to private monitor data. */
  constructor(path = resolve(homedir(), '.cunea', 'mobile-devices.json')) {
    this.#path = resolve(path);
    try {
      const fd = openSync(this.#path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      let raw: string;
      try {
        if (!fstatSync(fd).isFile()) throw new Error('Invalid mobile device file.');
        secureDirectory(dirname(this.#path));
        fchmodSync(fd, 0o600);
        raw = readFileSync(fd, 'utf8');
      } finally {
        closeSync(fd);
      }
      const { version, devices } = JSON.parse(raw);
      if (version !== 1 || !Array.isArray(devices)) throw new Error('Invalid mobile device file.');
      for (const value of devices) {
        const entry = readStoredDevice(value);
        if (this.#devices.has(entry.id)) throw new Error('Duplicate mobile device.');
        this.#devices.set(entry.id, entry);
        this.#lastWriteAt = Math.max(this.#lastWriteAt, Date.parse(entry.lastSeenAt),
          entry.revokedAt === undefined ? -Infinity : Date.parse(entry.revokedAt));
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Error('Cunea could not read the saved mobile devices.');
      }
    }
  }

  static open(path?: string): MobilePairingStore {
    return new MobilePairingStore(path);
  }

  startPairing({ ttlSeconds = DEFAULT_TTL_SECONDS, now = Date.now() }: {
    ttlSeconds?: number;
    now?: number;
  } = {}): PairingSession {
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > MAX_TTL_SECONDS) {
      throw new RangeError('Mobile pairing must last between 1 and 900 seconds.');
    }
    const code = String(randomInt(1_000_000)).padStart(6, '0');
    const secret = randomBytes(32).toString('base64url');
    const expiresAt = now + ttlSeconds * 1_000;
    const session = { code, secret, expiresAt: new Date(expiresAt).toISOString() };
    this.#pending = { codeHash: digest(code), secretHash: digest(secret), expiresAt };
    return session;
  }

  claimPairing({ code, secret, deviceName, now = Date.now() }: {
    code: string;
    secret?: string;
    deviceName: string;
    now?: number;
  }): { device: MobileDeviceSummary; token: string } {
    const pending = this.#activePairing(now);
    if (!pending || typeof code !== 'string' || (secret !== undefined && typeof secret !== 'string')) {
      throw new Error('The mobile pairing code or secret is invalid or expired.');
    }
    const codeMatches = timingSafeEqual(digest(code), pending.codeHash);
    const secretMatches = secret === undefined || timingSafeEqual(digest(secret), pending.secretHash);
    if (!codeMatches || !secretMatches) throw new Error('The mobile pairing code or secret is invalid or expired.');
    if (!validName(deviceName)) throw new TypeError('Enter a valid mobile device name.');

    const token = randomBytes(32).toString('base64url');
    const createdAt = new Date(now).toISOString();
    const entry: StoredDevice = {
      id: randomUUID(), name: deviceName.trim(), createdAt, lastSeenAt: createdAt, tokenHash: digest(token),
    };
    const devices = new Map(this.#devices).set(entry.id, entry);
    // Save and consume in the same synchronous turn. A failed save leaves the window available to retry.
    this.#save(devices, now);
    this.#pending = undefined;
    return { device: deviceSummary(entry), token };
  }

  verifyBearer(headerOrToken: string | undefined, now = Date.now()): MobileDeviceSummary | null {
    if (typeof headerOrToken !== 'string') return null;
    const token = headerOrToken.replace(/^Bearer +/i, '');
    if (!TOKEN_FORMAT.test(token)) return null;
    const candidate = digest(token);
    let match: StoredDevice | undefined;
    for (const entry of this.#devices.values()) {
      if (timingSafeEqual(candidate, entry.tokenHash) && entry.revokedAt === undefined) match = entry;
    }
    if (!match) return null;

    if (now > Date.parse(match.lastSeenAt)) {
      match.lastSeenAt = new Date(now).toISOString();
      if (now >= this.#lastWriteAt + LAST_SEEN_WRITE_MS) {
        this.#lastWriteAt = now;
        try { this.#save(this.#devices, now); } catch { /* Activity persistence is best-effort. */ }
      }
    }
    return deviceSummary(match);
  }

  listDevices(): MobileDeviceSummary[] {
    return Array.from(this.#devices.values(), deviceSummary);
  }

  revokeDevice(id: string): boolean {
    const entry = this.#devices.get(id);
    if (!entry || entry.revokedAt !== undefined) return false;
    const now = Date.now();
    const devices = new Map(this.#devices).set(id, { ...entry, revokedAt: new Date(now).toISOString() });
    this.#save(devices, now);
    return true;
  }

  pairingStatus(now = Date.now()): MobilePairingSummary {
    const pending = this.#activePairing(now);
    return pending ? { active: true, expiresAt: new Date(pending.expiresAt).toISOString() } : { active: false };
  }

  #activePairing(now: number): PendingPairing | undefined {
    if (this.#pending && now >= this.#pending.expiresAt) this.#pending = undefined;
    return this.#pending;
  }

  #save(devices: Map<string, StoredDevice>, now: number): void {
    const directory = dirname(this.#path);
    const temporary = this.#path + '.' + randomUUID() + '.tmp';
    const saved = Array.from(devices.values(), (entry) => ({
      ...deviceSummary(entry), tokenHash: entry.tokenHash.toString('hex'),
    }));
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    secureDirectory(directory);
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      try {
        fchmodSync(fd, 0o600);
        writeFileSync(fd, JSON.stringify({ version: 1, devices: saved }) + '\n', { flush: true });
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, this.#path);
    } catch (error) {
      try { rmSync(temporary, { force: true }); } catch { /* Preserve the write error. */ }
      throw error;
    }
    this.#devices = devices;
    this.#lastWriteAt = now;
  }
}

/** Include the CGNAT range used by Tailscale only when explicitly requested. */
export function listLanAddresses(
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
  { includeTailscale = false }: { includeTailscale?: boolean } = {},
): string[] {
  const priority = (name: string) => name === 'en0' ? 0 : name === 'en1' ? 1 : 2;
  const addresses = new Set<string>();
  for (const name of Object.keys(interfaces).sort((a, b) => priority(a) - priority(b) || a.localeCompare(b))) {
    for (const { address, family, internal } of interfaces[name] ?? []) {
      if (internal || family !== 'IPv4' || !isIPv4(address)) continue;
      const [first, second] = address.split('.').map(Number);
      if (first === 10 || (first === 172 && second >= 16 && second <= 31) ||
          (first === 192 && second === 168) ||
          (includeTailscale && first === 100 && second >= 64 && second <= 127)) {
        addresses.add(address);
      }
    }
  }
  return [...addresses];
}

function validPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65_535;
}

export function buildPairingPayload({ host, port, code, secret, scheme = 'http' }: {
  host: string;
  port: number;
  code: string;
  secret: string;
  scheme?: 'http' | 'https';
}): { payload: { v: 1; url: string; code: string; secret: string }; deepLink: string } {
  if (!HOST_FORMAT.test(host) || !validPort(port) || (scheme !== 'http' && scheme !== 'https')) {
    throw new TypeError('Enter a valid mobile monitor address.');
  }
  if (!CODE_FORMAT.test(code)) throw new TypeError('Enter a six-digit mobile pairing code.');
  const url = `${scheme}://${host.toLowerCase()}:${port}`;
  const query = new URLSearchParams({ url, code, secret });
  return { payload: { v: 1, url, code, secret }, deepLink: 'cunea://pair?' + query };
}

export function isAllowedLanHost(hostHeader: string | undefined, { port, lanHosts, extraHosts = [] }: {
  port: number;
  lanHosts: readonly string[];
  extraHosts?: readonly string[];
}): boolean {
  if (!hostHeader || !validPort(port)) return false;
  const authority = hostHeader.toLowerCase();
  const [host, rawPort, ...rest] = authority.split(':');
  if (rest.length || rawPort !== String(port) || !HOST_FORMAT.test(host)) return false;
  const localName = hostname().toLowerCase().split('.')[0] + '.local';
  return host === '127.0.0.1' || host === 'localhost' || host === localName ||
    lanHosts.some((allowed) => allowed.toLowerCase() === host) ||
    extraHosts.some((allowed) => allowed.toLowerCase() === host || allowed.toLowerCase() === authority);
}
