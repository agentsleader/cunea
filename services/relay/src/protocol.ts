import {
  decodeBase64Strict,
  ENVELOPE_PQ_VERSION,
  ENVELOPE_VERSION,
  isValidRawKey32B64,
  ML_KEM_768_CIPHERTEXT_BYTES,
  PQ_E2EE_ALGORITHM,
  type EncryptedEnvelope,
} from "./crypto-envelope.ts";

export const RELAY_PROTOCOL_VERSION = 1 as const;
export const RELAY_SERVER_VERSION = "0.1.0";

export interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export type PeerRole = "node" | "client";

export type SignalType = "offer" | "answer" | "ice" | "renegotiate" | "bye";

export type RelayErrorCode =
  | "INVALID_JSON"
  | "INVALID_MESSAGE"
  | "AUTH_REQUIRED"
  | "ALREADY_REGISTERED"
  | "INVALID_SIGNATURE"
  | "NODE_ID_CONFLICT"
  | "NODE_OFFLINE"
  | "CLIENT_ID_CONFLICT"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "TARGET_NOT_FOUND"
  | "RATE_LIMITED"
  | "LIMIT_EXCEEDED"
  | "AUTH_TIMEOUT";

// ---------------------------------------------------------------------------
// Relay -> Peer messages
// ---------------------------------------------------------------------------

export interface HelloMessage {
  type: "hello";
  protocolVersion: 1;
  serverVersion: string;
  nonce: string;
  iceServers: IceServerConfig[];
  maxPayloadBytes: number;
}

export interface RegisteredMessage {
  type: "registered";
  role: PeerRole;
  nodeId: string;
  peerId: string;
  nodeX25519PublicKey?: string;
  nodeEd25519PublicKey?: string;
}

export interface InviteRegisteredMessage {
  type: "invite_registered";
  inviteId: string;
  expiresAt: number;
  maxUses: number;
}

export interface InviteRevokedMessage {
  type: "invite_revoked";
  inviteId: string;
}

export interface AllowlistUpdatedMessage {
  type: "allowlist_updated";
  count: number;
}

export interface PeerJoinedMessage {
  type: "peer_joined";
  nodeId: string;
  peerId: string;
  role: PeerRole;
  x25519PublicKey: string;
  inviteId?: string;
}

export interface PeerLeftMessage {
  type: "peer_left";
  nodeId: string;
  peerId: string;
  role: PeerRole;
  reason?: string;
}

export interface RelaySignalMessage {
  type: "signal";
  from: string;
  to: string;
  signalType: SignalType;
  payload: unknown;
}

export interface RelayE2eeMessage {
  type: "e2ee";
  from: string;
  to: string;
  requestId?: string;
  envelope: EncryptedEnvelope;
}

export interface ErrorMessage {
  type: "error";
  code: RelayErrorCode;
  message: string;
  fatal?: boolean;
}

export type RelayToPeerMessage =
  | HelloMessage
  | RegisteredMessage
  | InviteRegisteredMessage
  | InviteRevokedMessage
  | AllowlistUpdatedMessage
  | PeerJoinedMessage
  | PeerLeftMessage
  | RelaySignalMessage
  | RelayE2eeMessage
  | ErrorMessage;

// ---------------------------------------------------------------------------
// Node -> Relay messages
// ---------------------------------------------------------------------------

export interface RegisterNodeMessage {
  type: "register_node";
  nodeId: string;
  ed25519PublicKey: string;
  x25519PublicKey: string;
  signature: string;
  allowedClientHashes?: string[];
}

export interface RegisterInviteMessage {
  type: "register_invite";
  inviteId: string;
  tokenHash: string;
  expiresAt?: number;
  maxUses?: number;
}

export interface RevokeInviteMessage {
  type: "revoke_invite";
  inviteId: string;
}

export interface UpdateAllowlistMessage {
  type: "update_allowlist";
  allowedClientHashes: string[];
}

export interface OutboundSignalMessage {
  type: "signal";
  to: string;
  signalType: SignalType;
  payload: unknown;
}

export interface OutboundE2eeMessage {
  type: "e2ee";
  to: string;
  requestId?: string;
  envelope: EncryptedEnvelope;
}

