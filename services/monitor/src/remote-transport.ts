import { execFile } from 'node:child_process';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  decapsulate,
  diffieHellman,
  encapsulate,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  randomUUID,
  sign,
  verify,
} from 'node:crypto';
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
import { isIPv4 } from 'node:net';
import { homedir, networkInterfaces as osNetworkInterfaces } from 'node:os';
import type { NetworkInterfaceInfo } from 'node:os';
import { dirname, resolve } from 'node:path';
import {
  buildFailoverOrder,
  buildRelayPairingUri,
  DEFAULT_TRANSPORT_ORDER,
  isTransportFlavor,
  normalizeTransportOrder,
  PQ_E2EE_ALGORITHM,
  validateRelayUrl,
} from '../../../packages/shared/src/remote-transport.ts';
import type {
  E2eeEnvelope,
  E2eeEnvelopeV1,
  E2eeEnvelopeV2,
  RelayIceServer,
  RelayInvite,
  RelayPairingScheme,
  RemoteTransportStatus,
  TransportEndpoint,
  TransportFlavor,
} from '../../../packages/shared/src/remote-transport.ts';

export const ML_KEM_768_SPKI_PREFIX = Buffer.from(
  '308204b2300b0609608648016503040402038204a100',
  'hex',
);
export const ML_KEM_768_PUBLIC_KEY_BYTES = 1184;
export const ML_KEM_768_CIPHERTEXT_BYTES = 1088;
export const PQ_E2EE_STANDARD = 'NIST FIPS 203' as const;

export { PQ_E2EE_ALGORITHM };

export interface MlKem768KeyPair {
  publicKey: KeyObject;
  privateKey: KeyObject;
  rawPublicKey: string;
  privateKeyPkcs8: string;
}

export type {
  E2eeEnvelope,
  E2eeEnvelopeV1,
  E2eeEnvelopeV2,
  RelayIceServer,
  RelayInvite,
  RelayPairingScheme,
  RemoteTransportStatus,
  TransportEndpoint,
  TransportFlavor,
};

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const E2EE_INFO = Buffer.from('cunea-e2ee-v1', 'utf8');
const PQ_E2EE_INFO = Buffer.from('cunea-pq-e2ee-v2:x25519-ml-kem-768-aes-256-gcm', 'utf8');
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const ICE_URL_RE = /^(?:stuns?|turns?):[^\s\u0000-\u001f\u007f]+$/i;
const TAILSCALE_TIMEOUT_MS = 2_000;
const DEFAULT_TAILSCALE_CACHE_MS = 10_000;
const DEFAULT_INITIAL_BACKOFF_MS = 1_000;
const DEFAULT_MAX_BACKOFF_MS = 30_000;
const DEFAULT_JITTER_RATIO = 0.25;
const MAX_RELAY_MESSAGE_BYTES = 2 * 1024 * 1024;
const MAX_INVITE_TTL_MINUTES = 1_440;
const WS_OPEN = 1;

export interface NodeIdentityPublic {
  nodeId: string;
  ed25519PublicKey: string;
  x25519PublicKey: string;
  mlKem768PublicKey: string;
  createdAt: string;
}

export interface NodeIdentity extends NodeIdentityPublic {
  ed25519PrivateKey: KeyObject;
  x25519PrivateKey: KeyObject;
  mlKem768PrivateKey: KeyObject;
}

export interface StoredTransportConfig {
  version: 1;
  relayEnabled: boolean;
  relayUrl: string | null;
  iceServers: RelayIceServer[];
  preferredOrder: TransportFlavor[];
}

export interface TransportConfigPatch {
  relayEnabled?: boolean;
  relayUrl?: string | null;
  iceServers?: RelayIceServer[];
  preferredOrder?: TransportFlavor[];
}

export interface TailscaleDetectionResult {
  installed: boolean;
  running: boolean;
  dnsName: string | null;
  ipv4: string | null;
  url: string | null;
}

export interface LanDetectionResult {
  bound: boolean;
  urls: string[];
  endpoints: TransportEndpoint[];
}

export interface RemoteApiRequest {
  reqId: string;
  method: string;
  path: string;
  body?: unknown;
  headers?: Record<string, string>;
  clientId: string;
}

export interface RemoteApiResponse {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
  bodyBase64?: string;
}

export interface RelayWebSocketMessageEvent {
  data: unknown;
}

export interface RelayWebSocket {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open', listener: () => void): void;
  addEventListener(type: 'message', listener: (event: RelayWebSocketMessageEvent) => void): void;
  addEventListener(type: 'close', listener: (event: { code?: number; reason?: string }) => void): void;
  addEventListener(type: 'error', listener: (event: unknown) => void): void;
}

export interface RemoteApiAllowlistRule {
  method: string;
  pattern: RegExp;
}

export interface RemoteTransportManagerOptions {
  dataDir?: string;
  port?: number;
  scheme?: 'http' | 'https';
  lanBound?: boolean;
  networkInterfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
  execTailscale?: () => Promise<string>;
  webSocketFactory?: (url: string) => RelayWebSocket;
  dispatchLocalApi?: (req: RemoteApiRequest) => Promise<RemoteApiResponse> | RemoteApiResponse;
  onSignal?: (clientId: string, payload: unknown, reply: (responsePayload: unknown) => void) => void | Promise<void>;
  extraAllowedRoutes?: readonly RemoteApiAllowlistRule[];
  now?: () => number;
  random?: () => number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  jitterRatio?: number;
  tailscaleCacheMs?: number;
  pairingScheme?: RelayPairingScheme;
}

export interface RemoteTransportManager {
  start(): Promise<void>;
  stop(): Promise<void>;
  getStatus(options?: { refreshTailscale?: boolean }): Promise<RemoteTransportStatus>;
  updateConfig(patch: TransportConfigPatch): Promise<RemoteTransportStatus>;
  createRelayInvite(ttlMinutes?: number): Promise<RelayInvite>;
  revokeAllInvites(): Promise<{ revoked: number }>;
  getFailoverEndpoints(preferred?: readonly TransportFlavor[]): Promise<TransportEndpoint[]>;
  getNodeIdentityPublic(): NodeIdentityPublic;
}

interface StoredNodeIdentityFile {
  version: 1;
  nodeId: string;
  createdAt: string;
  ed25519PublicKey: string;
  ed25519PrivateKeyPkcs8: string;
  x25519PublicKey: string;
  x25519PrivateKeyPkcs8: string;
  mlKem768PublicKey?: string;
  mlKem768PrivateKeyPkcs8?: string;
}

interface ActiveInviteRecord {
  inviteId: string;
  joinSecretHash: string;
  expiresAt: string;
  expiresAtMs: number;
}

const DEFAULT_REMOTE_API_ALLOWLIST: readonly RemoteApiAllowlistRule[] = [
  // Safe read endpoints
  { method: 'GET', pattern: /^\/api\/snapshot$/ },
  { method: 'GET', pattern: /^\/api\/snapshots$/ },
  { method: 'GET', pattern: /^\/api\/snapshots\/[A-Za-z0-9._-]+$/ },
  { method: 'GET', pattern: /^\/api\/alerts\/history$/ },
  { method: 'GET', pattern: /^\/api\/clips$/ },
  { method: 'GET', pattern: /^\/api\/clips\/[A-Za-z0-9._-]+(?:\/media)?$/ },
  { method: 'GET', pattern: /^\/api\/nursery\/(?:sleep-summary|status|climate|dossier|config|soothing|voice-clips)$/ },
  { method: 'GET', pattern: /^\/api\/(?:nodes|packs|automations)$/ },
  { method: 'GET', pattern: /^\/api\/camera\/(?:status|list|frame)$/ },
  { method: 'GET', pattern: /^\/api\/remote\/status$/ },
  // Safe control endpoints
  { method: 'POST', pattern: /^\/api\/(?:pause|resume|stop)$/ },
  { method: 'POST', pattern: /^\/api\/audio\/toggle$/ },
  { method: 'POST', pattern: /^\/api\/snapshots$/ },
  { method: 'POST', pattern: /^\/api\/nursery\/(?:soothing|alerts\/dismiss|checkin|safe-sleep-check)$/ },
  { method: 'POST', pattern: /^\/api\/camera\/(?:ptz|night-vision|ir|audio)$/ },
];

