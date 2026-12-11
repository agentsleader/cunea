import assert from 'node:assert/strict';
import dns from 'node:dns';
import { on, once } from 'node:events';
import { createServer } from 'node:net';
import type { Socket } from 'node:net';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { buildDiscoveryMessages, HomeAssistantBridge, MinimalMqttClient, validateMqttBrokerUrl } from '../src/ha-bridge.ts';
import type { HomeAssistantSnapshot } from '../src/ha-bridge.ts';

const loopback = '127.0.0.1';
const user = ['demo', 'operator'].join('-');
const pass = ['demo', 'páss@word'].join('-');
const accepted = Buffer.from([0x20, 2, 0, 0]);
const topicPrefix = 'house/nursery';
const availabilityTopic = `${topicPrefix}/availability`;
const discovery = { deviceId: 'nursery-1', deviceName: 'Nursery', topicPrefix, discoveryPrefix: 'homeassistant' };

async function mockBroker(t: TestContext) {
  const server = createServer();
  const sockets = new Set<Socket>();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  const connections = on(server, 'connection');
  server.listen(0, loopback);
  await once(server, 'listening');
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await connections.return?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    url: `mqtt://${loopback}:${address.port}`,
    port: address.port,
    async accept() {
      const connection = await connections.next();
      assert.ok(!connection.done);
      const socket: Socket = connection.value[0];
      return { socket, packets: readPackets(socket) };
    },
  };
}

interface Packet {
  header: number;
  lengthBytes: Buffer;
  body: Buffer;
}

function unpack(buffer: Buffer): Packet | undefined {
  let length = 0;
  for (let index = 1; index <= 4 && index < buffer.length; index++) {
    const digit = buffer[index];
    length += (digit & 0x7f) * 128 ** (index - 1);
    if (digit < 128) {
      const end = index + 1 + length;
      if (buffer.length < end) return;
      return { header: buffer[0], lengthBytes: buffer.subarray(1, index + 1), body: buffer.subarray(index + 1, end) };
    }
  }
  assert.ok(buffer.length < 5, 'Invalid MQTT remaining length');
}

async function* readPackets(socket: Socket): AsyncGenerator<Packet> {
  let buffer: Buffer = Buffer.alloc(0);
  for await (const chunk of socket) {
    buffer = Buffer.concat([buffer, chunk]);
    let packet: Packet | undefined;
    while ((packet = unpack(buffer))) {
      buffer = buffer.subarray(1 + packet.lengthBytes.length + packet.body.length);
      yield packet;
    }
  }
  assert.equal(buffer.length, 0, 'Partial MQTT packet on close');
}

async function nextPacket(packets: AsyncGenerator<Packet>): Promise<Packet> {
  const result = await packets.next();
  assert.ok(!result.done, 'Expected another MQTT packet');
  return result.value;
}

function readFields(body: Buffer, offset: number): string[] {
  const fields = [];
  while (offset < body.length) {
    const length = body.readUInt16BE(offset);
    offset += 2;
    assert.ok(offset + length <= body.length);
    fields.push(body.toString('utf8', offset, offset + length));
    offset += length;
  }
  return fields;
}

function readPublish(packet: Packet) {
  assert.ok(packet.header === 0x30 || packet.header === 0x31, 'Expected a QoS 0 PUBLISH');
  const payloadOffset = 2 + packet.body.readUInt16BE(0);
  return {
    topic: packet.body.toString('utf8', 2, payloadOffset),
    payload: packet.body.toString('utf8', payloadOffset),
    retain: packet.header === 0x31,
  };
}

async function expectDisconnect(packets: AsyncGenerator<Packet>) {
  assert.deepEqual(readPublish(await nextPacket(packets)), { topic: availabilityTopic, payload: 'offline', retain: true });
  const disconnect = await nextPacket(packets);
  assert.equal(disconnect.header, 0xe0);
  assert.deepEqual(disconnect.lengthBytes, Buffer.from([0]));
  assert.equal(disconnect.body.length, 0);
  assert.equal((await packets.next()).done, true);
}

