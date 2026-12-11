import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import dns from 'node:dns';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { RequestListener } from 'node:http';
import { json } from 'node:stream/consumers';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { LocalVlmDetector } from '../src/detectors.ts';
import { createVisionDetector, GenericRtspCameraDriver, MlxVlmDetector } from '../src/vision-providers.ts';

const frame = { jpeg: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), frameMs: 0 };
const model = 'fixture-model';
const signal = new AbortController().signal;

async function listen(t: TestContext, handler: RequestListener) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return new URL('http://127.0.0.1:' + address.port);
}

test('MLX native generate sends the overhead surface prompt and maps all four labels', { timeout: 5_000 }, async (t) => {
  const cases = [
    ['front', 'Back'], ['side', 'Side'], ['back', 'Tummy'], ['unclear', 'Can’t tell'],
  ];
  const requests: { path?: string; method?: string; body: unknown }[] = [];
  const base = await listen(t, async (req, res) => {
    const body = await json(req);
    const label = cases[requests.length][0];
    requests.push({ path: req.url, method: req.method, body });
    res.end(JSON.stringify({ text: label }));
  });

  const detector = new MlxVlmDetector({ baseUrl: base.href, model });
  assert.equal(detector.source, 'model');
  for (const [, position] of cases) assert.equal(await detector.detect(frame, signal), position);
  assert.equal(requests.length, 4);
  for (const { path, method, body } of requests) {
    assert.equal(method, 'POST');
    assert.equal(path, '/generate');
    const { prompt, image, ...options } = body as { prompt: string; image: string[] };
    assert.match(prompt, /Which surface .* facing UP toward the camera/);
    assert.match(prompt, /front .*side .*back .*unclear/);
    assert.deepEqual(image, ['data:image/jpeg;base64,' + frame.jpeg.toString('base64')]);
    assert.deepEqual(options, { model, max_tokens: 16, temperature: 0, stream: false });
  }
  assert.doesNotThrow(() => new MlxVlmDetector({ model }));
});

test('MLX supports an explicit chat endpoint and falls back from an unavailable default generate endpoint', async (t) => {
  const syntheticKey = randomBytes(16).toString('hex');
  const urls: (string | undefined)[] = [];
  const base = await listen(t, async (req, res) => {
    urls.push(req.url);
    assert.equal(req.headers.authorization, 'Bearer ' + syntheticKey);
    const body = await json(req) as { messages: { content: { type: string; image_url: { url: string } }[] }[] };
    if (req.url === '/generate') {
      res.writeHead(404).end();
      return;
    }
    assert.equal(body.messages[0].content[0].type, 'text');
    assert.equal(body.messages[0].content[1].image_url.url, 'data:image/jpeg;base64,' + frame.jpeg.toString('base64'));
    res.end(JSON.stringify({ choices: [{ message: { content: 'back' } }] }));
  });
  const explicit = new MlxVlmDetector({ baseUrl: new URL('/v1/chat/completions', base).href, model, apiKey: syntheticKey });
  assert.equal(await explicit.detect(frame, signal), 'Tummy');
  assert.equal(await new MlxVlmDetector({ baseUrl: base.href, model, apiKey: syntheticKey }).detect(frame, signal), 'Tummy');
  assert.deepEqual(urls, ['/v1/chat/completions', '/generate', '/v1/chat/completions']);
});

test('MLX requires loopback or private devbox opt-in and rejects credential-bearing URLs', () => {
  for (const host of ['192.168.1.20', 'devbox.local', '10.0.0.1']) {
    const baseUrl = 'http://' + host + ':8080';
    assert.throws(() => new MlxVlmDetector({ baseUrl, model }), /loopback.*private devbox/);
    assert.doesNotThrow(() => new MlxVlmDetector({ baseUrl, model, allowPrivateNetwork: true }));
  }
  for (const baseUrl of [
    'http://' + 'devbox.local'.replace('local', 'invalid'), 'rtsp://127.0.0.1',
    'http://' + 'fixture@127.0.0.1', 'http://127.0.0.1/?fixture=value',
  ]) {
    assert.throws(() => new MlxVlmDetector({ baseUrl, model, allowPrivateNetwork: true }), /loopback.*private devbox/);
  }
});

test('MLX pins a checked devbox address per connection and neither follows redirects nor exposes response bodies', async (t) => {
  const marker = randomBytes(16).toString('hex');
  const hosts: string[] = [];
  let status = 200;
  const base = await listen(t, async (req, res) => {
    hosts.push(req.headers.host!);
    await json(req);
    if (status === 302) res.writeHead(status, { Location: '/different-endpoint' }).end(marker);
    else if (status === 500) res.writeHead(status).end(marker);
    else if (status === 201) res.writeHead(status).end(marker);
    else res.end(JSON.stringify({ text: 'front' }));
  });
  base.hostname = 'devbox.local';
  let answers = [{ address: '127.0.0.1', family: 4 }];
  const lookup = t.mock.method(dns, 'lookup', (hostname: string, options: dns.LookupAllOptions,
    callback: (err: null, results: dns.LookupAddress[]) => void) => {
    assert.equal(hostname, base.hostname);
    assert.deepEqual(options, { all: true, family: 4 });
    queueMicrotask(() => callback(null, answers));
  });

  const detector = new MlxVlmDetector({ baseUrl: base.href, model, allowPrivateNetwork: true, apiKey: marker });
  assert.equal(await detector.detect(frame, signal), 'Back');
  status = 302;
  await assert.rejects(detector.detect(frame, signal), { message: 'Local vision provider returned HTTP 302.' });
  status = 500;
  await assert.rejects(detector.detect(frame, signal), { message: 'Local vision provider returned HTTP 500.' });
  status = 201;
  await assert.rejects(detector.detect(frame, signal), { message: 'Local vision request failed.' });
  answers = [];
  await assert.rejects(detector.detect(frame, signal), { message: 'Local vision request failed.' });
  assert.deepEqual(hosts, Array(4).fill(base.host));
  assert.equal(lookup.mock.callCount(), 5);
});

