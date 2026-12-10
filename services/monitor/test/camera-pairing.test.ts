import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { CameraRegistry } from '../src/cameras.ts';
import { ThinginoClient } from '../src/thingino.ts';

const run = promisify(execFile);
const apiKey = 'a1'.repeat(32);
const replacementKey = 'b2'.repeat(32);
const sessionId = 'c3'.repeat(16);
const sessionCookie = 'thingino_session=' + sessionId;
const password = 'camera"root\\secret';
const profile = { host: 'pairing-test.local', name: 'Nursery', scheme: 'http' };
const stream = { username: 'stream-user', password: 'stream-secret' };
const lockedStatus = { configured: true, host: profile.host, authenticated: false, authMode: null };
const pairedStatus = { ...lockedStatus, authenticated: true, authMode: 'apiKey' };
const missingButton = { supported: false, active: false, remainingSec: 0 };
const iface = {
  enabled: false, link_up: false, dhcp: false, ipv6: false, address: '', netmask: '',
  gateway: '', broadcast: '', mac: '',
};
const network = {
  hostname: 'nursery', dns: { primary: '', secondary: '' },
  wifi: { ssid: '', bssid: '', password_set: false }, wifi_ap: { enabled: false },
  netwatch: { enabled: false, target: '', fail_count: 0, interval: 0, default_target: '' },
  interfaces: { eth0: iface, wlan0: iface, usb0: iface },
};

async function scratch(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'cunea-pairing-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function listen(server: ReturnType<typeof createServer>) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address === 'object');
  return address.port;
}

async function close(server: ReturnType<typeof createServer>) {
  server.close();
  server.closeAllConnections();
  await once(server, 'close');
}

async function mockFirmware(t: TestContext) {
  const firmware = {
    storedKey: undefined as string | undefined,
    session: false,
    installed: false,
    legacyRecovery: false,
    window: false,
    rejectKeyRequests: false,
    failGeneration: false,
    calls: [] as string[],
  };
  const errors: unknown[] = [];
  function json(res: ServerResponse, data: object, status = 200) {
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
  }
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const { url, method, headers } = req;
    const cookie = headers.cookie === sessionCookie;
    const key = headers['x-api-key'];
    const auth = cookie ? 'cookie' : key !== undefined ? 'key' : 'none';
    firmware.calls.push(method + ' ' + url + ' ' + auth);
    switch (url) {
      case '/x/login.cgi': {
        assert.equal(method, 'POST');
        assert.equal(auth, 'none');
        let body = '';
        for await (const chunk of req) body += String(chunk);
        const input = JSON.parse(body);
        if (Buffer.from(input.password, 'base64').toString() !== password) {
          return json(res, { error: { message: 'private ' + password } }, 401);
        }
        assert.equal(input.username, 'root');
        assert.equal(input.encoding, 'base64');
        firmware.session = true;
        res.setHeader('Set-Cookie', sessionCookie + '; HttpOnly; SameSite=Strict');
        return json(res, { success: true });
      }
      case '/x/logout.cgi':
        assert.equal(method, 'GET');
        assert.equal(auth, 'cookie');
        firmware.session = false;
        res.writeHead(302, { Location: '/login.html' }).end();
        return;
      case '/x/api-key.cgi':
        assert.equal(auth, 'cookie');
        assert.equal(firmware.session, true);
        if (method === 'GET') {
          return json(res, { exists: firmware.storedKey !== undefined, api_key: firmware.storedKey });
        }
        assert.equal(method, 'POST');
        if (firmware.failGeneration) return json(res, { error: apiKey }, 500);
        firmware.storedKey = apiKey;
        return json(res, { generated: true, api_key: firmware.storedKey });
      case '/x/cunea-pair.cgi?status=1':
      case '/x/cunea-pair.cgi':
        assert.equal(auth, 'none');
        if (!firmware.installed) {
          if (firmware.legacyRecovery) {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end('window.location.replace("/")');
            return;
          }
          return json(res, { error: 'missing' }, 404);
        }
        if (url.endsWith('?status=1')) {
          assert.equal(method, 'GET');
          return json(res, { installed: true, pairing: firmware.window, remainingSec: firmware.window ? 29 : 0 });
        }
        assert.equal(method, 'POST');
        assert.equal(headers['content-type'], 'application/json');
        if (!firmware.window) return json(res, { error: 'closed' }, 403);
        firmware.window = false;
        firmware.storedKey ??= apiKey;
        return json(res, { paired: true, api_key: firmware.storedKey });
      case '/x/json-config-network.cgi':
        if ((key && key === firmware.storedKey && !firmware.rejectKeyRequests) || (cookie && firmware.session)) {
          return json(res, { ...network, apiKey: key, cookie: headers.cookie, rootPassword: password });
        }
        return json(res, { error: apiKey }, 401);
      default:
        assert.fail('Unexpected Thingino path ' + url);
    }
  }
  const server = createServer((req, res) => {
    void handle(req, res).catch((error) => {
      errors.push(error);
      res.writeHead(500).end();
    });
  });
  const port = await listen(server);
  t.after(async () => { await close(server); assert.deepEqual(errors, []); });
  const client = new ThinginoClient({
    host: profile.host,
    lookup: async () => ['192.168.1.50'],
    request: (options, callback) => request({
      ...options, port,
      lookup: (host, hints, done) => options.lookup!(host, hints, (error, address) => {
        if (error) return done(error, '', 4);
        assert.equal(address, '192.168.1.50');
        done(null, '127.0.0.1', 4);
      }),
    }, callback),
  });
  return { firmware, client, port };
}

