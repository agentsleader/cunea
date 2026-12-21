export type TransportFlavor = 'lan' | 'tailscale' | 'relay';

export const DEFAULT_TRANSPORT_ORDER: readonly TransportFlavor[] = ['lan', 'tailscale', 'relay'];

export interface TransportEndpoint {
  flavor: TransportFlavor;
  url: string;
  label: string;
  available: boolean;
  e2ee: boolean;
  detail?: string;
}

export interface RelayIceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface RelayConfig {
  enabled: boolean;
  relayUrl: string | null;
  iceServers: RelayIceServer[];
}

export interface RelayInvite {
  inviteId: string;
  nodeId: string;
  relayUrl: string;
  nodeX25519PublicKey: string;
  nodeMlKem768PublicKey?: string;
  joinSecret: string;
  expiresAt: string;
  pairingUri: string;
}

export const PQ_E2EE_ALGORITHM = 'x25519-ml-kem-768-aes-256-gcm' as const;

export interface RemoteTransportStatus {
  nodeId: string;
  nodeX25519PublicKey: string;
  nodeMlKem768PublicKey?: string;
  pqE2ee?: {
    enabled: boolean;
    algorithm: typeof PQ_E2EE_ALGORITHM;
    standard: 'NIST FIPS 203';
  };
  activeFlavors: TransportFlavor[];
  preferredOrder: TransportFlavor[];
  endpoints: TransportEndpoint[];
  tailscale: {
    installed: boolean;
    running: boolean;
    dnsName: string | null;
    ipv4: string | null;
    url: string | null;
  };
  relay: {
    enabled: boolean;
    connected: boolean;
    relayUrl: string | null;
    activePeers: number;
    activeInvites: number;
    lastError: string | null;
  };
  lan: {
    bound: boolean;
    urls: string[];
  };
}

export interface E2eeEnvelopeV1 {
  v: 1;
  epk: string;
  iv: string;
  ct: string;
}

export interface E2eeEnvelopeV2 {
  v: 2;
  alg: typeof PQ_E2EE_ALGORITHM;
  epk: string;
  pqCt: string;
  iv: string;
  ct: string;
}

export type E2eeEnvelope = E2eeEnvelopeV1 | E2eeEnvelopeV2;

export type RelayPairingScheme = 'cunea-relay' | 'cunea-relay';

export interface ParsedRelayPairingUri {
  scheme: RelayPairingScheme;
  relayUrl: string;
  nodeId: string;
  nodeX25519PublicKey: string;
  nodeMlKem768PublicKey?: string;
  inviteId: string;
  joinSecret: string;
}

const VALID_FLAVORS = new Set<TransportFlavor>(DEFAULT_TRANSPORT_ORDER);
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const NODE_ID_RE = /^[a-f0-9]{16,64}$/;
const X25519_B64URL_RE = /^[A-Za-z0-9_-]{43}$/;
// Canonical base64url for 1184 bytes (394 * 3 + 2 -> 394 * 4 + 3 = 1579 chars; last 2 unused bits must be 00).
const ML_KEM_768_B64URL_RE = /^[A-Za-z0-9_-]{1578}[AEIMQUYcgkosw048]$/;
const INVITE_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;
const JOIN_SECRET_RE = /^[A-Za-z0-9_-]{16,256}$/;
const CONTROL_OR_SPACE_RE = /[\u0000-\u0020\u007f]/;

export function isTransportFlavor(value: unknown): value is TransportFlavor {
  return typeof value === 'string' && VALID_FLAVORS.has(value as TransportFlavor);
}

export function normalizeTransportOrder(preferred?: readonly TransportFlavor[]): TransportFlavor[] {
  const ordered: TransportFlavor[] = [];
  const seen = new Set<TransportFlavor>();
  if (Array.isArray(preferred)) {
    for (const flavor of preferred) {
      if (isTransportFlavor(flavor) && !seen.has(flavor)) {
        seen.add(flavor);
        ordered.push(flavor);
      }
    }
  }
  for (const flavor of DEFAULT_TRANSPORT_ORDER) {
    if (!seen.has(flavor)) {
      seen.add(flavor);
      ordered.push(flavor);
    }
  }
  return ordered;
}

/**
 * Validates a relay WebSocket URL.
 * Allows `wss://` on any host, allows `ws://` ONLY for loopback (`127.0.0.1`, `localhost`, `[::1]`),
 * and rejects non-WebSocket schemes, remote `ws://`, credentials, fragments, and malformed URLs.
 */
export function validateRelayUrl(raw: string): string {
  if (typeof raw !== 'string') {
    throw new TypeError('Relay URL must be a string.');
  }
  const trimmed = raw.trim();
  if (!trimmed || CONTROL_OR_SPACE_RE.test(trimmed)) {
    throw new TypeError('Enter a valid WebSocket relay URL.');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new TypeError('Enter a valid WebSocket relay URL.');
  }

  if (parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:') {
    throw new TypeError('Relay URL must use wss:// (or ws:// for localhost only).');
  }
  if (parsed.username || parsed.password) {
    throw new TypeError('Relay URL must not include embedded credentials.');
  }
  if (parsed.hash) {
    throw new TypeError('Relay URL must not include a URL fragment.');
  }
  if (!parsed.hostname) {
    throw new TypeError('Relay URL must include a hostname.');
  }
  if (parsed.port === '0') {
    throw new TypeError('Relay URL port must be between 1 and 65535.');
  }

  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol === 'ws:' && !LOOPBACK_HOSTS.has(host)) {
    throw new TypeError('Unencrypted ws:// relay URLs are only allowed on loopback addresses.');
  }

  return parsed.toString();
}

