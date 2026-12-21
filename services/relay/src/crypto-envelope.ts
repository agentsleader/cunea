import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  decapsulate,
  diffieHellman,
  encapsulate,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
  timingSafeEqual,
  verify,
  type KeyObject,
} from "node:crypto";

/**
 * ASN.1 SubjectPublicKeyInfo (SPKI) DER prefixes:
 * - Ed25519    OID 1.3.101.112        -> 30 2a 30 05 06 03 2b 65 70 03 21 00 || <32B raw key>
 * - X25519     OID 1.3.101.110        -> 30 2a 30 05 06 03 2b 65 6e 03 21 00 || <32B raw key>
 * - ML-KEM-768 OID 2.16.840.1.101.3.4.4.2 (NIST FIPS 203) -> 22B prefix || <1184B raw key>
 */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
export const ML_KEM_768_SPKI_PREFIX = Buffer.from("308204b2300b0609608648016503040402038204a100", "hex");

/** Domain separation info string for HKDF-SHA256 v1 envelope key derivation. */
export const ENVELOPE_HKDF_INFO = Buffer.from("cunea-e2ee-envelope-v1", "utf8");

export const ENVELOPE_VERSION = 1 as const;
export const ENVELOPE_PQ_VERSION = 2 as const;
export const PQ_E2EE_ALGORITHM = "x25519-ml-kem-768-aes-256-gcm" as const;
/** Domain separation info string for HKDF-SHA256 v2 post-quantum hybrid envelope key derivation. */
export const PQ_ENVELOPE_HKDF_INFO = Buffer.from("cunea-pq-e2ee-v2:x25519-ml-kem-768-aes-256-gcm", "utf8");

const RAW_KEY_BYTES = 32;
export const ML_KEM_768_PUBLIC_KEY_BYTES = 1184;
export const ML_KEM_768_CIPHERTEXT_BYTES = 1088;
const ED25519_SIG_BYTES = 64;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

export interface NodeIdentity {
  /** Deterministic node identifier derived from the raw 32-byte Ed25519 public key (`nd_<24 hex chars>`). */
  nodeId: string;
  /** Raw 32-byte Ed25519 public key encoded in standard base64. */
  ed25519PublicKeyB64: string;
  /** PKCS#8 PEM-encoded Ed25519 private key. */
  ed25519PrivateKeyPem: string;
  /** Raw 32-byte X25519 public key encoded in standard base64. */
  x25519PublicKeyB64: string;
  /** PKCS#8 PEM-encoded X25519 private key. */
  x25519PrivateKeyPem: string;
  /** Raw 1184-byte NIST FIPS 203 ML-KEM-768 public key encoded in standard base64. */
  mlKem768PublicKeyB64: string;
  /** PKCS#8 PEM-encoded ML-KEM-768 private key. */
  mlKem768PrivateKeyPem: string;
}

export interface X25519KeyPair {
  /** Raw 32-byte X25519 public key encoded in standard base64. */
  publicKeyB64: string;
  /** PKCS#8 PEM-encoded X25519 private key. */
  privateKeyPem: string;
}

export interface MlKem768KeyPair {
  /** Raw 1184-byte NIST FIPS 203 ML-KEM-768 public key encoded in standard base64. */
  publicKeyB64: string;
  /** PKCS#8 PEM-encoded ML-KEM-768 private key. */
  privateKeyPem: string;
}

/**
 * WebCrypto-interoperable v1 E2EE envelope:
 * - Key agreement: ephemeral X25519 ECDH with recipient's static X25519 public key
 * - KDF: HKDF-SHA256(ikm=sharedSecret, salt=epkRaw32 || recipientPubRaw32, info="cunea-e2ee-envelope-v1", len=32)
 * - AEAD: AES-256-GCM with 12-byte random IV and optional AAD
 * - Ciphertext layout: `ct = base64(ciphertext || authTag16)` (identical to WebCrypto AES-GCM output)
 */
