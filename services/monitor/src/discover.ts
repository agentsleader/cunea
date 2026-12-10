import { randomInt, randomUUID } from 'node:crypto';
import { createSocket } from 'node:dgram';
import type { RemoteInfo } from 'node:dgram';
import { isIPv4 } from 'node:net';
import type { CameraDiscoveryResult, CameraScheme, DiscoveredCamera, DiscoveredCameraKind } from '@cunea/shared';
import { dnsType, mdnsQuery, mdnsServices, parseMdnsPacket } from './discovery-mdns.ts';
import type { MdnsQuestion, MdnsRecord, MdnsService } from './discovery-mdns.ts';
import { onvifProbe, parseOnvifProbeMatches } from './discovery-onvif.ts';
import { validateCameraHost } from './thingino.ts';

const MAX_CAMERAS = 50;
const MAX_RECORDS = 512;
const MDNS = { group: '224.0.0.251', port: 5353, ttl: 255 };
const ONVIF = { group: '239.255.255.250', port: 3702, ttl: 1 };
const kindOrder: Record<DiscoveredCameraKind, number> = { thingino: 0, rtsp: 1, onvif: 2 };

type Metadata = Pick<DiscoveredCamera, 'product' | 'version' | 'streamer' | 'mac'>;
type Service = MdnsService | 'onvif';

interface Advertisement extends Metadata {
  service: Service;
  name?: string;
  host: string;
  aliases: string[];
  scheme?: CameraScheme;
  port: number;
}

function localHost(value: string) {
  if (/[^a-z0-9.-]/i.test(value) || value.startsWith('169.254.')) return undefined;
  try { return validateCameraHost(value); }
  catch { return undefined; }
}

function safeText(value: string | undefined, max: number) {
  if (!value || /[\p{Cc}\p{Cf}]/u.test(value)) return undefined;
  return value.trim().slice(0, max).replace(/[\ud800-\udbff]$/, '') || undefined;
}

function readMetadata(values: string[]): Metadata {
  const metadata: Metadata = {};
  for (const value of values) {
    const equals = value.indexOf('=');
    const key = value.slice(0, equals).toLowerCase();
    if (equals < 1) continue;
    if (key === 'product' || key === 'version' || key === 'streamer') {
      const text = safeText(value.slice(equals + 1), 128);
      if (text) metadata[key] ??= text;
    } else if (key === 'mac') {
      const mac = value.slice(equals + 1);
      if (/^(?:[0-9a-f]{12}|[0-9a-f]{2}(?::[0-9a-f]{2}){5}|[0-9a-f]{2}(?:-[0-9a-f]{2}){5})$/i.test(mac)) {
        const octets = mac.toLowerCase().replace(/[:-]/g, '').match(/../g)!;
        metadata.mac ??= octets.join(':');
      }
    }
  }
  return metadata;
}

function dnsKey(labels: string[]) {
  return JSON.stringify(labels.map((label) => label.toLowerCase()));
}

function serviceType(labels: string[]) {
  if (labels.length !== 3 || labels[2].toLowerCase() !== 'local') return undefined;
  return mdnsServices.find((service) => service === labels.slice(0, 2).join('.').toLowerCase());
}

function dnsHost(labels: string[]) {
  if (labels.some((label) => label.includes('.'))) return undefined;
  return localHost(labels.join('.'));
}

function indexMdns(records: Iterable<MdnsRecord>) {
  const instances = new Map<string, { service: MdnsService; labels: string[] }>();
  const locations = new Map<string, Extract<MdnsRecord, { type: typeof dnsType.srv }>>();
  const texts = new Map<string, string[]>();
  const ips = new Map<string, Set<string>>();
  for (const record of records) {
    if (record.type === dnsType.ptr) {
      const service = serviceType(record.name);
      if (service && serviceType(record.target.slice(1)) === service) {
        instances.set(dnsKey(record.target), { service, labels: record.target });
      }
    } else if (record.type === dnsType.srv) {
      locations.set(dnsKey(record.name), record);
    } else if (record.type === dnsType.txt) {
      texts.set(dnsKey(record.name), record.values);
    } else {
      const host = dnsHost(record.name);
      if (!host) continue;
      const addresses = ips.get(host) ?? new Set<string>();
      addresses.add(record.address);
      ips.set(host, addresses);
    }
  }
  return { instances, locations, texts, ips };
}