function secureDirectory(directory: string): void {
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const { mode } = fstatSync(fd);
    if (mode & 0o1000) throw new Error('Use a private directory for transport state.');
    if ((mode & 0o777) !== 0o700) fchmodSync(fd, 0o700);
  } finally {
    closeSync(fd);
  }
}

function readPrivateJsonFile(filePath: string): unknown | null {
  try {
    const fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let raw: string;
    try {
      if (!fstatSync(fd).isFile()) throw new Error('Expected a regular file.');
      secureDirectory(dirname(filePath));
      fchmodSync(fd, 0o600);
      raw = readFileSync(fd, 'utf8');
    } finally {
      closeSync(fd);
    }
    return JSON.parse(raw);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function writePrivateJsonFile(filePath: string, value: unknown): void {
  const directory = dirname(filePath);
  const temporary = filePath + '.' + randomUUID() + '.tmp';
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
      /* Preserve the original write error. */
    }
    throw error;
  }
}

function decodeStrictBase64Url(value: unknown, expectedLength?: number): Buffer {
  if (typeof value !== 'string' || !value || !B64URL_RE.test(value)) {
    throw new TypeError('Invalid base64url encoding.');
  }
  const decoded = Buffer.from(value, 'base64url');
  if (decoded.toString('base64url') !== value) {
    throw new TypeError('Non-canonical base64url encoding.');
  }
  if (expectedLength !== undefined && decoded.length !== expectedLength) {
    throw new TypeError(`Expected ${expectedLength} bytes.`);
  }
  return decoded;
}

function extractRawPublicKey(publicKey: KeyObject, prefix: Buffer): Buffer {
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  if (spki.length !== prefix.length + 32 || !spki.subarray(0, prefix.length).equals(prefix)) {
    throw new TypeError('Unexpected SPKI public key encoding.');
  }
  return spki.subarray(prefix.length);
}

function createPublicKeyFromRaw(raw: Buffer, prefix: Buffer): KeyObject {
  if (raw.length !== 32) throw new TypeError('Expected a 32-byte raw public key.');
  return createPublicKey({
    key: Buffer.concat([prefix, raw]),
    format: 'der',
    type: 'spki',
  });
}

function deriveNodeId(ed25519RawPublicKey: Buffer): string {
  return createHash('sha256').update(ed25519RawPublicKey).digest('hex').slice(0, 16);
}

function isAllZero(bytes: Uint8Array): boolean {
  let acc = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    acc |= bytes[i];
  }
  return acc === 0;
}

function importX25519PublicKey(key: string | KeyObject): { keyObject: KeyObject; raw: Buffer } {
  if (typeof key === 'string') {
    const raw = decodeStrictBase64Url(key, 32);
    if (isAllZero(raw)) {
      throw new TypeError('X25519 public key must not be the all-zero key.');
    }
    return { keyObject: createPublicKeyFromRaw(raw, X25519_SPKI_PREFIX), raw };
  }
  if (key.type !== 'public' || key.asymmetricKeyType !== 'x25519') {
    throw new TypeError('Expected an X25519 public key.');
  }
  const raw = extractRawPublicKey(key, X25519_SPKI_PREFIX);
  if (isAllZero(raw)) {
    throw new TypeError('X25519 public key must not be the all-zero key.');
  }
  return { keyObject: key, raw };
}

function importX25519PrivateKey(key: string | KeyObject): KeyObject {
  if (typeof key === 'string') {
    const keyObject = key.includes('BEGIN PRIVATE KEY')
      ? createPrivateKey(key)
      : createPrivateKey({ key: decodeStrictBase64Url(key), format: 'der', type: 'pkcs8' });
    if (keyObject.asymmetricKeyType !== 'x25519') {
      throw new TypeError('Expected an X25519 private key.');
    }
    return keyObject;
  }
  if (key.type !== 'private' || key.asymmetricKeyType !== 'x25519') {
    throw new TypeError('Expected an X25519 private key.');
  }
  return key;
}

function extractRawMlKem768PublicKey(publicKey: KeyObject): Buffer {
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  if (
    spki.length !== ML_KEM_768_SPKI_PREFIX.length + ML_KEM_768_PUBLIC_KEY_BYTES ||
    !spki.subarray(0, ML_KEM_768_SPKI_PREFIX.length).equals(ML_KEM_768_SPKI_PREFIX)
  ) {
    throw new TypeError('Unexpected ML-KEM-768 SPKI public key encoding.');
  }
  return spki.subarray(ML_KEM_768_SPKI_PREFIX.length);
}

function importMlKem768PublicKey(key: string | KeyObject): { keyObject: KeyObject; raw: Buffer } {
  if (typeof key === 'string') {
    const raw = decodeStrictBase64Url(key, ML_KEM_768_PUBLIC_KEY_BYTES);
    const keyObject = createPublicKey({
      key: Buffer.concat([ML_KEM_768_SPKI_PREFIX, raw]),
      format: 'der',
      type: 'spki',
    });
    if (keyObject.asymmetricKeyType !== 'ml-kem-768') {
      throw new TypeError('Expected an ML-KEM-768 public key.');
    }
    return { keyObject, raw };
  }
  if (key.type !== 'public' || key.asymmetricKeyType !== 'ml-kem-768') {
    throw new TypeError('Expected an ML-KEM-768 public key.');
  }
  return { keyObject: key, raw: extractRawMlKem768PublicKey(key) };
}

function importMlKem768PrivateKey(key: string | KeyObject): KeyObject {
  if (typeof key === 'string') {
    const keyObject = key.includes('BEGIN PRIVATE KEY')
      ? createPrivateKey(key)
      : createPrivateKey({ key: decodeStrictBase64Url(key), format: 'der', type: 'pkcs8' });
    if (keyObject.asymmetricKeyType !== 'ml-kem-768') {
      throw new TypeError('Expected an ML-KEM-768 private key.');
    }
    return keyObject;
  }
  if (key.type !== 'private' || key.asymmetricKeyType !== 'ml-kem-768') {
    throw new TypeError('Expected an ML-KEM-768 private key.');
  }
  return key;
}

/**
 * Generates a NIST FIPS 203 ML-KEM-768 keypair using Node.js native `node:crypto`.
 */
export function generateMlKem768KeyPair(): MlKem768KeyPair {
  const pair = generateKeyPairSync('ml-kem-768');
  const rawPub = extractRawMlKem768PublicKey(pair.publicKey);
  const pkcs8Der = pair.privateKey.export({ format: 'der', type: 'pkcs8' });
  return {
    publicKey: pair.publicKey,
    privateKey: pair.privateKey,
    rawPublicKey: rawPub.toString('base64url'),
    privateKeyPkcs8: pkcs8Der.toString('base64url'),
  };
}

function buildEffectiveAad(epk: string, aad?: Uint8Array | string): Buffer {
  const prefix = Buffer.from(`v1:${epk}`, 'utf8');
  if (aad === undefined) return prefix;
  const extra = typeof aad === 'string' ? Buffer.from(aad, 'utf8') : Buffer.from(aad);
  return Buffer.concat([prefix, Buffer.from(':', 'utf8'), extra]);
}

function buildHybridEffectiveAad(
  epk: string,
  pqCtHashHex: string,
  aad?: Uint8Array | string,
): Buffer {
  const prefix = Buffer.from(`v2:${epk}:${pqCtHashHex}`, 'utf8');
  if (aad === undefined) return prefix;
  const extra = typeof aad === 'string' ? Buffer.from(aad, 'utf8') : Buffer.from(aad);
  return Buffer.concat([prefix, Buffer.from(':', 'utf8'), extra]);
}

/**
 * Seals plaintext into a WebCrypto-compatible X25519 + HKDF-SHA256 (`cunea-e2ee-v1`) + AES-256-GCM envelope.
 */
