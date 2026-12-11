import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import type { ResultSource, RollEvent } from '@cunea/shared';

export type AlertKind = 'roll' | 'sound' | 'offline';
type LegacyAlertKind = 'tummy_roll' | 'camera_offline';

export interface AlertPayload {
  id: string;
  kind: AlertKind | LegacyAlertKind;
  title: string;
  message: string;
  source: ResultSource;
  detectedAt: string;
  frameMs?: number;
  db?: number;
  liveViewUrl?: string;
}

export interface AlertChannel {
  /** A public label for delivery history. */
  readonly name: string;
  send(payload: AlertPayload, signal?: AbortSignal): Promise<void>;
}

export interface AlertDelivery {
  channel: string;
  ok: boolean;
  attemptedAt: string;
  durationMs: number;
  error?: string;
}

export interface AlertDispatcherOptions {
  allowSimulated?: boolean;
  cooldownMs?: Partial<Record<AlertPayload['kind'], number>>;
  liveViewUrl?: string;
  channelTimeoutMs?: number;
}

const HISTORY_LIMIT = 50;
const DELIVERY_TIMEOUT_MS = 15_000;
const HTTP_TIMEOUT_MS = 10_000;
const SOUND_COOLDOWN_MS = 30_000;

// Only locally constructed messages may enter history. Remote bodies, child process
// output, and arbitrary errors can contain credentials, URLs, or alert content.
class AlertError extends Error {
  readonly #publicMessage: string;

  constructor(message: string) {
    super(message);
    this.#publicMessage = message;
  }

  static publicMessage(error: unknown): string | undefined {
    if (typeof error === 'object' && error !== null && #publicMessage in error) {
      return error.#publicMessage;
    }
  }
}

export class AlertDispatcher {
  private readonly channels: readonly AlertChannel[];
  private readonly options: AlertDispatcherOptions;
  private readonly cooldownMs: Record<AlertKind, number>;
  private readonly channelTimeoutMs: number;
  private readonly lastAttempt = new Map<AlertKind, number>();
  private readonly deliveries: AlertDelivery[] = [];
  private nextDelivery = 0;

  constructor(channels: readonly AlertChannel[], options: AlertDispatcherOptions = {}) {
    this.channels = [...channels];
    this.options = { ...options };
    const cooldowns = options.cooldownMs;
    this.cooldownMs = {
      roll: cooldowns?.roll ?? cooldowns?.tummy_roll ?? 0,
      sound: cooldowns?.sound ?? SOUND_COOLDOWN_MS,
      offline: cooldowns?.offline ?? cooldowns?.camera_offline ?? 0,
    };
    const timeout = options.channelTimeoutMs ?? DELIVERY_TIMEOUT_MS;
    this.channelTimeoutMs = Number.isInteger(timeout) && timeout > 0 && timeout <= 2_147_483_647
      ? timeout : DELIVERY_TIMEOUT_MS;
  }

  async dispatch(payload: AlertPayload): Promise<AlertDelivery[]> {
    if (payload.source === 'simulated' && this.options.allowSimulated !== true) return [];
    if (!this.channels.length) return [];

    const kind = payload.kind === 'tummy_roll' ? 'roll' : payload.kind === 'camera_offline' ? 'offline' : payload.kind;
    const cooldown = this.cooldownMs[kind];
    if (Number.isFinite(cooldown) && cooldown > 0) {
      const now = performance.now();
      if (now - (this.lastAttempt.get(kind) ?? -Infinity) < cooldown) return [];
      this.lastAttempt.set(kind, now);
    }

    const liveViewUrl = payload.liveViewUrl ?? this.options.liveViewUrl;
    const alert = { ...payload, ...(liveViewUrl !== undefined && { liveViewUrl }) };
    const settled = await Promise.allSettled(this.channels.map((channel) => this.deliver(channel, alert)));
    return settled.flatMap((result) => result.status === 'fulfilled' ? [result.value] : []);
  }

  dispatchRollEvent(event: RollEvent, liveViewUrl?: string): Promise<AlertDelivery[]> {
    return this.dispatch({
      id: event.id,
      kind: 'tummy_roll',
      title: 'Cunea',
      message: event.message,
      source: event.source,
      detectedAt: event.detectedAt,
      frameMs: event.frameMs,
      ...(liveViewUrl !== undefined && { liveViewUrl }),
    });
  }