export function mergeDiscovery(records: Iterable<MdnsRecord>, onvif: ReturnType<typeof parseOnvifProbeMatches> = [],
  existingHosts: Iterable<string> = []): DiscoveredCamera[] {
  const { instances, locations, texts, ips } = indexMdns(records);
  const existing = new Set(Array.from(existingHosts, localHost));
  const unsafe = new Set(Array.from(ips).filter(([, addresses]) =>
    Array.from(addresses).some((address) => !isIPv4(address) || !localHost(address))).map(([host]) => host));
  const advertisements: Advertisement[] = [];
  for (const [key, { service, labels }] of instances) {
    const location = locations.get(key);
    const host = location && dnsHost(location.target);
    if (!host || !location || unsafe.has(host)) continue;
    const metadata = service === '_thingino._tcp' ? readMetadata(texts.get(key) ?? []) : {};
    advertisements.push({
      service, host, aliases: Array.from(ips.get(host) ?? []), port: location.port,
      name: safeText(labels[0], 64), ...metadata,
    });
  }
  for (const match of onvif) {
    const endpoints = match.endpoints.flatMap((entry) => {
      const host = localHost(entry.host);
      return host && !unsafe.has(host) ? [{ ...entry, host }] : [];
    });
    const preferred = endpoints.find(({ host }) => !isIPv4(host)) ?? endpoints[0];
    if (!preferred) continue;
    const endpoint = endpoints.find(({ host, scheme }) => host === preferred.host && scheme === 'https') ?? preferred;
    const aliases = new Set(endpoints.flatMap(({ host }) => [host, ...ips.get(host) ?? []]));
    aliases.delete(endpoint.host);
    advertisements.push({
      ...endpoint, service: 'onvif', aliases: Array.from(aliases),
      name: safeText(match.name, 64), product: safeText(match.product, 128),
    });
  }

  const groups: { keys: Set<string>; entries: Advertisement[] }[] = [];
  for (const entry of advertisements) {
    const keys = new Set([entry.host, ...entry.aliases, ...(entry.mac ? [entry.mac] : [])]);
    const entries = [entry];
    // One advertisement can connect several existing groups through different identifiers.
    for (let index = groups.length - 1; index >= 0; index--) {
      const group = groups[index];
      if (!Array.from(keys).some((key) => group.keys.has(key))) continue;
      for (const key of group.keys) keys.add(key);
      entries.push(...group.entries);
      groups.splice(index, 1);
    }
    groups.push({ keys, entries });
  }

  const cameras: DiscoveredCamera[] = [];
  for (const { keys, entries } of groups) {
    entries.sort((left, right) => left.host.localeCompare(right.host));
    const thinginos = entries.filter(({ service }) => service === '_thingino._tcp');
    const thingino = thinginos[0];
    const rtsp = entries.find(({ service }) => service === '_rtsp._tcp');
    const rtsps = entries.find(({ service }) => service === '_rtsps._tcp');
    const onvifEntry = entries.find(({ service }) => service === 'onvif');
    const camera = thingino ?? rtsps ?? rtsp ?? onvifEntry;
    if (!camera) continue;
    const host = [camera.host, ...keys].find((candidate) => candidate.endsWith('.local')) ?? camera.host;
    const address = [...ips.get(host) ?? [], camera.host, ...keys].find(isIPv4) ?? null;
    const kind = thingino ? 'thingino' : rtsp || rtsps ? 'rtsp' : 'onvif';
    const mdnsHttps = entries.some((entry) => entry.service === '_https._tcp' && entry.host === host);
    const mac = thinginos.find((entry) => entry.mac)?.mac;
    const streamer = thinginos.find((entry) => entry.streamer)?.streamer;
    const version = thinginos.find((entry) => entry.version)?.version;
    const product = thinginos.find((entry) => entry.product)?.product ?? onvifEntry?.product;
    const model = [product, camera.name].some((value) => /^wyze[ _-]*cam[ _-]*v?4\b|^wyze_cam4_/i.test(value ?? ''))
      ? 'Wyze Cam v4' : undefined;
    const stream = {
      scheme: rtsps ? 'rtsps' as const : 'rtsp' as const,
      port: rtsps ? rtsps.port || 322 : rtsp?.port || 554,
      path: thingino ? '/ch0' : kind === 'rtsp' ? '/' : '/stream1',
    };
    cameras.push({
      id: mac ?? host, host, address, kind, stream, name: model ?? camera.name ?? host.slice(0, 64),
      scheme: thingino ? 'http' : mdnsHttps ? 'https' : camera.scheme ?? 'http',
      sources: kind === 'onvif' ? ['onvif'] : onvifEntry ? ['mdns', 'onvif'] : ['mdns'],
      ...(product && { product }), ...(mac && { mac }), ...(streamer && { streamer }), ...(version && { version }),
      alreadyAdded: Array.from(keys).some((key) => existing.has(key)),
    });
  }
  return cameras.sort((left, right) => kindOrder[left.kind] - kindOrder[right.kind] ||
    left.name.localeCompare(right.name) || left.host.localeCompare(right.host)).slice(0, MAX_CAMERAS);
}

type Send = (packet: Buffer) => void;

