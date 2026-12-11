import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import type { Agent as HttpAgent, ClientRequest, IncomingMessage, RequestOptions } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIPv4 } from 'node:net';
import type {
  CameraAuthMode, CameraDayNightConfig, CameraInterfaceName, CameraNetworkConfig,
  CameraNetworkPatch, CameraNetworkSaved, CameraScheme, CameraStatus, CameraWifiNetwork,
} from '@cunea/shared';
import { createKeepAliveHttpAgent } from './http-agent.ts';
import { ThinginoControlsClient } from './thingino-controls.ts';
import type { ThinginoControlsRequest } from './thingino-controls.ts';
import { createPinnedTlsOptions } from './tls-pin.ts';
import type { CameraCertPins } from './tls-pin.ts';

const NETWORK = '/x/json-config-network.cgi';
const LOGIN = '/x/login.cgi';
const LOGOUT = '/x/logout.cgi';
const API_KEY = '/x/api-key.cgi';
const BUTTON_PAIR = '/x/cunea-pair.cgi';
const DAY_NIGHT = '/x/json-config-daynight.cgi';
const RAPTOR_CONFIG = '/x/agent.cgi/api/v1/config';
const RAPTOR_HEARTBEAT = '/x/agent.cgi/api/v1/runtime/heartbeat';
const IMP_CONTROL = '/x/json-imp.cgi';
const WIFI_SCAN = '/x/wifi-scan.cgi';
const REBOOT = '/x/reboot.cgi';
const interfaceNames: CameraInterfaceName[] = ['eth0', 'wlan0', 'usb0'];
const hostnamePattern = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

export class ThinginoError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function authError() {
  return new ThinginoError(401, 'Thingino rejected the credentials. Check the root password or API key.');
}

function lockedError() {
  return new ThinginoError(401, 'Connect to Thingino first.');
}

function invalidResponse() {
  return new ThinginoError(502, 'Thingino returned an unexpected response.');
}

export function isThinginoApiKey(value: unknown): value is string {
  return typeof value === 'string' && value.length === 64 && !/[^a-f0-9]/i.test(value);
}

function isLanIp(host: string) {
  if (!isIPv4(host)) return false;
  const [first, second] = host.split('.').map(Number);
  return first === 10 || (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) || (first === 169 && second === 254);
}

export function validateCameraHost(value: string) {
  const host = value.toLowerCase().replace(/\.$/, '');
  if (isLanIp(value) || (host.length <= 253 && hostnamePattern.test(host) && host.endsWith('.local'))) return host;
  throw new ThinginoError(400, 'Camera host must be a private or link-local IPv4 address or a .local hostname.');
}

type CameraLookup = (host: string) => Promise<string[]>;
const lookupIPv4: CameraLookup = async (host) =>
  (await lookup(host, { family: 4, all: true })).map(({ address }) => address);

export async function resolveCameraAddress(value: string, resolve: CameraLookup = lookupIPv4) {
  const host = validateCameraHost(value);
  if (isLanIp(host)) return host;
  const addresses = await resolve(host).catch(() => []);
  if (!addresses.length || !addresses.every(isLanIp)) {
    throw new ThinginoError(502, 'Could not resolve a local address for this camera.');
  }
  return addresses[0];
}

type Guard<T> = (value: unknown) => value is T;
type Shape<T> = { [Key in keyof T]-?: Guard<NonNullable<T[Key]>> };
type ReadMode = 'complete' | 'read' | 'patch';

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readFields<T extends object>(value: unknown, shape: Shape<T>, mode: ReadMode = 'complete'): T {
  const fail = () => mode === 'patch'
    ? new ThinginoError(400, 'Check the camera setting names and values.')
    : invalidResponse();

  if (!isObject(value)) throw fail();
  if (mode === 'patch' && Object.keys(value).some((key) => !Object.hasOwn(shape, key))) throw fail();
  const output: Record<string, unknown> = {};
  for (const [key, guard] of Object.entries<Guard<unknown>>(shape)) {
    if (!Object.hasOwn(value, key) && mode !== 'complete') continue;
    if (!guard(value[key])) throw fail();
    output[key] = value[key];
  }
  return output as T;
}