export function sealTransportEnvelope(
  plaintext: Uint8Array | string,
  recipientX25519PublicKey: string | KeyObject,
  aad?: Uint8Array | string,
): E2eeEnvelopeV1 {
  const { keyObject: recipientKey } = importX25519PublicKey(recipientX25519PublicKey);
  const ephemeral = generateKeyPairSync('x25519');
  const epkRaw = extractRawPublicKey(ephemeral.publicKey, X25519_SPKI_PREFIX);
  const epk = epkRaw.toString('base64url');

  let sharedSecret: Buffer | undefined;
  let aesKey: Buffer | undefined;
  try {
    sharedSecret = diffieHellman({
      privateKey: ephemeral.privateKey,
      publicKey: recipientKey,
    });
    if (isAllZero(sharedSecret)) {
      throw new Error('Derived all-zero X25519 shared secret.');
    }
    aesKey = Buffer.from(hkdfSync('sha256', sharedSecret, epkRaw, E2EE_INFO, 32));
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', aesKey, iv);
    cipher.setAAD(buildEffectiveAad(epk, aad));

    const data = typeof plaintext === 'string' ? Buffer.from(plaintext, 'utf8') : Buffer.from(plaintext);
    const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
    const tag = cipher.getAuthTag();
    const ct = Buffer.concat([encrypted, tag]).toString('base64url');

    return {
      v: 1,
      epk,
      iv: iv.toString('base64url'),
      ct,
    };
  } finally {
    sharedSecret?.fill(0);
    aesKey?.fill(0);
  }
}

/**
 * Seals plaintext into a Post-Quantum Hybrid (`X25519 + NIST FIPS 203 ML-KEM-768 + HKDF-SHA256 + AES-256-GCM`)
 * E2EE v2 envelope compatible byte-for-byte with the Cunea viewer hybrid combiner.
 */
export function sealHybridTransportEnvelope(
  plaintext: Uint8Array | string,
  recipientX25519PublicKey: string | KeyObject,
  recipientMlKem768PublicKey: string | KeyObject,
  aad?: Uint8Array | string,
): E2eeEnvelopeV2 {
  const { keyObject: recipientX25519Pub, raw: recipientX25519Raw32 } = importX25519PublicKey(
    recipientX25519PublicKey,
  );
  const { keyObject: recipientMlKem768Pub, raw: recipientMlKem768Raw1184 } = importMlKem768PublicKey(
    recipientMlKem768PublicKey,
  );

  let ssPq: Buffer | undefined;
  let ssClassic: Buffer | undefined;
  let ikm: Buffer | undefined;
  let aesKey: Buffer | undefined;

  try {
    const enc = encapsulate(recipientMlKem768Pub);
    ssPq = Buffer.from(enc.sharedKey);
    const ctPq = Buffer.from(enc.ciphertext);
    if (ssPq.length !== 32 || ctPq.length !== ML_KEM_768_CIPHERTEXT_BYTES) {
      throw new Error('Unexpected ML-KEM-768 encapsulation output length.');
    }

    const ephemeral = generateKeyPairSync('x25519');
    const epkRaw = extractRawPublicKey(ephemeral.publicKey, X25519_SPKI_PREFIX);
    const epk = epkRaw.toString('base64url');
    const pqCt = ctPq.toString('base64url');

    ssClassic = diffieHellman({
      privateKey: ephemeral.privateKey,
      publicKey: recipientX25519Pub,
    });
    if (ssClassic.length !== 32 || isAllZero(ssClassic)) {
      throw new Error('Derived invalid all-zero X25519 shared secret.');
    }

    ikm = Buffer.concat([ssPq, ssClassic]);
    const salt = createHash('sha256')
      .update(ctPq)
      .update(epkRaw)
      .update(recipientX25519Raw32)
      .update(recipientMlKem768Raw1184)
      .digest();
    aesKey = Buffer.from(hkdfSync('sha256', ikm, salt, PQ_E2EE_INFO, 32));

    const pqCtHashHex = createHash('sha256').update(ctPq).digest('hex');
    const effectiveAad = buildHybridEffectiveAad(epk, pqCtHashHex, aad);

    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', aesKey, iv);
    cipher.setAAD(effectiveAad);

    const data = typeof plaintext === 'string' ? Buffer.from(plaintext, 'utf8') : Buffer.from(plaintext);
    const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
    const tag = cipher.getAuthTag();
    const ct = Buffer.concat([encrypted, tag]).toString('base64url');

    return {
      v: 2,
      alg: PQ_E2EE_ALGORITHM,
      epk,
      pqCt,
      iv: iv.toString('base64url'),
      ct,
    };
  } finally {
    ssPq?.fill(0);
    ssClassic?.fill(0);
    ikm?.fill(0);
    aesKey?.fill(0);
  }
}

/**
 * Opens and authenticates a Post-Quantum Hybrid `E2eeEnvelopeV2` using the recipient's X25519 and ML-KEM-768 private keys.
 * Throws on invalid encoding, tampered ciphertext/pqCt/epk/IV, wrong key, or mismatched AAD.
 */
export function openHybridTransportEnvelope(
  envelope: E2eeEnvelopeV2,
  recipientX25519PrivateKey: string | KeyObject,
  recipientMlKem768PrivateKey: string | KeyObject,
  aad?: Uint8Array | string,
): Buffer {
  if (!envelope || typeof envelope !== 'object' || envelope.v !== 2) {
    throw new TypeError('Expected a v2 hybrid PQ E2EE envelope.');
  }
  if (envelope.alg !== PQ_E2EE_ALGORITHM) {
    throw new TypeError('Unsupported hybrid PQ E2EE algorithm.');
  }

  const epkRaw = decodeStrictBase64Url(envelope.epk, 32);
  if (isAllZero(epkRaw)) {
    throw new TypeError('Invalid all-zero ephemeral X25519 public key.');
  }
  const ctPq = decodeStrictBase64Url(envelope.pqCt, ML_KEM_768_CIPHERTEXT_BYTES);
  const iv = decodeStrictBase64Url(envelope.iv, 12);
  const ctWithTag = decodeStrictBase64Url(envelope.ct);
  if (ctWithTag.length < 16) {
    throw new TypeError('Truncated E2EE ciphertext.');
  }

  const recipientX25519Private = importX25519PrivateKey(recipientX25519PrivateKey);
  const recipientMlKem768Private = importMlKem768PrivateKey(recipientMlKem768PrivateKey);
  const recipientX25519Raw32 = extractRawPublicKey(
    createPublicKey(recipientX25519Private),
    X25519_SPKI_PREFIX,
  );
  const recipientMlKem768Raw1184 = extractRawMlKem768PublicKey(
    createPublicKey(recipientMlKem768Private),
  );
  const ephemeralPublic = createPublicKeyFromRaw(epkRaw, X25519_SPKI_PREFIX);

  let ssPq: Buffer | undefined;
  let ssClassic: Buffer | undefined;
  let ikm: Buffer | undefined;
  let aesKey: Buffer | undefined;

  try {
    ssPq = Buffer.from(decapsulate(recipientMlKem768Private, ctPq));
    if (ssPq.length !== 32) {
      throw new Error('Unexpected ML-KEM-768 decapsulation output length.');
    }

    ssClassic = diffieHellman({
      privateKey: recipientX25519Private,
      publicKey: ephemeralPublic,
    });
    if (ssClassic.length !== 32 || isAllZero(ssClassic)) {
      throw new Error('Derived invalid all-zero X25519 shared secret.');
    }

    ikm = Buffer.concat([ssPq, ssClassic]);
    const salt = createHash('sha256')
      .update(ctPq)
      .update(epkRaw)
      .update(recipientX25519Raw32)
      .update(recipientMlKem768Raw1184)
      .digest();
    aesKey = Buffer.from(hkdfSync('sha256', ikm, salt, PQ_E2EE_INFO, 32));

    const pqCtHashHex = createHash('sha256').update(ctPq).digest('hex');
    const effectiveAad = buildHybridEffectiveAad(envelope.epk, pqCtHashHex, aad);

    const ciphertext = ctWithTag.subarray(0, ctWithTag.length - 16);
    const tag = ctWithTag.subarray(ctWithTag.length - 16);
    const decipher = createDecipheriv('aes-256-gcm', aesKey, iv);
    decipher.setAAD(effectiveAad);
    decipher.setAuthTag(tag);

    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } finally {
    ssPq?.fill(0);
    ssClassic?.fill(0);
    ikm?.fill(0);
    aesKey?.fill(0);
  }
}

/**
 * Opens and authenticates an `E2eeEnvelope` (`v: 1` classical X25519 or `v: 2` hybrid X25519 + ML-KEM-768).
 * Throws on invalid encoding, tampered ciphertext, tampered IV, tampered epk/pqCt, missing ML-KEM key for v2, or mismatched AAD.
 */
