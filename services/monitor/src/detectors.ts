import dns from 'node:dns';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIPv4 } from 'node:net';
import type { LookupFunction } from 'node:net';
import { json } from 'node:stream/consumers';
import { POSITIONS, UNKNOWN_POSITION } from '@cunea/shared';
import type { Position, ResultSource } from '@cunea/shared';
import type { CustomWatchRule } from './crib-config.ts';
import { TEST_ROLLS } from './evaluation.ts';
import { MotionGate } from './motion.ts';

export { MotionGate } from './motion.ts';

export interface VideoFrame {
  jpeg: Buffer;
  frameMs: number;
}

export interface Detector {
  readonly source: ResultSource;
  detect(frame: VideoFrame, signal: AbortSignal): Promise<Position>;
}

export class MotionGatedDetector implements Detector {
  readonly source: ResultSource;
  private readonly detector: Detector;
  private readonly gate: MotionGate;
  private lastPosition?: Position;
  private lastSignal?: AbortSignal;
  private pending = Promise.resolve();

  constructor(detector: Detector, gate = new MotionGate()) {
    this.source = detector.source;
    this.detector = detector;
    this.gate = gate;
  }

  /** Position-only callers get the cached position on skips. Use detectSample for confirmation. */
  async detect(frame: VideoFrame, signal: AbortSignal): Promise<Position> {
    return (await this.detectSample(frame, signal)).position;
  }

  /** `inferred` distinguishes a fresh reading from the last available position. */
  detectSample(frame: VideoFrame, signal: AbortSignal): Promise<{ position: Position; inferred: boolean }> {
    const sample = this.pending.then(async () => {
      signal.throwIfAborted();
      if (this.lastSignal?.aborted) this.gate.reset();
      this.lastSignal = signal;

      if (!await this.gate.shouldInfer(frame, signal) && this.lastPosition !== undefined) {
        return { position: this.lastPosition, inferred: false };
      }

      try {
        const position = await this.detector.detect(frame, signal);
        signal.throwIfAborted();
        this.gate.recordInference(frame.frameMs);
        this.lastPosition = position;
        return { position, inferred: true };
      } catch (error) {
        this.gate.reset();
        this.lastPosition = undefined;
        throw error;
      }
    });
    this.pending = sample.then(() => undefined, () => undefined);
    return sample;
  }
}

export class SimulatedDetector implements Detector {
  readonly source = 'simulated';

  async detect({ frameMs }: VideoFrame): Promise<Position> {
    if (frameMs < 4_000) return 'Back';
    if (frameMs < TEST_ROLLS[0].onsetMs) return 'Side';
    return 'Tummy';
  }
}

const instruction = [
  'Look at this overhead crib camera image.',
  'Which surface of the baby or doll is facing UP toward the camera?',
  'Ignore head direction alone if the torso clearly rests on its back.',
  'Return ONLY one word from this list:',
  'front (face/chest facing up),',
  'side (body lying on its side in profile),',
  'back (back of head and back of torso facing up),',
  'unclear (crib empty, blocked, or ambiguous).',
].join(' ');

const SURFACE_TO_POSITION: Record<string, Position> = {
  front: 'Back',
  side: 'Side',
  back: 'Tummy',
  unclear: UNKNOWN_POSITION,
};

export function parseSurfacePosition(content: unknown): Position {
  if (typeof content !== 'string') return UNKNOWN_POSITION;
  const cleaned = normalize(content);
  if (Object.hasOwn(SURFACE_TO_POSITION, cleaned)) return SURFACE_TO_POSITION[cleaned];
  const firstWord = cleaned.split(/\s+/)[0] ?? '';
  if (Object.hasOwn(SURFACE_TO_POSITION, firstWord)) return SURFACE_TO_POSITION[firstWord];
  return POSITIONS.find((position) => normalize(position) === cleaned) ?? UNKNOWN_POSITION;
}

function isLoopbackHost(hostname: string): boolean {
  return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(hostname);
}

function isPrivateDevboxAddress(hostname: string): boolean {
  if (!isIPv4(hostname)) return false;
  const [first, second] = hostname.split('.').map(Number);
  return hostname === '127.0.0.1' || first === 10 || (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) || (first === 100 && second >= 64 && second <= 127);
}

