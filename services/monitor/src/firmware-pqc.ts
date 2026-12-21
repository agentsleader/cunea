/**
 * Cunea Post-Quantum Hybrid Firmware Signature Verification (cunea-pq-sig/v1)
 *
 * Uses Node.js 24+ native `node:crypto` (OpenSSL 3.5+):
 *   - Classical:    Ed25519
 *   - Post-Quantum: NIST FIPS 204 ML-DSA-65 (Security Level 3)
 *
 * Both signatures are verified over a domain-separated canonical payload
 * binding board, version, filename, byte size, and SHA-256 digest.
 * Zero external npm dependencies.
 */

import crypto from 'node:crypto';
import path from 'node:path';

export const PQ_SIG_SCHEMA = 'cunea-pq-sig/v1' as const;
export const PQ_SIG_ALGORITHM = 'hybrid-ed25519-ml-dsa-65' as const;
export const PQ_TRUST_STORE_SCHEMA = 'cunea-pq-trust-store/v1' as const;
export const PQ_PRIVATE_KEY_SCHEMA = 'cunea-pq-private-key/v1' as const;

export const ED25519_SIGNATURE_BYTES = 64;
export const ML_DSA_65_SIGNATURE_BYTES = 3309;

const BOARD_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const VERSION_RE = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const SEMVER_RE = /^[vV]?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;
const NUMERIC_ID_RE = /^\d+$/;
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

export type PqTrustKey = {
  keyId: string;
  label: string;
  createdAt: string;
  revoked: boolean;
  ed25519PublicKeyPem: string;
  mlDsa65PublicKeyPem: string;
};

export type PqTrustStore = {
  schema: typeof PQ_TRUST_STORE_SCHEMA;
  algorithm: typeof PQ_SIG_ALGORITHM;
  keys: readonly PqTrustKey[];
};

export type PqPrivateKeyBundle = {
  schema: typeof PQ_PRIVATE_KEY_SCHEMA;
  algorithm: typeof PQ_SIG_ALGORITHM;
  keyId: string;
  label: string;
  createdAt: string;
  ed25519: {
    publicKeyPem: string;
    privateKeyPem: string;
  };
  mlDsa65: {
    publicKeyPem: string;
    privateKeyPem: string;
  };
};

export type PqFirmwareSignatureManifest = {
  schema: typeof PQ_SIG_SCHEMA;
  algorithm: typeof PQ_SIG_ALGORITHM;
  keyId: string;
  board: string;
  version: string;
  filename: string;
  size: number;
  sha256: string;
  signedAt: string;
  gitCommit?: string;
  signatures: {
    ed25519: string;
    mlDsa65: string;
  };
};

export type PqVerificationResult = {
  verified: true;
  algorithm: typeof PQ_SIG_ALGORITHM;
  keyId: string;
  label: string;
  board: string;
  version: string;
  filename: string;
  sha256: string;
  size: number;
  ed25519Valid: boolean;
  mlDsa65Valid: boolean;
};

export type CanonicalFirmwarePayloadInput = {
  board: string;
  version: string;
  filename: string;
  size: number;
  sha256: string;
};

export type SignFirmwareBufferInput = {
  buffer: Uint8Array;
  board: string;
  version: string;
  filename: string;
  privateBundle: PqPrivateKeyBundle;
  gitCommit?: string;
};

export type VerifyManifestSignaturesInput = {
  manifest: PqFirmwareSignatureManifest;
  trustStore?: PqTrustStore;
  expectedBoard?: string;
  expectedFilename?: string;
  expectedVersion?: string;
  minVersion?: string;
};

export type VerifyFirmwareSignatureBufferInput = VerifyManifestSignaturesInput & {
  buffer: Uint8Array;
};

export type PqVerificationErrorDetails = {
  code?: string;
  keyId?: string;
  label?: string;
  ed25519Valid?: boolean;
  mlDsa65Valid?: boolean;
};

export class PqVerificationError extends Error {
  readonly code: string;
  readonly keyId?: string;
  readonly label?: string;
  readonly ed25519Valid?: boolean;
  readonly mlDsa65Valid?: boolean;

  constructor(message: string, details?: PqVerificationErrorDetails) {
    super(message);
    this.name = 'PqVerificationError';
    this.code = details?.code ?? 'PQ_VERIFICATION_FAILED';
    this.keyId = details?.keyId;
    this.label = details?.label;
    this.ed25519Valid = details?.ed25519Valid;
    this.mlDsa65Valid = details?.mlDsa65Valid;
  }
}