export interface EncryptedEnvelopeV1 {
  v: 1;
  /** Ephemeral X25519 raw 32-byte public key (standard base64). */
  epk: string;
  /** 12-byte AES-256-GCM nonce/IV (standard base64). */
  iv: string;
  /** Ciphertext concatenated with 16-byte GCM authentication tag (standard base64). */
  ct: string;
}

/**
 * Post-Quantum Hybrid v2 E2EE envelope (`X25519 + NIST FIPS 203 ML-KEM-768 + HKDF-SHA256 + AES-256-GCM`):
 * - KEM: ML-KEM-768 encapsulation against recipient's static 1184-byte ML-KEM-768 public key -> (ssPq 32B, pqCt 1088B)
 * - ECDH: ephemeral X25519 with recipient's static 32-byte X25519 public key -> ssClassic 32B
 * - Combiner: ikm = ssPq || ssClassic (64B), salt = SHA-256(pqCt || epkRaw32 || recipientX25519Raw32 || recipientMlKem768Raw1184)
 * - KDF: HKDF-SHA256(ikm, salt, info="cunea-pq-e2ee-v2:x25519-ml-kem-768-aes-256-gcm", len=32)
 * - AEAD: AES-256-GCM with 12-byte random IV and optional AAD; `ct = base64(ciphertext || authTag16)`
 */
export interface EncryptedEnvelopeV2 {
  v: 2;
  /** Hybrid post-quantum E2EE algorithm identifier. */
  alg: typeof PQ_E2EE_ALGORITHM;
  /** Ephemeral X25519 raw 32-byte public key (base64 or base64url). */
  epk: string;
  /** ML-KEM-768 1088-byte encapsulated ciphertext (base64 or base64url). */
  pqCt: string;
  /** 12-byte AES-256-GCM nonce/IV (base64 or base64url). */
  iv: string;
  /** Ciphertext concatenated with 16-byte GCM authentication tag (base64 or base64url). */
  ct: string;
}

export type EncryptedEnvelope = EncryptedEnvelopeV1 | EncryptedEnvelopeV2;

export function decodeBase64Strict(input: string, label: string): Buffer {
  if (typeof input !== "string" || input.length === 0) {
    throw new Error(`Invalid base64 encoding for ${label}`);
  }
  if (input.length % 4 === 0 && BASE64_PATTERN.test(input)) {
    const buf = Buffer.from(input, "base64");
    if (buf.toString("base64") !== input) {
      throw new Error(`Non-canonical base64 encoding for ${label}`);
    }
    return buf;
  }
  if (input.length % 4 !== 1 && BASE64URL_PATTERN.test(input)) {
    const buf = Buffer.from(input, "base64url");
    if (buf.toString("base64url") !== input) {
      throw new Error(`Non-canonical base64url encoding for ${label}`);
    }
    return buf;
  }
  throw new Error(`Invalid base64 encoding for ${label}`);
}

function extractRawPublicKey32(keyObj: KeyObject, expectedPrefix: Buffer, algName: string): Buffer {
  const spki = keyObj.export({ type: "spki", format: "der" });
  if (
    !Buffer.isBuffer(spki) ||
    spki.length !== expectedPrefix.length + RAW_KEY_BYTES ||
    !spki.subarray(0, expectedPrefix.length).equals(expectedPrefix)
  ) {
    throw new Error(`Unexpected ${algName} SPKI DER layout`);
  }
  return Buffer.from(spki.subarray(expectedPrefix.length));
}

function importRawPublicKey32(rawB64: string, prefix: Buffer, label: string): { keyObject: KeyObject; raw: Buffer } {
  const raw = decodeBase64Strict(rawB64, label);
  if (raw.length !== RAW_KEY_BYTES) {
    throw new Error(`${label} must decode to exactly ${RAW_KEY_BYTES} bytes (got ${raw.length})`);
  }
  const spkiDer = Buffer.concat([prefix, raw]);
  const keyObject = createPublicKey({ key: spkiDer, format: "der", type: "spki" });
  return { keyObject, raw };
}

