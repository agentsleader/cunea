import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:https';
import { connect, Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { TLSSocket } from 'node:tls';
import { createServer as createTlsServer } from 'node:tls';
import { probeRtsp, relayRtspTls } from '../src/rtsp-probe.ts';
import { ThinginoClient } from '../src/thingino.ts';
import { CameraCertPins, createPinnedTlsOptions, probeTlsCertificate, verifyPinnedPeerCertificate } from '../src/tls-pin.ts';

const first = 'a1'.repeat(32);
const replacement = 'b2'.repeat(32);
const mismatch = 'Camera TLS certificate changed — verify the camera before trusting the new certificate.';

function delimited(hex: string) {
  return hex.match(/../g)!.join(':');
}

async function storePath(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'cunea-tls-pin-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, '.cunea', 'camera-certs.json');
}

test('TOFU is opt-in, normalizes the fingerprint and persists private pins across reopen', async (t) => {
  const path = await storePath(t);
  const pins = await CameraCertPins.open(path);
  const peer = { fingerprint256: delimited(first), subject: 'CN=crib.local' };
  const untrusted = await verifyPinnedPeerCertificate('crib.local', peer, pins);
  assert.equal(untrusted.valid, false);
  assert.match(untrusted.error, /not trusted/);
  await assert.rejects(stat(path), { code: 'ENOENT' });
  assert.deepEqual(await verifyPinnedPeerCertificate('Crib.Local.', peer, pins, { trustOnFirstUse: true }), { valid: true });
  const pin = pins.get('crib.local');
  assert.ok(pin);
  assert.equal(pin.sha256, first.toUpperCase());
  assert.equal(pin.subject, peer.subject);
  assert.equal(new Date(pin.firstSeenAt).toISOString(), pin.firstSeenAt);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await stat(join(path, '..'))).mode & 0o777, 0o700);
  assert.deepEqual(await readdir(join(path, '..')), ['camera-certs.json']);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { version: 1, pins: { 'crib.local': pin } });

  // Existing files with wider permissions are repaired on load as well.
  await chmod(path, 0o644);
  await chmod(join(path, '..'), 0o755);
  const reopened = await CameraCertPins.open(path);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await stat(join(path, '..'))).mode & 0o777, 0o700);
  assert.deepEqual(await verifyPinnedPeerCertificate('crib.local', { fingerprint256: first }, reopened), { valid: true });
  assert.deepEqual(reopened.get('crib.local'), pin);
});

test('a different certificate can only be trusted after unpinning', async (t) => {
  const path = await storePath(t);
  const pins = await CameraCertPins.open(path);
  await pins.pin('10.0.0.7', { fingerprint256: first });
  const peer = { fingerprint256: replacement };
  for (const trustOnFirstUse of [false, true]) {
    assert.deepEqual(await verifyPinnedPeerCertificate('10.0.0.7', peer, pins, { trustOnFirstUse }), {
      valid: false, error: mismatch,
    });
  }
  assert.equal(pins.get('10.0.0.7')?.sha256, first.toUpperCase());
  assert.equal(await pins.unpin('10.0.0.7'), true);
  assert.equal(await pins.unpin('10.0.0.7'), false);
  assert.equal((await CameraCertPins.open(path)).get('10.0.0.7'), undefined);
  assert.deepEqual(await verifyPinnedPeerCertificate('10.0.0.7', peer, pins, { trustOnFirstUse: true }), { valid: true });
  assert.equal((await CameraCertPins.open(path)).get('10.0.0.7')?.sha256, replacement.toUpperCase());
});

test('concurrent TOFU attempts preserve the first certificate and pins for other cameras', async (t) => {
  const path = await storePath(t);
  const pins = await CameraCertPins.open(path);
  const [accepted, rejected, other] = await Promise.all([
    verifyPinnedPeerCertificate('crib.local', { fingerprint256: first }, pins, { trustOnFirstUse: true }),
    verifyPinnedPeerCertificate('CRIB.local', { fingerprint256: replacement }, pins, { trustOnFirstUse: true }),
    verifyPinnedPeerCertificate('10.0.0.8', { fingerprint256: replacement }, pins, { trustOnFirstUse: true }),
  ]);
  assert.deepEqual(accepted, { valid: true });
  assert.deepEqual(rejected, { valid: false, error: mismatch });
  assert.deepEqual(other, { valid: true });
  const reopened = await CameraCertPins.open(path);
  assert.equal(reopened.get('crib.local')?.sha256, first.toUpperCase());
  assert.equal(reopened.get('10.0.0.8')?.sha256, replacement.toUpperCase());
});

