import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync, closeSync, constants, fchmodSync, fstatSync, fsyncSync, ftruncateSync,
  mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import type { AuditEntry, AuditEventKind } from '@cunea/shared';
export type { AuditEntry, AuditEventKind } from '@cunea/shared';

const EVENT_KINDS = [
  'viewer_connected', 'guest_link_created', 'guest_viewer_connected', 'guest_link_revoked',
  'photo_taken', 'whatsapp_photo_sent', 'camera_paired', 'camera_unpaired', 'privacy_toggled', 'gesture_triggered',
  'safe_sleep_checked', 'voice_clip_saved', 'voice_clip_deleted',
] as const;

export interface AuditEvent {
  kind: AuditEventKind;
  actor?: string;
  detail?: string;
  cameraId?: string;
}

export interface AuditLogOptions {
  maxEntries?: number;
}

const FIELD_LIMITS = { actor: 96, detail: 256, cameraId: 128 } as const;
const HASH_FORMAT = /^[a-f0-9]{64}$/;
const UUID_FORMAT = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const ENTRY_KEYS = new Set(['kind', 'actor', 'detail', 'cameraId', 'recordedAt', 'sequence', 'retainedFrom', 'previousHash', 'hash']);
const CREDENTIAL_FIELD = /(?:^|[^\p{L}\p{N}])(?:(?:access|refresh|guest|admin|auth|client)[_. -]?)?(?:password|passphrase|passwd|pwd|api[_. -]?key|token|secret|authorization|credentials?|cookie|session[_. -]?id)["']?\s*(?:[:=]|\bis\b)/iu;
const FILE_FLAGS = constants.O_NOFOLLOW | constants.O_NONBLOCK;

// Audit callers supply public metadata. Remove credential-shaped content before truncating it.
function sanitize(value: string, limit: number): string {
  if (typeof value !== 'string') throw new TypeError('Audit fields must be strings.');
  const text = value.normalize('NFKC')
    .replace(/\p{Cf}+/gu, '')
    .replace(/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]+/gu, ' ');
  const credential = text.search(CREDENTIAL_FIELD);
  return (credential < 0 ? text : text.slice(0, credential) + '[redacted]')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s]+/giu, '[redacted]')
    .replace(/\b(?:bearer|basic)\s+[^\s,;]+/giu, '[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/gu, '[redacted]')
    .replace(/\b(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA|ASIA)[A-Za-z0-9_-]+/gu, '[redacted]')
    .replace(/[A-Za-z0-9_+/-]{32,}={0,2}/gu, (candidate) => UUID_FORMAT.test(candidate) ? candidate : '[redacted]')
    .trim().slice(0, limit).replace(/\p{Cs}$/u, '').trimEnd();
}

function isEventKind(kind: unknown): kind is AuditEventKind {
  return EVENT_KINDS.some((event) => event === kind);
}

function hashEntry(entry: Omit<AuditEntry, 'hash'>): string {
  const { sequence, retainedFrom, recordedAt, kind, actor, detail, cameraId, previousHash } = entry;
  return createHash('sha256').update(JSON.stringify([
    sequence, retainedFrom, recordedAt, kind, actor ?? null, detail ?? null, cameraId ?? null, previousHash,
  ])).digest('hex');
}

function readEntries(contents: string): AuditEntry[] {
  if (!contents) return [];
  if (!contents.endsWith('\n')) throw new Error('Incomplete audit entry.');

  const entries: AuditEntry[] = [];
  for (const line of contents.slice(0, -1).split('\n')) {
    const entry = JSON.parse(line) as AuditEntry;
    if (!entry || typeof entry !== 'object' || Object.keys(entry).some((key) => !ENTRY_KEYS.has(key)) ||
        !isEventKind(entry.kind) || !Number.isSafeInteger(entry.sequence) || entry.sequence < 1 ||
        !Number.isSafeInteger(entry.retainedFrom) || entry.retainedFrom < 1 || entry.retainedFrom > entry.sequence ||
        typeof entry.recordedAt !== 'string' || new Date(entry.recordedAt).toISOString() !== entry.recordedAt ||
        typeof entry.hash !== 'string' || !HASH_FORMAT.test(entry.hash) ||
        (entry.sequence === 1 ? entry.previousHash !== null :
          typeof entry.previousHash !== 'string' || !HASH_FORMAT.test(entry.previousHash))) {
      throw new Error('Invalid audit entry.');
    }
    for (const field of Object.keys(FIELD_LIMITS) as (keyof typeof FIELD_LIMITS)[]) {
      const value = entry[field];
      if (value !== undefined && (typeof value !== 'string' || sanitize(value, FIELD_LIMITS[field]) !== value)) {
        throw new Error('Invalid audit field.');
      }
    }
    const previous = entries.at(-1);
    if (entry.hash !== hashEntry(entry) ||
        (previous && (entry.sequence !== previous.sequence + 1 || entry.previousHash !== previous.hash ||
          entry.retainedFrom < previous.retainedFrom))) {
      throw new Error('Invalid audit hash chain.');
    }
    entries.push(entry);
  }
  if (entries.at(-1)?.retainedFrom !== entries[0]?.sequence) throw new Error('Missing retained audit entries.');
  return entries;
}

