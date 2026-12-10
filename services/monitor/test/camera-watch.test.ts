import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { CameraRegistry } from '../src/cameras.ts';
import { probeRtsp } from '../src/rtsp-probe.ts';

const credentials = { username: 'private-camera-user', password: 'private-camera-password' };
const wrongPassword = 'wrong-password';
const unauthorized = 'Wrong camera username or password. For Thingino cameras, try thingino / thingino unless you changed it.';
const unreachable = 'Couldn’t reach this camera on your Wi-Fi. Make sure it’s plugged in and on the same network.';
const profile = { name: 'Nursery', host: 'cam.local', scheme: 'http' };

async function testHome(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'cunea-watch-test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

async function listening(server: ReturnType<typeof createServer>) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address === 'object');
  return address.port;
}

async function freePort() {
  const server = createServer();
  const port = await listening(server);
  server.close();
  await once(server, 'close');
  return port;
}

test('persists a private credential file, preserves an active camera through rekeying, and deletes removed secrets', async (t) => {
  const directory = join(await testHome(t), '.cunea');
  const path = join(directory, 'cameras.json');
  const secretPath = join(directory, 'camera-secrets.json');
  let registry = await CameraRegistry.open(path);
  const legacy = await registry.add(profile);
  const pantry = await registry.add({ ...profile, name: 'Pantry', host: 'pantry.local' });
  const hall = await registry.add({ ...profile, name: 'Hall', host: 'hall.local' }, { credentials });
  await registry.activate(pantry.id);
  assert.equal(registry.startupId(), hall.id);
  await registry.activate(hall.id);
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  assert.equal((await stat(secretPath)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(secretPath, 'utf8')), { version: 1, secrets: { [hall.id]: credentials } });
  assert.doesNotMatch(await readFile(path, 'utf8'), /username|password|private-camera/);

  registry = await CameraRegistry.open(path);
  assert.equal(registry.startupId(), hall.id);
  assert.equal(registry.selectedId, hall.id);
  assert.deepEqual(registry.credentials(hall.id), credentials);
  assert.equal(registry.profile(legacy.id)?.hasSavedCredentials, false);
  assert.equal(registry.profile(hall.id)?.hasSavedCredentials, true);

  const updated = await registry.update(hall.id, { ...profile, host: 'hall-new.local' });
  assert.notEqual(updated.id, hall.id);
  registry = await CameraRegistry.open(path);
  assert.equal(registry.startupId(), updated.id);
  assert.equal(registry.credentials(hall.id), undefined);
  assert.deepEqual(registry.credentials(updated.id), credentials);
  assert.deepEqual(JSON.parse(await readFile(secretPath, 'utf8')).secrets, { [updated.id]: credentials });
  await registry.remove(updated.id);
  assert.deepEqual(JSON.parse(await readFile(secretPath, 'utf8')).secrets, {});
  assert.equal((await CameraRegistry.open(path)).startupId(), undefined);
});

function mockRtsp(t: TestContext) {
  const requests: string[] = [];
  const server = createServer((socket) => {
    let buffer = '';
    socket.on('error', () => {});
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      buffer += chunk;
      const end = buffer.indexOf('\r\n\r\n');
      if (end === -1) return;
      const request = buffer.slice(0, end);
      buffer = buffer.slice(end + 4);
      requests.push(request);
      const good = 'Authorization: Basic ' + Buffer.from(credentials.username + ':' + credentials.password).toString('base64');
      const seq = /^CSeq: (\d+)$/im.exec(request)?.[1] ?? '1';
      const status = request.includes(good) ? '200 OK' : '401 Unauthorized\r\nWWW-Authenticate: Basic realm="Nursery"';
      socket.write('RTSP/1.0 ' + status + '\r\nCSeq: ' + seq + '\r\nContent-Length: 0\r\n\r\n');
    });
  });
  t.after(() => server.close());
  return { server, requests };
}

