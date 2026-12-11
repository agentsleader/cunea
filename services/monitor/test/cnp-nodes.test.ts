import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import dns from 'node:dns';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { json } from 'node:stream/consumers';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { AutomationRuleEngine, SpatialEventBus, SpatialNodeRegistry } from '../src/cnp-nodes.ts';
import type { AutomationRule, SpatialEvent } from '../src/cnp-nodes.ts';

const now = Date.UTC(2026, 0, 1);
const profile = {
  name: 'Crib sensor', role: 'sense', room: 'Nursery', capabilities: ['climate', 'door', 'mmwave_breathing'],
  address: 'crib.local:8080', firmware: '1.0',
} as const;
const nodeInput = { ...profile, capabilities: [...profile.capabilities] };

function testPath(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'cnp-nodes-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, 'private', 'nodes.json');
}

test('pairing stores only the SHA-256 token hash, authenticates bearer or raw tokens, and persists revocation', (t) => {
  const path = testPath(t);
  const registry = new SpatialNodeRegistry(path);
  const pairing = registry.startNodePairing({ now });
  const { node, token } = registry.claimNode({ ...nodeInput, ...pairing, now });
  const hash = createHash('sha256').update(token).digest('hex');

  assert.match(pairing.code, /^\d{6}$/);
  assert.equal(pairing.expiresAt, new Date(now + 300_000).toISOString());
  assert.equal(Buffer.from(pairing.secret, 'base64url').length, 32);
  assert.equal(Buffer.from(token, 'base64url').length, 32);
  assert.equal(node.dataTier, 'semantic_only');
  assert.equal(node.status, 'online');
  assert.equal(node.pairedAt, node.lastSeenAt);
  const stored = readFileSync(path, 'utf8');
  assert.ok(stored.includes(hash));
  for (const privateValue of [token, pairing.secret, '"code"']) assert.ok(!stored.includes(privateValue));
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(dirname(path)).mode & 0o777, 0o700);

  const loaded = new SpatialNodeRegistry(path);
  assert.deepEqual(loaded.listNodes(now), [node]);
  assert.ok(!JSON.stringify(loaded.listNodes(now)).includes(hash));
  assert.equal(loaded.verifyNode(node.id, token), true);
  assert.equal(loaded.verifyNode(node.id, 'bEaReR ' + token), true);
  assert.equal(loaded.verifyNode(node.id, 'Basic ' + token), false);
  for (const invalid of [undefined, '', pairing.secret, token.slice(0, -1), token.replace(/^./, token[0] === 'A' ? 'B' : 'A')]) {
    assert.equal(loaded.verifyNode(node.id, invalid), false);
  }
  assert.equal(loaded.verifyNode('unknown', token), false);
  assert.equal(loaded.revokeNode(node.id), true);
  assert.equal(loaded.revokeNode(node.id), false);
  assert.equal(loaded.verifyNode(node.id, token), false);
  assert.deepEqual(new SpatialNodeRegistry(path).listNodes(now), []);
});

test('pairing expires at its deadline, survives invalid claims, and is single use', (t) => {
  const registry = new SpatialNodeRegistry(testPath(t));
  assert.throws(() => registry.startNodePairing({ now, ttlSeconds: 0 }), /between 1 and 900/);
  const expired = registry.startNodePairing({ now, ttlSeconds: 1 });
  assert.throws(() => registry.claimNode({ ...nodeInput, ...expired, now: now + 1_000 }), /invalid or expired/);
  assert.throws(() => registry.claimNode({ ...nodeInput, ...expired, now }), /invalid or expired/);

  const { code, secret } = registry.startNodePairing({ now, ttlSeconds: 2 });
  const wrongCode = String((Number(code) + 1) % 1_000_000).padStart(6, '0');
  assert.throws(() => registry.claimNode({ ...nodeInput, code: wrongCode, secret, now }), /invalid or expired/);
  assert.throws(() => registry.claimNode({ ...nodeInput, code, secret: randomBytes(32).toString('base64url'), now }),
    /invalid or expired/);
  for (const address of ['cam.local:65536', 'cam.local/path', 'cam.local@10.0.0.1', 'cam.local'.replace('local', 'invalid')]) {
    assert.throws(() => registry.claimNode({ ...nodeInput, code, address, now }), /local LAN address/);
  }
  const { node } = registry.claimNode({ ...nodeInput, code, address: '192.168.1.25', now: now + 1_999 });
  assert.equal(node.address, '192.168.1.25');
  assert.throws(() => registry.claimNode({ ...nodeInput, code, secret, now }), /invalid or expired/);
});

