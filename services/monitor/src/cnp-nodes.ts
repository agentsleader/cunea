import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import dns from 'node:dns';
import {
  closeSync, constants, fchmodSync, fstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIPv4 } from 'node:net';
import type { LookupFunction } from 'node:net';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import type { AutomationRuleSummary as AutomationRule, PrivacyDataTier, SpatialNodeCapability, SpatialNodeProfile, SpatialNodeSummary, SpatialEvent } from '@cunea/shared';
export type { AutomationRuleSummary as AutomationRule, SpatialNodeRole, PrivacyDataTier, SpatialNodeCapability, SpatialNodeSummary, SpatialEvent } from '@cunea/shared';

const ROLES = ['eye', 'sense', 'brain', 'companion'] as const;
const DATA_TIERS = ['semantic_only', 'encrypted_ring', 'live_media'] as const;
const CAPABILITIES = [
  'video', 'audio', 'mmwave_breathing', 'mmwave_presence', 'thermal', 'climate', 'air_quality',
  'door', 'nightlight', 'speaker', 'haptics', 'vlm_compute', 'button',
] as const;
const TOKEN_FORMAT = /^[A-Za-z0-9_-]{43}$/;
const UUID_FORMAT = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const CLIMATE_KEYS = ['tempC', 'humidityPct', 'co2Ppm', 'vocIndex'] as const;
const TELEMETRY_BOUNDS = {
  tempC: [-100, 100], humidityPct: [0, 100], co2Ppm: [0, 100_000], vocIndex: [0, 500],
  breathingBpm: [0, 120], presence: null, doorOpen: null, fallDetected: null, batteryPct: [0, 100], buttonTap: null,
} as const;

interface StoredNode extends Omit<SpatialNodeSummary, 'status'> {
  tokenHash: Buffer;
}

type Telemetry = Partial<Record<keyof typeof TELEMETRY_BOUNDS, number | boolean>>;

function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function secureDirectory(directory: string): void {
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const { mode } = fstatSync(fd);
    if (mode & 0o1000) throw new Error('Use a directory dedicated to private monitor data.');
    if ((mode & 0o777) !== 0o700) fchmodSync(fd, 0o700);
  } finally {
    closeSync(fd);
  }
}

/** Shared by the Stage-1 registries. Use a directory dedicated to private monitor data. */
export function readPrivateRegistry(path: string): unknown {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.nlink !== 1) throw new Error('Invalid private registry file.');
    secureDirectory(dirname(path));
    fchmodSync(fd, 0o600);
    return JSON.parse(readFileSync(fd, 'utf8'));
  } finally {
    closeSync(fd);
  }
}

export function writePrivateRegistry(path: string, value: object): void {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  secureDirectory(directory);
  const temporary = path + '.' + randomUUID() + '.tmp';
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, JSON.stringify(value) + '\n', { flush: true });
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
  } catch (error) {
    try { rmSync(temporary, { force: true }); } catch { /* Preserve the write error. */ }
    throw error;
  }
}

function isPrivateLanIpv4(host: string): boolean {
  if (!isIPv4(host)) return false;
  const [first, second] = host.split('.').map(Number);
  return first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168);
}

export function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
}