/**
 * Pinned Cunea release signing root trust store (`firmware/keys/cunea-release-root.pub.json`).
 * Public keys only — private signing keys never reside in the monitor service.
 */
export const PINNED_CUNEA_PQC_TRUST_STORE: PqTrustStore = {
  schema: PQ_TRUST_STORE_SCHEMA,
  algorithm: PQ_SIG_ALGORITHM,
  keys: [
    {
      keyId: 'cunea-pq-3f5d64479f4cf5a9',
      label: 'cunea-release-root-v1',
      createdAt: '2026-12-21T17:17:03.250Z',
      revoked: false,
      ed25519PublicKeyPem:
        '-----BEGIN PUBLIC KEY-----\n' +
        'MCowBQYDK2VwAyEA/T/beMuA+WGIJ+iIT2SdpUlOIfWYidvgTtrmX6RrgkI=\n' +
        '-----END PUBLIC KEY-----\n',
      mlDsa65PublicKeyPem:
        '-----BEGIN PUBLIC KEY-----\n' +
        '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\n' +
        'FnURFzXC\n' +
        '-----END PUBLIC KEY-----\n',
    },
  ],
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

type ParsedSemver = {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
};

function parseSemverStrict(raw: string): ParsedSemver {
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

function compareSemverInternal(a: string, b: string): number {
  const pa = parseSemverStrict(a);
  const pb = parseSemverStrict(b);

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

let cachedPqSupport: boolean | null = null;

/**
 * Checks whether the current Node.js runtime natively supports both Ed25519
 * and NIST FIPS 204 ML-DSA-65 via `node:crypto` (OpenSSL 3.5+).
 */
export function isPqNativeSupported(): boolean {
  if (cachedPqSupport !== null) return cachedPqSupport;
  try {
    const rootKey = PINNED_CUNEA_PQC_TRUST_STORE.keys[0];
    crypto.createPublicKey(rootKey.ed25519PublicKeyPem);
    crypto.createPublicKey(rootKey.mlDsa65PublicKeyPem);
    cachedPqSupport = true;
  } catch {
    cachedPqSupport = false;
  }
  return cachedPqSupport;
}

/**
 * Builds the domain-separated canonical signing payload.
 * Must remain byte-for-byte identical to `firmware/scripts/pqc-sign.mjs`.
 */
export function canonicalFirmwarePayload({
  board,
  version,
  filename,
  size,
  sha256,
}: CanonicalFirmwarePayloadInput): Buffer {
  if (!BOARD_RE.test(String(board ?? ''))) {
    throw new Error(`Invalid board token: ${board}`);
  }
  if (!VERSION_RE.test(String(version ?? ''))) {
    throw new Error(`Invalid firmware version: ${version}`);
  }
  const cleanFilename = path.basename(String(filename ?? ''));
  if (
    !cleanFilename ||
    cleanFilename !== filename ||
    cleanFilename === '.' ||
    cleanFilename === '..' ||
    cleanFilename.includes('\\') ||
    /[\r\n]/.test(cleanFilename)
  ) {
    throw new Error(`Invalid firmware filename: ${filename}`);
  }
  if (!Number.isSafeInteger(size) || size <= 0) {
    throw new Error(`Invalid firmware byte size: ${size}`);
  }
  const normSha = String(sha256 ?? '').trim().toLowerCase();
  if (!SHA256_RE.test(normSha)) {
    throw new Error(`Invalid firmware SHA-256: ${sha256}`);
  }
  return Buffer.from(
    [
      'cunea-firmware-v1',
      `board=${board}`,
      `version=${version}`,
      `filename=${cleanFilename}`,
      `size=${size}`,
      `sha256=${normSha}`,
      '',
    ].join('\n'),
    'utf8',
  );
}

/**
 * Computes the deterministic `cunea-pq-<16hex>` key identifier from the DER SPKI
 * encodings of the Ed25519 and ML-DSA-65 public keys.
 * Must remain byte-for-byte identical to `firmware/scripts/pqc-sign.mjs`.
 */
export function computePqKeyId(ed25519PublicPem: string, mlDsa65PublicPem: string): string {
  const edDer = crypto.createPublicKey(ed25519PublicPem).export({ type: 'spki', format: 'der' });
  const pqDer = crypto.createPublicKey(mlDsa65PublicPem).export({ type: 'spki', format: 'der' });
  const hash = crypto
    .createHash('sha256')
    .update('cunea-pq-keyid-v1\n')
    .update(edDer)
    .update(pqDer)
    .digest('hex');
  return `cunea-pq-${hash.slice(0, 16)}`;
}

/**
 * Generates a fresh hybrid Ed25519 + NIST FIPS 204 ML-DSA-65 keypair and matching
 * public trust store entry (primarily used for key rotation tooling and tests).
 */
export function generateHybridPqKeypair(label = 'cunea-release-root-v1'): {
  privateBundle: PqPrivateKeyBundle;
  publicTrustStore: PqTrustStore;
} {
  const ed = crypto.generateKeyPairSync('ed25519');
  const pq = crypto.generateKeyPairSync('ml-dsa-65');

  const edPubPem = ed.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const edPrivPem = ed.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const pqPubPem = pq.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const pqPrivPem = pq.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

  const keyId = computePqKeyId(edPubPem, pqPubPem);
  const createdAt = new Date().toISOString();

  const privateBundle: PqPrivateKeyBundle = {
    schema: PQ_PRIVATE_KEY_SCHEMA,
    algorithm: PQ_SIG_ALGORITHM,
    keyId,
    label,
    createdAt,
    ed25519: {
      publicKeyPem: edPubPem,
      privateKeyPem: edPrivPem,
    },
    mlDsa65: {
      publicKeyPem: pqPubPem,
      privateKeyPem: pqPrivPem,
    },
  };

  const publicTrustStore: PqTrustStore = {
    schema: PQ_TRUST_STORE_SCHEMA,
    algorithm: PQ_SIG_ALGORITHM,
    keys: [
      {
        keyId,
        label,
        createdAt,
        revoked: false,
        ed25519PublicKeyPem: edPubPem,
        mlDsa65PublicKeyPem: pqPubPem,
      },
    ],
  };

  return { privateBundle, publicTrustStore };
}

/**
 * Signs an in-memory firmware image buffer with both Ed25519 and ML-DSA-65,
 * producing a `cunea-pq-sig/v1` manifest.
 */
export function signFirmwareBuffer({
  buffer,
  board,
  version,
  filename,
  privateBundle,
  gitCommit = '',
}: SignFirmwareBufferInput): PqFirmwareSignatureManifest {
  if (!(buffer instanceof Uint8Array)) {
    throw new TypeError('Firmware buffer must be a Uint8Array.');
  }
  const size = buffer.byteLength;
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  const cleanFilename = path.basename(filename);
  const payload = canonicalFirmwarePayload({ board, version, filename: cleanFilename, size, sha256 });

  const edPriv = crypto.createPrivateKey(privateBundle.ed25519.privateKeyPem);
  const pqPriv = crypto.createPrivateKey(privateBundle.mlDsa65.privateKeyPem);

  const edSig = crypto.sign(null, payload, edPriv).toString('base64');
  const pqSig = crypto.sign(null, payload, pqPriv).toString('base64');

  const keyId = computePqKeyId(
    privateBundle.ed25519.publicKeyPem,
    privateBundle.mlDsa65.publicKeyPem,
  );

  return {
    schema: PQ_SIG_SCHEMA,
    algorithm: PQ_SIG_ALGORITHM,
    keyId,
    board,
    version,
    filename: cleanFilename,
    size,
    sha256,
    signedAt: new Date().toISOString(),
    ...(gitCommit ? { gitCommit } : {}),
    signatures: {
      ed25519: edSig,
      mlDsa65: pqSig,
    },
  };
}

/**
 * Parses and structurally validates a `cunea-pq-sig/v1` JSON string or object.
 */
export function parsePqSignatureManifest(raw: string | unknown): PqFirmwareSignatureManifest {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) {
      throw new PqVerificationError('Post-Quantum signature manifest is empty.', {
        code: 'MANIFEST_EMPTY',
      });
    }
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new PqVerificationError('Post-Quantum signature manifest is not valid JSON.', {
        code: 'MANIFEST_INVALID_JSON',
      });
    }
  }

  if (!isPlainRecord(parsed)) {
    throw new PqVerificationError('Post-Quantum signature manifest must be a JSON object.', {
      code: 'MANIFEST_INVALID',
    });
  }

  const keyId = typeof parsed.keyId === 'string' ? parsed.keyId.trim() : '';

  if (parsed.schema !== PQ_SIG_SCHEMA) {
    throw new PqVerificationError(
      `Unsupported signature schema: ${String(parsed.schema ?? 'missing')}`,
      { code: 'UNSUPPORTED_SCHEMA', keyId: keyId || undefined },
    );
  }
  if (parsed.algorithm !== PQ_SIG_ALGORITHM) {
    throw new PqVerificationError(
      `Unsupported signature algorithm: ${String(parsed.algorithm ?? 'missing')}`,
      { code: 'UNSUPPORTED_ALGORITHM', keyId: keyId || undefined },
    );
  }
  if (!keyId) {
    throw new PqVerificationError('Signature manifest is missing keyId.', {
      code: 'MISSING_KEY_ID',
    });
  }
  if (typeof parsed.board !== 'string' || !BOARD_RE.test(parsed.board)) {
    throw new PqVerificationError(`Invalid board token in signature manifest: ${String(parsed.board ?? '')}`, {
      code: 'INVALID_BOARD',
      keyId,
    });
  }
  if (typeof parsed.version !== 'string' || !VERSION_RE.test(parsed.version)) {
    throw new PqVerificationError(`Invalid firmware version in signature manifest: ${String(parsed.version ?? '')}`, {
      code: 'INVALID_VERSION',
      keyId,
    });
  }
  if (typeof parsed.filename !== 'string' || !parsed.filename) {
    throw new PqVerificationError('Signature manifest is missing filename.', {
      code: 'INVALID_FILENAME',
      keyId,
    });
  }
  if (typeof parsed.size !== 'number' || !Number.isSafeInteger(parsed.size) || parsed.size <= 0) {
    throw new PqVerificationError(`Invalid firmware byte size in signature manifest: ${String(parsed.size)}`, {
      code: 'INVALID_SIZE',
      keyId,
    });
  }
  const sha256 = typeof parsed.sha256 === 'string' ? parsed.sha256.trim().toLowerCase() : '';
  if (!SHA256_RE.test(sha256)) {
    throw new PqVerificationError('Invalid SHA-256 digest in signature manifest.', {
      code: 'INVALID_SHA256',
      keyId,
    });
  }
  const signedAt = typeof parsed.signedAt === 'string' ? parsed.signedAt.trim() : '';
  if (!signedAt) {
    throw new PqVerificationError('Signature manifest is missing signedAt timestamp.', {
      code: 'MISSING_SIGNED_AT',
      keyId,
    });
  }
  if (!isPlainRecord(parsed.signatures)) {
    throw new PqVerificationError('Signature manifest is missing signatures object.', {
      code: 'MISSING_SIGNATURES',
      keyId,
    });
  }
  const ed25519 = typeof parsed.signatures.ed25519 === 'string' ? parsed.signatures.ed25519.trim() : '';
  const mlDsa65 = typeof parsed.signatures.mlDsa65 === 'string' ? parsed.signatures.mlDsa65.trim() : '';
  if (!ed25519 || !mlDsa65) {
    throw new PqVerificationError('Signature manifest must include both ed25519 and mlDsa65 signatures.', {
      code: 'MISSING_SIGNATURE_VALUE',
      keyId,
    });
  }

  const gitCommit =
    typeof parsed.gitCommit === 'string' && parsed.gitCommit.trim().length > 0
      ? parsed.gitCommit.trim()
      : undefined;

  return {
    schema: PQ_SIG_SCHEMA,
    algorithm: PQ_SIG_ALGORITHM,
    keyId,
    board: parsed.board,
    version: parsed.version,
    filename: parsed.filename,
    size: parsed.size,
    sha256,
    signedAt,
    ...(gitCommit ? { gitCommit } : {}),
    signatures: {
      ed25519,
      mlDsa65,
    },
  };
}

