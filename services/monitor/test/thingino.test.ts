import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { DEFAULT_CAMERA_STREAM } from '@cunea/shared';
import { CameraRegistry, cameraStreamUrl } from '../src/cameras.ts';
import { resolveCameraAddress, validateCameraHost, ThinginoClient, ThinginoError } from '../src/thingino.ts';

const sessionA = 'a'.repeat(32);
const sessionB = 'b'.repeat(32);
const credentials = { apiKey: 'local-camera-api-key' };
const wlan = {
  enabled: true, link_up: true, dhcp: true, ipv6: false, address: '192.168.1.206', netmask: '255.255.255.0',
  gateway: '192.168.1.1', broadcast: '192.168.1.255', mac: 'AA:BB:CC:DD:EE:FF',
};
const disabledInterface = {
  enabled: false, link_up: false, dhcp: false, ipv6: false, address: '', netmask: '',
  gateway: '', broadcast: '', mac: '',
};
const network = {
  hostname: 'wyze', dns: { primary: '192.168.1.1', secondary: '' },
  wifi: { ssid: 'Nursery', bssid: '11:22:33:44:55:66', password: '', password_set: true },
  wifi_ap: { enabled: false }, netwatch: {
    enabled: true, target: '192.168.1.1', fail_count: 5, interval: 45, default_target: '192.168.1.1',
  },
  interfaces: { eth0: disabledInterface, wlan0: wlan, usb0: disabledInterface },
};

function json(res: ServerResponse, body: unknown, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
}

function deny(res: ServerResponse) {
  json(res, { error: 'Authentication required. Use session cookie or X-API-Key header' }, 401);
}

function loggedIn(res: ServerResponse, session: string) {
  res.setHeader('Set-Cookie', [
    'other=value; Path=/', 'thingino_session=' + session + '; Path=/; HttpOnly; SameSite=Strict',
  ]);
  json(res, { success: true, is_default_password: false });
}

function redirect(res: ServerResponse, location: string) {
  res.writeHead(302, { Location: location, 'Content-Type': 'text/html; charset=UTF-8' }).end('Redirect');
}

type MockHandler = (req: IncomingMessage, res: ServerResponse, body: unknown) => void | Promise<void>;

async function mockCamera(t: TestContext, handle: MockHandler,
  options: { lookup?: (host: string) => Promise<string[]>; credentials?: unknown } = {}) {
  const unexpected: unknown[] = [];
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req as AsyncIterable<Buffer>) chunks.push(chunk);
      const text = Buffer.concat(chunks).toString('utf8');
      if (text) {
        assert.equal(req.headers['content-type'], 'application/json');
        assert.equal(Number(req.headers['content-length']), Buffer.byteLength(text));
      }
      await handle(req, res, text ? JSON.parse(text) : undefined);
    })().catch((error) => {
      unexpected.push(error);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address === 'object');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    assert.deepEqual(unexpected, []);
  });
  return new ThinginoClient({
    host: 'mock-camera.local',
    credentials: options.credentials,
    lookup: options.lookup ?? (async () => ['192.168.1.206']),
    request: (outbound, callback) => request({
      ...outbound,
      // Keep the production DNS guard in the socket's lookup path. Route the validated connection to the test server.
      port: address.port,
      lookup: (host, hints, done) => outbound.lookup!(host, hints, (error, ip, family) => {
        if (error) return done(error, '', 4);
        assert.equal(ip, '192.168.1.206');
        done(null, '127.0.0.1', family);
      }),
    }, callback),
  });
}

function expectStatus(status: number) {
  return (error: unknown) => error instanceof ThinginoError && error.status === status;
}

test('accepts only LAN camera hosts', () => {
  for (const host of ['10.0.0.1', '172.16.0.1', '172.31.255.254', '192.168.1.206', '169.254.3.8', 'cam.local']) {
    assert.equal(validateCameraHost(host), host);
  }
  assert.equal(validateCameraHost('Cam.Local.'), 'cam.local');
  for (const host of [
    '1.1.1.1', '172.15.0.1', '172.32.0.1', '192.169.1.1', '100.64.0.1', '127.0.0.1', '0.0.0.0',
    'example.com', 'cam.local.evil.com', 'cam.local/path', 'cam.local:80', 'https://cam.local', 'u:p@cam.local',
    'foo..local', '-cam.local', 'cam_local.local', 'cam.local\n', '0xC0A801E2', '192.168.1.022', '[::1]', '',
  ]) {
    assert.throws(() => validateCameraHost(host), expectStatus(400), JSON.stringify(host));
  }
  assert.throws(() => new ThinginoClient({ host: 'cam.local', scheme: 'ftp' }), expectStatus(400));
});