export type NodeToRelayMessage =
  | RegisterNodeMessage
  | RegisterInviteMessage
  | RevokeInviteMessage
  | UpdateAllowlistMessage
  | OutboundSignalMessage
  | OutboundE2eeMessage;

// ---------------------------------------------------------------------------
// Client -> Relay messages
// ---------------------------------------------------------------------------

export interface ConnectClientMessage {
  type: "connect_client";
  nodeId: string;
  clientId: string;
  clientX25519PublicKey: string;
  /** Pre-authorized client token hash matched against the node's `allowedClientHashes`. */
  joinTokenHash?: string;
  /** Pairing invite identifier registered by the node. */
  inviteId?: string;
  /** Replay-resistant HMAC-SHA256 proof computed over `(tokenHash, hello.nonce, nodeId, clientId)`. */
  proof?: string;
}

export type ClientToRelayMessage =
  | ConnectClientMessage
  | OutboundSignalMessage
  | OutboundE2eeMessage;

export type PeerToRelayMessage = NodeToRelayMessage | ClientToRelayMessage;

// ---------------------------------------------------------------------------
// Runtime validation helpers
// ---------------------------------------------------------------------------

const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,127}$/;
const HEX_SHA256_PATTERN = /^[a-f0-9]{64}$/i;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;
const VALID_SIGNAL_TYPES = new Set<string>(["offer", "answer", "ice", "renegotiate", "bye"]);

export function isValidId(value: unknown): value is string {
  return typeof value === "string" && SAFE_ID_PATTERN.test(value);
}

export function isValidSha256Hex(value: unknown): value is string {
  return typeof value === "string" && HEX_SHA256_PATTERN.test(value);
}

export function isValidBase64String(value: unknown, maxChars = 512 * 1024): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > maxChars) {
    return false;
  }
  if (value.length % 4 === 0 && BASE64_PATTERN.test(value)) {
    return true;
  }
  return value.length % 4 !== 1 && BASE64URL_PATTERN.test(value);
}

const ENVELOPE_V1_ALLOWED_KEYS = new Set<string>(["v", "epk", "iv", "ct"]);
const ENVELOPE_V2_ALLOWED_KEYS = new Set<string>(["v", "alg", "epk", "pqCt", "iv", "ct"]);
const ENVELOPE_IV_BYTES = 12;
const ENVELOPE_MIN_CT_BYTES = 16;
const ENVELOPE_PQ_CT_MAX_CHARS = 1536; // 1088B base64 is 1452 chars (base64url is 1451 chars)

/**
 * Validates ONLY the outer structural integrity of a v1 (X25519) or v2 (X25519 + ML-KEM-768 hybrid)
 * E2EE envelope. The relay NEVER inspects, parses, or decrypts `ct` or `pqCt`.
 */
export function isValidEncryptedEnvelopeShape(value: unknown): value is EncryptedEnvelope {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  const version = candidate.v;
  if (version !== ENVELOPE_VERSION && version !== ENVELOPE_PQ_VERSION) {
    return false;
  }

  const allowedKeys = version === ENVELOPE_PQ_VERSION ? ENVELOPE_V2_ALLOWED_KEYS : ENVELOPE_V1_ALLOWED_KEYS;
  for (const key of Object.keys(candidate)) {
    if (!allowedKeys.has(key)) {
      return false;
    }
  }

  if (!isValidRawKey32B64(candidate.epk)) {
    return false;
  }

  if (!isValidBase64String(candidate.iv, 32)) {
    return false;
  }
  let ivBytes: Buffer;
  try {
    ivBytes = decodeBase64Strict(candidate.iv, "envelope.iv");
  } catch {
    return false;
  }
  if (ivBytes.length !== ENVELOPE_IV_BYTES) {
    return false;
  }

  if (!isValidBase64String(candidate.ct)) {
    return false;
  }
  let ctBytes: Buffer;
  try {
    ctBytes = decodeBase64Strict(candidate.ct, "envelope.ct");
  } catch {
    return false;
  }
  if (ctBytes.length < ENVELOPE_MIN_CT_BYTES) {
    return false;
  }

  if (version === ENVELOPE_PQ_VERSION) {
    if (candidate.alg !== PQ_E2EE_ALGORITHM) {
      return false;
    }
    if (!isValidBase64String(candidate.pqCt, ENVELOPE_PQ_CT_MAX_CHARS)) {
      return false;
    }
    let pqCtBytes: Buffer;
    try {
      pqCtBytes = decodeBase64Strict(candidate.pqCt, "envelope.pqCt");
    } catch {
      return false;
    }
    if (pqCtBytes.length !== ML_KEM_768_CIPHERTEXT_BYTES) {
      return false;
    }
  }

  return true;
}

