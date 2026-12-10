import assert from 'node:assert/strict';
import dns from 'node:dns';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { json } from 'node:stream/consumers';
import test from 'node:test';
import type { TestContext } from 'node:test';
import {
  LocalVlmDetector, SimulatedDetector, Span03Detector, isPrivateDevboxHost, parseNurseryExtrasResponse, parseSurfacePosition,
} from '../src/detectors.ts';
import type { Span03StreamingConfig } from '../src/detectors.ts';

const signal = new AbortController().signal;
const frame = { jpeg: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), frameMs: 0 };

function useNoThink(t: TestContext, value: string) {
  const previous = process.env.VLM_OLLAMA_NO_THINK;
  process.env.VLM_OLLAMA_NO_THINK = value;
  t.after(() => {
    if (previous === undefined) delete process.env.VLM_OLLAMA_NO_THINK;
    else process.env.VLM_OLLAMA_NO_THINK = previous;
  });
}

test('parseSurfacePosition maps overhead camera-facing surface to crib position', () => {
  assert.equal(parseSurfacePosition('front'), 'Back');
  assert.equal(parseSurfacePosition('Front.'), 'Back');
  assert.equal(parseSurfacePosition('front (face/chest facing up)'), 'Back');
  assert.equal(parseSurfacePosition('side'), 'Side');
  assert.equal(parseSurfacePosition('back'), 'Tummy');
  assert.equal(parseSurfacePosition('back.'), 'Tummy');
  assert.equal(parseSurfacePosition('unclear'), 'Can’t tell');
  assert.equal(parseSurfacePosition('Can’t tell'), 'Can’t tell');
  assert.equal(parseSurfacePosition('Tummy'), 'Tummy');
  assert.equal(parseSurfacePosition('constructor'), 'Can’t tell');
  assert.equal(parseSurfacePosition('__proto__ unexpected'), 'Can’t tell');
  assert.equal(parseSurfacePosition(''), 'Can’t tell');
  assert.equal(parseSurfacePosition(undefined), 'Can’t tell');
});

test('loopback port 11434 selects native Ollama with raw base64 and thinking disabled', async (t) => {
  useNoThink(t, '0');
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ message: { content: 'back' } }));
  const detector = new LocalVlmDetector('http://[::1]:11434/v1', 'qwen3-vl:8b');
  assert.equal(await detector.detect(frame, signal), 'Tummy');
  assert.equal(fetch.mock.callCount(), 1);
  const [url, init] = fetch.mock.calls[0].arguments as unknown as [URL, RequestInit];
  assert.equal(url.href, 'http://[::1]:11434/api/chat');
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  const body = JSON.parse(String(init.body));
  const [message] = body.messages;
  assert.match(message.content, /Which surface .* facing UP toward the camera/);
  assert.deepEqual(body, {
    model: 'qwen3-vl:8b', stream: false, think: false, options: { temperature: 0 },
    messages: [{ role: 'user', content: message.content, images: [frame.jpeg.toString('base64')] }],
  });
});

test('the Ollama flag selects the native endpoint on a custom loopback port', async (t) => {
  useNoThink(t, '1');
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ message: { content: 'unclear' } }));
  const detector = new LocalVlmDetector('http://localhost:11500', 'qwen3-vl:8b');
  assert.equal(await detector.detect(frame, signal), 'Can’t tell');
  const [url] = fetch.mock.calls[0].arguments as unknown as [URL];
  assert.equal(url.href, 'http://localhost:11500/api/chat');
});

test('a non-Ollama loopback endpoint keeps the OpenAI message and authorization format', async (t) => {
  useNoThink(t, '0');
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({
    choices: [{ message: { content: 'front' } }],
  }));
  const detector = new LocalVlmDetector('http://127.0.0.1:1234/v1', 'local-model', 'local-key');
  assert.equal(await detector.detect(frame, signal), 'Back');
  const [url, init] = fetch.mock.calls[0].arguments as unknown as [URL, RequestInit];
  assert.equal(url.href, 'http://127.0.0.1:1234/v1/chat/completions');
  const headers = new Headers(init.headers);
  assert.equal(headers.get('authorization'), 'Bearer local-key');
  assert.equal(headers.get('content-type'), 'application/json');
  const body = JSON.parse(String(init.body));
  const [prompt] = body.messages[0].content;
  assert.match(prompt.text, /front .*side .*back .*unclear/);
  assert.deepEqual(body, {
    model: 'local-model', stream: false, temperature: 0,
    messages: [{
      role: 'user', content: [
        { type: 'text', text: prompt.text },
        { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + frame.jpeg.toString('base64') } },
      ],
    }],
  });
});