test('blocks public, mixed, and loopback DNS results and validates again on later connections', async (t) => {
  let addresses = ['192.168.1.206'];
  let requests = 0;
  const client = await mockCamera(t, (req, res) => {
    requests++;
    if (req.headers['x-api-key'] === credentials.apiKey) json(res, network);
    else deny(res);
  }, { lookup: async (host) => {
    assert.equal(host, 'mock-camera.local');
    return addresses;
  } });
  await client.unlock(credentials);
  assert.equal(requests, 2);
  for (const results of [['8.8.8.8'], ['192.168.1.206', '8.8.8.8'], ['127.0.0.1'], []]) {
    addresses = results;
    await assert.rejects(client.getNetworkConfig(), expectStatus(502));
    assert.equal(requests, 2);
  }
});

test('uses an environment-style API key, validates runtime unlock, and clears authentication on logout', async (t) => {
  const calls: (string | undefined)[] = [];
  const client = await mockCamera(t, (req, res) => {
    assert.equal(req.method, 'GET');
    assert.equal(req.url, '/x/json-config-network.cgi');
    assert.equal(req.headers.cookie, undefined);
    const key = req.headers['x-api-key'] as string | undefined;
    calls.push(key);
    if (key === credentials.apiKey || key === 'replacement') json(res, network);
    else deny(res);
  }, { credentials });

  assert.deepEqual(await client.status(), {
    configured: true, host: 'mock-camera.local', authenticated: true, authMode: 'apiKey',
  });
  assert.deepEqual(calls, [credentials.apiKey, undefined]);
  await assert.rejects(client.unlock({ apiKey: 'bad-key' }), expectStatus(401));
  assert.equal((await client.status()).authenticated, true);
  await assert.rejects(client.unlock({ apiKey: 'one', password: 'two' }), expectStatus(400));
  assert.equal((await client.unlock({ apiKey: 'replacement' })).authMode, 'apiKey');
  await client.getNetworkConfig();
  assert.equal(calls.at(-1), 'replacement');
  assert.deepEqual(client.logout(), {
    configured: true, host: 'mock-camera.local', authenticated: false, authMode: null,
  });
  await assert.rejects(client.getNetworkConfig(), expectStatus(401));
  assert.equal(calls.at(-1), 'replacement');
});

test('does not treat Thingino trusted-IP bypass as API key verification', async (t) => {
  const client = await mockCamera(t, (_req, res) => json(res, network));
  await assert.rejects(client.unlock(credentials), /did not verify the API key/);
  assert.equal((await client.status()).authenticated, false);
});

