import { request as httpRequest } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { readStreamCredentials } from './camera-secrets.ts';
import type { StreamCredentials } from './camera-secrets.ts';
import { isLoopbackHost, localIpv4Lookup } from './cnp-nodes.ts';
import type { SpatialNodeCapability } from './cnp-nodes.ts';
import { analyzeNurseryExtras, isPrivateDevboxHost, LocalVlmDetector, parseSurfacePosition } from './detectors.ts';
import type { Detector as PositionDetector, NurseryExtrasOptions, nurseryExtrasSchema, VideoFrame } from './detectors.ts';
import { validateCameraHost } from './thingino.ts';

export type { PositionDetector, VideoFrame };
export type VisionProvider = PositionDetector;
type NurseryVisionProvider = VisionProvider & Pick<LocalVlmDetector, 'analyzeNurseryExtras'>;

export type VisionProviderKind = 'ollama' | 'mlx' | 'openai-compatible';

export interface VisionProviderConfig {
  kind: VisionProviderKind;
  baseUrl: string;
  model: string;
  apiKey?: string;
  allowPrivateNetwork?: boolean;
  timeoutMs?: number;
}

type MlxVlmOptions = Omit<VisionProviderConfig, 'kind' | 'baseUrl'> & { baseUrl?: string; kind?: 'mlx' };

const DEFAULT_TIMEOUT_MS = 45_000;
const surfacePrompt = [
  'Look at this overhead crib camera image.',
  'Which surface of the baby or doll is facing UP toward the camera?',
  'Ignore head direction alone if the torso clearly rests on its back.',
  'Return ONLY one word from this list:',
  'front (face/chest facing up),',
  'side (body lying on its side in profile),',
  'back (back of head and back of torso facing up),',
  'unclear (crib empty, blocked, or ambiguous).',
].join(' ');

function checkedBaseUrl(value: string, allowPrivateNetwork: boolean | undefined): URL {
  const url = URL.parse(value);
  if (!url || !/^https?:\/\/[^/]/i.test(value) || url.username || url.password || url.port === '0' ||
      /[\s\p{Cc}\\?#]/u.test(value) || /^https?:\/\/[^/]*@/i.test(value) ||
      !(isLoopbackHost(url.hostname) || (allowPrivateNetwork === true && isPrivateDevboxHost(url.hostname)))) {
    throw new TypeError('Vision requires a loopback HTTP(S) endpoint or an opted-in private devbox.');
  }
  return url;
}

function checkedTimeout(timeoutMs = DEFAULT_TIMEOUT_MS): number {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new RangeError('Vision timeout must be a positive number of milliseconds.');
  }
  return timeoutMs;
}

class ModelHttpError extends Error {
  readonly status: number;
  constructor(status: number) {
    super('Local vision provider returned HTTP ' + status + '.');
    this.status = status;
  }
}

async function readModelResponse(response: IncomingMessage): Promise<unknown> {
  const status = response.statusCode ?? 0;
  if (status < 200 || status >= 300) {
    response.destroy();
    throw new ModelHttpError(status);
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of response) {
    const data = chunk as Buffer;
    bytes += data.length;
    if (bytes > 65_536) throw new Error('Local vision response is too large.');
    chunks.push(data);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

const lookupDevbox = localIpv4Lookup(isPrivateDevboxHost);

function postModel(endpoint: URL, data: object, apiKey: string | undefined, signal: AbortSignal): Promise<unknown> {
  signal.throwIfAborted();
  const send = endpoint.protocol === 'https:' ? httpsRequest : httpRequest;
  const body = JSON.stringify(data);
  return new Promise((resolve, reject) => {
    const request = send(endpoint, {
      method: 'POST', family: 4, lookup: lookupDevbox, agent: false, signal,
      headers: {
        'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
        ...(apiKey && { Authorization: 'Bearer ' + apiKey }),
      },
    }, (response) => { void readModelResponse(response).then(resolve, reject); });
    request.on('error', reject);
    request.end(body);
  });
}

function modelFailure(error: unknown, signal: AbortSignal): never {
  if (signal.aborted) {
    if (signal.reason instanceof DOMException && signal.reason.name === 'TimeoutError') {
      throw new DOMException('Local vision request timed out.', 'TimeoutError');
    }
    throw new DOMException('Local vision request was aborted.', 'AbortError');
  }
  if (error instanceof ModelHttpError) throw error;
  throw new Error('Local vision request failed.');
}

function withPath(base: URL, pathname: string): URL {
  const endpoint = new URL(base);
  endpoint.pathname = pathname;
  return endpoint;
}

function chatEndpoint(base: URL): URL {
  const path = base.pathname.replace(/\/$/, '') || '/v1';
  return withPath(base, path.endsWith('/chat/completions') ? path : path + '/chat/completions');
}

function chatMessage(imageUrl: string, prompt: string) {
  return {
    role: 'user',
    content: [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: imageUrl } }],
  };
}