function extractRawMlKem768PublicKey(keyObj: KeyObject): Buffer {
  const spki = keyObj.export({ type: "spki", format: "der" });
  if (
    !Buffer.isBuffer(spki) ||
    spki.length !== ML_KEM_768_SPKI_PREFIX.length + ML_KEM_768_PUBLIC_KEY_BYTES ||
    !spki.subarray(0, ML_KEM_768_SPKI_PREFIX.length).equals(ML_KEM_768_SPKI_PREFIX)
  ) {
    throw new Error("Unexpected ML-KEM-768 SPKI DER layout");
  }
  return Buffer.from(spki.subarray(ML_KEM_768_SPKI_PREFIX.length));
}

function importRawMlKem768PublicKey(rawB64: string, label: string): { keyObject: KeyObject; raw: Buffer } {
  const raw = decodeBase64Strict(rawB64, label);
  if (raw.length !== ML_KEM_768_PUBLIC_KEY_BYTES) {
    throw new Error(`${label} must decode to exactly ${ML_KEM_768_PUBLIC_KEY_BYTES} bytes (got ${raw.length})`);
  }
  const spkiDer = Buffer.concat([ML_KEM_768_SPKI_PREFIX, raw]);
  const keyObject = createPublicKey({ key: spkiDer, format: "der", type: "spki" });
  return { keyObject, raw };
}

function toBuffer(data: string | Uint8Array): Buffer {
  return typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

function isAllZero(buf: Buffer): boolean {
  let acc = 0;
  for (let i = 0; i < buf.length; i += 1) {
    acc |= buf[i];
  }
  return acc === 0;
}

/**
 * Derive a deterministic nodeId from a raw 32-byte Ed25519 public key (base64).
 */
export function deriveNodeId(ed25519PublicKeyB64: string): string {
  const raw = decodeBase64Strict(ed25519PublicKeyB64, "ed25519PublicKey");
  if (raw.length !== RAW_KEY_BYTES) {
    throw new Error(`ed25519PublicKey must be ${RAW_KEY_BYTES} bytes`);
  }
  const digest = createHash("sha256").update(raw).digest("hex").slice(0, 24);
  return `nd_${digest}`;
}

/**
 * Generate a standalone X25519 keypair (for clients or ephemeral peers).
 */
export function generateX25519KeyPair(): X25519KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  const rawPub = extractRawPublicKey32(publicKey, X25519_SPKI_PREFIX, "X25519");
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  return {
    publicKeyB64: rawPub.toString("base64"),
    privateKeyPem,
  };
}

/**
 * Generate a standalone NIST FIPS 203 ML-KEM-768 keypair for post-quantum hybrid E2EE.
 */
export function generateMlKem768KeyPair(): MlKem768KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("ml-kem-768");
  const rawPub = extractRawMlKem768PublicKey(publicKey);
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  return {
    publicKeyB64: rawPub.toString("base64"),
    privateKeyPem,
  };
}

/**
 * Generate a complete home-node cryptographic identity:
 * - Ed25519 keypair for authenticating to the relay (challenge-response)
 * - X25519 keypair for classical E2EE envelope exchange with paired clients
 * - ML-KEM-768 keypair for NIST FIPS 203 post-quantum hybrid E2EE envelope exchange
 * - Deterministic `nodeId` derived from the Ed25519 public key
 */
