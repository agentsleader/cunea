import { isIP } from "node:net";

const DEFAULT_WATCHDOG_INTERVAL_MS = 15_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 8_000;
const DEFAULT_PUSHOVER_API_URL = "https://api.pushover.net/1/messages.json";
const CONTROL_OR_WHITESPACE_RE = /[\u0000-\u0020\u007f]/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "::1"]);
const BLOCKED_METADATA_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
]);

export interface DeadManSchedule {
  alwaysActive?: boolean;
  /** Inclusive start hour (0-23) in the schedule timezone. */
  startHour?: number;
  /** Exclusive end hour (0-23) in the schedule timezone. Supports overnight wrap (e.g., 20 -> 7). */
  endHour?: number;
  /** Offset from UTC in minutes (e.g., -300 for UTC-5, +60 for UTC+1). Defaults to 0 (UTC). */
  timezoneOffsetMinutes?: number;
}

export interface DeadManTarget {
  kind: "webhook" | "pushover";
  url?: string;
  appToken?: string;
  userKey?: string;
}

export interface DeadManRule {
  nodeId: string;
  graceSeconds: number;
  cooldownSeconds: number;
  schedule: DeadManSchedule;
  targets: DeadManTarget[];
  enabled: boolean;
}

export interface DeadManNodeState {
  nodeId: string;
  online: boolean;
  lastSeenMs: number | null;
  alertedAtMs: number | null;
  outageCount: number;
  lastError: string | null;
}

export interface DeadManOutageAlert {
  type: "home_node_offline";
  nodeId: string;
  silentSeconds: number;
  detectedAt: string;
}

export interface DeadManRecoveryAlert {
  type: "home_node_recovered";
  nodeId: string;
  recoveredAt: string;
}

export type DeadManAlertPayload = DeadManOutageAlert | DeadManRecoveryAlert;

export interface DeadManFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

export interface DeadManFetchResponse {
  ok: boolean;
  status: number;
  statusText?: string;
}

export type DeadManFetch = (
  input: string,
  init?: DeadManFetchInit,
) => Promise<DeadManFetchResponse>;

export interface DeadManEvaluationResult {
  outageAlerts: DeadManOutageAlert[];
  recoveryAlerts: DeadManRecoveryAlert[];
  errors: Array<{ nodeId: string; error: string }>;
}

export interface DeadManWatchdogOptions {
  fetchImpl?: DeadManFetch;
  now?: () => number;
  requestTimeoutMs?: number;
  onAlert?: (payload: DeadManAlertPayload) => void;
  onError?: (nodeId: string, error: Error) => void;
}

interface InternalNodeRecord {
  state: DeadManNodeState;
  pendingRecoveryAtMs: number | null;
}

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((segment) => Number(segment));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  // 0.0.0.0/8 (unspecified / "this network")
  if (a === 0) return true;
  // 10.0.0.0/8 (RFC1918)
  if (a === 10) return true;
  // 100.64.0.0/10 (CGNAT / shared address space)
  if (a === 100 && b >= 64 && b <= 127) return true;
  // 127.0.0.0/8 (loopback; exact 127.0.0.1 is handled explicitly before this check)
  if (a === 127) return true;
  // 169.254.0.0/16 (link-local & cloud metadata 169.254.169.254)
  if (a === 169 && b === 254) return true;
  // 172.16.0.0/12 (RFC1918)
  if (a === 172 && b >= 16 && b <= 31) return true;
  // 192.168.0.0/16 (RFC1918)
  if (a === 192 && b === 168) return true;
  // 224.0.0.0/4 (multicast) and 240.0.0.0/4 (reserved/broadcast)
  if (a >= 224) return true;
  return false;
}

