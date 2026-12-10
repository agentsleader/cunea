import type { GuestLinkSummary } from '@cunea/shared';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, fchmodSync, fstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const MINUTE_MS = 60_000;
const MIN_TTL_MINUTES = 15;
const MAX_TTL_MINUTES = 720;
const TOKEN_FORMAT = /^[A-Za-z0-9_-]{43}$/;

export const GUEST_VIEW_PERMISSIONS = Object.freeze(['live_view', 'position'] as const);

export interface GuestLinkInput {
  label: string;
  cameraId: string;
  ttlMinutes: number;
}

export interface GuestLinkAccess {
  id: string;
  label: string;
  cameraId: string;
  expiresAt: string;
}

export type GuestLink = GuestLinkSummary;

export interface CreatedGuestLink extends Omit<GuestLink, 'activeViewers'> {
  token: string;
}

export interface GuestLinkStoreOptions {
  onRevoke?: (id: string) => void;
}

export interface GuestViewerRelease {
  (): void;
  /** Abort the guest's transport when the link expires or is revoked. */
  readonly signal: AbortSignal;
}

interface StoredGuestLink extends Omit<GuestLink, 'activeViewers'> {
  tokenHash: Buffer;
}

interface GuestViewers {
  count: number;
  controller: AbortController;
  expiry: NodeJS.Timeout;
}

function hashToken(token: string): Buffer {
  return createHash('sha256').update(token).digest();
}

function validMetadata(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 128 &&
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value) &&
    !/[A-Za-z0-9_-]{43}/.test(value);
}

function readStoredLink(value: unknown): StoredGuestLink {
  if (!value || typeof value !== 'object') throw new Error('Invalid guest link.');
  const { id, label, cameraId, createdAt, expiresAt, tokenHash } = value as Record<string, unknown>;
  if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id) || !validMetadata(label) ||
      !validMetadata(cameraId) || typeof tokenHash !== 'string' || !/^[a-f0-9]{64}$/.test(tokenHash) ||
      typeof createdAt !== 'string' || typeof expiresAt !== 'string') {
    throw new Error('Invalid guest link.');
  }
  const ttl = Date.parse(expiresAt) - Date.parse(createdAt);
  if (!(ttl >= MIN_TTL_MINUTES * MINUTE_MS && ttl <= MAX_TTL_MINUTES * MINUTE_MS)) {
    throw new Error('Invalid guest link lifetime.');
  }
  return { id, label, cameraId, createdAt, expiresAt, tokenHash: Buffer.from(tokenHash, 'hex') };
}

export class GuestLinkStore {
  #links = new Map<string, StoredGuestLink>();
  readonly #viewers = new Map<string, GuestViewers>();
  readonly #onRevoke?: (id: string) => void;
  #path?: string;

  constructor({ onRevoke }: GuestLinkStoreOptions = {}) {
    this.#onRevoke = onRevoke;
  }

