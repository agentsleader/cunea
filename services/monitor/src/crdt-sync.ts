import { randomBytes, randomUUID } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  ML_KEM_768_PUBLIC_KEY_BYTES,
  openTransportEnvelope,
  sealHybridTransportEnvelope,
  sealTransportEnvelope,
} from './remote-transport.ts';
import type { E2eeEnvelope } from './remote-transport.ts';

export const CRDT_STATE_FILENAME = 'crdt-state.json';
export const DEFAULT_MAX_LOG_ENTRIES = 10_000;

export const CRDT_COLLECTIONS = [
  'care_log',
  'sleep_sessions',
  'night_shift',
  'cry_profile',
  'milestones',
  'smart_zones',
  'calibrations',
] as const;

export type CrdtCollection = (typeof CRDT_COLLECTIONS)[number];

export interface HlcTimestamp {
  wallMs: number;
  counter: number;
  nodeId: string;
}

export interface CrdtOperation {
  opId: string;
  collection: CrdtCollection;
  key: string;
  hlc: HlcTimestamp;
  deleted: boolean;
  value: unknown;
}

export type SequencedCrdtOperation = CrdtOperation & { seq: number };

export type VectorClock = Record<string, number>;

export interface CrdtDeltaPacket {
  fromNodeId: string;
  sentAt: string;
  clock: VectorClock;
  operations: Array<CrdtOperation & { seq: number }>;
}

export interface CrdtMergeResult {
  applied: number;
  ignored: number;
  conflictsResolved: number;
  clock: VectorClock;
}

export type TransportEnvelope = E2eeEnvelope;

export interface SealedSyncDelta {
  fromNodeId: string;
  sentAt: string;
  envelope: TransportEnvelope;
}

export interface SealSyncDeltaOptions {
  mlKem768PublicKey?: string | KeyObject;
}

export interface OpenSyncDeltaOptions {
  mlKem768PrivateKey?: string | KeyObject;
}

export interface CrdtSyncLedgerOptions {
  nodeId?: string;
  maxLogEntries?: number;
}

export interface CrdtRecordEntry {
  key: string;
  value: unknown;
  hlc: HlcTimestamp;
}

export interface CrdtSyncSummary {
  nodeId: string;
  clock: VectorClock;
  totalRecords: number;
  totalOperations: number;
  collections: Record<CrdtCollection, number>;
  peersSeen: string[];
}

interface StoredRecord {
  opId: string;
  hlc: HlcTimestamp;
  deleted: boolean;
  value: unknown;
}

interface StoredCrdtState {
  version: 1;
  nodeId: string;
  hlc: HlcTimestamp;
  clock: VectorClock;
  peersSeen: string[];
  records: Record<CrdtCollection, Record<string, StoredRecord>>;
  operations: SequencedCrdtOperation[];
}

const VALID_COLLECTIONS = new Set<string>(CRDT_COLLECTIONS);
const FORBIDDEN_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype']);
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const B64_STD_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const B64_URL_RE = /^[A-Za-z0-9_-]+$/;
const MAX_NODE_ID_LENGTH = 128;
const MAX_KEY_LENGTH = 256;
const MAX_OP_ID_LENGTH = 256;
const MAX_DELTA_OPERATIONS = 100_000;

