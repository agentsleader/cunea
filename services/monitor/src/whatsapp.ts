import { constants } from 'node:fs';
import { chmod, open } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { WhatsAppMode, WhatsAppPublicConfig, WhatsAppSendResult } from '@cunea/shared';
import { writePrivateJson } from './camera-secrets.ts';
import { isPrivateDevboxHost, lookupPrivateDevbox } from './detectors.ts';
import { MAX_SNAPSHOT_BYTES } from './snapshots.ts';

export type { WhatsAppMode, WhatsAppPublicConfig, WhatsAppSendResult } from '@cunea/shared';

const cloudBase = 'https://graph.facebook.com/v22.0';
const requestTimeout = 15_000;
const autoCooldown = 60_000;
const maxBridgeResponseBytes = 64 * 1024;
const filename = 'nursery.jpg';
const mimetype = 'image/jpeg';

export class WhatsAppError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function validateBridgeUrl(value: string): URL {
  const url = URL.parse(value);
  const authority = /^https?:\/\/(\[[a-f0-9:]+\]|[a-z0-9.-]+)(?::\d+)?(?:\/|$)/i.exec(value);
  if (!url || !authority || authority[1].toLowerCase() !== url.hostname ||
      url.username || url.password || /[?#\\]/.test(value) || !isPrivateDevboxHost(url.hostname)) {
    throw new WhatsAppError(400, 'Enter a loopback or private network HTTP(S) bridge URL without credentials, a query, or a fragment.');
  }
  return url;
}

export function normalizeRecipient(value: string, mode: Exclude<WhatsAppMode, 'off'>): string {
  const trimmed = value.trim();
  if (mode === 'bridge' && /^\d+(?:-\d+)?@g\.us$|^\d+@c\.us$/.test(trimmed)) return trimmed;
  const digits = trimmed.replace(/[ -]/g, '').replace(/^\+/, '');
  if (!/^[1-9]\d{7,14}$/.test(digits)) {
    throw new WhatsAppError(400, mode === 'cloud' ? 'Enter a WhatsApp phone number with its country code.' :
      'Enter a WhatsApp phone number with its country code or a WAHA chat ID.');
  }
  return mode === 'bridge' ? digits + '@c.us' : digits;
}

export function validateJpeg(jpeg: Buffer): void {
  if (!Buffer.isBuffer(jpeg) || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) {
    throw new WhatsAppError(400, 'Expected a JPEG photo.');
  }
  if (jpeg.length > MAX_SNAPSHOT_BYTES) throw new WhatsAppError(413, 'The photo is too large.');
}

type Config = {
  mode: WhatsAppMode;
  autoAlertPhotos: boolean;
  to?: string;
  bridgeUrl?: string;
  bridgeSession?: string;
  bridgeApiKey?: string;
  phoneNumberId?: string;
  accessToken?: string;
};

type SendPhotoOptions = {
  jpeg: Buffer;
  caption?: string;
  to?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  /** Test seam. Monitor configuration and HTTP routes always use the pinned Meta endpoint. */
  cloudBaseUrl?: string;
};

const textLimits = {
  to: 128, bridgeUrl: 2048, bridgeSession: 128, bridgeApiKey: 4096, phoneNumberId: 64, accessToken: 4096,
} as const;

function readPatch(value: unknown): Partial<Config> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new WhatsAppError(400, 'Expected WhatsApp settings.');
  }
  const patch: Partial<Config> = {};
  for (const [key, input] of Object.entries(value)) {
    if (key === 'mode' && (input === 'off' || input === 'bridge' || input === 'cloud')) {
      patch.mode = input;
    } else if (key === 'autoAlertPhotos' && typeof input === 'boolean') {
      patch.autoAlertPhotos = input;
    } else if (Object.hasOwn(textLimits, key) && typeof input === 'string' &&
        !/[\p{Cc}\p{Cs}]/u.test(input)) {
      const field = key as keyof typeof textLimits;
      const text = input.trim();
      if (text.length > textLimits[field]) throw new WhatsAppError(400, 'A WhatsApp setting is too long.');
      patch[field] = text;
    } else {
      throw new WhatsAppError(400, 'Invalid WhatsApp settings.');
    }
  }
  if (patch.bridgeUrl) validateBridgeUrl(patch.bridgeUrl);
  if (patch.phoneNumberId && !/^\d+$/.test(patch.phoneNumberId)) {
    throw new WhatsAppError(400, 'Enter the numeric WhatsApp Phone Number ID.');
  }
  if (patch.bridgeApiKey && !/^[\x21-\x7e]+$/.test(patch.bridgeApiKey) ||
      patch.accessToken && !/^[\x21-\x7e]+$/.test(patch.accessToken)) {
    throw new WhatsAppError(400, 'Enter a valid WhatsApp credential.');
  }
  return patch;
}