test('local requests retain cancellation, errors and loopback validation', async (t) => {
  t.mock.method(globalThis, 'fetch', async (_url: URL, init: RequestInit) => {
    init.signal?.throwIfAborted();
    return new Response(null, { status: 503 });
  });
  const detector = new LocalVlmDetector('http://localhost:11434', 'qwen3-vl:8b');
  await assert.rejects(detector.detect(frame, signal), /HTTP 503/);
  await assert.rejects(detector.detect(frame, AbortSignal.abort()), { name: 'AbortError' });
  assert.throws(() => new LocalVlmDetector('http://example.com:11434/v1', 'model'), /loopback/);
  assert.throws(() => new LocalVlmDetector('ftp://localhost:11434/v1', 'model'), /HTTP/);
});

test('devbox opt-in accepts Tailscale and LAN hosts and rejects public or lookalike hosts', () => {
  const privateHosts = [
    '100.64.0.0', '100.127.255.255', '10.7.0.18', '172.16.0.4', '172.31.255.255',
    '192.168.1.20', ('devbox.' + ['example', 'ts', 'net'].join('.') + ''), 'devbox.office.local', 'DEVBOX.LOCAL.',
  ];
  for (const host of privateHosts) {
    assert.equal(isPrivateDevboxHost(host), true, host);
    assert.throws(() => new LocalVlmDetector('http://' + host + ':11434', 'model'), /loopback/);
    assert.doesNotThrow(() => new LocalVlmDetector('http://' + host + ':11434', 'model', undefined,
      { allowPrivateNetwork: true }), host);
  }
  for (const host of ['127.0.0.1', 'localhost', '[::1]']) {
    assert.equal(isPrivateDevboxHost(host), true, host);
    assert.doesNotThrow(() => new LocalVlmDetector('https://' + host, 'model'), host);
  }
  assert.equal(isPrivateDevboxHost('::1'), true);
  for (const host of [
    '100.63.255.255', '100.128.0.0', '172.15.255.255', '172.32.0.0', '192.169.0.0', '169.254.1.1',
    '8.8.8.8', '127.0.0.2', '[2606:4700::1]', 'example.com', ('devbox.' + ['example', 'ts', 'net'].join('.') + '.example.com'),
    'devbox.local.example.com', 'ts.net', 'local', 'devbox..local',
  ]) {
    assert.equal(isPrivateDevboxHost(host), false, host);
    assert.throws(() => new LocalVlmDetector('http://' + host, 'model', undefined,
      { allowPrivateNetwork: true }), /loopback/);
  }
  assert.throws(() => new LocalVlmDetector('ftp://devbox.local', 'model', undefined, { allowPrivateNetwork: true }), /HTTP/);
  assert.throws(() => new LocalVlmDetector(('http://devbox.' + ['example', 'ts', 'net'].join('.') + '@8.8.8.8'), 'model', undefined,
    { allowPrivateNetwork: true }), /loopback/);
});