const string: Guard<string> = (value): value is string => typeof value === 'string';
const boolean: Guard<boolean> = (value): value is boolean => typeof value === 'boolean';
const number: Guard<number> = (value): value is number => typeof value === 'number' && Number.isFinite(value);
const integer: Guard<number> = (value): value is number => number(value) && Number.isSafeInteger(value);
const percent: Guard<number> = (value): value is number => integer(value) && value >= 0 && value <= 100;
const mode: Guard<'' | 'day' | 'night'> = (value): value is '' | 'day' | 'night' =>
  value === '' || value === 'day' || value === 'night';
const scheduleMode: Guard<'keep' | 'day' | 'night'> = (value): value is 'keep' | 'day' | 'night' =>
  value === 'keep' || value === 'day' || value === 'night';
const time: Guard<string> = (value): value is string =>
  string(value) && (value === '' || /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value));
const ssid: Guard<string> = (value): value is string =>
  string(value) && !/[\u0000-\u001f\u007f]/.test(value) && Buffer.byteLength(value.trim()) <= 32;
const wifiPassword: Guard<string> = (value): value is string =>
  string(value) && !/[\u0000-\u001f\u007f]/.test(value) &&
  (value === '' || /^[a-f0-9]{64}$/i.test(value.trim()) ||
    (Buffer.byteLength(value.trim()) >= 8 && Buffer.byteLength(value.trim()) <= 63));
const newHostname: Guard<string> = (value): value is string =>
  string(value) && value.trim().length <= 253 && hostnamePattern.test(value.trim());

const dnsFields = { primary: string, secondary: string };
const wifiApFields = { enabled: boolean };
const netwatchFields = { enabled: boolean, target: string, fail_count: integer, interval: integer };
const interfaceFields = {
  enabled: boolean, dhcp: boolean, ipv6: boolean,
  address: string, netmask: string, gateway: string, broadcast: string, mac: string,
};

function mapInterfaces<T>(entries: Record<string, unknown>, read: (value: unknown) => T) {
  return Object.fromEntries(interfaceNames.map((name) => [name, read(entries[name])])) as Record<CameraInterfaceName, T>;
}

function networkConfig(value: unknown): CameraNetworkConfig {
  const data = readFields(value, {
    hostname: string, dns: isObject, wifi: isObject, wifi_ap: isObject, netwatch: isObject, interfaces: isObject,
  });
  return {
    hostname: data.hostname,
    dns: readFields(data.dns, dnsFields),
    wifi: readFields(data.wifi, { ssid: string, bssid: string, password_set: boolean }),
    wifi_ap: readFields(data.wifi_ap, wifiApFields),
    netwatch: readFields(data.netwatch, { ...netwatchFields, default_target: string }),
    interfaces: mapInterfaces(data.interfaces, (entry) => readFields(entry, { ...interfaceFields, link_up: boolean })),
  };
}

function networkPatch(value: unknown): CameraNetworkPatch {
  const data = readFields(value, {
    hostname: newHostname, dns: isObject, wifi: isObject, wifi_ap: isObject, netwatch: isObject, interfaces: isObject,
  }, 'patch');
  if (!Object.keys(data).length) throw new ThinginoError(400, 'Enter at least one network change.');
  const interfaces = data.interfaces && readFields(data.interfaces, { eth0: isObject, wlan0: isObject, usb0: isObject }, 'patch');
  return {
    hostname: data.hostname?.trim(),
    dns: data.dns && readFields(data.dns, dnsFields, 'patch'),
    wifi: data.wifi && readFields(data.wifi, { ssid, bssid: string, password: wifiPassword }, 'patch'),
    wifi_ap: data.wifi_ap && readFields(data.wifi_ap, wifiApFields, 'patch'),
    netwatch: data.netwatch && readFields(data.netwatch, netwatchFields, 'patch'),
    interfaces: interfaces && mapInterfaces(interfaces, (entry) =>
      entry === undefined ? undefined : readFields(entry, interfaceFields, 'patch')),
  };
}