test('pairing and node authentication use timingSafeEqual on fixed-length SHA-256 digests', (t) => {
  const registry = new SpatialNodeRegistry(testPath(t));
  const { code, secret } = registry.startNodePairing({ now });
  const wrongCode = String((Number(code) + 1) % 1_000_000).padStart(6, '0');
  const crypto = createRequire(import.meta.url)('node:crypto') as typeof import('node:crypto');
  const compare = t.mock.method(crypto, 'timingSafeEqual');
  syncBuiltinESMExports();
  try {
    assert.throws(() => registry.claimNode({ ...nodeInput, code: wrongCode, secret, now }), /invalid or expired/);
    assert.equal(compare.mock.callCount(), 2);
    const { node, token } = registry.claimNode({ ...nodeInput, code, secret, now });
    assert.equal(compare.mock.callCount(), 4);
    assert.equal(registry.verifyNode(node.id, token), true);
    const wrongToken = (token[0] === 'A' ? 'B' : 'A') + token.slice(1);
    assert.equal(registry.verifyNode(node.id, wrongToken), false);
    assert.equal(compare.mock.callCount(), 6);
    assert.ok(compare.mock.calls.every(({ arguments: args }) =>
      args.every((arg) => Buffer.isBuffer(arg) && arg.length === 32)));
  } finally {
    compare.mock.restore();
    syncBuiltinESMExports();
  }
});

test('a failed pairing save can be retried, and registry reads refuse a symlink', (t) => {
  const path = testPath(t);
  const registry = new SpatialNodeRegistry(path);
  const pairing = registry.startNodePairing({ now });
  mkdirSync(dirname(path));
  mkdirSync(path);
  assert.throws(() => registry.claimNode({ ...nodeInput, ...pairing, now }));
  assert.deepEqual(registry.listNodes(now), []);
  rmSync(path, { recursive: true });
  registry.claimNode({ ...nodeInput, ...pairing, now });

  const target = join(dirname(path), 'saved.json');
  writeFileSync(target, readFileSync(path));
  rmSync(path);
  symlinkSync(target, path);
  assert.throws(() => new SpatialNodeRegistry(path), /could not read/);
});