  dispatchSoundAlert(event: { id: string; message: string; detectedAt: string; db?: number }): Promise<AlertDelivery[]> {
    return this.dispatch({
      id: event.id,
      kind: 'sound',
      title: 'Cunea · Nursery Sound Alert',
      message: event.message,
      source: 'model',
      detectedAt: event.detectedAt,
      ...(event.db !== undefined && { db: event.db }),
    });
  }

  /** Completed attempts in completion order, oldest first. */
  history(): AlertDelivery[] {
    return [...this.deliveries.slice(this.nextDelivery), ...this.deliveries.slice(0, this.nextDelivery)]
      .map((delivery) => ({ ...delivery }));
  }

  private async deliver(channel: AlertChannel, payload: AlertPayload): Promise<AlertDelivery> {
    const name = channel.name;
    const attemptedAt = new Date().toISOString();
    const startedAt = performance.now();
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new AlertError('Alert delivery timed out.');
        reject(error);
        controller.abort(error);
      }, this.channelTimeoutMs);
    });

    let error: string | undefined;
    try {
      const send = Promise.resolve().then(() => channel.send({ ...payload }, controller.signal));
      await Promise.race([send, deadline]);
    } catch (reason) {
      error = AlertError.publicMessage(reason) ?? 'Alert delivery failed.';
    } finally {
      clearTimeout(timer);
    }

    const delivery: AlertDelivery = {
      channel: name,
      ok: error === undefined,
      attemptedAt,
      durationMs: performance.now() - startedAt,
      ...(error !== undefined && { error }),
    };
    this.deliveries[this.nextDelivery] = delivery;
    this.nextDelivery = (this.nextDelivery + 1) % HISTORY_LIMIT;
    return { ...delivery };
  }
}

const NOTIFICATION_SCRIPT = [
  'on run argv',
  '  display notification (item 1 of argv) with title (item 2 of argv)',
  'end run',
].join('\n');
const DEFAULT_MAC_SOUND = '/System/Library/Sounds/Ping.aiff';
const execFileAsync = promisify(execFile);

type MacCommandRunner = (file: string, args: string[], signal?: AbortSignal) => Promise<void>;

export interface MacNotificationOptions {
  sound?: string | false;
  run?: MacCommandRunner;
}

export class MacNotificationChannel implements AlertChannel {
  readonly name = 'mac';
  private readonly soundPath?: string;
  private readonly run: MacCommandRunner;

  constructor(options: MacNotificationOptions = {}) {
    if (options.sound !== false) this.soundPath = resolve(options.sound ?? DEFAULT_MAC_SOUND);
    this.run = options.run ?? (async (file, args, signal) => {
      await execFileAsync(file, args, { signal, timeout: DELIVERY_TIMEOUT_MS });
    });
  }

  async send(payload: AlertPayload, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new AlertError('Alert delivery was cancelled.');
    // The script is fixed. Payload text only reaches its argv list.
    const run = async (file: string, args: string[]) => this.run(file, args, signal);
    const commands = [run('/usr/bin/osascript', ['-e', NOTIFICATION_SCRIPT, '--', payload.message, payload.title])];
    if (this.soundPath) commands.push(run('/usr/bin/afplay', [this.soundPath]));
    const [notification, sound] = await Promise.allSettled(commands);
    if (signal?.aborted) throw new AlertError('Alert delivery was cancelled.');
    if (notification.status === 'rejected') throw new AlertError('Mac notification command failed.');
    if (sound?.status === 'rejected') throw new AlertError('Mac alert sound failed.');
  }
}

export interface PushoverOptions {
  appToken: string;
  userKey: string;
  priority?: number;
  sound?: string;
  retrySeconds?: number;
  expireSeconds?: number;
}

const PUSHOVER_ENDPOINT = 'https://api.pushover.net/1/messages.json';

export class PushoverChannel implements AlertChannel {
  readonly name = 'pushover';
  readonly #options: PushoverOptions;

  constructor(options: PushoverOptions) {
    this.#options = { ...options };
  }