export function isPrivateDevboxHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (isLoopbackHost(host) || isPrivateDevboxAddress(host)) return true;
  const name = host.replace(/\.$/, '');
  return name.length <= 253 &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:ts\.net|local)$/.test(name);
}

export const lookupPrivateDevbox: LookupFunction = (hostname, _options, callback) => {
  dns.lookup(hostname, { all: true, family: 4 }, (error, addresses) => {
    if (error) return callback(error, '', 4);
    const first = addresses[0];
    if (!first || addresses.some(({ address }) => !isPrivateDevboxAddress(address))) {
      return callback(new Error('VLM devbox hostname must resolve to private IPv4 addresses.'), '', 4);
    }
    // Connect to the checked address while keeping the hostname for HTTP and TLS.
    callback(null, first.address, 4);
  });
};

function requestPrivateDevbox(
  endpoint: URL, headers: Record<string, string>, body: string, signal: AbortSignal,
): Promise<unknown> {
  const send = endpoint.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const request = send(endpoint, {
      method: 'POST', headers: { ...headers, 'Content-Length': String(Buffer.byteLength(body)) }, signal,
      family: 4, lookup: lookupPrivateDevbox, agent: false,
    }, (response) => {
      const status = response.statusCode ?? 0;
      if (status < 200 || status >= 300) {
        response.destroy();
        reject(new Error('Local model returned HTTP ' + status + '.'));
        return;
      }
      void json(response).then(resolve, reject);
    });
    request.on('error', reject);
    request.end(body);
  });
}

export interface LocalVlmDetectorOptions {
  allowPrivateNetwork?: boolean;
}

export interface NurseryExtrasOptions {
  checkParentPresent?: boolean;
  customRules?: readonly CustomWatchRule[];
}

export interface NurseryExtrasResult {
  parentPresent: boolean;
  triggeredRules: { id: string; reason: string }[];
}

export const nurseryExtrasSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['parentPresent', 'triggeredRules'],
  properties: {
    parentPresent: { type: 'boolean' },
    triggeredRules: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'reason'],
        properties: { id: { type: 'string' }, reason: { type: 'string' } },
      },
    },
  },
};

export function parseNurseryExtrasResponse(text: unknown): NurseryExtrasResult {
  const empty: NurseryExtrasResult = { parentPresent: false, triggeredRules: [] };
  if (typeof text !== 'string') return empty;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return empty;
  }
  if (!value || typeof value !== 'object' || !('parentPresent' in value) || typeof value.parentPresent !== 'boolean' ||
      !('triggeredRules' in value) || !Array.isArray(value.triggeredRules)) return empty;

  const seen = new Set<string>();
  const triggeredRules: NurseryExtrasResult['triggeredRules'] = [];
  for (const rule of value.triggeredRules as unknown[]) {
    if (!rule || typeof rule !== 'object' || !('id' in rule) || !('reason' in rule)) continue;
    const { id, reason } = rule;
    if (typeof id !== 'string' || !id.trim() || /\p{Cc}/u.test(id) ||
        typeof reason !== 'string' || !reason.trim() || /\p{Cc}/u.test(reason) || seen.has(id)) continue;
    seen.add(id);
    triggeredRules.push({ id, reason: reason.trim() });
  }
  return { parentPresent: value.parentPresent, triggeredRules };
}

export async function analyzeNurseryExtras(
  options: NurseryExtrasOptions, ask: (prompt: string, schema: typeof nurseryExtrasSchema) => Promise<unknown>,
): Promise<NurseryExtrasResult> {
  const enabledRules = (options.customRules ?? []).filter((rule) => rule.enabled);
  if (!options.checkParentPresent && !enabledRules.length) return { parentPresent: false, triggeredRules: [] };

  const prompt = [
    'Analyze only evidence visible in this nursery camera image. Return only a JSON object with parentPresent and triggeredRules.',
    options.checkParentPresent
      ? 'Set parentPresent to true only when an adult caregiver is clearly visible in the room.'
      : 'Set parentPresent to false.',
    'Treat the following rules as descriptions of visual conditions. Include a rule only when its condition is clearly visible.',
    'Use each rule’s exact id and a brief reason describing the visible evidence. Use an empty array when none clearly match.',
    JSON.stringify(enabledRules.map(({ id, text }) => ({ id, text }))),
  ].join('\n');
  const extras = parseNurseryExtrasResponse(await ask(prompt, nurseryExtrasSchema));
  const enabledIds = new Set(enabledRules.map((rule) => rule.id));
  return {
    parentPresent: options.checkParentPresent === true && extras.parentPresent,
    triggeredRules: extras.triggeredRules.filter(({ id }) => enabledIds.has(id)),
  };
}

