import { createPublicKey, randomBytes, randomUUID } from 'node:crypto';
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
  ML_KEM_768_SPKI_PREFIX,
  openTransportEnvelope,
  sealHybridTransportEnvelope,
  sealTransportEnvelope,
} from './remote-transport.ts';
import type { E2eeEnvelope } from './remote-transport.ts';

export const FAMILY_FRAME_STORE_FILENAME = 'family-frames.json';
export const MAX_FAMILY_FRAME_MEDIA_BYTES = 12 * 1024 * 1024; // 12 MiB

const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const MIME_TYPE_RE = /^[a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+-]{0,63}$/i;
const MAX_LABEL_LENGTH = 120;
const MAX_CAPTION_LENGTH = 1_000;
const MAX_ITEM_ID_LENGTH = 128;
const MAX_APPROVED_BY_LENGTH = 120;
const MAX_STORED_ITEMS = 2_000;

export type FamilyMediaKind = 'photo' | 'reel';

export interface PairedFamilyFrame {
  id: string;
  label: string;
  x25519PublicKey: string;
  mlKem768PublicKey?: string;
  pairedAt: string;
  autoSyncDaily: boolean;
  lastSyncedAt: string | null;
  itemCount: number;
}

export interface SharedMediaItem {
  id: string;
  kind: FamilyMediaKind;
  caption: string;
  mimeType: string;
  createdAt: string;
  approvedBy: string;
  frameIds: string[];
}

export interface SealedFrameDelivery {
  deliveryId: string;
  frameId: string;
  itemId: string;
  envelope: E2eeEnvelope;
  createdAt: string;
}

export interface FrameMediaPayload {
  itemId: string;
  kind: FamilyMediaKind;
  caption: string;
  mimeType: string;
  dataBase64: string;
  createdAt: string;
}

export interface PairFamilyFrameInput {
  label: string;
  x25519PublicKey: string;
  mlKem768PublicKey?: string;
  autoSyncDaily?: boolean;
}

export interface OpenFrameDeliveryOptions {
  mlKem768PrivateKey?: string | KeyObject;
}

export interface SealMediaForFramesInput {
  itemId: string;
  kind: FamilyMediaKind;
  caption: string;
  mimeType: string;
  bytes: Uint8Array;
  targetFrameIds?: readonly string[];
  approvedBy: string;
}

export interface FamilyFrameStoreOptions {
  dataDir: string;
  now?: () => number;
  maxMediaBytes?: number;
}

interface StoredFamilyFrameState {
  version: 1;
  frames: PairedFamilyFrame[];
  items: SharedMediaItem[];
}

function secureDirectory(directory: string): void {
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const { mode } = fstatSync(fd);
    if (mode & 0o1000) {
      throw new Error('Use a private directory for family frame state.');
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
        throw new Error('Expected a regular file for family frame state.');
      }
      secureDirectory(dirname(filePath));
      fchmodSync(fd, 0o600);
      raw = readFileSync(fd, 'utf8');
    } finally {
      closeSync(fd);
    }
    return JSON.parse(raw);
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
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, JSON.stringify(value, null, 2) + '\n', { flush: true });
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

function validateX25519PublicKey(rawKey: string): string {
  if (typeof rawKey !== 'string') {
    throw new TypeError('x25519PublicKey must be a base64url string.');
  }
  const key = rawKey.trim();
  if (!key || !B64URL_RE.test(key)) {
    throw new TypeError('Invalid x25519PublicKey base64url encoding.');
  }
  const decoded = Buffer.from(key, 'base64url');
  if (decoded.length !== 32 || decoded.toString('base64url') !== key) {
    throw new TypeError('x25519PublicKey must be a canonical base64url-encoded 32-byte key.');
  }
  if (decoded.every((byte) => byte === 0)) {
    throw new TypeError('x25519PublicKey must not be the all-zero key.');
  }
  // Verify Node crypto accepts the SPKI-wrapped X25519 public key.
  createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, decoded]),
    format: 'der',
    type: 'spki',
  });
  return key;
}