  async send(payload: AlertPayload, signal?: AbortSignal): Promise<void> {
    const options = this.#options;
    const configuredPriority = integerOr(options.priority, 0);
    const priority = configuredPriority >= -2 && configuredPriority <= 2 ? configuredPriority : 0;
    const form = new URLSearchParams({
      token: options.appToken,
      user: options.userKey,
      title: payload.title,
      message: payload.message,
      priority: String(priority),
    });
    if (payload.liveViewUrl) form.set('url', payload.liveViewUrl);
    if (options.sound) form.set('sound', options.sound);
    if (priority === 2) {
      form.set('retry', String(Math.max(30, integerOr(options.retrySeconds, 60))));
      form.set('expire', String(Math.min(10_800, Math.max(1, integerOr(options.expireSeconds, 300)))));
      if (!options.sound) form.set('sound', 'persistent');
    }

    await postAlert(PUSHOVER_ENDPOINT, { body: form }, signal, true);
  }
}

export class WebhookChannel implements AlertChannel {
  readonly name = 'webhook';
  readonly #endpoint: URL | null;
  readonly #token?: string;

  constructor(url: string, token?: string) {
    this.#endpoint = URL.parse(url);
    this.#token = token;
  }

  async send(payload: AlertPayload, signal?: AbortSignal): Promise<void> {
    const endpoint = this.#endpoint;
    if (!endpoint || !['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) {
      throw new AlertError('Webhook URL must be HTTP(S) with no embedded credentials.');
    }
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.#token) headers.Authorization = `Bearer ${this.#token}`;
    await postAlert(endpoint, { headers, body: JSON.stringify(payload) }, signal);
  }
}

export class ConsoleLogChannel implements AlertChannel {
  readonly name = 'console';

  async send(payload: AlertPayload, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new AlertError('Alert delivery was cancelled.');
    console.info(`[Cunea alert] ${payload.kind} (${payload.source})`);
  }
}

async function postAlert(
  endpoint: string | URL,
  init: RequestInit,
  signal?: AbortSignal,
  checkPushoverStatus = false,
): Promise<void> {
  const timeout = AbortSignal.timeout(HTTP_TIMEOUT_MS);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    requestSignal.throwIfAborted();
    const response = await fetch(endpoint, { ...init, method: 'POST', redirect: 'error', signal: requestSignal });
    if (response.ok && checkPushoverStatus) {
      const result = await response.json() as { status?: number } | null;
      if (result?.status !== 1) throw new AlertError('Pushover did not accept the alert.');
    } else {
      void response.body?.cancel().catch(() => undefined);
      if (!response.ok) throw new AlertError(`Alert endpoint returned HTTP ${response.status}.`);
    }
  } catch (reason) {
    const message = AlertError.publicMessage(reason);
    if (message) throw new AlertError(message);
    if (signal?.aborted) throw new AlertError('Alert delivery was cancelled.');
    if (timeout.aborted) throw new AlertError('Alert HTTP request timed out.');
    throw new AlertError('Alert HTTP request failed.');
  }
}

function integerOr(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) ? value : fallback;
}

export function createAlertDispatcherFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  liveViewUrl?: string,
): AlertDispatcher {
  const channels: AlertChannel[] = [];
  if (process.platform === 'darwin' && env.ALERT_MAC_ENABLED?.trim().toLowerCase() !== 'false') {
    const sound = env.ALERT_MAC_SOUND?.trim();
    channels.push(new MacNotificationChannel({ sound: sound?.toLowerCase() === 'false' ? false : sound || undefined }));
  }
  const appToken = env.PUSHOVER_APP_TOKEN?.trim();
  const userKey = env.PUSHOVER_USER_KEY?.trim();
  if (appToken && userKey) {
    channels.push(new PushoverChannel({
      appToken,
      userKey,
      priority: Number(env.PUSHOVER_PRIORITY),
      sound: env.PUSHOVER_SOUND?.trim(),
      retrySeconds: env.PUSHOVER_RETRY_S?.trim() ? Number(env.PUSHOVER_RETRY_S) : undefined,
      expireSeconds: env.PUSHOVER_EXPIRE_S?.trim() ? Number(env.PUSHOVER_EXPIRE_S) : undefined,
    }));
  }
  const webhookUrl = env.ALERT_WEBHOOK_URL?.trim();
  if (webhookUrl) channels.push(new WebhookChannel(webhookUrl, env.ALERT_WEBHOOK_TOKEN?.trim()));

  if (env.ALERT_CONSOLE_ENABLED?.trim().toLowerCase() === 'true') channels.push(new ConsoleLogChannel());

  return new AlertDispatcher(channels, {
    allowSimulated: env.ALERT_ALLOW_SIMULATED?.trim().toLowerCase() === 'true',
    liveViewUrl,
  });
}
