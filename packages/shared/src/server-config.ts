type MonitorServerValidation = { ok: true; url: string } | { ok: false; error: string };

function isMonitorHost(host: string): boolean {
  if (host === 'localhost') return true;

  if (/(?:\.local|\.ts\.net)$/.test(host)) {
    return host.length <= 253 && host.split('.').every((label) =>
      /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
  }

  const octets = host.split('.');
  if (octets.length !== 4 || !octets.every((octet) => /^(0|[1-9]\d{0,2})$/.test(octet) && Number(octet) <= 255)) {
    return false;
  }
  const [first, second] = octets.map(Number);
  return host === '127.0.0.1' || first === 10 ||
    (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168);
}

/** A monitor address is an origin, with an optional trailing slash. */
export function validateMonitorServerUrl(input: string): MonitorServerValidation {
  // Parse only the supported authority form. React Native's URL differs from the browser's.
  const match = /^(https?):\/\/([a-z0-9.-]+)(?::(\d{1,5}))?\/?$/i.exec(input.trim());
  if (!match) {
    return { ok: false, error: 'Enter an HTTP or HTTPS server address without credentials, a path, or a query.' };
  }

  const [, scheme, rawHost, rawPort] = match;
  const host = rawHost.toLowerCase();
  if (!isMonitorHost(host)) {
    return { ok: false, error: 'Use a local, private IPv4, or Tailscale server address.' };
  }
  const port = rawPort ? Number(rawPort) : undefined;
  if (port !== undefined && (port < 1 || port > 65_535)) {
    return { ok: false, error: 'Enter a port between 1 and 65535.' };
  }
  return { ok: true, url: `${scheme.toLowerCase()}://${host}${port === undefined ? '' : `:${port}`}` };
}

/** Resolve a relative endpoint against a configured monitor origin, or keep it relative for web. */
export function resolveServerUrl(path: string, baseUrl?: string): string {
  if (/^[a-z][a-z\d+.-]*:|^\/\/|[\\\u0000-\u001f\u007f]/i.test(path) || path.trim() !== path) {
    throw new TypeError('Expected a relative monitor path.');
  }
  if (!baseUrl?.trim()) return path;

  const server = validateMonitorServerUrl(baseUrl);
  if (!server.ok) throw new TypeError(server.error);
  return `${server.url}${path.startsWith('/') ? path : `/${path}`}`;
}
