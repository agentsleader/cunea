import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { AuditEntry, CameraSnapshot, WhatsAppSendResult } from '@cunea/shared';
import { MAX_SNAPSHOT_BYTES } from '../src/snapshots.ts';
import { normalizeRecipient, validateBridgeUrl, validateJpeg, WhatsAppStore } from '../src/whatsapp.ts';

const fixture = new URL('../../../fixtures/poster.jpg', import.meta.url);
const jpeg = await readFile(fixture);
const bridgeUrl = 'http://127.0.0.1:3000';
const bridgeApiKey = 'synthetic-waha-key';
const accessToken = 'synthetic-meta-token';
const recipient = '12025550123';
const phoneNumberId = '101010101010101';

async function scratch(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'cunea-whatsapp-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('bridge URL validation permits only explicit private HTTP destinations', () => {
  for (const url of [
    bridgeUrl, 'http://localhost:3000', 'https://[::1]:3000',
    'https://192.168.1.20', 'http://cam.local', 'https://devbox.local:3000/bridge/',
  ]) assert.doesNotThrow(() => validateBridgeUrl(url), url);
  for (const url of [
    'https://outside.example', 'https://cam.local.outside.example', 'ftp://127.0.0.1',
    'http://example-user:example-password@127.0.0.1', 'http://@127.0.0.1',
    'http://2130706433', 'http://127.1', 'http://127.0.0.1?example=value',
    'http://127.0.0.1\\outside.example', 'https:///127.0.0.1',
  ]) assert.throws(() => validateBridgeUrl(url), { status: 400 });
});

test('normalizes country-code numbers and bridge user and group IDs', () => {
  assert.equal(normalizeRecipient(' +1 202-555-0123 ', 'cloud'), recipient);
  assert.equal(normalizeRecipient('+1 202-555-0123', 'bridge'), recipient + '@c.us');
  for (const id of [recipient + '@c.us', '12025550123-12345@g.us', '1234567890@g.us']) {
    assert.equal(normalizeRecipient(id, 'bridge'), id);
    assert.throws(() => normalizeRecipient(id, 'cloud'), { status: 400 });
  }
  for (const invalid of ['01234567', '1234567', '1234567890123456', '123@example', '☎ 12025550123']) {
    assert.throws(() => normalizeRecipient(invalid, 'bridge'), { status: 400 });
  }
});

test('requires a JPEG SOI marker and limits photos to 8 MiB', () => {
  assert.doesNotThrow(() => validateJpeg(jpeg));
  for (const invalid of [Buffer.alloc(0), Buffer.from([0xff]), Buffer.from('not a photo')]) {
    assert.throws(() => validateJpeg(invalid), { status: 400 });
  }
  const tooLarge = Buffer.alloc(MAX_SNAPSHOT_BYTES + 1);
  jpeg.copy(tooLarge);
  assert.doesNotThrow(() => validateJpeg(tooLarge.subarray(0, MAX_SNAPSHOT_BYTES)));
  assert.throws(() => validateJpeg(tooLarge), { status: 413 });
});

test('WAHA receives a base64 JPEG and optional API key, with generic errors for provider failures', async (t) => {
  const store = await WhatsAppStore.open(join(await scratch(t), 'bridge', 'whatsapp.json'), {
    WHATSAPP_MODE: 'bridge', WHATSAPP_BRIDGE_URL: bridgeUrl, WHATSAPP_TO: recipient,
    WHATSAPP_BRIDGE_SESSION: 'example-session', WHATSAPP_BRIDGE_API_KEY: bridgeApiKey,
  });
  const controller = new AbortController();
  const sent = await store.sendPhoto({
    jpeg, caption: 'Example nursery photo', to: '1234567890@g.us', signal: controller.signal,
    fetchImpl: async (url, init) => {
      assert.equal(String(url), bridgeUrl + '/api/sendImage');
      assert.equal(init?.method, 'POST');
      assert.equal(init?.redirect, 'error');
      assert.equal(new Headers(init?.headers).get('X-Api-Key'), bridgeApiKey);
      assert.equal(init?.signal?.aborted, false);
      assert.deepEqual(JSON.parse(String(init?.body)), {
        session: 'example-session', chatId: '1234567890@g.us', caption: 'Example nursery photo',
        file: { mimetype: 'image/jpeg', filename: 'nursery.jpg', data: jpeg.toString('base64') },
      });
      return Response.json({ id: 'example-bridge-message' });
    },
  });
  assert.equal(sent.provider, 'bridge');
  assert.equal(sent.messageId, 'example-bridge-message');
  assert.ok(Number.isFinite(Date.parse(sent.sentAt)));
  await assert.rejects(store.sendPhoto({
    jpeg, fetchImpl: async () => new Response('upstream-only ' + bridgeApiKey, { status: 401 }),
  }), (error: Error) => error.message.includes('WhatsApp could not send') &&
    !error.message.includes(bridgeApiKey) && !error.message.includes('upstream-only'));
  const echoed = await store.sendPhoto({ jpeg, fetchImpl: async () => Response.json({ id: bridgeApiKey }) });
  assert.equal(echoed.messageId, undefined);
  controller.abort(new Error(bridgeApiKey));
  await assert.rejects(store.sendPhoto({ jpeg, signal: controller.signal }), {
    status: 502, message: 'The WhatsApp photo request timed out or was cancelled.',
  });
});

