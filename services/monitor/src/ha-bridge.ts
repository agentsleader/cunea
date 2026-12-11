import { randomBytes } from 'node:crypto';
import dns from 'node:dns';
import { EventEmitter } from 'node:events';
import { connect as connectTcp, isIP } from 'node:net';
import type { LookupFunction, Socket } from 'node:net';
import { connect as connectTls } from 'node:tls';
import type { MonitorSnapshot } from '@cunea/shared';

interface BrokerOptions {
  brokerUrl: string;
  username?: string;
  password?: string;
}

export interface HomeAssistantBridgeOptions extends BrokerOptions {
  topicPrefix?: string;
  discoveryPrefix?: string;
  deviceName?: string;
  deviceId?: string;
}

function isLoopback(address: string): boolean {
  return address === '127.0.0.1' || address === '::1';
}

function isBrokerAddress(address: string): boolean {
  if (isLoopback(address)) return true;
  if (isIP(address) !== 4) return false;
  const [first, second] = address.split('.').map(Number);
  return first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168);
}

export function validateMqttBrokerUrl(input: string): URL {
  const error = () => new Error('MQTT broker URL must use mqtt:// or mqtts:// with a loopback, RFC1918, or .local host.');
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    // A URL parsing error can include the original input and its credentials.
    throw error();
  }
  if (!/^mqtts?:\/\//i.test(input) || /[\s\p{Cc}\\?#]/u.test(input) ||
      (url.pathname !== '' && url.pathname !== '/') || url.port === '0') throw error();

  const host = url.hostname.toLowerCase();
  const name = host.replace(/\.$/, '');
  const localName = name.length <= 253 && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+local$/.test(name);
  const authority = input.split('/')[2];
  const explicitIpv6Loopback = host === '[::1]' && authority.slice(authority.lastIndexOf('@') + 1).startsWith('[::1]');
  if (host !== 'localhost' && !explicitIpv6Loopback && !isBrokerAddress(host) && !localName) throw error();
  return url;
}