export function generateNodeIdentity(): NodeIdentity {
  const ed = generateKeyPairSync("ed25519");
  const edRawPub = extractRawPublicKey32(ed.publicKey, ED25519_SPKI_PREFIX, "Ed25519");
  const ed25519PublicKeyB64 = edRawPub.toString("base64");
  const ed25519PrivateKeyPem = ed.privateKey.export({ type: "pkcs8", format: "pem" }).toString();

  const x = generateX25519KeyPair();
  const pq = generateMlKem768KeyPair();

  return {
    nodeId: deriveNodeId(ed25519PublicKeyB64),
    ed25519PublicKeyB64,
    ed25519PrivateKeyPem,
    x25519PublicKeyB64: x.publicKeyB64,
    x25519PrivateKeyPem: x.privateKeyPem,
    mlKem768PublicKeyB64: pq.publicKeyB64,
    mlKem768PrivateKeyPem: pq.privateKeyPem,
  };
}

/**
 * Encrypt plaintext bytes to a recipient's raw 32-byte X25519 public key (base64)
 * using ephemeral X25519 ECDH + HKDF-SHA256 + AES-256-GCM.
 */
export function sealEnvelope(
  plaintextBytes: Uint8Array | string,
  recipientX25519PubB64: string,
  aad?: Uint8Array | string,
): EncryptedEnvelopeV1 {
  const plaintext = toBuffer(plaintextBytes);
  const recipient = importRawPublicKey32(recipientX25519PubB64, X25519_SPKI_PREFIX, "recipientX25519PublicKey");

  const ephemeral = generateKeyPairSync("x25519");
  const epkRaw = extractRawPublicKey32(ephemeral.publicKey, X25519_SPKI_PREFIX, "X25519");

  const sharedSecret = diffieHellman({
    privateKey: ephemeral.privateKey,
    publicKey: recipient.keyObject,
  });
  if (isAllZero(sharedSecret)) {
    throw new Error("Invalid X25519 shared secret (all-zero)");
  }

  const salt = Buffer.concat([epkRaw, recipient.raw]);
  const aesKey = Buffer.from(hkdfSync("sha256", sharedSecret, salt, ENVELOPE_HKDF_INFO, 32));
  const iv = randomBytes(GCM_IV_BYTES);

  const cipher = createCipheriv("aes-256-gcm", aesKey, iv);
  if (aad !== undefined) {
    cipher.setAAD(toBuffer(aad));
  }
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const ctWithTag = Buffer.concat([encrypted, authTag]);

  // Best-effort zeroing of sensitive temporary buffers.
  sharedSecret.fill(0);
  aesKey.fill(0);

  return {
    v: ENVELOPE_VERSION,
    epk: epkRaw.toString("base64"),
    iv: iv.toString("base64"),
    ct: ctWithTag.toString("base64"),
  };
}

/**
 * Decrypt and authenticate an E2EE envelope using the recipient's X25519 PKCS#8 private key PEM.
 * Throws if the envelope is malformed, tampered, encrypted for a different key, or has mismatched AAD.
 */