test('Meta Cloud uploads multipart JPEG then sends its media ID and redacts the token', async (t) => {
  const store = await WhatsAppStore.open(join(await scratch(t), 'cloud', 'whatsapp.json'), {});
  await store.update({ mode: 'cloud', to: '+1 202-555-0123', phoneNumberId, accessToken });

  const urls: string[] = [];
  const result = await store.sendPhoto({
    jpeg, caption: 'Synthetic alert',
    fetchImpl: async (url, options) => {
      urls.push(String(url));
      const headers = new Headers(options?.headers);
      assert.equal(headers.get('Authorization'), 'Bearer ' + accessToken);
      assert.equal(options?.method, 'POST');
      if (urls.length === 1) {
        assert.equal(headers.has('Content-Type'), false);
        assert.ok(options?.body instanceof FormData);
        assert.equal(options.body.get('messaging_product'), 'whatsapp');
        assert.equal(options.body.get('type'), 'image/jpeg');
        const file = options.body.get('file');
        assert.ok(file instanceof File);
        assert.equal(file.type, 'image/jpeg');
        assert.equal(file.name, 'nursery.jpg');
        assert.deepEqual(Buffer.from(await file.arrayBuffer()), jpeg);
        return Response.json({ id: 'example-media-id' });
      }
      assert.equal(headers.get('Content-Type'), 'application/json');
      assert.deepEqual(JSON.parse(String(options?.body)), {
        messaging_product: 'whatsapp', to: recipient, type: 'image',
        image: { id: 'example-media-id', caption: 'Synthetic alert' },
      });
      return Response.json({ messages: [{ id: 'example-meta-message' }] });
    },
  });
  assert.deepEqual(urls, ['media', 'messages'].map((method) =>
    'https://graph.facebook.com/v22.0/' + phoneNumberId + '/' + method));
  assert.equal(result.ok, true);
  assert.equal(result.provider, 'cloud');
  assert.equal(result.messageId, 'example-meta-message');

  let calls = 0;
  await assert.rejects(store.sendPhoto({
    jpeg, cloudBaseUrl: bridgeUrl + '/v22.0',
    fetchImpl: async (url) => {
      assert.ok(String(url).startsWith(bridgeUrl + '/v22.0/' + phoneNumberId + '/'));
      if (++calls === 1) return Response.json({ id: 'example-media-id' });
      throw new Error('upstream-only Bearer ' + accessToken);
    },
  }), (error: Error) => error.message.includes('WhatsApp could not send') &&
    !error.message.includes(accessToken) && !error.message.includes('upstream-only'));
  assert.equal(calls, 2);
});