/** Local audit log for one writer per path. Save the latest hash separately to verify across restarts. */
export class AuditLog {
  static open(path?: string): AuditLog {
    return new AuditLog(path);
  }

  readonly #path: string;
  readonly #maxEntries: number;
  #entries: AuditEntry[];

  constructor(path = join(homedir(), '.cunea', 'audit.jsonl'), { maxEntries = 500 }: AuditLogOptions = {}) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      throw new RangeError('Audit retention must be a positive integer.');
    }
    this.#path = resolve(path);
    this.#maxEntries = maxEntries;
    mkdirSync(dirname(this.#path), { recursive: true, mode: 0o700 });
    try {
      const file = openSync(this.#path, constants.O_RDWR | constants.O_CREAT | FILE_FLAGS, 0o600);
      try {
        if (!fstatSync(file).isFile()) throw new Error('Invalid audit file.');
        fchmodSync(file, 0o600);
        this.#entries = readEntries(readFileSync(file, 'utf8'));
      } finally {
        closeSync(file);
      }
    } catch {
      throw new Error('Cunea could not read or verify the local audit log.');
    }
  }

  record({ kind, actor, detail, cameraId }: AuditEvent): AuditEntry {
    if (!isEventKind(kind)) throw new TypeError('Unknown audit event kind.');
    const previous = this.#entries.at(-1);
    const sequence = (previous?.sequence ?? 0) + 1;
    const firstRetainedIndex = Math.max(0, this.#entries.length + 1 - this.#maxEntries);
    const data: Omit<AuditEntry, 'hash'> = {
      kind,
      ...(actor !== undefined && { actor: sanitize(actor, FIELD_LIMITS.actor) }),
      ...(detail !== undefined && { detail: sanitize(detail, FIELD_LIMITS.detail) }),
      ...(cameraId !== undefined && { cameraId: sanitize(cameraId, FIELD_LIMITS.cameraId) }),
      recordedAt: new Date().toISOString(),
      sequence,
      retainedFrom: this.#entries[firstRetainedIndex]?.sequence ?? sequence,
      previousHash: previous?.hash ?? null,
    };
    const entry = { ...data, hash: hashEntry(data) };

    if (firstRetainedIndex === 0) {
      this.#append(entry);
      this.#entries.push(entry);
    } else {
      const retained = [...this.#entries.slice(firstRetainedIndex), entry];
      this.#compact(retained);
      this.#entries = retained;
    }
    return { ...entry };
  }

  recent(limit = 50): AuditEntry[] {
    if (!(limit >= 1)) return [];
    return this.#entries.slice(-Math.trunc(limit)).reverse().map((entry) => ({ ...entry }));
  }

  /** Check the on-disk chain against the last known or externally supplied head hash. */
  verifyIntegrity(expectedHead = this.#entries.at(-1)?.hash ?? null): boolean {
    try {
      const file = openSync(this.#path, constants.O_RDONLY | FILE_FLAGS);
      try {
        if (!fstatSync(file).isFile()) return false;
        const entries = readEntries(readFileSync(file, 'utf8'));
        return (entries.at(-1)?.hash ?? null) === expectedHead;
      } finally {
        closeSync(file);
      }
    } catch {
      return false;
    }
  }

  #append(entry: AuditEntry): void {
    const file = openSync(this.#path, constants.O_WRONLY | constants.O_APPEND | FILE_FLAGS);
    try {
      const stat = fstatSync(file);
      if (!stat.isFile()) throw new Error('Invalid audit file.');
      try {
        appendFileSync(file, JSON.stringify(entry) + '\n');
        fsyncSync(file);
      } catch (error) {
        ftruncateSync(file, stat.size);
        throw error;
      }
    } finally {
      closeSync(file);
    }
  }

  #compact(entries: AuditEntry[]): void {
    const temporary = this.#path + '.' + randomUUID() + '.tmp';
    try {
      const contents = entries.map((entry) => JSON.stringify(entry) + '\n').join('');
      writeFileSync(temporary, contents, { flag: 'wx', mode: 0o600, flush: true });
      renameSync(temporary, this.#path);
    } catch (error) {
      try { rmSync(temporary, { force: true }); } catch { /* Preserve the write error. */ }
      throw error;
    }
  }
}