type ModelResponse = {
  text?: unknown;
  message?: { content?: unknown };
  choices?: { message?: { content?: unknown } }[];
} | null;

export class MlxVlmDetector implements NurseryVisionProvider {
  readonly source = 'model';
  readonly #endpoint: URL;
  readonly #chatFallback?: URL;
  readonly #mode: 'generate' | 'chat';
  readonly #model: string;
  readonly #apiKey?: string;
  readonly #timeoutMs: number;

  constructor({ baseUrl = 'http://127.0.0.1:8080', model, apiKey, allowPrivateNetwork, timeoutMs }: MlxVlmOptions) {
    const base = checkedBaseUrl(baseUrl, allowPrivateNetwork);
    const path = base.pathname.replace(/\/$/, '');
    this.#mode = !path || path.endsWith('/generate') ? 'generate' : 'chat';
    this.#endpoint = this.#mode === 'generate' ? withPath(base, path || '/generate') : chatEndpoint(base);
    if (!path) this.#chatFallback = chatEndpoint(base);
    this.#model = model;
    this.#apiKey = apiKey;
    this.#timeoutMs = checkedTimeout(timeoutMs);
  }

  async detect(frame: VideoFrame, signal: AbortSignal) {
    return parseSurfacePosition(await this.ask(frame, surfacePrompt, signal, 16));
  }

  analyzeNurseryExtras(frame: VideoFrame, options: NurseryExtrasOptions, signal: AbortSignal) {
    return analyzeNurseryExtras(options, (prompt) => this.ask(frame, prompt, signal));
  }