function dayNightConfig(value: unknown, readMode: 'read' | 'patch'): CameraDayNightConfig {
  const data = readFields(value, {
    enabled: boolean, initial_mode: mode, force_mode: mode, night_threshold: percent, day_threshold: percent,
    controls: isObject, schedule: isObject,
  }, readMode);
  const { controls, schedule, ...settings } = data;
  return {
    ...settings,
    ...(controls && { controls: readFields(controls, {
      color: boolean, ircut: boolean, ir850: boolean, ir940: boolean, white: boolean,
    }, readMode) }),
    ...(schedule && { schedule: readFields(schedule, {
      enabled: boolean, start_at: time, stop_at: time, outside: scheduleMode,
    }, readMode) }),
  };
}

function containsPatch(value: unknown, patch: object): boolean {
  return isObject(value) && Object.entries(patch).every(([key, entry]) =>
    isObject(entry) ? containsPatch(value[key], entry) : value[key] === entry);
}

type Credential = { mode: CameraAuthMode; secret: string };

function readCredential(value: unknown): Credential {
  if (isObject(value) && Object.keys(value).length === 1) {
    if (string(value.password) && value.password.length <= 1024 && value.password && !/[\u0000\r\n]/.test(value.password)) {
      return { mode: 'password', secret: value.password };
    }
    if (string(value.apiKey) && /^[!-~]{1,1024}$/.test(value.apiKey)) return { mode: 'apiKey', secret: value.apiKey };
  }
  throw new ThinginoError(400, 'Enter a root password or an API key.');
}

interface Authentication extends Credential {
  verified?: boolean;
  verification?: Promise<void>;
  session?: Promise<string>;
}

interface CameraResponse {
  status: number;
  headers: IncomingMessage['headers'];
  body: string;
}

type CameraRequest = (options: RequestOptions, callback: (response: IncomingMessage) => void) => ClientRequest;

interface ThinginoOptions {
  host: string;
  scheme?: string;
  credentials?: unknown;
  lookup?: CameraLookup;
  request?: CameraRequest;
  pins?: CameraCertPins;
}