test('one-time root pairing mints or reuses a key, closes the session, and verifies API-key access', async (t) => {
  const { firmware, client } = await mockFirmware(t);
  assert.equal(await client.pairWithPassword(password) === apiKey, true);
  assert.deepEqual(await client.status(), pairedStatus);
  assert.equal(firmware.session, false);
  assert.deepEqual(firmware.calls, [
    'POST /x/login.cgi none', 'GET /x/api-key.cgi cookie', 'POST /x/api-key.cgi cookie',
    'GET /x/logout.cgi cookie', 'GET /x/json-config-network.cgi key', 'GET /x/json-config-network.cgi none',
  ]);

  firmware.storedKey = replacementKey;
  firmware.calls.length = 0;
  assert.equal(await client.pairWithPassword(password) === replacementKey, true);
  assert.deepEqual(await client.getNetworkConfig(), network);
  assert.equal(firmware.session, false);
  assert.deepEqual(firmware.calls, [
    'POST /x/login.cgi none', 'GET /x/api-key.cgi cookie', 'GET /x/logout.cgi cookie',
    'GET /x/json-config-network.cgi key', 'GET /x/json-config-network.cgi none', 'GET /x/json-config-network.cgi key',
  ]);

  firmware.rejectKeyRequests = true;
  await assert.rejects(client.getNetworkConfig(), { status: 401 });
  assert.equal((await client.status()).authenticated, false);
  assert.equal(firmware.calls.filter((call) => call.startsWith('POST /x/login.cgi')).length, 1);
  await assert.rejects(client.pairWithPassword(password), { status: 401 });
  assert.equal(firmware.session, false);
  assert.deepEqual(await client.status(), lockedStatus);

  firmware.storedKey = undefined;
  firmware.failGeneration = true;
  await assert.rejects(client.pairWithPassword(password), { status: 502 });
  assert.equal(firmware.session, false);
  assert.equal(firmware.calls.at(-1), 'GET /x/logout.cgi cookie');
});

test('button status and claim handle stock cameras, closed windows, unverified keys, and successful claims', async (t) => {
  const { firmware, client } = await mockFirmware(t);
  for (const recovery of [false, true]) {
    firmware.legacyRecovery = recovery;
    assert.deepEqual(await client.getButtonPairingStatus(), missingButton);
    await assert.rejects(client.claimButtonPairing(), {
      status: 404, message: 'Button pairing is not installed on this camera yet.',
    });
  }
  firmware.installed = true;
  assert.deepEqual(await client.getButtonPairingStatus(), { supported: true, active: false, remainingSec: 0 });
  await assert.rejects(client.claimButtonPairing(), {
    status: 403, message: 'Hold the button on the camera for 2 seconds, then try again.',
  });
  firmware.window = true;
  firmware.storedKey = 'a'.repeat(63) + '\n';
  await assert.rejects(client.claimButtonPairing(), { status: 502 });
  assert.deepEqual(await client.status(), lockedStatus);

  firmware.window = true;
  firmware.storedKey = undefined;
  firmware.rejectKeyRequests = true;
  await assert.rejects(client.claimButtonPairing(), { status: 401 });
  assert.deepEqual(await client.status(), lockedStatus);

  firmware.window = true;
  firmware.rejectKeyRequests = false;
  assert.deepEqual(await client.getButtonPairingStatus(), { supported: true, active: true, remainingSec: 29 });
  assert.equal(await client.claimButtonPairing() === apiKey, true);
  assert.deepEqual(await client.status(), pairedStatus);
  assert.deepEqual(await client.getButtonPairingStatus(), { supported: true, active: false, remainingSec: 0 });
  assert.equal(firmware.calls.some((call) => call.startsWith('POST /x/login.cgi')), false);
});