test('redacts Wi-Fi passwords and other upstream secrets and merges a hostname and static IP patch', async (t) => {
  const posted: Record<string, unknown>[] = [];
  const client = await mockCamera(t, (req, res, body) => {
    if (req.headers['x-api-key'] !== credentials.apiKey) return deny(res);
    assert.equal(req.url, '/x/json-config-network.cgi');
    if (req.method === 'POST') {
      posted.push(body as Record<string, unknown>);
      return json(res, { status: 'ok', restart_pending: true, api_key: 'camera-secret' });
    }
    json(res, {
      ...network, wlan_pass: 'old-wlan-secret', api_key: 'camera-secret',
      wifi: { ...network.wifi, password: 'stored-wifi-secret', psk: 'psk-secret' },
      interfaces: { ...network.interfaces, wlan0: { ...wlan, token: 'interface-secret' } },
    });
  });
  await client.unlock(credentials);
  const result = await client.getNetworkConfig();
  assert.deepEqual(result.wifi, { ssid: 'Nursery', bssid: '11:22:33:44:55:66', password_set: true });
  assert.doesNotMatch(JSON.stringify(result), /secret|wlan_pass/);
  assert.deepEqual(await client.updateNetworkConfig({
    hostname: 'crib-camera', interfaces: { wlan0: { dhcp: false, address: '192.168.1.227' } },
  }), { status: 'ok', restart_pending: true });

  const { link_up: _wifiLink, ...wlanPost } = wlan;
  const { link_up: _disabledLink, ...disabledPost } = disabledInterface;
  const { default_target: _defaultTarget, ...netwatchPost } = network.netwatch;
  assert.deepEqual(posted[0], {
    hostname: 'crib-camera', dns: network.dns, wifi: { ssid: 'Nursery', password: '', bssid: '11:22:33:44:55:66' },
    wifi_ap: network.wifi_ap, netwatch: netwatchPost,
    interfaces: { eth0: disabledPost, wlan0: { ...wlanPost, dhcp: false, address: '192.168.1.227' }, usb0: disabledPost },
  });

  await client.updateNetworkConfig({
    wifi: { ssid: 'Upstairs', password: 'new-passphrase' },
    interfaces: { wlan0: { dhcp: true } },
  });
  assert.deepEqual(posted[1].wifi, { ssid: 'Upstairs', password: 'new-passphrase', bssid: '' });
  assert.doesNotMatch(JSON.stringify(posted), /old-wlan-secret|stored-wifi-secret|psk-secret|interface-secret/);
});

test('does not rewrite credentials on a hostname-only update when an open network has no PSK', async (t) => {
  const client = await mockCamera(t, (req, res, body) => {
    if (!req.headers['x-api-key']) return deny(res);
    if (req.method === 'POST') {
      assert.deepEqual((body as { wifi: unknown }).wifi, { ssid: '', password: '', bssid: '' });
      return json(res, { status: 'ok', restart_pending: true });
    }
    json(res, { ...network, wifi: { ssid: 'Open', bssid: '', password: '', password_set: false } });
  });
  await client.unlock(credentials);
  await client.updateNetworkConfig({ hostname: 'new-name' });
});

test('validates network changes and reports known firmware errors without passing through raw messages', async (t) => {
  let posts = 0;
  const client = await mockCamera(t, (req, res) => {
    if (!req.headers['x-api-key']) return deny(res);
    if (req.method === 'GET') return json(res, network);
    posts++;
    json(res, { error: { code: 'missing_wifi_pass', message: 'Credentials were upstream-secret' } }, 400);
  });
  await client.unlock(credentials);
  for (const value of [{ hostname: 'foo /bar' }, { interfaces: { wlan0: { dhcp: 'false' } } }, { wifi: { password: 'short' } }, {}]) {
    await assert.rejects(client.updateNetworkConfig(value), expectStatus(400));
  }
  assert.equal(posts, 0);
  await assert.rejects(client.updateNetworkConfig({ wifi: { ssid: 'Other' } }), {
    message: 'Enter the Wi-Fi password for the selected network.',
  });
  await assert.rejects(client.updateNetworkConfig({ wifi: { ssid: '' } }), {
    message: 'Enter a Wi-Fi network name.',
  });
  assert.equal(posts, 1);
});

test('logs in as root with base64, caches only the session cookie, then reauthenticates on 401', async (t) => {
  const secret = 'root"pass\\word ☀';
  let logins = 0;
  let networkReads = 0;
  const client = await mockCamera(t, (req, res, body) => {
    assert.equal(req.headers['x-api-key'], undefined);
    if (req.url === '/x/login.cgi') {
      assert.equal(req.method, 'POST');
      assert.equal(req.headers.cookie, undefined);
      assert.deepEqual(body, { username: 'root', password: Buffer.from(secret).toString('base64'), encoding: 'base64' });
      return loggedIn(res, ++logins === 1 ? sessionA : sessionB);
    }
    assert.equal(req.url, '/x/json-config-network.cgi');
    assert.equal(req.method, 'GET');
    networkReads++;
    const cookie = req.headers.cookie;
    if (networkReads === 2) {
      assert.equal(cookie, 'thingino_session=' + sessionA);
      return deny(res);
    }
    assert.equal(cookie, 'thingino_session=' + (networkReads === 1 ? sessionA : sessionB));
    json(res, network);
  });
  assert.equal((await client.unlock({ password: secret })).authMode, 'password');
  await client.getNetworkConfig();
  await client.getNetworkConfig();
  await client.getNetworkConfig();
  assert.equal(logins, 2);
  assert.equal(networkReads, 4);
});