test('persists config privately, masks credentials, and serializes partial updates and clears', async (t) => {
  const directory = join(await scratch(t), 'private');
  const path = join(directory, 'whatsapp.json');
  const env = { WHATSAPP_MODE: 'bridge', WHATSAPP_TO: recipient, WHATSAPP_BRIDGE_URL: bridgeUrl };
  const store = await WhatsAppStore.open(path, env);
  const initial = await store.update({ bridgeApiKey, accessToken, phoneNumberId });
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal(initial.configured, true);
  assert.equal(initial.hasSecret, true);
  assert.equal(initial.recipientMasked, '••••0123');
  for (const privateValue of [bridgeApiKey, accessToken, recipient]) {
    assert.ok(!JSON.stringify(initial).includes(privateValue));
  }
  await Promise.all([store.update({ autoAlertPhotos: true }), store.update({ to: '12025550124' })]);
  const reopened = await WhatsAppStore.open(path, env);
  assert.equal(reopened.getPublicConfig().autoAlertPhotos, true);
  assert.equal(reopened.getPublicConfig().recipientMasked, '••••0124');
  assert.equal(reopened.getPublicConfig().hasSecret, true);
  await reopened.update({ bridgeApiKey: '' });
  assert.equal(reopened.getPublicConfig().hasSecret, false);
  const cloud = await reopened.update({ mode: 'cloud' });
  assert.equal(cloud.configured, true);
  assert.equal(cloud.hasSecret, true);
  assert.equal((await reopened.update({ accessToken: '' })).configured, false);
  await assert.rejects(reopened.update({ cloudBaseUrl: bridgeUrl }), { status: 400 });
  assert.equal((await WhatsAppStore.open(path, env)).getPublicConfig().configured, false);
  assert.equal(reopened.canAutoSend(0), true);
  reopened.markAutoSent(0);
  assert.equal(reopened.canAutoSend(59_999), false);
  assert.equal(reopened.canAutoSend(60_000), true);
});

async function listen(server: ReturnType<typeof createServer>) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return address.port;
}

