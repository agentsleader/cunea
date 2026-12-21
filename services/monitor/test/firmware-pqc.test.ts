import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ED25519_SIGNATURE_BYTES,
  ML_DSA_65_SIGNATURE_BYTES,
  PINNED_CUNEA_PQC_TRUST_STORE,
  PQ_SIG_ALGORITHM,
  PQ_SIG_SCHEMA,
  PQ_TRUST_STORE_SCHEMA,
  PqVerificationError,
  canonicalFirmwarePayload,
  computePqKeyId,
  generateHybridPqKeypair,
  isPqNativeSupported,
  parsePqSignatureManifest,
  signFirmwareBuffer,
  verifyFirmwareSignatureBuffer,
  verifyManifestSignaturesOnly,
} from '../src/firmware-pqc.ts';
import type { PqFirmwareSignatureManifest, PqTrustStore } from '../src/firmware-pqc.ts';

const BOARD_OS04 = 'wyze_cam4_t41nq_os04d10_atbm6062s';
const BOARD_GC46 = 'wyze_cam4_t41nq_gc4653_atbm6062s';

function makeSyntheticFirmware(sizeBytes: number, seed = 0x5a): Uint8Array {
  const bytes = new Uint8Array(sizeBytes);
  for (let i = 0; i < sizeBytes; i += 1) {
    bytes[i] = (seed + i * 31) & 0xff;
  }
  return bytes;
}

function flipBase64Bit(b64: string, byteIndex = 0, bitMask = 0x01): string {
  const buf = Buffer.from(b64, 'base64');
  buf[byteIndex] ^= bitMask;
  return buf.toString('base64');
}

test('native Post-Quantum ML-DSA-65 + Ed25519 support is available on Node 24+', () => {
  assert.equal(isPqNativeSupported(), true);
});

test('pinned cunea-release-root.pub.json trust store matches embedded store and derived keyId', () => {
  const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
  const diskTrustStore = JSON.parse(
    readFileSync(resolve(repoRoot, 'firmware/keys/cunea-release-root.pub.json'), 'utf8'),
  ) as PqTrustStore;

  assert.equal(PINNED_CUNEA_PQC_TRUST_STORE.schema, PQ_TRUST_STORE_SCHEMA);
  assert.equal(PINNED_CUNEA_PQC_TRUST_STORE.algorithm, PQ_SIG_ALGORITHM);
  assert.deepEqual(PINNED_CUNEA_PQC_TRUST_STORE, diskTrustStore);
  assert.equal(PINNED_CUNEA_PQC_TRUST_STORE.keys.length >= 1, true);

  for (const entry of PINNED_CUNEA_PQC_TRUST_STORE.keys) {
    const derived = computePqKeyId(entry.ed25519PublicKeyPem, entry.mlDsa65PublicKeyPem);
    assert.equal(derived, entry.keyId);
    assert.equal(entry.revoked, false);
  }
  assert.equal(PINNED_CUNEA_PQC_TRUST_STORE.keys[0].keyId, 'cunea-pq-3f5d64479f4cf5a9');
});

test('canonicalFirmwarePayload produces exact domain-separated byte format', () => {
  const sha = 'a'.repeat(64);
  const payload = canonicalFirmwarePayload({
    board: BOARD_OS04,
    version: 'v0.8.0',
    filename: `cunea-slim-${BOARD_OS04}.bin`,
    size: 4096,
    sha256: sha.toUpperCase(),
  });

  assert.equal(
    payload.toString('utf8'),
    [
      'cunea-firmware-v1',
      `board=${BOARD_OS04}`,
      'version=v0.8.0',
      `filename=cunea-slim-${BOARD_OS04}.bin`,
      'size=4096',
      `sha256=${sha}`,
      '',
    ].join('\n'),
  );

  assert.throws(
    () =>
      canonicalFirmwarePayload({
        board: '../bad',
        version: 'v0.8.0',
        filename: 'fw.bin',
        size: 100,
        sha256: sha,
      }),
    /Invalid board token/,
  );
  assert.throws(
    () =>
      canonicalFirmwarePayload({
        board: BOARD_OS04,
        version: 'v0.8.0',
        filename: '../fw.bin',
        size: 100,
        sha256: sha,
      }),
    /Invalid firmware filename/,
  );
});