test('rejects invalid login and invalid session formats without reflecting firmware credentials or cookies', async (t) => {
  let tries = 0;
  const client = await mockCamera(t, (req, res) => {
    assert.equal(req.url, '/x/login.cgi');
    if (++tries === 1) return json(res, { error: { code: 401, message: 'raw-secret' } }, 401);
    // A session value unrelated to the firmware format must never be sent back.
    loggedIn(res, 'non-session-value');
  });
  await assert.rejects(client.unlock({ password: 'bad' }), { message: 'Thingino rejected the credentials. Check the root password or API key.' });
  await assert.rejects(client.unlock({ password: 'test' }), expectStatus(502));
  assert.equal((await client.status()).authenticated, false);
});

test('retries a login redirect once without following it, and accepts the distinct reboot redirect', async (t) => {
  let logins = 0;
  let rebootRequests = 0;
  const client = await mockCamera(t, (req, res) => {
    if (req.url === '/x/login.cgi') return loggedIn(res, ++logins === 1 ? sessionA : sessionB);
    assert.equal(req.url, '/x/reboot.cgi');
    assert.equal(req.method, 'POST');
    rebootRequests++;
    if (rebootRequests === 1) {
      assert.equal(req.headers.cookie, 'thingino_session=' + sessionA);
      return redirect(res, '/login.html');
    }
    assert.equal(req.headers.cookie, 'thingino_session=' + sessionB);
    redirect(res, '/wait.html');
  }, { credentials: { password: 'test-password' } });
  assert.deepEqual(await client.reboot(), { rebooting: true });
  assert.equal(logins, 2);
  assert.equal(rebootRequests, 2);
});

test('stops after one retry if Thingino rejects the new cookie too', async (t) => {
  let logins = 0;
  let reads = 0;
  const client = await mockCamera(t, (req, res) => {
    if (req.url === '/x/login.cgi') return loggedIn(res, ++logins === 1 ? sessionA : sessionB);
    reads++;
    deny(res);
  }, { credentials: { password: 'test-password' } });
  await assert.rejects(client.getNetworkConfig(), expectStatus(401));
  assert.equal(logins, 2);
  assert.equal(reads, 2);
  assert.equal((await client.status()).authenticated, false);
});

test('a pending unlock cannot restore credentials after logout', async (t) => {
  const events = new EventEmitter();
  const arrived = once(events, 'login');
  const finish = once(events, 'finish');
  const client = await mockCamera(t, async (req, res) => {
    assert.equal(req.url, '/x/login.cgi');
    events.emit('login');
    await finish;
    loggedIn(res, sessionA);
  });
  const unlock = client.unlock({ password: 'test-password' });
  await arrived;
  client.logout();
  events.emit('finish');
  await assert.rejects(unlock, expectStatus(409));
  assert.equal((await client.status()).authenticated, false);
});

test('reads exact Wi-Fi scan fields and handles the CGI error object', async (t) => {
  const networks = [
    { ssid: 'Nursery', bssid: '11:22:33:44:55:66', signal: -44, security: 'WPA2' },
    { ssid: 'Guest', bssid: '22:33:44:55:66:77', signal: -67, security: 'Open' },
  ];
  let scans = 0;
  const client = await mockCamera(t, (req, res) => {
    if (!req.headers['x-api-key']) return deny(res);
    if (req.url === '/x/json-config-network.cgi') return json(res, network);
    assert.equal(req.url, '/x/wifi-scan.cgi');
    assert.equal(req.method, 'GET');
    if (++scans === 1) return json(res, { networks });
    json(res, { error: 'wpa_cli not available' });
  });
  await client.unlock(credentials);
  assert.deepEqual(await client.scanWifi(), { networks });
  await assert.rejects(client.scanWifi(), { message: 'Thingino could not scan for Wi-Fi networks.' });
});