export function openEnvelope(
  envelope: EncryptedEnvelope,
  recipientX25519PrivateKeyPem: string,
  aad?: Uint8Array | string,
): Buffer {
  if (!envelope || typeof envelope !== "object" || envelope.v !== ENVELOPE_VERSION) {
    throw new Error("Unsupported or malformed encrypted envelope version");
  }

  const epk = importRawPublicKey32(envelope.epk, X25519_SPKI_PREFIX, "envelope.epk");
  const iv = decodeBase64Strict(envelope.iv, "envelope.iv");
  if (iv.length !== GCM_IV_BYTES) {
    throw new Error(`envelope.iv must be ${GCM_IV_BYTES} bytes (got ${iv.length})`);
  }

  const ctWithTag = decodeBase64Strict(envelope.ct, "envelope.ct");
  if (ctWithTag.length < GCM_TAG_BYTES) {
    throw new Error("envelope.ct is shorter than GCM authentication tag");
  }

  const recipientPrivateKey = createPrivateKey({
    key: recipientX25519PrivateKeyPem,
    format: "pem",
  });
  if (recipientPrivateKey.asymmetricKeyType !== "x25519") {
    throw new Error("Recipient private key must be an X25519 key");
  }
  const recipientPublicKey = createPublicKey(recipientPrivateKey);
  const recipientRaw = extractRawPublicKey32(recipientPublicKey, X25519_SPKI_PREFIX, "X25519");

  const sharedSecret = diffieHellman({
    privateKey: recipientPrivateKey,
    publicKey: epk.keyObject,
  });
  if (isAllZero(sharedSecret)) {
    throw new Error("Invalid X25519 shared secret (all-zero)");
  }

  const salt = Buffer.concat([epk.raw, recipientRaw]);
  const aesKey = Buffer.from(hkdfSync("sha256", sharedSecret, salt, ENVELOPE_HKDF_INFO, 32));

  const ciphertext = ctWithTag.subarray(0, ctWithTag.length - GCM_TAG_BYTES);
  const authTag = ctWithTag.subarray(ctWithTag.length - GCM_TAG_BYTES);

  try {
    const decipher = createDecipheriv("aes-256-gcm", aesKey, iv);
    if (aad !== undefined) {
      decipher.setAAD(toBuffer(aad));
    }
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } finally {
    sharedSecret.fill(0);
    aesKey.fill(0);
  }
}

/**
 * Encrypt plaintext bytes to a recipient's static X25519 (32B) and NIST FIPS 203 ML-KEM-768 (1184B)
 * public keys using post-quantum hybrid key agreement (X25519 + ML-KEM-768) + HKDF-SHA256 + AES-256-GCM.
 */
export function sealHybridPqEnvelope(
  plaintextBytes: Uint8Array | string,
  recipientX25519PubB64: string,
  recipientMlKem768PubB64: string,
  aad?: Uint8Array | string,
): EncryptedEnvelopeV2 {
  const plaintext = toBuffer(plaintextBytes);
  const recipientX25519 = importRawPublicKey32(recipientX25519PubB64, X25519_SPKI_PREFIX, "recipientX25519PublicKey");
  const recipientMlKem = importRawMlKem768PublicKey(recipientMlKem768PubB64, "recipientMlKem768PublicKey");

  const ephemeral = generateKeyPairSync("x25519");
  const epkRaw = extractRawPublicKey32(ephemeral.publicKey, X25519_SPKI_PREFIX, "X25519");

  let ssPq: Buffer | null = null;
  let ssClassic: Buffer | null = null;
  let ikm: Buffer | null = null;
  let aesKey: Buffer | null = null;

  try {
    const enc = encapsulate(recipientMlKem.keyObject);
    ssPq = enc.sharedKey;
    const ctPq = enc.ciphertext;
    if (ctPq.length !== ML_KEM_768_CIPHERTEXT_BYTES) {
      throw new Error(`Unexpected ML-KEM-768 ciphertext length: ${ctPq.length}`);
    }
    if (ssPq.length !== RAW_KEY_BYTES) {
      throw new Error(`Unexpected ML-KEM-768 shared secret length: ${ssPq.length}`);
    }

    ssClassic = diffieHellman({
      privateKey: ephemeral.privateKey,
      publicKey: recipientX25519.keyObject,
    });
    if (isAllZero(ssClassic)) {
      throw new Error("Invalid X25519 shared secret (all-zero)");
    }

    ikm = Buffer.concat([ssPq, ssClassic]);
    const salt = createHash("sha256")
      .update(ctPq)
      .update(epkRaw)
      .update(recipientX25519.raw)
      .update(recipientMlKem.raw)
      .digest();
    aesKey = Buffer.from(hkdfSync("sha256", ikm, salt, PQ_ENVELOPE_HKDF_INFO, 32));
    const iv = randomBytes(GCM_IV_BYTES);

    const cipher = createCipheriv("aes-256-gcm", aesKey, iv);
    if (aad !== undefined) {
      cipher.setAAD(toBuffer(aad));
    }
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authTag = cipher.getAuthTag();
    const ctWithTag = Buffer.concat([encrypted, authTag]);

    return {
      v: ENVELOPE_PQ_VERSION,
      alg: PQ_E2EE_ALGORITHM,
      epk: epkRaw.toString("base64"),
      pqCt: ctPq.toString("base64"),
      iv: iv.toString("base64"),
      ct: ctWithTag.toString("base64"),
    };
  } finally {
    ssPq?.fill(0);
    ssClassic?.fill(0);
    ikm?.fill(0);
    aesKey?.fill(0);
  }
}

