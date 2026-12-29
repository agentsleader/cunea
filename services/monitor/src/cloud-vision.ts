import { randomUUID } from 'node:crypto';
import dns from 'node:dns';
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
import { request as httpRequest } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP, isIPv4 } from 'node:net';
import type { LookupFunction } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { isPrivateDevboxHost } from './detectors.ts';

export type VisionTier = 'local' | 'cloud';

export interface CloudVisionConfig {
  enabled: boolean;
  baseUrl: string;
  model: string;
  apiKey?: string;
  maxChecksPerDay: number;
  zeroRetention: boolean;
  timeoutMs: number;
}

export interface CloudVisionPublicConfig {
  enabled: boolean;
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  maxChecksPerDay: number;
  zeroRetention: boolean;
  timeoutMs: number;
}

export interface LocalVisionPublicConfig {
  configured: boolean;
  baseUrl: string;
  model: string;
}

export interface VisionUsageSnapshot {
  dayKey: string;
  cloudChecksToday: number;
  localChecksToday: number;
  totalCloudChecks: number;
  totalLocalChecks: number;
  cloudBytesToday: number;
  maxChecksPerDay: number;
  budgetRemainingToday: number;
  zeroRetention: boolean;
  lastCheckAt: string | null;
}

export interface PublicVisionStatus {
  tierActive: 'cloud' | 'local' | 'unconfigured';
  cloud: CloudVisionPublicConfig;
  local: LocalVisionPublicConfig;
  usage: VisionUsageSnapshot;
}

export interface VisionJsonCallOptions {
  systemPrompt?: string;
  userPrompt: string;
  imageJpeg?: Uint8Array;
  maxTokens?: number;
  preferTier?: 'auto' | 'local' | 'cloud';
  signal?: AbortSignal;
}

export interface VisionJsonCallResult {
  text: string;
  parsed: Record<string, unknown> | null;
  tier: VisionTier;
  model: string;
  latencyMs: number;
  bytesSent: number;
}

export interface LocalVisionEndpointOptions {
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  allowPrivateLocal?: boolean;
}

export interface VisionRouterOpenOptions {
  localBaseUrl?: string;
  localModel?: string;
  localApiKey?: string;
  allowPrivateLocal?: boolean;
  now?: () => number;
}

interface StoredCloudVisionConfig {
  version: 1;
  enabled: boolean;
  baseUrl: string;
  model: string;
  apiKey?: string;
  maxChecksPerDay: number;
  zeroRetention: boolean;
  timeoutMs: number;
}

interface StoredVisionUsage {
  version: 1;
  dayKey: string;
  cloudChecksToday: number;
  localChecksToday: number;
  totalCloudChecks: number;
  totalLocalChecks: number;
  cloudBytesToday: number;
  lastCheckAt: string | null;
}

interface LocalEndpointState {
  baseUrl: string;
  model: string;
  apiKey?: string;
  allowPrivateLocal: boolean;
}

const DEFAULT_CLOUD_MAX_CHECKS = 500;
const MAX_CLOUD_CHECKS_LIMIT = 100_000;
const DEFAULT_TIMEOUT_MS = 30_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 120_000;
const MAX_RESPONSE_BYTES = 65_536;
const MAX_URL_LENGTH = 2_048;
const MAX_MODEL_LENGTH = 256;
const MAX_API_KEY_LENGTH = 1_024;
const BLOCKED_INTERNAL_TLDS = new Set(['internal', 'localhost', 'localdomain', 'arpa', 'local']);
const BLOCKED_METADATA_HOSTS = new Set([
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function secureDirectory(directory: string): void {
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (stat.mode & 0o1000) {
      throw new Error('Use a dedicated private directory for monitor state.');
    }
    if ((stat.mode & 0o777) !== 0o700) {
      fchmodSync(fd, 0o700);
    }
  } finally {
    closeSync(fd);
  }
}

export function readPrivateJson(filePath: string): unknown {
  let fd: number;
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) {
      throw new Error('Refusing to read non-regular or hard-linked private state file.');
    }
    secureDirectory(dirname(filePath));
    if ((stat.mode & 0o777) !== 0o600) {
      fchmodSync(fd, 0o600);
    }
    return JSON.parse(readFileSync(fd, 'utf8'));
  } finally {
    closeSync(fd);
  }
}