function compareStrings(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validateSafeIdentifier(value: unknown, fieldName: string, maxLength: number): string {
  if (typeof value !== 'string') {
    throw new TypeError(`${fieldName} must be a string.`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new TypeError(`${fieldName} must be non-empty.`);
  }
  if (trimmed.length > maxLength) {
    throw new RangeError(`${fieldName} exceeds maximum length of ${maxLength} characters.`);
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    throw new TypeError(`${fieldName} must not contain control characters.`);
  }
  if (FORBIDDEN_KEYS.has(trimmed)) {
    throw new TypeError(`${fieldName} uses a reserved property name.`);
  }
  return trimmed;
}

function validateCollection(value: unknown): CrdtCollection {
  if (typeof value !== 'string' || !VALID_COLLECTIONS.has(value)) {
    throw new TypeError(`Unsupported CRDT collection: ${String(value)}`);
  }
  return value as CrdtCollection;
}

function validateTimestampMs(value: unknown, fieldName: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${fieldName} must be a finite number.`);
  }
  const truncated = Math.trunc(value);
  if (!Number.isSafeInteger(truncated) || truncated < 0) {
    throw new RangeError(`${fieldName} must be a non-negative safe integer.`);
  }
  return truncated;
}

function validateHlc(value: unknown, fieldName = 'hlc'): HlcTimestamp {
  if (!isPlainObject(value)) {
    throw new TypeError(`${fieldName} must be an object.`);
  }
  const wallMs = validateTimestampMs(value.wallMs, `${fieldName}.wallMs`);
  if (typeof value.counter !== 'number' || !Number.isSafeInteger(value.counter) || value.counter < 0) {
    throw new TypeError(`${fieldName}.counter must be a non-negative safe integer.`);
  }
  const nodeId = validateSafeIdentifier(value.nodeId, `${fieldName}.nodeId`, MAX_NODE_ID_LENGTH);
  return { wallMs, counter: value.counter, nodeId };
}

function validateVectorClock(value: unknown, fieldName = 'clock'): VectorClock {
  if (!isPlainObject(value)) {
    throw new TypeError(`${fieldName} must be a plain object.`);
  }
  const normalized: VectorClock = {};
  const keys = Object.keys(value).sort(compareStrings);
  for (const key of keys) {
    const safeNodeId = validateSafeIdentifier(key, `${fieldName} nodeId`, MAX_NODE_ID_LENGTH);
    const seq = value[key];
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) {
      throw new TypeError(`${fieldName}[${safeNodeId}] must be a non-negative safe integer.`);
    }
    normalized[safeNodeId] = seq;
  }
  return normalized;
}

function cloneJsonValue(value: unknown): unknown {
  if (value === undefined) {
    throw new TypeError('CRDT record value must be JSON-serializable (not undefined).');
  }
  if (typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') {
    throw new TypeError(`CRDT record value of type ${typeof value} is not JSON-serializable.`);
  }
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch (error) {
    throw new TypeError(
      `CRDT record value must be JSON-serializable: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (serialized === undefined) {
    throw new TypeError('CRDT record value must be JSON-serializable.');
  }
  return JSON.parse(serialized) as unknown;
}

function cloneHlc(hlc: HlcTimestamp): HlcTimestamp {
  return {
    wallMs: hlc.wallMs,
    counter: hlc.counter,
    nodeId: hlc.nodeId,
  };
}

function cloneOperation(op: SequencedCrdtOperation): SequencedCrdtOperation {
  return {
    opId: op.opId,
    collection: op.collection,
    key: op.key,
    hlc: cloneHlc(op.hlc),
    deleted: op.deleted,
    value: op.deleted ? null : cloneJsonValue(op.value),
    seq: op.seq,
  };
}

function validateSequencedOperation(value: unknown, index: number): SequencedCrdtOperation {
  if (!isPlainObject(value)) {
    throw new TypeError(`operations[${index}] must be an object.`);
  }
  const opId = validateSafeIdentifier(value.opId, `operations[${index}].opId`, MAX_OP_ID_LENGTH);
  const collection = validateCollection(value.collection);
  const key = validateSafeIdentifier(value.key, `operations[${index}].key`, MAX_KEY_LENGTH);
  const hlc = validateHlc(value.hlc, `operations[${index}].hlc`);
  if (typeof value.deleted !== 'boolean') {
    throw new TypeError(`operations[${index}].deleted must be a boolean.`);
  }
  if (typeof value.seq !== 'number' || !Number.isSafeInteger(value.seq) || value.seq < 1) {
    throw new TypeError(`operations[${index}].seq must be a positive safe integer.`);
  }
  const normalizedValue = value.deleted ? null : cloneJsonValue(value.value);
  return {
    opId,
    collection,
    key,
    hlc,
    deleted: value.deleted,
    value: normalizedValue,
    seq: value.seq,
  };
}

function validateIsoTimestamp(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || value.trim().length === 0 || CONTROL_CHAR_RE.test(value)) {
    throw new TypeError(`${fieldName} must be an ISO timestamp string.`);
  }
  if (!Number.isFinite(Date.parse(value))) {
    throw new TypeError(`${fieldName} must be a valid ISO timestamp.`);
  }
  return value;
}

function validateDeltaPacket(packet: unknown): CrdtDeltaPacket {
  if (!isPlainObject(packet)) {
    throw new TypeError('Delta packet must be a plain object.');
  }
  const fromNodeId = validateSafeIdentifier(packet.fromNodeId, 'packet.fromNodeId', MAX_NODE_ID_LENGTH);
  const sentAt = validateIsoTimestamp(packet.sentAt, 'packet.sentAt');
  const clock = validateVectorClock(packet.clock, 'packet.clock');
  if (!Array.isArray(packet.operations)) {
    throw new TypeError('packet.operations must be an array.');
  }
  if (packet.operations.length > MAX_DELTA_OPERATIONS) {
    throw new RangeError(`packet.operations exceeds maximum limit of ${MAX_DELTA_OPERATIONS}.`);
  }
  const operations = packet.operations.map((entry, idx) => validateSequencedOperation(entry, idx));
  return { fromNodeId, sentAt, clock, operations };
}

function normalizeRecipientX25519Key(key: string | KeyObject): string | KeyObject {
  if (typeof key !== 'string') {
    return key;
  }
  const trimmed = key.trim();
  if (!trimmed) {
    throw new TypeError('recipientX25519PublicKey must be non-empty.');
  }
  let raw: Buffer;
  if (B64_URL_RE.test(trimmed)) {
    raw = Buffer.from(trimmed, 'base64url');
    if (raw.length !== 32 || raw.toString('base64url') !== trimmed) {
      throw new TypeError('recipientX25519PublicKey must be a canonical 32-byte base64url or base64 key.');
    }
  } else if (trimmed.length % 4 === 0 && B64_STD_RE.test(trimmed)) {
    raw = Buffer.from(trimmed, 'base64');
    if (raw.length !== 32 || raw.toString('base64') !== trimmed) {
      throw new TypeError('recipientX25519PublicKey must be a canonical 32-byte base64url or base64 key.');
    }
  } else {
    throw new TypeError('Invalid recipientX25519PublicKey encoding.');
  }
  if (raw.every((byte) => byte === 0)) {
    throw new TypeError('recipientX25519PublicKey must not be the all-zero key.');
  }
  return raw.toString('base64url');
}

function normalizeRecipientMlKem768Key(key: string | KeyObject): string | KeyObject {
  if (typeof key !== 'string') {
    return key;
  }
  const trimmed = key.trim();
  if (!trimmed) {
    throw new TypeError('recipientMlKem768PublicKey must be non-empty.');
  }
  let raw: Buffer;
  if (B64_URL_RE.test(trimmed)) {
    raw = Buffer.from(trimmed, 'base64url');
    if (raw.length !== ML_KEM_768_PUBLIC_KEY_BYTES || raw.toString('base64url') !== trimmed) {
      throw new TypeError(
        `recipientMlKem768PublicKey must be a canonical ${ML_KEM_768_PUBLIC_KEY_BYTES}-byte base64url or base64 key.`,
      );
    }
  } else if (trimmed.length % 4 === 0 && B64_STD_RE.test(trimmed)) {
    raw = Buffer.from(trimmed, 'base64');
    if (raw.length !== ML_KEM_768_PUBLIC_KEY_BYTES || raw.toString('base64') !== trimmed) {
      throw new TypeError(
        `recipientMlKem768PublicKey must be a canonical ${ML_KEM_768_PUBLIC_KEY_BYTES}-byte base64url or base64 key.`,
      );
    }
  } else {
    throw new TypeError('Invalid recipientMlKem768PublicKey encoding.');
  }
  return raw.toString('base64url');
}

function resolveOptionalMlKemPublicKey(
  input?: string | KeyObject | SealSyncDeltaOptions,
): string | KeyObject | undefined {
  if (input === undefined) return undefined;
  if (typeof input === 'string') return input;
  if (isPlainObject(input)) {
    return (input as SealSyncDeltaOptions).mlKem768PublicKey;
  }
  return input as KeyObject;
}

function resolveOptionalMlKemPrivateKey(
  input?: string | KeyObject | OpenSyncDeltaOptions,
): string | KeyObject | undefined {
  if (input === undefined) return undefined;
  if (typeof input === 'string') return input;
  if (isPlainObject(input)) {
    return (input as OpenSyncDeltaOptions).mlKem768PrivateKey;
  }
  return input as KeyObject;
}

function secureDirectory(directory: string): void {
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const { mode } = fstatSync(fd);
    if (mode & 0o1000) {
      throw new Error('Use a private directory for CRDT sync state.');
    }
    if ((mode & 0o777) !== 0o700) {
      fchmodSync(fd, 0o700);
    }
  } finally {
    closeSync(fd);
  }
}