  /** Open a private file managed by this store. Keep one writer per path. */
  static open(path: string, options?: GuestLinkStoreOptions): GuestLinkStore {
    const store = new GuestLinkStore(options);
    store.#path = resolve(path);
    try {
      const file = openSync(store.#path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      let raw: string;
      try {
        if (!fstatSync(file).isFile()) throw new Error('Invalid guest link file.');
        fchmodSync(file, 0o600);
        raw = readFileSync(file, 'utf8');
      } finally {
        closeSync(file);
      }
      const { version, links } = JSON.parse(raw);
      if (version !== 1 || !Array.isArray(links)) throw new Error('Invalid guest link file.');
      for (const value of links) {
        const entry = readStoredLink(value);
        if (store.#links.has(entry.id)) throw new Error('Duplicate guest link.');
        store.#links.set(entry.id, entry);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Error('Cunea could not read the saved guest links.');
      }
    }
    return store;
  }

  create({ label, cameraId, ttlMinutes }: GuestLinkInput): CreatedGuestLink {
    if (!Number.isFinite(ttlMinutes) || ttlMinutes < MIN_TTL_MINUTES || ttlMinutes > MAX_TTL_MINUTES) {
      throw new RangeError('Guest links must last between 15 and 720 minutes.');
    }
    if (!validMetadata(label) || !validMetadata(cameraId)) {
      throw new TypeError('Enter a valid guest label and camera ID.');
    }

    const now = Date.now();
    const token = randomBytes(32).toString('base64url');
    const link = {
      id: randomUUID(), label: label.trim(), cameraId,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlMinutes * MINUTE_MS).toISOString(),
    };
    const links = this.#activeLinks(now);
    links.set(link.id, { ...link, tokenHash: hashToken(token) });
    this.#save(links);
    return { ...link, token };
  }

  list(): GuestLink[] {
    return Array.from(this.#activeLinks(Date.now()).values(), (entry) => ({
      id: entry.id, label: entry.label, cameraId: entry.cameraId, createdAt: entry.createdAt,
      expiresAt: entry.expiresAt, activeViewers: this.#viewers.get(entry.id)?.count ?? 0,
    }));
  }

  /** Scope the caller to this camera and GUEST_VIEW_PERMISSIONS. */
  verify(rawToken: string): GuestLinkAccess | null {
    if (typeof rawToken !== 'string' || !TOKEN_FORMAT.test(rawToken)) return null;
    const candidate = hashToken(rawToken);
    let match: StoredGuestLink | undefined;
    // Compare every digest in the store, including when an earlier digest matched.
    for (const entry of this.#links.values()) {
      if (timingSafeEqual(candidate, entry.tokenHash)) match = entry;
    }
    if (!match || Date.parse(match.expiresAt) <= Date.now()) return null;
    return { id: match.id, label: match.label, cameraId: match.cameraId, expiresAt: match.expiresAt };
  }

  revoke(id: string): boolean {
    if (!this.#links.has(id)) return false;
    const links = this.#activeLinks(Date.now());
    links.delete(id);
    this.#save(links);
    this.#disconnectViewers(id);
    this.#onRevoke?.(id);
    return true;
  }

  trackViewer(linkId: string): GuestViewerRelease {
    const link = this.#links.get(linkId);
    const remainingMs = link ? Date.parse(link.expiresAt) - Date.now() : 0;
    if (remainingMs <= 0) throw new Error('Guest link is unavailable.');

    let viewers = this.#viewers.get(linkId);
    if (!viewers) {
      viewers = {
        count: 0,
        controller: new AbortController(),
        expiry: setTimeout(() => this.#disconnectViewers(linkId), remainingMs).unref(),
      };
      this.#viewers.set(linkId, viewers);
    }
    viewers.count++;

    const connection = viewers;
    let released = false;
    const release = () => {
      if (released || this.#viewers.get(linkId) !== connection) return;
      released = true;
      if (--connection.count === 0) {
        clearTimeout(connection.expiry);
        this.#viewers.delete(linkId);
      }
    };
    return Object.assign(release, { signal: connection.controller.signal });
  }

  activeGuestCount(): number {
    const now = Date.now();
    let count = 0;
    for (const [id, viewers] of this.#viewers) {
      const link = this.#links.get(id);
      if (link && Date.parse(link.expiresAt) > now) count += viewers.count;
    }
    return count;
  }

  #disconnectViewers(id: string): void {
    const viewers = this.#viewers.get(id);
    if (!viewers) return;
    this.#viewers.delete(id);
    clearTimeout(viewers.expiry);
    viewers.controller.abort();
  }

  #activeLinks(now: number): Map<string, StoredGuestLink> {
    return new Map(Array.from(this.#links).filter(([, link]) => Date.parse(link.expiresAt) > now));
  }

  #save(links: Map<string, StoredGuestLink>): void {
    if (this.#path) {
      const linksOnDisk = Array.from(links.values(), ({ tokenHash, ...link }) => ({
        ...link, tokenHash: tokenHash.toString('hex'),
      }));
      const temporary = this.#path + '.' + randomUUID() + '.tmp';
      try {
        mkdirSync(dirname(this.#path), { recursive: true, mode: 0o700 });
        writeFileSync(temporary, JSON.stringify({ version: 1, links: linksOnDisk }) + '\n', {
          mode: 0o600, flag: 'wx', flush: true,
        });
        renameSync(temporary, this.#path);
      } catch (error) {
        try { rmSync(temporary, { force: true }); } catch { /* Preserve the write error. */ }
        throw error;
      }
    }
    this.#links = links;
  }
}