function decodeStrictBase64Signature(
  encoded: unknown,
  expectedLength: number,
  algorithmLabel: string,
  details: PqVerificationErrorDetails,
): Buffer {
  if (typeof encoded !== 'string') {
    throw new PqVerificationError(`Invalid ${algorithmLabel} signature encoding.`, {
      ...details,
      code: 'INVALID_SIGNATURE_ENCODING',
    });
  }
  const cleaned = encoded.trim();
  if (cleaned.length === 0 || cleaned.length % 4 !== 0 || !STRICT_BASE64_RE.test(cleaned)) {
    throw new PqVerificationError(`Malformed base64 ${algorithmLabel} signature.`, {
      ...details,
      code: 'INVALID_SIGNATURE_ENCODING',
    });
  }
  const buf = Buffer.from(cleaned, 'base64');
  if (buf.length !== expectedLength) {
    throw new PqVerificationError(`Invalid ${algorithmLabel} signature length: ${buf.length}`, {
      ...details,
      code: 'INVALID_SIGNATURE_LENGTH',
    });
  }
  return buf;
}

/**
 * Cryptographically verifies BOTH Ed25519 and NIST FIPS 204 ML-DSA-65 signatures
 * on a `cunea-pq-sig/v1` manifest against the pinned trust store (plus board,
 * filename, version, and anti-rollback checks) without requiring the full `.bin` bytes.
 */
