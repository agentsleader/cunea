import { createHash, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import {
  PINNED_CUNEA_PQC_TRUST_STORE,
  PQ_SIG_ALGORITHM,
  PqVerificationError,
  isPqNativeSupported,
  parsePqSignatureManifest,
  verifyFirmwareSignatureBuffer,
  verifyManifestSignaturesOnly,
} from './firmware-pqc.ts';
import type {
  PqFirmwareSignatureManifest,
  PqTrustStore,
  PqVerificationResult,
} from './firmware-pqc.ts';

export type FirmwareOtaPhase =
  | 'idle'
  | 'checking'
  | 'downloading'
  | 'verifying'
  | 'uploading'
  | 'rebooting'
  | 'up_to_date'
  | 'error';

export type CameraOtaInfo = {
  supported: boolean;
  board: string | null;
  version: string | null;
  upstreamCommit: string | null;
  otaReady: boolean;
};

export type FirmwareSignatureStatusValue =
  | 'pq-verified'
  | 'pq-present'
  | 'unsigned'
  | 'invalid';

export type FirmwareSignatureStatus = {
  required: boolean;
  status: FirmwareSignatureStatusValue;
  algorithm: typeof PQ_SIG_ALGORITHM;
  keyId?: string;
  label?: string;
  ed25519Valid?: boolean;
  mlDsa65Valid?: boolean;
  error?: string;
};

export type FirmwareReleaseInfo = {
  board: string;
  currentVersion: string | null;
  latestVersion: string;
  updateAvailable: boolean;
  assetName: string;
  assetUrl: string;
  sha256Url: string | null;
  signatureUrl: string | null;
  signatureManifest?: PqFirmwareSignatureManifest | null;
  signature: FirmwareSignatureStatus;
  assetSizeBytes: number;
  releaseUrl: string;
  publishedAt: string | null;
  notes: string | null;
};

export type FirmwareOtaJobState = {
  cameraId: string;
  phase: FirmwareOtaPhase;
  progressPct: number;
  message: string;
  error: string | null;
  cameraInfo: CameraOtaInfo | null;
  latestRelease: FirmwareReleaseInfo | null;
  signature: FirmwareSignatureStatus | null;
  startedAt: string | null;
  updatedAt: string;
};

export type FirmwareOtaStatus = FirmwareOtaJobState;

export type OtaFetch = typeof fetch;

export type VerifyFirmwareImageBounds = {
  minBytes?: number;
  maxBytes?: number;
};

export type VerifyFirmwareImageResult = {
  sha256: string;
  bytes: number;
};

export type CheckLatestFirmwareReleaseOptions = {
  repo?: string;
  apiBaseUrl?: string;
  fetchImpl?: OtaFetch;
  trustStore?: PqTrustStore;
  requirePqSignature?: boolean;
};

export type PushCameraOtaUpdateOptions = {
  origin: string;
  apiKey: string;
  board: string;
  firmwareBytes: Uint8Array;
  expectedSha256: string;
  assetName?: string;
  minBytes?: number;
  maxBytes?: number;
  fetchImpl?: OtaFetch;
  signatureManifest?: PqFirmwareSignatureManifest | null;
  trustStore?: PqTrustStore;
  minVersion?: string | null;
  requirePqSignature?: boolean;
  allowUnsigned?: boolean;
};

export type PushCameraOtaUpdateResult = {
  accepted: true;
  status: string;
  board: string;
  sha256: string;
  bytes: number;
  signature: FirmwareSignatureStatus;
};

export type CheckCameraOtaOptions = {
  cameraId: string;
  origin: string;
  apiKey?: string;
  fallbackBoard?: string | null;
  repo?: string;
  apiBaseUrl?: string;
  fetchImpl?: OtaFetch;
  trustStore?: PqTrustStore;
  requirePqSignature?: boolean;
};

export type InstallFirmwareOtaOptions = {
  cameraId: string;
  origin: string;
  apiKey: string;
  fallbackBoard?: string | null;
  repo?: string;
  apiBaseUrl?: string;
  minBytes?: number;
  maxBytes?: number;
  fetchImpl?: OtaFetch;
  trustStore?: PqTrustStore;
  requirePqSignature?: boolean;
  allowUnsigned?: boolean;
};

export type FirmwareOtaManagerOptions = {
  now?: () => Date;
  onStateChange?: (state: FirmwareOtaJobState) => void;
};

export const DEFAULT_FIRMWARE_REPO = 'agentsleader/cunea';
export const DEFAULT_GITHUB_API_BASE_URL = 'https://api.github.com';
export const DEFAULT_MIN_FIRMWARE_BYTES = 1 * 1024 * 1024;
export const DEFAULT_MAX_FIRMWARE_BYTES = 16 * 1024 * 1024;

const MAX_CHECKSUM_FILE_BYTES = 64 * 1024;
const MAX_SIGNATURE_FILE_BYTES = 64 * 1024;
const MAX_URL_LENGTH = 2_048;
const MAX_REDIRECTS = 5;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const BOARD_RE = /^[a-z0-9][a-z0-9._-]{1,95}$/i;
const REPO_RE = /^[a-z0-9_.-]{1,100}\/[a-z0-9_.-]{1,100}$/i;
const SEMVER_RE = /^[vV]?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;
const NUMERIC_ID_RE = /^\d+$/;
const CONTROL_OR_WHITESPACE_RE = /[\u0000-\u0020\u007f]/;

const BLOCKED_INTERNAL_TLDS = new Set([
  'internal',
  'localhost',
  'localdomain',
  'arpa',
  'local',
  'lan',
  'home',
]);

const BLOCKED_METADATA_HOSTS = new Set([
  'metadata',
  'metadata.goog',
  'instance-data',
]);

const UNSUPPORTED_CAMERA_INFO: CameraOtaInfo = {
  supported: false,
  board: null,
  version: null,
  upstreamCommit: null,
  otaReady: false,
};

type ParsedSemver = {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
};

function parseSemver(raw: string): ParsedSemver {
  if (typeof raw !== 'string') {
    throw new TypeError('Version must be a string.');
  }
  const trimmed = raw.trim();
  const match = SEMVER_RE.exec(trimmed);
  if (!match) {
    throw new Error(`Invalid semantic version: "${raw}".`);
  }
  const major = Number.parseInt(match[1], 10);
  const minor = match[2] !== undefined ? Number.parseInt(match[2], 10) : 0;
  const patch = match[3] !== undefined ? Number.parseInt(match[3], 10) : 0;
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    throw new Error(`Semantic version component out of range: "${raw}".`);
  }
  const prerelease = match[4] ? match[4].split('.') : [];
  if (prerelease.some((id) => id.length === 0)) {
    throw new Error(`Invalid pre-release identifier in version: "${raw}".`);
  }
  return { major, minor, patch, prerelease };
}

