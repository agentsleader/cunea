import { randomBytes } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { pathToFileURL } from "node:url";

import {
  buildNodeRegistrationChallenge,
  computeInviteProof,
  timingSafeEqualStrings,
  verifyChallenge,
} from "./crypto-envelope.ts";
import {
  DeadManWatchdog,
  validateDeadManWebhookUrl,
  type DeadManRule,
  type DeadManSchedule,
  type DeadManTarget,
  type DeadManWatchdogOptions,
} from "./deadman.ts";
import {
  parseIceServersJson,
  parsePeerToRelayMessage,
  RELAY_PROTOCOL_VERSION,
  RELAY_SERVER_VERSION,
  type ConnectClientMessage,
  type IceServerConfig,
  type OutboundE2eeMessage,
  type OutboundSignalMessage,
  type PeerRole,
  type RegisterInviteMessage,
  type RegisterNodeMessage,
  type RelayErrorCode,
  type RelayToPeerMessage,
  type RevokeInviteMessage,
  type UpdateAllowlistMessage,
} from "./protocol.ts";
import {
  DEFAULT_MAX_PAYLOAD_BYTES,
  rejectUpgrade,
  upgradeHttpToWebSocket,
  WS_CLOSE,
  type WsConnection,
} from "./ws.ts";

export interface RelayStats {
  ok: true;
  nodesOnline: number;
  clientsOnline: number;
  uptimeSec: number;
}

export interface EnvelopeForwardMeta {
  nodeId: string;
  from: string;
  to: string;
  byteLength: number;
}

export interface RelayServerOptions {
  host?: string;
  port?: number;
  iceServers?: IceServerConfig[];
  maxConnections?: number;
  maxConnectionsPerIp?: number;
  maxMessagesPerWindow?: number;
  rateLimitWindowMs?: number;
  maxPayloadBytes?: number;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  authTimeoutMs?: number;
  defaultInviteTtlMs?: number;
  maxInviteTtlMs?: number;
  maxInvitesPerNode?: number;
  maxClientsPerNode?: number;
  trustProxy?: boolean;
  /** Optional metadata-only hook invoked when an opaque E2EE envelope is forwarded. */
  onEnvelopeForwarded?: (meta: EnvelopeForwardMeta) => void;
  /** Optional configuration for the relay's blind Dead-Man's Switch outage watchdog. */
  deadman?: DeadManWatchdogOptions;
  /** Optional evaluation interval in ms for the Dead-Man's Switch watchdog. */
  deadmanIntervalMs?: number;
  /**
   * Optional Bearer admin token required for `/deadman/*` HTTP endpoints.
   * When omitted, `/deadman/*` endpoints are restricted to loopback clients only.
   */
  adminToken?: string;
}

export interface RelayListenInfo {
  host: string;
  port: number;
  url: string;
  wsUrl: string;
}

export interface RelayServer {
  readonly httpServer: http.Server;
  readonly deadman: DeadManWatchdog;
  listen(): Promise<RelayListenInfo>;
  close(): Promise<void>;
  getStats(): RelayStats;
}

interface InviteRecord {
  inviteId: string;
  tokenHash: string;
  expiresAt: number;
  maxUses: number;
  uses: number;
}

interface ConnectionState {
  ws: WsConnection;
  ip: string;
  nonce: string;
  role: PeerRole | null;
  nodeId: string | null;
  peerId: string | null;
  authTimer: ReturnType<typeof setTimeout> | null;
  windowStartMs: number;
  windowMessages: number;
}

interface ClientSession {
  clientId: string;
  nodeId: string;
  x25519PublicKey: string;
  conn: ConnectionState;
}

interface NodeSession {
  nodeId: string;
  ed25519PublicKey: string;
  x25519PublicKey: string;
  conn: ConnectionState;
  allowedClientHashes: Set<string>;
  invites: Map<string, InviteRecord>;
  clients: Map<string, ClientSession>;
}

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 4320;
const DEFAULT_MAX_CONNECTIONS = 1000;
const DEFAULT_MAX_CONNECTIONS_PER_IP = 50;
const DEFAULT_MAX_MESSAGES_PER_WINDOW = 200;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 10_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 60_000;
const DEFAULT_AUTH_TIMEOUT_MS = 15_000;
const DEFAULT_INVITE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_MAX_INVITE_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_INVITES_PER_NODE = 64;
const DEFAULT_MAX_CLIENTS_PER_NODE = 32;
const DEFAULT_DEADMAN_INTERVAL_MS = 15_000;
const MAX_DEADMAN_BODY_BYTES = 16 * 1024;
const MAX_DEADMAN_TARGETS = 16;
const MAX_DEADMAN_NODE_ID_LENGTH = 128;

class HttpRequestError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