test('reads flat day/night settings and posts a scoped daynight patch using the CGI envelope', async (t) => {
  const daynight = {
    enabled: true, initial_mode: '', force_mode: '', night_threshold: 25, day_threshold: 50,
    controls: { color: true, ircut: true, ir850: true, ir940: true, white: false },
    schedule: { enabled: false, start_at: '06:00', stop_at: '22:00', outside: 'keep' },
  };
  const patch = { force_mode: 'night', night_threshold: 20, controls: { ir940: false }, schedule: { enabled: true } };
  const updated = { ...daynight, ...patch, controls: { ...daynight.controls, ...patch.controls },
    schedule: { ...daynight.schedule, ...patch.schedule } };
  let posts = 0;
  const client = await mockCamera(t, (req, res, body) => {
    if (!req.headers['x-api-key']) return deny(res);
    if (req.url === '/x/json-config-network.cgi') return json(res, network);
    assert.equal(req.url, '/x/json-config-daynight.cgi');
    if (req.method === 'GET') return json(res, { ...daynight, script_path: '/sbin/daynight', apiKey: 'camera-secret' });
    posts++;
    assert.deepEqual(body, { daynight: patch });
    json(res, updated);
  });
  await client.unlock(credentials);
  assert.deepEqual(await client.getDayNightConfig(), daynight);
  for (const value of [
    { script_path: '/sbin/daynight' }, { night_threshold: 101 }, { force_mode: 'auto' },
    { controls: { ircut: 'false' } }, { schedule: { start_at: '25:00' } }, { daynight: patch },
  ]) {
    await assert.rejects(client.updateDayNightConfig(value), expectStatus(400));
  }
  assert.equal(posts, 0);
  assert.deepEqual(await client.updateDayNightConfig(patch), updated);
  assert.equal(posts, 1);
});

test('reports a save failure if the day/night CGI returns unchanged settings with HTTP 200', async (t) => {
  const client = await mockCamera(t, (req, res) => {
    if (!req.headers['x-api-key']) return deny(res);
    if (req.url === '/x/json-config-network.cgi') return json(res, network);
    assert.equal(req.url, '/x/json-config-daynight.cgi');
    assert.equal(req.method, 'POST');
    json(res, { controls: { ircut: true, ir850: false } });
  });
  await client.unlock(credentials);
  await assert.rejects(client.updateDayNightConfig({ controls: { ir850: true } }), {
    message: 'Thingino did not confirm the night vision changes.',
  });
});

test('registers and selects multiple Thingino devices without a startup camera', async () => {
  const cameras = new CameraRegistry();
  assert.equal(cameras.get(null), undefined);
  const crib = await cameras.add({ host: 'Crib.Local.', name: 'Nursery', scheme: 'http' });
  assert.equal(cameras.get(null)?.host, 'crib.local');
  const hall = await cameras.add({ host: '192.168.1.230', name: '', scheme: 'https' });
  assert.throws(() => cameras.get(null), expectStatus(400));
  assert.equal(cameras.get(crib.id)?.host, 'crib.local');
  assert.equal(cameras.get(hall.id)?.scheme, 'https');
  assert.deepEqual(cameras.list(), [
    { id: crib.id, host: 'crib.local', name: 'Nursery', scheme: 'http', stream: DEFAULT_CAMERA_STREAM, hasSavedCredentials: false },
    { id: hall.id, host: '192.168.1.230', name: '192.168.1.230', scheme: 'https', stream: DEFAULT_CAMERA_STREAM, hasSavedCredentials: false },
  ]);
  await assert.rejects(cameras.add({ host: 'crib.local', name: '', scheme: 'https' }), expectStatus(409));
  await assert.rejects(cameras.add({ host: 'example.com', name: '', scheme: 'http' }), expectStatus(400));
  await assert.rejects(cameras.add({ host: 'another.local', name: '', scheme: 'http', password: 'secret' }), expectStatus(400));
  assert.equal((await cameras.get(hall.id)?.status())?.authenticated, false);
});