export function writePrivateJson(filePath: string, value: unknown): void {
  const directory = dirname(filePath);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  secureDirectory(directory);
  const temporary = filePath + '.' + randomUUID() + '.tmp';
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
  const fd = openSync(temporary, flags, 0o600);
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
      /* Preserve original write error. */
    }
    throw error;
  }
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '[::1]' || lower === '::1';
}

function isBlockedIpv4(address: string): boolean {
  if (!isIPv4(address)) return true;
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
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
  const ipv4Tail = normalized.match(/:(\d+\.\d+\.\d+\.\d+)$/);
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
    hextets.push(parseInt(part, 16));
  }
  return hextets;
}

function isBlockedIpv6(address: string): boolean {
  const hextets = parseIpv6Hextets(address);
  if (!hextets) return true;
  const [h0, h1, h2, h3, h4, h5, h6, h7] = hextets;

  // Unspecified :: and loopback ::1
  if (hextets.every((h) => h === 0)) return true;
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0 && h6 === 0 && h7 === 1) return true;

  // IPv4-mapped ::ffff:0:0/96 or IPv4-translated / NAT64 64:ff9b::/96
  const isV4Mapped = h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff;
  const isNat64 = h0 === 0x0064 && h1 === 0xff9b && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0;
  if (isV4Mapped || isNat64) {
    const mappedV4 = `${(h6 >> 8) & 0xff}.${h6 & 0xff}.${(h7 >> 8) & 0xff}.${h7 & 0xff}`;
    return isBlockedIpv4(mappedV4);
  }

  // Unique local fc00::/7, link-local fe80::/10, site-local fec0::/10, multicast ff00::/8
  if ((h0 & 0xfe00) === 0xfc00) return true;
  if ((h0 & 0xffc0) === 0xfe80) return true;
  if ((h0 & 0xffc0) === 0xfec0) return true;
  if ((h0 & 0xff00) === 0xff00) return true;
  // Documentation 2001:db8::/32
  if (h0 === 0x2001 && h1 === 0x0db8) return true;
  return false;
}

function isBlockedIpAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return isBlockedIpv4(address);
  if (family === 6) return isBlockedIpv6(address);
  return true;
}

export function validateCloudVisionUrl(raw: string): string {
  if (typeof raw !== 'string') {
    throw new TypeError('Cloud vision URL must be a string.');
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH || /[\s\p{Cc}\\?#]/u.test(trimmed)) {
    throw new TypeError('Cloud vision URL contains invalid characters or is empty.');
  }
  if (/^https?:\/\/[^/]*@/i.test(trimmed)) {
    throw new TypeError('Cloud vision URL must not contain embedded credentials.');
  }
  const url = URL.parse(trimmed);
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) {
    throw new TypeError('Cloud vision URL must use https:// (or loopback http:// for local testing).');
  }
  if (url.username || url.password || url.port === '0') {
    throw new TypeError('Cloud vision URL must not contain credentials or port 0.');
  }

  const loopback = isLoopbackHost(url.hostname);
  if (!loopback) {
    if (url.protocol !== 'https:') {
      throw new TypeError('Non-loopback cloud vision endpoints must use https://.');
    }
    const bareHost = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (!bareHost) {
      throw new TypeError('Cloud vision URL must specify a valid host.');
    }
    if (BLOCKED_METADATA_HOSTS.has(bareHost)) {
      throw new TypeError('Cloud vision URL cannot target metadata or internal hosts.');
    }
    const ipFamily = isIP(bareHost);
    if (ipFamily === 4) {
      if (isBlockedIpv4(bareHost)) {
        throw new TypeError('Cloud vision URL cannot target private, link-local, CGNAT, or reserved IPv4 addresses.');
      }
    } else if (ipFamily === 6) {
      if (isBlockedIpv6(bareHost)) {
        throw new TypeError('Cloud vision URL cannot target private, link-local, or reserved IPv6 addresses.');
      }
    } else {
      const labels = bareHost.split('.');
      const tld = labels.at(-1) ?? '';
      if (labels.length < 2 || BLOCKED_INTERNAL_TLDS.has(tld)) {
        throw new TypeError('Cloud vision URL must target a public domain name.');
      }
    }
  }

  const normalizedPath = url.pathname.replace(/\/+$/, '');
  return url.origin + normalizedPath;
}

