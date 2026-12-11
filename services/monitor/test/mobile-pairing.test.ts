import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { hostname, tmpdir } from 'node:os';
import type { NetworkInterfaceInfo } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { buildPairingPayload, isAllowedLanHost, listLanAddresses, MobilePairingStore } from '../src/mobile-pairing.ts';

const now = Date.UTC(2026, 0, 1);
const at = (ms: number) => new Date(ms).toISOString();
const deviceName = 'Nursery iPhone';

function deviceFile(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'cunea-mobile-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, 'private', 'mobile-devices.json');
}

test('pairing is in-memory, supports expiration, and replaces the previous window', (t) => {
  const path = deviceFile(t);
  const store = MobilePairingStore.open(path);
  assert.deepEqual(store.pairingStatus(now), { active: false });
  for (const ttlSeconds of [0, 901, NaN, Infinity]) {
    assert.throws(() => store.startPairing({ now, ttlSeconds }), RangeError);
  }
  const first = store.startPairing({ now });
  assert.match(first.code, /^\d{6}$/);
  assert.equal(Buffer.from(first.secret, 'base64url').length, 32);
  assert.equal(first.expiresAt, at(now + 300_000));
  assert.deepEqual(store.pairingStatus(now), { active: true, expiresAt: first.expiresAt });
  assert.equal(existsSync(path), false);
  assert.deepEqual(MobilePairingStore.open(path).pairingStatus(now), { active: false });

  const second = store.startPairing({ now, ttlSeconds: 900 });
  assert.notEqual(second.secret, first.secret);
  assert.equal(second.expiresAt, at(now + 900_000));
  assert.throws(() => store.claimPairing({ code: second.code, secret: first.secret, deviceName, now }), /invalid or expired/);
  assert.equal(store.pairingStatus(now + 899_999).active, true);
  assert.throws(() => store.claimPairing({ ...second, deviceName, now: now + 900_000 }), /invalid or expired/);
  assert.deepEqual(store.pairingStatus(now + 900_000), { active: false });
  assert.deepEqual(store.listDevices(), []);
});

test('pairing compares both supplied credentials in constant time and only one claim succeeds', async (t) => {
  const store = new MobilePairingStore(deviceFile(t));
  const pair = store.startPairing({ now });
  const crypto = createRequire(import.meta.url)('node:crypto') as typeof import('node:crypto');
  const compare = t.mock.method(crypto, 'timingSafeEqual');
  syncBuiltinESMExports();
  try {
    for (const input of [{ ...pair, code: 'short' }, { ...pair, secret: '' }]) {
      assert.throws(() => store.claimPairing({ ...input, deviceName, now }), {
        message: 'The mobile pairing code or secret is invalid or expired.',
      });
      assert.equal(store.pairingStatus(now).active, true);
    }
    assert.equal(compare.mock.callCount(), 4);
    assert.ok(compare.mock.calls.every(({ arguments: args }) =>
      args.every((arg) => Buffer.isBuffer(arg) && arg.length === 32)));
  } finally {
    compare.mock.restore();
    syncBuiltinESMExports();
  }

  assert.throws(() => store.claimPairing({ ...pair, deviceName: '\n', now }), /valid mobile device name/);
  const attempt = () => Promise.resolve().then(() => store.claimPairing({ ...pair, deviceName, now }));
  const claims = await Promise.allSettled([attempt(), attempt()]);
  assert.deepEqual(claims.map(({ status }) => status), ['fulfilled', 'rejected']);
  assert.deepEqual(store.pairingStatus(now), { active: false });
  assert.equal(store.listDevices().length, 1);
});

test('manual pairing persists only a hash and metadata in a private file', (t) => {
  const path = deviceFile(t);
  const store = MobilePairingStore.open(path);
  const { code, secret } = store.startPairing({ now });
  const { device, token } = store.claimPairing({ code, deviceName: '  ' + deviceName + '  ', now });
  const tokenHash = createHash('sha256').update(token).digest('hex');
  assert.equal(Buffer.from(token, 'base64url').length, 32);
  assert.deepEqual(device, { id: device.id, name: deviceName, createdAt: at(now), lastSeenAt: at(now) });
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(dirname(path)).mode & 0o777, 0o700);
  const saved = readFileSync(path, 'utf8');
  assert.deepEqual(JSON.parse(saved), { version: 1, devices: [{ ...device, tokenHash }] });
  for (const value of [token, secret]) assert.equal(saved.includes(value), false);

  chmodSync(path, 0o644);
  chmodSync(dirname(path), 0o755);
  const reopened = MobilePairingStore.open(path);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(dirname(path)).mode & 0o777, 0o700);
  assert.deepEqual(reopened.verifyBearer(token, now), device);
  assert.deepEqual(reopened.verifyBearer('bEaReR ' + token, now), device);
  for (const invalid of [undefined, '', 'Basic ' + token, 'Bearer ' + token + ' extra', randomBytes(32).toString('base64url')]) {
    assert.equal(reopened.verifyBearer(invalid, now), null);
  }
  const summaries = reopened.listDevices();
  assert.deepEqual(summaries, [device]);
  summaries[0].name = 'Changed';
  assert.deepEqual(reopened.listDevices(), [device]);
});