test('live hybrid Ed25519 + ML-DSA-65 keygen, sign, parse, and verify succeeds', () => {
  const { privateBundle, publicTrustStore } = generateHybridPqKeypair('cunea-test-root-v1');
  const firmware = makeSyntheticFirmware(8192, 0x33);
  const filename = `cunea-slim-${BOARD_OS04}.bin`;

  const manifest = signFirmwareBuffer({
    buffer: firmware,
    board: BOARD_OS04,
    version: 'v0.8.0',
    filename,
    privateBundle,
    gitCommit: 'abc1234',
  });

  assert.equal(manifest.schema, PQ_SIG_SCHEMA);
  assert.equal(manifest.algorithm, PQ_SIG_ALGORITHM);
  assert.equal(Buffer.from(manifest.signatures.ed25519, 'base64').length, ED25519_SIGNATURE_BYTES);
  assert.equal(Buffer.from(manifest.signatures.mlDsa65, 'base64').length, ML_DSA_65_SIGNATURE_BYTES);

  const reparsed = parsePqSignatureManifest(JSON.stringify(manifest));
  assert.deepEqual(reparsed, manifest);

  const manifestOnly = verifyManifestSignaturesOnly({
    manifest: reparsed,
    trustStore: publicTrustStore,
    expectedBoard: BOARD_OS04,
    expectedFilename: filename,
    expectedVersion: '0.8.0',
    minVersion: '0.7.0',
  });
  assert.equal(manifestOnly.verified, true);
  assert.equal(manifestOnly.ed25519Valid, true);
  assert.equal(manifestOnly.mlDsa65Valid, true);

  const fullResult = verifyFirmwareSignatureBuffer({
    buffer: firmware,
    manifest: reparsed,
    trustStore: publicTrustStore,
    expectedBoard: BOARD_OS04,
    expectedFilename: filename,
    minVersion: '0.7.0',
  });
  assert.equal(fullResult.verified, true);
  assert.equal(fullResult.algorithm, PQ_SIG_ALGORITHM);
  assert.equal(fullResult.keyId, privateBundle.keyId);
  assert.equal(fullResult.label, 'cunea-test-root-v1');
  assert.equal(fullResult.ed25519Valid, true);
  assert.equal(fullResult.mlDsa65Valid, true);
  assert.equal(fullResult.size, firmware.byteLength);
});

test('single-bit tamper in .bin payload is rejected', () => {
  const { privateBundle, publicTrustStore } = generateHybridPqKeypair('cunea-test-root-v1');
  const firmware = makeSyntheticFirmware(4096, 0x41);
  const filename = `cunea-slim-${BOARD_OS04}.bin`;
  const manifest = signFirmwareBuffer({
    buffer: firmware,
    board: BOARD_OS04,
    version: 'v0.8.0',
    filename,
    privateBundle,
  });

  const tampered = new Uint8Array(firmware);
  tampered[2048] ^= 0x01;

  assert.throws(
    () =>
      verifyFirmwareSignatureBuffer({
        buffer: tampered,
        manifest,
        trustStore: publicTrustStore,
        expectedBoard: BOARD_OS04,
      }),
    /SHA-256 mismatch/,
  );
});

test('single-bit tamper in Ed25519 signature is rejected', () => {
  const { privateBundle, publicTrustStore } = generateHybridPqKeypair('cunea-test-root-v1');
  const firmware = makeSyntheticFirmware(4096, 0x52);
  const manifest = signFirmwareBuffer({
    buffer: firmware,
    board: BOARD_OS04,
    version: 'v0.8.0',
    filename: `cunea-slim-${BOARD_OS04}.bin`,
    privateBundle,
  });

  const tamperedManifest: PqFirmwareSignatureManifest = {
    ...manifest,
    signatures: {
      ...manifest.signatures,
      ed25519: flipBase64Bit(manifest.signatures.ed25519, 10, 0x01),
    },
  };

  assert.throws(
    () =>
      verifyFirmwareSignatureBuffer({
        buffer: firmware,
        manifest: tamperedManifest,
        trustStore: publicTrustStore,
        expectedBoard: BOARD_OS04,
      }),
    (err: unknown) => {
      assert(err instanceof PqVerificationError);
      assert.match(err.message, /Ed25519 signature verification failed/);
      assert.equal(err.ed25519Valid, false);
      assert.equal(err.mlDsa65Valid, true);
      return true;
    },
  );
});

