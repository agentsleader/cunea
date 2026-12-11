import assert from 'node:assert/strict';
import dns from 'node:dns';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { json } from 'node:stream/consumers';
import test from 'node:test';
import { parseSafeSleepResponse, runSafeSleepCheck, SAFE_SLEEP_PROMPT } from '../src/safe-sleep.ts';

const checkedAt = '2026-12-10T12:00:00.000Z';
const clear = { status: 'clear', findings: [], summary: 'The crib looks clear.' };
const clearJson = JSON.stringify(clear);
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
const model = 'nursery-model';

function completion(content: unknown) {
  return Response.json({ choices: [{ message: { content } }] });
}

test('accepts an explicit clear result with an empty findings array, including fenced JSON', () => {
  const expected = { ...clear, checkedAt, model };
  assert.deepEqual(parseSafeSleepResponse(clearJson, checkedAt, model), expected);
  for (const fence of ['```json', '```', '```JSON']) {
    assert.deepEqual(parseSafeSleepResponse(` \n${fence}\r\n${clearJson}\r\n\`\`\`\n`, checkedAt, model), expected);
  }
});

test('keeps recognized findings, bounds model text, and overrides a contradictory status', () => {
  const response = { ...clear, ignored: 'arbitrary', findings: [
    { kind: 'loose_blanket', label: '  Loose\nblanket\u0000  ', severity: 'warn', unknown: 'ignored' },
    { kind: 'cord_or_strap', label: 'x'.repeat(159) + '🧸' + 'x'.repeat(40), severity: 'high' },
    { kind: 'stuffed_animal', label: 'Stuffed toy', severity: 'info' },
    { kind: 'pillow_or_bumper', label: '\u0000   ' },
    { kind: 'invented', label: 'unknown hazard', severity: 'warn' },
    { kind: 'inclined_surface', label: { text: 'fake label' } },
    null,
  ] };
  const actual = parseSafeSleepResponse(JSON.stringify(response), checkedAt);
  assert.equal(actual.status, 'caution');
  assert.equal(actual.summary, 'Review the crib area before bedtime.');
  assert.deepEqual(actual.findings, [
    { kind: 'loose_blanket', label: 'Loose blanket', severity: 'warn' },
    { kind: 'cord_or_strap', label: 'x'.repeat(159), severity: 'warn' },
    { kind: 'stuffed_animal', label: 'Stuffed toy', severity: 'info' },
  ]);
  response.status = 'unknown';
  assert.equal(parseSafeSleepResponse(JSON.stringify(response)).status, 'caution');
});

test('fails closed for invalid structure and does not reflect surrounding or malformed text', () => {
  for (const raw of [
    'Upstream failure with private diagnostic', `Prose\n${clearJson}`, `${clearJson}\nMore prose`, `${clearJson}${clearJson}`,
    'null', `[${clearJson}]`, '{"status":"clear"}', '{"status":"clear","findings":[{}]}',
    '{"status":"CLEAR","findings":[]}', '{"findings":[]}', ' '.repeat(70_000) + clearJson,
  ]) {
    const result = parseSafeSleepResponse(raw, checkedAt);
    assert.deepEqual(result, { status: 'unclear', findings: [], summary: 'The crib area could not be checked clearly.', checkedAt }, raw.slice(0, 70));
  }
  const obstructed = { status: 'unclear', findings: [], summary: '  Dark\u202e\nview ' + 'x'.repeat(200) };
  const result = parseSafeSleepResponse(JSON.stringify(obstructed));
  assert.equal(result.status, 'unclear');
  assert.equal(result.summary, 'Dark view ' + 'x'.repeat(150));
  assert.ok(Number.isFinite(Date.parse(result.checkedAt)));
});

test('sends the OpenAI image request to a loopback server with normalized crib guidance', async () => {
  const result = await runSafeSleepCheck({
    jpeg, model, baseUrl: 'http://127.0.0.1:12345/v1/?query=ignored#fragment', apiKey: 'local-model-key',
    cribRoi: { x: 0.1, y: 0.2, w: 0.5, h: 0.4 },
    fetchImpl: async (url, init) => {
      assert.equal(String(url), 'http://127.0.0.1:12345/v1/chat/completions');
      assert.equal(init?.method, 'POST');
      assert.equal(init?.redirect, 'error');
      assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer local-model-key');
      assert.deepEqual(JSON.parse(String(init?.body)), {
        model, stream: false, temperature: 0, messages: [{ role: 'user', content: [
          { type: 'text', text: SAFE_SLEEP_PROMPT + ' Focus on the normalized crib rectangle x=0.1, y=0.2, width=0.5, height=0.4 (image origin at top left).' },
          { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + jpeg.toString('base64') } },
        ] }],
      });
      return completion(clearJson);
    },
  });
  assert.equal(result.status, 'clear');
  assert.equal(result.model, model);
});