test('invalid fingerprints and corrupt on-disk pins fail closed', async (t) => {
  const pins = new CameraCertPins();
  for (const fingerprint256 of [undefined, 'AA:BB', 'g'.repeat(64), `:${first}`, first.slice(1)]) {
    const result = await verifyPinnedPeerCertificate('crib.local', { fingerprint256 }, pins, { trustOnFirstUse: true });
    assert.equal(result.valid, false);
    if (!result.valid) assert.match(result.error, /valid SHA-256/);
  }
  assert.equal(pins.get('crib.local'), undefined);
  const path = await storePath(t);
  await CameraCertPins.open(path).then((store) => store.pin('crib.local', { fingerprint256: first }));
  await writeFile(path, '{"version":1,"pins":{"crib.local":{"sha256":"garbage","firstSeenAt":"2026-01-01"}}}');
  await assert.rejects(CameraCertPins.open(path), /could not read the saved camera TLS pins/i);
});

test('a failed pin write leaves memory unchanged and can be retried', async (t) => {
  const path = await storePath(t);
  const pins = await CameraCertPins.open(path);
  const obstruction = join(path, '..');
  await writeFile(obstruction, 'not a directory');
  await assert.rejects(pins.pin('crib.local', { fingerprint256: first }), /could not save/);
  assert.equal(pins.get('crib.local'), undefined);
  await rm(obstruction);
  assert.equal((await pins.pin('crib.local', { fingerprint256: replacement })).sha256, replacement.toUpperCase());
});

test('the probe validates the address it will connect to and supports cancellation during DNS resolution', async () => {
  await assert.rejects(probeTlsCertificate('example.com', 443), /private or link-local/);
  await assert.rejects(probeTlsCertificate('127.0.0.1', 443), /private or link-local/);
  await assert.rejects(probeTlsCertificate('10.0.0.1', 0), /valid camera TLS port/);
  await assert.rejects(probeTlsCertificate('crib.local', 443, undefined, async () => ['10.0.0.1', '8.8.8.8']),
    /Could not resolve a local address/);
  const controller = new AbortController();
  const reason = new Error('Test stopped the probe');
  const pending = probeTlsCertificate('crib.local', 443, controller.signal, () => new Promise(() => {}));
  controller.abort(reason);
  await assert.rejects(pending, (error) => error === reason);
});

// Public test fixtures generated solely for the ephemeral local TLS server below.
const firstCertificate = {
  key: `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgPWa9SeZHOc9UN4ER
p+AvfjlnHz7286wXMqp8fPC2JBahRANCAATa83pl/qFZH85pPNqniLzCfpjxRmfW
iDUcWGWhpGOYrUNen9kb5Ksz/SnamGGwWihJ314Zk5wTKh9rYEoSD8Pr
-----END PRIVATE KEY-----`,
  cert: `-----BEGIN CERTIFICATE-----
MIIBYDCCAQWgAwIBAgIBATAKBggqhkjOPQQDAjAfMR0wGwYDVQQDDBR0aGluZ2lu
by1maXJzdC5sb2NhbDAeFw0yNjEyMTAwMDUyMjRaFw0zNjEyMDcwMDUyMjRaMB8x
HTAbBgNVBAMMFHRoaW5naW5vLWZpcnN0LmxvY2FsMFkwEwYHKoZIzj0CAQYIKoZI
zj0DAQcDQgAE2vN6Zf6hWR/OaTzap4i8wn6Y8UZn1og1HFhloaRjmK1DXp/ZG+Sr
M/0p2phhsFooSd9eGZOcEyofa2BKEg/D66MyMDAwHQYDVR0OBBYEFCKNQTwS71uk
kht2CtNngsBPLaX4MA8GA1UdEwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDSQAwRgIh
ANuyXrP3KZEqsVXwjt9+Jri5KSu/N8Em1zLz087xRBUTAiEA0kS1R/asPjRNAglT
0Zp639yOx6GcqUZurmWyPR71ZrE=
-----END CERTIFICATE-----`,
};
const replacementCertificate = {
  key: `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQglnljfCBUifcvhlme
hG4s7++cvfppe6c4bUWEaVH90qGhRANCAARdtcCllWvDmG4j+rZKkShvnlMO0beY
syVwU/o69+T11IBLUxzMDIHAI9zUjlTe5L4+4UJJhq7JxJcLvbDm2N5Y
-----END PRIVATE KEY-----`,
  cert: `-----BEGIN CERTIFICATE-----
MIIBajCCARGgAwIBAgIBAjAKBggqhkjOPQQDAjAlMSMwIQYDVQQDDBp0aGluZ2lu
by1yZXBsYWNlbWVudC5sb2NhbDAeFw0yNjEyMTAwMDUyMjRaFw0zNjEyMDcwMDUy
MjRaMCUxIzAhBgNVBAMMGnRoaW5naW5vLXJlcGxhY2VtZW50LmxvY2FsMFkwEwYH
KoZIzj0CAQYIKoZIzj0DAQcDQgAEXbXApZVrw5huI/q2SpEob55TDtG3mLMlcFP6
Ovfk9dSAS1MczAyBwCPc1I5U3uS+PuFCSYauycSXC72w5tjeWKMyMDAwHQYDVR0O
BBYEFOpE2ggjji/VHHarWKkcl9K3CyEJMA8GA1UdEwEB/wQFMAMBAf8wCgYIKoZI
zj0EAwIDRwAwRAIgVfqpSQ5AZwhwP3r3rgraJk/xdeuNde6bNYpbz1P7kM0CIFVC
Iq5H3N8iqEyYhIVOevTVQgLXuc8ZgB6p/Ffj41Zl
-----END CERTIFICATE-----`,
};