/**
 * Compares two semantic version strings, tolerating an optional leading `v`
 * and comparing pre-release identifiers according to SemVer 2.0.0.
 * Returns -1 if `a < b`, 0 if `a === b`, or 1 if `a > b`.
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);

  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;

  const aHasPre = pa.prerelease.length > 0;
  const bHasPre = pb.prerelease.length > 0;
  if (!aHasPre && !bHasPre) return 0;
  if (aHasPre && !bHasPre) return -1;
  if (!aHasPre && bHasPre) return 1;

  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    const idA = pa.prerelease[i];
    const idB = pb.prerelease[i];
    if (idA === undefined) return -1;
    if (idB === undefined) return 1;
    if (idA === idB) continue;

    const numA = NUMERIC_ID_RE.test(idA);
    const numB = NUMERIC_ID_RE.test(idB);
    if (numA && numB) {
      const nA = Number.parseInt(idA, 10);
      const nB = Number.parseInt(idB, 10);
      if (nA !== nB) return nA < nB ? -1 : 1;
      continue;
    }
    if (numA && !numB) return -1;
    if (!numA && numB) return 1;
    return idA < idB ? -1 : 1;
  }

  return 0;
}

function normalizeFilenameForMatch(name: string): string {
  const stripped = name.trim().replace(/^\*/, '').replace(/^\.\//, '');
  const lastSlash = stripped.lastIndexOf('/');
  return lastSlash >= 0 ? stripped.slice(lastSlash + 1) : stripped;
}

/**
 * Parses standard `sha256sum` output (`<64hex>  <filename>`, `<64hex> *<filename>`,
 * or a single bare `<64hex>` digest) and validates strict 64-hex format.
 */
export function parseSha256File(text: string, expectedFilename?: string): string {
  if (typeof text !== 'string') {
    throw new TypeError('SHA-256 file contents must be a string.');
  }

  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));

  if (lines.length === 0) {
    throw new Error('SHA-256 checksum file is empty.');
  }

  const entries: Array<{ hash: string; filename: string | null }> = [];
  for (const line of lines) {
    const match = /^([0-9a-fA-F]{64})(?:\s+\*?(\S+))?$/.exec(line);
    if (!match) {
      throw new Error(`Invalid SHA-256 checksum line: "${line.slice(0, 80)}".`);
    }
    entries.push({
      hash: match[1].toLowerCase(),
      filename: match[2] ?? null,
    });
  }

  if (expectedFilename !== undefined) {
    const target = expectedFilename.trim();
    if (!target) {
      throw new Error('Expected filename must not be empty.');
    }
    const targetBase = normalizeFilenameForMatch(target);

    if (entries.length === 1 && entries[0].filename === null) {
      return entries[0].hash;
    }

    const matched = entries.filter((entry) => {
      if (entry.filename === null) return false;
      return entry.filename === target || normalizeFilenameForMatch(entry.filename) === targetBase;
    });

    if (matched.length === 0) {
      throw new Error(`SHA-256 entry for "${target}" was not found.`);
    }
    const firstHash = matched[0].hash;
    if (matched.some((entry) => entry.hash !== firstHash)) {
      throw new Error(`Conflicting SHA-256 entries found for "${target}".`);
    }
    return firstHash;
  }

  if (entries.length > 1) {
    throw new Error('Multiple SHA-256 entries found; specify expectedFilename.');
  }
  return entries[0].hash;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function validateBoardName(board: string): string {
  if (typeof board !== 'string') {
    throw new TypeError('Board identifier must be a string.');
  }
  const trimmed = board.trim();
  if (!BOARD_RE.test(trimmed)) {
    throw new Error(`Invalid board identifier: "${board}".`);
  }
  return trimmed;
}

/**
 * Verifies a firmware image locally before flashing: enforces size bounds,
 * strict board matching against `assetName` when supplied, and constant-time
 * SHA-256 verification.
 */
export function verifyFirmwareImage(
  bytes: Uint8Array,
  expectedSha256: string,
  expectedBoard: string,
  assetName?: string,
  bounds?: VerifyFirmwareImageBounds,
): VerifyFirmwareImageResult {
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError('Firmware image must be a Uint8Array.');
  }

  const board = validateBoardName(expectedBoard);

  if (typeof expectedSha256 !== 'string' || !SHA256_HEX_RE.test(expectedSha256.trim())) {
    throw new Error('Expected SHA-256 must be a 64-character hexadecimal string.');
  }
  const normalizedExpected = expectedSha256.trim().toLowerCase();

  const minBytes = bounds?.minBytes ?? DEFAULT_MIN_FIRMWARE_BYTES;
  const maxBytes = bounds?.maxBytes ?? DEFAULT_MAX_FIRMWARE_BYTES;
  if (!Number.isSafeInteger(minBytes) || minBytes < 1) {
    throw new Error('Firmware minBytes bound must be a positive safe integer.');
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < minBytes) {
    throw new Error('Firmware maxBytes bound must be >= minBytes.');
  }

  if (bytes.byteLength < minBytes) {
    throw new Error(
      `Firmware image too small (${bytes.byteLength} bytes; minimum ${minBytes} bytes).`,
    );
  }
  if (bytes.byteLength > maxBytes) {
    throw new Error(
      `Firmware image too large (${bytes.byteLength} bytes; maximum ${maxBytes} bytes).`,
    );
  }

  if (assetName !== undefined) {
    if (typeof assetName !== 'string' || !assetName.trim()) {
      throw new Error('Firmware asset name must be a non-empty string.');
    }
    const trimmedAsset = assetName.trim();
    if (trimmedAsset.includes('/') || trimmedAsset.includes('\\') || trimmedAsset.includes('..')) {
      throw new Error(`Invalid firmware asset name: "${assetName}".`);
    }
    const boardPattern = new RegExp(
      `^cunea-slim-${escapeRegExp(board)}(?:-[vV]?\\d+\\.\\d+\\.\\d+[0-9A-Za-z.-]*)?\\.bin$`,
    );
    if (!boardPattern.test(trimmedAsset)) {
      throw new Error(
        `Firmware asset "${trimmedAsset}" does not match expected board "${board}".`,
      );
    }
  }

  const actualSha256 = createHash('sha256').update(bytes).digest('hex');
  const actualBuf = Buffer.from(actualSha256, 'utf8');
  const expectedBuf = Buffer.from(normalizedExpected, 'utf8');
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    throw new Error(
      `Firmware SHA-256 mismatch: expected ${normalizedExpected}, got ${actualSha256}.`,
    );
  }

  return {
    sha256: actualSha256,
    bytes: bytes.byteLength,
  };
}

