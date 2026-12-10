import type { CameraScheme } from '@cunea/shared';

const discovery = 'http://schemas.xmlsoap.org/ws/2005/04/discovery';
const addressing = 'http://schemas.xmlsoap.org/ws/2004/08/addressing';
const utf8 = new TextDecoder('utf-8', { fatal: true });

export function onvifProbe(messageId: string) {
  return Buffer.from(
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:a="' + addressing +
    '" xmlns:d="' + discovery + '" xmlns:dn="http://www.onvif.org/ver10/network/wsdl">' +
    '<s:Header><a:MessageID>' + messageId + '</a:MessageID>' +
    '<a:To s:mustUnderstand="1">urn:schemas-xmlsoap-org:ws:2005:04:discovery</a:To>' +
    '<a:Action s:mustUnderstand="1">' + discovery + '/Probe</a:Action></s:Header>' +
    '<s:Body><d:Probe><d:Types>dn:NetworkVideoTransmitter</d:Types></d:Probe></s:Body></s:Envelope>',
  );
}

interface OnvifEndpoint {
  host: string;
  scheme: CameraScheme;
  port: number;
}

interface OnvifMatch {
  endpoints: OnvifEndpoint[];
  name?: string;
  product?: string;
}

function readEndpoints(value: string) {
  const endpoints: OnvifEndpoint[] = [];
  for (const url of value.trim().split(/\s+/)) {
    // Read the original authority so URL normalization cannot turn a malformed IPv4 into a valid one.
    const parts = /^(https?):\/\/([a-z0-9.-]+)(?::(\d{1,5}))?(?:[/?][^\s\\#]*)?$/i.exec(url);
    if (!parts) continue;
    const scheme = parts[1].toLowerCase() as CameraScheme;
    const port = parts[3] ? Number(parts[3]) : scheme === 'https' ? 443 : 80;
    if (port < 1 || port > 65535) continue;
    endpoints.push({ host: parts[2], scheme, port });
  }
  return endpoints;
}

function readScopes(value: string) {
  const result: Pick<OnvifMatch, 'name' | 'product'> = {};
  for (const scope of value.trim().split(/\s+/)) {
    const parts = /^onvif:\/\/www\.onvif\.org\/(name|hardware)\/(.+)$/i.exec(scope);
    if (!parts) continue;
    try {
      const decoded = decodeURIComponent(parts[2]);
      if (parts[1].toLowerCase() === 'name') result.name ??= decoded;
      else result.product ??= decoded;
    } catch { /* Skip malformed scope values. */ }
  }
  return result;
}

const xmlEscapes: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unknownEntity = /&(?!amp;|lt;|gt;|quot;|apos;)/;
const matchPath = 'Envelope/Body/ProbeMatches/ProbeMatch';

export function parseOnvifProbeMatches(packet: Buffer, messageId?: string): OnvifMatch[] {
  if (packet.length > 16 * 1024) return [];
  let xml: string;
  try { xml = utf8.decode(packet); }
  catch { return []; }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]|\ufffe|\uffff/.test(xml)) return [];

  // Accept the SOAP reply's element structure and quoted attributes. DTDs and custom entities have no role here.
  const token = /<!--(?:(?!--)[\s\S])*-->|<\?xml\s[^<>?]*\?>|<\/([a-z_][\w.:-]*)\s*>|<([a-z_][\w.:-]*)(?:\s+[a-z_][\w.:-]*\s*=\s*(?:"[^"<]*"|'[^'<]*'))*\s*(\/?)>|([^<]+)/giy;
  const stack: { name: string; text: string; children: boolean }[] = [];
  const matches: OnvifMatch[] = [];
  let match: OnvifMatch | undefined;
  let relatesTo: string | undefined;
  let root = false;
  while (token.lastIndex < xml.length) {
    const item = token.exec(xml);
    if (!item) return [];
    const [raw, closing, opening, empty, value] = item;
    const parent = stack.at(-1);
    if (value !== undefined) {
      if (!parent && value.trim()) return [];
      if (unknownEntity.test(value) || value.includes(']]>')) return [];
      if (parent) parent.text += value.replace(/&(amp|lt|gt|quot|apos);/g, (_, key) => xmlEscapes[key]);
    } else if (opening) {
      if (unknownEntity.test(raw)) return [];
      if (!parent) {
        if (root || opening.split(':').at(-1) !== 'Envelope') return [];
        root = true;
      } else parent.children = true;
      if (empty) continue;
      if (stack.length >= 24) return [];
      stack.push({ name: opening, text: '', children: false });
      const path = stack.map(({ name }) => name.split(':').at(-1)).join('/');
      if (path === matchPath) match = { endpoints: [] };
    } else if (closing) {
      const path = stack.map(({ name }) => name.split(':').at(-1)).join('/');
      const element = stack.pop();
      if (element?.name !== closing) return [];
      if (path === matchPath && match) {
        if (match.endpoints.length && matches.length < 50) matches.push(match);
        match = undefined;
      } else if (!element.children) {
        if (path === matchPath + '/XAddrs' && match) match.endpoints.push(...readEndpoints(element.text));
        if (path === matchPath + '/Scopes' && match) Object.assign(match, readScopes(element.text));
        if (path === 'Envelope/Header/RelatesTo') relatesTo = element.text.trim();
      }
    } else if (raw.startsWith('<?') && item.index !== 0) return [];
  }
  return stack.length || (messageId !== undefined && relatesTo !== messageId) ? [] : matches;
}