test('live self-signed TLS validates each new socket before HTTPS can send credentials', { timeout: 12000 }, async (t) => {
  const host = '192.168.1.25';
  const requests: (string | undefined)[] = [];
  const server = createServer(firstCertificate, (req, res) => {
    requests.push(req.headers.authorization);
    res.end('camera');
  });
  server.listen(0, '127.0.0.1');
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  });
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  const connect = Socket.prototype.connect;
  // Route the validated camera address to the loopback fixture without changing LAN validation.
  t.mock.method(Socket.prototype, 'connect', function (this: Socket, ...args: unknown[]) {
    const options = args[0] as { host?: string; port?: number } | undefined;
    if (options?.host === host && options.port === port) args[0] = { ...options, host: '127.0.0.1' };
    return Reflect.apply(connect, this, args);
  });
  const path = await storePath(t);
  const enrollment = await CameraCertPins.open(path);
  const probe = await probeTlsCertificate('crib.local', port, undefined, async (name) => {
    assert.equal(name, 'crib.local');
    return [host];
  });
  assert.equal(probe.fingerprint256, new X509Certificate(firstCertificate.cert).fingerprint256);
  assert.equal(probe.subject, 'CN=thingino-first.local');
  assert.deepEqual(requests, []);
  await verifyPinnedPeerCertificate(host, probe, enrollment, { trustOnFirstUse: true });
  const pins = await CameraCertPins.open(path);
  const options = createPinnedTlsOptions(host, pins, 'crib.local');
  const call = () => new Promise<string>((resolve, reject) => {
    request({ ...options, port, headers: { Authorization: 'Bearer test-camera-token' } }, (response) => {
      response.setEncoding('utf8');
      let body = '';
      response.on('data', (chunk) => { body += chunk; });
      response.on('error', reject);
      response.on('end', () => resolve(body));
    }).on('error', reject).end();
  });
  const raw = await new Promise<TLSSocket>((resolve, reject) => {
    options.createConnection({ port }, (error, socket) => error ? reject(error) : resolve(socket));
  });
  assert.equal(raw.getPeerCertificate().fingerprint256, probe.fingerprint256);
  raw.destroy();
  assert.equal(await call(), 'camera');

  server.setSecureContext(replacementCertificate);
  await assert.rejects(call(), { message: mismatch });
  assert.deepEqual(requests, ['Bearer test-camera-token']);
  await pins.unpin(host);
  await assert.rejects(call(), /not trusted/);
  assert.deepEqual(requests, ['Bearer test-camera-token']);
  const next = await probeTlsCertificate(host, port);
  assert.equal(next.fingerprint256, new X509Certificate(replacementCertificate.cert).fingerprint256);
  await verifyPinnedPeerCertificate(host, next, pins, { trustOnFirstUse: true });
  assert.equal(await call(), 'camera');
});