const lookupBroker: LookupFunction = (host, options, callback) => {
  // Check every result and give the socket those same addresses to prevent DNS rebinding.
  dns.lookup(host, { all: true }, (error, addresses) => {
    const allowed = host === 'localhost' ? isLoopback : isBrokerAddress;
    if (error || !addresses.length || addresses.some(({ address }) => !allowed(address))) {
      callback(new Error('MQTT broker hostname must resolve to local addresses.'), '');
      return;
    }
    if (options.all) callback(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  });
};

// In Unicode mode this pattern matches only unpaired surrogates.
const invalidMqttUtf8 = /[\0\uD800-\uDFFF]/u;

function lengthPrefixed(value: string, label: string, utf8 = true): Buffer {
  const length = Buffer.byteLength(value);
  if (length > 0xffff || (utf8 && invalidMqttUtf8.test(value))) {
    throw new Error(`Invalid MQTT ${label}.`);
  }
  const encoded = Buffer.alloc(2 + length);
  encoded.writeUInt16BE(length);
  encoded.write(value, 2);
  return encoded;
}

function validateTopic(topic: string): void {
  if (!topic || /[+#]/.test(topic) || invalidMqttUtf8.test(topic) || Buffer.byteLength(topic) > 0xffff) {
    throw new Error('Invalid MQTT topic.');
  }
}

function packet(header: number, parts: Buffer[]): Buffer {
  let remaining = parts.reduce((sum, part) => sum + part.length, 0);
  if (remaining > 268_435_455) throw new Error('MQTT packet is too large.');
  const fixedHeader = [header];
  do {
    const digit = remaining % 128;
    remaining = Math.floor(remaining / 128);
    fixedHeader.push(digit | (remaining > 0 ? 0x80 : 0));
  } while (remaining > 0);
  return Buffer.concat([Buffer.from(fixedHeader), ...parts]);
}

function publishPacket(topic: string, payload: string, retain: boolean): Buffer {
  validateTopic(topic);
  return packet(retain ? 0x31 : 0x30, [lengthPrefixed(topic, 'topic'), Buffer.from(payload)]);
}

interface MinimalMqttOptions extends BrokerOptions {
  availabilityTopic: string;
  clientId?: string;
  keepAliveSeconds?: number;
}

const PINGREQ = Buffer.from([0xc0, 0]);
const DISCONNECT = Buffer.from([0xe0, 0]);
const FIRST_RETRY_MS = 250;
const MAX_RETRY_MS = 30_000;
const CONNECT_TIMEOUT_MS = 10_000;

/** A publisher-only MQTT 3.1.1 connection. Listen for `error` to report a failed attempt. */
export class MinimalMqttClient extends EventEmitter<{ connect: []; error: [Error] }> {
  readonly #host: string;
  readonly #port: number;
  readonly #secure: boolean;
  readonly #keepAlive: number;
  readonly #connectPacket: Buffer;
  readonly #offlinePacket: Buffer;
  #socket?: Socket;
  #retry?: NodeJS.Timeout;
  #retryMs = FIRST_RETRY_MS;
  #connected = false;
  #closed = false;
  #closing?: Promise<void>;

  constructor(options: MinimalMqttOptions) {
    super();
    const url = validateMqttBrokerUrl(options.brokerUrl);
    this.#host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    this.#secure = url.protocol === 'mqtts:';
    this.#port = Number(url.port || (this.#secure ? 8883 : 1883));
    this.#keepAlive = options.keepAliveSeconds ?? 30;
    if (!Number.isInteger(this.#keepAlive) || this.#keepAlive < 1 || this.#keepAlive > 0xffff) {
      throw new Error('Invalid MQTT keepalive.');
    }
    validateTopic(options.availabilityTopic);

    let username: string | undefined;
    let password: string | undefined;
    try {
      username = options.username ?? (url.username ? decodeURIComponent(url.username) : undefined);
      password = options.password ?? (url.password ? decodeURIComponent(url.password) : undefined);
    } catch {
      throw new Error('Invalid MQTT credentials.');
    }
    if (password !== undefined && username === undefined) throw new Error('MQTT password requires a username.');

    const clientId = options.clientId ?? 'monitor' + randomBytes(8).toString('hex');
    if (!clientId) throw new Error('Invalid MQTT client ID.');
    // Clean session and a retained QoS 0 will. Passwords and will messages are binary fields.
    const flags = 0x26 | (username !== undefined ? 0x80 : 0) | (password !== undefined ? 0x40 : 0);
    this.#connectPacket = packet(0x10, [
      lengthPrefixed('MQTT', 'protocol'),
      Buffer.from([4, flags, this.#keepAlive >> 8, this.#keepAlive & 0xff]),
      lengthPrefixed(clientId, 'client ID'),
      lengthPrefixed(options.availabilityTopic, 'will topic'),
      lengthPrefixed('offline', 'will message', false),
      ...(username === undefined ? [] : [lengthPrefixed(username, 'username')]),
      ...(password === undefined ? [] : [lengthPrefixed(password, 'password', false)]),
    ]);
    this.#offlinePacket = publishPacket(options.availabilityTopic, 'offline', true);
  }

  /** Start connecting. `connect` is emitted after each successful CONNACK. */
  connect(): void {
    if (this.#closed || this.#socket || this.#retry) return;
    const endpoint = { host: this.#host, port: this.#port, lookup: lookupBroker, autoSelectFamily: true };
    const socket = this.#secure
      ? connectTls({ ...endpoint, rejectUnauthorized: true, ...(!isIP(this.#host) && { servername: this.#host }) })
      : connectTcp(endpoint);
    this.#socket = socket;
    let buffered: Buffer = Buffer.alloc(0);
    let waitingForPing = false;
    let keepAlive: NodeJS.Timeout | undefined;

    const fail = (message: string) => {
      if (this.#closed || socket.destroyed) return;
      this.#connected = false;
      socket.destroy();
      if (this.listenerCount('error')) this.emit('error', new Error(message));
    };
    const deadline = setTimeout(() => fail('MQTT broker connection timed out.'), CONNECT_TIMEOUT_MS).unref();
    socket.once(this.#secure ? 'secureConnect' : 'connect', () => socket.write(this.#connectPacket));
    socket.on('error', () => {
      // Node can deliver the socket error after it has already marked the socket destroyed.
      this.#connected = false;
      if (!this.#closed && this.listenerCount('error')) this.emit('error', new Error('MQTT broker connection failed.'));
    });
    socket.on('close', () => {
      clearTimeout(deadline);
      clearInterval(keepAlive);
      this.#socket = undefined;
      this.#connected = false;
      if (this.#closed) return;
      this.#retry = setTimeout(() => {
        this.#retry = undefined;
        this.connect();
      }, this.#retryMs).unref();
      this.#retryMs = Math.min(this.#retryMs * 2, MAX_RETRY_MS);
    });
    socket.on('data', (chunk: Buffer) => {
      if (this.#closed || socket.destroyed) return;
      buffered = buffered.length ? Buffer.concat([buffered, chunk]) : chunk;
      // The only broker packets this publisher expects are CONNACK and PINGRESP.
      // Both have a fixed size and a single remaining-length byte.
      while (buffered.length >= 2) {
        if (!this.#connected) {
          if (buffered[0] !== 0x20 || buffered[1] !== 2) return fail('Invalid MQTT CONNACK.');
          if (buffered.length < 4) return;
          const code = buffered[3];
          if (buffered[2] !== 0 || code > 5) return fail('Invalid MQTT CONNACK.');
          if (code !== 0) return fail(`MQTT broker rejected the connection (CONNACK ${code}).`);
          buffered = buffered.subarray(4);
          clearTimeout(deadline);
          this.#connected = true;
          keepAlive = setInterval(() => {
            if (waitingForPing) return fail('MQTT broker did not respond to keepalive.');
            waitingForPing = true;
            socket.write(PINGREQ);
          }, this.#keepAlive * 500).unref();
          this.emit('connect');
          if (this.#closed || socket.destroyed) return;
        } else {
          if (buffered[0] !== 0xd0 || buffered[1] !== 0 || !waitingForPing) {
            return fail('Unexpected MQTT broker packet.');
          }
          buffered = buffered.subarray(2);
          waitingForPing = false;
          this.#retryMs = FIRST_RETRY_MS;
        }
      }
      // A partial packet should only keep its few unprocessed bytes alive.
      buffered = Buffer.from(buffered);
    });
  }

  /** Returns whether the packet was queued on the current connection. */
  publish(topic: string, payload: string, retain = false): boolean {
    const socket = this.#socket;
    if (!socket || this.#closed || socket.destroyed || !this.#connected) return false;
    socket.write(publishPacket(topic, payload, retain));
    return true;
  }

  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#closed = true;
    clearTimeout(this.#retry);
    const socket = this.#socket;
    this.#closing = new Promise((resolve) => {
      if (!socket || socket.destroyed) return resolve();
      const deadline = setTimeout(() => socket.destroy(), 1_000).unref();
      socket.once('close', () => {
        clearTimeout(deadline);
        resolve();
      });
      if (this.#connected) socket.end(Buffer.concat([this.#offlinePacket, DISCONNECT]));
      else socket.destroy();
    });
    return this.#closing;
  }
}

const entities = {
  position: { name: 'Position', device_class: 'enum', options: ['Back', 'Side', 'Tummy', "Can't tell"] },
  status: { name: 'Monitor status', device_class: 'enum', options: ['online', 'offline', 'paused'] },
  temperature: { name: 'Temperature', device_class: 'temperature', unit_of_measurement: '°C', state_class: 'measurement' },
  humidity: { name: 'Humidity', device_class: 'humidity', unit_of_measurement: '%', state_class: 'measurement' },
  breathing_bpm: { name: 'Breathing rate (wellness estimate)', unit_of_measurement: 'breaths/min', state_class: 'measurement' },
  sound_db: { name: 'Sound level', unit_of_measurement: 'dBFS', state_class: 'measurement' },
  tummy_alert: { name: 'Tummy alert', device_class: 'safety', payload_on: 'ON', payload_off: 'OFF' },
  sound_alert: { name: 'Sound alert', device_class: 'sound', payload_on: 'ON', payload_off: 'OFF' },
  camera_online: { name: 'Camera online', device_class: 'connectivity', payload_on: 'ON', payload_off: 'OFF' },
};

type Entity = keyof typeof entities;
type DiscoveryOptions = Required<Pick<HomeAssistantBridgeOptions, 'deviceId' | 'deviceName' | 'topicPrefix' | 'discoveryPrefix'>>;

export function buildDiscoveryMessages({ deviceId, deviceName, topicPrefix, discoveryPrefix }: DiscoveryOptions) {
  if (!/^[a-zA-Z0-9_-]+$/.test(deviceId)) throw new Error('Invalid Home Assistant MQTT device ID.');
  validateTopic(topicPrefix);
  validateTopic(discoveryPrefix);
  return Object.entries(entities).map(([entity, config]) => {
    const component = 'payload_on' in config ? 'binary_sensor' : 'sensor';
    const topic = `${discoveryPrefix}/${component}/${deviceId}/${entity}/config`;
    const stateTopic = `${topicPrefix}/${entity}`;
    validateTopic(topic);
    validateTopic(stateTopic);
    return {
      topic,
      payload: JSON.stringify({
        ...config,
        unique_id: `${deviceId}_${entity}`,
        state_topic: stateTopic,
        availability_topic: `${topicPrefix}/availability`,
        device: { identifiers: [deviceId], name: deviceName },
      }),
      retain: true as const,
    };
  });
}

export type HomeAssistantSnapshot = Pick<MonitorSnapshot,
  'status' | 'reading' | 'audio' | 'breathing' | 'breathingEnabled' | 'events' | 'alertsDismissedAt'> & {
  nursery?: Pick<NonNullable<MonitorSnapshot['nursery']>, 'climate' | 'breathing' | 'breathingEnabled'>;
};

function numericState(value: number | null | undefined): string {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : 'None';
}

function binaryState(active: boolean): string {
  return active ? 'ON' : 'OFF';
}

function snapshotStates(snapshot: HomeAssistantSnapshot): Record<Entity, string> {
  const online = snapshot.status === 'online';
  const position = online ? snapshot.reading?.position : undefined;
  const climate = snapshot.nursery?.climate;
  const breathing = snapshot.nursery?.breathing ?? snapshot.breathing;
  const breathingEnabled = snapshot.nursery?.breathingEnabled ?? snapshot.breathingEnabled;
  const audio = online && snapshot.audio?.enabled ? snapshot.audio : undefined;
  const activeAlerts = online ? snapshot.events.filter(({ detectedAt }) =>
    !snapshot.alertsDismissedAt || detectedAt > snapshot.alertsDismissedAt) : [];

  return {
    position: !position || position === 'Can’t tell' ? "Can't tell" : position,
    status: online || snapshot.status === 'paused' ? snapshot.status : 'offline',
    temperature: numericState(climate?.stale ? undefined : climate?.tempC),
    humidity: numericState(climate?.stale ? undefined : climate?.humidityPct),
    breathing_bpm: numericState(online && breathingEnabled !== false && breathing?.state === 'steady'
      ? breathing.breathsPerMinute : undefined),
    sound_db: numericState(audio?.db),
    tummy_alert: binaryState(activeAlerts.some(({ kind }) => kind === undefined || kind === 'roll')),
    sound_alert: binaryState(activeAlerts.some(({ kind }) => kind === 'sound')),
    camera_online: binaryState(online),
  };
}

export class HomeAssistantBridge extends EventEmitter<{ error: [Error] }> {
  readonly #client: MinimalMqttClient;
  readonly #topicPrefix: string;
  readonly #published = new Map<string, string>();
  #states?: Record<Entity, string>;

  constructor(options: HomeAssistantBridgeOptions) {
    super();
    const deviceId = options.deviceId ?? 'nursery-monitor';
    this.#topicPrefix = options.topicPrefix ?? `monitor/${deviceId}`;
    const configs = buildDiscoveryMessages({
      deviceId, deviceName: options.deviceName ?? 'Nursery Monitor', topicPrefix: this.#topicPrefix,
      discoveryPrefix: options.discoveryPrefix ?? 'homeassistant',
    });
    const availabilityTopic = `${this.#topicPrefix}/availability`;
    this.#client = new MinimalMqttClient({ ...options, availabilityTopic });
    this.#client.on('error', (error) => {
      if (this.listenerCount('error')) this.emit('error', error);
    });
    this.#client.on('connect', () => {
      this.#published.clear();
      for (const { topic, payload, retain } of configs) this.#client.publish(topic, payload, retain);
      this.#publishStates();
      this.#client.publish(availabilityTopic, 'online', true);
    });
  }

  connect(): void {
    this.#client.connect();
  }

  /** Retain the latest state locally so it can be sent after reconnecting. */
  publishSnapshot(snapshot: HomeAssistantSnapshot): void {
    this.#states = snapshotStates(snapshot);
    this.#publishStates();
  }

  #publishStates(): void {
    if (!this.#states) return;
    for (const [entity, payload] of Object.entries(this.#states)) {
      if (this.#published.get(entity) === payload) continue;
      if (this.#client.publish(`${this.#topicPrefix}/${entity}`, payload, true)) this.#published.set(entity, payload);
    }
  }

  close(): Promise<void> {
    return this.#client.close();
  }
}