function envDefaults(env: NodeJS.ProcessEnv) {
  const values = {
    mode: env.WHATSAPP_MODE, to: env.WHATSAPP_TO,
    bridgeUrl: env.WHATSAPP_BRIDGE_URL, bridgeSession: env.WHATSAPP_BRIDGE_SESSION,
    bridgeApiKey: env.WHATSAPP_BRIDGE_API_KEY,
    phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID, accessToken: env.WHATSAPP_ACCESS_TOKEN,
    autoAlertPhotos: /^(?:1|true|yes|on)$/i.test(env.WHATSAPP_AUTO_ALERT_PHOTOS?.trim() ?? ''),
  };
  return readPatch(Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)));
}

function configured(config: Config): boolean {
  if (!config.to) return false;
  if (config.mode === 'bridge') return Boolean(config.bridgeUrl);
  return config.mode === 'cloud' && Boolean(config.phoneNumberId && config.accessToken);
}

function recipientMask(config: Config): string | undefined {
  if (!config.to) return;
  const chatId = normalizeRecipient(config.to, config.mode === 'cloud' ? 'cloud' : 'bridge');
  const digits = chatId.split('@', 1)[0].replace('-', '');
  return '••••' + digits.slice(Math.max(1, digits.length - 4));
}

async function readSavedConfig(path: string): Promise<Partial<Config>> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 64 * 1024) throw new Error();
    await chmod(dirname(path), 0o700);
    await file.chmod(0o600);
    return readPatch(JSON.parse(await file.readFile('utf8')));
  } finally {
    await file.close();
  }
}

async function fetchPost(fetchImpl: typeof fetch, url: string | URL, headers: Record<string, string>,
  body: string | FormData, signal: AbortSignal): Promise<unknown> {
  const response = await fetchImpl(url, { method: 'POST', redirect: 'error', headers, body, signal });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error();
  }
  return response.json().catch(() => undefined);
}

function postToBridge(url: URL, headers: Record<string, string>, body: string, signal: AbortSignal) {
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise<unknown>((resolve, reject) => {
    // Pin DNS to a checked private address and keep the URL hostname for HTTP and TLS.
    const request = send(url, {
      method: 'POST', headers: { ...headers, 'Content-Length': String(Buffer.byteLength(body)) },
      signal, family: 4, lookup: lookupPrivateDevbox, agent: false,
    }, async (response) => {
      if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
        response.destroy();
        reject(new Error());
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      try {
        for await (const chunk of response as AsyncIterable<Buffer>) {
          size += chunk.length;
          if (size > maxBridgeResponseBytes) break;
          chunks.push(chunk);
        }
        resolve(size <= maxBridgeResponseBytes ? JSON.parse(Buffer.concat(chunks).toString()) : undefined);
      } catch {
        // A successful bridge response can omit a message ID.
        resolve(undefined);
      }
    });
    request.on('error', reject);
    request.end(body);
  });
}

export class WhatsAppStore {
  #pending: Promise<unknown> = Promise.resolve();
  #lastAutoSent = -Infinity;
  #defaults: Config;
  #saved: Partial<Config>;
  #config: Config;
  readonly #path: string;

  private constructor(path: string, defaults: Partial<Config>, saved: Partial<Config>) {
    this.#path = path;
    this.#defaults = { mode: 'off', autoAlertPhotos: false, ...defaults };
    this.#saved = saved;
    this.#config = this.#merge(saved);
  }

  static async open(path = join(homedir(), '.cunea', 'whatsapp.json'), env = process.env) {
    const defaults = envDefaults(env);
    try {
      return new WhatsAppStore(path, defaults, await readSavedConfig(path));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new WhatsAppStore(path, defaults, {});
      throw new Error('Cunea could not read the saved WhatsApp settings.');
    }
  }

  #merge(saved: Partial<Config>): Config {
    const config = { ...this.#defaults, ...saved };
    if (config.to) normalizeRecipient(config.to, config.mode === 'cloud' ? 'cloud' : 'bridge');
    return config;
  }