function readPrivateJsonFile(filePath: string): unknown | null {
  try {
    const fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let raw: string;
    try {
      if (!fstatSync(fd).isFile()) {
        throw new Error('Expected a regular file for CRDT sync state.');
      }
      secureDirectory(dirname(filePath));
      fchmodSync(fd, 0o600);
      raw = readFileSync(fd, 'utf8');
    } finally {
      closeSync(fd);
    }
    return JSON.parse(raw) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

function writePrivateJsonFile(filePath: string, value: unknown): void {
  const directory = dirname(filePath);
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  secureDirectory(directory);
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
  const fd = openSync(temporary, flags, 0o600);
  try {
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`, { flush: true });
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, filePath);
  } catch (error) {
    try {
      rmSync(temporary, { force: true });
    } catch {
      /* Preserve original write error. */
    }
    throw error;
  }
}

function parseStoredState(raw: unknown): StoredCrdtState {
  if (!isPlainObject(raw) || raw.version !== 1) {
    throw new Error('Corrupt CRDT sync state: unsupported schema or version.');
  }
  const nodeId = validateSafeIdentifier(raw.nodeId, 'state.nodeId', MAX_NODE_ID_LENGTH);
  const hlc = validateHlc(raw.hlc, 'state.hlc');
  const clock = validateVectorClock(raw.clock, 'state.clock');

  const peersSeen: string[] = [];
  if (raw.peersSeen !== undefined) {
    if (!Array.isArray(raw.peersSeen)) {
      throw new Error('Corrupt CRDT sync state: peersSeen must be an array.');
    }
    for (const peer of raw.peersSeen) {
      const safePeer = validateSafeIdentifier(peer, 'state.peersSeen[]', MAX_NODE_ID_LENGTH);
      if (safePeer !== nodeId) {
        peersSeen.push(safePeer);
      }
    }
  }

  if (!isPlainObject(raw.records)) {
    throw new Error('Corrupt CRDT sync state: records must be an object.');
  }
  const records = {} as Record<CrdtCollection, Record<string, StoredRecord>>;
  for (const collection of CRDT_COLLECTIONS) {
    const rawBucket = raw.records[collection];
    const parsedBucket: Record<string, StoredRecord> = {};
    if (rawBucket !== undefined) {
      if (!isPlainObject(rawBucket)) {
        throw new Error(`Corrupt CRDT sync state: records.${collection} must be an object.`);
      }
      for (const key of Object.keys(rawBucket).sort(compareStrings)) {
        const safeKey = validateSafeIdentifier(key, `state.records.${collection} key`, MAX_KEY_LENGTH);
        const entry = rawBucket[key];
        if (!isPlainObject(entry)) {
          throw new Error(`Corrupt CRDT sync state: invalid record at ${collection}.${safeKey}.`);
        }
        const opId = validateSafeIdentifier(entry.opId, `record.opId`, MAX_OP_ID_LENGTH);
        const entryHlc = validateHlc(entry.hlc, `record.hlc`);
        if (typeof entry.deleted !== 'boolean') {
          throw new Error(`Corrupt CRDT sync state: record.deleted must be boolean.`);
        }
        const val = entry.deleted ? null : cloneJsonValue(entry.value);
        parsedBucket[safeKey] = {
          opId,
          hlc: entryHlc,
          deleted: entry.deleted,
          value: val,
        };
      }
    }
    records[collection] = parsedBucket;
  }

  if (!Array.isArray(raw.operations)) {
    throw new Error('Corrupt CRDT sync state: operations must be an array.');
  }
  const operations = raw.operations.map((entry, idx) => validateSequencedOperation(entry, idx));

  return {
    version: 1,
    nodeId,
    hlc,
    clock,
    peersSeen,
    records,
    operations,
  };
}

/**
 * Deterministic total order for Hybrid Logical Clock timestamps:
 * compares `wallMs`, then `counter`, then lexicographical code-point order on `nodeId`.
 */
export function compareHlc(a: HlcTimestamp, b: HlcTimestamp): number {
  if (a.wallMs !== b.wallMs) {
    return a.wallMs < b.wallMs ? -1 : 1;
  }
  if (a.counter !== b.counter) {
    return a.counter < b.counter ? -1 : 1;
  }
  return compareStrings(a.nodeId, b.nodeId);
}

/**
 * Advances a Hybrid Logical Clock for an originating write event.
 * Strictly monotonic even if the host wall clock jumps backwards.
 */
export function advanceHlc(current: HlcTimestamp, nowMs: number, nodeId: string): HlcTimestamp {
  const validCurrent = validateHlc(current, 'current');
  const physicalMs = validateTimestampMs(nowMs, 'nowMs');
  const validNodeId = validateSafeIdentifier(nodeId, 'nodeId', MAX_NODE_ID_LENGTH);

  const nextWall = Math.max(validCurrent.wallMs, physicalMs);
  const nextCounter = nextWall === validCurrent.wallMs ? validCurrent.counter + 1 : 0;

  return {
    wallMs: nextWall,
    counter: nextCounter,
    nodeId: validNodeId,
  };
}

/**
 * Standard Hybrid Logical Clock receive rule when merging a remote operation.
 * Guarantees the resulting HLC is strictly greater than both `current` and `remote`.
 */
export function receiveHlc(
  current: HlcTimestamp,
  remote: HlcTimestamp,
  nowMs: number,
  nodeId: string,
): HlcTimestamp {
  const validCurrent = validateHlc(current, 'current');
  const validRemote = validateHlc(remote, 'remote');
  const physicalMs = validateTimestampMs(nowMs, 'nowMs');
  const validNodeId = validateSafeIdentifier(nodeId, 'nodeId', MAX_NODE_ID_LENGTH);

  const nextWall = Math.max(validCurrent.wallMs, validRemote.wallMs, physicalMs);
  let nextCounter: number;
  if (nextWall === validCurrent.wallMs && nextWall === validRemote.wallMs) {
    nextCounter = Math.max(validCurrent.counter, validRemote.counter) + 1;
  } else if (nextWall === validCurrent.wallMs) {
    nextCounter = validCurrent.counter + 1;
  } else if (nextWall === validRemote.wallMs) {
    nextCounter = validRemote.counter + 1;
  } else {
    nextCounter = 0;
  }

  return {
    wallMs: nextWall,
    counter: nextCounter,
    nodeId: validNodeId,
  };
}

/**
 * Seals a CRDT delta packet end-to-end encrypted to a peer device's public key(s) for
 * zero-knowledge multi-device sync transport.
 * When `recipientMlKem768PublicKey` (or `{ mlKem768PublicKey }`) is provided, automatically
 * seals with a Post-Quantum Hybrid `v: 2` (`X25519 + ML-KEM-768 + HKDF-SHA256 + AES-256-GCM`) envelope;
 * otherwise seals with a classical `v: 1` (`X25519 + HKDF-SHA256 + AES-256-GCM`) envelope.
 */
export function sealSyncDelta(
  packet: CrdtDeltaPacket,
  recipientX25519PublicKey: string | KeyObject,
  recipientMlKem768PublicKey?: string | KeyObject | SealSyncDeltaOptions,
): SealedSyncDelta {
  const validated = validateDeltaPacket(packet);
  const normalizedX25519Key = normalizeRecipientX25519Key(recipientX25519PublicKey);
  const mlKemKey = resolveOptionalMlKemPublicKey(recipientMlKem768PublicKey);
  const serialized = JSON.stringify(validated);
  const envelope =
    mlKemKey !== undefined
      ? sealHybridTransportEnvelope(
          serialized,
          normalizedX25519Key,
          normalizeRecipientMlKem768Key(mlKemKey),
        )
      : sealTransportEnvelope(serialized, normalizedX25519Key);
  return {
    fromNodeId: validated.fromNodeId,
    sentAt: validated.sentAt,
    envelope,
  };
}

/**
 * Decrypts, authenticates, and validates a `SealedSyncDelta` (`v: 1` or `v: 2` hybrid PQ)
 * using the recipient's X25519 private key (and ML-KEM-768 private key for `v: 2` envelopes).
 * Throws if decryption fails, ciphertext or envelope metadata was tampered with, or structure is invalid.
 */
export function openSyncDelta(
  sealed: SealedSyncDelta,
  recipientX25519PrivateKey: string | KeyObject,
  recipientMlKem768PrivateKey?: string | KeyObject | OpenSyncDeltaOptions,
): CrdtDeltaPacket {
  if (!isPlainObject(sealed)) {
    throw new TypeError('Sealed sync delta must be an object.');
  }
  const expectedFromNodeId = validateSafeIdentifier(sealed.fromNodeId, 'sealed.fromNodeId', MAX_NODE_ID_LENGTH);
  const expectedSentAt = validateIsoTimestamp(sealed.sentAt, 'sealed.sentAt');
  if (!isPlainObject(sealed.envelope)) {
    throw new TypeError('sealed.envelope must be an encrypted transport envelope.');
  }

  const mlKemPrivateKey = resolveOptionalMlKemPrivateKey(recipientMlKem768PrivateKey);
  const plaintext = openTransportEnvelope(
    sealed.envelope as unknown as TransportEnvelope,
    recipientX25519PrivateKey,
    undefined,
    mlKemPrivateKey,
  );

  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext.toString('utf8')) as unknown;
  } catch {
    throw new TypeError('Decrypted CRDT delta payload is not valid JSON.');
  }

  const packet = validateDeltaPacket(parsed);
  if (packet.fromNodeId !== expectedFromNodeId || packet.sentAt !== expectedSentAt) {
    throw new Error('Sealed sync delta metadata mismatch.');
  }
  return packet;
}

/**
 * Zero-cloud, Last-Writer-Wins (LWW-by-HLC) CRDT multi-device sync ledger with
 * vector-clock delta extraction, tombstone deletes, and private atomic disk persistence.
 */
export class CrdtSyncLedger {
  readonly #filePath: string;
  readonly #nodeId: string;
  readonly #maxLogEntries: number;
  #hlc: HlcTimestamp;
  readonly #clock = new Map<string, number>();
  readonly #peersSeen = new Set<string>();
  readonly #records = new Map<CrdtCollection, Map<string, StoredRecord>>();
  #opLog: SequencedCrdtOperation[] = [];
  readonly #opByAuthorSeq = new Map<string, SequencedCrdtOperation>();

  private constructor(
    filePath: string,
    nodeId: string,
    maxLogEntries: number,
    initialState: StoredCrdtState | null,
  ) {
    this.#filePath = filePath;
    this.#nodeId = nodeId;
    this.#maxLogEntries = maxLogEntries;

    for (const collection of CRDT_COLLECTIONS) {
      this.#records.set(collection, new Map<string, StoredRecord>());
    }

    if (initialState !== null) {
      this.#hlc = cloneHlc(initialState.hlc);
      for (const [peerId, seq] of Object.entries(initialState.clock)) {
        if (seq > 0) {
          this.#clock.set(peerId, seq);
        }
      }
      for (const peer of initialState.peersSeen) {
        if (peer !== this.#nodeId) {
          this.#peersSeen.add(peer);
        }
      }
      for (const collection of CRDT_COLLECTIONS) {
        const bucket = this.#records.get(collection)!;
        const storedBucket = initialState.records[collection];
        for (const [key, rec] of Object.entries(storedBucket)) {
          bucket.set(key, {
            opId: rec.opId,
            hlc: cloneHlc(rec.hlc),
            deleted: rec.deleted,
            value: rec.deleted ? null : cloneJsonValue(rec.value),
          });
        }
      }
      for (const op of initialState.operations) {
        const cloned = cloneOperation(op);
        const opKey = `${cloned.hlc.nodeId}:${cloned.seq}`;
        if (!this.#opByAuthorSeq.has(opKey)) {
          this.#opByAuthorSeq.set(opKey, cloned);
          this.#opLog.push(cloned);
        }
      }
      this.#compactLogIfNeeded();
    } else {
      this.#hlc = { wallMs: 0, counter: 0, nodeId };
      this.#persist();
    }
  }

  /**
   * Opens or initializes a persistent CRDT sync ledger in `<dataDir>/crdt-state.json`.
   */
  static open(dataDir: string, options?: CrdtSyncLedgerOptions): CrdtSyncLedger {
    if (typeof dataDir !== 'string' || !dataDir.trim()) {
      throw new TypeError('CrdtSyncLedger.open requires a non-empty dataDir.');
    }
    const maxLogEntries = options?.maxLogEntries ?? DEFAULT_MAX_LOG_ENTRIES;
    if (!Number.isSafeInteger(maxLogEntries) || maxLogEntries < 1) {
      throw new RangeError('maxLogEntries must be a positive safe integer.');
    }

    const requestedNodeId =
      options?.nodeId !== undefined
        ? validateSafeIdentifier(options.nodeId, 'options.nodeId', MAX_NODE_ID_LENGTH)
        : undefined;

    const filePath = join(resolve(dataDir), CRDT_STATE_FILENAME);
    const existingRaw = readPrivateJsonFile(filePath);

    if (existingRaw !== null) {
      const state = parseStoredState(existingRaw);
      if (requestedNodeId !== undefined && requestedNodeId !== state.nodeId) {
        throw new Error(
          `Requested nodeId (${requestedNodeId}) does not match persisted ledger nodeId (${state.nodeId}).`,
        );
      }
      return new CrdtSyncLedger(filePath, state.nodeId, maxLogEntries, state);
    }

    const nodeId = requestedNodeId ?? `node_${randomBytes(8).toString('hex')}`;
    return new CrdtSyncLedger(filePath, nodeId, maxLogEntries, null);
  }

  get nodeId(): string {
    return this.#nodeId;
  }

  get stateFilePath(): string {
    return this.#filePath;
  }

  #persist(): void {
    const recordsObj = {} as Record<CrdtCollection, Record<string, StoredRecord>>;
    for (const collection of CRDT_COLLECTIONS) {
      const bucket = this.#records.get(collection)!;
      const serializedBucket: Record<string, StoredRecord> = {};
      const sortedKeys = Array.from(bucket.keys()).sort(compareStrings);
      for (const key of sortedKeys) {
        const rec = bucket.get(key)!;
        serializedBucket[key] = {
          opId: rec.opId,
          hlc: cloneHlc(rec.hlc),
          deleted: rec.deleted,
          value: rec.deleted ? null : cloneJsonValue(rec.value),
        };
      }
      recordsObj[collection] = serializedBucket;
    }

    const payload: StoredCrdtState = {
      version: 1,
      nodeId: this.#nodeId,
      hlc: cloneHlc(this.#hlc),
      clock: this.getClock(),
      peersSeen: Array.from(this.#peersSeen).sort(compareStrings),
      records: recordsObj,
      operations: this.#opLog.map(cloneOperation),
    };

    writePrivateJsonFile(this.#filePath, payload);
  }

  #compactLogIfNeeded(): void {
    if (this.#opLog.length <= this.#maxLogEntries) {
      return;
    }

    const activeOpIds = new Set<string>();
    for (const bucket of this.#records.values()) {
      for (const rec of bucket.values()) {
        activeOpIds.add(rec.opId);
      }
    }

    const superseded: SequencedCrdtOperation[] = [];
    const active: SequencedCrdtOperation[] = [];
    for (const op of this.#opLog) {
      if (activeOpIds.has(op.opId)) {
        active.push(op);
      } else {
        superseded.push(op);
      }
    }

    const sortByOrder = (a: SequencedCrdtOperation, b: SequencedCrdtOperation) =>
      compareHlc(a.hlc, b.hlc) || a.seq - b.seq;
    superseded.sort(sortByOrder);
    active.sort(sortByOrder);

    let kept: SequencedCrdtOperation[];
    if (active.length >= this.#maxLogEntries) {
      kept = active.slice(active.length - this.#maxLogEntries);
    } else {
      const remainingSlots = this.#maxLogEntries - active.length;
      const keptSuperseded = superseded.slice(Math.max(0, superseded.length - remainingSlots));
      kept = [...keptSuperseded, ...active].sort(sortByOrder);
    }

    this.#opLog = kept;
    this.#opByAuthorSeq.clear();
    for (const op of this.#opLog) {
      this.#opByAuthorSeq.set(`${op.hlc.nodeId}:${op.seq}`, op);
    }
  }

  #recordLocalMutation(
    collection: CrdtCollection,
    key: string,
    deleted: boolean,
    value: unknown,
    nowMs?: number,
  ): SequencedCrdtOperation {
    const validCollection = validateCollection(collection);
    const validKey = validateSafeIdentifier(key, 'key', MAX_KEY_LENGTH);
    const normalizedValue = deleted ? null : cloneJsonValue(value);
    const effectiveNow = nowMs ?? Date.now();

    this.#hlc = advanceHlc(this.#hlc, effectiveNow, this.#nodeId);
    const seq = (this.#clock.get(this.#nodeId) ?? 0) + 1;
    this.#clock.set(this.#nodeId, seq);

    const op: SequencedCrdtOperation = {
      opId: `${this.#nodeId}:${seq}:${this.#hlc.wallMs}:${this.#hlc.counter}`,
      collection: validCollection,
      key: validKey,
      hlc: cloneHlc(this.#hlc),
      deleted,
      value: normalizedValue,
      seq,
    };

    const bucket = this.#records.get(validCollection)!;
    bucket.set(validKey, {
      opId: op.opId,
      hlc: cloneHlc(op.hlc),
      deleted: op.deleted,
      value: op.deleted ? null : cloneJsonValue(op.value),
    });

    const opKey = `${op.hlc.nodeId}:${op.seq}`;
    this.#opByAuthorSeq.set(opKey, op);
    this.#opLog.push(op);
    this.#compactLogIfNeeded();
    this.#persist();

    return cloneOperation(op);
  }

  put(collection: CrdtCollection, key: string, value: unknown, nowMs?: number): CrdtOperation & { seq: number } {
    return this.#recordLocalMutation(collection, key, false, value, nowMs);
  }

  remove(collection: CrdtCollection, key: string, nowMs?: number): CrdtOperation & { seq: number } {
    return this.#recordLocalMutation(collection, key, true, null, nowMs);
  }

  get(collection: CrdtCollection, key: string): unknown | undefined {
    const validCollection = validateCollection(collection);
    const validKey = validateSafeIdentifier(key, 'key', MAX_KEY_LENGTH);
    const rec = this.#records.get(validCollection)!.get(validKey);
    if (!rec || rec.deleted) {
      return undefined;
    }
    return cloneJsonValue(rec.value);
  }

  list(collection: CrdtCollection): CrdtRecordEntry[] {
    const validCollection = validateCollection(collection);
    const bucket = this.#records.get(validCollection)!;
    const entries: CrdtRecordEntry[] = [];
    const sortedKeys = Array.from(bucket.keys()).sort(compareStrings);
    for (const key of sortedKeys) {
      const rec = bucket.get(key)!;
      if (rec.deleted) continue;
      entries.push({
        key,
        value: cloneJsonValue(rec.value),
        hlc: cloneHlc(rec.hlc),
      });
    }
    return entries;
  }

  getClock(): VectorClock {
    const result: VectorClock = {};
    const keys = Array.from(this.#clock.keys()).sort(compareStrings);
    for (const key of keys) {
      result[key] = this.#clock.get(key)!;
    }
    return result;
  }

  getDeltaSince(peerClock: VectorClock): CrdtDeltaPacket {
    const validatedPeerClock = validateVectorClock(peerClock, 'peerClock');
    const selected: SequencedCrdtOperation[] = [];
    for (const op of this.#opLog) {
      const peerSeenSeq = Object.hasOwn(validatedPeerClock, op.hlc.nodeId)
        ? validatedPeerClock[op.hlc.nodeId]
        : 0;
      if (op.seq > peerSeenSeq) {
        selected.push(op);
      }
    }
    selected.sort((a, b) => compareHlc(a.hlc, b.hlc) || a.seq - b.seq);

    return {
      fromNodeId: this.#nodeId,
      sentAt: new Date(Date.now()).toISOString(),
      clock: this.getClock(),
      operations: selected.map(cloneOperation),
    };
  }

  mergeDelta(packet: CrdtDeltaPacket, nowMs?: number): CrdtMergeResult {
    const validated = validateDeltaPacket(packet);
    const effectiveNow = validateTimestampMs(nowMs ?? Date.now(), 'nowMs');

    let applied = 0;
    let ignored = 0;
    let conflictsResolved = 0;
    let changed = false;

    if (validated.fromNodeId !== this.#nodeId && !this.#peersSeen.has(validated.fromNodeId)) {
      this.#peersSeen.add(validated.fromNodeId);
      changed = true;
    }

    for (const op of validated.operations) {
      const author = op.hlc.nodeId;
      const opKey = `${author}:${op.seq}`;

      if (author !== this.#nodeId && !this.#peersSeen.has(author)) {
        this.#peersSeen.add(author);
        changed = true;
      }

      if (this.#opByAuthorSeq.has(opKey)) {
        ignored += 1;
        continue;
      }

      const bucket = this.#records.get(op.collection)!;
      const existing = bucket.get(op.key);
      if (existing && existing.opId === op.opId) {
        ignored += 1;
        continue;
      }

      this.#hlc = receiveHlc(this.#hlc, op.hlc, effectiveNow, this.#nodeId);

      const currentAuthorSeq = this.#clock.get(author) ?? 0;
      const alreadyPassedBySeq = op.seq <= currentAuthorSeq;
      if (op.seq > currentAuthorSeq) {
        this.#clock.set(author, op.seq);
      }

      const storedOp = cloneOperation(op);
      this.#opByAuthorSeq.set(opKey, storedOp);
      this.#opLog.push(storedOp);
      changed = true;

      if (!existing) {
        bucket.set(op.key, {
          opId: storedOp.opId,
          hlc: cloneHlc(storedOp.hlc),
          deleted: storedOp.deleted,
          value: storedOp.deleted ? null : cloneJsonValue(storedOp.value),
        });
        applied += 1;
      } else {
        const cmp = compareHlc(storedOp.hlc, existing.hlc);
        const isCrossNode = existing.hlc.nodeId !== storedOp.hlc.nodeId;
        if (cmp > 0) {
          bucket.set(op.key, {
            opId: storedOp.opId,
            hlc: cloneHlc(storedOp.hlc),
            deleted: storedOp.deleted,
            value: storedOp.deleted ? null : cloneJsonValue(storedOp.value),
          });
          applied += 1;
          if (isCrossNode) {
            conflictsResolved += 1;
          }
        } else if (cmp < 0) {
          ignored += 1;
          if (isCrossNode && !alreadyPassedBySeq) {
            conflictsResolved += 1;
          }
        } else {
          ignored += 1;
        }
      }
    }

    if (changed) {
      this.#compactLogIfNeeded();
      this.#persist();
    }

    return {
      applied,
      ignored,
      conflictsResolved,
      clock: this.getClock(),
    };
  }

  getSummary(): CrdtSyncSummary {
    const collections = {} as Record<CrdtCollection, number>;
    let totalRecords = 0;
    for (const collection of CRDT_COLLECTIONS) {
      let count = 0;
      const bucket = this.#records.get(collection)!;
      for (const rec of bucket.values()) {
        if (!rec.deleted) {
          count += 1;
        }
      }
      collections[collection] = count;
      totalRecords += count;
    }

    const peerSet = new Set<string>(this.#peersSeen);
    for (const id of this.#clock.keys()) {
      if (id !== this.#nodeId) {
        peerSet.add(id);
      }
    }
    peerSet.delete(this.#nodeId);

    return {
      nodeId: this.#nodeId,
      clock: this.getClock(),
      totalRecords,
      totalOperations: this.#opLog.length,
      collections,
      peersSeen: Array.from(peerSet).sort(compareStrings),
    };
  }
}