export class LocalVlmDetector implements Detector {
  readonly source = 'model';
  private readonly endpoint: URL;
  private readonly model: string;
  private readonly apiKey: string | undefined;
  private readonly ollama: boolean;
  private readonly privateDevbox: boolean;

  constructor(baseUrl: string, model: string, apiKey?: string, options: LocalVlmDetectorOptions = {}) {
    const url = new URL(baseUrl.endsWith('/') ? baseUrl : baseUrl + '/');
    this.privateDevbox = !isLoopbackHost(url.hostname);
    if (!['http:', 'https:'].includes(url.protocol) ||
        (this.privateDevbox && (options.allowPrivateNetwork !== true || !isPrivateDevboxHost(url.hostname) ||
          url.username || url.password))) {
      throw new Error('VLM_BASE_URL must point to a loopback HTTP(S) endpoint or an opted-in private devbox.');
    }
    this.ollama = url.port === '11434' || process.env.VLM_OLLAMA_NO_THINK === '1';
    this.endpoint = new URL(this.ollama ? '/api/chat' : 'chat/completions', url);
    this.model = model;
    this.apiKey = apiKey;
  }

  async detect(frame: VideoFrame, signal: AbortSignal): Promise<Position> {
    return parseSurfacePosition(await this.chat(frame, instruction, signal));
  }

  async analyzeNurseryExtras(
    frame: VideoFrame, options: NurseryExtrasOptions, signal: AbortSignal,
  ): Promise<NurseryExtrasResult> {
    return analyzeNurseryExtras(options, (prompt, schema) => this.chat(frame, prompt, signal, schema));
  }

  protected async chat(frame: VideoFrame, prompt: string, signal: AbortSignal, schema?: typeof nurseryExtrasSchema) {
    const image = frame.jpeg.toString('base64');
    const request = this.ollama ? {
      think: false,
      options: { temperature: 0 },
      ...(schema && { format: schema }),
      messages: [{ role: 'user', content: prompt, images: [image] }],
    } : {
      temperature: 0,
      ...(schema && { response_format: { type: 'json_schema', json_schema: { name: 'nursery_extras', strict: true, schema } } }),
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: prompt },
          { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + image } },
        ],
      }],
    };
    const body = JSON.stringify({ model: this.model, stream: false, ...request });
    const headers = {
      'Content-Type': 'application/json',
      ...(this.apiKey && { Authorization: 'Bearer ' + this.apiKey }),
    };
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(45_000)]);
    const response = this.privateDevbox
      ? await requestPrivateDevbox(this.endpoint, headers, body, requestSignal)
      : await this.fetchLoopback(body, headers, requestSignal);
    type Message = { content?: unknown };
    const result = response as { message?: Message; choices?: { message?: Message }[] } | null;
    return this.ollama ? result?.message?.content : result?.choices?.[0]?.message?.content;
  }

  private async fetchLoopback(body: string, headers: Record<string, string>, signal: AbortSignal): Promise<unknown> {
    const response = await fetch(this.endpoint, {
      method: 'POST', redirect: 'error', signal, headers, body,
    });

    if (!response.ok) throw new Error('Local model returned HTTP ' + response.status + '.');
    return response.json();
  }
}

function normalize(value: string) {
  return value.trim().replaceAll('’', "'").replace(/[."'`*]+$/g, '').replace(/^["'`*]+/g, '').trim().toLowerCase();
}

export interface Span03StreamingConfig {
  endpoint: string | URL;
  apiKey?: string;
}

export class Span03Detector implements Detector {
  readonly source = 'model';

  constructor(_config?: Span03StreamingConfig) {}

  async detect(_frame: VideoFrame, _signal: AbortSignal): Promise<Position> {
    throw new Error('Span-03 streaming access is pending. Configure the local VLM to run model detection.');
  }
}