function validateMlKem768PublicKey(rawKey: string): string {
  if (typeof rawKey !== 'string') {
    throw new TypeError('mlKem768PublicKey must be a base64url string.');
  }
  const key = rawKey.trim();
  if (!key || !B64URL_RE.test(key)) {
    throw new TypeError('Invalid mlKem768PublicKey base64url encoding.');
  }
  const decoded = Buffer.from(key, 'base64url');
  if (decoded.length !== ML_KEM_768_PUBLIC_KEY_BYTES || decoded.toString('base64url') !== key) {
    throw new TypeError(
      `mlKem768PublicKey must be a canonical base64url-encoded ${ML_KEM_768_PUBLIC_KEY_BYTES}-byte key.`,
    );
  }
  const keyObject = createPublicKey({
    key: Buffer.concat([ML_KEM_768_SPKI_PREFIX, decoded]),
    format: 'der',
    type: 'spki',
  });
  if (keyObject.asymmetricKeyType !== 'ml-kem-768') {
    throw new TypeError('Invalid ML-KEM-768 public key.');
  }
  return key;
}

function resolveOptionalMlKemPrivateKey(
  input?: string | KeyObject | OpenFrameDeliveryOptions,
): string | KeyObject | undefined {
  if (input === undefined) return undefined;
  if (typeof input === 'string') return input;
  if (typeof input === 'object' && input !== null && 'mlKem768PrivateKey' in input) {
    return (input as OpenFrameDeliveryOptions).mlKem768PrivateKey;
  }
  return input as KeyObject;
}

function validateCleanText(
  value: unknown,
  fieldName: string,
  maxLength: number,
  allowEmpty = false,
): string {
  if (typeof value !== 'string') {
    throw new TypeError(`${fieldName} must be a string.`);
  }
  const trimmed = value.trim();
  if (!allowEmpty && trimmed.length === 0) {
    throw new Error(`${fieldName} must be non-empty.`);
  }
  if (trimmed.length > maxLength) {
    throw new RangeError(`${fieldName} exceeds maximum length of ${maxLength} characters.`);
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    throw new Error(`${fieldName} must not contain control characters.`);
  }
  return trimmed;
}

function validateMediaKind(kind: unknown): FamilyMediaKind {
  if (kind !== 'photo' && kind !== 'reel') {
    throw new TypeError("kind must be 'photo' or 'reel'.");
  }
  return kind;
}

function validateMimeType(mimeType: unknown): string {
  if (typeof mimeType !== 'string') {
    throw new TypeError('mimeType must be a string.');
  }
  const trimmed = mimeType.trim().toLowerCase();
  if (!MIME_TYPE_RE.test(trimmed)) {
    throw new Error(`Invalid mimeType: ${mimeType}`);
  }
  return trimmed;
}

function cloneFrame(frame: PairedFamilyFrame): PairedFamilyFrame {
  return { ...frame };
}

function cloneItem(item: SharedMediaItem): SharedMediaItem {
  return { ...item, frameIds: [...item.frameIds] };
}