test('verification records activity promptly and throttles writes, while revocation persists immediately', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now });
  const path = deviceFile(t);
  const store = MobilePairingStore.open(path);
  const pair = store.startPairing();
  const { device, token } = store.claimPairing({ ...pair, deviceName });
  const original = readFileSync(path, 'utf8');
  assert.equal(store.verifyBearer(token, now + 59_999)?.lastSeenAt, at(now + 59_999));
  assert.equal(readFileSync(path, 'utf8'), original);
  assert.equal(store.verifyBearer(token, now + 60_000)?.lastSeenAt, at(now + 60_000));
  assert.equal(MobilePairingStore.open(path).listDevices()[0].lastSeenAt, at(now + 60_000));

  t.mock.timers.setTime(now + 61_000);
  assert.equal(store.verifyBearer(token)?.lastSeenAt, at(now + 61_000));
  assert.equal(store.revokeDevice('unrecognized'), false);
  assert.equal(store.revokeDevice(device.id), true);
  assert.equal(store.revokeDevice(device.id), false);
  assert.equal(store.verifyBearer(token), null);
  const reopened = MobilePairingStore.open(path);
  assert.equal(reopened.verifyBearer(token), null);
  assert.deepEqual(reopened.listDevices(), [{ ...device, lastSeenAt: at(now + 61_000), revokedAt: at(now + 61_000) }]);
});

test('a failed atomic save leaves the pairing available and cleans up its temporary file', (t) => {
  const path = deviceFile(t);
  const store = MobilePairingStore.open(path);
  const pair = store.startPairing({ now });
  mkdirSync(path, { recursive: true });
  assert.throws(() => store.claimPairing({ ...pair, deviceName, now }));
  assert.deepEqual(readdirSync(dirname(path)), ['mobile-devices.json']);
  assert.deepEqual(store.listDevices(), []);
  assert.equal(store.pairingStatus(now).active, true);
  rmSync(path, { recursive: true });
  assert.ok(store.claimPairing({ ...pair, deviceName, now }).token);
  assert.equal(store.pairingStatus(now).active, false);
});

test('LAN discovery returns unique RFC1918 addresses with Wi-Fi interfaces first', () => {
  const ipv4 = (address: string, internal = false): NetworkInterfaceInfo => ({
    address, family: 'IPv4', internal, mac: '', netmask: '255.255.255.0', cidr: address + '/24',
  });
  const interfaces = {
    utun2: [ipv4('100.64.10.12'), ipv4('100.128.0.1')],
    eth0: [ipv4('10.1.0.1'), ipv4('172.31.0.1'), ipv4('172.32.0.1'), ipv4('172.15.0.1')],
    lo0: [ipv4('127.0.0.1', true), ipv4('192.168.0.1', true)],
    en1: [ipv4('172.16.0.1'), ipv4('169.254.1.1')],
    en0: [ipv4('192.168.1.12'), ipv4('10.1.0.1'), ipv4('8.8.8.8'), ipv4('192.168.1.999')],
    en2: [{ address: '2001:db8::1', family: 'IPv6', internal: false, mac: '', netmask: '', cidr: null, scopeid: 0 } as const],
    absent: undefined,
  };
  const expected = ['192.168.1.12', '10.1.0.1', '172.16.0.1', '172.31.0.1'];
  assert.deepEqual(listLanAddresses(interfaces), expected);
  assert.deepEqual(listLanAddresses(interfaces, { includeTailscale: true }), [...expected, '100.64.10.12']);
});

test('QR and deep links carry the same pairing fields and preserve leading zeros', () => {
  const code = '001234';
  const secret = randomBytes(32).toString('base64url');
  const { payload, deepLink } = buildPairingPayload({ host: 'Nursery-Mac.local', port: 4310, code, secret });
  assert.deepEqual(payload, { v: 1, url: 'http://nursery-mac.local:4310', code, secret });
  const parsed = new URL(deepLink);
  assert.equal(parsed.protocol, 'cunea:');
  assert.equal(parsed.host, 'pair');
  assert.deepEqual(Object.fromEntries(parsed.searchParams), { url: payload.url, code, secret });
  assert.equal(buildPairingPayload({ host: '192.168.1.8', port: 443, code, secret, scheme: 'https' }).payload.url,
    'https://192.168.1.8:443');
  assert.throws(() => buildPairingPayload({ host: 'user@mac.local/path', port: 4310, code, secret }), TypeError);
});

test('Host validation requires an exact allowed host and port', () => {
  const localName = hostname().split('.')[0] + '.local';
  const tailnet = ['mac', 'example', 'ts', 'net'].join('.');
  const options = {
    port: 4310, lanHosts: ['192.168.1.12', '10.2.0.8'],
    extraHosts: ['monitor.home', tailnet + ':4310', 'other.home:4410'],
  };
  for (const host of ['localhost', '127.0.0.1', '192.168.1.12', '10.2.0.8', localName, 'MONITOR.home', tailnet]) {
    assert.equal(isAllowedLanHost(host + ':4310', options), true, host);
  }
  for (const header of [undefined, 'localhost', 'localhost:4311', 'localhost:04310', 'localhost.:4310',
    'localhost:4310/path', 'localhost:4310?query', 'localhost:4310#hash', 'user@localhost:4310',
    'localhost:4310@evil.example', 'http://localhost:4310', 'localhost:4310,other.home:4310',
    ' localhost:4310', 'localhost:4310\r\n', '192.168.1.13:4310', 'unknown.local:4310', 'other.home:4310',
    'other.home:4410', '8.8.8.8:4310']) {
    assert.equal(isAllowedLanHost(header, options), false, header);
  }
});