export function verifyManifestSignaturesOnly({
  manifest,
  trustStore = PINNED_CUNEA_PQC_TRUST_STORE,
  expectedBoard,
  expectedFilename,
  expectedVersion,
  minVersion,
}: VerifyManifestSignaturesInput): PqVerificationResult {
  if (!manifest || manifest.schema !== PQ_SIG_SCHEMA) {
    throw new PqVerificationError(
      `Unsupported signature schema: ${String((manifest as { schema?: unknown } | null)?.schema ?? 'missing')}`,
      { code: 'UNSUPPORTED_SCHEMA' },
    );
  }
  if (manifest.algorithm !== PQ_SIG_ALGORITHM) {
    throw new PqVerificationError(
      `Unsupported signature algorithm: ${String(manifest.algorithm)}`,
      { code: 'UNSUPPORTED_ALGORITHM', keyId: manifest.keyId },
    );
  }
  if (
    !trustStore ||
    trustStore.schema !== PQ_TRUST_STORE_SCHEMA ||
    trustStore.algorithm !== PQ_SIG_ALGORITHM ||
    !Array.isArray(trustStore.keys)
  ) {
    throw new PqVerificationError('Invalid PQ trust store.', {
      code: 'INVALID_TRUST_STORE',
      keyId: manifest.keyId,
    });
  }

  const keyEntry = trustStore.keys.find((k) => k && k.keyId === manifest.keyId);
  if (!keyEntry) {
    throw new PqVerificationError(`Unknown signing keyId: ${manifest.keyId}`, {
      code: 'UNKNOWN_KEY_ID',
      keyId: manifest.keyId,
    });
  }
  if (keyEntry.revoked === true) {
    throw new PqVerificationError(`Signing keyId has been revoked: ${manifest.keyId}`, {
      code: 'REVOKED_KEY_ID',
      keyId: keyEntry.keyId,
      label: keyEntry.label,
    });
  }

  const derivedKeyId = computePqKeyId(keyEntry.ed25519PublicKeyPem, keyEntry.mlDsa65PublicKeyPem);
  if (derivedKeyId !== keyEntry.keyId) {
    throw new PqVerificationError(`Trust store keyId mismatch for ${keyEntry.keyId}`, {
      code: 'TRUST_STORE_KEY_MISMATCH',
      keyId: keyEntry.keyId,
      label: keyEntry.label,
    });
  }

  if (expectedBoard !== undefined && manifest.board !== expectedBoard) {
    throw new PqVerificationError(
      `Board mismatch: manifest is for ${manifest.board}, expected ${expectedBoard}`,
      { code: 'BOARD_MISMATCH', keyId: keyEntry.keyId, label: keyEntry.label },
    );
  }

  if (expectedFilename !== undefined && manifest.filename !== expectedFilename) {
    throw new PqVerificationError(
      `Filename mismatch: manifest is for ${manifest.filename}, expected ${expectedFilename}`,
      { code: 'FILENAME_MISMATCH', keyId: keyEntry.keyId, label: keyEntry.label },
    );
  }

  if (expectedVersion !== undefined) {
    if (compareSemverInternal(manifest.version, expectedVersion) !== 0) {
      throw new PqVerificationError(
        `Version mismatch: manifest is for ${manifest.version}, expected ${expectedVersion}`,
        { code: 'VERSION_MISMATCH', keyId: keyEntry.keyId, label: keyEntry.label },
      );
    }
  }

  if (minVersion !== undefined) {
    if (compareSemverInternal(manifest.version, minVersion) < 0) {
      throw new PqVerificationError(
        `Rollback rejected: firmware ${manifest.version} is older than ${minVersion}`,
        { code: 'ROLLBACK_REJECTED', keyId: keyEntry.keyId, label: keyEntry.label },
      );
    }
  }

  const normalizedSha256 = String(manifest.sha256 ?? '').trim().toLowerCase();
  const payload = canonicalFirmwarePayload({
    board: manifest.board,
    version: manifest.version,
    filename: manifest.filename,
    size: manifest.size,
    sha256: normalizedSha256,
  });

  const keyMeta = { keyId: keyEntry.keyId, label: keyEntry.label };
  const edSigBuf = decodeStrictBase64Signature(
    manifest.signatures?.ed25519,
    ED25519_SIGNATURE_BYTES,
    'Ed25519',
    keyMeta,
  );
  const pqSigBuf = decodeStrictBase64Signature(
    manifest.signatures?.mlDsa65,
    ML_DSA_65_SIGNATURE_BYTES,
    'ML-DSA-65',
    keyMeta,
  );

  const edPub = crypto.createPublicKey(keyEntry.ed25519PublicKeyPem);
  const pqPub = crypto.createPublicKey(keyEntry.mlDsa65PublicKeyPem);

  const ed25519Valid = crypto.verify(null, payload, edPub, edSigBuf);
  const mlDsa65Valid = crypto.verify(null, payload, pqPub, pqSigBuf);

  if (!ed25519Valid) {
    throw new PqVerificationError('Classical Ed25519 signature verification failed.', {
      code: 'ED25519_INVALID',
      keyId: keyEntry.keyId,
      label: keyEntry.label,
      ed25519Valid,
      mlDsa65Valid,
    });
  }
  if (!mlDsa65Valid) {
    throw new PqVerificationError(
      'Post-Quantum NIST FIPS 204 ML-DSA-65 signature verification failed.',
      {
        code: 'ML_DSA_65_INVALID',
        keyId: keyEntry.keyId,
        label: keyEntry.label,
        ed25519Valid,
        mlDsa65Valid,
      },
    );
  }

  return {
    verified: true,
    algorithm: PQ_SIG_ALGORITHM,
    keyId: keyEntry.keyId,
    label: keyEntry.label,
    board: manifest.board,
    version: manifest.version,
    filename: manifest.filename,
    sha256: normalizedSha256,
    size: manifest.size,
    ed25519Valid,
    mlDsa65Valid,
  };
}