  async ask(frame: VideoFrame, prompt: string, signal: AbortSignal, maxTokens = 512): Promise<unknown> {
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(this.#timeoutMs)]);
    const imageUrl = 'data:image/jpeg;base64,' + frame.jpeg.toString('base64');
    const options = { model: this.#model, max_tokens: maxTokens, temperature: 0, stream: false };
    try {
      if (this.#mode === 'generate') {
        try {
          const result = await postModel(this.#endpoint, { ...options, prompt, image: [imageUrl] },
            this.#apiKey, requestSignal) as ModelResponse;
          return result?.text;
        } catch (error) {
          if (!this.#chatFallback || !(error instanceof ModelHttpError) || ![404, 405].includes(error.status)) throw error;
        }
      }
      const result = await postModel(this.#chatFallback ?? this.#endpoint, {
        ...options, messages: [chatMessage(imageUrl, prompt)],
      }, this.#apiKey, requestSignal) as ModelResponse;
      return result?.choices?.[0]?.message?.content;
    } catch (error) {
      return modelFailure(error, requestSignal);
    }
  }
}

/** Adapt position inference when an explicit provider configuration overrides detector defaults. */
class ConfiguredLocalVlmDetector extends LocalVlmDetector {
  readonly #config: VisionProviderConfig;
  readonly #endpoint: URL;

  constructor(config: VisionProviderConfig, base: URL) {
    super(base.href, config.model, config.apiKey, { allowPrivateNetwork: config.allowPrivateNetwork });
    this.#config = { ...config };
    this.#endpoint = config.kind === 'ollama' ? new URL('/api/chat', base) : chatEndpoint(base);
  }

  override async detect(frame: VideoFrame, signal: AbortSignal) {
    return parseSurfacePosition(await this.chat(frame, surfacePrompt, signal));
  }

  protected override async chat(frame: VideoFrame, prompt: string, signal: AbortSignal, schema?: typeof nurseryExtrasSchema) {
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(this.#config.timeoutMs ?? DEFAULT_TIMEOUT_MS)]);
    const image = frame.jpeg.toString('base64');
    const ollama = this.#config.kind === 'ollama';
    const body = ollama ? {
      think: false, options: { temperature: 0 }, ...(schema && { format: schema }),
      messages: [{ role: 'user', content: prompt, images: [image] }],
    } : {
      temperature: 0,
      ...(schema && { response_format: { type: 'json_schema', json_schema: { name: 'nursery_extras', strict: true, schema } } }),
      messages: [chatMessage('data:image/jpeg;base64,' + image, prompt)],
    };
    try {
      const result = await postModel(this.#endpoint, { model: this.#config.model, stream: false, ...body },
        this.#config.apiKey, requestSignal) as ModelResponse;
      return ollama ? result?.message?.content : result?.choices?.[0]?.message?.content;
    } catch (error) {
      return modelFailure(error, requestSignal);
    }
  }
}

export function createVisionDetector(config: VisionProviderConfig): NurseryVisionProvider {
  if (config.kind === 'mlx') return new MlxVlmDetector({ ...config, kind: 'mlx' });
  if (config.kind !== 'ollama' && config.kind !== 'openai-compatible') throw new TypeError('Unknown vision provider.');
  const base = checkedBaseUrl(config.baseUrl, config.allowPrivateNetwork);
  checkedTimeout(config.timeoutMs);
  const inferredOllama = base.port === '11434' || process.env.VLM_OLLAMA_NO_THINK === '1';
  if (config.timeoutMs !== undefined || inferredOllama !== (config.kind === 'ollama') ||
      (!inferredOllama && (base.pathname === '/' || /\/chat\/completions\/?$/.test(base.pathname)))) {
    return new ConfiguredLocalVlmDetector(config, base);
  }
  return new LocalVlmDetector(base.href, config.model, config.apiKey, { allowPrivateNetwork: config.allowPrivateNetwork });
}

export interface CameraStreamOptions {
  host: string;
  scheme?: 'rtsp' | 'rtsps';
  port?: number;
  path?: string;
  credentials?: StreamCredentials;
}

type CameraControls = Record<string, boolean | number | string>;

export interface CameraDriver {
  readonly id: string;
  readonly kind: string;
  readonly capabilities: readonly SpatialNodeCapability[];
  buildStreamUrl(options: CameraStreamOptions): string | Promise<string>;
  readControls?(signal?: AbortSignal): Promise<CameraControls>;
  applyControls?(controls: CameraControls, signal?: AbortSignal): Promise<void>;
}

export class GenericRtspCameraDriver implements CameraDriver {
  readonly id = 'generic-rtsp';
  readonly kind = 'rtsp';
  readonly capabilities = Object.freeze(['video', 'audio'] as const);

  buildStreamUrl({ host, scheme = 'rtsp', port = scheme === 'rtsps' ? 322 : 554, path = '/', credentials }: CameraStreamOptions): string {
    if ((scheme !== 'rtsp' && scheme !== 'rtsps') || !Number.isInteger(port) || port < 1 || port > 65_535 ||
        typeof path !== 'string' || path.length > 512 || !path.startsWith('/') ||
        /[\s?#\\\u0000-\u001f\u007f]|%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(path)) {
      throw new TypeError('Enter an RTSP or RTSPS port from 1 to 65535 and a stream path beginning with /.');
    }
    if (typeof host !== 'string') throw new TypeError('Enter a local RTSP host.');
    const hostname = host.trim().toLowerCase();
    const cameraHost = isLoopbackHost(hostname) ? hostname : validateCameraHost(hostname);
    const { username, password } = readStreamCredentials(credentials === undefined ? {} : credentials);
    const url = new URL(scheme + '://' + cameraHost + ':' + port + path);
    url.username = encodeURIComponent(username);
    url.password = encodeURIComponent(password);
    return url.href;
  }
}