/**
 * Decrypt and authenticate a v2 post-quantum hybrid E2EE envelope using the recipient's
 * X25519 and NIST FIPS 203 ML-KEM-768 PKCS#8 private keys (PEM).
 * Throws if the envelope is malformed, tampered, encrypted for different keys, or has mismatched AAD.
 */
export function openHybridPqEnvelope(
  envelope: EncryptedEnvelope,
  recipientX25519PrivateKeyPem: string,
  recipientMlKem768PrivateKeyPem: string,
  aad?: Uint8Array | string,
): Buffer {
  if (
    !envelope ||
    typeof envelope !== "object" ||
    envelope.v !== ENVELOPE_PQ_VERSION ||
    envelope.alg !== PQ_E2EE_ALGORITHM
  ) {
    throw new Error("Unsupported or malformed post-quantum hybrid encrypted envelope");
  }

  const epk = importRawPublicKey32(envelope.epk, X25519_SPKI_PREFIX, "envelope.epk");
  const ctPq = decodeBase64Strict(envelope.pqCt, "envelope.pqCt");
  if (ctPq.length !== ML_KEM_768_CIPHERTEXT_BYTES) {
    throw new Error(`envelope.pqCt must be ${ML_KEM_768_CIPHERTEXT_BYTES} bytes (got ${ctPq.length})`);
  }

  const iv = decodeBase64Strict(envelope.iv, "envelope.iv");
  if (iv.length !== GCM_IV_BYTES) {
    throw new Error(`envelope.iv must be ${GCM_IV_BYTES} bytes (got ${iv.length})`);
  }

  const ctWithTag = decodeBase64Strict(envelope.ct, "envelope.ct");
  if (ctWithTag.length < GCM_TAG_BYTES) {
    throw new Error("envelope.ct is shorter than GCM authentication tag");
  }

  const recipientX25519PrivateKey = createPrivateKey({
    key: recipientX25519PrivateKeyPem,
    format: "pem",
  });
  if (recipientX25519PrivateKey.asymmetricKeyType !== "x25519") {
    throw new Error("Recipient classical private key must be an X25519 key");
  }
  const recipientX25519Raw = extractRawPublicKey32(
    createPublicKey(recipientX25519PrivateKey),
    X25519_SPKI_PREFIX,
    "X25519",
  );

  const recipientMlKemPrivateKey = createPrivateKey({
    key: recipientMlKem768PrivateKeyPem,
    format: "pem",
  });
  if (recipientMlKemPrivateKey.asymmetricKeyType !== "ml-kem-768") {
    throw new Error("Recipient post-quantum private key must be an ML-KEM-768 key");
  }
  const recipientMlKemRaw = extractRawMlKem768PublicKey(createPublicKey(recipientMlKemPrivateKey));

  let ssPq: Buffer | null = null;
  let ssClassic: Buffer | null = null;
  let ikm: Buffer | null = null;
  let aesKey: Buffer | null = null;

  try {
    ssPq = decapsulate(recipientMlKemPrivateKey, ctPq);
    if (ssPq.length !== RAW_KEY_BYTES) {
      throw new Error(`Unexpected ML-KEM-768 shared secret length: ${ssPq.length}`);
    }

    ssClassic = diffieHellman({
      privateKey: recipientX25519PrivateKey,
      publicKey: epk.keyObject,
    });
    if (isAllZero(ssClassic)) {
      throw new Error("Invalid X25519 shared secret (all-zero)");
    }

    ikm = Buffer.concat([ssPq, ssClassic]);
    const salt = createHash("sha256")
      .update(ctPq)
      .update(epk.raw)
      .update(recipientX25519Raw)
      .update(recipientMlKemRaw)
      .digest();
    aesKey = Buffer.from(hkdfSync("sha256", ikm, salt, PQ_ENVELOPE_HKDF_INFO, 32));

    const ciphertext = ctWithTag.subarray(0, ctWithTag.length - GCM_TAG_BYTES);
    const authTag = ctWithTag.subarray(ctWithTag.length - GCM_TAG_BYTES);

    const decipher = createDecipheriv("aes-256-gcm", aesKey, iv);
    if (aad !== undefined) {
      decipher.setAAD(toBuffer(aad));
    }
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } finally {
    ssPq?.fill(0);
    ssClassic?.fill(0);
    ikm?.fill(0);
    aesKey?.fill(0);
  }
}