test('MLX treats slash-prefixed endpoint paths as paths on the checked authority', async (t) => {
  let path: string | undefined;
  const base = await listen(t, (req, res) => {
    path = req.url;
    req.resume();
    res.end(JSON.stringify({ choices: [{ message: { content: 'side' } }] }));
  });
  base.pathname = '//cam.local/v1/chat/completions';
  const detector = new MlxVlmDetector({ baseUrl: base.href, model });
  assert.equal(await detector.detect(frame, signal), 'Side');
  assert.equal(path, '//cam.local/v1/chat/completions');
});

test('MLX maps caller cancellation and timeouts to clean errors', { timeout: 5_000 }, async (t) => {
  let requestReceived!: () => void;
  const received = new Promise<void>((resolve) => { requestReceived = resolve; });
  let calls = 0;
  const base = await listen(t, (req) => {
    calls++;
    req.resume();
    requestReceived();
  });
  const detector = new MlxVlmDetector({ baseUrl: base.href, model });
  await assert.rejects(detector.detect(frame, AbortSignal.abort()), { name: 'AbortError' });
  assert.equal(calls, 0);
  const controller = new AbortController();
  const pending = detector.detect(frame, controller.signal);
  await received;
  controller.abort(new Error(randomBytes(16).toString('hex')));
  await assert.rejects(pending, { name: 'AbortError', message: 'Local vision request was aborted.' });

  const short = new MlxVlmDetector({ baseUrl: base.href, model, timeoutMs: 20 });
  await assert.rejects(short.detect(frame, signal), { name: 'TimeoutError', message: 'Local vision request timed out.' });
  assert.throws(() => new MlxVlmDetector({ model, timeoutMs: 0 }), /timeout/);
});

test('the vision factory selects MLX and LocalVlmDetector and honors explicit provider protocols', async (t) => {
  const urls: (string | undefined)[] = [];
  const base = await listen(t, async (req, res) => {
    urls.push(req.url);
    const body = await json(req) as { think?: boolean; messages: { images?: string[]; content: { type: string }[] }[] };
    if (req.url === '/api/chat') {
      assert.equal(body.think, false);
      assert.deepEqual(body.messages[0].images, [frame.jpeg.toString('base64')]);
      res.end(JSON.stringify({ message: { content: 'side' } }));
    } else {
      assert.equal(body.messages[0].content[1].type, 'image_url');
      res.end(JSON.stringify({ choices: [{ message: { content: 'front' } }] }));
    }
  });
  const mlx = createVisionDetector({ kind: 'mlx', baseUrl: base.href, model });
  const ollama = createVisionDetector({ kind: 'ollama', baseUrl: base.href, model });
  const openai = createVisionDetector({ kind: 'openai-compatible', baseUrl: base.href, model });
  assert.ok(mlx instanceof MlxVlmDetector);
  assert.ok(ollama instanceof LocalVlmDetector);
  assert.ok(openai instanceof LocalVlmDetector);
  assert.equal(await ollama.detect(frame, signal), 'Side');
  assert.equal(await openai.detect(frame, signal), 'Back');
  assert.deepEqual(urls, ['/api/chat', '/v1/chat/completions']);
  assert.ok(createVisionDetector({ kind: 'ollama', baseUrl: 'http://127.0.0.1:11434', model }) instanceof LocalVlmDetector);
});

test('generic RTSP driver builds stream URLs and encodes credentials without vendor-specific controls', () => {
  const driver = new GenericRtspCameraDriver();
  assert.equal(driver.id, 'generic-rtsp');
  assert.equal(driver.kind, 'rtsp');
  assert.deepEqual(driver.capabilities, ['video', 'audio']);
  assert.equal('readControls' in driver, false);
  assert.equal('applyControls' in driver, false);
  const basic = new URL(driver.buildStreamUrl({ host: 'cam.local' }));
  assert.equal(basic.hostname, 'cam.local');
  assert.equal(basic.protocol, 'rtsp:');
  assert.equal(basic.port, '554');
  assert.equal(basic.pathname, '/');
  assert.equal(new URL(driver.buildStreamUrl({ host: '127.0.0.1' })).hostname, '127.0.0.1');
  const username = '@' + randomBytes(4).toString('hex');
  const fixtureValue = ':/%#' + randomBytes(4).toString('hex');
  const secure = new URL(driver.buildStreamUrl({
    host: '192.168.1.25', scheme: 'rtsps', port: 8554, path: '/live/main',
    credentials: { username, password: fixtureValue },
  }));
  assert.equal(secure.protocol, 'rtsps:');
  assert.equal(secure.host, '192.168.1.25:8554');
  assert.equal(secure.pathname, '/live/main');
  assert.equal(decodeURIComponent(secure.username), username);
  assert.equal(decodeURIComponent(secure.password), fixtureValue);
  assert.throws(() => driver.buildStreamUrl({ host: 'cam.local', path: '/main?fixture=value' }), /stream path/);
  assert.throws(() => driver.buildStreamUrl({ host: 'cam.local', port: 65_536 }), /port/);
  assert.throws(() => driver.buildStreamUrl({ host: 'cam.local', credentials: { password: fixtureValue, username: '' } }),
    /password requires a username/);
});