function isLoopbackAddress(ip: string | undefined): boolean {
  if (!ip) {
    return false;
  }
  const normalized = ip.trim().toLowerCase();
  return normalized === "127.0.0.1" || normalized === "::1" || normalized === "::ffff:127.0.0.1";
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body, "utf8"),
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const contentLengthHeader = req.headers["content-length"];
  if (contentLengthHeader !== undefined) {
    const rawLen = Array.isArray(contentLengthHeader) ? contentLengthHeader[0] : contentLengthHeader;
    const declaredLen = Number(rawLen);
    if (!Number.isInteger(declaredLen) || declaredLen < 0) {
      return Promise.reject(new HttpRequestError(400, "invalid_body", "Invalid Content-Length header"));
    }
    if (declaredLen > maxBytes) {
      req.pause();
      return Promise.reject(
        new HttpRequestError(413, "payload_too_large", `Request body exceeds ${maxBytes} bytes limit`),
      );
    }
  }

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const finishError = (err: Error) => {
      if (settled) return;
      settled = true;
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
      reject(err);
    };

    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        chunks.length = 0;
        req.pause();
        finishError(
          new HttpRequestError(413, "payload_too_large", `Request body exceeds ${maxBytes} bytes limit`),
        );
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      req.off("data", onData);
      req.off("error", onError);
      req.off("aborted", onAborted);
      const raw = Buffer.concat(chunks, totalBytes).toString("utf8").trim();
      if (!raw) {
        reject(new HttpRequestError(400, "invalid_body", "Request body must be non-empty JSON"));
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new HttpRequestError(400, "invalid_json", "Request body is not valid JSON"));
      }
    };

    const onError = (err: Error) => {
      finishError(new HttpRequestError(400, "invalid_body", err.message || "Failed to read request body"));
    };

    const onAborted = () => {
      finishError(new HttpRequestError(400, "request_aborted", "Request aborted before body completed"));
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
  });
}

function parseDeadManRuleInput(body: unknown): DeadManRule {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpRequestError(400, "invalid_rule", "Dead-man rule body must be a JSON object");
  }
  const input = body as Record<string, unknown>;

  if (typeof input.nodeId !== "string") {
    throw new HttpRequestError(400, "invalid_rule", "nodeId must be a non-empty string");
  }
  const nodeId = input.nodeId.trim();
  if (!nodeId || nodeId.length > MAX_DEADMAN_NODE_ID_LENGTH) {
    throw new HttpRequestError(
      400,
      "invalid_rule",
      `nodeId must be between 1 and ${MAX_DEADMAN_NODE_ID_LENGTH} characters`,
    );
  }

  if (typeof input.graceSeconds !== "number" || !Number.isFinite(input.graceSeconds) || input.graceSeconds <= 0) {
    throw new HttpRequestError(400, "invalid_rule", "graceSeconds must be a positive finite number");
  }
  if (
    typeof input.cooldownSeconds !== "number" ||
    !Number.isFinite(input.cooldownSeconds) ||
    input.cooldownSeconds < 0
  ) {
    throw new HttpRequestError(400, "invalid_rule", "cooldownSeconds must be a non-negative finite number");
  }

  let schedule: DeadManSchedule = { alwaysActive: true };
  if (input.schedule !== undefined) {
    if (!input.schedule || typeof input.schedule !== "object" || Array.isArray(input.schedule)) {
      throw new HttpRequestError(400, "invalid_rule", "schedule must be an object");
    }
    const rawSchedule = input.schedule as Record<string, unknown>;
    schedule = {
      ...(rawSchedule.alwaysActive !== undefined ? { alwaysActive: Boolean(rawSchedule.alwaysActive) } : {}),
      ...(rawSchedule.startHour !== undefined ? { startHour: rawSchedule.startHour as number } : {}),
      ...(rawSchedule.endHour !== undefined ? { endHour: rawSchedule.endHour as number } : {}),
      ...(rawSchedule.timezoneOffsetMinutes !== undefined
        ? { timezoneOffsetMinutes: rawSchedule.timezoneOffsetMinutes as number }
        : {}),
    };
  }

  if (input.enabled !== undefined && typeof input.enabled !== "boolean") {
    throw new HttpRequestError(400, "invalid_rule", "enabled must be a boolean");
  }
  const enabled = input.enabled === undefined ? true : input.enabled;

  if (!Array.isArray(input.targets)) {
    throw new HttpRequestError(400, "invalid_rule", "targets must be an array");
  }
  if (input.targets.length > MAX_DEADMAN_TARGETS) {
    throw new HttpRequestError(400, "invalid_rule", `targets cannot exceed ${MAX_DEADMAN_TARGETS} entries`);
  }

  const targets: DeadManTarget[] = input.targets.map((rawTarget) => {
    if (!rawTarget || typeof rawTarget !== "object" || Array.isArray(rawTarget)) {
      throw new HttpRequestError(400, "invalid_rule", "Each target must be an object");
    }
    const target = rawTarget as Record<string, unknown>;
    if (target.kind === "webhook") {
      if (typeof target.url !== "string") {
        throw new HttpRequestError(400, "invalid_rule", "Webhook target requires a url string");
      }
      const validatedUrl = validateDeadManWebhookUrl(target.url);
      return { kind: "webhook", url: validatedUrl };
    }
    if (target.kind === "pushover") {
      if (typeof target.appToken !== "string" || typeof target.userKey !== "string") {
        throw new HttpRequestError(400, "invalid_rule", "Pushover target requires appToken and userKey strings");
      }
      let validatedUrl: string | undefined;
      if (target.url !== undefined) {
        if (typeof target.url !== "string") {
          throw new HttpRequestError(400, "invalid_rule", "Pushover target url must be a string when provided");
        }
        validatedUrl = validateDeadManWebhookUrl(target.url);
      }
      return {
        kind: "pushover",
        ...(validatedUrl !== undefined ? { url: validatedUrl } : {}),
        appToken: target.appToken,
        userKey: target.userKey,
      };
    }
    throw new HttpRequestError(400, "invalid_rule", `Unsupported target kind: ${String(target.kind)}`);
  });

  return {
    nodeId,
    graceSeconds: input.graceSeconds,
    cooldownSeconds: input.cooldownSeconds,
    schedule,
    targets,
    enabled,
  };
}