/**
 * Verifies a full firmware image buffer against a `cunea-pq-sig/v1` manifest:
 * validates schema, algorithm, trust store key & revocation & derived keyId,
 * board match, anti-rollback version, exact byte length, constant-time SHA-256,
 * exact signature lengths, and BOTH Ed25519 + NIST FIPS 204 ML-DSA-65 signatures.
 */
export function verifyFirmwareSignatureBuffer({
  buffer,
  manifest,
  trustStore = PINNED_CUNEA_PQC_TRUST_STORE,
  expectedBoard,
  expectedFilename,
  expectedVersion,
  minVersion,
}: VerifyFirmwareSignatureBufferInput): PqVerificationResult {
  if (!(buffer instanceof Uint8Array)) {
    throw new TypeError('Firmware buffer must be a Uint8Array.');
  }

  const manifestResult = verifyManifestSignaturesOnly({
    manifest,
    trustStore,
    expectedBoard,
    expectedFilename,
    expectedVersion,
    minVersion,
  });

  if (buffer.byteLength !== manifestResult.size) {
    throw new PqVerificationError(
      `File size mismatch: actual ${buffer.byteLength} bytes, manifest ${manifestResult.size} bytes`,
      {
        code: 'SIZE_MISMATCH',
        keyId: manifestResult.keyId,
        label: manifestResult.label,
        ed25519Valid: manifestResult.ed25519Valid,
        mlDsa65Valid: manifestResult.mlDsa65Valid,
      },
    );
  }

  const actualSha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  const actualBuf = Buffer.from(actualSha256, 'utf8');
  const expectedBuf = Buffer.from(manifestResult.sha256, 'utf8');
  if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    throw new PqVerificationError(
      `SHA-256 mismatch: actual ${actualSha256}, manifest ${manifestResult.sha256}`,
      {
        code: 'SHA256_MISMATCH',
        keyId: manifestResult.keyId,
        label: manifestResult.label,
        ed25519Valid: manifestResult.ed25519Valid,
        mlDsa65Valid: manifestResult.mlDsa65Valid,
      },
    );
  }

  return manifestResult;
}