async function startMonitor(home: string, port: number) {
  const entry = new URL('../src/server.ts', import.meta.url).href;
  const probe = new URL('../src/rtsp-probe.ts', import.meta.url).href;
  const cameras = new URL('../src/cameras.ts', import.meta.url).href;
  const bootstrap = [
    'import { registerHooks } from "node:module";',
    'const entry = ' + JSON.stringify(entry) + ';',
    'const probe = ' + JSON.stringify(probe) + ';',
    'const inline = (code) => ({ shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(code) });',
    'registerHooks({ resolve(specifier, context, next) {',
    '  if (context.parentURL === probe && specifier === "./cameras.ts") {',
    '    return inline(' + JSON.stringify(
      'import { cameraStreamUrl as real } from ' + JSON.stringify(cameras) + ';' +
      'export const cameraStreamUrl = (profile, credentials) => real(profile, credentials, async () => "127.0.0.1");',
    ) + ');',
    '  }',
    '  if (context.parentURL === entry && specifier === "node:fs/promises") {',
    '    return inline(\'export { readFile } from "node:fs/promises";\' +',
    '      \'export const stat = () => Promise.resolve();\');',
    '  }',
    '  if (context.parentURL === entry && specifier === "./go2rtc.ts") {',
    '    return inline(\'export async function startGo2rtc() {\' +',
    '      \'return { running: true, rtspUrl: "rtsp://127.0.0.1:1/crib", stop: async () => {} }; }\');',
    '  }',
    '  return next(specifier, context);',
    '} });',
    'await import(entry);',
  ].join('\n');
  const child = spawn(process.execPath, ['--input-type=module', '-e', bootstrap], {
    env: { HOME: home, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stderr.on('data', (chunk) => { output += String(chunk); });
  const closed = once(child, 'close');
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', () => reject(new Error('Test monitor exited: ' + output)));
    child.stdout.on('data', (chunk) => {
      output += String(chunk);
      if (output.includes('Cunea monitor is available')) resolve();
    });
  });

  async function call(path: string, body?: object) {
    const response = await fetch('http://127.0.0.1:' + port + path, {
      method: body ? 'POST' : 'GET', headers: { 'X-Cunea-Client': '1', 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body), signal: AbortSignal.timeout(7_000),
    });
    return { status: response.status, body: await response.json() };
  }

  async function stop() {
    child.kill();
    await closed;
    assert.doesNotMatch(output, /private-camera|wrong-password/);
  }

  return { call, stop };
}

test('watch verifies RTSP, hides secrets from devices and snapshots, and uses saved credentials on startup',
  { timeout: 20_000 }, async (t) => {
    const home = await testHome(t);
    const { server, requests } = mockRtsp(t);
    const rtspPort = await listening(server);
    const port = await freePort();
    const localProfile = { ...profile, stream: { scheme: 'rtsp', port: rtspPort, path: '/ch0' } };
    let monitor = await startMonitor(home, port);
    t.after(() => monitor.stop());

    const addWrong = await monitor.call('/api/camera/devices', {
      profile: localProfile, credentials: { ...credentials, password: wrongPassword },
    });
    assert.deepEqual(addWrong, { status: 401, body: { error: unauthorized } });
    assert.deepEqual((await monitor.call('/api/camera/devices')).body, { devices: [] });

    const { body: device } = await monitor.call('/api/camera/devices', localProfile);
    const watch = '/api/camera/watch?id=' + device.id;
    assert.deepEqual(await monitor.call(watch, { ...credentials, password: wrongPassword }),
      { status: 401, body: { error: unauthorized } });
    assert.equal((await monitor.call('/api/camera/devices')).body.devices[0].hasSavedCredentials, false);
    const badDevice = (await monitor.call('/api/camera/devices', {
      ...localProfile, host: 'offline.local', stream: { ...localProfile.stream, port: await freePort() },
    })).body;
    assert.deepEqual(await monitor.call('/api/camera/watch?id=' + badDevice.id, {}),
      { status: 502, body: { error: unreachable } });

    const valid = await monitor.call(watch, credentials);
    assert.equal(valid.status, 201);
    assert.equal(valid.body.liveCamera.id, device.id);
    const devices = (await monitor.call('/api/camera/devices')).body.devices;
    assert.deepEqual(devices[0], { ...device, hasSavedCredentials: true });
    assert.deepEqual(await monitor.call(watch, { ...credentials, password: wrongPassword }),
      { status: 401, body: { error: unauthorized } });
    const sameWatch = await monitor.call(watch, {});
    assert.equal(sameWatch.body.runId, valid.body.runId);
    assert.doesNotMatch(JSON.stringify([valid.body, devices]), /username|password|private-camera/);
    assert.equal((await monitor.call('/api/stop', {})).body.mode, 'live');
    assert.equal((await monitor.call(watch, {})).status, 201);
    assert(requests.every((request) => request.startsWith('DESCRIBE rtsp://127.0.0.1:') &&
      !request.split('\r\n', 1)[0].includes('@')));

    await monitor.stop();
    monitor = await startMonitor(home, port);
    const response = await fetch('http://127.0.0.1:' + port + '/api/stream', { signal: AbortSignal.timeout(6_000) });
    let events = '';
    for await (const chunk of response.body!) {
      events += Buffer.from(chunk).toString();
      if (events.includes('"liveCamera":{"id":"' + device.id + '"')) break;
    }
    assert.match(events, /"liveCamera":/);
    assert.doesNotMatch(events, /username|password|private-camera/);
    assert.equal((await monitor.call(watch, { ...credentials, save: false })).status, 201);
    assert.equal((await monitor.call('/api/camera/devices')).body.devices[0].hasSavedCredentials, false);
  });

test('RTSP probe handles Digest with qop and times out on a silent camera', async (t) => {
  const hash = (value: string) => createHash('md5').update(value).digest('hex');
  const digestServer = createServer((socket) => {
    socket.setEncoding('utf8');
    socket.on('data', (request: string) => {
      const uri = request.split(' ')[1];
      const cnonce = /cnonce="([^"]+)"/.exec(request)?.[1];
      if (!cnonce) {
        socket.write('RTSP/1.0 401 Unauthorized\r\nCSeq: 1\r\n' +
          'WWW-Authenticate: Digest realm="Nursery", nonce="nonce", qop="auth", algorithm=MD5\r\n\r\n');
        return;
      }
      const key = hash(credentials.username + ':Nursery:' + credentials.password);
      const response = hash([key, 'nonce', '00000001', cnonce, 'auth', hash('DESCRIBE:' + uri)].join(':'));
      socket.write(request.includes('response="' + response + '"')
        ? 'RTSP/1.0 200 OK\r\nCSeq: 2\r\n\r\n' : 'RTSP/1.0 401 Unauthorized\r\nCSeq: 2\r\n\r\n');
    });
  });
  const silent = createServer((socket) => socket.resume());
  t.after(() => { digestServer.close(); silent.close(); });
  const digestPort = await listening(digestServer);
  const silentPort = await listening(silent);
  await probeRtsp(new URL('rtsp://127.0.0.1:' + digestPort + '/ch0'), credentials, AbortSignal.timeout(1_000));
  await assert.rejects(probeRtsp(new URL('rtsp://127.0.0.1:' + silentPort + '/ch0'), credentials, AbortSignal.timeout(35)),
    { status: 502, message: unreachable });
});