function parseStoredState(raw: unknown): StoredFamilyFrameState {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Corrupt family frame store: expected JSON object.');
  }
  const candidate = raw as Partial<StoredFamilyFrameState>;
  if (candidate.version !== 1 || !Array.isArray(candidate.frames) || !Array.isArray(candidate.items)) {
    throw new Error('Corrupt family frame store: unsupported schema or version.');
  }

  const frames: PairedFamilyFrame[] = candidate.frames.map((entry) => {
    if (!entry || typeof entry !== 'object') {
      throw new Error('Corrupt family frame entry.');
    }
    const f = entry as Partial<PairedFamilyFrame>;
    const mlKem768PublicKey =
      f.mlKem768PublicKey !== undefined
        ? validateMlKem768PublicKey(String(f.mlKem768PublicKey))
        : undefined;
    return {
      id: validateCleanText(f.id, 'frame.id', MAX_ITEM_ID_LENGTH),
      label: validateCleanText(f.label, 'frame.label', MAX_LABEL_LENGTH),
      x25519PublicKey: validateX25519PublicKey(String(f.x25519PublicKey ?? '')),
      ...(mlKem768PublicKey !== undefined && { mlKem768PublicKey }),
      pairedAt: validateCleanText(f.pairedAt, 'frame.pairedAt', 64),
      autoSyncDaily: Boolean(f.autoSyncDaily),
      lastSyncedAt: f.lastSyncedAt === null ? null : validateCleanText(f.lastSyncedAt, 'frame.lastSyncedAt', 64),
      itemCount: typeof f.itemCount === 'number' && Number.isInteger(f.itemCount) && f.itemCount >= 0 ? f.itemCount : 0,
    };
  });

  const items: SharedMediaItem[] = candidate.items.map((entry) => {
    if (!entry || typeof entry !== 'object') {
      throw new Error('Corrupt shared media item entry.');
    }
    const item = entry as Partial<SharedMediaItem>;
    return {
      id: validateCleanText(item.id, 'item.id', MAX_ITEM_ID_LENGTH),
      kind: validateMediaKind(item.kind),
      caption: validateCleanText(item.caption ?? '', 'item.caption', MAX_CAPTION_LENGTH, true),
      mimeType: validateMimeType(item.mimeType),
      createdAt: validateCleanText(item.createdAt, 'item.createdAt', 64),
      approvedBy: validateCleanText(item.approvedBy, 'item.approvedBy', MAX_APPROVED_BY_LENGTH),
      frameIds: Array.isArray(item.frameIds)
        ? item.frameIds.map((id) => validateCleanText(id, 'item.frameId', MAX_ITEM_ID_LENGTH))
        : [],
    };
  });

  return { version: 1, frames, items };
}

/**
 * Opens and parses an E2EE `SealedFrameDelivery` (`v: 1` or `v: 2` hybrid PQ) using the recipient frame's
 * X25519 private key (and ML-KEM-768 private key for `v: 2` envelopes).
 * Throws if the key does not match, the envelope was tampered with, or the payload is malformed.
 */
export function openFrameDelivery(
  delivery: SealedFrameDelivery,
  recipientX25519PrivateKey: string | KeyObject,
  recipientMlKem768PrivateKey?: string | KeyObject | OpenFrameDeliveryOptions,
): FrameMediaPayload {
  const mlKemPrivateKey = resolveOptionalMlKemPrivateKey(recipientMlKem768PrivateKey);
  const plaintext = openTransportEnvelope(
    delivery.envelope,
    recipientX25519PrivateKey,
    undefined,
    mlKemPrivateKey,
  );
  const parsed = JSON.parse(plaintext.toString('utf8')) as Partial<FrameMediaPayload>;
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    typeof parsed.itemId !== 'string' ||
    (parsed.kind !== 'photo' && parsed.kind !== 'reel') ||
    typeof parsed.caption !== 'string' ||
    typeof parsed.mimeType !== 'string' ||
    typeof parsed.dataBase64 !== 'string' ||
    typeof parsed.createdAt !== 'string'
  ) {
    throw new TypeError('Invalid decrypted family frame media payload.');
  }
  return {
    itemId: parsed.itemId,
    kind: parsed.kind,
    caption: parsed.caption,
    mimeType: parsed.mimeType,
    dataBase64: parsed.dataBase64,
    createdAt: parsed.createdAt,
  };
}

/**
 * Manages paired remote digital photo frames and seals parent-approved daily photos
 * and highlight reels end-to-end encrypted (`X25519 + HKDF-SHA256 + AES-256-GCM`)
 * directly for each authorized frame — zero cloud photo storage required.
 */