function jsonPost(body: object): RequestInit {
  return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

function isAuthChallenge(response: CameraResponse) {
  return response.status === 401 || response.status === 302;
}

function isMissingButtonCgi(response: CameraResponse) {
  // Some Thingino builds route missing URLs through legacy-url-recovery.cgi.
  return response.status === 404 || (response.status === 200 &&
    response.headers['content-type']?.startsWith('text/html') && response.body.includes('window.location.replace("/")'));
}

const isMissingDayNightCgi = isMissingButtonCgi;

function json(response: CameraResponse) {
  let data: unknown;
  try { data = JSON.parse(response.body); } catch { throw invalidResponse(); }
  if (!isObject(data)) throw invalidResponse();
  return data;
}

const validationMessages = new Map([
  ['missing_wifi_pass', 'Enter the Wi-Fi password for the selected network.'],
  ['invalid_wifi_pass', 'Use a Wi-Fi password of 8 to 63 characters or a 64-digit hex key.'],
  ['stale_psk', 'Enter the Wi-Fi password for the selected network.'],
  ['missing_wifi_ssid', 'Enter a Wi-Fi network name.'],
  ['invalid_bssid', 'Enter a valid Wi-Fi BSSID.'],
  ['missing_mac', 'Static addressing requires a MAC address.'],
  ['invalid_mac', 'Enter a valid interface MAC address.'],
  ['missing_address', 'Enter a static IPv4 address.'],
  ['invalid_address', 'Enter a valid static IPv4 address.'],
  ['missing_netmask', 'Enter a static network mask.'],
  ['invalid_netmask', 'Enter a valid IPv4 network mask.'],
  ['invalid_gateway', 'Enter a valid IPv4 gateway.'],
  ['invalid_broadcast', 'Enter a valid IPv4 broadcast address.'],
  ['invalid_dns', 'Enter a valid DNS server address.'],
  ['missing_dns', 'Enter at least one DNS server address.'],
]);

function checkStatus(response: CameraResponse) {
  if (response.status >= 200 && response.status < 300) return;
  if (isAuthChallenge(response)) throw authError();
  if (response.status === 400) {
    const { error } = json(response);
    const message = isObject(error) && string(error.code) ? validationMessages.get(error.code) : undefined;
    throw new ThinginoError(400, message ?? 'Thingino rejected the camera settings.');
  }
  throw new ThinginoError(502, 'Thingino could not complete the camera request.');
}

export class ThinginoClient {
  readonly host: string;
  readonly scheme: CameraScheme;
  readonly controls = new ThinginoControlsClient(
    (path, init) => this.#requestControl(path, init),
    (daynight) => this.#primeRaptorDayNight(daynight),
  );
  readonly #request: CameraRequest;
  readonly #lookup: NonNullable<ThinginoOptions['lookup']>;
  readonly #pins?: CameraCertPins;
  #httpAgent?: HttpAgent;
  #lastResolvedIp?: string;
  #dayNightQueue: Promise<unknown> = Promise.resolve();
  #auth?: Authentication;
  #revision = 0;
  #updatingNetwork = false;
  #raptorDayNight = false;
  #lastRaptorDayNight?: CameraDayNightConfig;

  constructor(options: ThinginoOptions) {
    this.host = validateCameraHost(options.host);
    const scheme = options.scheme ?? 'http';
    if (scheme !== 'http' && scheme !== 'https') {
      throw new ThinginoError(400, 'Choose HTTP or HTTPS for camera settings.');
    }
    this.scheme = scheme;
    this.#request = options.request ?? (scheme === 'https' ? httpsRequest : httpRequest);
    this.#lookup = options.lookup ?? lookupIPv4;
    this.#pins = options.pins;
    if (options.credentials !== undefined) this.#auth = readCredential(options.credentials);
  }

  async status(): Promise<CameraStatus> {
    if (this.#auth && !this.#auth.verified) {
      try { await this.#currentAuth(); } catch { /* A later settings request can retry verification. */ }
    }
    return this.#status();
  }

  async unlock(input: unknown): Promise<CameraStatus> {
    const candidate = readCredential(input);
    await this.#useVerifiedAuth(candidate, ++this.#revision);
    return this.#status();
  }

  async #useVerifiedAuth(candidate: Authentication, revision: number) {
    await this.#verify(candidate);
    if (this.#revision !== revision) throw new ThinginoError(409, 'Camera credentials changed. Try connecting again.');
    this.#auth = candidate;
  }

  useSavedAdminKey(apiKey: string) {
    this.#revision++;
    if (this.#auth?.mode !== 'apiKey' || this.#auth.secret !== apiKey) {
      this.#auth = readCredential({ apiKey });
    }
  }

  async pairWithPassword(password: string): Promise<string> {
    const root = readCredential({ password });
    const revision = ++this.#revision;
    const headers = { Cookie: await this.#openSession(root.secret) };
    let apiKey: string;
    try {
      const response = await this.#exchange(API_KEY, { headers });
      checkStatus(response);
      const stored = json(response);
      if (stored.exists === true && isThinginoApiKey(stored.api_key)) {
        apiKey = stored.api_key;
      } else {
        const generation = await this.#exchange(API_KEY, { method: 'POST', headers });
        checkStatus(generation);
        const generated = json(generation);
        if (generated.generated !== true || !isThinginoApiKey(generated.api_key)) throw invalidResponse();
        apiKey = generated.api_key;
      }
    } finally {
      await this.#exchange(LOGOUT, { headers }).catch(() => undefined);
    }
    await this.#useVerifiedAuth({ mode: 'apiKey', secret: apiKey }, revision);
    return apiKey;
  }

  async getButtonPairingStatus(): Promise<{ supported: boolean; active: boolean; remainingSec: number }> {
    const response = await this.#exchange(BUTTON_PAIR + '?status=1');
    if (isMissingButtonCgi(response)) return { supported: false, active: false, remainingSec: 0 };
    checkStatus(response);
    const data = json(response);
    if (data.installed !== true || !boolean(data.pairing) || !integer(data.remainingSec) ||
        data.remainingSec < 0 || data.remainingSec > 30 || data.pairing !== (data.remainingSec > 0)) {
      throw invalidResponse();
    }
    return { supported: true, active: data.pairing, remainingSec: data.remainingSec };
  }

  async claimButtonPairing(): Promise<string> {
    const revision = ++this.#revision;
    const response = await this.#exchange(BUTTON_PAIR, jsonPost({}));
    if (response.status === 403) {
      throw new ThinginoError(403, 'Hold the button on the camera for 2 seconds, then try again.');
    }
    if (isMissingButtonCgi(response)) throw new ThinginoError(404, 'Button pairing is not installed on this camera yet.');
    checkStatus(response);
    const data = json(response);
    if (data.paired !== true || !isThinginoApiKey(data.api_key)) throw invalidResponse();
    await this.#useVerifiedAuth({ mode: 'apiKey', secret: data.api_key }, revision);
    return data.api_key;
  }

  logout(): CameraStatus {
    this.#revision++;
    this.#auth = undefined;
    this.#resetHttpAgent(false);
    return this.#status();
  }

  async getNetworkConfig(): Promise<CameraNetworkConfig> {
    return this.#readNetwork(await this.#currentAuth());
  }

  async updateNetworkConfig(value: unknown): Promise<CameraNetworkSaved> {
    const patch = networkPatch(value);
    if (this.#updatingNetwork) throw new ThinginoError(409, 'A camera network update is already in progress.');
    this.#updatingNetwork = true;
    try {
      const auth = await this.#currentAuth();
      const current = await this.#readNetwork(auth);
      const nextSsid = patch.wifi?.ssid?.trim() ?? current.wifi.ssid;
      const changedSsid = nextSsid !== current.wifi.ssid;
      if (!nextSsid && (changedSsid || patch.wifi?.password)) {
        throw new ThinginoError(400, 'Enter a Wi-Fi network name.');
      }
      const changesWifi = changedSsid || patch.wifi?.password || patch.wifi?.bssid !== undefined ||
        (patch.wifi_ap?.enabled !== undefined && patch.wifi_ap.enabled !== current.wifi_ap.enabled);
      const wifi = {
        ssid: changesWifi || current.wifi.password_set ? nextSsid : '',
        // Thingino reuses the stored PSK only when SSID is unchanged and password is omitted or blank.
        password: patch.wifi?.password?.trim() ?? '',
        bssid: patch.wifi?.bssid ?? (changedSsid ? '' : current.wifi.bssid),
      };
      const payload = {
        hostname: patch.hostname ?? current.hostname,
        dns: { ...current.dns, ...patch.dns },
        wifi,
        wifi_ap: { ...current.wifi_ap, ...patch.wifi_ap },
        netwatch: { ...readFields(current.netwatch, netwatchFields), ...patch.netwatch },
        interfaces: mapInterfaces(current.interfaces, (entry) => readFields(entry, interfaceFields)),
      };
      for (const name of interfaceNames) Object.assign(payload.interfaces[name], patch.interfaces?.[name]);
      if (auth !== this.#auth) throw lockedError();
      const result = json(await this.#send(auth, NETWORK, payload));
      if (result.status !== 'ok' || !boolean(result.restart_pending)) throw invalidResponse();
      return { status: 'ok', restart_pending: result.restart_pending };
    } finally {
      this.#updatingNetwork = false;
    }
  }

  async scanWifi(): Promise<{ networks: CameraWifiNetwork[] }> {
    const result = json(await this.#send(await this.#currentAuth(), WIFI_SCAN));
    if (Object.hasOwn(result, 'error')) throw new ThinginoError(502, 'Thingino could not scan for Wi-Fi networks.');
    if (!Array.isArray(result.networks)) throw invalidResponse();
    const security: Guard<CameraWifiNetwork['security']> = (value): value is CameraWifiNetwork['security'] =>
      value === 'Open' || value === 'WPA' || value === 'WPA2' || value === 'WEP';
    return { networks: result.networks.map((entry) => readFields(entry, { ssid: string, bssid: string, signal: number, security })) };
  }

  async getDayNightConfig(): Promise<CameraDayNightConfig> {
    const auth = await this.#currentAuth();
    if (this.#raptorDayNight) return this.#getRaptorDayNight(auth);
    const response = await this.#authenticatedExchange(auth, DAY_NIGHT, {});
    if (isMissingDayNightCgi(response)) {
      this.#raptorDayNight = true;
      return this.#getRaptorDayNight(auth);
    }
    checkStatus(response);
    const result = json(response);
    if (Object.hasOwn(result, 'error')) throw invalidResponse();
    return dayNightConfig(result, 'read');
  }

  async updateDayNightConfig(value: unknown): Promise<CameraDayNightConfig> {
    const patch = dayNightConfig(value, 'patch');
    if (!Object.keys(patch).length) throw new ThinginoError(400, 'Enter at least one night vision change.');
    const run = this.#dayNightQueue.then(async () => {
      const auth = await this.#currentAuth();
      if (this.#raptorDayNight) return this.#updateRaptorDayNight(auth, patch);
      const response = await this.#authenticatedExchange(auth, DAY_NIGHT, jsonPost({ daynight: patch }));
      if (isMissingDayNightCgi(response)) {
        this.#raptorDayNight = true;
        return this.#updateRaptorDayNight(auth, patch);
      }
      checkStatus(response);
      const result = json(response);
      if (Object.hasOwn(result, 'error')) throw invalidResponse();
      if (!containsPatch(result, patch)) {
        throw new ThinginoError(502, 'Thingino did not confirm the night vision changes.');
      }
      return dayNightConfig(result, 'read');
    });
    this.#dayNightQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  #primeRaptorDayNight(config: CameraDayNightConfig) {
    this.#raptorDayNight = true;
    this.#lastRaptorDayNight = config;
  }

  #getHttpAgent(): HttpAgent {
    this.#httpAgent ??= createKeepAliveHttpAgent();
    return this.#httpAgent;
  }

  #resetHttpAgent(destroyActive = true) {
    const previous = this.#httpAgent;
    this.#httpAgent = undefined;
    this.#lastResolvedIp = undefined;
    if (!previous) return;
    if (destroyActive) {
      previous.destroy();
      return;
    }
    for (const sockets of Object.values(previous.freeSockets)) {
      for (const socket of sockets ?? []) socket.destroy();
    }
  }

  async #getRaptorDayNight(auth: Authentication): Promise<CameraDayNightConfig> {
    const config = json(await this.#send(auth, RAPTOR_CONFIG));
    const dn = isObject(config.daynight) ? config.daynight : undefined;
    if (!dn) throw invalidResponse();
    const forceMode = dn.force_mode === 'day' || dn.force_mode === 'night' ? dn.force_mode : '';
    const result: CameraDayNightConfig = {
      ...(typeof dn.enabled === 'boolean' && { enabled: dn.enabled }),
      force_mode: forceMode,
    };
    this.#lastRaptorDayNight = result;
    return result;
  }

  async #updateRaptorDayNight(auth: Authentication, patch: CameraDayNightConfig): Promise<CameraDayNightConfig> {
    const commands: Array<{ cmd: string; val: string | number }> = [];
    if (patch.force_mode === 'day' || patch.force_mode === 'night') {
      commands.push({ cmd: 'daynight', val: patch.force_mode });
    } else if (patch.force_mode === '' || patch.enabled === true) {
      commands.push({ cmd: 'auto', val: 1 });
    } else if (patch.enabled === false) {
      commands.push({ cmd: 'auto', val: 0 });
    }
    if (patch.controls) {
      for (const key of ['color', 'ircut', 'ir850', 'ir940', 'white'] as const) {
        const value = patch.controls[key];
        if (typeof value === 'boolean') commands.push({ cmd: key, val: value ? 1 : 0 });
      }
    }
    for (const command of commands) {
      const response = await this.#authenticatedExchange(auth, IMP_CONTROL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(command) + '\n',
      });
      checkStatus(response);
      if (!response.body.includes('"result":"success"')) {
        throw new ThinginoError(502, 'Thingino did not confirm the night vision changes.');
      }
    }
    const previous = this.#lastRaptorDayNight;
    const updated: CameraDayNightConfig = {
      enabled: patch.force_mode === '' ? true : patch.force_mode ? false : (patch.enabled ?? previous?.enabled ?? true),
      force_mode: patch.force_mode ?? (patch.enabled === true ? '' : previous?.force_mode ?? ''),
      ...(patch.controls && { controls: { ...previous?.controls, ...patch.controls } }),
    };
    this.#lastRaptorDayNight = updated;
    return updated;
  }

  async reboot(): Promise<{ rebooting: true }> {
    await this.#send(await this.#currentAuth(), REBOOT, {});
    return { rebooting: true };
  }

  #status(): CameraStatus {
    return { configured: true, host: this.host, authenticated: this.#auth?.verified === true, authMode: this.#auth?.mode ?? null };
  }

  async #currentAuth() {
    const auth = this.#auth;
    if (!auth) throw lockedError();
    try {
      await this.#verify(auth);
    } catch (error) {
      if (error instanceof ThinginoError && error.status === 401 && this.#auth === auth) this.#auth = undefined;
      throw error;
    }
    if (this.#auth !== auth) throw lockedError();
    return auth;
  }

  async #verify(auth: Authentication) {
    if (auth.verified) return;
    auth.verification ??= (async () => {
      if (auth.mode === 'password') {
        await this.#login(auth);
      } else {
        networkConfig(json(await this.#send(auth, NETWORK)));
        // Firmware can bypass API key checks for trusted client IPs.
        const withoutKey = await this.#exchange(NETWORK);
        if (withoutKey.status !== 401 &&
            !(withoutKey.status === 302 && withoutKey.headers.location === '/login.html')) {
          throw new ThinginoError(401, 'Thingino did not verify the API key. Use the root password to connect.');
        }
      }
      auth.verified = true;
    })();
    try { await auth.verification; } finally { auth.verification = undefined; }
  }

  #login(auth: Authentication) {
    auth.session ??= this.#openSession(auth.secret).catch((error) => {
      auth.session = undefined;
      throw error;
    });
    return auth.session;
  }

  async #openSession(password: string) {
    const response = await this.#exchange(LOGIN, jsonPost({
      username: 'root', password: Buffer.from(password).toString('base64'), encoding: 'base64',
    }));
    checkStatus(response);
    if (json(response).success !== true) throw invalidResponse();
    for (const cookie of response.headers['set-cookie'] ?? []) {
      const session = /^thingino_session=([a-f0-9]{32})(?:;|$)/.exec(cookie);
      if (session) return 'thingino_session=' + session[1];
    }
    throw invalidResponse();
  }

  async #readNetwork(auth: Authentication) {
    return networkConfig(json(await this.#send(auth, NETWORK)));
  }

  async #send(auth: Authentication, path: string, body?: object) {
    const response = await this.#authenticatedExchange(auth, path, body === undefined ? {} : jsonPost(body));
    if (path === REBOOT && response.status === 302 && response.headers.location === '/wait.html') return response;
    checkStatus(response);
    if (path === REBOOT) throw invalidResponse();
    return response;
  }

  readonly #requestControl: ThinginoControlsRequest = async (path, init) => {
    const response = await this.#authenticatedExchange(await this.#currentAuth(), path, init);
    const hasBody = response.status !== 204 && response.status !== 205 && response.status !== 304;
    return new Response(hasBody ? response.body : null, { status: response.status });
  };

  async #authenticatedExchange(auth: Authentication, path: string, init: RequestInit) {
    const key = auth.mode === 'apiKey';
    const active = this.#auth === auth;
    const send = async (session?: Promise<string>) => {
      const headers = new Headers(init.headers);
      if (session) headers.set('Cookie', await session);
      else headers.set('X-API-Key', auth.secret);
      if (active && this.#auth !== auth) throw lockedError();
      return this.#exchange(path, { ...init, headers });
    };
    const originalSession = key ? undefined : this.#login(auth);
    try {
      let response = await send(originalSession);
      const acceptedReboot = () => path === REBOOT && response.status === 302 && response.headers.location === '/wait.html';
      if (acceptedReboot()) return response;
      if (isAuthChallenge(response) && originalSession && this.#auth === auth) {
        if (auth.session === originalSession) auth.session = undefined;
        response = await send(this.#login(auth));
        if (acceptedReboot()) return response;
      }
      if (isAuthChallenge(response)) throw authError();
      return response;
    } catch (error) {
      if (error instanceof ThinginoError && error.status === 401 && this.#auth === auth) this.#auth = undefined;
      throw error;
    }
  }

  async #exchange(path: string, init: RequestInit = {}): Promise<CameraResponse> {
    const payload = init.body == null ? undefined : String(init.body);
    const timeout = AbortSignal.timeout(path === WIFI_SCAN ? 15_000 : 6_000);
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    const tls = this.scheme === 'https' && this.#pins?.get(this.host) &&
      createPinnedTlsOptions(this.host, this.#pins);
    const unavailable = () => new ThinginoError(502, 'Could not reach Thingino. Check the camera’s local connection.');
    let validatedHttpIp: string | undefined;
    if (this.scheme === 'http') {
      if (isLanIp(this.host)) {
        validatedHttpIp = this.host;
      } else {
        try {
          validatedHttpIp = await resolveCameraAddress(this.host, this.#lookup);
        } catch {
          this.#resetHttpAgent();
          throw unavailable();
        }
        if (signal.aborted) throw unavailable();
        if (this.#lastResolvedIp && this.#lastResolvedIp !== validatedHttpIp) {
          this.#resetHttpAgent();
        }
        this.#lastResolvedIp = validatedHttpIp;
      }
    }
    const transportOptions = tls
      ? tls
      : this.scheme === 'https'
        ? { agent: false as const, rejectUnauthorized: true }
        : { agent: this.#getHttpAgent() };
    return new Promise((resolve, reject) => {
      const request = this.#request({
        hostname: this.host,
        path,
        method: init.method ?? 'GET',
        headers: {
          Accept: 'application/json',
          ...Object.fromEntries(new Headers(init.headers)),
          ...(payload !== undefined && { 'Content-Length': Buffer.byteLength(payload) }),
        },
        // A per-request TLS connection verifies the pin before writing credentials.
        ...transportOptions,
        family: 4,
        signal,
        // Resolve and validate the address used by this socket. Never follow redirects.
        lookup: (host, _options, callback) => {
          if (validatedHttpIp) {
            callback(null, validatedHttpIp, 4);
            return;
          }
          void resolveCameraAddress(host, this.#lookup).then(
            (address) => callback(null, address, 4), () => callback(unavailable(), '', 4));
        },
      }, (response) => {
        let size = 0;
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > 256 * 1024) {
            reject(invalidResponse());
            response.destroy();
          } else {
            chunks.push(chunk);
          }
        });
        response.once('error', () => reject(unavailable()));
        response.once('end', () => resolve({
          status: response.statusCode ?? 502,
          headers: response.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        }));
      });
      request.once('error', (error) => reject(tls && error.message.startsWith('Camera TLS certificate')
        ? new ThinginoError(502, error.message) : unavailable()));
      request.end(payload);
    });
  }
}