function validateLocalEndpointUrl(raw: string, allowPrivateLocal: boolean): string {
  if (typeof raw !== 'string') {
    throw new TypeError('Local vision URL must be a string.');
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH || /[\s\p{Cc}\\?#]/u.test(trimmed)) {
    throw new TypeError('Local vision URL contains invalid characters or is empty.');
  }
  if (/^https?:\/\/[^/]*@/i.test(trimmed)) {
    throw new TypeError('Local vision URL must not contain embedded credentials.');
  }
  const url = URL.parse(trimmed);
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || url.port === '0') {
    throw new TypeError('Local vision URL must be a valid HTTP(S) loopback or opted-in private endpoint.');
  }
  if (!isLoopbackHost(url.hostname) && !(allowPrivateLocal && isPrivateDevboxHost(url.hostname))) {
    throw new TypeError('Local vision URL must point to loopback or an opted-in private devbox.');
  }
  return url.origin + url.pathname.replace(/\/+$/, '');
}

function validateModelName(model: string, label: string): string {
  if (typeof model !== 'string') throw new TypeError(`${label} model must be a string.`);
  const trimmed = model.trim();
  if (!trimmed || trimmed.length > MAX_MODEL_LENGTH || /[\p{Cc}]/u.test(trimmed)) {
    throw new TypeError(`${label} model name is invalid.`);
  }
  return trimmed;
}

function validateApiKey(apiKey: string): string {
  const trimmed = apiKey.trim();
  if (trimmed.length > MAX_API_KEY_LENGTH || /[\r\n\p{Cc}]/u.test(trimmed)) {
    throw new TypeError('Vision API key contains invalid characters.');
  }
  return trimmed;
}

function validateMaxChecks(value: number): number {
  if (!Number.isInteger(value) || value < 0 || value > MAX_CLOUD_CHECKS_LIMIT) {
    throw new RangeError(`maxChecksPerDay must be an integer between 0 and ${MAX_CLOUD_CHECKS_LIMIT}.`);
  }
  return value;
}

function validateTimeoutMs(value: number): number {
  if (!Number.isInteger(value) || value < MIN_TIMEOUT_MS || value > MAX_TIMEOUT_MS) {
    throw new RangeError(`timeoutMs must be an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}.`);
  }
  return value;
}

function resolveChatCompletionsUrl(baseUrl: string): URL {
  const parsed = new URL(baseUrl);
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  if (cleanPath.endsWith('/chat/completions')) {
    parsed.pathname = cleanPath;
  } else if (!cleanPath) {
    parsed.pathname = '/v1/chat/completions';
  } else {
    parsed.pathname = cleanPath + '/chat/completions';
  }
  return parsed;
}

function utcDayKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

const cloudSafeLookup: LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { all: true }, (error, addresses) => {
    const wantsAll = typeof options === 'object' && options !== null && options.all === true;
    if (error || !addresses.length) {
      const err = error ?? new Error('Unable to resolve cloud vision host.');
      if (wantsAll) {
        (callback as (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void)(err, []);
      } else {
        callback(err, '', 4);
      }
      return;
    }
    if (addresses.some(({ address }) => isBlockedIpAddress(address))) {
      const err = new Error('Cloud vision host resolved to a blocked private or internal IP address.');
      if (wantsAll) {
        (callback as (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void)(err, []);
      } else {
        callback(err, '', 4);
      }
      return;
    }
    if (wantsAll) {
      (callback as (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void)(null, addresses);
      return;
    }
    const chosen = addresses[0];
    callback(null, chosen.address, chosen.family);
  });
};

export function extractJsonObject(rawText: string): Record<string, unknown> | null {
  if (typeof rawText !== 'string') return null;
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  const candidates: string[] = [trimmed];
  const fencedRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  while ((match = fencedRegex.exec(trimmed)) !== null) {
    if (match[1]?.trim()) candidates.unshift(match[1].trim());
  }

  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (isPlainRecord(parsed)) return parsed;
    } catch {
      /* Try balanced object extraction next. */
    }
  }

  // Fallback: extract first balanced top-level JSON object while respecting strings.
  for (let start = trimmed.indexOf('{'); start !== -1; start = trimmed.indexOf('{', start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          const slice = trimmed.slice(start, i + 1);
          try {
            const parsed: unknown = JSON.parse(slice);
            if (isPlainRecord(parsed)) return parsed;
          } catch {
            /* Continue searching. */
          }
          break;
        }
      }
    }
  }

  return null;
}

