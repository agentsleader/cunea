import assert from 'node:assert/strict';
import test from 'node:test';
import type { MonitorSnapshot } from '@cunea/shared';
import { buildPairingPayload } from '../src/mobile-pairing.ts';

import { buildSessionHeaders, parsePairingInput, resolveApiUrl, startNativeMonitorPoll } from '@cunea/shared';

const baseUrl = 'http://192.168.1.23:4310';
const code = '004872';
const secret = 'private_pairing-secret';
const token = 'saved-token';
const snapshot: MonitorSnapshot = {
  runId: null, mode: 'live', source: 'preview', modelAvailable: false,
  modelInput: 'rtsp', input: 'rtsp', mediaUrl: '/media/live.jpg', posterUrl: null,
  status: 'ready', offlineReason: null, finished: false, reading: null, positions: [],
  previewVersion: 0, events: [], evaluation: null, rollWindows: null, detectorError: null,
};
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

test('pairing input accepts the monitor QR, deep link, and manual address and code', () => {
  const { payload, deepLink } = buildPairingPayload({ host: '192.168.1.23', port: 4310, code, secret });
  const expected = { url: baseUrl, code, secret };
  assert.deepEqual(parsePairingInput(JSON.stringify(payload)), expected);
  assert.deepEqual(parsePairingInput(deepLink), expected);
  assert.deepEqual(parsePairingInput({ url: ' HTTP://Nursery-Mac.Local:4310/ ', code }),
    { url: 'http://nursery-mac.local:4310', code });
  assert.deepEqual(parsePairingInput(JSON.stringify({ url: baseUrl, code })), { url: baseUrl, code });
});

test('pairing input rejects public origins, injected authorities, and malformed credentials', () => {
  for (const url of ['https://example.com', 'http://8.8.8.8:4310', 'http://100.64.0.1:4310',
    'http://169.254.1.2:4310', 'http://192.168.1.23@evil.example:4310', 'http://user@192.168.1.23:4310',
    baseUrl + '\\@evil.example', 'http://192.168.1.23:4310/api', baseUrl + '?token=123',
    baseUrl + '#frag', '//192.168.1.23:4310', 'javascript:alert(1)', 'http://10.0.0.1:65536',
    'http://0xC0A80117:4310', 'http://192.168.1.23.evil.example:4310']) {
    assert.equal(parsePairingInput({ url, code }), null, url);
  }
  const encodedUrl = encodeURIComponent(baseUrl);
  for (const input of ['null', '[]', '{', JSON.stringify({ v: 2, url: baseUrl, code, secret }),
    JSON.stringify({ v: 1, url: baseUrl, code }), JSON.stringify({ url: baseUrl, code: Number(code) }),
    JSON.stringify({ url: baseUrl, code, secret: 'bad secret' }),
    `cunea://pair?url=${encodedUrl}&code=${code}`,
    `cunea://pair?url=${encodedUrl}&code=${code}&code=888888&secret=${secret}`,
    `cunea://pair?url=${encodedUrl}&code=${code}&secret=${secret}#frag`,
    `cunea://pair?url=%ZZ&code=${code}&secret=${secret}`,
    `cunea://evil?url=${encodedUrl}&code=${code}&secret=${secret}`]) {
    assert.equal(parsePairingInput(input), null, input);
  }
});

test('API paths stay relative for web and resolve against the paired origin for mobile', () => {
  assert.equal(resolveApiUrl('/api/snapshot?camera=1'), '/api/snapshot?camera=1');
  assert.equal(resolveApiUrl('/api/snapshot?camera=1', baseUrl + '/'), baseUrl + '/api/snapshot?camera=1');
  assert.throws(() => resolveApiUrl('https://example.com/api/snapshot', baseUrl), TypeError);
  assert.throws(() => resolveApiUrl('//example.com/api/snapshot', baseUrl), TypeError);
  assert.throws(() => resolveApiUrl('/\\example.com/api/snapshot', baseUrl), TypeError);
  assert.throws(() => resolveApiUrl('/api/snapshot', 'https://example.com'), TypeError);
});

test('session headers preserve extra fields with a single viewer marker and bearer credential', () => {
  const extra = { 'content-type': 'application/json', 'x-cunea-client': '0', authorization: 'replaced' };
  assert.deepEqual(buildSessionHeaders(), { 'X-Cunea-Client': '1' });
  assert.deepEqual(buildSessionHeaders({ token }, extra), {
    'content-type': 'application/json', 'X-Cunea-Client': '1', Authorization: 'Bearer ' + token,
  });
  assert.equal(extra['x-cunea-client'], '0');
  assert.equal(extra.authorization, 'replaced');
});