function isBlockedIpv4(address: string): boolean {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 169 && b === 254) return true; // Link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  return false;
}

function parseIpv6Hextets(rawAddress: string): number[] | null {
  const address = rawAddress.toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (!address || isIP(address) !== 6) return null;

  let normalized = address;
  const ipv4Tail = /:(\d+\.\d+\.\d+\.\d+)$/.exec(normalized);
  if (ipv4Tail) {
    const octets = ipv4Tail[1].split('.').map(Number);
    if (octets.length !== 4 || octets.some((o) => o < 0 || o > 255)) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = normalized.slice(0, normalized.length - ipv4Tail[1].length) + hi + ':' + lo;
  }

  const halves = normalized.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;

  const parts = [...left, ...Array<string>(missing).fill('0'), ...right];
  if (parts.length !== 8) return null;
  const hextets: number[] = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    hextets.push(Number.parseInt(part, 16));
  }
  return hextets;
}

function isBlockedIpv6(address: string): boolean {
  const hextets = parseIpv6Hextets(address);
  if (!hextets) return true;
  const [h0, h1, h2, h3, h4, h5, h6, h7] = hextets;

  // Unspecified and loopback addresses
  if (hextets.every((h) => h === 0)) return true;
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0 && h6 === 0 && h7 === 1) {
    return true;
  }

  // IPv4-mapped (0xffff) and NAT64 (0x0064:0xff9b) prefixes
  const isV4Mapped = h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff;
  const isNat64 = h0 === 0x0064 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0;
  if (isV4Mapped || isNat64) {
    const mappedV4 = `${(h6 >> 8) & 0xff}.${h6 & 0xff}.${(h7 >> 8) & 0xff}.${h7 & 0xff}`;
    return isBlockedIpv4(mappedV4);
  }

  // Unique local (0xfc00/7), link-local (0xfe80/10), site-local (0xfec0/10), multicast (0xff00/8)
  if ((h0 & 0xfe00) === 0xfc00) return true;
  if ((h0 & 0xffc0) === 0xfe80) return true;
  if ((h0 & 0xffc0) === 0xfec0) return true;
  if ((h0 & 0xff00) === 0xff00) return true;
  // Documentation range (0x2001:0x0db8/32)
  if (h0 === 0x2001 && h1 === 0x0db8) return true;
  return false;
}

function hasEmbeddedCredentials(raw: string, parsed: URL): boolean {
  if (parsed.username !== '' || parsed.password !== '') return true;
  const schemeEnd = raw.indexOf('://');
  if (schemeEnd === -1) return true;
  const rest = raw.slice(schemeEnd + 3);
  const authorityEnd = rest.search(/[/?#]/);
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
  return authority.includes('@');
}

function isLoopbackTestHost(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === '[::1]';
}

/**
 * Validates a firmware release API or asset URL against SSRF and protocol downgrade.
 * Enforces `https://` for remote hosts, allows `http://127.0.0.1` / `http://[::1]`
 * strictly for loopback testing, and rejects embedded credentials and private/metadata IPs.
 */
export function validateReleaseAssetUrl(raw: string): string {
  if (typeof raw !== 'string') {
    throw new TypeError('Release asset URL must be a string.');
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH || CONTROL_OR_WHITESPACE_RE.test(trimmed)) {
    throw new Error('Release asset URL is empty, malformed, or too long.');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid release asset URL: "${trimmed}".`);
  }

  if (hasEmbeddedCredentials(trimmed, parsed)) {
    throw new Error('Release asset URL must not contain embedded credentials.');
  }

  const hostname = parsed.hostname.toLowerCase();
  const isLoopback = isLoopbackTestHost(hostname);

  if (parsed.protocol === 'http:') {
    if (!isLoopback) {
      throw new Error('Release asset URL must use https:// for non-loopback hosts.');
    }
    return parsed.toString();
  }

  if (parsed.protocol !== 'https:') {
    throw new Error(`Unsupported release asset URL protocol: "${parsed.protocol}".`);
  }

  if (isLoopback) {
    return parsed.toString();
  }

  const bareHost = hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!bareHost) {
    throw new Error('Release asset URL is missing a hostname.');
  }

  const ipFamily = isIP(bareHost);
  if (ipFamily === 4) {
    if (isBlockedIpv4(bareHost)) {
      throw new Error(`Release asset URL host "${bareHost}" is a blocked IPv4 address.`);
    }
    return parsed.toString();
  }
  if (ipFamily === 6) {
    if (isBlockedIpv6(bareHost)) {
      throw new Error(`Release asset URL host "${bareHost}" is a blocked IPv6 address.`);
    }
    return parsed.toString();
  }

  if (BLOCKED_METADATA_HOSTS.has(bareHost)) {
    throw new Error(`Release asset URL host "${bareHost}" is a blocked metadata host.`);
  }

  const labels = bareHost.split('.');
  if (labels.length < 2) {
    throw new Error(`Release asset URL host "${bareHost}" must be a fully qualified domain.`);
  }
  const tld = labels[labels.length - 1];
  if (BLOCKED_INTERNAL_TLDS.has(tld)) {
    throw new Error(`Release asset URL host "${bareHost}" uses a blocked internal TLD.`);
  }

  return parsed.toString();
}

function normalizeCameraOrigin(origin: string): string {
  if (typeof origin !== 'string') {
    throw new TypeError('Camera origin must be a string.');
  }
  const trimmed = origin.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH || CONTROL_OR_WHITESPACE_RE.test(trimmed)) {
    throw new Error('Camera origin is empty or malformed.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid camera origin: "${origin}".`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported camera origin protocol: "${parsed.protocol}".`);
  }
  if (hasEmbeddedCredentials(trimmed, parsed)) {
    throw new Error('Camera origin must not contain embedded credentials.');
  }
  return parsed.origin;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function optionalString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

async function fetchReleaseWithValidatedRedirects(
  rawUrl: string,
  fetchImpl: OtaFetch,
  headers: Record<string, string>,
): Promise<Response> {
  let currentUrl = validateReleaseAssetUrl(rawUrl);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await fetchImpl(currentUrl, {
      method: 'GET',
      headers,
      redirect: 'manual',
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => {});
      if (!location) {
        throw new Error(`Redirect (HTTP ${response.status}) missing Location header.`);
      }
      if (hop === MAX_REDIRECTS) {
        throw new Error('Too many redirects while fetching firmware release resource.');
      }
      const nextUrl = new URL(location, currentUrl).toString();
      currentUrl = validateReleaseAssetUrl(nextUrl);
      continue;
    }

    return response;
  }

  throw new Error('Too many redirects while fetching firmware release resource.');
}

async function readBoundedBytes(
  response: Response,
  maxBytes: number,
  onProgress?: (loaded: number, total: number | null) => void,
): Promise<Uint8Array> {
  const contentLengthRaw = response.headers.get('content-length');
  const parsedLength =
    contentLengthRaw !== null && /^\d+$/.test(contentLengthRaw.trim())
      ? Number.parseInt(contentLengthRaw.trim(), 10)
      : null;
  if (parsedLength !== null && parsedLength > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Download size ${parsedLength} exceeds limit of ${maxBytes} bytes.`);
  }

  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new Error(`Download size ${buf.byteLength} exceeds limit of ${maxBytes} bytes.`);
    }
    onProgress?.(buf.byteLength, parsedLength);
    return buf;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`Download exceeded limit of ${maxBytes} bytes.`);
        }
        chunks.push(value);
        onProgress?.(total, parsedLength);
      }
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/**
 * Queries `GET ${origin}/x/cunea-ota.cgi?info=1` on the camera.
 * Gracefully identifies stock Thingino cameras (404, redirects, or HTML replies)
 * as `{ supported: false, board: null, version: null, upstreamCommit: null, otaReady: false }`.
 */