test('blocks public, untrusted, credentialed, and non-HTTP URLs before sending any data', async (t) => {
  const fetchImpl = t.mock.fn<typeof fetch>(async () => completion(clearJson));
  const tailnet = ['dev', 'example', 'ts', 'net'].join('.');
  const blocked = [
    'https://example.com/v1', 'http://8.8.8.8', 'http://169.254.169.254', 'http://[2606:4700::1111]',
    'http://127.0.0.2', 'http://172.32.1.1', 'http://100.128.1.1', 'http://' + tailnet + '.example.com',
    'http://dev.local.example.com', 'http://user:secret@localhost', 'http://192.168.1.2@8.8.8.8',
    'http://user:secret@192.168.1.2', 'ftp://127.0.0.1', 'not a url',
  ];
  for (const baseUrl of blocked) {
    const result = await runSafeSleepCheck({ jpeg, model, baseUrl, allowPrivateNetwork: true, fetchImpl });
    assert.equal(result.status, 'unclear', baseUrl);
    assert.doesNotMatch(result.summary, /secret/);
  }
  const privateHosts = ['10.2.3.4', '172.16.1.2', '172.31.1.2', '192.168.1.2', '100.64.1.2', '100.127.1.2'];
  for (const host of [...privateHosts, tailnet, 'dev.local']) {
    assert.equal((await runSafeSleepCheck({ jpeg, model, baseUrl: `http://${host}`, fetchImpl })).status, 'unclear');
  }
  assert.equal(fetchImpl.mock.callCount(), 0);
  for (const host of privateHosts) {
    assert.equal((await runSafeSleepCheck({ jpeg, model, baseUrl: `http://${host}`, allowPrivateNetwork: true, fetchImpl })).status, 'clear');
  }
  for (const host of ['localhost', '[::1]']) {
    assert.equal((await runSafeSleepCheck({ jpeg, model, baseUrl: `http://${host}`, fetchImpl })).status, 'clear');
  }
});

test('default devbox transport pins checked DNS addresses and blocks redirect or public DNS answers', { timeout: 5_000 }, async (t) => {
  const host = ['devbox', 'example', 'ts', 'net'].join('.');
  const calls: { host?: string; url?: string }[] = [];
  let redirect = false;
  const server = createServer((req, res) => {
    calls.push({ host: req.headers.host, url: req.url });
    void json(req).then(() => {
      if (redirect) res.writeHead(302, { Location: `http://${req.headers.host}/redirected` }).end();
      else res.end(JSON.stringify({ choices: [{ message: { content: clearJson } }] }));
    }, () => res.destroy());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  let addresses = [{ address: '127.0.0.1', family: 4 }];
  const lookup = t.mock.method(dns, 'lookup', (name: string, options: dns.LookupAllOptions, callback: (err: null, results: dns.LookupAddress[]) => void) => {
    assert.equal(name, host);
    assert.deepEqual(options, { all: true, family: 4 });
    queueMicrotask(() => callback(null, addresses));
  });
  const fetchImpl = t.mock.fn<typeof fetch>(async () => completion(clearJson));
  const options = { jpeg, model, baseUrl: `http://${host}:${address.port}/v1`, allowPrivateNetwork: true, fetchImpl };
  assert.equal((await runSafeSleepCheck(options)).status, 'clear');
  assert.deepEqual(calls[0], { host: `${host}:${address.port}`, url: '/v1/chat/completions' });
  redirect = true;
  assert.equal((await runSafeSleepCheck(options)).status, 'unclear');
  for (const denied of [[], [{ address: '8.8.8.8', family: 4 }], [...addresses, { address: '8.8.8.8', family: 4 }]]) {
    addresses = denied;
    assert.equal((await runSafeSleepCheck(options)).status, 'unclear');
  }
  assert.equal(calls.length, 2);
  assert.equal(lookup.mock.callCount(), 5);
  assert.equal(fetchImpl.mock.callCount(), 0);
});

test('handles HTTP failure, invalid model replies, and credential echoes without surfacing upstream text', async () => {
  const apiKey = 'sensitive-model-key';
  for (const reply of [
    () => new Response(apiKey, { status: 503 }), () => new Response('not JSON'), () => completion({ status: 'clear' }),
    () => completion('invalid ' + apiKey), () => completion(JSON.stringify({ ...clear, summary: apiKey })),
    () => new Response('x'.repeat(70_000)), () => { throw new Error(apiKey); },
  ]) {
    const result = await runSafeSleepCheck({ jpeg, model, baseUrl: 'http://localhost', apiKey, fetchImpl: async () => reply() });
    assert.equal(result.status, 'unclear');
    assert.doesNotMatch(JSON.stringify(result), new RegExp(apiKey));
  }
});

test('aborts on timeout or caller cancellation, including when the injected transport hangs', { timeout: 2_000 }, async (t) => {
  const signals: AbortSignal[] = [];
  const fetchImpl = t.mock.fn<typeof fetch>(async (_url, init) => {
    assert.ok(init?.signal);
    signals.push(init.signal);
    return new Promise(() => {});
  });
  const options = { jpeg, model, baseUrl: 'http://localhost', fetchImpl };
  assert.equal((await runSafeSleepCheck({ ...options, timeoutMs: 10 })).status, 'unclear');
  assert.equal(signals[0].aborted, true);

  const controller = new AbortController();
  const pending = runSafeSleepCheck({ ...options, signal: controller.signal });
  controller.abort(new Error('private cancellation reason'));
  const cancelled = await pending;
  assert.equal(cancelled.status, 'unclear');
  assert.equal(signals[1].aborted, true);
  assert.doesNotMatch(cancelled.summary, /private/);
  assert.equal((await runSafeSleepCheck({ ...options, signal: controller.signal })).status, 'unclear');
  assert.equal(fetchImpl.mock.callCount(), 2);
});