function isLocalLanHost(host: string): boolean {
  return isLoopbackHost(host) || isPrivateLanIpv4(host) ||
    /^(?=.{1,253}$)(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+local$/i.test(host);
}

/** Resolve and pin the connection to a checked IPv4 address. Use with family: 4. */
export function localIpv4Lookup(isAllowed: (address: string) => boolean): LookupFunction {
  return (hostname, _options, callback) => {
    if (hostname === 'localhost') {
      callback(null, '127.0.0.1', 4);
      return;
    }
    dns.lookup(hostname, { all: true, family: 4 }, (error, addresses) => {
      if (error || !addresses.length || addresses.some(({ address }) => !isIPv4(address) || !isAllowed(address))) {
        callback(new Error('The hostname must resolve to local IPv4 addresses.'), '', 4);
        return;
      }
      callback(null, addresses[0].address, 4);
    });
  };
}

function isLocalAuthority(authority: string): boolean {
  if (/[\s\p{Cc}]/u.test(authority)) return false;
  const match = /^(\[[^\]]+\]|[^:]+)(?::([1-9]\d{0,4}))?$/.exec(authority);
  return !!match && isLocalLanHost(match[1].toLowerCase()) && (match[2] === undefined || Number(match[2]) <= 65_535);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function readTelemetry(value: unknown): Telemetry {
  if (!isRecord(value)) throw new TypeError('Telemetry must be an object of supported sensor readings.');
  const entries = Object.entries(Object.getOwnPropertyDescriptors(value));
  const readings: Telemetry = {};
  if (entries.length > Object.keys(TELEMETRY_BOUNDS).length || Object.getOwnPropertySymbols(value).length) {
    throw new TypeError('Telemetry has unsupported sensor readings.');
  }
  for (const [key, descriptor] of entries) {
    if (!Object.hasOwn(TELEMETRY_BOUNDS, key)) throw new TypeError('Telemetry has an unsupported sensor reading.');
    const sensor = key as keyof Telemetry;
    const bounds = TELEMETRY_BOUNDS[sensor];
    const reading: unknown = descriptor.value;
    if (!descriptor.enumerable || (bounds === null ? typeof reading !== 'boolean' :
      typeof reading !== 'number' || !Number.isFinite(reading) || reading < bounds[0] || reading > bounds[1])) {
      throw new TypeError('Telemetry has an invalid sensor reading.');
    }
    readings[sensor] = reading as number | boolean;
  }
  return readings;
}

function validLabel(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 128 &&
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value) && !/[A-Za-z0-9_-]{43}/.test(value);
}

function inList<T>(values: readonly T[], value: unknown): value is T {
  return values.some((entry) => entry === value);
}

function readProfile(value: Record<string, unknown>): SpatialNodeProfile {
  const { name, role, room, dataTier = 'semantic_only', capabilities, firmware, address } = value;
  if (!validLabel(name) || !inList(ROLES, role) || !validLabel(room) || !inList(DATA_TIERS, dataTier) ||
      !Array.isArray(capabilities) || capabilities.length > CAPABILITIES.length ||
      !Array.from(capabilities).every((capability) => inList(CAPABILITIES, capability)) ||
      (firmware !== undefined && !validLabel(firmware)) ||
      (address !== undefined && (typeof address !== 'string' || !isLocalAuthority(address)))) {
    throw new TypeError('Enter a valid node profile with a local LAN address.');
  }
  return {
    name: name.trim(), role, room: room.trim(), dataTier, capabilities: [...new Set<SpatialNodeCapability>(capabilities)],
    ...(firmware !== undefined && { firmware: firmware.trim() }), ...(address !== undefined && { address: address.toLowerCase() }),
  };
}

function readStoredNode(value: unknown): StoredNode {
  if (!isRecord(value)) throw new Error('Invalid saved spatial node.');
  const { id, pairedAt, lastSeenAt, telemetry, tokenHash } = value;
  if (typeof id !== 'string' || !UUID_FORMAT.test(id) || typeof pairedAt !== 'string' ||
      typeof lastSeenAt !== 'string' || !Number.isFinite(Date.parse(pairedAt)) ||
      !Number.isFinite(Date.parse(lastSeenAt)) || Date.parse(lastSeenAt) < Date.parse(pairedAt) ||
      typeof tokenHash !== 'string' || !/^[a-f0-9]{64}$/.test(tokenHash)) {
    throw new Error('Invalid saved spatial node.');
  }
  return {
    ...readProfile(value), id, pairedAt, lastSeenAt, tokenHash: Buffer.from(tokenHash, 'hex'),
    ...(telemetry !== undefined && { telemetry: readTelemetry(telemetry) }),
  };
}

function nodeSummary({ tokenHash: _tokenHash, ...node }: StoredNode, now: number): SpatialNodeSummary {
  const elapsed = now - Date.parse(node.lastSeenAt);
  const status = elapsed < 60_000 ? 'online' : elapsed < 300_000 ? 'stale' : 'offline';
  return {
    ...node, status, capabilities: [...node.capabilities],
    ...(node.telemetry !== undefined && { telemetry: { ...node.telemetry } }),
  };
}

export interface SpatialNodePairing {
  code: string;
  secret: string;
  expiresAt: string;
}