function scanUdp(timeoutMs: number, { group, port, ttl }: typeof MDNS, localPort: number, query: Buffer,
  receive: (packet: Buffer, remote: RemoteInfo, send: Send) => void): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createSocket({ type: 'udp4', reuseAddr: localPort !== 0 });
    let scanned = false;
    let closed = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const timeout = setTimeout(finish, timeoutMs);

    function finish() {
      if (closed) return;
      closed = true;
      clearTimeout(timeout);
      clearTimeout(retry);
      try { socket.close(() => resolve(scanned)); }
      catch { resolve(scanned); }
    }

    function send(packet: Buffer) {
      if (!closed) socket.send(packet, port, group, (error) => { if (!error) scanned = true; });
    }

    socket.on('error', finish);
    socket.on('message', (packet, remote) => {
      if (!closed && localHost(remote.address)) receive(packet, remote, send);
    });
    socket.bind(localPort, '0.0.0.0', () => {
      if (closed) return;
      try {
        socket.setMulticastTTL(ttl);
        if (localPort) socket.addMembership(group);
      } catch { finish(); return; }
      send(query);
      const retryMs = localPort ? 1_000 : 300;
      if (timeoutMs > retryMs) retry = setTimeout(() => send(query), retryMs);
    });
  });
}

function recordKey(record: MdnsRecord) {
  const extra = record.type === dnsType.a ? record.address : record.type === dnsType.ptr ? dnsKey(record.target) : '';
  return record.type + ':' + dnsKey(record.name) + ':' + extra;
}

async function scanMdns(timeoutMs: number) {
  const start = performance.now();
  const records = new Map<string, MdnsRecord>();
  const questions = mdnsServices.map((service) => ({ name: (service + '.local').split('.'), type: dnsType.ptr }));

  function scan(localPort: number, id: number, duration: number) {
    const queried = new Set<string>();
    return scanUdp(duration, MDNS, localPort, mdnsQuery(questions, id), (packet, remote, send) => {
      if (remote.port !== MDNS.port) return;
      let changed = false;
      for (const record of parseMdnsPacket(packet, id)) {
        if (record.type === dnsType.ptr && !serviceType(record.name)) continue;
        if ((record.type === dnsType.srv || record.type === dnsType.txt) && !serviceType(record.name.slice(1))) continue;
        const key = recordKey(record);
        if (records.has(key) || records.size >= MAX_RECORDS) continue;
        records.set(key, record);
        changed = true;
      }
      if (!changed) return;
      const { instances, locations, texts, ips } = indexMdns(records.values());
      const followups: MdnsQuestion[] = [];
      function ask(name: string[], type: MdnsQuestion['type']) {
        const key = type + ':' + dnsKey(name);
        if (queried.has(key) || queried.size >= MAX_CAMERAS * 4) return;
        queried.add(key);
        followups.push({ name, type });
      }
      for (const [key, { service, labels }] of instances) {
        const location = locations.get(key);
        if (!location) ask(labels, dnsType.srv);
        if (service === '_thingino._tcp' && !texts.has(key)) ask(labels, dnsType.txt);
        const host = location && dnsHost(location.target);
        if (host && !ips.has(host)) ask(location.target, dnsType.a);
      }
      for (let offset = 0; offset < followups.length; offset += 4) {
        send(mdnsQuery(followups.slice(offset, offset + 4), id));
      }
    });
  }

  let scanned = await scan(MDNS.port, 0, timeoutMs);
  const remaining = timeoutMs - (performance.now() - start);
  // A system DNS daemon may have bound 5353 exclusively. Try a legacy unicast-response query.
  if (!scanned && remaining > 0) scanned = await scan(0, randomInt(1, 65536), remaining);
  return { records, scanned };
}

async function scanOnvif(timeoutMs: number) {
  const messageId = 'uuid:' + randomUUID();
  const matches: ReturnType<typeof parseOnvifProbeMatches> = [];
  const seen = new Set<string>();
  const scanned = await scanUdp(timeoutMs, ONVIF, 0, onvifProbe(messageId), (packet) => {
    if (matches.length >= MAX_CAMERAS) return;
    for (const match of parseOnvifProbeMatches(packet, messageId)) {
      const key = JSON.stringify(match.endpoints);
      if (seen.has(key) || !match.endpoints.some(({ host }) => localHost(host))) continue;
      seen.add(key);
      matches.push(match);
      if (matches.length >= MAX_CAMERAS) break;
    }
  });
  return { matches, scanned };
}

export async function discoverCameras(options: {
  includeOnvif?: boolean; timeoutMs?: number; existingHosts?: Iterable<string>;
} = {}): Promise<CameraDiscoveryResult> {
  const start = performance.now();
  const requested = options.timeoutMs ?? 1_500;
  const timeoutMs = Number.isFinite(requested) ? Math.max(1, Math.min(requested, 5_000)) : 1_500;
  const [mdns, onvif] = await Promise.all([
    scanMdns(timeoutMs),
    options.includeOnvif === true ? scanOnvif(timeoutMs) : undefined,
  ]);
  return {
    cameras: mergeDiscovery(mdns.records.values(), onvif?.matches, options.existingHosts),
    scanned: { mdns: mdns.scanned, onvif: onvif?.scanned ?? false },
    durationMs: Math.round(performance.now() - start),
  };
}