test('only accepts explicit loopback, RFC1918, and .local MQTT broker URLs without leaking input', () => {
  for (const url of ['mqtt://127.0.0.1', 'mqtts://localhost:8883', 'mqtt://[::1]', 'mqtt://192.168.1.20', 'mqtt://nursery.local.']) {
    assert.doesNotThrow(() => validateMqttBrokerUrl(url));
  }
  for (const url of [
    'mqtt://broker.example.com', 'http://127.0.0.1', 'mqtt://[0:0:0:0:0:0:0:1]',
    'mqtt://127.0.0.1:0', 'mqtt://nr.local.example.com', 'mqtt://127.0.0.1/path', 'mqtt://127.0.0.1?query',
    `mqtt://${user}:${encodeURIComponent(pass)}@broker.example.com`,
    `mqtt://${user}:${encodeURIComponent(pass)}@[`,
  ]) {
    assert.throws(() => validateMqttBrokerUrl(url), (error: Error) => {
      assert.match(error.message, /^MQTT broker URL must use/);
      assert.ok(!error.message.includes(user));
      assert.ok(!error.message.includes(pass));
      assert.ok(!error.message.includes(encodeURIComponent(pass)));
      assert.equal(error.cause, undefined);
      return true;
    });
  }
});

test('uses only the vetted .local DNS addresses and rejects non-loopback localhost results', { timeout: 3_000 }, async (t) => {
  const broker = await mockBroker(t);
  const lookup = t.mock.method(dns, 'lookup', (hostname: string, options: dns.LookupAllOptions,
    callback: (error: null, addresses: dns.LookupAddress[]) => void) => {
    assert.equal(options.all, true);
    const addresses = hostname === 'localhost' ? [loopback, '192.168.1.20'] : [loopback];
    queueMicrotask(() => callback(null, addresses.map((address) => ({ address, family: 4 }))));
  });
  const refused = new MinimalMqttClient({ brokerUrl: `mqtt://localhost:${broker.port}`, availabilityTopic });
  t.after(() => refused.close());
  const failed = once(refused, 'error');
  refused.connect();
  assert.equal((await failed)[0].message, 'MQTT broker connection failed.');
  await refused.close();

  const client = new MinimalMqttClient({ brokerUrl: `mqtt://nursery.local:${broker.port}`, availabilityTopic });
  t.after(() => client.close());
  client.connect();
  const { socket, packets } = await broker.accept();
  assert.equal((await nextPacket(packets)).header, 0x10);
  assert.deepEqual(lookup.mock.calls.map(({ arguments: args }) => args[0]), ['localhost', 'nursery.local']);
  const connected = once(client, 'connect');
  socket.write(accepted);
  await connected;
  const closed = client.close();
  await expectDisconnect(packets);
  await closed;
});

test('encodes MQTT 3.1.1 CONNECT, UTF-8 QoS 0 PUBLISH, and a retained will', { timeout: 3_000 }, async (t) => {
  const broker = await mockBroker(t);
  const client = new MinimalMqttClient({
    brokerUrl: broker.url, clientId: 'mock-monitor', username: user, password: pass, availabilityTopic,
  });
  t.after(() => client.close());
  const connected = once(client, 'connect');
  client.connect();
  const { socket, packets } = await broker.accept();
  const packet = await nextPacket(packets);
  assert.equal(packet.header, 0x10);
  assert.deepEqual(packet.body.subarray(0, 10), Buffer.from([0, 4, 77, 81, 84, 84, 4, 0xe6, 0, 30]));
  assert.deepEqual(readFields(packet.body, 10), ['mock-monitor', availabilityTopic, 'offline', user, pass]);
  assert.equal(client.publish('ignored', 'before CONNACK'), false);
  socket.write(accepted.subarray(0, 2));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(client.publish('ignored', 'partial CONNACK'), false);
  socket.write(accepted.subarray(2));
  await connected;

  const topic = `${topicPrefix}/température`;
  const payload = JSON.stringify({ unit: '°C', description: 'measurement '.repeat(20) });
  assert.equal(client.publish(topic, payload, true), true);
  const retained = await nextPacket(packets);
  const length = 2 + Buffer.byteLength(topic) + Buffer.byteLength(payload);
  assert.ok(length > 127);
  assert.deepEqual(retained.lengthBytes, Buffer.from([(length % 128) | 128, Math.floor(length / 128)]));
  assert.deepEqual(readPublish(retained), { topic, payload, retain: true });
  client.publish(topic, '23');
  assert.deepEqual(readPublish(await nextPacket(packets)), { topic, payload: '23', retain: false });

  const closed = client.close();
  assert.equal(client.close(), closed);
  assert.equal(client.publish(topic, '24'), false);
  await expectDisconnect(packets);
  await closed;
});