  getPublicConfig(): WhatsAppPublicConfig {
    const config = this.#config;
    const { mode, autoAlertPhotos, bridgeUrl, bridgeSession, phoneNumberId } = config;
    const recipientMasked = recipientMask(config);
    return {
      mode, configured: configured(config), autoAlertPhotos,
      ...(recipientMasked && { recipientMasked }),
      ...(bridgeUrl && { bridgeUrl }),
      ...(bridgeSession && { bridgeSession }),
      ...(phoneNumberId && { phoneNumberId }),
      hasSecret: Boolean(mode === 'cloud' ? config.accessToken : mode === 'bridge' && config.bridgeApiKey),
    };
  }

  async update(patch: unknown): Promise<WhatsAppPublicConfig> {
    const clean = readPatch(patch);
    const update = this.#pending.then(async () => {
      const saved = { ...this.#saved, ...clean };
      const config = this.#merge(saved);
      try { await writePrivateJson(this.#path, saved); }
      catch { throw new WhatsAppError(500, 'Cunea could not save the WhatsApp settings.'); }
      this.#saved = saved;
      this.#config = config;
      return this.getPublicConfig();
    });
    this.#pending = update.catch(() => undefined);
    return update;
  }

  canAutoSend(now = performance.now()): boolean {
    return now - this.#lastAutoSent >= autoCooldown;
  }

  markAutoSent(now = performance.now()): void {
    this.#lastAutoSent = now;
  }

  async sendPhoto({ jpeg, caption = '', to, signal, fetchImpl, cloudBaseUrl }: SendPhotoOptions): Promise<WhatsAppSendResult> {
    const config = { ...this.#config, to: to ?? this.#config.to };
    const provider = config.mode;
    if (provider === 'off' || !configured(config)) throw new WhatsAppError(400, 'Set up WhatsApp photo sending in Settings.');
    validateJpeg(jpeg);
    const recipient = normalizeRecipient(config.to!, provider);
    const timeout = AbortSignal.timeout(requestTimeout);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const jsonHeaders = { 'Content-Type': 'application/json' };
    let id: unknown;
    try {
      requestSignal.throwIfAborted();
      if (provider === 'bridge') {
        const bridge = validateBridgeUrl(config.bridgeUrl!);
        bridge.pathname = bridge.pathname.replace(/\/+$/, '') + '/api/sendImage';
        const headers = { ...jsonHeaders, ...(config.bridgeApiKey && { 'X-Api-Key': config.bridgeApiKey }) };
        const body = JSON.stringify({
          session: config.bridgeSession || 'default', chatId: recipient, caption,
          file: { mimetype, filename, data: jpeg.toString('base64') },
        });
        const result = (fetchImpl ? await fetchPost(fetchImpl, bridge, headers, body, requestSignal) :
          await postToBridge(bridge, headers, body, requestSignal)) as { id?: unknown } | undefined;
        id = result?.id;
      } else {
        const endpoint = (cloudBaseUrl ?? cloudBase).replace(/\/+$/, '') + '/' + config.phoneNumberId;
        const headers = { Authorization: 'Bearer ' + config.accessToken };
        const form = new FormData();
        form.set('messaging_product', 'whatsapp');
        form.set('type', mimetype);
        form.set('file', new Blob([Uint8Array.from(jpeg)], { type: mimetype }), filename);
        const post = fetchImpl ?? fetch;
        const media = await fetchPost(post, endpoint + '/media', headers, form, requestSignal) as { id?: unknown } | undefined;
        if (typeof media?.id !== 'string' || !media.id.trim()) throw new Error();
        const body = JSON.stringify({
          messaging_product: 'whatsapp', to: recipient, type: 'image', image: { id: media.id, caption },
        });
        const result = await fetchPost(post, endpoint + '/messages', { ...headers, ...jsonHeaders }, body,
          requestSignal) as { messages?: { id?: unknown }[] } | undefined;
        id = result?.messages?.[0]?.id;
      }
      requestSignal.throwIfAborted();
    } catch {
      throw new WhatsAppError(502, requestSignal.aborted ? 'The WhatsApp photo request timed out or was cancelled.' :
        'WhatsApp could not send the photo. Check the provider settings and try again.');
    }
    const messageId = typeof id === 'string' && /^[a-z0-9_+.=/@:-]{1,512}$/i.test(id) &&
      ![config.accessToken, config.bridgeApiKey].some((secret) => secret && id.includes(secret)) ? id : undefined;
    return { ok: true, provider, ...(messageId && { messageId }), sentAt: new Date().toISOString() };
  }
}