test('bounded telemetry persists, emits only semantic data, and updates live status at exact thresholds', (t) => {
  const bus = new SpatialEventBus();
  const path = testPath(t);
  const registry = new SpatialNodeRegistry(path, bus);
  const pairing = registry.startNodePairing({ now });
  const { node } = registry.claimNode({ ...nodeInput, ...pairing, dataTier: 'live_media', now });
  const events: SpatialEvent[] = [];
  bus.subscribe((event) => { events.push(event); });

  assert.equal(registry.listNodes(now + 59_999)[0].status, 'online');
  assert.equal(registry.listNodes(now + 60_000)[0].status, 'stale');
  assert.equal(registry.listNodes(now + 299_999)[0].status, 'stale');
  assert.equal(registry.listNodes(now + 300_000)[0].status, 'offline');
  const seen = now + 310_000;
  const readings = { tempC: 21, humidityPct: 49, co2Ppm: 800, vocIndex: 25, breathingBpm: 22,
    presence: true, doorOpen: true, fallDetected: true, batteryPct: 42, buttonTap: true };
  const updated = registry.ingestTelemetry(node.id, readings, seen);
  assert.deepEqual(updated.telemetry, readings);
  assert.equal(updated.status, 'online');
  assert.equal(updated.lastSeenAt, new Date(seen).toISOString());
  assert.deepEqual(events.map((event) => [event.kind, event.payload]), [
    ['mmwave_breathing', { breathingBpm: 22 }],
    ['climate', { tempC: 21, humidityPct: 49, co2Ppm: 800, vocIndex: 25 }],
    ['mmwave_presence', { presence: true }],
    ['door_opened', { doorOpen: true }],
    ['fall_alert', { fallDetected: true }],
    ['button_tap', { buttonTap: true }],
  ]);
  for (const event of events) {
    assert.equal(event.dataTier, 'semantic_only');
    assert.equal(event.nodeId, node.id);
    assert.equal(event.room, node.room);
    assert.equal(event.recordedAt, updated.lastSeenAt);
  }
  const invalidReadings = [
    { tempC: Infinity }, { tempC: NaN }, { temperature: 21 }, { humidityPct: 101 }, { presence: 1 },
    { breathingBpm: -1 }, { doorOpen: [true] }, { secret: randomBytes(12).toString('hex') },
    Object.defineProperty({}, 'tempC', { enumerable: true, get() { assert.fail('Unexpected getter invocation'); } }),
    JSON.parse('{"__proto__":true}'),
  ];
  for (const invalid of invalidReadings) {
    assert.throws(() => registry.ingestTelemetry(node.id, invalid, seen + 1), /Telemetry/);
  }
  assert.throws(() => registry.ingestTelemetry('unknown', {}, seen), /Unknown spatial node/);
  registry.ingestTelemetry(node.id, { doorOpen: false, fallDetected: false }, seen - 1);
  assert.deepEqual(registry.listNodes(seen), [updated]);
  registry.ingestTelemetry(node.id, { doorOpen: true, fallDetected: true }, seen + 1);
  assert.equal(events.length, 6);
  registry.ingestTelemetry(node.id, { doorOpen: false, fallDetected: false }, seen + 2);
  registry.ingestTelemetry(node.id, { fallDetected: true }, seen + 3);
  assert.deepEqual(events.slice(6).map(({ kind }) => kind), ['door_closed', 'fall_alert']);

  updated.capabilities.length = 0;
  updated.telemetry!.tempC = 99;
  const [reopened] = new SpatialNodeRegistry(path).listNodes(seen + 3);
  assert.equal(reopened.telemetry?.tempC, 21);
  assert.deepEqual(reopened.capabilities, nodeInput.capabilities);
});

const doorEvent: SpatialEvent = {
  id: 'door', kind: 'door_opened', nodeId: 'sensor', room: 'Nursery', dataTier: 'semantic_only',
  summary: 'Door opened', payload: { doorOpen: true }, recordedAt: new Date(now).toISOString(),
};

test('the event bus keeps 100 isolated events and subscribers can unsubscribe', () => {
  const bus = new SpatialEventBus();
  const fail = () => { throw new Error('Subscriber failed'); };
  let calls = 0;
  const unsubscribe = bus.subscribe(fail);
  const unsubscribeCounter = bus.subscribe((event) => { calls++; event.payload.doorOpen = false; });
  for (let index = 0; index < 105; index++) bus.emit({ ...doorEvent, id: String(index) });
  assert.equal(calls, 105);
  unsubscribe();
  unsubscribeCounter();
  bus.emit({ ...doorEvent, id: '105' });
  assert.equal(calls, 105);
  assert.equal(bus.recent().length, 100);
  assert.equal(bus.recent().at(-1)?.id, '6');
  assert.deepEqual(bus.recent(2).map(({ id }) => id), ['105', '104']);
  assert.deepEqual(bus.recent(0), []);
  bus.recent(1)[0].payload.doorOpen = false;
  assert.equal(bus.recent(1)[0].payload.doorOpen, true);
});

const rule: AutomationRule = {
  id: 'notify', name: 'Door notification', enabled: true, triggerKind: 'door_opened', room: 'Nursery',
  cooldownSeconds: 5, action: { type: 'notify', message: 'Door opened' },
};