test('migrates legacy stream records and admin keys through stream edits, unpair, and removal', async (t) => {
  const directory = await scratch(t);
  const profiles = join(directory, 'cameras.json');
  const secrets = join(directory, 'camera-secrets.json');
  let registry = await CameraRegistry.open(profiles);
  const { id } = await registry.add(profile);
  await writeFile(secrets, JSON.stringify({ version: 1, secrets: { [id]: stream } }), { mode: 0o644 });
  registry = await CameraRegistry.open(profiles);
  assert.deepEqual(registry.credentials(id), stream);
  assert.equal((await stat(secrets)).mode & 0o777, 0o600);
  await registry.saveAdminKey(id, apiKey);
  assert.deepEqual(registry.credentials(id), stream);
  assert.deepEqual(JSON.parse(await readFile(secrets, 'utf8')), {
    version: 1, secrets: { [id]: { ...stream, adminApiKey: apiKey } },
  });
  assert.equal((await stat(secrets)).mode & 0o777, 0o600);
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  assert.equal(registry.profile(id)?.hasPairedAdmin, true);
  assert.equal((await readFile(profiles, 'utf8')).includes(apiKey), false);

  const updated = await registry.update(id, { ...profile, stream: { scheme: 'rtsp', port: 8554, path: '/ch0' } });
  assert.notEqual(updated.id, id);
  registry = await CameraRegistry.open(profiles);
  assert.deepEqual(registry.credentials(updated.id), stream);
  assert.deepEqual(JSON.parse(await readFile(secrets, 'utf8')).secrets, {
    [updated.id]: { ...stream, adminApiKey: apiKey },
  });
  await registry.activate(updated.id, null);
  assert.equal(registry.credentials(updated.id), undefined);
  assert.equal(registry.startupId(), undefined);
  assert.equal(registry.profile(updated.id)?.hasPairedAdmin, true);
  await registry.activate(updated.id, stream);
  await registry.clearAdminKey(updated.id);
  assert.deepEqual(registry.credentials(updated.id), stream);
  assert.equal(registry.profile(updated.id)?.hasPairedAdmin, undefined);

  await registry.saveAdminKey(updated.id, apiKey);
  const moved = await registry.update(updated.id, { ...profile, host: 'different-camera.local' });
  assert.equal(moved.hasPairedAdmin, undefined);
  assert.deepEqual(registry.credentials(moved.id), stream);
  assert.deepEqual(JSON.parse(await readFile(secrets, 'utf8')).secrets, { [moved.id]: stream });
  await registry.saveAdminKey(moved.id, apiKey);
  await registry.remove(moved.id);
  assert.deepEqual(JSON.parse(await readFile(secrets, 'utf8')).secrets, {});
});