export function openTransportEnvelope(
  envelope: E2eeEnvelope,
  recipientX25519PrivateKey: string | KeyObject,
  aad?: Uint8Array | string,
  recipientMlKem768PrivateKey?: string | KeyObject,
): Buffer {
  if (!envelope || typeof envelope !== 'object') {
    throw new TypeError('Unsupported E2EE envelope version.');
  }
  if (envelope.v === 2) {
    if (recipientMlKem768PrivateKey === undefined) {
      throw new TypeError('ML-KEM-768 private key is required to open a v2 hybrid PQ E2EE envelope.');
    }
    return openHybridTransportEnvelope(
      envelope as E2eeEnvelopeV2,
      recipientX25519PrivateKey,
      recipientMlKem768PrivateKey,
      aad,
    );
  }
  if (envelope.v !== 1) {
    throw new TypeError('Unsupported E2EE envelope version.');
  }
  const epkRaw = decodeStrictBase64Url(envelope.epk, 32);
  if (isAllZero(epkRaw)) {
    throw new TypeError('Invalid all-zero ephemeral X25519 public key.');
  }
  const iv = decodeStrictBase64Url(envelope.iv, 12);
  const ctWithTag = decodeStrictBase64Url(envelope.ct);
  if (ctWithTag.length < 16) {
    throw new TypeError('Truncated E2EE ciphertext.');
  }

  const recipientPrivate = importX25519PrivateKey(recipientX25519PrivateKey);
  const ephemeralPublic = createPublicKeyFromRaw(epkRaw, X25519_SPKI_PREFIX);

  let sharedSecret: Buffer | undefined;
  let aesKey: Buffer | undefined;
  try {
    sharedSecret = diffieHellman({
      privateKey: recipientPrivate,
      publicKey: ephemeralPublic,
    });
    if (isAllZero(sharedSecret)) {
      throw new Error('Derived all-zero X25519 shared secret.');
    }
    aesKey = Buffer.from(hkdfSync('sha256', sharedSecret, epkRaw, E2EE_INFO, 32));

    const ciphertext = ctWithTag.subarray(0, ctWithTag.length - 16);
    const tag = ctWithTag.subarray(ctWithTag.length - 16);
    const decipher = createDecipheriv('aes-256-gcm', aesKey, iv);
    decipher.setAAD(buildEffectiveAad(envelope.epk, aad));
    decipher.setAuthTag(tag);

    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } finally {
    sharedSecret?.fill(0);
    aesKey?.fill(0);
  }
}

export function buildNodeAuthMessage(nodeId: string, nonce: string): Buffer {
  return Buffer.from(`cunea-relay-register-v1:${nonce}:${nodeId}`, 'utf8');
}

export function verifyNodeAuthSignature(params: {
  nodeId: string;
  ed25519PublicKey: string;
  nonce: string;
  signature: string;
}): boolean {
  try {
    const rawPub = decodeStrictBase64Url(params.ed25519PublicKey, 32);
    if (deriveNodeId(rawPub) !== params.nodeId) return false;
    const pubKey = createPublicKeyFromRaw(rawPub, ED25519_SPKI_PREFIX);
    const sig = decodeStrictBase64Url(params.signature, 64);
    return verify(null, buildNodeAuthMessage(params.nodeId, params.nonce), pubKey, sig);
  } catch {
    return false;
  }
}

export function loadOrCreateNodeIdentity(dataDir: string, now: () => number = Date.now): NodeIdentity {
  const filePath = resolve(dataDir, 'node-identity.json');
  const existing = readPrivateJsonFile(filePath);
  if (existing !== null) {
    if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
      throw new Error('Invalid node identity file.');
    }
    const record = existing as Partial<StoredNodeIdentityFile>;
    if (
      record.version !== 1 ||
      typeof record.nodeId !== 'string' ||
      typeof record.createdAt !== 'string' ||
      !Number.isFinite(Date.parse(record.createdAt)) ||
      typeof record.ed25519PublicKey !== 'string' ||
      typeof record.ed25519PrivateKeyPkcs8 !== 'string' ||
      typeof record.x25519PublicKey !== 'string' ||
      typeof record.x25519PrivateKeyPkcs8 !== 'string'
    ) {
      throw new Error('Corrupt node identity file.');
    }

    const ed25519PrivateKey = createPrivateKey({
      key: decodeStrictBase64Url(record.ed25519PrivateKeyPkcs8),
      format: 'der',
      type: 'pkcs8',
    });
    const x25519PrivateKey = createPrivateKey({
      key: decodeStrictBase64Url(record.x25519PrivateKeyPkcs8),
      format: 'der',
      type: 'pkcs8',
    });
    if (ed25519PrivateKey.asymmetricKeyType !== 'ed25519' || x25519PrivateKey.asymmetricKeyType !== 'x25519') {
      throw new Error('Invalid key types in node identity file.');
    }

    const ed25519RawPub = extractRawPublicKey(createPublicKey(ed25519PrivateKey), ED25519_SPKI_PREFIX);
    const x25519RawPub = extractRawPublicKey(createPublicKey(x25519PrivateKey), X25519_SPKI_PREFIX);
    const expectedNodeId = deriveNodeId(ed25519RawPub);
    if (
      ed25519RawPub.toString('base64url') !== record.ed25519PublicKey ||
      x25519RawPub.toString('base64url') !== record.x25519PublicKey ||
      expectedNodeId !== record.nodeId
    ) {
      throw new Error('Node identity key mismatch.');
    }

    let mlKem768PublicKey: string;
    let mlKem768PrivateKey: KeyObject;
    const hasMlKemPub = record.mlKem768PublicKey !== undefined;
    const hasMlKemPriv = record.mlKem768PrivateKeyPkcs8 !== undefined;

    if (hasMlKemPub && hasMlKemPriv) {
      if (typeof record.mlKem768PublicKey !== 'string' || typeof record.mlKem768PrivateKeyPkcs8 !== 'string') {
        throw new Error('Corrupt node identity file: invalid ML-KEM-768 key fields.');
      }
      mlKem768PrivateKey = importMlKem768PrivateKey(record.mlKem768PrivateKeyPkcs8);
      const mlKem768RawPub = extractRawMlKem768PublicKey(createPublicKey(mlKem768PrivateKey));
      if (mlKem768RawPub.toString('base64url') !== record.mlKem768PublicKey) {
        throw new Error('Node identity ML-KEM-768 key mismatch.');
      }
      mlKem768PublicKey = record.mlKem768PublicKey;
    } else if (!hasMlKemPub && !hasMlKemPriv) {
      // Seamlessly upgrade legacy Ed25519+X25519 identity files with an ML-KEM-768 keypair.
      const mlKem = generateMlKem768KeyPair();
      mlKem768PublicKey = mlKem.rawPublicKey;
      mlKem768PrivateKey = mlKem.privateKey;
      const upgraded: StoredNodeIdentityFile = {
        version: 1,
        nodeId: expectedNodeId,
        createdAt: record.createdAt,
        ed25519PublicKey: record.ed25519PublicKey,
        ed25519PrivateKeyPkcs8: record.ed25519PrivateKeyPkcs8,
        x25519PublicKey: record.x25519PublicKey,
        x25519PrivateKeyPkcs8: record.x25519PrivateKeyPkcs8,
        mlKem768PublicKey,
        mlKem768PrivateKeyPkcs8: mlKem.privateKeyPkcs8,
      };
      writePrivateJsonFile(filePath, upgraded);
    } else {
      throw new Error('Corrupt node identity file: incomplete ML-KEM-768 keypair.');
    }

    return {
      nodeId: expectedNodeId,
      ed25519PublicKey: record.ed25519PublicKey,
      x25519PublicKey: record.x25519PublicKey,
      mlKem768PublicKey,
      createdAt: record.createdAt,
      ed25519PrivateKey,
      x25519PrivateKey,
      mlKem768PrivateKey,
    };
  }

  const ed25519 = generateKeyPairSync('ed25519');
  const x25519 = generateKeyPairSync('x25519');
  const mlKem = generateMlKem768KeyPair();
  const ed25519RawPub = extractRawPublicKey(ed25519.publicKey, ED25519_SPKI_PREFIX);
  const x25519RawPub = extractRawPublicKey(x25519.publicKey, X25519_SPKI_PREFIX);
  const nodeId = deriveNodeId(ed25519RawPub);
  const createdAt = new Date(now()).toISOString();

  const stored: StoredNodeIdentityFile = {
    version: 1,
    nodeId,
    createdAt,
    ed25519PublicKey: ed25519RawPub.toString('base64url'),
    ed25519PrivateKeyPkcs8: ed25519.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url'),
    x25519PublicKey: x25519RawPub.toString('base64url'),
    x25519PrivateKeyPkcs8: x25519.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url'),
    mlKem768PublicKey: mlKem.rawPublicKey,
    mlKem768PrivateKeyPkcs8: mlKem.privateKeyPkcs8,
  };
  writePrivateJsonFile(filePath, stored);

  return {
    nodeId,
    ed25519PublicKey: stored.ed25519PublicKey,
    x25519PublicKey: stored.x25519PublicKey,
    mlKem768PublicKey: mlKem.rawPublicKey,
    createdAt,
    ed25519PrivateKey: ed25519.privateKey,
    x25519PrivateKey: x25519.privateKey,
    mlKem768PrivateKey: mlKem.privateKey,
  };
}

