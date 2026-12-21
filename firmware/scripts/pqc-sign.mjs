#!/usr/bin/env node
/**
 * Cunea Post-Quantum Hybrid Firmware Signer & Verifier (cunea-pq-sig/v1)
 *
 * Uses Node.js 24+ native node:crypto (OpenSSL 3.5+):
 *   - Classical:     Ed25519
 *   - Post-Quantum:  NIST FIPS 204 ML-DSA-65 (Security Level 3)
 *
 * BOTH signatures are required and verified over a domain-separated canonical
 * payload binding board, version, filename, byte size, and SHA-256 digest so
 * neither a classical nor a quantum adversary can tamper with, cross-board-swap,
 * or downgrade a Cunea Slim-Thingino firmware image.
 *
 * Zero external npm dependencies.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const PQ_SIG_SCHEMA = 'cunea-pq-sig/v1';
export const PQ_SIG_ALGORITHM = 'hybrid-ed25519-ml-dsa-65';
export const PQ_TRUST_STORE_SCHEMA = 'cunea-pq-trust-store/v1';

const BOARD_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const VERSION_RE = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SHA256_RE = /^[a-f0-9]{64}$/;

export function canonicalFirmwarePayload({ board, version, filename, size, sha256 }) {
  if (!BOARD_RE.test(String(board ?? ''))) {
    throw new Error(`Invalid board token: ${board}`);
  }
  if (!VERSION_RE.test(String(version ?? ''))) {
    throw new Error(`Invalid firmware version: ${version}`);
  }
  const cleanFilename = path.basename(String(filename ?? ''));
  if (!cleanFilename || cleanFilename !== filename || /[\r\n]/.test(cleanFilename)) {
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

export function computeKeyId(ed25519PublicPem, mlDsa65PublicPem) {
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

export function generateHybridKeypair(label = 'cunea-release-root-v1') {
  const ed = crypto.generateKeyPairSync('ed25519');
  const pq = crypto.generateKeyPairSync('ml-dsa-65');

  const edPubPem = ed.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const edPrivPem = ed.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const pqPubPem = pq.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const pqPrivPem = pq.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

  const keyId = computeKeyId(edPubPem, pqPubPem);
  const createdAt = new Date().toISOString();

  const privateBundle = {
    schema: 'cunea-pq-private-key/v1',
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

  const publicTrustStore = {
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

export function sha256File(filePath) {
  const data = fs.readFileSync(filePath);
  const sha256 = crypto.createHash('sha256').update(data).digest('hex');
  return { size: data.length, sha256 };
}

export function signFirmwareFile({ filePath, board, version, privateBundle, gitCommit = '' }) {
  const { size, sha256 } = sha256File(filePath);
  const filename = path.basename(filePath);
  const payload = canonicalFirmwarePayload({ board, version, filename, size, sha256 });

  const edPriv = crypto.createPrivateKey(privateBundle.ed25519.privateKeyPem);
  const pqPriv = crypto.createPrivateKey(privateBundle.mlDsa65.privateKeyPem);

  const edSig = crypto.sign(null, payload, edPriv).toString('base64');
  const pqSig = crypto.sign(null, payload, pqPriv).toString('base64');

  const keyId = computeKeyId(
    privateBundle.ed25519.publicKeyPem,
    privateBundle.mlDsa65.publicKeyPem,
  );

  return {
    schema: PQ_SIG_SCHEMA,
    algorithm: PQ_SIG_ALGORITHM,
    keyId,
    board,
    version,
    filename,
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

function parseSemver(v) {
  const m = String(v ?? '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

export function verifyFirmwareManifest({ filePath, manifest, trustStore, expectedBoard, minVersion }) {
  if (!manifest || manifest.schema !== PQ_SIG_SCHEMA) {
    throw new Error(`Unsupported signature schema: ${manifest?.schema ?? 'missing'}`);
  }
  if (manifest.algorithm !== PQ_SIG_ALGORITHM) {
    throw new Error(`Unsupported signature algorithm: ${manifest.algorithm}`);
  }
  if (!trustStore || trustStore.schema !== PQ_TRUST_STORE_SCHEMA || !Array.isArray(trustStore.keys)) {
    throw new Error('Invalid PQ trust store.');
  }

  const keyEntry = trustStore.keys.find((k) => k && k.keyId === manifest.keyId);
  if (!keyEntry) {
    throw new Error(`Unknown signing keyId: ${manifest.keyId}`);
  }
  if (keyEntry.revoked) {
    throw new Error(`Signing keyId has been revoked: ${manifest.keyId}`);
  }
  const derivedKeyId = computeKeyId(keyEntry.ed25519PublicKeyPem, keyEntry.mlDsa65PublicKeyPem);
  if (derivedKeyId !== keyEntry.keyId) {
    throw new Error(`Trust store keyId mismatch for ${keyEntry.keyId}`);
  }

  if (expectedBoard && manifest.board !== expectedBoard) {
    throw new Error(`Board mismatch: manifest is for ${manifest.board}, expected ${expectedBoard}`);
  }
  if (minVersion) {
    const cmp = compareSemver(manifest.version, minVersion);
    if (cmp !== null && cmp < 0) {
      throw new Error(`Rollback rejected: firmware ${manifest.version} is older than ${minVersion}`);
    }
  }

  const { size, sha256 } = sha256File(filePath);
  if (size !== manifest.size) {
    throw new Error(`File size mismatch: actual ${size} bytes, manifest ${manifest.size} bytes`);
  }
  if (sha256 !== String(manifest.sha256).toLowerCase()) {
    throw new Error(`SHA-256 mismatch: actual ${sha256}, manifest ${manifest.sha256}`);
  }

  const payload = canonicalFirmwarePayload({
    board: manifest.board,
    version: manifest.version,
    filename: manifest.filename,
    size: manifest.size,
    sha256: manifest.sha256,
  });

  const edSigBuf = Buffer.from(String(manifest.signatures?.ed25519 ?? ''), 'base64');
  const pqSigBuf = Buffer.from(String(manifest.signatures?.mlDsa65 ?? ''), 'base64');
  if (edSigBuf.length !== 64) {
    throw new Error(`Invalid Ed25519 signature length: ${edSigBuf.length}`);
  }
  if (pqSigBuf.length !== 3309) {
    throw new Error(`Invalid ML-DSA-65 signature length: ${pqSigBuf.length}`);
  }

  const edPub = crypto.createPublicKey(keyEntry.ed25519PublicKeyPem);
  const pqPub = crypto.createPublicKey(keyEntry.mlDsa65PublicKeyPem);

  const ed25519Valid = crypto.verify(null, payload, edPub, edSigBuf);
  const mlDsa65Valid = crypto.verify(null, payload, pqPub, pqSigBuf);

  if (!ed25519Valid) {
    throw new Error('Classical Ed25519 signature verification failed.');
  }
  if (!mlDsa65Valid) {
    throw new Error('Post-Quantum NIST FIPS 204 ML-DSA-65 signature verification failed.');
  }

  return {
    verified: true,
    algorithm: PQ_SIG_ALGORITHM,
    keyId: keyEntry.keyId,
    label: keyEntry.label,
    board: manifest.board,
    version: manifest.version,
    sha256,
    size,
    ed25519Valid,
    mlDsa65Valid,
  };
}

function parseArgs(argv) {
  const args = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        args[key] = 'true';
      } else {
        args[key] = next;
        i += 1;
      }
    } else {
      positional.push(token);
    }
  }
  return { command: positional[0], args };
}

function runCli() {
  const { command, args } = parseArgs(process.argv.slice(2));

  if (command === 'keygen') {
    const outPath = args.out;
    const pubOutPath = args['pub-out'];
    const label = args.label || 'cunea-release-root-v1';
    if (!outPath || !pubOutPath) {
      console.error('Usage: pqc-sign.mjs keygen --out <private.json> --pub-out <public.json> [--label <name>]');
      process.exit(2);
    }
    const { privateBundle, publicTrustStore } = generateHybridKeypair(label);
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true, mode: 0o700 });
    fs.writeFileSync(outPath, `${JSON.stringify(privateBundle, null, 2)}\n`, { mode: 0o600 });
    fs.chmodSync(outPath, 0o600);
    fs.mkdirSync(path.dirname(path.resolve(pubOutPath)), { recursive: true });
    fs.writeFileSync(pubOutPath, `${JSON.stringify(publicTrustStore, null, 2)}\n`, { mode: 0o644 });
    console.log(
      JSON.stringify({
        ok: true,
        algorithm: PQ_SIG_ALGORITHM,
        keyId: privateBundle.keyId,
        label,
        privateKeyPath: path.resolve(outPath),
        publicTrustStorePath: path.resolve(pubOutPath),
      }),
    );
    return;
  }

  if (command === 'sign') {
    const filePath = args.file;
    const board = args.board;
    const version = args.version;
    const keyPath = args.key;
    const keyEnv = args['key-env'];
    const outPath = args.out || `${filePath}.cuneasig.json`;
    const gitCommit = args['git-commit'] || '';
    if (!filePath || !board || !version || (!keyPath && !keyEnv)) {
      console.error(
        'Usage: pqc-sign.mjs sign --file <fw.bin> --board <board> --version <vX.Y.Z> (--key <private.json> | --key-env <ENV_VAR>) [--out <sig.json>] [--git-commit <sha>]',
      );
      process.exit(2);
    }
    const rawKey = keyEnv ? process.env[keyEnv] : fs.readFileSync(keyPath, 'utf8');
    if (!rawKey) {
      throw new Error(keyEnv ? `Environment variable ${keyEnv} is empty.` : `Private key file empty: ${keyPath}`);
    }
    const privateBundle = JSON.parse(rawKey);
    const manifest = signFirmwareFile({ filePath, board, version, privateBundle, gitCommit });
    fs.writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o644 });
    console.log(
      JSON.stringify({
        ok: true,
        algorithm: manifest.algorithm,
        keyId: manifest.keyId,
        board: manifest.board,
        version: manifest.version,
        sha256: manifest.sha256,
        signatureFile: path.resolve(outPath),
      }),
    );
    return;
  }

  if (command === 'verify') {
    const filePath = args.file;
    const sigPath = args.sig || `${filePath}.cuneasig.json`;
    const pubPath = args.pub;
    if (!filePath || !sigPath || !pubPath) {
      console.error(
        'Usage: pqc-sign.mjs verify --file <fw.bin> --sig <fw.bin.cuneasig.json> --pub <public.json> [--board <board>] [--min-version <vX.Y.Z>]',
      );
      process.exit(2);
    }
    const manifest = JSON.parse(fs.readFileSync(sigPath, 'utf8'));
    const trustStore = JSON.parse(fs.readFileSync(pubPath, 'utf8'));
    const result = verifyFirmwareManifest({
      filePath,
      manifest,
      trustStore,
      expectedBoard: args.board,
      minVersion: args['min-version'],
    });
    console.log(JSON.stringify(result));
    return;
  }

  console.error('Usage: pqc-sign.mjs <keygen|sign|verify> [options]');
  process.exit(2);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    runCli();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