export async function fetchCameraOtaInfo(
  origin: string,
  apiKey: string,
  fetchImpl: OtaFetch = fetch,
): Promise<CameraOtaInfo> {
  const normalizedOrigin = normalizeCameraOrigin(origin);
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  if (typeof apiKey === 'string' && apiKey.trim().length > 0) {
    headers['X-API-Key'] = apiKey.trim();
  }

  const response = await fetchImpl(`${normalizedOrigin}/x/cunea-ota.cgi?info=1`, {
    method: 'GET',
    headers,
    redirect: 'manual',
  });

  if (
    response.status === 404 ||
    response.status === 405 ||
    response.status === 501 ||
    (response.status >= 300 && response.status < 400)
  ) {
    await response.body?.cancel().catch(() => {});
    return { ...UNSUPPORTED_CAMERA_INFO };
  }

  const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
  const rawBody = await response.text();
  const trimmedBody = rawBody.trim();

  if (contentType.includes('text/html') || trimmedBody.startsWith('<')) {
    return { ...UNSUPPORTED_CAMERA_INFO };
  }

  let parsed: unknown;
  try {
    parsed = trimmedBody.length > 0 ? JSON.parse(trimmedBody) : null;
  } catch {
    if (response.ok) {
      return { ...UNSUPPORTED_CAMERA_INFO };
    }
    throw new Error(`Camera OTA info request failed with HTTP ${response.status}.`);
  }

  if (!response.ok) {
    const detail = isPlainRecord(parsed) ? optionalString(parsed.error) : null;
    throw new Error(
      detail
        ? `Camera OTA info request failed (HTTP ${response.status}): ${detail}`
        : `Camera OTA info request failed with HTTP ${response.status}.`,
    );
  }

  if (!isPlainRecord(parsed)) {
    return { ...UNSUPPORTED_CAMERA_INFO };
  }

  const hasRecognizedField =
    'supported' in parsed ||
    'board' in parsed ||
    'version' in parsed ||
    'firmware_version' in parsed ||
    'firmwareVersion' in parsed ||
    'otaReady' in parsed ||
    'ota_ready' in parsed;

  if (!hasRecognizedField) {
    return { ...UNSUPPORTED_CAMERA_INFO };
  }

  const supported = typeof parsed.supported === 'boolean' ? parsed.supported : true;
  if (!supported) {
    return {
      supported: false,
      board: optionalString(parsed.board),
      version: optionalString(parsed.version ?? parsed.firmwareVersion ?? parsed.firmware_version),
      upstreamCommit: optionalString(parsed.upstreamCommit ?? parsed.upstream_commit),
      otaReady: false,
    };
  }

  const board = optionalString(parsed.board);
  const version = optionalString(
    parsed.version ?? parsed.firmwareVersion ?? parsed.firmware_version,
  );
  const upstreamCommit = optionalString(parsed.upstreamCommit ?? parsed.upstream_commit);
  const otaReady =
    typeof parsed.otaReady === 'boolean'
      ? parsed.otaReady
      : typeof parsed.ota_ready === 'boolean'
        ? parsed.ota_ready
        : Boolean(board);

  return {
    supported: true,
    board,
    version,
    upstreamCommit,
    otaReady,
  };
}

function isUpdateAvailable(latestVersion: string, currentVersion: string | null): boolean {
  if (!currentVersion) return true;
  try {
    return compareSemver(latestVersion, currentVersion) > 0;
  } catch {
    return latestVersion.replace(/^v/i, '') !== currentVersion.replace(/^v/i, '');
  }
}

function buildVerifiedSignatureStatus(
  result: PqVerificationResult,
  required: boolean,
): FirmwareSignatureStatus {
  return {
    required,
    status: 'pq-verified',
    algorithm: PQ_SIG_ALGORITHM,
    keyId: result.keyId,
    label: result.label,
    ed25519Valid: result.ed25519Valid,
    mlDsa65Valid: result.mlDsa65Valid,
  };
}

function buildErrorSignatureStatus(
  error: unknown,
  required: boolean,
  fallbackKeyId?: string,
): FirmwareSignatureStatus {
  const message = errorMessage(error);
  if (error instanceof PqVerificationError) {
    return {
      required,
      status: error.code === 'SIGNATURE_REQUIRED' ? 'unsigned' : 'invalid',
      algorithm: PQ_SIG_ALGORITHM,
      ...(error.keyId ?? fallbackKeyId ? { keyId: error.keyId ?? fallbackKeyId } : {}),
      ...(error.label ? { label: error.label } : {}),
      ...(error.ed25519Valid !== undefined ? { ed25519Valid: error.ed25519Valid } : {}),
      ...(error.mlDsa65Valid !== undefined ? { mlDsa65Valid: error.mlDsa65Valid } : {}),
      error: message,
    };
  }
  return {
    required,
    status: 'invalid',
    algorithm: PQ_SIG_ALGORITHM,
    ...(fallbackKeyId ? { keyId: fallbackKeyId } : {}),
    error: message,
  };
}