function extractMappedIpv4FromIpv6(rawIpv6: string): string | null {
  const lower = rawIpv6.toLowerCase();
  // Dotted form: ::ffff:192.168.1.50
  const dottedMatch = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(lower);
  if (dottedMatch) {
    return dottedMatch[1];
  }
  // Canonical hex form produced by WHATWG URL parser: ::ffff:a9fe:a9fe
  const hexMatch = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (hexMatch) {
    const hi = Number.parseInt(hexMatch[1], 16);
    const lo = Number.parseInt(hexMatch[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return null;
}

function isBlockedIpv6(rawHost: string): boolean {
  const unwrapped =
    rawHost.startsWith("[") && rawHost.endsWith("]")
      ? rawHost.slice(1, -1).toLowerCase()
      : rawHost.toLowerCase();

  // Unspecified address ::
  if (unwrapped === "::" || unwrapped === "0:0:0:0:0:0:0:0") return true;
  // Loopback (exact ::1 is handled explicitly before this check)
  if (unwrapped === "::1" || unwrapped === "0:0:0:0:0:0:0:1") return true;
  // IPv4-mapped IPv6
  const mappedIpv4 = extractMappedIpv4FromIpv6(unwrapped);
  if (mappedIpv4 !== null) {
    return isBlockedIpv4(mappedIpv4);
  }
  // Unique local addresses fc00::/7 (fc00:: - fdff::)
  if (/^f[cd][0-9a-f]{2}:/.test(unwrapped)) return true;
  // Link-local fe80::/10 (fe80:: - febf::)
  if (/^fe[89ab][0-9a-f]:/.test(unwrapped)) return true;
  // Multicast ff00::/8
  if (/^ff[0-9a-f]{2}:/.test(unwrapped)) return true;
  return false;
}

/**
 * Validates an outbound dead-man's switch webhook URL against SSRF and cleartext leakage.
 *
 * - Strictly enforces `https://` for remote hosts.
 * - Allows `http://` ONLY for loopback (`127.0.0.1` / `[::1]`) for local tests.
 * - Rejects embedded URL credentials (`user:pass@host`).
 * - Blocks private RFC1918 (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`),
 *   link-local & cloud metadata (`169.254.0.0/16`), CGNAT, loopback aliases,
 *   and private/link-local IPv6 addresses on remote hosts.
 */
export function validateDeadManWebhookUrl(raw: string): string {
  if (typeof raw !== "string") {
    throw new TypeError("Webhook URL must be a string.");
  }
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_OR_WHITESPACE_RE.test(trimmed)) {
    throw new Error("Webhook URL must be a non-empty URL without whitespace or control characters.");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Webhook URL is malformed.");
  }

  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("Webhook URL must not contain embedded credentials.");
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Unsupported webhook URL scheme: ${parsed.protocol}`);
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!hostname) {
    throw new Error("Webhook URL must include a host.");
  }

  const isLoopback = LOOPBACK_HOSTS.has(hostname);

  if (parsed.protocol === "http:" && !isLoopback) {
    throw new Error("Remote webhook URLs must use https://.");
  }

  if (isLoopback) {
    return parsed.toString();
  }

  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    BLOCKED_METADATA_HOSTS.has(hostname) ||
    hostname.endsWith(".internal")
  ) {
    throw new Error(`Blocked internal or metadata webhook host: ${hostname}`);
  }

  const unwrappedHost =
    hostname.startsWith("[") && hostname.endsWith("]")
      ? hostname.slice(1, -1)
      : hostname;
  const ipVersion = isIP(unwrappedHost);

  if (ipVersion === 4 && isBlockedIpv4(unwrappedHost)) {
    throw new Error(`Blocked private or reserved IPv4 webhook host: ${unwrappedHost}`);
  }
  if (ipVersion === 6 && isBlockedIpv6(unwrappedHost)) {
    throw new Error(`Blocked private or reserved IPv6 webhook host: ${unwrappedHost}`);
  }

  return parsed.toString();
}

function assertValidHour(value: number, fieldName: string): number {
  if (!Number.isInteger(value) || value < 0 || value > 23) {
    throw new RangeError(`${fieldName} must be an integer between 0 and 23.`);
  }
  return value;
}

/**
 * Determines whether `nowMs` falls inside the configured watch schedule.
 *
 * Uses half-open `[startHour, endHour)` hour bounds in the schedule's timezone
 * (`timezoneOffsetMinutes` from UTC, defaulting to 0). Supports overnight wrap
 * such as `startHour: 20, endHour: 7` (active from 20:00 through 06:59).
 */
export function isWithinWatchSchedule(schedule: DeadManSchedule, nowMs: number): boolean {
  if (!Number.isFinite(nowMs)) {
    throw new RangeError("nowMs must be a finite timestamp in milliseconds.");
  }
  if (!schedule || schedule.alwaysActive === true) {
    return true;
  }
  if (schedule.startHour === undefined || schedule.endHour === undefined) {
    return true;
  }

  const startHour = assertValidHour(schedule.startHour, "startHour");
  const endHour = assertValidHour(schedule.endHour, "endHour");

  if (startHour === endHour) {
    return true;
  }

  const offsetMinutes = schedule.timezoneOffsetMinutes ?? 0;
  if (!Number.isFinite(offsetMinutes) || offsetMinutes < -720 || offsetMinutes > 840) {
    throw new RangeError("timezoneOffsetMinutes must be between -720 and 840.");
  }

  const localMs = nowMs + offsetMinutes * 60_000;
  const localHour = new Date(localMs).getUTCHours();

  if (startHour < endHour) {
    return localHour >= startHour && localHour < endHour;
  }
  // Overnight wrap (e.g., 20 -> 7 means >= 20 or < 7)
  return localHour >= startHour || localHour < endHour;
}

function validateRule(rule: DeadManRule): DeadManRule {
  if (!rule || typeof rule !== "object") {
    throw new TypeError("Dead-man rule must be an object.");
  }
  const nodeId = typeof rule.nodeId === "string" ? rule.nodeId.trim() : "";
  if (!nodeId) {
    throw new Error("Dead-man rule requires a non-empty nodeId.");
  }
  if (!Number.isFinite(rule.graceSeconds) || rule.graceSeconds <= 0) {
    throw new RangeError("graceSeconds must be a positive finite number.");
  }
  if (!Number.isFinite(rule.cooldownSeconds) || rule.cooldownSeconds < 0) {
    throw new RangeError("cooldownSeconds must be a non-negative finite number.");
  }

  const schedule: DeadManSchedule = { ...rule.schedule };
  if (schedule.startHour !== undefined) {
    assertValidHour(schedule.startHour, "startHour");
  }
  if (schedule.endHour !== undefined) {
    assertValidHour(schedule.endHour, "endHour");
  }
  if (
    schedule.timezoneOffsetMinutes !== undefined &&
    (!Number.isFinite(schedule.timezoneOffsetMinutes) ||
      schedule.timezoneOffsetMinutes < -720 ||
      schedule.timezoneOffsetMinutes > 840)
  ) {
    throw new RangeError("timezoneOffsetMinutes must be between -720 and 840.");
  }

  if (!Array.isArray(rule.targets)) {
    throw new TypeError("Dead-man rule targets must be an array.");
  }

  const normalizedTargets: DeadManTarget[] = rule.targets.map((target) => {
    if (!target || typeof target !== "object") {
      throw new TypeError("Dead-man target must be an object.");
    }
    if (target.kind === "webhook") {
      if (!target.url) {
        throw new Error("Webhook target requires a url.");
      }
      return {
        kind: "webhook",
        url: validateDeadManWebhookUrl(target.url),
      };
    }
    if (target.kind === "pushover") {
      const appToken = typeof target.appToken === "string" ? target.appToken.trim() : "";
      const userKey = typeof target.userKey === "string" ? target.userKey.trim() : "";
      if (!appToken || !userKey) {
        throw new Error("Pushover target requires non-empty appToken and userKey.");
      }
      const url = target.url
        ? validateDeadManWebhookUrl(target.url)
        : DEFAULT_PUSHOVER_API_URL;
      return {
        kind: "pushover",
        url,
        appToken,
        userKey,
      };
    }
    throw new Error(`Unsupported dead-man target kind: ${String((target as { kind?: unknown }).kind)}`);
  });

  return {
    nodeId,
    graceSeconds: rule.graceSeconds,
    cooldownSeconds: rule.cooldownSeconds,
    schedule,
    targets: normalizedTargets,
    enabled: Boolean(rule.enabled),
  };
}

function formatPushoverBody(
  target: DeadManTarget,
  payload: DeadManAlertPayload,
): string {
  const isOutage = payload.type === "home_node_offline";
  const title = isOutage
    ? `Home Node Offline (${payload.nodeId})`
    : `Home Node Recovered (${payload.nodeId})`;
  const message = isOutage
    ? `Home node ${payload.nodeId} has been silent for ${payload.silentSeconds}s (detected at ${payload.detectedAt}).`
    : `Home node ${payload.nodeId} reconnected at ${payload.recoveredAt}.`;

  return JSON.stringify({
    token: target.appToken,
    user: target.userKey,
    title,
    message,
    priority: isOutage ? 1 : 0,
  });
}

export class DeadManWatchdog {
  #rules = new Map<string, DeadManRule>();
  #records = new Map<string, InternalNodeRecord>();
  #inFlight = new Set<string>();
  #timer: ReturnType<typeof setInterval> | null = null;
  #fetchImpl: DeadManFetch;
  #now: () => number;
  #requestTimeoutMs: number;
  #onAlert?: (payload: DeadManAlertPayload) => void;
  #onError?: (nodeId: string, error: Error) => void;

  constructor(options: DeadManWatchdogOptions = {}) {
    this.#fetchImpl =
      options.fetchImpl ??
      ((input, init) => globalThis.fetch(input, init));
    this.#now = options.now ?? (() => Date.now());
    this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    if (!Number.isFinite(this.#requestTimeoutMs) || this.#requestTimeoutMs <= 0) {
      throw new RangeError("requestTimeoutMs must be a positive finite number.");
    }
    this.#onAlert = options.onAlert;
    this.#onError = options.onError;
  }

  #getOrCreateRecord(nodeId: string): InternalNodeRecord {
    let record = this.#records.get(nodeId);
    if (!record) {
      record = {
        state: {
          nodeId,
          online: false,
          lastSeenMs: null,
          alertedAtMs: null,
          outageCount: 0,
          lastError: null,
        },
        pendingRecoveryAtMs: null,
      };
      this.#records.set(nodeId, record);
    }
    return record;
  }

  configureRule(rule: DeadManRule): void {
    const validated = validateRule(rule);
    this.#rules.set(validated.nodeId, validated);
    this.#getOrCreateRecord(validated.nodeId);
  }

  removeRule(nodeId: string): boolean {
    return this.#rules.delete(nodeId);
  }

  getRule(nodeId: string): DeadManRule | undefined {
    const rule = this.#rules.get(nodeId);
    if (!rule) return undefined;
    return {
      ...rule,
      schedule: { ...rule.schedule },
      targets: rule.targets.map((target) => ({ ...target })),
    };
  }

  listStates(): DeadManNodeState[] {
    return Array.from(this.#records.values(), (record) => ({ ...record.state }));
  }

  getState(nodeId: string): DeadManNodeState | undefined {
    const record = this.#records.get(nodeId);
    return record ? { ...record.state } : undefined;
  }

  recordOnline(nodeId: string, nowMs: number = this.#now()): void {
    const record = this.#getOrCreateRecord(nodeId);
    if (record.state.alertedAtMs !== null && record.pendingRecoveryAtMs === null) {
      record.pendingRecoveryAtMs = nowMs;
    }
    record.state.online = true;
    record.state.lastSeenMs =
      record.state.lastSeenMs === null ? nowMs : Math.max(record.state.lastSeenMs, nowMs);
  }

  recordHeartbeat(nodeId: string, nowMs: number = this.#now()): void {
    this.recordOnline(nodeId, nowMs);
  }

  recordOffline(nodeId: string, nowMs: number = this.#now()): void {
    const record = this.#getOrCreateRecord(nodeId);
    const wasOnline = record.state.online;
    record.state.online = false;
    record.pendingRecoveryAtMs = null;
    if (wasOnline || record.state.lastSeenMs === null) {
      record.state.lastSeenMs =
        record.state.lastSeenMs === null ? nowMs : Math.max(record.state.lastSeenMs, nowMs);
    }
  }

  async #deliverToTargets(
    rule: DeadManRule,
    payload: DeadManAlertPayload,
  ): Promise<{ delivered: boolean; lastError: string | null }> {
    if (rule.targets.length === 0) {
      return { delivered: true, lastError: null };
    }

    let deliveredCount = 0;
    let lastError: string | null = null;

    for (const target of rule.targets) {
      const url = validateDeadManWebhookUrl(
        target.kind === "pushover"
          ? target.url ?? DEFAULT_PUSHOVER_API_URL
          : target.url ?? "",
      );
      const body =
        target.kind === "pushover"
          ? formatPushoverBody(target, payload)
          : JSON.stringify(payload);

      const controller = new AbortController();
      const timeout = setTimeout(() => {
        controller.abort(new Error(`Dead-man alert request timed out after ${this.#requestTimeoutMs}ms.`));
      }, this.#requestTimeoutMs);
      timeout.unref();

      try {
        const response = await this.#fetchImpl(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
          signal: controller.signal,
        });
        if (!response.ok) {
          throw new Error(
            `Target ${target.kind} returned HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ""}.`,
          );
        }
        deliveredCount += 1;
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        lastError = err.message;
        this.#onError?.(rule.nodeId, err);
      } finally {
        clearTimeout(timeout);
      }
    }

    return {
      delivered: deliveredCount > 0,
      lastError: deliveredCount === rule.targets.length ? null : lastError,
    };
  }

  async evaluate(nowMs: number = this.#now()): Promise<DeadManEvaluationResult> {
    const result: DeadManEvaluationResult = {
      outageAlerts: [],
      recoveryAlerts: [],
      errors: [],
    };

    for (const rule of this.#rules.values()) {
      if (!rule.enabled) continue;
      if (this.#inFlight.has(rule.nodeId)) continue;

      const record = this.#getOrCreateRecord(rule.nodeId);
      const { state } = record;

      // 1. Deliver recovery notice if a previously alerted node returned online.
      if (state.online && state.alertedAtMs !== null && record.pendingRecoveryAtMs !== null) {
        const recoveredAtMs = record.pendingRecoveryAtMs;
        const recoveryPayload: DeadManRecoveryAlert = {
          type: "home_node_recovered",
          nodeId: rule.nodeId,
          recoveredAt: new Date(recoveredAtMs).toISOString(),
        };

        this.#inFlight.add(rule.nodeId);
        try {
          const delivery = await this.#deliverToTargets(rule, recoveryPayload);
          state.lastError = delivery.lastError;
          if (delivery.lastError) {
            result.errors.push({ nodeId: rule.nodeId, error: delivery.lastError });
          }
          if (delivery.delivered) {
            state.alertedAtMs = null;
            record.pendingRecoveryAtMs = null;
            result.recoveryAlerts.push(recoveryPayload);
            this.#onAlert?.(recoveryPayload);
          }
        } finally {
          this.#inFlight.delete(rule.nodeId);
        }
        continue;
      }

      // 2. Evaluate outage condition if we have observed the node at least once.
      if (state.lastSeenMs === null) continue;

      const silentMs = Math.max(0, nowMs - state.lastSeenMs);
      const graceMs = rule.graceSeconds * 1_000;
      if (silentMs < graceMs) continue;

      // Mark silent node offline once grace period is reached.
      state.online = false;

      if (!isWithinWatchSchedule(rule.schedule, nowMs)) {
        continue;
      }

      const cooldownMs = rule.cooldownSeconds * 1_000;
      if (state.alertedAtMs !== null && nowMs - state.alertedAtMs < cooldownMs) {
        continue;
      }

      const isNewOutage = state.alertedAtMs === null;
      const outagePayload: DeadManOutageAlert = {
        type: "home_node_offline",
        nodeId: rule.nodeId,
        silentSeconds: Math.floor(silentMs / 1_000),
        detectedAt: new Date(nowMs).toISOString(),
      };

      this.#inFlight.add(rule.nodeId);
      try {
        const delivery = await this.#deliverToTargets(rule, outagePayload);
        state.lastError = delivery.lastError;
        if (delivery.lastError) {
          result.errors.push({ nodeId: rule.nodeId, error: delivery.lastError });
        }
        if (delivery.delivered) {
          state.alertedAtMs = nowMs;
          record.pendingRecoveryAtMs = null;
          if (isNewOutage) {
            state.outageCount += 1;
          }
          result.outageAlerts.push(outagePayload);
          this.#onAlert?.(outagePayload);
        }
      } finally {
        this.#inFlight.delete(rule.nodeId);
      }
    }

    return result;
  }

  start(intervalMs: number = DEFAULT_WATCHDOG_INTERVAL_MS): void {
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      throw new RangeError("Watchdog intervalMs must be a positive finite number.");
    }
    this.stop();
    this.#timer = setInterval(() => {
      void this.evaluate();
    }, intervalMs);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }
}