function validateIceServers(input: unknown): RelayIceServer[] {
  if (!Array.isArray(input) || input.length > 16) {
    throw new TypeError('iceServers must be an array of at most 16 entries.');
  }
  return input.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new TypeError('Invalid ICE server entry.');
    }
    const { urls, username, credential } = item as Record<string, unknown>;
    let normalizedUrls: string | string[];
    if (typeof urls === 'string') {
      if (!ICE_URL_RE.test(urls)) throw new TypeError('Invalid ICE server URL.');
      normalizedUrls = urls;
    } else if (Array.isArray(urls) && urls.length > 0 && urls.length <= 8 && urls.every((u) => typeof u === 'string' && ICE_URL_RE.test(u))) {
      normalizedUrls = [...urls];
    } else {
      throw new TypeError('Invalid ICE server URLs.');
    }
    if (username !== undefined && typeof username !== 'string') {
      throw new TypeError('ICE server username must be a string.');
    }
    if (credential !== undefined && typeof credential !== 'string') {
      throw new TypeError('ICE server credential must be a string.');
    }
    return {
      urls: normalizedUrls,
      ...(username !== undefined && { username }),
      ...(credential !== undefined && { credential }),
    };
  });
}

function defaultTransportConfig(): StoredTransportConfig {
  return {
    version: 1,
    relayEnabled: false,
    relayUrl: null,
    iceServers: [],
    preferredOrder: [...DEFAULT_TRANSPORT_ORDER],
  };
}

function loadTransportConfig(dataDir: string): StoredTransportConfig {
  const filePath = resolve(dataDir, 'remote-transport.json');
  const existing = readPrivateJsonFile(filePath);
  if (existing === null) return defaultTransportConfig();
  if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
    throw new Error('Invalid remote transport config file.');
  }
  const raw = existing as Record<string, unknown>;
  if (raw.version !== 1 || typeof raw.relayEnabled !== 'boolean') {
    throw new Error('Invalid remote transport config file.');
  }
  const relayUrl = raw.relayUrl === null || raw.relayUrl === undefined
    ? null
    : typeof raw.relayUrl === 'string'
      ? validateRelayUrl(raw.relayUrl)
      : (() => { throw new Error('Invalid relayUrl in config.'); })();
  const iceServers = raw.iceServers === undefined ? [] : validateIceServers(raw.iceServers);
  const preferredOrder = Array.isArray(raw.preferredOrder) && raw.preferredOrder.every(isTransportFlavor)
    ? normalizeTransportOrder(raw.preferredOrder)
    : [...DEFAULT_TRANSPORT_ORDER];
  return {
    version: 1,
    relayEnabled: raw.relayEnabled,
    relayUrl,
    iceServers,
    preferredOrder,
  };
}

function saveTransportConfig(dataDir: string, config: StoredTransportConfig): void {
  const filePath = resolve(dataDir, 'remote-transport.json');
  writePrivateJsonFile(filePath, config);
}

/**
 * Inspects network interfaces for non-internal IPv4 addresses (excluding loopback, link-local,
 * and Tailscale CGNAT addresses) and formats LAN endpoints.
 */
export function detectLanEndpoints(options: {
  port: number;
  scheme?: 'http' | 'https';
  bound?: boolean;
  interfaces?: NodeJS.Dict<NetworkInterfaceInfo[]>;
}): LanDetectionResult {
  const port = options.port;
  const scheme = options.scheme ?? 'http';
  const bound = options.bound ?? true;
  const interfaces = options.interfaces ?? osNetworkInterfaces();

  const priority = (name: string) => (name === 'en0' ? 0 : name === 'en1' ? 1 : 2);
  const seen = new Set<string>();
  const addresses: string[] = [];

  for (const name of Object.keys(interfaces).sort((a, b) => priority(a) - priority(b) || a.localeCompare(b))) {
    for (const info of interfaces[name] ?? []) {
      if (!info) continue;
      const { internal, family, address } = info;
      if (internal || family !== 'IPv4' || !isIPv4(address)) continue;
      const [first, second] = address.split('.').map(Number);
      // Exclude loopback (127/8), link-local (169.254/16), and Tailscale CGNAT (100.64/10).
      if (first === 127 || (first === 169 && second === 254) || (first === 100 && second >= 64 && second <= 127)) {
        continue;
      }
      if (seen.has(address)) continue;
      seen.add(address);
      addresses.push(address);
    }
  }

  const urls = addresses.map((address) => `${scheme}://${address}:${port}`);
  const endpoints: TransportEndpoint[] = addresses.map((address, index) => ({
    flavor: 'lan',
    url: urls[index],
    label: `Local Network (${address})`,
    available: bound,
    e2ee: false,
    detail: address,
  }));

  return { bound, urls, endpoints };
}

function runDefaultTailscaleStatus(): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      'tailscale',
      ['status', '--json'],
      { timeout: TAILSCALE_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        if (error) {
          rejectPromise(error);
          return;
        }
        resolvePromise(stdout);
      },
    );
  });
}

/**
 * Probes `tailscale status --json` with a 2s timeout and fails gracefully when Tailscale is absent,
 * stopped, logged out, or returns unparseable output.
 */