async function fetchSignatureManifest(
  signatureUrl: string,
  fetchImpl: OtaFetch,
): Promise<PqFirmwareSignatureManifest> {
  const response = await fetchReleaseWithValidatedRedirects(
    signatureUrl,
    fetchImpl,
    { 'User-Agent': 'cunea-monitor-ota' },
  );
  if (!response.ok) {
    throw new PqVerificationError(
      `Failed to download Post-Quantum signature manifest (HTTP ${response.status}).`,
      { code: 'SIGNATURE_DOWNLOAD_FAILED' },
    );
  }
  const bytes = await readBoundedBytes(response, MAX_SIGNATURE_FILE_BYTES);
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  return parsePqSignatureManifest(text);
}

/**
 * Queries GitHub Releases for the newest non-draft release containing
 * `cunea-slim-${board}.bin`, its matching `.sha256` checksum asset, and
 * its `.cuneasig.json` Post-Quantum hybrid signature manifest.
 */
export async function checkLatestFirmwareRelease(
  board: string,
  currentVersion?: string | null,
  opts?: CheckLatestFirmwareReleaseOptions,
): Promise<FirmwareReleaseInfo | null> {
  const validBoard = validateBoardName(board);
  const repo = (opts?.repo ?? DEFAULT_FIRMWARE_REPO).trim();
  if (!REPO_RE.test(repo)) {
    throw new Error(`Invalid GitHub repository slug: "${repo}".`);
  }

  const rawApiBase = (opts?.apiBaseUrl ?? DEFAULT_GITHUB_API_BASE_URL).trim().replace(/\/+$/, '');
  const apiBaseUrl = validateReleaseAssetUrl(rawApiBase).replace(/\/+$/, '');
  const fetchImpl = opts?.fetchImpl ?? fetch;
  const trustStore = opts?.trustStore ?? PINNED_CUNEA_PQC_TRUST_STORE;
  const pqRequired = opts?.requirePqSignature ?? true;

  const url = `${apiBaseUrl}/repos/${repo}/releases?per_page=5`;
  const response = await fetchReleaseWithValidatedRedirects(url, fetchImpl, {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'cunea-monitor-ota',
  });

  if (!response.ok) {
    throw new Error(`Failed to fetch firmware releases (HTTP ${response.status}).`);
  }

  const payload: unknown = await response.json();
  if (!Array.isArray(payload)) {
    throw new Error('Unexpected GitHub releases response format.');
  }

  const targetAssetName = `cunea-slim-${validBoard}.bin`;
  const exactShaName = `${targetAssetName}.sha256`;
  const exactSigName = `${targetAssetName}.cuneasig.json`;
  const normalizedCurrent = optionalString(currentVersion);

  for (const item of payload) {
    if (!isPlainRecord(item)) continue;
    if (item.draft === true) continue;

    const assets = Array.isArray(item.assets) ? item.assets.filter(isPlainRecord) : [];
    const binAsset = assets.find((asset) => asset.name === targetAssetName);
    if (!binAsset) continue;

    const rawAssetUrl = optionalString(binAsset.browser_download_url);
    if (!rawAssetUrl) continue;
    const assetUrl = validateReleaseAssetUrl(rawAssetUrl);

    const shaAsset =
      assets.find((asset) => asset.name === exactShaName) ??
      assets.find(
        (asset) =>
          typeof asset.name === 'string' &&
          (asset.name === 'SHA256SUMS' ||
            asset.name === 'sha256sums.txt' ||
            asset.name === 'checksums.sha256'),
      );

    let sha256Url: string | null = null;
    if (shaAsset) {
      const rawShaUrl = optionalString(shaAsset.browser_download_url);
      if (rawShaUrl) {
        sha256Url = validateReleaseAssetUrl(rawShaUrl);
      }
    }

    const sigAsset = assets.find((asset) => asset.name === exactSigName);
    let signatureUrl: string | null = null;
    if (sigAsset) {
      const rawSigUrl = optionalString(sigAsset.browser_download_url);
      if (rawSigUrl) {
        signatureUrl = validateReleaseAssetUrl(rawSigUrl);
      }
    }

    const latestVersion = optionalString(item.tag_name) ?? optionalString(item.name);
    if (!latestVersion) continue;

    const rawReleaseUrl =
      optionalString(item.html_url) ??
      `https://github.com/${repo}/releases/tag/${encodeURIComponent(latestVersion)}`;
    const releaseUrl = validateReleaseAssetUrl(rawReleaseUrl);

    const assetSizeBytes =
      typeof binAsset.size === 'number' && Number.isFinite(binAsset.size) && binAsset.size >= 0
        ? binAsset.size
        : 0;

    let signatureManifest: PqFirmwareSignatureManifest | null = null;
    let signature: FirmwareSignatureStatus;

    if (!signatureUrl) {
      signature = {
        required: pqRequired,
        status: 'unsigned',
        algorithm: PQ_SIG_ALGORITHM,
        error: `Release ${latestVersion} is missing ${exactSigName}.`,
      };
    } else {
      try {
        signatureManifest = await fetchSignatureManifest(signatureUrl, fetchImpl);
        if (!isPqNativeSupported()) {
          signature = {
            required: pqRequired,
            status: 'pq-present',
            algorithm: PQ_SIG_ALGORITHM,
            keyId: signatureManifest.keyId,
          };
        } else {
          const verifiedManifest = verifyManifestSignaturesOnly({
            manifest: signatureManifest,
            trustStore,
            expectedBoard: validBoard,
            expectedFilename: targetAssetName,
            expectedVersion: latestVersion,
            minVersion: normalizedCurrent ?? undefined,
          });
          signature = buildVerifiedSignatureStatus(verifiedManifest, pqRequired);
        }
      } catch (error) {
        signature = buildErrorSignatureStatus(error, pqRequired, signatureManifest?.keyId);
      }
    }

    return {
      board: validBoard,
      currentVersion: normalizedCurrent,
      latestVersion,
      updateAvailable: isUpdateAvailable(latestVersion, normalizedCurrent),
      assetName: targetAssetName,
      assetUrl,
      sha256Url,
      signatureUrl,
      signatureManifest,
      signature,
      assetSizeBytes,
      releaseUrl,
      publishedAt: optionalString(item.published_at),
      notes: typeof item.body === 'string' ? item.body : null,
    };
  }

  return null;
}

/**
 * Verifies the firmware binary locally (size bounds, board match, SHA-256, and
 * Post-Quantum hybrid Ed25519 + ML-DSA-65 signature unless explicitly allowed unsigned)
 * and streams it via raw POST to `${origin}/x/cunea-ota.cgi?sha256=${sha256}&board=${board}`
 * with `X-API-Key` and forwarded PQ signature headers.
 */