async function startMonitor(t: TestContext, home: string, cameraPort: number) {
  const reservation = createServer();
  const port = await listen(reservation);
  await close(reservation);
  const entry = new URL('../src/server.ts', import.meta.url).href;
  const thingino = new URL('../src/thingino.ts', import.meta.url).href;
  const pins = new URL('../src/tls-pin.ts', import.meta.url).href;
  const bootstrap = `
    import { registerHooks } from 'node:module';
    const entry = ${JSON.stringify(entry)};
    const thingino = ${JSON.stringify(thingino)};
    const pins = ${JSON.stringify(pins)};
    const inline = (code) => ({ shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(code) });
    registerHooks({ resolve(specifier, context, next) {
      if ((context.parentURL === entry || context.parentURL === pins) && specifier === 'node:os') {
        return inline(${JSON.stringify('export const homedir = () => ' + JSON.stringify(home) + ';')});
      }
      if (context.parentURL === thingino && specifier === 'node:dns/promises') {
        return inline('export const lookup = async () => [{ address: "192.168.1.50" }];');
      }
      if (context.parentURL === thingino && specifier === 'node:http') {
        return inline(\`
          import { request as realRequest } from 'node:http';
          export const request = (options, callback) => realRequest({
            ...options, port: ${cameraPort},
            lookup: (host, hints, done) => options.lookup(host, hints, (error, address) =>
              done(error, address === "192.168.1.50" ? "127.0.0.1" : address, 4)),
          }, callback);
        \`);
      }
      if (context.parentURL === entry && specifier === 'node:fs/promises') {
        return inline('export { readFile } from "node:fs/promises"; export const stat = async () => undefined;');
      }
      if (context.parentURL === entry && specifier === './rtsp-probe.ts') {
        return inline('export const relayRtspTls = () => {}; export const verifyCameraStream = async () => { throw new Error("No test stream"); };');
      }
      return next(specifier, context);
    } });
    await import(entry);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', bootstrap], {
    env: { PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  let output = '';
  let stopping: Promise<void> | undefined;
  const stop = () => stopping ??= (async () => {
    child.kill();
    await closed;
    assertRedacted(output);
  })();
  t.after(stop);
  child.stderr.on('data', (chunk) => { output += String(chunk); });
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', () => reject(new Error('Test monitor exited before listening.')));
    child.stdout.on('data', (chunk) => {
      output += String(chunk);
      if (output.includes('Cunea monitor is available')) resolve();
    });
  });

  async function call(path: string, body?: object, headers?: Record<string, string>) {
    const response = await fetch('http://127.0.0.1:' + port + '/api/camera/' + path, {
      method: body ? 'POST' : 'GET', headers: headers ?? { 'X-Cunea-Client': '1', 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body), signal: AbortSignal.timeout(5_000),
    });
    const text = await response.text();
    assertRedacted(text + JSON.stringify(Array.from(response.headers)));
    return { status: response.status, cache: response.headers.get('cache-control'), body: JSON.parse(text) };
  }
  return { call, stop };
}

function assertRedacted(text: string) {
  for (const secret of [apiKey, replacementKey, sessionId, password, JSON.stringify(password).slice(1, -1), stream.password]) {
    assert.equal(text.includes(secret), false, 'A credential appeared in a response or log.');
  }
}

test('pair and unpair HTTP endpoints keep verified keys private and restore access on restart', { timeout: 15_000 }, async (t) => {
  const { firmware, port } = await mockFirmware(t);
  const home = await scratch(t);
  const path = join(home, '.cunea', 'cameras.json');
  const registry = await CameraRegistry.open(path);
  const { id } = await registry.add(profile);
  let monitor = await startMonitor(t, home, port);
  const camera = (endpoint: string) => endpoint + '?id=' + id;
  const options = (paired: boolean, buttonSupported = false, remainingSec = 0) => ({
    paired, buttonSupported, buttonWindowActive: remainingSec > 0, remainingSec,
  });
  const paired = { paired: true, status: pairedStatus };

  assert.equal((await monitor.call(camera('pair'), { mode: 'button' }, { 'Content-Type': 'application/json' })).status, 403);
  assert.equal((await monitor.call(camera('pair'), undefined, { Origin: 'https://outside.example' })).status, 403);
  assert.equal((await monitor.call(camera('unpair'), {}, { 'Sec-Fetch-Site': 'cross-site', 'X-Cunea-Client': '1' })).status, 403);
  assert.deepEqual((await monitor.call(camera('pair'))).body, options(false));
  assert.equal((await monitor.call(camera('pair'), { mode: 'button' })).status, 404);
  assert.equal((await monitor.call(camera('pair'), { mode: 'password', password: 'wrong' })).status, 401);
  const pairedByPassword = await monitor.call(camera('pair'), { mode: 'password', password });
  assert.deepEqual(pairedByPassword, { status: 200, cache: 'no-store', body: paired });
  assert.equal((await monitor.call('devices')).body.devices[0].hasPairedAdmin, true);
  assert.equal((await monitor.call('devices')).body.devices[0].hasSavedCredentials, false);
  assert.deepEqual((await monitor.call(camera('pair'))).body, options(true));

  await monitor.stop();
  firmware.calls.length = 0;
  monitor = await startMonitor(t, home, port);
  assert.equal((await monitor.call('devices')).body.devices[0].hasPairedAdmin, true);
  assert.deepEqual((await monitor.call(camera('status'))).body, pairedStatus);
  assert.deepEqual((await monitor.call(camera('network'))).body, network);
  assert.equal(firmware.calls.some((call) => call.includes('/x/login.cgi')), false);
  assert.deepEqual((await monitor.call(camera('unpair'), {})).body, { paired: false, status: lockedStatus });
  assert.deepEqual((await monitor.call(camera('pair'))).body, options(false));
  assert.equal((await monitor.call(camera('network'))).status, 401);
  assert.equal(firmware.storedKey === apiKey, true);

  firmware.installed = true;
  assert.deepEqual((await monitor.call(camera('pair'))).body, options(false, true));
  assert.equal((await monitor.call(camera('pair'), { mode: 'button' })).status, 403);
  firmware.window = true;
  assert.deepEqual((await monitor.call(camera('pair'))).body, options(false, true, 29));
  const attempts = await Promise.all([monitor.call(camera('pair'), { mode: 'button' }), monitor.call(camera('pair'), { mode: 'button' })]);
  assert.deepEqual(attempts.map((result) => result.status).sort(), [200, 403]);
  assert.deepEqual(attempts.find((result) => result.status === 200)?.body, paired);
  assert.deepEqual((await monitor.call(camera('pair'))).body, options(true, true));

  await monitor.call(camera('unpair'), {});
  firmware.storedKey = replacementKey;
  assert.equal((await monitor.call(camera('pair'), { mode: 'apiKey', apiKey: 'invalid' })).status, 400);
  assert.equal((await monitor.call(camera('pair'), { mode: 'apiKey', apiKey })).status, 401);
  assert.deepEqual((await monitor.call(camera('pair'))).body, options(false, true));

  // A failed atomic save must leave the client locked and allow a retry.
  const secrets = join(home, '.cunea', 'camera-secrets.json');
  await rename(secrets, secrets + '.saved');
  await mkdir(secrets);
  assert.equal((await monitor.call(camera('pair'), { mode: 'apiKey', apiKey: replacementKey })).status, 500);
  assert.deepEqual((await monitor.call(camera('status'))).body, lockedStatus);
  await rm(secrets, { recursive: true });
  await rename(secrets + '.saved', secrets);
  assert.deepEqual((await monitor.call(camera('pair'), { mode: 'apiKey', apiKey: replacementKey })).body, paired);
  assert.equal(JSON.parse(await readFile(secrets, 'utf8')).secrets[id].adminApiKey === replacementKey, true);

  await monitor.call(camera('unpair'), {});
  assert.equal((await monitor.call(camera('auth'), { password })).body.authMode, 'password');
  assert.deepEqual((await monitor.call(camera('logout'), {})).body, lockedStatus);
  assert.deepEqual((await monitor.call(camera('pair'))).body, options(false, true));
});

const addon = fileURLToPath(new URL('../../../camera/cunea-pairing/', import.meta.url));

test('button add-on scripts parse as POSIX shell', async () => {
  await Promise.all(['install.sh', 'uninstall.sh', 'cunea-pair-button', 'cunea-pair.cgi']
    .map((file) => run('sh', ['-n', join(addon, file)])));
});

test('the SSH installer preserves factory actions and the first backup across repeat installs and removals', async (t) => {
  const directory = await scratch(t);
  for (const path of ['etc/init.d', 'var/www/x', 'usr/sbin', 'run', 'bin']) {
    await mkdir(join(directory, path), { recursive: true });
  }
  const config = join(directory, 'etc/thingino-button.conf');
  const backup = config + '.cunea-pair.bak';
  const restarts = join(directory, 'run/restarts');
  const button = join(directory, 'usr/sbin/cunea-pair-button');
  const cgi = join(directory, 'var/www/x/cunea-pair.cgi');
  const factory = [
    'KEY_ENTER TIMED 0.1 tell %ip', 'KEY_ENTER TIMED 5 /sbin/wlan reset;reboot',
    'KEY_ENTER TIMED 20 firstboot -f', '',
  ].join('\n');
  await writeFile(config, factory);
  await writeFile(join(directory, 'etc/init.d/S15thingino-button'),
    `#!/bin/sh\nprintf '%s\\n' "$1" >>"${restarts}"\n`, { mode: 0o755 });
  await writeFile(join(directory, 'bin/ssh'), '#!/bin/sh\nset -eu\nshift 2\nexec sh -c "$1"\n', { mode: 0o755 });
  for (const file of ['cunea-pair-button', 'cunea-pair.cgi', 'install.sh', 'uninstall.sh']) {
    let script = await readFile(join(addon, file), 'utf8');
    if (file.endsWith('.sh')) {
      script = script.replace(/(?<=[ "=])\/(etc|run|usr\/sbin|var\/www)(?=\/|\s)/g, directory + '/$1');
    }
    await writeFile(join(directory, file), script);
  }
  const env = { ...process.env, PATH: join(directory, 'bin') + ':' + process.env.PATH };
  const connect = (name: string) => run('sh', [join(directory, name), 'root@camera.local'], { env });
  await connect('install.sh');
  const installed = await readFile(config, 'utf8');
  assert(installed.startsWith(factory));
  assert.match(installed, /KEY_ENTER TIMED_FIRE 2 play /);
  assert(installed.includes('KEY_ENTER TIMED 2 ' + button));
  assert.equal((await stat(button)).mode & 0o777, 0o755);
  assert.equal((await stat(cgi)).mode & 0o777, 0o755);
  assert.equal(await readFile(backup, 'utf8'), factory);

  const custom = '# camera owner’s settings\n';
  await writeFile(config, custom + installed);
  await connect('install.sh');
  assert.equal(await readFile(config, 'utf8'), custom + installed);
  await connect('uninstall.sh');
  await connect('uninstall.sh');
  assert.equal(await readFile(config, 'utf8'), custom + factory);
  assert.equal(await readFile(backup, 'utf8'), factory);
  await assert.rejects(stat(button), { code: 'ENOENT' });
  await assert.rejects(stat(cgi), { code: 'ENOENT' });
  assert.equal(await readFile(restarts, 'utf8'), 'restart\n'.repeat(4));
});

test('button CGI accepts only local claims and consumes each 30-second window once', async (t) => {
  const directory = await scratch(t);
  const window = join(directory, 'cunea-pair-window');
  const key = join(directory, 'thingino-api.key');
  for (const name of ['cunea-pair-button', 'cunea-pair.cgi']) {
    const source = await readFile(join(addon, name), 'utf8');
    await writeFile(join(directory, name), source
      .replaceAll('/run/cunea-pair-window', window)
      .replaceAll('/etc/thingino-api.key', key));
  }
  async function cgi(method: string, remote = '192.168.1.9', extra: Record<string, string> = {}) {
    const { stdout } = await run('sh', [join(directory, 'cunea-pair.cgi')], { env: {
      PATH: process.env.PATH, REMOTE_ADDR: remote, REQUEST_METHOD: method, QUERY_STRING: 'status=1',
      CONTENT_TYPE: 'application/json', ...extra,
    } });
    const [headers, body] = stdout.split('\r\n\r\n');
    return { status: Number(/^Status: (\d+)/.exec(headers)?.[1]), data: JSON.parse(body) };
  }
  assert.deepEqual(await cgi('GET'), { status: 200, data: { installed: true, pairing: false, remainingSec: 0 } });
  assert.equal((await cgi('POST')).status, 403);
  await run('sh', [join(directory, 'cunea-pair-button')]);
  assert.equal((await stat(window)).mode & 0o777, 0o600);
  for (const remote of ['8.8.8.8', '172.32.0.1', '127.0.0.1', '192.168.999.1', '192.168.0.1;exit', '::ffff:192.168.1.9']) {
    assert.equal((await cgi('POST', remote)).status, 403);
  }
  assert.equal((await cgi('POST', '192.168.1.9', { CONTENT_TYPE: 'text/plain' })).status, 415);
  assert.equal((await cgi('POST', '192.168.1.9', { HTTP_ORIGIN: 'http://browser.example' })).status, 403);
  const status = await cgi('GET', '169.254.10.1');
  assert.equal(status.data.pairing, true);
  assert(status.data.remainingSec > 0 && status.data.remainingSec <= 30);
  assert.equal('api_key' in status.data, false);

  const claims = await Promise.all(Array.from({ length: 8 }, () => cgi('POST', '172.16.1.9')));
  const winners = claims.filter(({ status }) => status === 200);
  assert.equal(winners.length, 1);
  assert.equal(claims.filter(({ status }) => status === 403).length, 7);
  const minted = (await readFile(key, 'utf8')).trim();
  assert(/^[a-f0-9]{64}$/.test(minted));
  assert.equal(winners[0].data.api_key === minted, true);
  assert.equal((await stat(key)).mode & 0o777, 0o600);
  assert.equal((await cgi('GET', '10.2.3.4')).data.pairing, false);
  await chmod(key, 0o644);
  await run('sh', [join(directory, 'cunea-pair-button')]);
  assert.equal((await cgi('POST')).data.api_key === minted, true);
  assert.equal((await stat(key)).mode & 0o777, 0o600);

  await writeFile(window, String(Math.floor(Date.now() / 1000) - 1));
  assert.equal((await cgi('GET')).data.pairing, false);
  assert.equal((await cgi('POST')).status, 403);
});