test('Thingino HTTPS uses the current pin for login and every authenticated control request', { timeout: 10_000 }, async (t) => {
  const host = '192.168.1.25';
  const requests: string[] = [];
  const server = createServer(firstCertificate, (req, res) => {
    req.resume();
    requests.push(req.url ?? '');
    if (req.url === '/x/login.cgi') {
      res.setHeader('Set-Cookie', 'thingino_session=' + 'a'.repeat(32) + '; Path=/');
      res.end('{"success":true}');
    } else {
      const authorized = req.headers.cookie === 'thingino_session=' + 'a'.repeat(32);
      res.writeHead(authorized ? 200 : 401).end('{"status":"accepted"}');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  t.after(() => { server.closeAllConnections(); server.close(); });
  const dial = Socket.prototype.connect;
  t.mock.method(Socket.prototype, 'connect', function (this: Socket, ...args: unknown[]) {
    const options = args[0] as { host?: string; port?: number } | undefined;
    if (options?.host === host && Number(options.port) === 443) args[0] = { ...options, port, host: '127.0.0.1' };
    return Reflect.apply(dial, this, args);
  });

  const pins = new CameraCertPins();
  const client = new ThinginoClient({ host, scheme: 'https', pins });
  await assert.rejects(client.unlock({ password: 'nursery-admin' }), { status: 502 });
  assert.deepEqual(requests, []);
  await pins.pin(host, await probeTlsCertificate(host, 443));
  assert.equal((await client.unlock({ password: 'nursery-admin' })).authenticated, true);
  await client.controls.setPrivacy(true);
  assert.equal(requests.length, 2);
  server.setSecureContext(replacementCertificate);
  await assert.rejects(client.controls.setPrivacy(false), { status: 502, message: mismatch });
  assert.equal(requests.length, 2);
});

test('RTSPS probe and active relay both verify TLS before sending RTSP', { timeout: 10_000 }, async (t) => {
  const host = '192.168.1.25';
  const requests: string[] = [];
  let response = 'RTSP/1.0 200 OK\r\nCSeq: 1\r\n\r\n';
  const server = createTlsServer(firstCertificate, (socket) => {
    socket.on('error', () => {});
    socket.on('data', (bytes: Buffer) => {
      requests.push(bytes.toString());
      socket.write(response);
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  t.after(() => server.close());
  const dial = Socket.prototype.connect;
  t.mock.method(Socket.prototype, 'connect', function (this: Socket, ...args: unknown[]) {
    const options = args[0] as { host?: string; port?: number } | undefined;
    if (options?.host === host && options.port === port) args[0] = { ...options, host: '127.0.0.1' };
    return Reflect.apply(dial, this, args);
  });

  const pins = new CameraCertPins();
  const url = new URL('rtsps://' + host + ':' + port + '/ch0');
  const probe = () => probeRtsp(url, { username: '', password: '' }, AbortSignal.timeout(2000), undefined, pins);
  await assert.rejects(probe(), { status: 502 });
  assert.deepEqual(requests, []);
  await pins.pin(host, await probeTlsCertificate(host, port));
  await probe();
  assert.match(requests[0], /^DESCRIBE rtsps:/);
  const relay = await relayRtspTls(url, host, pins);
  t.after(() => relay.stop());
  const local = new URL(relay.url);
  function send() {
    const socket = connect({ host: local.hostname, port: Number(local.port) });
    socket.on('error', () => {});
    socket.write('DESCRIBE ' + local.href + ' RTSP/1.0\r\nCSeq: 1\r\n\r\n');
    return socket;
  }
  const trusted = send();
  assert.equal(String((await once(trusted, 'data'))[0]), response);
  trusted.destroy();
  assert.equal(requests.length, 2);
  response = 'RTSP/1.0 302 Found\r\nCSeq: 1\r\nLocation: rtsp://example.invalid/ch0\r\n\r\n';
  const redirected = send();
  redirected.on('data', () => assert.fail('An encrypted camera redirect reached the relay client.'));
  await once(redirected, 'close');
  assert.equal(requests.length, 3);
  server.setSecureContext(replacementCertificate);
  await assert.rejects(probe(), { status: 502, message: mismatch });
  const untrusted = send();
  await once(untrusted, 'close');
  assert.equal(requests.length, 3);
});