/**
 * Orders available transport endpoints according to preferred flavor failover order
 * (default: `['lan', 'tailscale', 'relay']`), filtering unavailable entries and deduplicating URLs.
 */
export function buildFailoverOrder(
  endpoints: readonly TransportEndpoint[],
  preferred?: readonly TransportFlavor[],
): TransportEndpoint[] {
  const order = normalizeTransportOrder(preferred);
  const rank = new Map<TransportFlavor, number>(order.map((flavor, idx) => [flavor, idx]));
  const available = endpoints.filter(
    (endpoint) =>
      endpoint &&
      endpoint.available === true &&
      isTransportFlavor(endpoint.flavor) &&
      typeof endpoint.url === 'string' &&
      endpoint.url.trim().length > 0,
  );

  const indexed = available.map((endpoint, index) => ({
    endpoint,
    index,
    flavorRank: rank.get(endpoint.flavor) ?? order.length,
  }));

  indexed.sort((a, b) => a.flavorRank - b.flavorRank || a.index - b.index);

  const seenUrls = new Set<string>();
  const result: TransportEndpoint[] = [];
  for (const { endpoint } of indexed) {
    const normalizedUrl = endpoint.url.trim().replace(/\/+$/, '');
    const key = `${endpoint.flavor}|${normalizedUrl}`;
    if (seenUrls.has(key) || seenUrls.has(normalizedUrl)) continue;
    seenUrls.add(key);
    seenUrls.add(normalizedUrl);
    result.push({ ...endpoint });
  }
  return result;
}

export function buildRelayPairingUri(params: {
  scheme?: RelayPairingScheme;
  relayUrl: string;
  nodeId: string;
  nodeX25519PublicKey: string;
  nodeMlKem768PublicKey?: string;
  inviteId: string;
  joinSecret: string;
}): string {
  const scheme = params.scheme ?? 'cunea-relay';
  if (scheme !== 'cunea-relay' && scheme !== 'cunea-relay') {
    throw new TypeError('Unsupported relay pairing URI scheme.');
  }
  const relayUrl = validateRelayUrl(params.relayUrl);
  if (!NODE_ID_RE.test(params.nodeId)) {
    throw new TypeError('Invalid relay nodeId.');
  }
  if (!X25519_B64URL_RE.test(params.nodeX25519PublicKey)) {
    throw new TypeError('Invalid node X25519 public key.');
  }
  if (params.nodeMlKem768PublicKey !== undefined && !ML_KEM_768_B64URL_RE.test(params.nodeMlKem768PublicKey)) {
    throw new TypeError('Invalid node ML-KEM-768 public key.');
  }
  if (!INVITE_ID_RE.test(params.inviteId)) {
    throw new TypeError('Invalid relay inviteId.');
  }
  if (!JOIN_SECRET_RE.test(params.joinSecret)) {
    throw new TypeError('Invalid relay joinSecret.');
  }

  const query = new URLSearchParams({
    relay: relayUrl,
    node: params.nodeId,
    pk: params.nodeX25519PublicKey,
    invite: params.inviteId,
    secret: params.joinSecret,
  });
  if (params.nodeMlKem768PublicKey !== undefined) {
    query.set('pqpk', params.nodeMlKem768PublicKey);
  }
  return `${scheme}://pair?${query.toString()}`;
}

/**
 * Safely parses a `cunea-relay://` or `cunea-relay://` pairing URI.
 * Returns `null` for malformed, tampered, or unsafe URIs without throwing.
 */
export function parseRelayPairingUri(uri: string): ParsedRelayPairingUri | null {
  if (typeof uri !== 'string') return null;
  const trimmed = uri.trim();
  if (!trimmed || CONTROL_OR_SPACE_RE.test(trimmed) || trimmed.includes('#')) return null;

  const match = /^(cunea-relay|cunea-relay):\/\/(pair|join)\?([^#]+)$/i.exec(trimmed);
  if (!match) return null;

  const scheme = match[1].toLowerCase() as RelayPairingScheme;
  const query = new URLSearchParams(match[3]);
  const requiredKeys = ['relay', 'node', 'pk', 'invite', 'secret'] as const;
  for (const key of requiredKeys) {
    if (query.getAll(key).length !== 1) return null;
  }

  const pqpkValues = query.getAll('pqpk');
  if (pqpkValues.length > 1) return null;
  const nodeMlKem768PublicKey = pqpkValues.length === 1 ? pqpkValues[0] : undefined;

  const rawRelay = query.get('relay')!;
  const nodeId = query.get('node')!;
  const nodeX25519PublicKey = query.get('pk')!;
  const inviteId = query.get('invite')!;
  const joinSecret = query.get('secret')!;

  if (
    !NODE_ID_RE.test(nodeId) ||
    !X25519_B64URL_RE.test(nodeX25519PublicKey) ||
    (nodeMlKem768PublicKey !== undefined && !ML_KEM_768_B64URL_RE.test(nodeMlKem768PublicKey)) ||
    !INVITE_ID_RE.test(inviteId) ||
    !JOIN_SECRET_RE.test(joinSecret)
  ) {
    return null;
  }

  let relayUrl: string;
  try {
    relayUrl = validateRelayUrl(rawRelay);
  } catch {
    return null;
  }

  const parsed: ParsedRelayPairingUri = {
    scheme,
    relayUrl,
    nodeId,
    nodeX25519PublicKey,
    inviteId,
    joinSecret,
  };
  if (nodeMlKem768PublicKey !== undefined) {
    parsed.nodeMlKem768PublicKey = nodeMlKem768PublicKey;
  }
  return parsed;
}