export async function detectTailscaleStatus(options: {
  port: number;
  scheme?: 'http' | 'https';
  execTailscale?: () => Promise<string>;
}): Promise<TailscaleDetectionResult> {
  const scheme = options.scheme ?? 'http';
  const runner = options.execTailscale ?? runDefaultTailscaleStatus;

  let raw: string;
  try {
    raw = await runner();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return {
      installed: code !== 'ENOENT',
      running: false,
      dnsName: null,
      ipv4: null,
      url: null,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { installed: true, running: false, dnsName: null, ipv4: null, url: null };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { installed: true, running: false, dnsName: null, ipv4: null, url: null };
  }

  const data = parsed as {
    BackendState?: unknown;
    Self?: { DNSName?: unknown; TailscaleIPs?: unknown; Online?: unknown };
  };

  const backendRunning = data.BackendState === 'Running';
  const self = data.Self;
  const rawDns = typeof self?.DNSName === 'string' ? self.DNSName.trim().replace(/\.+$/, '').toLowerCase() : '';
  const dnsName = rawDns.length > 0 ? rawDns : null;

  let ipv4: string | null = null;
  if (Array.isArray(self?.TailscaleIPs)) {
    for (const candidate of self.TailscaleIPs) {
      if (typeof candidate === 'string' && isIPv4(candidate)) {
        ipv4 = candidate;
        break;
      }
    }
  }

  const running = backendRunning && self?.Online !== false && (dnsName !== null || ipv4 !== null);
  const host = dnsName ?? ipv4;
  const url = running && host ? `${scheme}://${host}:${options.port}` : null;

  return {
    installed: true,
    running,
    dnsName,
    ipv4,
    url,
  };
}

/**
 * Enforces a strict read/control allowlist for remote E2EE API requests, blocking SSRF,
 * path traversal, non-API paths, and local-only admin/pairing endpoints.
 */
export function isAllowedRemoteApiRequest(
  method: string,
  rawPath: string,
  extraAllowedRoutes: readonly RemoteApiAllowlistRule[] = [],
): boolean {
  if (typeof method !== 'string' || typeof rawPath !== 'string') return false;
  const upperMethod = method.toUpperCase();
  if (upperMethod !== 'GET' && upperMethod !== 'POST') return false;
  if (rawPath.length === 0 || rawPath.length > 2_048) return false;
  if (!rawPath.startsWith('/api/')) return false;
  if (/[\u0000-\u0020\u007f\\#@]|^\/\/|:\/\//.test(rawPath)) return false;

  const queryIndex = rawPath.indexOf('?');
  const pathname = queryIndex === -1 ? rawPath : rawPath.slice(0, queryIndex);
  if (pathname.includes('//') || /%2e|%2f|%5c|%00/i.test(pathname)) return false;

  const segments = pathname.slice(1).split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..' || !SAFE_SEGMENT_RE.test(segment))) {
    return false;
  }

  for (const rule of DEFAULT_REMOTE_API_ALLOWLIST) {
    if (rule.method === upperMethod && rule.pattern.test(pathname)) return true;
  }
  for (const rule of extraAllowedRoutes) {
    if (rule.method.toUpperCase() === upperMethod && rule.pattern.test(pathname)) return true;
  }
  return false;
}

function decodeWsMessage(data: unknown): string | null {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  }
  return null;
}

function defaultWebSocketFactory(url: string): RelayWebSocket {
  const GlobalWebSocket = globalThis.WebSocket;
  if (typeof GlobalWebSocket !== 'function') {
    throw new Error('Global WebSocket is unavailable in this Node.js runtime.');
  }
  return new GlobalWebSocket(url) as unknown as RelayWebSocket;
}

class BlindRelayClient {
  readonly #identity: NodeIdentity;
  readonly #webSocketFactory: (url: string) => RelayWebSocket;
  readonly #dispatchLocalApi?: (req: RemoteApiRequest) => Promise<RemoteApiResponse> | RemoteApiResponse;
  readonly #onSignal?: (clientId: string, payload: unknown, reply: (responsePayload: unknown) => void) => void | Promise<void>;
  readonly #extraAllowedRoutes: readonly RemoteApiAllowlistRule[];
  readonly #now: () => number;
  readonly #random: () => number;
  readonly #initialBackoffMs: number;
  readonly #maxBackoffMs: number;
  readonly #jitterRatio: number;
  readonly #pairingScheme: RelayPairingScheme;

  #relayUrl: string | null = null;
  #enabled = false;
  #started = false;
  #connected = false;
  #lastError: string | null = null;
  #socket: RelayWebSocket | null = null;
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  #reconnectAttempt = 0;
  #peers = new Set<string>();
  #peerMlKem768Keys = new Map<string, string>();
  #peerCountOverride: number | null = null;
  #invites = new Map<string, ActiveInviteRecord>();

  constructor(options: {
    identity: NodeIdentity;
    webSocketFactory?: (url: string) => RelayWebSocket;
    dispatchLocalApi?: (req: RemoteApiRequest) => Promise<RemoteApiResponse> | RemoteApiResponse;
    onSignal?: (clientId: string, payload: unknown, reply: (responsePayload: unknown) => void) => void | Promise<void>;
    extraAllowedRoutes?: readonly RemoteApiAllowlistRule[];
    now?: () => number;
    random?: () => number;
    initialBackoffMs?: number;
    maxBackoffMs?: number;
    jitterRatio?: number;
    pairingScheme?: RelayPairingScheme;
  }) {
    this.#identity = options.identity;
    this.#webSocketFactory = options.webSocketFactory ?? defaultWebSocketFactory;
    this.#dispatchLocalApi = options.dispatchLocalApi;
    this.#onSignal = options.onSignal;
    this.#extraAllowedRoutes = options.extraAllowedRoutes ?? [];
    this.#now = options.now ?? Date.now;
    this.#random = options.random ?? Math.random;
    this.#initialBackoffMs = options.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS;
    this.#maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
    this.#jitterRatio = options.jitterRatio ?? DEFAULT_JITTER_RATIO;
    this.#pairingScheme = options.pairingScheme ?? 'cunea-relay';
  }

  configure(enabled: boolean, relayUrl: string | null): void {
    const changed = this.#enabled !== enabled || this.#relayUrl !== relayUrl;
    this.#enabled = enabled;
    this.#relayUrl = relayUrl;
    if (!this.#started) return;
    if (!enabled || !relayUrl) {
      this.#disconnect();
      return;
    }
    if (changed || (!this.#socket && !this.#reconnectTimer)) {
      this.#disconnect();
      this.#reconnectAttempt = 0;
      this.#connect();
    }
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;
    if (this.#enabled && this.#relayUrl) {
      this.#reconnectAttempt = 0;
      this.#connect();
    }
  }

  stop(): void {
    this.#started = false;
    this.#disconnect();
  }

  getStatus(): RemoteTransportStatus['relay'] {
    this.#pruneExpiredInvites();
    return {
      enabled: this.#enabled,
      connected: this.#connected,
      relayUrl: this.#relayUrl,
      activePeers: this.#peerCountOverride ?? this.#peers.size,
      activeInvites: this.#invites.size,
      lastError: this.#lastError,
    };
  }

  createRelayInvite(ttlMinutes = 15): RelayInvite {
    if (!Number.isFinite(ttlMinutes) || ttlMinutes < 1 || ttlMinutes > MAX_INVITE_TTL_MINUTES) {
      throw new RangeError(`Invite TTL must be between 1 and ${MAX_INVITE_TTL_MINUTES} minutes.`);
    }
    if (!this.#relayUrl) {
      throw new Error('Configure a relay URL before creating a relay invite.');
    }

    this.#pruneExpiredInvites();
    const inviteId = randomUUID();
    const joinSecret = randomBytes(32).toString('base64url');
    const joinSecretHash = createHash('sha256').update(joinSecret).digest('hex');
    const expiresAtMs = this.#now() + Math.round(ttlMinutes * 60_000);
    const expiresAt = new Date(expiresAtMs).toISOString();

    const record: ActiveInviteRecord = { inviteId, joinSecretHash, expiresAt, expiresAtMs };
    this.#invites.set(inviteId, record);

    if (this.#connected) {
      this.#sendRegisterInvite(record);
    }

    const pairingUri = buildRelayPairingUri({
      scheme: this.#pairingScheme,
      relayUrl: this.#relayUrl,
      nodeId: this.#identity.nodeId,
      nodeX25519PublicKey: this.#identity.x25519PublicKey,
      nodeMlKem768PublicKey: this.#identity.mlKem768PublicKey,
      inviteId,
      joinSecret,
    });

    return {
      inviteId,
      nodeId: this.#identity.nodeId,
      relayUrl: this.#relayUrl,
      nodeX25519PublicKey: this.#identity.x25519PublicKey,
      nodeMlKem768PublicKey: this.#identity.mlKem768PublicKey,
      joinSecret,
      expiresAt,
      pairingUri,
    };
  }

  revokeRelayInvites(): { revoked: number } {
    this.#pruneExpiredInvites();
    const inviteIds = [...this.#invites.keys()];
    const revoked = inviteIds.length;
    this.#invites.clear();
    if (this.#connected) {
      for (const inviteId of inviteIds) {
        this.#sendJson({
          type: 'revoke_invite',
          inviteId,
        });
      }
    }
    return { revoked };
  }

  #pruneExpiredInvites(): void {
    const now = this.#now();
    for (const [inviteId, record] of this.#invites) {
      if (record.expiresAtMs <= now) {
        this.#invites.delete(inviteId);
      }
    }
  }

  #disconnect(): void {
    if (this.#reconnectTimer !== null) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
    const socket = this.#socket;
    this.#socket = null;
    this.#connected = false;
    this.#peers.clear();
    this.#peerMlKem768Keys.clear();
    this.#peerCountOverride = null;
    if (socket) {
      try {
        socket.close(1000, 'closing');
      } catch {
        /* Ignore close errors on teardown. */
      }
    }
  }

  #connect(): void {
    if (!this.#started || !this.#enabled || !this.#relayUrl) return;

    let socket: RelayWebSocket;
    try {
      socket = this.#webSocketFactory(this.#relayUrl);
    } catch (error) {
      this.#lastError = error instanceof Error ? error.message : 'Failed to open relay socket.';
      this.#scheduleReconnect();
      return;
    }

    this.#socket = socket;

    socket.addEventListener('open', () => {
      if (this.#socket !== socket) return;
      this.#lastError = null;
    });

    socket.addEventListener('message', (event) => {
      if (this.#socket !== socket) return;
      const text = decodeWsMessage(event.data);
      if (text === null || Buffer.byteLength(text, 'utf8') > MAX_RELAY_MESSAGE_BYTES) return;
      void this.#handleMessage(text);
    });

    socket.addEventListener('error', () => {
      if (this.#socket !== socket) return;
      this.#lastError = 'Relay WebSocket connection error.';
    });

    socket.addEventListener('close', (event) => {
      if (this.#socket !== socket) return;
      this.#socket = null;
      this.#connected = false;
      this.#peers.clear();
      this.#peerCountOverride = null;
      if (event?.reason) {
        this.#lastError = `Relay closed: ${event.reason}`;
      }
      if (this.#started && this.#enabled && this.#relayUrl) {
        this.#scheduleReconnect();
      }
    });
  }

  #scheduleReconnect(): void {
    if (this.#reconnectTimer !== null || !this.#started || !this.#enabled || !this.#relayUrl) return;
    const baseDelay = Math.min(this.#maxBackoffMs, this.#initialBackoffMs * 2 ** this.#reconnectAttempt);
    this.#reconnectAttempt = Math.min(this.#reconnectAttempt + 1, 16);
    const jitter = (this.#random() * 2 - 1) * this.#jitterRatio * baseDelay;
    const delayMs = Math.max(50, Math.round(baseDelay + jitter));
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      this.#connect();
    }, delayMs);
    this.#reconnectTimer.unref?.();
  }

  #sendJson(payload: unknown): boolean {
    if (!this.#socket || this.#socket.readyState !== WS_OPEN) return false;
    try {
      this.#socket.send(JSON.stringify(payload));
      return true;
    } catch (error) {
      this.#lastError = error instanceof Error ? error.message : 'Failed to send relay frame.';
      return false;
    }
  }

  #sendRegisterInvite(record: ActiveInviteRecord): void {
    this.#sendJson({
      type: 'register_invite',
      inviteId: record.inviteId,
      tokenHash: record.joinSecretHash,
      expiresAt: record.expiresAtMs,
      maxUses: 16,
    });
  }

  async #handleMessage(raw: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const msg = parsed as Record<string, unknown>;

    switch (msg.type) {
      case 'hello': {
        if (typeof msg.nonce !== 'string' || msg.nonce.length === 0 || msg.nonce.length > 512) {
          this.#lastError = 'Invalid relay hello challenge.';
          return;
        }
        const signature = sign(
          null,
          buildNodeAuthMessage(this.#identity.nodeId, msg.nonce),
          this.#identity.ed25519PrivateKey,
        ).toString('base64url');
        this.#sendJson({
          type: 'register_node',
          nodeId: this.#identity.nodeId,
          ed25519PublicKey: this.#identity.ed25519PublicKey,
          x25519PublicKey: this.#identity.x25519PublicKey,
          mlKem768PublicKey: this.#identity.mlKem768PublicKey,
          nonce: msg.nonce,
          signature,
        });
        return;
      }

      case 'registered':
      case 'node_registered': {
        this.#connected = true;
        this.#reconnectAttempt = 0;
        this.#lastError = null;
        this.#pruneExpiredInvites();
        for (const invite of this.#invites.values()) {
          this.#sendRegisterInvite(invite);
        }
        return;
      }

      case 'peer_joined': {
        const peerId = typeof msg.peerId === 'string' && msg.peerId
          ? msg.peerId
          : typeof msg.clientId === 'string' && msg.clientId
            ? msg.clientId
            : null;
        if (peerId) {
          this.#peers.add(peerId);
          this.#peerCountOverride = null;
          const peerPqKey = typeof msg.clientMlKem768PublicKey === 'string'
            ? msg.clientMlKem768PublicKey
            : typeof msg.mlKem768PublicKey === 'string'
              ? msg.mlKem768PublicKey
              : undefined;
          if (peerPqKey) {
            try {
              importMlKem768PublicKey(peerPqKey);
              this.#peerMlKem768Keys.set(peerId, peerPqKey);
            } catch {
              /* Ignore invalid peer ML-KEM-768 key on join metadata. */
            }
          }
        }
        return;
      }

      case 'peer_left': {
        const peerId = typeof msg.peerId === 'string' && msg.peerId
          ? msg.peerId
          : typeof msg.clientId === 'string' && msg.clientId
            ? msg.clientId
            : null;
        if (peerId) {
          this.#peers.delete(peerId);
          this.#peerMlKem768Keys.delete(peerId);
          this.#peerCountOverride = null;
        }
        return;
      }

      case 'peers': {
        if (typeof msg.count === 'number' && Number.isInteger(msg.count) && msg.count >= 0) {
          this.#peerCountOverride = msg.count;
        }
        return;
      }

      case 'ping': {
        this.#sendJson({ type: 'pong', ts: this.#now() });
        return;
      }

      case 'error': {
        if (typeof msg.message === 'string' && msg.message.trim()) {
          this.#lastError = msg.message.trim();
        }
        return;
      }

      case 'signal': {
        const clientId = typeof msg.from === 'string' && msg.from
          ? msg.from
          : typeof msg.clientId === 'string' && msg.clientId
            ? msg.clientId
            : null;
        if (!clientId || !this.#onSignal) return;
        const reply = (responsePayload: unknown, signalType: 'offer' | 'answer' | 'ice' | 'renegotiate' | 'bye' = 'answer') => {
          this.#sendJson({ type: 'signal', to: clientId, signalType, payload: responsePayload });
        };
        try {
          await this.#onSignal(clientId, msg.payload, reply);
        } catch (error) {
          this.#lastError = error instanceof Error ? error.message : 'Signal handler error.';
        }
        return;
      }

      case 'e2ee': {
        await this.#handleE2eeMessage(msg);
        return;
      }

      default:
        return;
    }
  }

  async #handleE2eeMessage(msg: Record<string, unknown>): Promise<void> {
    const clientId = typeof msg.from === 'string' && msg.from
      ? msg.from
      : typeof msg.clientId === 'string' && msg.clientId
        ? msg.clientId
        : null;
    if (!clientId) return;
    if (!msg.envelope || typeof msg.envelope !== 'object' || Array.isArray(msg.envelope)) return;

    const outerClientPub = typeof msg.clientX25519PublicKey === 'string' ? msg.clientX25519PublicKey : undefined;
    const outerClientPqPub = typeof msg.clientMlKem768PublicKey === 'string' ? msg.clientMlKem768PublicKey : undefined;

    let plaintext: Buffer;
    try {
      plaintext = openTransportEnvelope(
        msg.envelope as E2eeEnvelope,
        this.#identity.x25519PrivateKey,
        undefined,
        this.#identity.mlKem768PrivateKey,
      );
    } catch {
      return;
    }

    let requestPayload: unknown;
    try {
      requestPayload = JSON.parse(plaintext.toString('utf8'));
    } catch {
      return;
    }
    if (!requestPayload || typeof requestPayload !== 'object' || Array.isArray(requestPayload)) return;

    const req = requestPayload as Record<string, unknown>;
    const reqId = typeof req.reqId === 'string' && req.reqId.length > 0 && req.reqId.length <= 128 ? req.reqId : null;
    const method = typeof req.method === 'string' ? req.method.toUpperCase() : '';
    const path = typeof req.path === 'string' ? req.path : '';
    const innerClientPub = typeof req.clientX25519PublicKey === 'string' ? req.clientX25519PublicKey : undefined;
    const innerClientPqPub = typeof req.clientMlKem768PublicKey === 'string' ? req.clientMlKem768PublicKey : undefined;

    if (!reqId) return;
    if (outerClientPub && innerClientPub && outerClientPub !== innerClientPub) return;
    if (outerClientPqPub && innerClientPqPub && outerClientPqPub !== innerClientPqPub) return;
    const clientX25519PublicKey = innerClientPub ?? outerClientPub;
    if (!clientX25519PublicKey) return;

    const explicitClientPqPub = innerClientPqPub ?? outerClientPqPub;
    if (explicitClientPqPub !== undefined) {
      try {
        importMlKem768PublicKey(explicitClientPqPub);
      } catch {
        // Reject malformed client ML-KEM-768 key instead of silently downgrading to classical v1.
        return;
      }
      this.#peerMlKem768Keys.set(clientId, explicitClientPqPub);
    }
    const clientMlKem768PublicKey = explicitClientPqPub ?? this.#peerMlKem768Keys.get(clientId);

    const sendEncryptedResponse = (response: {
      reqId: string;
      status: number;
      headers: Record<string, string>;
      body?: unknown;
      bodyBase64?: string;
    }) => {
      try {
        const serialized = JSON.stringify(response);
        const sealed: E2eeEnvelope = clientMlKem768PublicKey
          ? sealHybridTransportEnvelope(serialized, clientX25519PublicKey, clientMlKem768PublicKey)
          : sealTransportEnvelope(serialized, clientX25519PublicKey);
        this.#sendJson({
          type: 'e2ee',
          to: clientId,
          requestId: response.reqId,
          envelope: sealed,
        });
      } catch {
        /* Invalid client public key; drop response safely. */
      }
    };

    if (!isAllowedRemoteApiRequest(method, path, this.#extraAllowedRoutes)) {
      sendEncryptedResponse({
        reqId,
        status: 403,
        headers: { 'content-type': 'application/json' },
        body: { error: 'Remote API path or method is not allowed.' },
      });
      return;
    }

    if (!this.#dispatchLocalApi) {
      sendEncryptedResponse({
        reqId,
        status: 501,
        headers: { 'content-type': 'application/json' },
        body: { error: 'Local API dispatcher is not configured.' },
      });
      return;
    }

    const headers =
      req.headers && typeof req.headers === 'object' && !Array.isArray(req.headers)
        ? Object.fromEntries(
            Object.entries(req.headers as Record<string, unknown>).filter(
              (entry): entry is [string, string] => typeof entry[1] === 'string',
            ),
          )
        : undefined;

    try {
      const apiResponse = await this.#dispatchLocalApi({
        reqId,
        method,
        path,
        body: req.body,
        ...(headers && { headers }),
        clientId,
      });
      sendEncryptedResponse({
        reqId,
        status: apiResponse.status,
        headers: apiResponse.headers ?? { 'content-type': 'application/json' },
        ...(apiResponse.bodyBase64 !== undefined
          ? { bodyBase64: apiResponse.bodyBase64 }
          : { body: apiResponse.body ?? null }),
      });
    } catch {
      sendEncryptedResponse({
        reqId,
        status: 500,
        headers: { 'content-type': 'application/json' },
        body: { error: 'Failed to dispatch remote API request.' },
      });
    }
  }
}