test('reports CONNACK 5 without credentials and never publishes on a rejected session', { timeout: 3_000 }, async (t) => {
  const broker = await mockBroker(t);
  const url = new URL(broker.url);
  url.username = user;
  url.password = pass;
  const client = new MinimalMqttClient({ brokerUrl: url.href, availabilityTopic });
  t.after(() => client.close());
  const rejected = once(client, 'error');
  const unexpectedConnect = t.mock.fn();
  client.on('connect', unexpectedConnect);
  client.connect();
  const { socket, packets } = await broker.accept();
  assert.deepEqual(readFields((await nextPacket(packets)).body, 10).slice(-2), [user, pass]);
  socket.write(Buffer.from([0x20, 2, 0, 5]));
  assert.equal((await rejected)[0].message, 'MQTT broker rejected the connection (CONNACK 5).');
  assert.equal(client.publish(topicPrefix, 'data', true), false);
  assert.equal((await packets.next()).done, true);
  assert.equal(unexpectedConnect.mock.callCount(), 0);
  await client.close();
});

test('accepts PINGRESP, times out a missing response, and reconnects', { timeout: 5_000 }, async (t) => {
  const broker = await mockBroker(t);
  const client = new MinimalMqttClient({ brokerUrl: broker.url, availabilityTopic, keepAliveSeconds: 1 });
  t.after(() => client.close());
  client.connect();
  const first = await broker.accept();
  const connect = await nextPacket(first.packets);
  assert.equal(connect.body[7], 0x26);
  assert.equal(connect.body.readUInt16BE(8), 1);
  first.socket.write(accepted);

  for (let count = 0; count < 2; count++) {
    const ping = await nextPacket(first.packets);
    assert.deepEqual(ping, { header: 0xc0, lengthBytes: Buffer.from([0]), body: Buffer.alloc(0) });
    if (count === 0) first.socket.write(Buffer.from([0xd0, 0]));
  }
  const [error] = await once(client, 'error');
  assert.equal(error.message, 'MQTT broker did not respond to keepalive.');
  assert.equal((await first.packets.next()).done, true);
  const second = await broker.accept();
  assert.deepEqual(await nextPacket(second.packets), connect);
  const connected = once(client, 'connect');
  second.socket.write(accepted);
  await connected;
  const closed = client.close();
  await expectDisconnect(second.packets);
  await closed;
});

const online: HomeAssistantSnapshot = {
  status: 'online',
  reading: { position: 'Back', frameMs: 0 },
  audio: { enabled: true, level: 0.5, db: -30, loud: false },
  events: [],
  nursery: {
    climate: { tempC: 21, humidityPct: 45, comfort: 'ideal', stale: false, label: 'Comfortable', recordedAt: '2026-01-01' },
    breathing: {
      state: 'steady', breathsPerMinute: 32, confidence: 0.8, signalQuality: 'good',
      sampleCount: 120, windowSeconds: 30, updatedAt: '2026-01-01', wellnessOnly: true,
    },
  },
};
const expectedStates = {
  position: 'Back', status: 'online', temperature: '21', humidity: '45', breathing_bpm: '32', sound_db: '-30',
  tummy_alert: 'OFF', sound_alert: 'OFF', camera_online: 'ON',
};

async function expectStates(packets: AsyncGenerator<Packet>, states: Record<string, string>) {
  for (const [entity, payload] of Object.entries(states)) {
    assert.deepEqual(readPublish(await nextPacket(packets)), { topic: `${topicPrefix}/${entity}`, payload, retain: true });
  }
}

async function expectDiscovery(packets: AsyncGenerator<Packet>, states: Record<string, string>) {
  for (const config of buildDiscoveryMessages(discovery)) {
    const packet = await nextPacket(packets);
    assert.ok(packet.lengthBytes.length > 1);
    assert.deepEqual(readPublish(packet), config);
  }
  await expectStates(packets, states);
  assert.deepEqual(readPublish(await nextPacket(packets)), { topic: availabilityTopic, payload: 'online', retain: true });
}