test('single-bit tamper in ML-DSA-65 signature is rejected', () => {
  const { privateBundle, publicTrustStore } = generateHybridPqKeypair('cunea-test-root-v1');
  const firmware = makeSyntheticFirmware(4096, 0x63);
  const manifest = signFirmwareBuffer({
    buffer: firmware,
    board: BOARD_OS04,
    version: 'v0.8.0',
    filename: `cunea-slim-${BOARD_OS04}.bin`,
    privateBundle,
  });

  const tamperedManifest: PqFirmwareSignatureManifest = {
    ...manifest,
    signatures: {
      ...manifest.signatures,
      mlDsa65: flipBase64Bit(manifest.signatures.mlDsa65, 1024, 0x01),
    },
  };

  assert.throws(
    () =>
      verifyFirmwareSignatureBuffer({
        buffer: firmware,
        manifest: tamperedManifest,
        trustStore: publicTrustStore,
        expectedBoard: BOARD_OS04,
      }),
    (err: unknown) => {
      assert(err instanceof PqVerificationError);
      assert.match(err.message, /ML-DSA-65 signature verification failed/);
      assert.equal(err.ed25519Valid, true);
      assert.equal(err.mlDsa65Valid, false);
      return true;
    },
  );
});

test('board mismatch, rollback, unknown keyId, and revoked key are all rejected', () => {
  const { privateBundle, publicTrustStore } = generateHybridPqKeypair('cunea-test-root-v1');
  const firmware = makeSyntheticFirmware(4096, 0x74);
  const manifest = signFirmwareBuffer({
    buffer: firmware,
    board: BOARD_OS04,
    version: 'v0.7.1',
    filename: `cunea-slim-${BOARD_OS04}.bin`,
    privateBundle,
  });

  // Board mismatch
  assert.throws(
    () =>
      verifyFirmwareSignatureBuffer({
        buffer: firmware,
        manifest,
        trustStore: publicTrustStore,
        expectedBoard: BOARD_GC46,
      }),
    /Board mismatch/,
  );

  // Rollback (older semver than minVersion)
  assert.throws(
    () =>
      verifyFirmwareSignatureBuffer({
        buffer: firmware,
        manifest,
        trustStore: publicTrustStore,
        expectedBoard: BOARD_OS04,
        minVersion: '0.8.0',
      }),
    /Rollback rejected/,
  );

  // Unknown keyId (signed with test key, verified against pinned production root store)
  assert.throws(
    () =>
      verifyFirmwareSignatureBuffer({
        buffer: firmware,
        manifest,
        trustStore: PINNED_CUNEA_PQC_TRUST_STORE,
        expectedBoard: BOARD_OS04,
      }),
    /Unknown signing keyId/,
  );

  // Revoked key
  const revokedStore: PqTrustStore = {
    ...publicTrustStore,
    keys: publicTrustStore.keys.map((k) => ({ ...k, revoked: true })),
  };
  assert.throws(
    () =>
      verifyFirmwareSignatureBuffer({
        buffer: firmware,
        manifest,
        trustStore: revokedStore,
        expectedBoard: BOARD_OS04,
      }),
    /has been revoked/,
  );

  // Corrupted trust store keyId
  const mismatchedKeyStore: PqTrustStore = {
    ...publicTrustStore,
    keys: publicTrustStore.keys.map((k) => ({ ...k, keyId: 'cunea-pq-0000000000000000' })),
  };
  assert.throws(
    () =>
      verifyFirmwareSignatureBuffer({
        buffer: firmware,
        manifest: { ...manifest, keyId: 'cunea-pq-0000000000000000' },
        trustStore: mismatchedKeyStore,
        expectedBoard: BOARD_OS04,
      }),
    /Trust store keyId mismatch/,
  );
});