test('native polling delivers snapshots immediately and stops a scheduled request', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const snapshots: MonitorSnapshot[] = [];
  const fetchImpl = t.mock.fn<typeof fetch>(async (url, options) => {
    assert.equal(url, baseUrl + '/api/snapshot');
    assert.equal(options?.method, 'GET');
    assert.equal(options?.redirect, 'error');
    assert.equal(new Headers(options?.headers).get('Authorization'), 'Bearer ' + token);
    assert.equal(new Headers(options?.headers).get('X-Cunea-Client'), '1');
    assert.ok(options?.signal);
    return Response.json({ ...snapshot, previewVersion: snapshots.length });
  });
  const poll = startNativeMonitorPoll({
    baseUrl, token, intervalMs: 100, fetchImpl,
    onSnapshot: (value: MonitorSnapshot) => snapshots.push(value), onError: assert.fail,
  });
  t.after(poll.stop);
  await settle();
  assert.deepEqual(snapshots, [snapshot]);
  t.mock.timers.tick(100);
  await settle();
  assert.deepEqual(snapshots.map(({ previewVersion }) => previewVersion), [0, 1]);
  poll.stop();
  t.mock.timers.tick(1_000);
  await settle();
  assert.equal(fetchImpl.mock.callCount(), 2);
});

test('native polling backs off after consecutive failures and resets after recovery', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const errors: string[] = [];
  const snapshots: MonitorSnapshot[] = [];
  const fetchImpl = t.mock.fn<typeof fetch>(async () => {
    if (errors.length === 0) throw new Error('Wi-Fi unavailable');
    return errors.length === 1 ? new Response(null, { status: 503 }) : Response.json(snapshot);
  });
  const poll = startNativeMonitorPoll({
    baseUrl, token, intervalMs: 100, fetchImpl,
    onSnapshot: (value: MonitorSnapshot) => snapshots.push(value), onError: (error: Error) => errors.push(error.message),
  });
  t.after(poll.stop);
  await settle();
  assert.deepEqual(errors, ['Wi-Fi unavailable']);

  t.mock.timers.tick(199);
  assert.equal(fetchImpl.mock.callCount(), 1);
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual(errors, ['Wi-Fi unavailable', 'The monitor returned HTTP 503.']);
  t.mock.timers.tick(399);
  assert.equal(fetchImpl.mock.callCount(), 2);
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual(snapshots, [snapshot]);

  t.mock.timers.tick(100);
  await settle();
  assert.equal(fetchImpl.mock.callCount(), 4);
  assert.deepEqual(snapshots, [snapshot, snapshot]);
});

test('native polling falls back to the first SSE snapshot and closes the response', async (t) => {
  const routes: string[] = [];
  const frames: MonitorSnapshot[] = [];
  const cancel = t.mock.fn();
  const frame = { ...snapshot, liveCamera: { id: 'crib', name: 'Bébé' } };
  const encoder = new TextEncoder();
  const event = encoder.encode(': heartbeat\r\n\r\nretry: 1000\r\ndata: ' + JSON.stringify(frame) + '\r\n\r\n');
  const split = event.indexOf(0xc3) + 1;
  const fetchImpl: typeof fetch = async (url) => {
    const route = String(url);
    routes.push(route);
    if (route.endsWith('/api/snapshot')) return new Response(null, { status: 404 });
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(event.slice(0, split));
        controller.enqueue(event.slice(split));
      },
      cancel,
    }), { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
  };
  const poll = startNativeMonitorPoll({
    baseUrl, token, fetchImpl, onSnapshot: (value: MonitorSnapshot) => frames.push(value), onError: assert.fail,
  });
  t.after(poll.stop);
  await settle();
  assert.deepEqual(routes, [baseUrl + '/api/snapshot', baseUrl + '/api/stream']);
  assert.deepEqual(frames, [frame]);
  assert.equal(cancel.mock.callCount(), 1);
});

test('stop aborts an in-flight request and suppresses late callbacks', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let signal: AbortSignal | undefined;
  let finish: ((response: Response) => void) | undefined;
  const fetchImpl = t.mock.fn<typeof fetch>(async (_url, options) => {
    signal = options?.signal ?? undefined;
    return new Promise((resolve) => { finish = resolve; });
  });
  const onSnapshot = t.mock.fn();
  const onError = t.mock.fn();
  const poll = startNativeMonitorPoll({ baseUrl, token, fetchImpl, onSnapshot, onError });
  assert.equal(signal?.aborted, false);
  poll.stop();
  poll.stop();
  assert.equal(signal?.aborted, true);
  finish?.(new Response(null, { status: 404 }));
  await settle();
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(fetchImpl.mock.callCount(), 1);
  assert.equal(onSnapshot.mock.callCount(), 0);
  assert.equal(onError.mock.callCount(), 0);
});

test('a stalled native request times out and enters backoff', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fetchImpl = t.mock.fn<typeof fetch>(async (_url, options) => new Promise((_resolve, reject) => {
    options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true });
  }));
  const errors: Error[] = [];
  const poll = startNativeMonitorPoll({
    baseUrl, token, intervalMs: 100, fetchImpl, onSnapshot: () => assert.fail('Unexpected snapshot'), onError: (error: Error) => errors.push(error),
  });
  t.after(poll.stop);
  t.mock.timers.tick(5_000);
  await settle();
  assert.deepEqual(errors.map(({ message }) => message), ['The monitor request timed out.']);
  t.mock.timers.tick(199);
  assert.equal(fetchImpl.mock.callCount(), 1);
  t.mock.timers.tick(1);
  assert.equal(fetchImpl.mock.callCount(), 2);
});