test('builds Home Assistant discovery for six sensors and three binary sensors', () => {
  const messages = buildDiscoveryMessages(discovery);
  const entities = Object.keys(expectedStates);
  assert.deepEqual(messages.map(({ topic }) => topic), entities.map((entity, index) =>
    `homeassistant/${index < 6 ? 'sensor' : 'binary_sensor'}/nursery-1/${entity}/config`));
  const configs = Object.fromEntries(messages.map(({ payload, retain }, index) => {
    const config = JSON.parse(payload);
    assert.equal(retain, true);
    assert.deepEqual(config.device, { identifiers: ['nursery-1'], name: 'Nursery' });
    assert.equal(config.unique_id, `nursery-1_${entities[index]}`);
    assert.equal(config.state_topic, `${topicPrefix}/${entities[index]}`);
    assert.equal(config.availability_topic, availabilityTopic);
    return [entities[index], config];
  }));
  assert.deepEqual(configs.position.options, ['Back', 'Side', 'Tummy', "Can't tell"]);
  assert.deepEqual(configs.status.options, ['online', 'offline', 'paused']);
  assert.equal(configs.temperature.device_class, 'temperature');
  assert.equal(configs.temperature.unit_of_measurement, '°C');
  assert.equal(configs.humidity.device_class, 'humidity');
  assert.equal(configs.humidity.unit_of_measurement, '%');
  assert.match(configs.breathing_bpm.name, /wellness estimate/);
  assert.equal(configs.breathing_bpm.unit_of_measurement, 'breaths/min');
  assert.equal(configs.sound_db.unit_of_measurement, 'dBFS');
  for (const [entity, deviceClass] of Object.entries({ tummy_alert: 'safety', sound_alert: 'sound', camera_online: 'connectivity' })) {
    assert.equal(configs[entity].device_class, deviceClass);
    assert.equal(configs[entity].payload_on, 'ON');
    assert.equal(configs[entity].payload_off, 'OFF');
  }
  assert.match(buildDiscoveryMessages({ ...discovery, discoveryPrefix: 'custom' })[0].topic, /^custom\//);
});

test('publishes retained discovery and snapshots, then sends only changed fields', { timeout: 3_000 }, async (t) => {
  const broker = await mockBroker(t);
  const bridge = new HomeAssistantBridge({ ...discovery, brokerUrl: broker.url });
  t.after(() => bridge.close());
  bridge.publishSnapshot(online);
  bridge.connect();
  const { socket, packets } = await broker.accept();
  assert.equal((await nextPacket(packets)).header, 0x10);
  socket.write(accepted);
  await expectDiscovery(packets, expectedStates);

  bridge.publishSnapshot({ ...online, reading: { position: 'Back', frameMs: 500 } });
  const detectedAt = '2026-01-01T00:00:01.000Z';
  const event = { message: 'Example alert', source: 'model' as const, frameMs: 1000, detectedAt, elapsedMs: 1000 };
  const changed = {
    ...online,
    reading: { position: 'Tummy' as const, frameMs: 1000 },
    events: [{ id: 'roll', ...event }, { id: 'sound', kind: 'sound' as const, ...event }],
  };
  bridge.publishSnapshot(changed);
  await expectStates(packets, { position: 'Tummy', tummy_alert: 'ON', sound_alert: 'ON' });
  bridge.publishSnapshot({ ...changed, alertsDismissedAt: detectedAt });
  await expectStates(packets, { tummy_alert: 'OFF', sound_alert: 'OFF' });

  bridge.publishSnapshot({ ...online, status: 'paused', nursery: { climate: { ...online.nursery!.climate!, stale: true } } });
  await expectStates(packets, {
    position: "Can't tell", status: 'paused', temperature: 'None', humidity: 'None',
    breathing_bpm: 'None', sound_db: 'None', camera_online: 'OFF',
  });
  const closed = bridge.close();
  await expectDisconnect(packets);
  await closed;
});

test('replays discovery and only the latest snapshot after a dropped connection', { timeout: 3_000 }, async (t) => {
  const broker = await mockBroker(t);
  const bridge = new HomeAssistantBridge({ ...discovery, brokerUrl: broker.url });
  t.after(() => bridge.close());
  bridge.publishSnapshot(online);
  bridge.connect();
  const first = await broker.accept();
  await nextPacket(first.packets);
  first.socket.write(accepted);
  await expectDiscovery(first.packets, expectedStates);
  first.socket.destroy();

  const second = await broker.accept();
  await nextPacket(second.packets);
  bridge.publishSnapshot({ ...online, status: 'connecting' });
  bridge.publishSnapshot({ ...online, reading: { position: 'Side', frameMs: 500 } });
  second.socket.write(accepted);
  await expectDiscovery(second.packets, { ...expectedStates, position: 'Side' });

  const closed = bridge.close();
  await expectDisconnect(second.packets);
  await closed;
});