function isValidAllowedHashes(value: unknown): value is string[] {
  if (!Array.isArray(value) || value.length > 512) {
    return false;
  }
  return value.every((entry) => isValidSha256Hex(entry));
}

export type ParsePeerMessageResult =
  | { ok: true; message: PeerToRelayMessage }
  | { ok: false; code: "INVALID_JSON" | "INVALID_MESSAGE"; error: string };

export function parsePeerToRelayMessage(rawText: string): ParsePeerMessageResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, code: "INVALID_JSON", error: "Message must be valid JSON" };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, code: "INVALID_MESSAGE", error: "Message must be a JSON object" };
  }

  const msg = parsed as Record<string, unknown>;
  const type = msg.type;
  if (typeof type !== "string") {
    return { ok: false, code: "INVALID_MESSAGE", error: "Missing string message type" };
  }

  switch (type) {
    case "register_node": {
      if (!isValidId(msg.nodeId)) {
        return { ok: false, code: "INVALID_MESSAGE", error: "Invalid nodeId" };
      }
      if (!isValidRawKey32B64(msg.ed25519PublicKey)) {
        return { ok: false, code: "INVALID_MESSAGE", error: "Invalid ed25519PublicKey (expected raw 32-byte base64)" };
      }
      if (!isValidRawKey32B64(msg.x25519PublicKey)) {
        return { ok: false, code: "INVALID_MESSAGE", error: "Invalid x25519PublicKey (expected raw 32-byte base64)" };
      }
      if (!isValidBase64String(msg.signature, 128)) {
        return { ok: false, code: "INVALID_MESSAGE", error: "Invalid signature" };
      }
      if (msg.allowedClientHashes !== undefined && !isValidAllowedHashes(msg.allowedClientHashes)) {
        return { ok: false, code: "INVALID_MESSAGE", error: "Invalid allowedClientHashes" };
      }
      return {
        ok: true,
        message: {
          type: "register_node",
          nodeId: msg.nodeId,
          ed25519PublicKey: msg.ed25519PublicKey,
          x25519PublicKey: msg.x25519PublicKey,
          signature: msg.signature,
          allowedClientHashes: msg.allowedClientHashes,
        },
      };
    }

    case "register_invite": {
      if (!isValidId(msg.inviteId)) {
        return { ok: false, code: "INVALID_MESSAGE", error: "Invalid inviteId" };
      }
      if (!isValidSha256Hex(msg.tokenHash)) {
        return { ok: false, code: "INVALID_MESSAGE", error: "Invalid tokenHash (expected 64-char hex SHA-256)" };
      }
      if (msg.expiresAt !== undefined && (typeof msg.expiresAt !== "number" || !Number.isFinite(msg.expiresAt))) {
        return { ok: false, code: "INVALID_MESSAGE", error: "Invalid expiresAt" };
      }
      if (
        msg.maxUses !== undefined &&
        (typeof msg.maxUses !== "number" || !Number.isInteger(msg.maxUses) || msg.maxUses < 1 || msg.maxUses > 1000)
      ) {
        return { ok: false, code: "INVALID_MESSAGE", error: "Invalid maxUses (expected integer 1..1000)" };
      }
      return {
        ok: true,
        message: {
          type: "register_invite",
          inviteId: msg.inviteId,
          tokenHash: msg.tokenHash.toLowerCase(),
          expiresAt: msg.expiresAt,
          maxUses: msg.maxUses,
        },
      };
    }

    case "revoke_invite": {
      if (!isValidId(msg.inviteId)) {
        return { ok: false, code: "INVALID_MESSAGE", error: "Invalid inviteId" };
      }
      return {
        ok: true,
        message: {
          type: "revoke_invite",
          inviteId: msg.inviteId,
        },
      };
    }

    case "update_allowlist": {
      if (!isValidAllowedHashes(msg.allowedClientHashes)) {
        return { ok: false, code: "INVALID_MESSAGE", error: "Invalid allowedClientHashes" };
      }
      return {
        ok: true,
        message: {
          type: "update_allowlist",
          allowedClientHashes: msg.allowedClientHashes.map((h) => h.toLowerCase()),
        },
      };
    }

    case "connect_client": {
      if (!isValidId(msg.nodeId)) {
        return { ok: false, code: "INVALID_MESSAGE", error: "Invalid nodeId" };
      }
      if (!isValidId(msg.clientId)) {
        return { ok: false, code: "INVALID_MESSAGE", error: "Invalid clientId" };
      }
      if (!isValidRawKey32B64(msg.clientX25519PublicKey)) {
        return { ok: false, code: "INVALID_MESSAGE", error: "Invalid clientX25519PublicKey (expected raw 32-byte base64)" };
      }
      if (msg.joinTokenHash !== undefined && !isValidSha256Hex(msg.joinTokenHash)) {
        return { ok: false, code: "INVALID_MESSAGE", error: "Invalid joinTokenHash" };
      }
      if (msg.inviteId !== undefined && !isValidId(msg.inviteId)) {
        return { ok: false, code: "INVALID_MESSAGE", error: "Invalid inviteId" };
      }
      if (msg.proof !== undefined && !isValidSha256Hex(msg.proof)) {
        return { ok: false, code: "INVALID_MESSAGE", error: "Invalid proof" };
      }
      return {
        ok: true,
        message: {
          type: "connect_client",
          nodeId: msg.nodeId,
          clientId: msg.clientId,
          clientX25519PublicKey: msg.clientX25519PublicKey,
          joinTokenHash: msg.joinTokenHash?.toLowerCase(),
          inviteId: msg.inviteId,
          proof: msg.proof?.toLowerCase(),
        },
      };
    }

    case "signal": {
      if (!isValidId(msg.to)) {
        return { ok: false, code: "INVALID_MESSAGE", error: "Invalid signal target 'to'" };
      }
      if (typeof msg.signalType !== "string" || !VALID_SIGNAL_TYPES.has(msg.signalType)) {
        return { ok: false, code: "INVALID_MESSAGE", error: "Invalid signalType" };
      }
      if (msg.payload === undefined) {
        return { ok: false, code: "INVALID_MESSAGE", error: "Missing signal payload" };
      }
      return {
        ok: true,
        message: {
          type: "signal",
          to: msg.to,
          signalType: msg.signalType as SignalType,
          payload: msg.payload,
        },
      };
    }

    case "e2ee": {
      if (!isValidId(msg.to)) {
        return { ok: false, code: "INVALID_MESSAGE", error: "Invalid e2ee target 'to'" };
      }
      if (msg.requestId !== undefined && !isValidId(msg.requestId)) {
        return { ok: false, code: "INVALID_MESSAGE", error: "Invalid requestId" };
      }
      if (!isValidEncryptedEnvelopeShape(msg.envelope)) {
        return { ok: false, code: "INVALID_MESSAGE", error: "Invalid encrypted envelope shape" };
      }
      return {
        ok: true,
        message: {
          type: "e2ee",
          to: msg.to,
          requestId: msg.requestId,
          envelope: msg.envelope,
        },
      };
    }

    default:
      return { ok: false, code: "INVALID_MESSAGE", error: `Unsupported message type: ${type}` };
  }
}

export function parseIceServersJson(raw: string | undefined): IceServerConfig[] {
  if (!raw || raw.trim() === "") {
    return [];
  }
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error("RELAY_ICE_SERVERS_JSON must be a JSON array");
  }
  const result: IceServerConfig[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("Each ICE server entry must be an object");
    }
    const entry = item as Record<string, unknown>;
    const validUrls =
      typeof entry.urls === "string" ||
      (Array.isArray(entry.urls) && entry.urls.length > 0 && entry.urls.every((u) => typeof u === "string"));
    if (!validUrls) {
      throw new Error("Each ICE server entry must include string or string[] 'urls'");
    }
    const config: IceServerConfig = { urls: entry.urls as string | string[] };
    if (typeof entry.username === "string") {
      config.username = entry.username;
    }
    if (typeof entry.credential === "string") {
      config.credential = entry.credential;
    }
    result.push(config);
  }
  return result;
}