function close(server: ReturnType<typeof createServer>) {
  return new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

async function startMonitor(t: TestContext) {
  const home = await scratch(t);
  const reservation = createServer();
  const port = await listen(reservation);
  await close(reservation);
  const entry = new URL('../src/server.ts', import.meta.url).href;
  const replacements = {
    'node:os': 'export const homedir = () => ' + JSON.stringify(home),
    'node:fs/promises': 'export { readFile } from "node:fs/promises"; export const stat = async () => ({});',
    './rtsp-probe.ts': 'export const verifyCameraStream = async () => "rtsp://192.168.1.25/ch0"; export const relayRtspTls = () => {};',
    './go2rtc.ts': 'export const startGo2rtc = async () => undefined;',
    './session.ts': `
      import { readFileSync } from 'node:fs';
      const jpeg = readFileSync(new URL(${JSON.stringify(fixture.href)}));
      export const quietAudio = {};
      export class MonitorSession {
        constructor(options) { this.options = options; }
        snapshot() { return { input: 'rtsp', status: 'online' }; }
        liveFrame() { return jpeg; }
        dispose() {}
        setAudioEnabled() {
          const detectedAt = new Date().toISOString();
          this.options.onRollEvent({ id: 'roll-example', message: 'Synthetic roll', detectedAt });
          this.options.onSoundAlert({ id: 'sound-example', message: 'Synthetic sound', detectedAt, db: 50 });
        }
      }
    `,
  };
  const isolatedHome = ['server.ts', 'snapshots.ts', 'tls-pin.ts', 'whatsapp.ts']
    .map((name) => new URL('../src/' + name, import.meta.url).href);
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { registerHooks } from 'node:module';
    const entry = ${JSON.stringify(entry)};
    const replacements = ${JSON.stringify(replacements)};
    const isolatedHome = ${JSON.stringify(isolatedHome)};
    registerHooks({ resolve(specifier, context, next) {
      if ((context.parentURL === entry && Object.hasOwn(replacements, specifier)) ||
          (specifier === 'node:os' && isolatedHome.includes(context.parentURL))) {
        return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(replacements[specifier]) };
      }
      return next(specifier, context);
    } });
    await import(entry);
  `], { env: { PORT: String(port), ALERT_MAC_ENABLED: 'false' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = once(child, 'close');
  t.after(async () => { child.kill(); await closed; });
  const origin = 'http://127.0.0.1:' + port;
  let errors = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { errors += chunk; });
  await new Promise<void>((resolve, reject) => {
    let output = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      output += chunk;
      if (output.includes(origin)) resolve();
    });
    child.once('error', reject);
    child.once('exit', () => reject(new Error(errors)));
  });
  return origin;
}

test('monitor configures WhatsApp, sends saved and live photos, and audits opt-in alert sends', { timeout: 10_000 }, async (t) => {
  const requests: { method?: string; path?: string; key?: string; body: { caption: string; file: { data: string } } }[] = [];
  const bridge = createServer(async (req, res) => {
    const body = JSON.parse(await text(req));
    requests.push({ method: req.method, path: req.url, key: String(req.headers['x-api-key']), body });
    if (body.caption === 'Synthetic failure') {
      res.writeHead(502).end('upstream-only ' + bridgeApiKey);
    } else if (body.caption === 'Synthetic redirect') {
      res.writeHead(307, { Location: '/unexpected-redirect' }).end();
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: 'example-message' }));
    }
  });
  const target = 'http://127.0.0.1:' + await listen(bridge);
  t.after(() => close(bridge));
  const origin = await startMonitor(t);
  const configPath = '/api/whatsapp/config';
  const livePath = '/api/whatsapp/send-live';
  const post = (path: string, body?: object, headers?: Record<string, string>) => fetch(origin + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Cunea-Client': '1', ...headers },
    ...(body && { body: JSON.stringify(body) }),
  });
  const getConfig = async () => {
    const response = await fetch(origin + configPath);
    assert.equal(response.status, 200);
    return response.json();
  };
  const audit = async () => {
    const response = await fetch(origin + '/api/nursery/audit?limit=20');
    assert.equal(response.status, 200);
    const { entries } = await response.json() as { entries: AuditEntry[] };
    return entries.filter(({ kind }) => kind === 'whatsapp_photo_sent');
  };

  assert.deepEqual(await getConfig(), { mode: 'off', configured: false, autoAlertPhotos: false, hasSecret: false });
  assert.equal((await post(livePath)).status, 400);
  assert.equal((await fetch(origin + configPath, { method: 'POST' })).status, 403);
  assert.equal((await post(configPath, { mode: 'bridge' }, { Origin: 'https://outside.example' })).status, 403);
  const missingPhoto = '/api/snapshots/00000000-0000-0000-0000-000000000001/whatsapp';
  assert.equal((await post(missingPhoto)).status, 404);

  const device = await post('/api/camera/devices', {
    profile: { name: 'Synthetic nursery', host: '192.168.1.25', scheme: 'http' }, credentials: {},
  });
  assert.equal(device.status, 201);
  const { id: cameraId } = await device.json();
  const capture = await post('/api/snapshots', { cameraId });
  assert.equal(capture.status, 201);
  const photo: CameraSnapshot = await capture.json();
  const photoPath = '/api/snapshots/' + photo.id + '/whatsapp';
  assert.equal((await post(photoPath)).status, 400);

  const update = await post(configPath, { mode: 'bridge', bridgeUrl: target, bridgeApiKey, to: recipient });
  assert.equal(update.status, 200);
  const config = await update.json();
  assert.equal(config.configured, true);
  assert.equal(config.hasSecret, true);
  assert.equal(config.recipientMasked, '••••0123');
  assert.deepEqual(await getConfig(), config);
  assert.ok(!JSON.stringify(config).includes(bridgeApiKey));
  assert.equal((await post(photoPath, { caption: 10 })).status, 400);

  const send = await post(photoPath, { caption: 'Saved synthetic photo' });
  assert.equal(send.status, 200);
  const result: WhatsAppSendResult = await send.json();
  assert.equal(result.provider, 'bridge');
  assert.equal(result.messageId, 'example-message');
  assert.deepEqual(requests[0], {
    method: 'POST', path: '/api/sendImage', key: bridgeApiKey,
    body: { session: 'default', chatId: recipient + '@c.us', caption: 'Saved synthetic photo',
      file: { mimetype: 'image/jpeg', filename: 'nursery.jpg', data: jpeg.toString('base64') } },
  });

  const failed = await post(photoPath, { caption: 'Synthetic failure' });
  assert.equal(failed.status, 502);
  assert.ok(!(await failed.text()).includes(bridgeApiKey));
  assert.equal((await post(photoPath, { caption: 'Synthetic redirect' })).status, 502);
  assert.equal(requests.length, 3);
  assert.equal((await post(livePath)).status, 200);
  assert.equal(requests.at(-1)?.body.file.data, jpeg.toString('base64'));
  assert.equal((await post('/api/audio/toggle', { enabled: true })).status, 200);
  assert.equal((await post(livePath)).status, 200);
  assert.equal(requests.length, 5);

  assert.equal((await post(configPath, { autoAlertPhotos: true })).status, 200);
  assert.equal((await post('/api/audio/toggle', { enabled: true })).status, 200);
  let entries = await audit();
  while (entries.length < 4) {
    await delay(20);
    entries = await audit();
  }
  assert.equal(requests.length, 6);
  assert.equal(requests.at(-1)?.body.caption, 'Synthetic roll');
  assert.equal(entries.filter(({ actor }) => actor === 'Automatic alert').length, 1);
  assert.ok(entries.every((entry) => entry.cameraId === cameraId && entry.detail === 'bridge'));
  assert.equal((await post('/api/stop')).status, 200);
  assert.equal((await post(livePath)).status, 409);
});