/**
 * Build the canonical domain-separated challenge string signed by a node during `register_node`.
 */
export function buildNodeRegistrationChallenge(nonce: string, nodeId: string): string {
  return `cunea-relay-register-v1:${nonce}:${nodeId}`;
}

/**
 * Sign a challenge with an Ed25519 PKCS#8 private key PEM, returning standard base64 (64 bytes).
 */
export function signChallenge(challenge: string | Uint8Array, ed25519PrivateKeyPem: string): string {
  const privateKey = createPrivateKey({
    key: ed25519PrivateKeyPem,
    format: "pem",
  });
  if (privateKey.asymmetricKeyType !== "ed25519") {
    throw new Error("Signing key must be an Ed25519 private key");
  }
  const signature = sign(null, toBuffer(challenge), privateKey);
  return signature.toString("base64");
}

/**
 * Verify an Ed25519 challenge signature (base64) against a raw 32-byte Ed25519 public key (base64).
 * Returns false on invalid signature or malformed key/signature material.
 */
export function verifyChallenge(
  challenge: string | Uint8Array,
  sigB64: string,
  ed25519PublicKeyB64: string,
): boolean {
  try {
    const pub = importRawPublicKey32(ed25519PublicKeyB64, ED25519_SPKI_PREFIX, "ed25519PublicKey");
    const sigBuf = decodeBase64Strict(sigB64, "signature");
    if (sigBuf.length !== ED25519_SIG_BYTES) {
      return false;
    }
    return verify(null, toBuffer(challenge), pub.keyObject, sigBuf);
  } catch {
    return false;
  }
}

/**
 * Compute lowercase hex SHA-256 hash of a join secret/token.
 */
export function hashJoinToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * Compute replay-resistant HMAC-SHA256 invite proof over the relay hello nonce, nodeId, and clientId.
 * Both the node (which registers `tokenHash`) and the client (which knows the invite secret/tokenHash)
 * can derive the proof without sending the raw invite secret on the wire.
 */
export function computeInviteProof(tokenHash: string, nonce: string, nodeId: string, clientId: string): string {
  return createHmac("sha256", tokenHash)
    .update(`cunea-relay-invite-v1:${nonce}:${nodeId}:${clientId}`, "utf8")
    .digest("hex");
}

/**
 * Constant-time string comparison (hashes both inputs with SHA-256 to avoid leaking length).
 */
export function timingSafeEqualStrings(a: string, b: string): boolean {
  const digestA = createHash("sha256").update(a, "utf8").digest();
  const digestB = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(digestA, digestB);
}

/**
 * Check whether a string is a valid base64-encoded raw 32-byte public key.
 */
export function isValidRawKey32B64(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  try {
    return decodeBase64Strict(value, "key32").length === RAW_KEY_BYTES;
  } catch {
    return false;
  }
}
