import type { MonitorSnapshot } from './index.ts';
import { resolveServerUrl, validateMonitorServerUrl } from './server-config.ts';

export interface PairedSession {
  serverUrl: string;
  token: string;
  deviceName?: string;
}

export interface PairingInput {
  url: string;
  code: string;
  secret?: string;
}

export function parsePairingInput(raw: string | Pick<PairingInput, 'url' | 'code'>): PairingInput | null {
  let value: unknown = raw;
  if (typeof raw === 'string') {
    const input = raw.trim();
    const link = /^cunea:\/\/pair\?([^#]+)$/i.exec(input);
    try {
      if (link) {
        const query = new URLSearchParams(link[1]);
        if (['url', 'code', 'secret'].some((key) => query.getAll(key).length !== 1)) return null;
        value = { v: 1, url: query.get('url'), code: query.get('code'), secret: query.get('secret') };
      } else {
        value = JSON.parse(input);
      }
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { v, url, code, secret } = value as Record<string, unknown>;
  if (typeof url !== 'string' || typeof code !== 'string' || !/^\d{6}$/.test(code)) return null;
  if (v !== undefined && (v !== 1 || secret === undefined)) return null;
  if (secret !== undefined && (typeof secret !== 'string' || !/^[A-Za-z0-9_-]+$/.test(secret))) return null;

  const server = validateMonitorServerUrl(url);
  return server.ok ? { url: server.url, code, ...(secret !== undefined && { secret }) } : null;
}

export function resolveApiUrl(path: string, baseUrl?: string): string {
  return resolveServerUrl(path, baseUrl);
}

export function buildSessionHeaders(session?: { token?: string }, extra?: Record<string, string>): Record<string, string> {
  const headers = { ...extra };
  const token = session?.token;
  for (const name of Object.keys(headers)) {
    const lower = name.toLowerCase();
    if (lower === 'x-cunea-client' || (token && lower === 'authorization')) delete headers[name];
  }
  headers['X-Cunea-Client'] = '1';
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

export class NativeMonitorHttpError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`The monitor returned HTTP ${status}.`);
    this.status = status;
  }
}

interface NativeMonitorPollOptions {
  baseUrl: string;
  token: string;
  intervalMs?: number;
  fetchImpl?: typeof fetch;
  onSnapshot: (snapshot: MonitorSnapshot) => void;
  onError: (error: Error) => void;
}

const REQUEST_TIMEOUT_MS = 5_000;
const MAX_BACKOFF_MS = 30_000;
const MAX_EVENT_LENGTH = 1_048_576;

async function readStreamSnapshot(response: Response): Promise<MonitorSnapshot> {
  const reader = response.body?.getReader?.();
  if (!reader) throw new Error('This monitor needs a snapshot endpoint for native polling.');
  const decoder = new TextDecoder();
  let pending = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) throw new Error('The monitor stream ended before sending a snapshot.');
      pending += decoder.decode(value, { stream: true });
      if (pending.length > MAX_EVENT_LENGTH) throw new Error('The monitor event is too large.');
      for (let separator = /\r?\n\r?\n/.exec(pending); separator; separator = /\r?\n\r?\n/.exec(pending)) {
        const event = pending.slice(0, separator.index);
        pending = pending.slice(separator.index + separator[0].length);
        const data = event.split(/\r?\n/).filter((line) => line.startsWith('data:'))
          .map((line) => line.slice(5).replace(/^ /, '')).join('\n');
        if (data) return JSON.parse(data) as MonitorSnapshot;
      }
    }
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export function startNativeMonitorPoll({
  baseUrl, token, intervalMs = 1_000, fetchImpl = fetch, onSnapshot, onError,
}: NativeMonitorPollOptions): { stop: () => void } {
  if (!Number.isInteger(intervalMs) || intervalMs < 1 || intervalMs > 2_147_483_647) {
    throw new RangeError('Enter a valid native monitor poll interval.');
  }
  if (!baseUrl.trim()) throw new TypeError('Enter the paired monitor address.');
  const snapshotUrl = resolveApiUrl('/api/snapshot', baseUrl);
  const streamUrl = resolveApiUrl('/api/stream', baseUrl);
  const maxDelay = Math.max(intervalMs, MAX_BACKOFF_MS);
  let delay = intervalMs;
  let url = snapshotUrl;
  let stopped = false;
  let scheduled: ReturnType<typeof setTimeout> | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let inFlight: AbortController | undefined;

  const request = (endpoint: string, signal: AbortSignal) => fetchImpl(endpoint, {
    method: 'GET', signal, redirect: 'error',
    headers: buildSessionHeaders({ token }, {
      Accept: endpoint === streamUrl ? 'application/json, text/event-stream' : 'application/json',
    }),
  });

  async function poll() {
    if (stopped) return;
    const controller = new AbortController();
    inFlight = controller;
    timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      let response = await request(url, controller.signal);
      if (!controller.signal.aborted && url === snapshotUrl && [404, 405, 501].includes(response.status)) {
        void response.body?.cancel().catch(() => undefined);
        url = streamUrl;
        response = await request(url, controller.signal);
      }
      if (controller.signal.aborted || !response.ok) {
        void response.body?.cancel().catch(() => undefined);
        if (controller.signal.aborted) throw new Error('The monitor request timed out.');
        throw new NativeMonitorHttpError(response.status);
      }

      const contentType = response.headers?.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
      const snapshot = contentType === 'text/event-stream'
        ? await readStreamSnapshot(response) : await response.json() as MonitorSnapshot;
      if (controller.signal.aborted) throw new Error('The monitor request timed out.');
      if (!stopped) {
        delay = intervalMs;
        onSnapshot(snapshot);
      }
    } catch (error) {
      if (!stopped) {
        delay = Math.min(delay * 2, maxDelay);
        onError(controller.signal.aborted ? new Error('The monitor request timed out.')
          : error instanceof Error ? error : new Error('Cunea couldn’t reach the monitor.'));
      }
    } finally {
      clearTimeout(timeout);
      inFlight = undefined;
      if (!stopped) scheduled = setTimeout(() => { void poll(); }, delay);
    }
  }

  void poll();
  return {
    stop() {
      stopped = true;
      clearTimeout(scheduled);
      clearTimeout(timeout);
      inFlight?.abort();
    },
  };
}