export function createRemoteTransportManager(
  options: RemoteTransportManagerOptions = {},
): RemoteTransportManager {
  const dataDir = resolve(options.dataDir ?? resolve(homedir(), '.cunea'));
  const port = options.port ?? 4310;
  const scheme = options.scheme ?? 'http';
  const lanBound = options.lanBound ?? true;
  const now = options.now ?? Date.now;
  const tailscaleCacheMs = options.tailscaleCacheMs ?? DEFAULT_TAILSCALE_CACHE_MS;

  const identity = loadOrCreateNodeIdentity(dataDir, now);
  let config = loadTransportConfig(dataDir);

  const relayClient = new BlindRelayClient({
    identity,
    webSocketFactory: options.webSocketFactory,
    dispatchLocalApi: options.dispatchLocalApi,
    onSignal: options.onSignal,
    extraAllowedRoutes: options.extraAllowedRoutes,
    now,
    random: options.random,
    initialBackoffMs: options.initialBackoffMs,
    maxBackoffMs: options.maxBackoffMs,
    jitterRatio: options.jitterRatio,
    pairingScheme: options.pairingScheme,
  });
  relayClient.configure(config.relayEnabled, config.relayUrl);

  let tailscaleStatus: TailscaleDetectionResult = {
    installed: false,
    running: false,
    dnsName: null,
    ipv4: null,
    url: null,
  };
  let lastTailscaleProbeAt = -Infinity;

  async function probeTailscale(force = false): Promise<TailscaleDetectionResult> {
    const current = now();
    if (!force && current - lastTailscaleProbeAt < tailscaleCacheMs) {
      return tailscaleStatus;
    }
    tailscaleStatus = await detectTailscaleStatus({
      port,
      scheme,
      execTailscale: options.execTailscale,
    });
    lastTailscaleProbeAt = now();
    return tailscaleStatus;
  }

  async function buildStatus(refreshTailscale = false): Promise<RemoteTransportStatus> {
    const lan = detectLanEndpoints({
      port,
      scheme,
      bound: lanBound,
      interfaces: options.networkInterfaces ? options.networkInterfaces() : undefined,
    });
    const tailscale = await probeTailscale(refreshTailscale);
    const relay = relayClient.getStatus();

    const endpoints: TransportEndpoint[] = [...lan.endpoints];
    if (tailscale.url) {
      endpoints.push({
        flavor: 'tailscale',
        url: tailscale.url,
        label: tailscale.dnsName ? `Tailscale (${tailscale.dnsName})` : `Tailscale (${tailscale.ipv4})`,
        available: tailscale.running,
        e2ee: true,
        ...(tailscale.ipv4 && { detail: tailscale.ipv4 }),
      });
    }
    if (relay.relayUrl) {
      endpoints.push({
        flavor: 'relay',
        url: relay.relayUrl,
        label: 'Blind E2EE Relay',
        available: relay.enabled && relay.connected,
        e2ee: true,
        detail: identity.nodeId,
      });
    }

    const orderedAvailable = buildFailoverOrder(endpoints, config.preferredOrder);
    const activeFlavors: TransportFlavor[] = [];
    for (const endpoint of orderedAvailable) {
      if (!activeFlavors.includes(endpoint.flavor)) {
        activeFlavors.push(endpoint.flavor);
      }
    }

    return {
      nodeId: identity.nodeId,
      nodeX25519PublicKey: identity.x25519PublicKey,
      nodeMlKem768PublicKey: identity.mlKem768PublicKey,
      pqE2ee: {
        enabled: true,
        algorithm: PQ_E2EE_ALGORITHM,
        standard: PQ_E2EE_STANDARD,
      },
      activeFlavors,
      preferredOrder: [...config.preferredOrder],
      endpoints,
      tailscale: { ...tailscale },
      relay,
      lan: {
        bound: lan.bound,
        urls: [...lan.urls],
      },
    };
  }

  return {
    async start(): Promise<void> {
      await probeTailscale(true);
      relayClient.start();
    },

    async stop(): Promise<void> {
      relayClient.stop();
    },

    async getStatus(statusOptions?: { refreshTailscale?: boolean }): Promise<RemoteTransportStatus> {
      return buildStatus(statusOptions?.refreshTailscale ?? false);
    },

    async updateConfig(patch: TransportConfigPatch): Promise<RemoteTransportStatus> {
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        throw new TypeError('Invalid transport config update.');
      }

      const next: StoredTransportConfig = {
        version: 1,
        relayEnabled: patch.relayEnabled !== undefined ? Boolean(patch.relayEnabled) : config.relayEnabled,
        relayUrl:
          patch.relayUrl === undefined
            ? config.relayUrl
            : patch.relayUrl === null || patch.relayUrl === ''
              ? null
              : validateRelayUrl(patch.relayUrl),
        iceServers: patch.iceServers !== undefined ? validateIceServers(patch.iceServers) : config.iceServers,
        preferredOrder:
          patch.preferredOrder !== undefined
            ? (() => {
                if (!Array.isArray(patch.preferredOrder) || !patch.preferredOrder.every(isTransportFlavor)) {
                  throw new TypeError('preferredOrder must contain valid transport flavors.');
                }
                return normalizeTransportOrder(patch.preferredOrder);
              })()
            : config.preferredOrder,
      };

      saveTransportConfig(dataDir, next);
      config = next;
      relayClient.configure(config.relayEnabled, config.relayUrl);
      return buildStatus(false);
    },

    async createRelayInvite(ttlMinutes = 15): Promise<RelayInvite> {
      return relayClient.createRelayInvite(ttlMinutes);
    },

    async revokeAllInvites(): Promise<{ revoked: number }> {
      return relayClient.revokeRelayInvites();
    },

    async getFailoverEndpoints(preferred?: readonly TransportFlavor[]): Promise<TransportEndpoint[]> {
      const status = await buildStatus(false);
      return buildFailoverOrder(status.endpoints, preferred ?? config.preferredOrder);
    },

    getNodeIdentityPublic(): NodeIdentityPublic {
      return {
        nodeId: identity.nodeId,
        ed25519PublicKey: identity.ed25519PublicKey,
        x25519PublicKey: identity.x25519PublicKey,
        mlKem768PublicKey: identity.mlKem768PublicKey,
        createdAt: identity.createdAt,
      };
    },
  };
}