function readMessageContent(payload: unknown): string {
  if (!isPlainRecord(payload)) return '';
  const choices = payload.choices;
  if (!Array.isArray(choices) || choices.length === 0) return '';
  const first = choices[0];
  if (!isPlainRecord(first) || !isPlainRecord(first.message)) return '';
  const content = first.message.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const pieces: string[] = [];
    for (const part of content) {
      if (isPlainRecord(part) && typeof part.text === 'string') {
        pieces.push(part.text);
      }
    }
    return pieces.join('\n');
  }
  return '';
}

async function readBoundedResponse(response: IncomingMessage, tier: VisionTier): Promise<unknown> {
  const status = response.statusCode ?? 0;
  if (status < 200 || status >= 300) {
    response.destroy();
    throw new Error(`Vision ${tier} provider returned HTTP ${status}.`);
  }
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of response) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    totalBytes += buf.length;
    if (totalBytes > MAX_RESPONSE_BYTES) {
      response.destroy();
      throw new Error(`Vision ${tier} response exceeded ${MAX_RESPONSE_BYTES} bytes.`);
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Vision ${tier} provider returned non-JSON payload.`);
  }
}

function postJson(
  endpoint: URL,
  body: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  tier: VisionTier,
  enforceCloudLookup: boolean,
): Promise<unknown> {
  signal.throwIfAborted();
  const send = endpoint.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolvePromise, rejectPromise) => {
    const req = send(
      endpoint,
      {
        method: 'POST',
        agent: false,
        signal,
        ...(enforceCloudLookup ? { lookup: cloudSafeLookup } : {}),
        headers: {
          ...headers,
          'Content-Length': String(Buffer.byteLength(body)),
        },
      },
      (response) => {
        void readBoundedResponse(response, tier).then(resolvePromise, rejectPromise);
      },
    );
    req.on('error', () => {
      if (signal.aborted) {
        rejectPromise(new Error(`Vision ${tier} request timed out or was aborted.`));
        return;
      }
      rejectPromise(new Error(`Vision ${tier} request failed.`));
    });
    req.end(body);
  });
}

function defaultCloudConfig(): StoredCloudVisionConfig {
  return {
    version: 1,
    enabled: false,
    baseUrl: '',
    model: '',
    maxChecksPerDay: DEFAULT_CLOUD_MAX_CHECKS,
    zeroRetention: true,
    timeoutMs: DEFAULT_TIMEOUT_MS,
  };
}

function defaultUsage(dayKey: string): StoredVisionUsage {
  return {
    version: 1,
    dayKey,
    cloudChecksToday: 0,
    localChecksToday: 0,
    totalCloudChecks: 0,
    totalLocalChecks: 0,
    cloudBytesToday: 0,
    lastCheckAt: null,
  };
}

function loadStoredCloudConfig(filePath: string): StoredCloudVisionConfig {
  const raw = readPrivateJson(filePath);
  if (raw === undefined) return defaultCloudConfig();
  if (!isPlainRecord(raw) || raw.version !== 1) {
    throw new Error('Invalid saved cloud vision configuration.');
  }
  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : false;
  const baseUrl = typeof raw.baseUrl === 'string' && raw.baseUrl.trim() ? validateCloudVisionUrl(raw.baseUrl) : '';
  const model = typeof raw.model === 'string' && raw.model.trim() ? validateModelName(raw.model, 'Cloud vision') : '';
  const apiKey = typeof raw.apiKey === 'string' && raw.apiKey.trim() ? validateApiKey(raw.apiKey) : undefined;
  const maxChecksPerDay =
    typeof raw.maxChecksPerDay === 'number' ? validateMaxChecks(raw.maxChecksPerDay) : DEFAULT_CLOUD_MAX_CHECKS;
  const zeroRetention = typeof raw.zeroRetention === 'boolean' ? raw.zeroRetention : true;
  const timeoutMs = typeof raw.timeoutMs === 'number' ? validateTimeoutMs(raw.timeoutMs) : DEFAULT_TIMEOUT_MS;
  return {
    version: 1,
    enabled,
    baseUrl,
    model,
    ...(apiKey ? { apiKey } : {}),
    maxChecksPerDay,
    zeroRetention,
    timeoutMs,
  };
}

function nonNegativeInt(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;
}

function loadStoredUsage(filePath: string, currentDayKey: string): StoredVisionUsage {
  const raw = readPrivateJson(filePath);
  if (raw === undefined) return defaultUsage(currentDayKey);
  if (!isPlainRecord(raw) || raw.version !== 1) {
    throw new Error('Invalid saved vision usage state.');
  }
  const savedDay = typeof raw.dayKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.dayKey) ? raw.dayKey : currentDayKey;
  const sameDay = savedDay === currentDayKey;
  return {
    version: 1,
    dayKey: currentDayKey,
    cloudChecksToday: sameDay ? nonNegativeInt(raw.cloudChecksToday) : 0,
    localChecksToday: sameDay ? nonNegativeInt(raw.localChecksToday) : 0,
    totalCloudChecks: nonNegativeInt(raw.totalCloudChecks),
    totalLocalChecks: nonNegativeInt(raw.totalLocalChecks),
    cloudBytesToday: sameDay ? nonNegativeInt(raw.cloudBytesToday) : 0,
    lastCheckAt: typeof raw.lastCheckAt === 'string' && Number.isFinite(Date.parse(raw.lastCheckAt))
      ? raw.lastCheckAt
      : null,
  };
}

export class VisionRouter {
  readonly #cloudConfigPath: string;
  readonly #usagePath: string;
  readonly #now: () => number;
  #cloudConfig: StoredCloudVisionConfig;
  #usage: StoredVisionUsage;
  #localEndpoint: LocalEndpointState | null = null;
  #inFlightCloudChecks = 0;

  private constructor(
    cloudConfigPath: string,
    usagePath: string,
    cloudConfig: StoredCloudVisionConfig,
    usage: StoredVisionUsage,
    now: () => number,
  ) {
    this.#cloudConfigPath = cloudConfigPath;
    this.#usagePath = usagePath;
    this.#cloudConfig = cloudConfig;
    this.#usage = usage;
    this.#now = now;
  }

  static open(dataDir: string, options?: VisionRouterOpenOptions): VisionRouter {
    const resolvedDir = resolve(dataDir);
    const cloudConfigPath = join(resolvedDir, 'cloud-vision.json');
    const usagePath = join(resolvedDir, 'vision-usage.json');
    const now = options?.now ?? Date.now;
    const cloudConfig = loadStoredCloudConfig(cloudConfigPath);
    const usage = loadStoredUsage(usagePath, utcDayKey(now()));
    const router = new VisionRouter(cloudConfigPath, usagePath, cloudConfig, usage, now);
    if (options?.localBaseUrl || options?.localModel) {
      router.setLocalEndpoint({
        baseUrl: options.localBaseUrl,
        model: options.localModel,
        apiKey: options.localApiKey,
        allowPrivateLocal: options.allowPrivateLocal,
      });
    }
    return router;
  }

  #rollUsageDay(): void {
    const today = utcDayKey(this.#now());
    if (this.#usage.dayKey !== today) {
      this.#usage = {
        ...this.#usage,
        dayKey: today,
        cloudChecksToday: 0,
        localChecksToday: 0,
        cloudBytesToday: 0,
      };
    }
  }

  #cloudReady(): boolean {
    return Boolean(
      this.#cloudConfig.enabled &&
      this.#cloudConfig.baseUrl &&
      this.#cloudConfig.model &&
      this.#cloudConfig.apiKey,
    );
  }

  #localReady(): boolean {
    return Boolean(this.#localEndpoint?.baseUrl && this.#localEndpoint?.model);
  }

  #budgetRemainingToday(): number {
    this.#rollUsageDay();
    return Math.max(0, this.#cloudConfig.maxChecksPerDay - this.#usage.cloudChecksToday - this.#inFlightCloudChecks);
  }

  getUsageSnapshot(): VisionUsageSnapshot {
    this.#rollUsageDay();
    const remaining = Math.max(0, this.#cloudConfig.maxChecksPerDay - this.#usage.cloudChecksToday);
    return {
      dayKey: this.#usage.dayKey,
      cloudChecksToday: this.#usage.cloudChecksToday,
      localChecksToday: this.#usage.localChecksToday,
      totalCloudChecks: this.#usage.totalCloudChecks,
      totalLocalChecks: this.#usage.totalLocalChecks,
      cloudBytesToday: this.#usage.cloudBytesToday,
      maxChecksPerDay: this.#cloudConfig.maxChecksPerDay,
      budgetRemainingToday: remaining,
      zeroRetention: this.#cloudConfig.zeroRetention,
      lastCheckAt: this.#usage.lastCheckAt,
    };
  }

  getPublicStatus(): PublicVisionStatus {
    const usage = this.getUsageSnapshot();
    const cloudActive = this.#cloudReady() && usage.budgetRemainingToday > 0;
    const localConfigured = this.#localReady();
    const tierActive: PublicVisionStatus['tierActive'] = cloudActive
      ? 'cloud'
      : localConfigured
        ? 'local'
        : 'unconfigured';

    return {
      tierActive,
      cloud: {
        enabled: this.#cloudConfig.enabled,
        baseUrl: this.#cloudConfig.baseUrl,
        model: this.#cloudConfig.model,
        hasApiKey: Boolean(this.#cloudConfig.apiKey),
        maxChecksPerDay: this.#cloudConfig.maxChecksPerDay,
        zeroRetention: this.#cloudConfig.zeroRetention,
        timeoutMs: this.#cloudConfig.timeoutMs,
      },
      local: {
        configured: localConfigured,
        baseUrl: this.#localEndpoint?.baseUrl ?? '',
        model: this.#localEndpoint?.model ?? '',
      },
      usage,
    };
  }

  updateCloudConfig(patch: Partial<CloudVisionConfig>): CloudVisionPublicConfig {
    if (!isPlainRecord(patch)) {
      throw new TypeError('Cloud vision config patch must be an object.');
    }

    const nextEnabled = patch.enabled !== undefined ? Boolean(patch.enabled) : this.#cloudConfig.enabled;
    const nextBaseUrl = patch.baseUrl !== undefined
      ? (patch.baseUrl.trim() === '' ? '' : validateCloudVisionUrl(patch.baseUrl))
      : this.#cloudConfig.baseUrl;
    const nextModel = patch.model !== undefined
      ? (patch.model.trim() === '' ? '' : validateModelName(patch.model, 'Cloud vision'))
      : this.#cloudConfig.model;

    let nextApiKey = this.#cloudConfig.apiKey;
    if (patch.apiKey !== undefined) {
      if (typeof patch.apiKey !== 'string') {
        throw new TypeError('Cloud vision API key must be a string.');
      }
      nextApiKey = patch.apiKey === '' ? undefined : validateApiKey(patch.apiKey);
    }

    const nextMaxChecks = patch.maxChecksPerDay !== undefined
      ? validateMaxChecks(patch.maxChecksPerDay)
      : this.#cloudConfig.maxChecksPerDay;
    const nextZeroRetention = patch.zeroRetention !== undefined
      ? Boolean(patch.zeroRetention)
      : this.#cloudConfig.zeroRetention;
    const nextTimeoutMs = patch.timeoutMs !== undefined
      ? validateTimeoutMs(patch.timeoutMs)
      : this.#cloudConfig.timeoutMs;

    if (nextEnabled && (!nextBaseUrl || !nextModel)) {
      throw new TypeError('Enabling Cloud Vision requires both baseUrl and model.');
    }

    const nextConfig: StoredCloudVisionConfig = {
      version: 1,
      enabled: nextEnabled,
      baseUrl: nextBaseUrl,
      model: nextModel,
      ...(nextApiKey ? { apiKey: nextApiKey } : {}),
      maxChecksPerDay: nextMaxChecks,
      zeroRetention: nextZeroRetention,
      timeoutMs: nextTimeoutMs,
    };

    writePrivateJson(this.#cloudConfigPath, nextConfig);
    this.#cloudConfig = nextConfig;
    return this.getPublicStatus().cloud;
  }

  setLocalEndpoint(opts: LocalVisionEndpointOptions): LocalVisionPublicConfig {
    if (!opts || typeof opts !== 'object' || Array.isArray(opts)) {
      throw new TypeError('Local vision endpoint options must be an object.');
    }
    const allowPrivate = opts.allowPrivateLocal ?? this.#localEndpoint?.allowPrivateLocal ?? false;
    const rawBaseUrl = opts.baseUrl ?? this.#localEndpoint?.baseUrl ?? '';
    const rawModel = opts.model ?? this.#localEndpoint?.model ?? '';

    if (typeof rawBaseUrl !== 'string' || typeof rawModel !== 'string') {
      throw new TypeError('Local vision baseUrl and model must be strings.');
    }
    if (!rawBaseUrl.trim() && !rawModel.trim()) {
      this.#localEndpoint = null;
      return { configured: false, baseUrl: '', model: '' };
    }
    if (!rawBaseUrl.trim() || !rawModel.trim()) {
      throw new TypeError('Local vision endpoint requires both baseUrl and model.');
    }

    const baseUrl = validateLocalEndpointUrl(rawBaseUrl, Boolean(allowPrivate));
    const model = validateModelName(rawModel, 'Local vision');
    let apiKey = this.#localEndpoint?.apiKey;
    if (opts.apiKey !== undefined) {
      if (typeof opts.apiKey !== 'string') {
        throw new TypeError('Local vision API key must be a string.');
      }
      apiKey = opts.apiKey === '' ? undefined : validateApiKey(opts.apiKey);
    }

    this.#localEndpoint = {
      baseUrl,
      model,
      ...(apiKey ? { apiKey } : {}),
      allowPrivateLocal: Boolean(allowPrivate),
    };
    return { configured: true, baseUrl, model };
  }

  #selectTier(preferTier: 'auto' | 'local' | 'cloud'): VisionTier {
    this.#rollUsageDay();
    const cloudReady = this.#cloudReady();
    const cloudHasBudget = this.#budgetRemainingToday() > 0;
    const localReady = this.#localReady();

    if (preferTier === 'cloud') {
      if (!cloudReady) {
        throw new Error('Vision Cloud is not configured or enabled.');
      }
      if (!cloudHasBudget) {
        throw new Error('Vision Cloud daily budget exhausted.');
      }
      return 'cloud';
    }

    if (preferTier === 'local') {
      if (!localReady) {
        throw new Error('No vision model configured (enable local Ollama/MLX or Vision Cloud).');
      }
      return 'local';
    }

    if (cloudReady && cloudHasBudget) {
      return 'cloud';
    }
    if (localReady) {
      return 'local';
    }
    if (cloudReady && !cloudHasBudget) {
      throw new Error('Vision Cloud daily budget exhausted.');
    }
    throw new Error('No vision model configured (enable local Ollama/MLX or Vision Cloud).');
  }

  async callVisionJson(opts: VisionJsonCallOptions): Promise<VisionJsonCallResult> {
    if (!opts || typeof opts.userPrompt !== 'string' || !opts.userPrompt.trim()) {
      throw new TypeError('Vision call requires a non-empty userPrompt.');
    }
    const maxTokens = opts.maxTokens ?? 512;
    if (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 4_096) {
      throw new RangeError('maxTokens must be an integer between 1 and 4096.');
    }

    const tier = this.#selectTier(opts.preferTier ?? 'auto');
    const isCloud = tier === 'cloud';
    const baseUrl = isCloud ? this.#cloudConfig.baseUrl : this.#localEndpoint!.baseUrl;
    const model = isCloud ? this.#cloudConfig.model : this.#localEndpoint!.model;
    const apiKey = isCloud ? this.#cloudConfig.apiKey : this.#localEndpoint!.apiKey;
    const timeoutMs = this.#cloudConfig.timeoutMs;
    const endpoint = resolveChatCompletionsUrl(baseUrl);

    const messages: Record<string, unknown>[] = [];
    if (opts.systemPrompt?.trim()) {
      messages.push({ role: 'system', content: opts.systemPrompt.trim() });
    }
    if (opts.imageJpeg && opts.imageJpeg.byteLength > 0) {
      const b64 = Buffer.from(opts.imageJpeg.buffer, opts.imageJpeg.byteOffset, opts.imageJpeg.byteLength).toString('base64');
      messages.push({
        role: 'user',
        content: [
          { type: 'text', text: opts.userPrompt },
          {
            type: 'image_url',
            image_url: {
              url: 'data:image/jpeg;base64,' + b64,
              detail: 'high',
            },
          },
        ],
      });
    } else {
      messages.push({ role: 'user', content: opts.userPrompt });
    }

    const payloadBody = JSON.stringify({
      model,
      temperature: 0,
      max_tokens: maxTokens,
      stream: false,
      response_format: { type: 'json_object' },
      messages,
    });
    const bytesSent = Buffer.byteLength(payloadBody, 'utf8');

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(apiKey ? { Authorization: 'Bearer ' + apiKey } : {}),
      ...(isCloud
        ? {
            'X-Cunea-Zero-Retention': this.#cloudConfig.zeroRetention ? '1' : '0',
            'X-Cunea-Frame-Scope': 'cropped-zone',
          }
        : {}),
    };

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(new DOMException('Vision request timed out.', 'TimeoutError'));
    }, timeoutMs);
    timer.unref?.();

    const signal = opts.signal ? AbortSignal.any([opts.signal, controller.signal]) : controller.signal;
    const enforceCloudLookup = isCloud && !isLoopbackHost(endpoint.hostname);
    const startedMs = this.#now();

    if (isCloud) this.#inFlightCloudChecks++;
    try {
      const responsePayload = await postJson(endpoint, payloadBody, headers, signal, tier, enforceCloudLookup);
      const finishedMs = this.#now();
      const text = readMessageContent(responsePayload);
      const parsed = extractJsonObject(text);
      this.#recordUsage(tier, bytesSent, finishedMs);

      return {
        text,
        parsed,
        tier,
        model,
        latencyMs: Math.max(0, finishedMs - startedMs),
        bytesSent,
      };
    } finally {
      clearTimeout(timer);
      if (isCloud) this.#inFlightCloudChecks--;
    }
  }

  #recordUsage(tier: VisionTier, bytesSent: number, nowMs: number): void {
    this.#rollUsageDay();
    const nextUsage: StoredVisionUsage = {
      ...this.#usage,
      cloudChecksToday: this.#usage.cloudChecksToday + (tier === 'cloud' ? 1 : 0),
      localChecksToday: this.#usage.localChecksToday + (tier === 'local' ? 1 : 0),
      totalCloudChecks: this.#usage.totalCloudChecks + (tier === 'cloud' ? 1 : 0),
      totalLocalChecks: this.#usage.totalLocalChecks + (tier === 'local' ? 1 : 0),
      cloudBytesToday: this.#usage.cloudBytesToday + (tier === 'cloud' ? bytesSent : 0),
      lastCheckAt: new Date(nowMs).toISOString(),
    };
    writePrivateJson(this.#usagePath, nextUsage);
    this.#usage = nextUsage;
  }
}