test('private devbox DNS is checked on each connection and redirects are rejected', { timeout: 5_000 }, async (t) => {
  useNoThink(t, '1');
  const host = ('devbox.' + ['example', 'ts', 'net'].join('.') + '');
  const calls: { host?: string; body: unknown }[] = [];
  let redirect = false;
  const server = createServer(async (req, res) => {
    calls.push({ host: req.headers.host, body: await json(req) });
    if (redirect) res.writeHead(302, { Location: 'http://8.8.8.8/api/chat' }).end();
    else res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"message":{"content":"front"}}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  let resolvedAddresses = [{ address: '127.0.0.1', family: 4 }];
  const resolve = t.mock.method(dns, 'lookup', (
    hostname: string, options: dns.LookupAllOptions, callback: (err: null, results: dns.LookupAddress[]) => void,
  ) => {
    assert.equal(hostname, host);
    assert.deepEqual(options, { all: true, family: 4 });
    queueMicrotask(() => callback(null, resolvedAddresses));
  });
  const detector = new LocalVlmDetector('http://' + host + ':' + address.port, 'model', undefined, { allowPrivateNetwork: true });
  assert.equal(await detector.detect(frame, signal), 'Back');
  assert.equal(calls[0].host, host + ':' + address.port);
  assert.deepEqual((calls[0].body as { messages: { images: string[] }[] }).messages[0].images, [frame.jpeg.toString('base64')]);
  redirect = true;
  await assert.rejects(detector.detect(frame, signal), /HTTP 302/);
  for (const denied of [[], [{ address: '8.8.8.8', family: 4 }], [...resolvedAddresses, { address: '8.8.8.8', family: 4 }]]) {
    resolvedAddresses = denied;
    await assert.rejects(detector.detect(frame, signal), /must resolve to private IPv4/);
  }
  assert.equal(calls.length, 2);
  assert.equal(resolve.mock.callCount(), 5);
});

test('parseNurseryExtrasResponse requires JSON with a boolean and well-formed rule results', () => {
  const valid = { id: 'blanket', reason: 'A blanket is covering the face.' };
  assert.deepEqual(parseNurseryExtrasResponse(JSON.stringify({
    parentPresent: true,
    triggeredRules: [
      null, { id: 5, reason: 'A reason' }, { id: 'missing-reason' }, { id: 'bad', reason: '' },
      { id: '', reason: 'A reason' }, { id: 'bad', reason: 'a\nb' },
      { ...valid, reason: '  ' + valid.reason + '  ' }, { ...valid, reason: 'Duplicate' },
    ],
  })), { parentPresent: true, triggeredRules: [valid] });
  for (const text of [
    null, 'invalid', 'null', '[]', '{}', '{"parentPresent":true}', '{"parentPresent":"true","triggeredRules":[]}',
    '{"parentPresent":true,"triggeredRules":{}}', '```json\n{"parentPresent":true,"triggeredRules":[]}\n```',
  ]) assert.deepEqual(parseNurseryExtrasResponse(text), { parentPresent: false, triggeredRules: [] });
});

test('Ollama nursery extras use a strict schema and only return enabled, requested results', async (t) => {
  useNoThink(t, '0');
  const enabled = { id: 'climb', text: 'Flag a toddler climbing out.', enabled: true, cooldownMinutes: 5 };
  const disabled = { id: 'blanket', text: 'Flag a blanket covering the face.', enabled: false, cooldownMinutes: 5 };
  const triggered = { id: 'climb', reason: 'The toddler is over the crib rail.' };
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ message: { content: JSON.stringify({
    parentPresent: true,
    triggeredRules: [triggered, { id: 'blanket', reason: 'Covered' }, { id: 'invented', reason: 'Other' }],
  }) } }));
  const detector = new LocalVlmDetector('http://localhost:11434', 'model');
  assert.deepEqual(await detector.analyzeNurseryExtras(frame, { customRules: [disabled] }, signal),
    { parentPresent: false, triggeredRules: [] });
  assert.equal(fetch.mock.callCount(), 0);

  assert.deepEqual(await detector.analyzeNurseryExtras(frame, {
    checkParentPresent: true, customRules: [enabled, disabled],
  }, signal), { parentPresent: true, triggeredRules: [triggered] });
  const [url, init] = fetch.mock.calls[0].arguments as unknown as [URL, RequestInit];
  const body = JSON.parse(String(init.body));
  assert.equal(url.pathname, '/api/chat');
  assert.equal(init.redirect, 'error');
  assert.equal(body.think, false);
  assert.equal(body.format.additionalProperties, false);
  assert.deepEqual(body.format.required, ['parentPresent', 'triggeredRules']);
  assert.deepEqual(body.messages[0].images, [frame.jpeg.toString('base64')]);
  assert.match(body.messages[0].content, /adult caregiver/);
  assert.ok(body.messages[0].content.includes(enabled.text));
  assert.ok(!body.messages[0].content.includes(disabled.text));
  assert.deepEqual(await detector.analyzeNurseryExtras(frame, { customRules: [enabled] }, signal),
    { parentPresent: false, triggeredRules: [triggered] });
});

test('OpenAI-compatible nursery extras request strict JSON schema in the existing image format', async (t) => {
  useNoThink(t, '0');
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({
    choices: [{ message: { content: '{"parentPresent":true,"triggeredRules":[]}' } }],
  }));
  const detector = new LocalVlmDetector('http://127.0.0.1:1234/v1', 'model', 'key');
  assert.deepEqual(await detector.analyzeNurseryExtras(frame, { checkParentPresent: true }, signal),
    { parentPresent: true, triggeredRules: [] });
  const [url, init] = fetch.mock.calls[0].arguments as unknown as [URL, RequestInit];
  const body = JSON.parse(String(init.body));
  assert.equal(url.pathname, '/v1/chat/completions');
  assert.equal(new Headers(init.headers).get('authorization'), 'Bearer key');
  assert.equal(body.response_format.type, 'json_schema');
  assert.equal(body.response_format.json_schema.strict, true);
  assert.equal(body.messages[0].content[1].image_url.url, 'data:image/jpeg;base64,' + frame.jpeg.toString('base64'));
});

test('simulated roll timing and the Span-03 streaming placeholder remain available', async () => {
  const simulated = new SimulatedDetector();
  assert.equal(await simulated.detect({ ...frame, frameMs: 3_999 }), 'Back');
  assert.equal(await simulated.detect({ ...frame, frameMs: 4_000 }), 'Side');
  assert.equal(await simulated.detect({ ...frame, frameMs: 8_000 }), 'Tummy');
  const config: Span03StreamingConfig = { endpoint: 'https://example.com', apiKey: 'example' };
  const span = new Span03Detector(config);
  assert.equal(span.source, 'model');
  await assert.rejects(span.detect(frame, signal), /streaming access is pending/);
});