export interface ClaimNodeInput extends Omit<SpatialNodeProfile, 'dataTier'> {
  code: string;
  secret?: string;
  dataTier?: PrivacyDataTier;
  now?: number;
}

export class SpatialNodeRegistry {
  readonly #path: string;
  readonly #bus?: SpatialEventBus;
  #nodes = new Map<string, StoredNode>();
  #pending?: { codeHash: Buffer; secretHash: Buffer; startedAt: number; expiresAt: number; attempts: number };

  /** Use one registry instance per file. */
  constructor(path = resolve(homedir(), '.cunea', 'nodes.json'), eventBus?: SpatialEventBus) {
    this.#path = resolve(path);
    this.#bus = eventBus;
    try {
      const stored = readPrivateRegistry(this.#path);
      if (stored === undefined) return;
      if (!isRecord(stored) || stored.version !== 1 || !Array.isArray(stored.nodes)) throw new Error();
      for (const value of stored.nodes) {
        const node = readStoredNode(value);
        if (this.#nodes.has(node.id)) throw new Error();
        this.#nodes.set(node.id, node);
      }
    } catch {
      throw new Error('Cunea could not read the saved spatial nodes.');
    }
  }

  startNodePairing({ ttlSeconds = 300, now = Date.now() }: { ttlSeconds?: number; now?: number } = {}): SpatialNodePairing {
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 900) {
      throw new RangeError('Node pairing must last between 1 and 900 seconds.');
    }
    const code = String(randomInt(1_000_000)).padStart(6, '0');
    const secret = randomBytes(32).toString('base64url');
    const expiresAt = now + ttlSeconds * 1_000;
    const pairing = { code, secret, expiresAt: new Date(expiresAt).toISOString() };
    this.#pending = { codeHash: digest(code), secretHash: digest(secret), startedAt: now, expiresAt, attempts: 0 };
    return pairing;
  }

  pairingStatus(now = Date.now()): { expiresAt: string } | null {
    const pending = this.#pending;
    return pending && now < pending.expiresAt ? { expiresAt: new Date(pending.expiresAt).toISOString() } : null;
  }

  claimNode({ code, secret, now = Date.now(), ...profile }: ClaimNodeInput): { node: SpatialNodeSummary; token: string } {
    if (this.#pending && now >= this.#pending.expiresAt) this.#pending = undefined;
    const pending = this.#pending;
    if (!pending || !Number.isFinite(now) || now < pending.startedAt ||
        typeof code !== 'string' || !/^\d{6}$/.test(code) ||
        (secret !== undefined && (typeof secret !== 'string' || !TOKEN_FORMAT.test(secret)))) {
      throw new Error('The node pairing code or secret is invalid or expired.');
    }
    const codeMatches = timingSafeEqual(digest(code), pending.codeHash);
    const secretMatches = secret === undefined || timingSafeEqual(digest(secret), pending.secretHash);
    if (!codeMatches || !secretMatches) {
      if (++pending.attempts >= 20) this.#pending = undefined;
      throw new Error('The node pairing code or secret is invalid or expired.');
    }

    const token = randomBytes(32).toString('base64url');
    const pairedAt = new Date(now).toISOString();
    const node = { ...readProfile(profile), id: randomUUID(), pairedAt, lastSeenAt: pairedAt, tokenHash: digest(token) };
    this.#save(new Map(this.#nodes).set(node.id, node));
    this.#pending = undefined;
    return { node: nodeSummary(node, now), token };
  }

  verifyNode(id: string, bearerOrToken: string | undefined): boolean {
    const node = this.#nodes.get(id);
    if (!node || typeof bearerOrToken !== 'string') return false;
    const token = bearerOrToken.replace(/^Bearer +/i, '');
    return TOKEN_FORMAT.test(token) && timingSafeEqual(digest(token), node.tokenHash);
  }

  /** Call after authenticating the node with verifyNode at the request boundary. */
  ingestTelemetry(id: string, telemetry: Record<string, unknown>, now = Date.now()): SpatialNodeSummary {
    const node = this.#nodes.get(id);
    if (!node) throw new Error('Unknown spatial node.');
    const readings = readTelemetry(telemetry);
    const lastSeenAt = new Date(now).toISOString();
    if (now < Date.parse(node.lastSeenAt)) return nodeSummary(node, now);
    const updated = { ...node, lastSeenAt, telemetry: { ...node.telemetry, ...readings } };
    this.#save(new Map(this.#nodes).set(id, updated));

    const bus = this.#bus;
    if (bus) {
      const emit = (kind: string, summary: string, payload: Record<string, unknown>) => bus.emit({
        id: randomUUID(), kind, nodeId: id, room: node.room, dataTier: 'semantic_only', summary, payload, recordedAt: lastSeenAt,
      });
      const climate = Object.fromEntries(CLIMATE_KEYS.filter((key) => Object.hasOwn(readings, key))
        .map((key) => [key, readings[key]]));
      const { breathingBpm, presence, doorOpen, fallDetected, buttonTap } = readings;
      if (breathingBpm !== undefined) emit('mmwave_breathing', 'Breathing reading', { breathingBpm });
      if (Object.keys(climate).length) emit('climate', 'Climate reading', climate);
      if (presence !== undefined && presence !== node.telemetry?.presence) {
        emit('mmwave_presence', 'Presence changed', { presence });
      }
      if (doorOpen !== undefined && doorOpen !== node.telemetry?.doorOpen) {
        emit(doorOpen ? 'door_opened' : 'door_closed', doorOpen ? 'Door opened' : 'Door closed', { doorOpen });
      }
      if (fallDetected === true && node.telemetry?.fallDetected !== true) {
        emit('fall_alert', 'Possible fall detected', { fallDetected });
      }
      if (buttonTap === true) emit('button_tap', 'Button tapped', { buttonTap });
    }
    return nodeSummary(updated, now);
  }

  listNodes(now = Date.now()): SpatialNodeSummary[] {
    return Array.from(this.#nodes.values(), (node) => nodeSummary(node, now));
  }

  revokeNode(id: string): boolean {
    const nodes = new Map(this.#nodes);
    if (!nodes.delete(id)) return false;
    this.#save(nodes);
    return true;
  }

  #save(nodes: Map<string, StoredNode>): void {
    writePrivateRegistry(this.#path, {
      version: 1,
      nodes: Array.from(nodes.values(), (node) => ({ ...node, tokenHash: node.tokenHash.toString('hex') })),
    });
    this.#nodes = nodes;
  }
}

type EventListener = (event: SpatialEvent) => void | Promise<void>;

export class SpatialEventBus {
  readonly #events: SpatialEvent[] = [];
  readonly #listeners = new Set<EventListener>();

  emit(event: SpatialEvent): void {
    const saved = structuredClone(event);
    this.#events.push(saved);
    if (this.#events.length > 100) this.#events.shift();
    for (const listener of [...this.#listeners]) {
      try {
        void Promise.resolve(listener(structuredClone(saved))).catch(() => {});
      } catch { /* A subscriber failure must not interrupt delivery or telemetry ingestion. */ }
    }
  }

  subscribe(listener: EventListener): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  /** Return newest events first. */
  recent(limit = 100): SpatialEvent[] {
    if (!Number.isFinite(limit) || limit <= 0) return [];
    return this.#events.slice(-Math.max(1, Math.floor(limit))).reverse().map((event) => structuredClone(event));
  }
}

type AutomationHandlers = Partial<Record<'pause_alerts' | 'soothe' | 'notify',
  (action: Readonly<AutomationRule['action']>, event: SpatialEvent) => void | Promise<void>>>;

function localWebhook(value: string | undefined): URL | undefined {
  if (typeof value !== 'string' || /[\s\p{Cc}\\#]/u.test(value)) return;
  const authority = /^https?:\/\/([^/?#]+)/i.exec(value)?.[1];
  if (authority && isLocalAuthority(authority)) return URL.parse(value) ?? undefined;
}

export function readAutomationRule(value: unknown, id: string): AutomationRule {
  if (!isRecord(value)) throw new TypeError('Enter an automation rule.');
  const { name, enabled = true, triggerKind, room, cooldownSeconds = 30, action } = value;
  if (!validLabel(name) || typeof enabled !== 'boolean' ||
      typeof triggerKind !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(triggerKind) ||
      (room !== undefined && !validLabel(room)) ||
      typeof cooldownSeconds !== 'number' || !Number.isFinite(cooldownSeconds) || cooldownSeconds < 0 ||
      !isRecord(action)) throw new TypeError('Check the automation rule fields.');

  const rule = { id, name: name.trim(), enabled, triggerKind, room: room?.trim(), cooldownSeconds };
  switch (action.type) {
    case 'webhook':
      if (typeof action.url === 'string' && localWebhook(action.url)) return { ...rule, action: { type: 'webhook', url: action.url } };
      break;
    case 'pause_alerts':
      if (typeof action.minutes === 'number' && Number.isFinite(action.minutes) && action.minutes > 0 && action.minutes <= 1440) {
        return { ...rule, action: { type: 'pause_alerts', minutes: action.minutes } };
      }
      break;
    case 'soothe':
      if (validLabel(action.sound)) return { ...rule, action: { type: 'soothe', sound: action.sound } };
      break;
    case 'notify':
      if (validLabel(action.message)) return { ...rule, action: { type: 'notify', message: action.message.trim() } };
      break;
  }
  throw new TypeError('Check the automation action settings.');
}

const lookupWebhook = localIpv4Lookup((address) => isLoopbackHost(address) || isPrivateLanIpv4(address));

function postWebhook(endpoint: URL, event: SpatialEvent): Promise<void> {
  const { id, kind, nodeId, room, dataTier, summary, payload, recordedAt } = event;
  const body = JSON.stringify({
    id, kind, nodeId, room, dataTier, recordedAt, ...(dataTier === 'semantic_only' && { summary, payload }),
  });
  const send = endpoint.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const request = send(endpoint, {
      method: 'POST', agent: false, family: 4, lookup: lookupWebhook, signal: AbortSignal.timeout(5_000),
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, (response) => {
      response.destroy();
      const status = response.statusCode ?? 0;
      if (status >= 200 && status < 300) resolve();
      else reject(new Error('Local webhook could not be delivered.'));
    });
    request.on('error', () => reject(new Error('Local webhook could not be delivered.')));
    request.end(body);
  });
}

export class AutomationRuleEngine {
  #rules: AutomationRule[] = [];
  readonly #handlers: AutomationHandlers;
  readonly #lastAttemptAt = new Map<string, number>();

  constructor(rules: readonly AutomationRule[], handlers: AutomationHandlers = {}) {
    this.#handlers = { ...handlers };
    this.setRules(rules);
  }

  setRules(rules: readonly AutomationRule[]): void {
    const ids = new Set<string>();
    this.#rules = rules.map((rule) => {
      if (!rule.id || ids.has(rule.id) || !Number.isFinite(rule.cooldownSeconds) || rule.cooldownSeconds < 0) {
        throw new TypeError('Automation rules need unique IDs and nonnegative cooldowns.');
      }
      ids.add(rule.id);
      return { ...rule, action: { ...rule.action } };
    });
    for (const id of this.#lastAttemptAt.keys()) {
      if (!ids.has(id)) this.#lastAttemptAt.delete(id);
    }
  }

  /** Return the IDs of actions that ran. Cooldowns apply from the start of each attempt. */
  async evaluate(event: SpatialEvent, now = Date.now()): Promise<string[]> {
    if (!Number.isFinite(now)) throw new RangeError('Invalid automation evaluation time.');
    const actions = this.#rules.map(async ({ id, enabled, triggerKind, room, cooldownSeconds, action }) => {
      if (!enabled || triggerKind !== event.kind || (room !== undefined && room !== event.room)) return;
      const last = this.#lastAttemptAt.get(id) ?? -Infinity;
      if (now - last < cooldownSeconds * 1_000) return;

      if (action.type === 'webhook') {
        const endpoint = localWebhook(action.url);
        if (!endpoint) return;
        this.#lastAttemptAt.set(id, now);
        await postWebhook(endpoint, event);
      } else {
        const handler = Object.hasOwn(this.#handlers, action.type) ? this.#handlers[action.type] : undefined;
        if (!handler) return;
        this.#lastAttemptAt.set(id, now);
        await handler({ ...action }, structuredClone(event));
      }
      return id;
    });
    return (await Promise.all(actions)).filter((id) => id !== undefined);
  }
}