test('editing or removing a camera revokes credentials for the old endpoint', async (t) => {
  const seed = await mockCamera(t, (req, res) => {
    if (req.headers['x-api-key'] === credentials.apiKey) json(res, network);
    else deny(res);
  });
  const cameras = new CameraRegistry(undefined, (profile) => profile.host === seed.host ? seed :
    new ThinginoClient({ host: profile.host, scheme: profile.scheme }));
  const { id } = await cameras.add({ host: seed.host, name: 'Main', scheme: 'http' });
  const other = await cameras.add({ host: 'other.local', name: 'Other', scheme: 'http' });
  const otherClient = cameras.get(other.id);
  await seed.unlock(credentials);

  await assert.rejects(cameras.update(id, { host: 'other.local', name: '', scheme: 'http' }), expectStatus(409));
  await cameras.update(id, { host: seed.host, name: 'Main camera', scheme: 'http' });
  assert.equal(cameras.get(id), seed);
  assert.equal((await seed.status()).authenticated, true);
  assert.equal((await otherClient?.status())?.authenticated, false);

  const moved = await cameras.update(id, { host: 'moved.local', name: 'Main camera', scheme: 'https' });
  assert.notEqual(moved.id, id);
  assert.throws(() => cameras.get(id), expectStatus(404));
  assert.equal(cameras.get(moved.id)?.host, 'moved.local');
  assert.equal((await cameras.get(moved.id)?.status())?.authenticated, false);
  assert.equal((await seed.status()).authenticated, false);
  await cameras.remove(moved.id);
  assert.throws(() => cameras.get(moved.id), expectStatus(404));
  assert.equal(cameras.get(other.id), otherClient);
});

test('persists dashboard profiles across restarts and only commits successful writes', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'cunea-cameras-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'profiles.json');
  const cameras = await CameraRegistry.open(path);
  const nursery = await cameras.add({ host: 'nursery.local', name: 'Nursery', scheme: 'http' });
  const [hall, yard] = await Promise.all([
    cameras.add({ host: 'hall.local', name: 'Hall', scheme: 'https' }),
    cameras.add({ host: 'yard.local', name: 'Yard', scheme: 'http' }),
  ]);
  const edited = await cameras.update(hall.id, {
    host: hall.host, name: hall.name, scheme: hall.scheme,
    stream: { scheme: 'rtsps', port: 322, path: '/ch1' },
  });
  assert.notEqual(edited.id, hall.id);
  await cameras.remove(yard.id);
  assert.deepEqual((await CameraRegistry.open(path)).list(), [nursery, edited]);
  assert.doesNotMatch(await readFile(path, 'utf8'), /password|apiKey|session/);

  const inaccessiblePath = join(directory, 'subdir');
  const inMemory = await CameraRegistry.open(inaccessiblePath);
  await mkdir(inaccessiblePath);
  await assert.rejects(inMemory.add({ host: 'fail.local', name: '', scheme: 'http' }), expectStatus(500));
  assert.deepEqual(inMemory.list(), []);
});

test('builds RTSP from the saved profile and a verified LAN address, using only runtime credentials', async () => {
  const cameras = new CameraRegistry();
  const profile = await cameras.add({
    host: 'cam.local', name: '', scheme: 'http',
    stream: { scheme: 'rtsp', port: 8554, path: '/ch1' },
  });
  const resolve = (host: string) => resolveCameraAddress(host, async () => ['192.168.1.206']);
  assert.equal(await cameraStreamUrl(profile, { username: 'cam@user', password: 'p%#' }, resolve),
    'rtsp://cam%40user:p%25%23@192.168.1.206:8554/ch1');
  await assert.rejects(cameraStreamUrl(profile, { password: 'secret' }, resolve), expectStatus(400));
  await assert.rejects(cameraStreamUrl(profile, {}, (host) => resolveCameraAddress(host, async () => ['8.8.8.8'])),
    expectStatus(502));
  for (const stream of [
    { scheme: 'http', port: 554, path: '/ch0' },
    { scheme: 'rtsp', port: 0, path: '/ch0' },
    { scheme: 'rtsp', port: 554, path: '/ch0#source=exec' },
    { scheme: 'rtsp', port: 554, path: '/ch0?password=secret' },
  ]) await assert.rejects(cameras.update(profile.id, { name: '', host: profile.host, scheme: 'http', stream }), expectStatus(400));
});