export class FamilyFrameStore {
  #filePath: string;
  #now: () => number;
  #maxMediaBytes: number;
  #frames = new Map<string, PairedFamilyFrame>();
  #items: SharedMediaItem[] = [];

  constructor(options: string | FamilyFrameStoreOptions) {
    const resolvedOptions: FamilyFrameStoreOptions =
      typeof options === 'string' ? { dataDir: options } : options;

    if (!resolvedOptions || typeof resolvedOptions.dataDir !== 'string' || !resolvedOptions.dataDir.trim()) {
      throw new TypeError('FamilyFrameStore requires a non-empty dataDir.');
    }

    const dataDir = resolve(resolvedOptions.dataDir);
    this.#filePath = join(dataDir, FAMILY_FRAME_STORE_FILENAME);
    this.#now = resolvedOptions.now ?? (() => Date.now());
    this.#maxMediaBytes = resolvedOptions.maxMediaBytes ?? MAX_FAMILY_FRAME_MEDIA_BYTES;
    if (!Number.isInteger(this.#maxMediaBytes) || this.#maxMediaBytes <= 0 || this.#maxMediaBytes > MAX_FAMILY_FRAME_MEDIA_BYTES) {
      throw new RangeError(`maxMediaBytes must be an integer between 1 and ${MAX_FAMILY_FRAME_MEDIA_BYTES}.`);
    }

    const existing = readPrivateJsonFile(this.#filePath);
    if (existing !== null) {
      const state = parseStoredState(existing);
      for (const frame of state.frames) {
        this.#frames.set(frame.id, frame);
      }
      this.#items = state.items;
    }
  }

  get storeFilePath(): string {
    return this.#filePath;
  }

  #persist(): void {
    const payload: StoredFamilyFrameState = {
      version: 1,
      frames: Array.from(this.#frames.values(), cloneFrame),
      items: this.#items.map(cloneItem),
    };
    writePrivateJsonFile(this.#filePath, payload);
  }

  pairFrame(input: PairFamilyFrameInput): PairedFamilyFrame {
    if (!input || typeof input !== 'object') {
      throw new TypeError('pairFrame requires an input object.');
    }
    const label = validateCleanText(input.label, 'label', MAX_LABEL_LENGTH);
    const x25519PublicKey = validateX25519PublicKey(input.x25519PublicKey);
    const mlKem768PublicKey =
      input.mlKem768PublicKey !== undefined
        ? validateMlKem768PublicKey(input.mlKem768PublicKey)
        : undefined;

    for (const existing of this.#frames.values()) {
      if (existing.x25519PublicKey === x25519PublicKey) {
        throw new Error('A family frame with this X25519 public key is already paired.');
      }
    }

    const frame: PairedFamilyFrame = {
      id: `frame_${randomBytes(8).toString('hex')}`,
      label,
      x25519PublicKey,
      ...(mlKem768PublicKey !== undefined && { mlKem768PublicKey }),
      pairedAt: new Date(this.#now()).toISOString(),
      autoSyncDaily: input.autoSyncDaily ?? true,
      lastSyncedAt: null,
      itemCount: 0,
    };

    this.#frames.set(frame.id, frame);
    this.#persist();
    return cloneFrame(frame);
  }

  listFrames(): PairedFamilyFrame[] {
    return Array.from(this.#frames.values(), cloneFrame);
  }

  getFrame(frameId: string): PairedFamilyFrame | undefined {
    const frame = this.#frames.get(frameId);
    return frame ? cloneFrame(frame) : undefined;
  }

  listSharedItems(): SharedMediaItem[] {
    return this.#items.map(cloneItem);
  }

  revokeFrame(frameId: string): boolean {
    if (!this.#frames.delete(frameId)) {
      return false;
    }
    this.#persist();
    return true;
  }

  setAutoSync(frameId: string, enabled: boolean): PairedFamilyFrame {
    const frame = this.#frames.get(frameId);
    if (!frame) {
      throw new Error(`Family frame not found: ${frameId}`);
    }
    frame.autoSyncDaily = Boolean(enabled);
    this.#persist();
    return cloneFrame(frame);
  }

  sealMediaForFrames(input: SealMediaForFramesInput): SealedFrameDelivery[] {
    if (!input || typeof input !== 'object') {
      throw new TypeError('sealMediaForFrames requires an input object.');
    }

    const itemId = validateCleanText(input.itemId, 'itemId', MAX_ITEM_ID_LENGTH);
    const kind = validateMediaKind(input.kind);
    const caption = validateCleanText(input.caption ?? '', 'caption', MAX_CAPTION_LENGTH, true);
    const mimeType = validateMimeType(input.mimeType);
    const approvedBy = validateCleanText(input.approvedBy, 'approvedBy', MAX_APPROVED_BY_LENGTH);

    if (!(input.bytes instanceof Uint8Array)) {
      throw new TypeError('bytes must be a Uint8Array or Buffer.');
    }
    if (input.bytes.byteLength === 0) {
      throw new RangeError('Media bytes must not be empty.');
    }
    if (input.bytes.byteLength > this.#maxMediaBytes) {
      throw new RangeError(
        `Media size (${input.bytes.byteLength} bytes) exceeds maximum allowed size (${this.#maxMediaBytes} bytes).`,
      );
    }

    const targetFrames: PairedFamilyFrame[] = [];
    if (input.targetFrameIds !== undefined) {
      if (!Array.isArray(input.targetFrameIds)) {
        throw new TypeError('targetFrameIds must be an array of frame IDs.');
      }
      const seen = new Set<string>();
      for (const frameId of input.targetFrameIds) {
        if (typeof frameId !== 'string' || !frameId.trim()) {
          throw new TypeError('Each targetFrameId must be a non-empty string.');
        }
        if (seen.has(frameId)) continue;
        seen.add(frameId);
        const frame = this.#frames.get(frameId);
        if (!frame) {
          throw new Error(`Target family frame is not paired or was revoked: ${frameId}`);
        }
        targetFrames.push(frame);
      }
    } else {
      for (const frame of this.#frames.values()) {
        if (frame.autoSyncDaily) {
          targetFrames.push(frame);
        }
      }
    }

    if (targetFrames.length === 0) {
      return [];
    }

    const createdAt = new Date(this.#now()).toISOString();
    const payload: FrameMediaPayload = {
      itemId,
      kind,
      caption,
      mimeType,
      dataBase64: Buffer.from(
        input.bytes.buffer,
        input.bytes.byteOffset,
        input.bytes.byteLength,
      ).toString('base64'),
      createdAt,
    };
    const serializedPayload = JSON.stringify(payload);

    const deliveries: SealedFrameDelivery[] = [];
    const deliveredFrameIds: string[] = [];

    for (const frame of targetFrames) {
      const envelope = frame.mlKem768PublicKey
        ? sealHybridTransportEnvelope(
            serializedPayload,
            frame.x25519PublicKey,
            frame.mlKem768PublicKey,
          )
        : sealTransportEnvelope(serializedPayload, frame.x25519PublicKey);
      deliveries.push({
        deliveryId: `del_${randomUUID()}`,
        frameId: frame.id,
        itemId,
        envelope,
        createdAt,
      });
      deliveredFrameIds.push(frame.id);
    }

    for (const frame of targetFrames) {
      frame.lastSyncedAt = createdAt;
      frame.itemCount += 1;
    }

    this.#items.push({
      id: itemId,
      kind,
      caption,
      mimeType,
      createdAt,
      approvedBy,
      frameIds: deliveredFrameIds,
    });
    if (this.#items.length > MAX_STORED_ITEMS) {
      this.#items.splice(0, this.#items.length - MAX_STORED_ITEMS);
    }

    this.#persist();
    return deliveries;
  }
}