test('automation matches trigger, room, and enabled state and has independent cooldowns during concurrent evaluations', async () => {
  const messages: string[] = [];
  const engine = new AutomationRuleEngine([
    rule, { ...rule, id: 'pause', cooldownSeconds: 8, action: { type: 'pause_alerts', minutes: 1 } },
    { ...rule, id: 'soothe', cooldownSeconds: 10, action: { type: 'soothe', sound: 'Rain' } },
    { ...rule, id: 'disabled', enabled: false },
    { ...rule, id: 'other-room', room: 'Entry' },
    { ...rule, id: 'other-trigger', triggerKind: 'climate' },
  ], {
    notify: async (action) => { messages.push(action.message!); },
    pause_alerts: (action) => { assert.equal(action.minutes, 1); },
    soothe: (action) => { assert.equal(action.sound, 'Rain'); },
  });
  assert.deepEqual(await Promise.all([engine.evaluate(doorEvent, now), engine.evaluate(doorEvent, now)]),
    [['notify', 'pause', 'soothe'], []]);
  assert.deepEqual(await engine.evaluate(doorEvent, now + 4_999), []);
  assert.deepEqual(await engine.evaluate(doorEvent, now + 5_000), ['notify']);
  assert.deepEqual(await engine.evaluate(doorEvent, now + 8_000), ['pause']);
  assert.deepEqual(messages, ['Door opened', 'Door opened']);
});

test('webhooks post to loopback and pinned LAN hosts, reject non-LAN URLs, and reject redirects', { timeout: 5_000 }, async (t) => {
  const received: { host?: string; body: unknown }[] = [];
  const deniedHost = 'cam.local'.replace('local', 'invalid');
  const server = createServer(async (req, res) => {
    received.push({ host: req.headers.host, body: await json(req) });
    if (req.url === '/redirect') res.writeHead(302, { Location: 'http://' + deniedHost }).end();
    else res.writeHead(204).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const loopback = 'http://127.0.0.1:' + address.port;
  const lan = 'http://cam.local:' + address.port;
  let answers = [{ address: '127.0.0.1', family: 4 }];
  t.mock.method(dns, 'lookup', (hostname: string, options: dns.LookupAllOptions,
    callback: (err: null, results: dns.LookupAddress[]) => void) => {
    assert.equal(hostname, 'cam.local');
    assert.deepEqual(options, { all: true, family: 4 });
    queueMicrotask(() => callback(null, answers));
  });

  const webhook = (id: string, url: string) => ({ ...rule, id, action: { type: 'webhook' as const, url } });
  const engine = new AutomationRuleEngine([
    webhook('public', 'http://' + deniedHost),
    webhook('userinfo', 'http://' + 'fixture@127.0.0.1'),
    webhook('wrong-protocol', 'rtsp://127.0.0.1'),
    webhook('loopback', loopback), webhook('lan', lan),
  ]);
  assert.deepEqual(await engine.evaluate(doorEvent, now), ['loopback', 'lan']);
  assert.equal(received.length, 2);
  assert.ok(received.some(({ host }) => host === 'cam.local:' + address.port));
  assert.deepEqual(received[0].body, doorEvent);
  const mediaEvent: SpatialEvent = { ...doorEvent, dataTier: 'live_media', payload: { frame: Buffer.alloc(4) } };
  await engine.evaluate(mediaEvent, now + 5_000);
  const { summary: _summary, payload: _payload, ...metadata } = mediaEvent;
  assert.deepEqual(received[2].body, metadata);
  await assert.rejects(new AutomationRuleEngine([webhook('redirect', loopback + '/redirect')]).evaluate(doorEvent, now),
    /could not be delivered/);
  answers = [...answers, { address: deniedHost, family: 4 }];
  await assert.rejects(new AutomationRuleEngine([webhook('bad-dns', lan)]).evaluate(doorEvent, now), /could not be delivered/);
  assert.equal(received.length, 5);
});