function extractClientIp(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const xff = req.headers["x-forwarded-for"];
    if (typeof xff === "string" && xff.trim().length > 0) {
      const first = xff.split(",")[0]?.trim();
      if (first) {
        return first;
      }
    }
  }
  return req.socket.remoteAddress ?? "unknown";
}

function sendRelayMessage(ws: WsConnection, message: RelayToPeerMessage): void {
  ws.sendJson(message);
}

function sendRelayError(ws: WsConnection, code: RelayErrorCode, message: string, fatal = false): void {
  sendRelayMessage(ws, { type: "error", code, message, ...(fatal ? { fatal: true } : {}) });
}

/**
 * Create a standalone, in-memory, blind E2EE P2P signaling & opaque envelope relay server.
 *
 * Security model:
 * - Zero disk persistence (ephemeral in-memory routing tables only).
 * - Never handles video/audio media streams (WebRTC P2P flows directly between peers).
 * - Never inspects, parses, or decrypts `e2ee` envelopes.
 */
export function createRelayServer(options: RelayServerOptions = {}): RelayServer {
  const host = options.host ?? DEFAULT_HOST;
  const port = options.port ?? DEFAULT_PORT;
  const iceServers = options.iceServers ?? [];
  const maxConnections = options.maxConnections ?? DEFAULT_MAX_CONNECTIONS;
  const maxConnectionsPerIp = options.maxConnectionsPerIp ?? DEFAULT_MAX_CONNECTIONS_PER_IP;
  const maxMessagesPerWindow = options.maxMessagesPerWindow ?? DEFAULT_MAX_MESSAGES_PER_WINDOW;
  const rateLimitWindowMs = options.rateLimitWindowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS;
  const maxPayloadBytes = options.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
  const authTimeoutMs = options.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS;
  const defaultInviteTtlMs = options.defaultInviteTtlMs ?? DEFAULT_INVITE_TTL_MS;
  const maxInviteTtlMs = options.maxInviteTtlMs ?? DEFAULT_MAX_INVITE_TTL_MS;
  const maxInvitesPerNode = options.maxInvitesPerNode ?? DEFAULT_MAX_INVITES_PER_NODE;
  const maxClientsPerNode = options.maxClientsPerNode ?? DEFAULT_MAX_CLIENTS_PER_NODE;
  const trustProxy = options.trustProxy ?? false;
  const onEnvelopeForwarded = options.onEnvelopeForwarded;
  const deadman = new DeadManWatchdog(options.deadman);
  const deadmanIntervalMs = options.deadmanIntervalMs ?? DEFAULT_DEADMAN_INTERVAL_MS;
  const adminToken = options.adminToken?.trim() || null;

  const startedAtMs = Date.now();
  const connections = new Set<ConnectionState>();
  const connectionsByIp = new Map<string, number>();
  const nodes = new Map<string, NodeSession>();

  function countClientsOnline(): number {
    let total = 0;
    for (const node of nodes.values()) {
      total += node.clients.size;
    }
    return total;
  }

  function getStats(): RelayStats {
    return {
      ok: true,
      nodesOnline: nodes.size,
      clientsOnline: countClientsOnline(),
      uptimeSec: Math.floor((Date.now() - startedAtMs) / 1000),
    };
  }

  function pruneExpiredInvites(node: NodeSession, nowMs: number): void {
    for (const [inviteId, invite] of node.invites) {
      if (invite.expiresAt <= nowMs || invite.uses >= invite.maxUses) {
        node.invites.delete(inviteId);
      }
    }
  }

  function cleanupNodeSession(node: NodeSession, reason: string): void {
    const wasActive = nodes.get(node.nodeId) === node;
    if (wasActive) {
      nodes.delete(node.nodeId);
      if (reason !== "node_replaced") {
        deadman.recordOffline(node.nodeId);
      }
    }
    for (const client of node.clients.values()) {
      sendRelayMessage(client.conn.ws, {
        type: "peer_left",
        nodeId: node.nodeId,
        peerId: node.nodeId,
        role: "node",
        reason,
      });
      client.conn.ws.close(WS_CLOSE.GOING_AWAY, "Node disconnected");
    }
    node.clients.clear();
    node.invites.clear();
  }

  function cleanupConnection(conn: ConnectionState, reason: string): void {
    if (conn.authTimer !== null) {
      clearTimeout(conn.authTimer);
      conn.authTimer = null;
    }

    if (connections.delete(conn)) {
      const current = connectionsByIp.get(conn.ip) ?? 0;
      if (current <= 1) {
        connectionsByIp.delete(conn.ip);
      } else {
        connectionsByIp.set(conn.ip, current - 1);
      }
    }

    if (conn.role === "node" && conn.nodeId) {
      const node = nodes.get(conn.nodeId);
      if (node && node.conn === conn) {
        cleanupNodeSession(node, reason);
      }
    } else if (conn.role === "client" && conn.nodeId && conn.peerId) {
      const node = nodes.get(conn.nodeId);
      if (node) {
        const client = node.clients.get(conn.peerId);
        if (client && client.conn === conn) {
          node.clients.delete(conn.peerId);
          sendRelayMessage(node.conn.ws, {
            type: "peer_left",
            nodeId: node.nodeId,
            peerId: conn.peerId,
            role: "client",
            reason,
          });
        }
      }
    }
  }

  function checkRateLimit(conn: ConnectionState): boolean {
    const now = Date.now();
    if (now - conn.windowStartMs >= rateLimitWindowMs) {
      conn.windowStartMs = now;
      conn.windowMessages = 1;
      return true;
    }
    conn.windowMessages += 1;
    return conn.windowMessages <= maxMessagesPerWindow;
  }

  function handleRegisterNode(conn: ConnectionState, msg: RegisterNodeMessage): void {
    if (conn.role !== null) {
      sendRelayError(conn.ws, "ALREADY_REGISTERED", "Connection is already registered");
      return;
    }

    const challenge = buildNodeRegistrationChallenge(conn.nonce, msg.nodeId);
    const validSig = verifyChallenge(challenge, msg.signature, msg.ed25519PublicKey);
    if (!validSig) {
      sendRelayError(conn.ws, "INVALID_SIGNATURE", "Ed25519 challenge signature verification failed", true);
      conn.ws.close(WS_CLOSE.POLICY_VIOLATION, "Invalid signature");
      return;
    }

    const existing = nodes.get(msg.nodeId);
    if (existing) {
      if (!timingSafeEqualStrings(existing.ed25519PublicKey, msg.ed25519PublicKey)) {
        sendRelayError(conn.ws, "NODE_ID_CONFLICT", "nodeId is already registered with a different Ed25519 key", true);
        conn.ws.close(WS_CLOSE.POLICY_VIOLATION, "Node ID conflict");
        return;
      }
      // Same verified Ed25519 key reconnecting: cleanly supersede prior socket.
      cleanupNodeSession(existing, "node_replaced");
      existing.conn.ws.close(WS_CLOSE.GOING_AWAY, "Superseded by newer node session");
    }

    if (conn.authTimer !== null) {
      clearTimeout(conn.authTimer);
      conn.authTimer = null;
    }

    conn.role = "node";
    conn.nodeId = msg.nodeId;
    conn.peerId = msg.nodeId;

    const allowedHashes = new Set((msg.allowedClientHashes ?? []).map((h) => h.toLowerCase()));
    const nodeSession: NodeSession = {
      nodeId: msg.nodeId,
      ed25519PublicKey: msg.ed25519PublicKey,
      x25519PublicKey: msg.x25519PublicKey,
      conn,
      allowedClientHashes: allowedHashes,
      invites: new Map(),
      clients: new Map(),
    };
    nodes.set(msg.nodeId, nodeSession);
    deadman.recordOnline(msg.nodeId);

    sendRelayMessage(conn.ws, {
      type: "registered",
      role: "node",
      nodeId: msg.nodeId,
      peerId: msg.nodeId,
    });
  }

  function handleRegisterInvite(conn: ConnectionState, msg: RegisterInviteMessage): void {
    if (conn.role !== "node" || !conn.nodeId) {
      sendRelayError(conn.ws, "FORBIDDEN", "Only registered nodes can register invites");
      return;
    }
    const node = nodes.get(conn.nodeId);
    if (!node || node.conn !== conn) {
      sendRelayError(conn.ws, "AUTH_REQUIRED", "Node session not active");
      return;
    }

    const now = Date.now();
    pruneExpiredInvites(node, now);

    if (!node.invites.has(msg.inviteId) && node.invites.size >= maxInvitesPerNode) {
      sendRelayError(conn.ws, "LIMIT_EXCEEDED", "Maximum active invites per node reached");
      return;
    }

    const requestedExpiry = msg.expiresAt ?? now + defaultInviteTtlMs;
    const clampedExpiry = Math.min(requestedExpiry, now + maxInviteTtlMs);
    if (clampedExpiry <= now) {
      sendRelayError(conn.ws, "INVALID_MESSAGE", "Invite expiresAt must be in the future");
      return;
    }

    const maxUses = msg.maxUses ?? 1;
    node.invites.set(msg.inviteId, {
      inviteId: msg.inviteId,
      tokenHash: msg.tokenHash.toLowerCase(),
      expiresAt: clampedExpiry,
      maxUses,
      uses: 0,
    });

    sendRelayMessage(conn.ws, {
      type: "invite_registered",
      inviteId: msg.inviteId,
      expiresAt: clampedExpiry,
      maxUses,
    });
  }

  function handleRevokeInvite(conn: ConnectionState, msg: RevokeInviteMessage): void {
    if (conn.role !== "node" || !conn.nodeId) {
      sendRelayError(conn.ws, "FORBIDDEN", "Only registered nodes can revoke invites");
      return;
    }
    const node = nodes.get(conn.nodeId);
    if (!node || node.conn !== conn) {
      sendRelayError(conn.ws, "AUTH_REQUIRED", "Node session not active");
      return;
    }
    node.invites.delete(msg.inviteId);
    sendRelayMessage(conn.ws, {
      type: "invite_revoked",
      inviteId: msg.inviteId,
    });
  }

  function handleUpdateAllowlist(conn: ConnectionState, msg: UpdateAllowlistMessage): void {
    if (conn.role !== "node" || !conn.nodeId) {
      sendRelayError(conn.ws, "FORBIDDEN", "Only registered nodes can update allowlist");
      return;
    }
    const node = nodes.get(conn.nodeId);
    if (!node || node.conn !== conn) {
      sendRelayError(conn.ws, "AUTH_REQUIRED", "Node session not active");
      return;
    }
    node.allowedClientHashes = new Set(msg.allowedClientHashes.map((h) => h.toLowerCase()));
    sendRelayMessage(conn.ws, {
      type: "allowlist_updated",
      count: node.allowedClientHashes.size,
    });
  }

  function handleConnectClient(conn: ConnectionState, msg: ConnectClientMessage): void {
    if (conn.role !== null) {
      sendRelayError(conn.ws, "ALREADY_REGISTERED", "Connection is already registered");
      return;
    }

    const node = nodes.get(msg.nodeId);
    if (!node) {
      sendRelayError(conn.ws, "NODE_OFFLINE", "Target node is not currently online", true);
      conn.ws.close(WS_CLOSE.POLICY_VIOLATION, "Node offline");
      return;
    }

    if (node.clients.size >= maxClientsPerNode) {
      sendRelayError(conn.ws, "LIMIT_EXCEEDED", "Target node has reached maximum concurrent clients", true);
      conn.ws.close(WS_CLOSE.POLICY_VIOLATION, "Client limit reached");
      return;
    }

    if (node.clients.has(msg.clientId)) {
      sendRelayError(conn.ws, "CLIENT_ID_CONFLICT", "clientId is already connected to this node", true);
      conn.ws.close(WS_CLOSE.POLICY_VIOLATION, "Client ID conflict");
      return;
    }

    const now = Date.now();
    pruneExpiredInvites(node, now);

    let authorized = false;
    let usedInviteId: string | undefined;

    if (msg.inviteId !== undefined) {
      const invite = node.invites.get(msg.inviteId);
      if (invite && invite.expiresAt > now && invite.uses < invite.maxUses && msg.proof !== undefined) {
        const expectedProof = computeInviteProof(invite.tokenHash, conn.nonce, msg.nodeId, msg.clientId);
        if (timingSafeEqualStrings(msg.proof, expectedProof)) {
          authorized = true;
          usedInviteId = invite.inviteId;
          invite.uses += 1;
          if (invite.uses >= invite.maxUses) {
            node.invites.delete(invite.inviteId);
          }
        }
      }
    } else if (msg.joinTokenHash !== undefined && node.allowedClientHashes.size > 0) {
      // Iterate all allowlist hashes without short-circuiting to avoid membership timing leaks.
      let matched = false;
      for (const allowedHash of node.allowedClientHashes) {
        if (timingSafeEqualStrings(msg.joinTokenHash, allowedHash)) {
          matched = true;
        }
      }
      authorized = matched;
    }

    if (!authorized) {
      sendRelayError(conn.ws, "UNAUTHORIZED", "Invalid invite proof or join token hash", true);
      conn.ws.close(WS_CLOSE.POLICY_VIOLATION, "Unauthorized");
      return;
    }

    if (conn.authTimer !== null) {
      clearTimeout(conn.authTimer);
      conn.authTimer = null;
    }

    conn.role = "client";
    conn.nodeId = node.nodeId;
    conn.peerId = msg.clientId;

    const clientSession: ClientSession = {
      clientId: msg.clientId,
      nodeId: node.nodeId,
      x25519PublicKey: msg.clientX25519PublicKey,
      conn,
    };
    node.clients.set(msg.clientId, clientSession);

    sendRelayMessage(conn.ws, {
      type: "registered",
      role: "client",
      nodeId: node.nodeId,
      peerId: msg.clientId,
      nodeX25519PublicKey: node.x25519PublicKey,
      nodeEd25519PublicKey: node.ed25519PublicKey,
    });

    sendRelayMessage(node.conn.ws, {
      type: "peer_joined",
      nodeId: node.nodeId,
      peerId: msg.clientId,
      role: "client",
      x25519PublicKey: msg.clientX25519PublicKey,
      ...(usedInviteId ? { inviteId: usedInviteId } : {}),
    });

    sendRelayMessage(conn.ws, {
      type: "peer_joined",
      nodeId: node.nodeId,
      peerId: node.nodeId,
      role: "node",
      x25519PublicKey: node.x25519PublicKey,
    });
  }

  function resolveRoutingTarget(conn: ConnectionState, targetId: string): WsConnection | null {
    if (!conn.role || !conn.nodeId || !conn.peerId) {
      sendRelayError(conn.ws, "AUTH_REQUIRED", "Must register as node or client before sending messages");
      return null;
    }

    const node = nodes.get(conn.nodeId);
    if (!node) {
      sendRelayError(conn.ws, "NODE_OFFLINE", "Associated node is no longer online");
      return null;
    }

    if (conn.role === "client") {
      if (targetId !== node.nodeId) {
        sendRelayError(conn.ws, "FORBIDDEN", "Clients may only send messages to their paired node");
        return null;
      }
      return node.conn.ws;
    }

    // Sender is node: only route to a client currently connected to this node.
    const targetClient = node.clients.get(targetId);
    if (!targetClient) {
      sendRelayError(conn.ws, "TARGET_NOT_FOUND", `Client '${targetId}' is not connected to this node`);
      return null;
    }
    return targetClient.conn.ws;
  }

  function handleSignal(conn: ConnectionState, msg: OutboundSignalMessage): void {
    const targetWs = resolveRoutingTarget(conn, msg.to);
    if (!targetWs || !conn.peerId) {
      return;
    }
    sendRelayMessage(targetWs, {
      type: "signal",
      from: conn.peerId,
      to: msg.to,
      signalType: msg.signalType,
      payload: msg.payload,
    });
  }

  function handleE2ee(conn: ConnectionState, msg: OutboundE2eeMessage): void {
    const targetWs = resolveRoutingTarget(conn, msg.to);
    if (!targetWs || !conn.peerId || !conn.nodeId) {
      return;
    }
    // Blind forwarding: envelope ciphertext is never decrypted, logged, or inspected.
    sendRelayMessage(targetWs, {
      type: "e2ee",
      from: conn.peerId,
      to: msg.to,
      ...(msg.requestId !== undefined ? { requestId: msg.requestId } : {}),
      envelope: msg.envelope,
    });
    if (onEnvelopeForwarded) {
      onEnvelopeForwarded({
        nodeId: conn.nodeId,
        from: conn.peerId,
        to: msg.to,
        byteLength: Buffer.byteLength(msg.envelope.ct, "ascii"),
      });
    }
  }

  function handleIncomingMessage(conn: ConnectionState, data: string | Buffer, isBinary: boolean): void {
    if (!checkRateLimit(conn)) {
      sendRelayError(conn.ws, "RATE_LIMITED", "Message rate limit exceeded", true);
      conn.ws.close(WS_CLOSE.POLICY_VIOLATION, "Rate limit exceeded");
      return;
    }

    if (isBinary || typeof data !== "string") {
      sendRelayError(conn.ws, "INVALID_MESSAGE", "Relay protocol expects UTF-8 JSON text frames");
      return;
    }

    const parsed = parsePeerToRelayMessage(data);
    if (!parsed.ok) {
      sendRelayError(conn.ws, parsed.code, parsed.error);
      return;
    }

    const msg = parsed.message;
    if (conn.role === "node" && conn.nodeId && nodes.get(conn.nodeId)?.conn === conn) {
      deadman.recordHeartbeat(conn.nodeId);
    }
    switch (msg.type) {
      case "register_node":
        handleRegisterNode(conn, msg);
        return;
      case "register_invite":
        handleRegisterInvite(conn, msg);
        return;
      case "revoke_invite":
        handleRevokeInvite(conn, msg);
        return;
      case "update_allowlist":
        handleUpdateAllowlist(conn, msg);
        return;
      case "connect_client":
        handleConnectClient(conn, msg);
        return;
      case "signal":
        handleSignal(conn, msg);
        return;
      case "e2ee":
        handleE2ee(conn, msg);
        return;
    }
  }

  function authorizeDeadManRequest(req: IncomingMessage, res: ServerResponse): boolean {
    if (adminToken !== null) {
      const authHeader = req.headers.authorization;
      if (typeof authHeader !== "string" || !authHeader.toLowerCase().startsWith("bearer ")) {
        sendJson(res, 401, { error: "unauthorized", message: "Valid Bearer admin token required" });
        return false;
      }
      const providedToken = authHeader.slice(7).trim();
      if (!providedToken || !timingSafeEqualStrings(providedToken, adminToken)) {
        sendJson(res, 401, { error: "unauthorized", message: "Valid Bearer admin token required" });
        return false;
      }
      return true;
    }

    const remoteAddr = req.socket.remoteAddress;
    const clientIp = extractClientIp(req, trustProxy);
    if (!isLoopbackAddress(remoteAddr) || !isLoopbackAddress(clientIp)) {
      sendJson(res, 403, {
        error: "forbidden",
        message: "Dead-man admin endpoints are restricted to loopback unless adminToken is configured",
      });
      return false;
    }
    return true;
  }

  async function handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const urlPath = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (req.method === "GET" && urlPath === "/health") {
      sendJson(res, 200, getStats());
      return;
    }

    if (req.method === "GET" && urlPath === "/deadman/status") {
      if (!authorizeDeadManRequest(req, res)) {
        return;
      }
      sendJson(res, 200, {
        ok: true,
        states: deadman.listStates(),
      });
      return;
    }

    if (req.method === "POST" && urlPath === "/deadman/rules") {
      if (!authorizeDeadManRequest(req, res)) {
        return;
      }
      try {
        const body = await readJsonBody(req, MAX_DEADMAN_BODY_BYTES);
        const rule = parseDeadManRuleInput(body);
        deadman.configureRule(rule);
        const configured = deadman.getRule(rule.nodeId);
        const state = deadman.getState(rule.nodeId);
        sendJson(res, 200, {
          ok: true,
          nodeId: configured?.nodeId ?? rule.nodeId,
          enabled: configured?.enabled ?? rule.enabled,
          graceSeconds: configured?.graceSeconds ?? rule.graceSeconds,
          cooldownSeconds: configured?.cooldownSeconds ?? rule.cooldownSeconds,
          schedule: configured?.schedule ?? rule.schedule,
          targetCount: configured?.targets.length ?? rule.targets.length,
          state: state ?? null,
        });
      } catch (err: unknown) {
        if (err instanceof HttpRequestError) {
          sendJson(
            res,
            err.statusCode,
            { error: err.code, message: err.message },
            err.statusCode === 413 ? { Connection: "close" } : undefined,
          );
          return;
        }
        const message = err instanceof Error ? err.message : "Invalid dead-man rule";
        sendJson(res, 400, { error: "invalid_rule", message });
      }
      return;
    }

    if (req.method === "DELETE" && urlPath.startsWith("/deadman/rules/")) {
      if (!authorizeDeadManRequest(req, res)) {
        return;
      }
      const rawNodeId = urlPath.slice("/deadman/rules/".length);
      if (!rawNodeId || rawNodeId.includes("/")) {
        sendJson(res, 400, { error: "invalid_node_id", message: "Invalid nodeId path parameter" });
        return;
      }
      let nodeId: string;
      try {
        nodeId = decodeURIComponent(rawNodeId).trim();
      } catch {
        sendJson(res, 400, { error: "invalid_node_id", message: "Malformed URL-encoded nodeId" });
        return;
      }
      if (!nodeId || nodeId.length > MAX_DEADMAN_NODE_ID_LENGTH) {
        sendJson(res, 400, { error: "invalid_node_id", message: "nodeId must be a non-empty string" });
        return;
      }
      const removed = deadman.removeRule(nodeId);
      if (!removed) {
        sendJson(res, 404, { ok: false, error: "not_found", nodeId, removed: false });
        return;
      }
      sendJson(res, 200, { ok: true, nodeId, removed: true });
      return;
    }

    sendJson(res, 404, { error: "not_found" });
  }

  const httpServer = http.createServer((req: IncomingMessage, res: ServerResponse) => {
    void handleHttpRequest(req, res).catch(() => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: "internal_error" });
      }
    });
  });

  httpServer.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const urlPath = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (urlPath !== "/ws") {
      rejectUpgrade(socket, 404, "Not Found");
      return;
    }

    if (connections.size >= maxConnections) {
      rejectUpgrade(socket, 503, "Service Unavailable", "Relay connection capacity reached");
      return;
    }

    const ip = extractClientIp(req, trustProxy);
    const ipCount = connectionsByIp.get(ip) ?? 0;
    if (ipCount >= maxConnectionsPerIp) {
      rejectUpgrade(socket, 429, "Too Many Requests", "Per-IP connection limit reached");
      return;
    }

    const ws = upgradeHttpToWebSocket(req, socket, head, { maxPayloadBytes });
    if (!ws) {
      return;
    }

    const conn: ConnectionState = {
      ws,
      ip,
      nonce: randomBytes(32).toString("hex"),
      role: null,
      nodeId: null,
      peerId: null,
      authTimer: null,
      windowStartMs: Date.now(),
      windowMessages: 0,
    };

    connections.add(conn);
    connectionsByIp.set(ip, ipCount + 1);

    conn.authTimer = setTimeout(() => {
      if (conn.role === null && conn.ws.isOpen) {
        sendRelayError(conn.ws, "AUTH_TIMEOUT", "Authentication timeout", true);
        conn.ws.close(WS_CLOSE.POLICY_VIOLATION, "Auth timeout");
      }
    }, authTimeoutMs);
    conn.authTimer.unref();

    ws.on("message", (data: string | Buffer, isBinary: boolean) => {
      handleIncomingMessage(conn, data, isBinary);
    });

    ws.on("ping", () => {
      if (conn.role === "node" && conn.nodeId && nodes.get(conn.nodeId)?.conn === conn) {
        deadman.recordHeartbeat(conn.nodeId);
      }
    });

    ws.on("pong", () => {
      if (conn.role === "node" && conn.nodeId && nodes.get(conn.nodeId)?.conn === conn) {
        deadman.recordHeartbeat(conn.nodeId);
      }
    });

    ws.on("close", (_code: number, reason: string) => {
      cleanupConnection(conn, reason || "disconnected");
    });

    ws.on("error", () => {
      cleanupConnection(conn, "socket_error");
    });

    sendRelayMessage(ws, {
      type: "hello",
      protocolVersion: RELAY_PROTOCOL_VERSION,
      serverVersion: RELAY_SERVER_VERSION,
      nonce: conn.nonce,
      iceServers,
      maxPayloadBytes,
    });
  });

  const heartbeatTimer = setInterval(() => {
    const now = Date.now();
    for (const conn of connections) {
      if (!conn.ws.isOpen) {
        continue;
      }
      if (conn.ws.awaitingPong && now - conn.ws.lastPongAt > heartbeatTimeoutMs) {
        conn.ws.terminate();
        continue;
      }
      conn.ws.sendPing();
    }
  }, heartbeatIntervalMs);
  heartbeatTimer.unref();

  return {
    httpServer,
    deadman,
    getStats,
    listen(): Promise<RelayListenInfo> {
      return new Promise((resolve, reject) => {
        const onError = (err: Error) => {
          httpServer.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          httpServer.off("error", onError);
          deadman.start(deadmanIntervalMs);
          const addr = httpServer.address() as AddressInfo;
          const boundHost = addr.address === "::" ? "127.0.0.1" : addr.address;
          const urlHost = boundHost.includes(":") ? `[${boundHost}]` : boundHost;
          resolve({
            host: boundHost,
            port: addr.port,
            url: `http://${urlHost}:${addr.port}`,
            wsUrl: `ws://${urlHost}:${addr.port}/ws`,
          });
        };
        httpServer.once("error", onError);
        httpServer.once("listening", onListening);
        httpServer.listen(port, host);
      });
    },
    close(): Promise<void> {
      deadman.stop();
      clearInterval(heartbeatTimer);
      for (const conn of [...connections]) {
        if (conn.authTimer !== null) {
          clearTimeout(conn.authTimer);
          conn.authTimer = null;
        }
        conn.ws.close(WS_CLOSE.GOING_AWAY, "Server shutting down");
        conn.ws.terminate();
      }
      connections.clear();
      connectionsByIp.clear();
      nodes.clear();

      return new Promise((resolve) => {
        if (!httpServer.listening) {
          resolve();
          return;
        }
        httpServer.close(() => {
          resolve();
        });
      });
    },
  };
}

function parsePositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`Environment variable ${name} must be a positive integer`);
  }
  return value;
}

async function runCli(): Promise<void> {
  const host = process.env.HOST?.trim() || DEFAULT_HOST;
  const port = parsePositiveIntEnv("PORT", DEFAULT_PORT);
  const iceServers = parseIceServersJson(process.env.RELAY_ICE_SERVERS_JSON);
  const maxConnections = parsePositiveIntEnv("RELAY_MAX_CONNECTIONS", DEFAULT_MAX_CONNECTIONS);
  const maxConnectionsPerIp = parsePositiveIntEnv("RELAY_MAX_CONNECTIONS_PER_IP", DEFAULT_MAX_CONNECTIONS_PER_IP);
  const maxPayloadBytes = parsePositiveIntEnv("RELAY_MAX_PAYLOAD_BYTES", DEFAULT_MAX_PAYLOAD_BYTES);
  const maxMessagesPerWindow = parsePositiveIntEnv("RELAY_MAX_MESSAGES_PER_WINDOW", DEFAULT_MAX_MESSAGES_PER_WINDOW);
  const rateLimitWindowMs = parsePositiveIntEnv("RELAY_RATE_LIMIT_WINDOW_MS", DEFAULT_RATE_LIMIT_WINDOW_MS);
  const trustProxy = process.env.RELAY_TRUST_PROXY === "1" || process.env.RELAY_TRUST_PROXY === "true";
  const deadmanIntervalMs = parsePositiveIntEnv("RELAY_DEADMAN_INTERVAL_MS", DEFAULT_DEADMAN_INTERVAL_MS);
  const adminToken = process.env.RELAY_ADMIN_TOKEN?.trim() || undefined;

  const relay = createRelayServer({
    host,
    port,
    iceServers,
    maxConnections,
    maxConnectionsPerIp,
    maxPayloadBytes,
    maxMessagesPerWindow,
    rateLimitWindowMs,
    trustProxy,
    deadmanIntervalMs,
    adminToken,
  });

  const info = await relay.listen();
  console.log(
    `[cunea-relay] listening on ${info.url} (ws: ${info.wsUrl}, maxConnections=${maxConnections}, iceServers=${iceServers.length})`,
  );

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(`[cunea-relay] received ${signal}, shutting down...`);
    await relay.close();
    process.exit(0);
  };

  process.once("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.once("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli().catch((err: unknown) => {
    console.error("[cunea-relay] fatal error:", err);
    process.exit(1);
  });
}