export async function pushCameraOtaUpdate(
  opts: PushCameraOtaUpdateOptions,
): Promise<PushCameraOtaUpdateResult> {
  const normalizedOrigin = normalizeCameraOrigin(opts.origin);
  if (typeof opts.apiKey !== 'string' || opts.apiKey.trim().length === 0) {
    throw new Error('Camera API key is required for OTA upload.');
  }

  const board = validateBoardName(opts.board);
  const pqRequired = opts.allowUnsigned === true ? false : (opts.requirePqSignature ?? true);
  const trustStore = opts.trustStore ?? PINNED_CUNEA_PQC_TRUST_STORE;

  const verified = verifyFirmwareImage(
    opts.firmwareBytes,
    opts.expectedSha256,
    board,
    opts.assetName,
    {
      minBytes: opts.minBytes,
      maxBytes: opts.maxBytes,
    },
  );

  let pqResult: PqVerificationResult | null = null;
  let signatureStatus: FirmwareSignatureStatus;

  if (opts.signatureManifest) {
    pqResult = verifyFirmwareSignatureBuffer({
      buffer: opts.firmwareBytes,
      manifest: opts.signatureManifest,
      trustStore,
      expectedBoard: board,
      expectedFilename: opts.assetName,
      minVersion: opts.minVersion ?? undefined,
    });
    signatureStatus = buildVerifiedSignatureStatus(pqResult, pqRequired);
  } else if (pqRequired) {
    throw new PqVerificationError(
      'Post-Quantum firmware signature manifest (.cuneasig.json) is required before flashing.',
      { code: 'SIGNATURE_REQUIRED' },
    );
  } else {
    signatureStatus = {
      required: false,
      status: 'unsigned',
      algorithm: PQ_SIG_ALGORITHM,
    };
  }

  const fetchImpl = opts.fetchImpl ?? fetch;
  const uploadUrl =
    `${normalizedOrigin}/x/cunea-ota.cgi?sha256=${verified.sha256}&board=${encodeURIComponent(board)}`;

  const body = new Uint8Array(opts.firmwareBytes.byteLength);
  body.set(opts.firmwareBytes);

  const headers: Record<string, string> = {
    'X-API-Key': opts.apiKey.trim(),
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(verified.bytes),
    Accept: 'application/json',
  };

  if (opts.signatureManifest && pqResult) {
    headers['X-Cunea-Sig-Ed25519'] = opts.signatureManifest.signatures.ed25519;
    headers['X-Cunea-Sig-MLDSA65'] = opts.signatureManifest.signatures.mlDsa65;
    headers['X-Cunea-Key-Id'] = pqResult.keyId;
    headers['X-Cunea-Version'] = pqResult.version;
    headers['X-Cunea-Filename'] = pqResult.filename;
  }

  const response = await fetchImpl(uploadUrl, {
    method: 'POST',
    headers,
    body,
    redirect: 'manual',
  });

  const text = await response.text();
  let parsed: Record<string, unknown> | null = null;
  if (text.trim().length > 0) {
    try {
      const value: unknown = JSON.parse(text);
      if (isPlainRecord(value)) parsed = value;
    } catch {
      parsed = null;
    }
  }

  if (response.status !== 200 && response.status !== 202) {
    const detail = parsed ? optionalString(parsed.error) ?? optionalString(parsed.message) : null;
    throw new Error(
      detail
        ? `Camera rejected firmware upload (HTTP ${response.status}): ${detail}`
        : `Camera rejected firmware upload with HTTP ${response.status}.`,
    );
  }

  const status =
    (parsed ? optionalString(parsed.status) : null) ??
    (response.status === 202 ? 'rebooting' : 'accepted');

  return {
    accepted: true,
    status,
    board,
    sha256: verified.sha256,
    bytes: verified.bytes,
    signature: signatureStatus,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class FirmwareOtaManager {
  readonly #states = new Map<string, FirmwareOtaJobState>();
  readonly #activeJobs = new Set<string>();
  readonly #now: () => Date;
  readonly #onStateChange?: (state: FirmwareOtaJobState) => void;

  constructor(opts?: FirmwareOtaManagerOptions) {
    this.#now = opts?.now ?? (() => new Date());
    this.#onStateChange = opts?.onStateChange;
  }

  #nowIso(): string {
    return this.#now().toISOString();
  }

  #cloneState(state: FirmwareOtaJobState): FirmwareOtaJobState {
    return {
      ...state,
      cameraInfo: state.cameraInfo ? { ...state.cameraInfo } : null,
      latestRelease: state.latestRelease
        ? {
            ...state.latestRelease,
            signature: { ...state.latestRelease.signature },
            ...(state.latestRelease.signatureManifest
              ? {
                  signatureManifest: {
                    ...state.latestRelease.signatureManifest,
                    signatures: { ...state.latestRelease.signatureManifest.signatures },
                  },
                }
              : {}),
          }
        : null,
      signature: state.signature ? { ...state.signature } : null,
    };
  }

  #setState(cameraId: string, patch: Partial<FirmwareOtaJobState>): FirmwareOtaJobState {
    const prev = this.#states.get(cameraId) ?? {
      cameraId,
      phase: 'idle' as FirmwareOtaPhase,
      progressPct: 0,
      message: 'Idle',
      error: null,
      cameraInfo: null,
      latestRelease: null,
      signature: null,
      startedAt: null,
      updatedAt: this.#nowIso(),
    };
    const next: FirmwareOtaJobState = {
      ...prev,
      ...patch,
      cameraId,
      updatedAt: this.#nowIso(),
    };
    this.#states.set(cameraId, next);
    const snapshot = this.#cloneState(next);
    this.#onStateChange?.(snapshot);
    return snapshot;
  }

  getState(cameraId: string): FirmwareOtaJobState {
    const existing = this.#states.get(cameraId);
    if (existing) {
      return this.#cloneState(existing);
    }
    return {
      cameraId,
      phase: 'idle',
      progressPct: 0,
      message: 'Idle',
      error: null,
      cameraInfo: null,
      latestRelease: null,
      signature: null,
      startedAt: null,
      updatedAt: this.#nowIso(),
    };
  }

  async checkCamera(opts: CheckCameraOtaOptions): Promise<FirmwareOtaJobState> {
    const { cameraId } = opts;
    if (this.#activeJobs.has(cameraId)) {
      throw new Error(`Firmware OTA operation already in progress for camera "${cameraId}".`);
    }

    this.#activeJobs.add(cameraId);
    const startedAt = this.#nowIso();
    try {
      this.#setState(cameraId, {
        phase: 'checking',
        progressPct: 10,
        message: 'Checking camera firmware capabilities...',
        error: null,
        startedAt,
      });

      const cameraInfo = await fetchCameraOtaInfo(
        opts.origin,
        opts.apiKey ?? '',
        opts.fetchImpl,
      );

      const effectiveBoard = cameraInfo.board ?? optionalString(opts.fallbackBoard);
      if (!cameraInfo.supported) {
        let latestRelease: FirmwareReleaseInfo | null = null;
        if (effectiveBoard) {
          latestRelease = await checkLatestFirmwareRelease(effectiveBoard, null, {
            repo: opts.repo,
            apiBaseUrl: opts.apiBaseUrl,
            fetchImpl: opts.fetchImpl,
            trustStore: opts.trustStore,
            requirePqSignature: opts.requirePqSignature,
          });
        }
        return this.#setState(cameraId, {
          phase: 'idle',
          progressPct: 100,
          message: 'Camera does not support Cunea OTA updates.',
          error: null,
          cameraInfo,
          latestRelease,
          signature: latestRelease?.signature ?? null,
        });
      }

      if (!effectiveBoard) {
        return this.#setState(cameraId, {
          phase: 'error',
          progressPct: 100,
          message: 'Camera did not report a board identifier.',
          error: 'Camera did not report a board identifier.',
          cameraInfo,
          latestRelease: null,
          signature: null,
        });
      }

      this.#setState(cameraId, {
        phase: 'checking',
        progressPct: 50,
        message: `Checking published firmware releases for ${effectiveBoard}...`,
        cameraInfo,
      });

      const latestRelease = await checkLatestFirmwareRelease(
        effectiveBoard,
        cameraInfo.version,
        {
          repo: opts.repo,
          apiBaseUrl: opts.apiBaseUrl,
          fetchImpl: opts.fetchImpl,
          trustStore: opts.trustStore,
          requirePqSignature: opts.requirePqSignature,
        },
      );

      if (!latestRelease) {
        return this.#setState(cameraId, {
          phase: 'idle',
          progressPct: 100,
          message: `No published firmware release found for board ${effectiveBoard}.`,
          error: null,
          cameraInfo,
          latestRelease: null,
          signature: null,
        });
      }

      if (!latestRelease.updateAvailable) {
        return this.#setState(cameraId, {
          phase: 'up_to_date',
          progressPct: 100,
          message: `Firmware is up to date (${cameraInfo.version ?? latestRelease.latestVersion}).`,
          error: null,
          cameraInfo,
          latestRelease,
          signature: latestRelease.signature,
        });
      }

      return this.#setState(cameraId, {
        phase: 'idle',
        progressPct: 100,
        message: `Firmware update ${latestRelease.latestVersion} is available.`,
        error: null,
        cameraInfo,
        latestRelease,
        signature: latestRelease.signature,
      });
    } catch (error) {
      const msg = errorMessage(error);
      return this.#setState(cameraId, {
        phase: 'error',
        message: `Firmware update check failed: ${msg}`,
        error: msg,
      });
    } finally {
      this.#activeJobs.delete(cameraId);
    }
  }

  async installUpdate(opts: InstallFirmwareOtaOptions): Promise<FirmwareOtaJobState> {
    const { cameraId } = opts;
    if (this.#activeJobs.has(cameraId)) {
      throw new Error(`Firmware OTA operation already in progress for camera "${cameraId}".`);
    }

    this.#activeJobs.add(cameraId);
    const startedAt = this.#nowIso();
    const fetchImpl = opts.fetchImpl ?? fetch;
    const maxBytes = opts.maxBytes ?? DEFAULT_MAX_FIRMWARE_BYTES;
    const pqRequired = opts.allowUnsigned === true ? false : (opts.requirePqSignature ?? true);
    const trustStore = opts.trustStore ?? PINNED_CUNEA_PQC_TRUST_STORE;

    try {
      this.#setState(cameraId, {
        phase: 'checking',
        progressPct: 5,
        message: 'Checking camera OTA readiness...',
        error: null,
        startedAt,
      });

      const cameraInfo = await fetchCameraOtaInfo(opts.origin, opts.apiKey, fetchImpl);
      this.#setState(cameraId, {
        phase: 'checking',
        progressPct: 10,
        message: 'Inspecting camera firmware metadata...',
        cameraInfo,
      });

      if (!cameraInfo.supported) {
        throw new Error('Camera does not support Cunea OTA updates.');
      }
      if (!cameraInfo.otaReady) {
        throw new Error('Camera OTA endpoint is not ready.');
      }

      const board = cameraInfo.board ?? optionalString(opts.fallbackBoard);
      if (!board) {
        throw new Error('Camera did not report a board identifier.');
      }

      this.#setState(cameraId, {
        phase: 'checking',
        progressPct: 15,
        message: `Checking latest firmware release for ${board}...`,
      });

      const latestRelease = await checkLatestFirmwareRelease(board, cameraInfo.version, {
        repo: opts.repo,
        apiBaseUrl: opts.apiBaseUrl,
        fetchImpl,
        trustStore,
        requirePqSignature: pqRequired,
      });

      this.#setState(cameraId, {
        latestRelease,
        signature: latestRelease?.signature ?? null,
      });

      if (!latestRelease) {
        throw new Error(`No published firmware release found for board ${board}.`);
      }

      if (cameraInfo.version) {
        const cmp = compareSemver(latestRelease.latestVersion, cameraInfo.version);
        if (cmp < 0) {
          throw new PqVerificationError(
            `Rollback rejected: release ${latestRelease.latestVersion} is older than installed firmware ${cameraInfo.version}.`,
            {
              code: 'ROLLBACK_REJECTED',
              keyId: latestRelease.signature.keyId,
              label: latestRelease.signature.label,
            },
          );
        }
        if (cmp === 0) {
          return this.#setState(cameraId, {
            phase: 'up_to_date',
            progressPct: 100,
            message: `Camera is already up to date (${cameraInfo.version}).`,
            error: null,
            cameraInfo,
            latestRelease,
            signature: latestRelease.signature,
          });
        }
      } else if (!latestRelease.updateAvailable) {
        return this.#setState(cameraId, {
          phase: 'up_to_date',
          progressPct: 100,
          message: `Camera is already up to date (${latestRelease.latestVersion}).`,
          error: null,
          cameraInfo,
          latestRelease,
          signature: latestRelease.signature,
        });
      }

      let signatureManifest: PqFirmwareSignatureManifest | null = null;
      if (latestRelease.signatureUrl) {
        this.#setState(cameraId, {
          phase: 'downloading',
          progressPct: 20,
          message: `Downloading Post-Quantum signature manifest for ${latestRelease.assetName}...`,
        });

        signatureManifest = await fetchSignatureManifest(latestRelease.signatureUrl, fetchImpl);
        const manifestCheck = verifyManifestSignaturesOnly({
          manifest: signatureManifest,
          trustStore,
          expectedBoard: board,
          expectedFilename: latestRelease.assetName,
          expectedVersion: latestRelease.latestVersion,
          minVersion: cameraInfo.version ?? undefined,
        });
        this.#setState(cameraId, {
          signature: buildVerifiedSignatureStatus(manifestCheck, pqRequired),
        });
      } else if (pqRequired) {
        throw new PqVerificationError(
          `Release ${latestRelease.latestVersion} is missing a Post-Quantum signature manifest (${latestRelease.assetName}.cuneasig.json).`,
          { code: 'SIGNATURE_REQUIRED' },
        );
      }

      let expectedSha256: string;
      if (latestRelease.sha256Url) {
        this.#setState(cameraId, {
          phase: 'downloading',
          progressPct: 25,
          message: `Downloading checksum for ${latestRelease.assetName}...`,
        });

        const shaResponse = await fetchReleaseWithValidatedRedirects(
          latestRelease.sha256Url,
          fetchImpl,
          { 'User-Agent': 'cunea-monitor-ota' },
        );
        if (!shaResponse.ok) {
          throw new Error(`Failed to download SHA-256 checksum (HTTP ${shaResponse.status}).`);
        }
        const shaBytes = await readBoundedBytes(shaResponse, MAX_CHECKSUM_FILE_BYTES);
        const shaText = new TextDecoder('utf-8', { fatal: true }).decode(shaBytes);
        expectedSha256 = parseSha256File(shaText, latestRelease.assetName);

        if (signatureManifest && expectedSha256 !== signatureManifest.sha256.toLowerCase()) {
          throw new PqVerificationError(
            `Checksum mismatch between .sha256 (${expectedSha256}) and Post-Quantum manifest (${signatureManifest.sha256}).`,
            { code: 'SHA256_MISMATCH', keyId: signatureManifest.keyId },
          );
        }
      } else if (signatureManifest) {
        expectedSha256 = signatureManifest.sha256.toLowerCase();
      } else {
        throw new Error(
          `Release ${latestRelease.latestVersion} is missing a SHA-256 checksum asset.`,
        );
      }

      this.#setState(cameraId, {
        phase: 'downloading',
        progressPct: 35,
        message: `Downloading ${latestRelease.assetName} (${latestRelease.latestVersion})...`,
      });

      const binResponse = await fetchReleaseWithValidatedRedirects(
        latestRelease.assetUrl,
        fetchImpl,
        { 'User-Agent': 'cunea-monitor-ota' },
      );
      if (!binResponse.ok) {
        throw new Error(`Failed to download firmware binary (HTTP ${binResponse.status}).`);
      }

      let lastPct = 35;
      const firmwareBytes = await readBoundedBytes(binResponse, maxBytes, (loaded, total) => {
        const expectedTotal = total ?? (latestRelease.assetSizeBytes > 0 ? latestRelease.assetSizeBytes : null);
        if (expectedTotal && expectedTotal > 0) {
          const pct = Math.min(60, 35 + Math.floor((loaded / expectedTotal) * 25));
          if (pct > lastPct) {
            lastPct = pct;
            this.#setState(cameraId, {
              phase: 'downloading',
              progressPct: pct,
              message: `Downloading ${latestRelease.assetName} (${loaded} / ${expectedTotal} bytes)...`,
            });
          }
        }
      });

      this.#setState(cameraId, {
        phase: 'verifying',
        progressPct: 70,
        message: signatureManifest
          ? `Verifying SHA-256 and Post-Quantum hybrid signature (Ed25519 + ML-DSA-65) for ${board}...`
          : `Verifying SHA-256 checksum and board match for ${board}...`,
      });

      const verified = verifyFirmwareImage(
        firmwareBytes,
        expectedSha256,
        board,
        latestRelease.assetName,
        {
          minBytes: opts.minBytes,
          maxBytes: opts.maxBytes,
        },
      );

      let verifiedSignatureStatus: FirmwareSignatureStatus;
      if (signatureManifest) {
        const pqVerified = verifyFirmwareSignatureBuffer({
          buffer: firmwareBytes,
          manifest: signatureManifest,
          trustStore,
          expectedBoard: board,
          expectedFilename: latestRelease.assetName,
          expectedVersion: latestRelease.latestVersion,
          minVersion: cameraInfo.version ?? undefined,
        });
        verifiedSignatureStatus = buildVerifiedSignatureStatus(pqVerified, pqRequired);
        this.#setState(cameraId, { signature: verifiedSignatureStatus });
      } else if (pqRequired) {
        throw new PqVerificationError(
          'Post-Quantum firmware signature manifest (.cuneasig.json) is required before flashing.',
          { code: 'SIGNATURE_REQUIRED' },
        );
      } else {
        verifiedSignatureStatus = {
          required: false,
          status: 'unsigned',
          algorithm: PQ_SIG_ALGORITHM,
        };
      }

      this.#setState(cameraId, {
        phase: 'uploading',
        progressPct: 80,
        message: `Uploading verified firmware (${verified.bytes} bytes) to camera...`,
      });

      const pushResult = await pushCameraOtaUpdate({
        origin: opts.origin,
        apiKey: opts.apiKey,
        board,
        firmwareBytes,
        expectedSha256: verified.sha256,
        assetName: latestRelease.assetName,
        minBytes: opts.minBytes,
        maxBytes: opts.maxBytes,
        fetchImpl,
        signatureManifest,
        trustStore,
        minVersion: cameraInfo.version ?? undefined,
        requirePqSignature: pqRequired,
        allowUnsigned: opts.allowUnsigned,
      });

      return this.#setState(cameraId, {
        phase: 'rebooting',
        progressPct: 100,
        message: `Firmware ${latestRelease.latestVersion} uploaded (${pushResult.status}). Camera is flashing and rebooting.`,
        error: null,
        cameraInfo,
        latestRelease,
        signature: pushResult.signature ?? verifiedSignatureStatus,
      });
    } catch (error) {
      const msg = errorMessage(error);
      const patch: Partial<FirmwareOtaJobState> = {
        phase: 'error',
        message: `Firmware update failed: ${msg}`,
        error: msg,
      };
      if (error instanceof PqVerificationError) {
        patch.signature = buildErrorSignatureStatus(error, pqRequired);
      }
      return this.#setState(cameraId, patch);
    } finally {
      this.#activeJobs.delete(cameraId);
    }
  }
}
