import { createHash, randomBytes } from 'node:crypto';
import { connect, createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { Transform } from 'node:stream';
import { connect as connectTls } from 'node:tls';
import type { TLSSocket } from 'node:tls';
import { setTimeout as delay } from 'node:timers/promises';
import type { CameraProfile } from '@cunea/shared';
import type { StreamCredentials } from './camera-secrets.ts';
import { cameraStreamUrl } from './cameras.ts';
import { ThinginoError } from './thingino.ts';
import { createPinnedTlsOptions } from './tls-pin.ts';
import type { CameraCertPins } from './tls-pin.ts';

const authMessage = 'Wrong camera username or password. For Thingino cameras, try thingino / thingino unless you changed it.';
const unreachableMessage = 'Couldn’t reach this camera on your Wi-Fi. Make sure it’s plugged in and on the same network.';
const method = 'DESCRIBE';

function authorization(headers: string, uri: string, { username, password }: StreamCredentials) {
  const challenges = Array.from(headers.matchAll(/^WWW-Authenticate:[ \t]*([^\r\n]+)/gim),
    ([, value]) => value);
  for (const challenge of challenges) {
    const digest = /(?:^|,\s*)Digest\s+(.+)/i.exec(challenge)?.[1];
    if (!digest) continue;
    const parameters = new Map(Array.from(digest.matchAll(/([\w-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^,\s]+))/g),
      ([, name, quoted, token]) => [name.toLowerCase(), quoted?.replace(/\\(.)/g, '$1') ?? token]));
    const realm = parameters.get('realm');
    const nonce = parameters.get('nonce');
    const algorithm = parameters.get('algorithm') ?? 'MD5';
    const hashName = { md5: 'md5', 'sha-256': 'sha256', 'sha-512-256': 'sha512-256' }[
      algorithm.toLowerCase().replace(/-sess$/, '')];
    const options = parameters.get('qop')?.split(',').map((value) => value.trim().toLowerCase());
    const qop = options?.find((value) => value === 'auth') ?? options?.find((value) => value === 'auth-int');
    if (!nonce || realm === undefined || !hashName || (options && !qop)) continue;
    const cnonce = randomBytes(12).toString('hex');
    const nc = '00000001';
    const hash = (value: string) => createHash(hashName).update(value).digest('hex');
    const session = /-sess$/i.test(algorithm);
    const secret = hash(username + ':' + realm + ':' + password);
    const identity = session ? hash(secret + ':' + nonce + ':' + cnonce) : secret;
    const request = hash(method + ':' + uri + (qop === 'auth-int' ? ':' + hash('') : ''));
    const response = hash([identity, nonce, ...(qop ? [nc, cnonce, qop] : []), request].join(':'));
    const quote = (value: string) => '"' + value.replace(/["\\]/g, '\\$&') + '"';
    const fields = [
      'username=' + quote(username), 'realm=' + quote(realm), 'nonce=' + quote(nonce),
      'uri=' + quote(uri), 'response=' + quote(response), 'algorithm=' + algorithm,
    ];
    const opaque = parameters.get('opaque');
    if (opaque !== undefined) fields.push('opaque=' + quote(opaque));
    if (qop) fields.push('qop=' + qop, 'nc=' + nc);
    if (qop || session) fields.push('cnonce=' + quote(cnonce));
    return 'Digest ' + fields.join(', ');
  }
  if (challenges.some((challenge) => /(?:^|,\s*)Basic\b/i.test(challenge))) {
    return 'Basic ' + Buffer.from(username + ':' + password).toString('base64');
  }
}

const tlsPort = (url: URL) => Number(url.port) || 322;

function openRtspTls(url: URL, servername: string | undefined, pins: CameraCertPins | undefined, signal: AbortSignal) {
  const host = servername ?? url.hostname;
  return new Promise<TLSSocket>((resolve, reject) => {
    if (pins?.get(host)) {
      createPinnedTlsOptions(host, pins, servername).createConnection({ port: tlsPort(url), signal },
        (error, socket) => error ? reject(error) : resolve(socket));
      return;
    }
    const socket = connectTls({ host: url.hostname, port: tlsPort(url), servername, rejectUnauthorized: true });
    const onAbort = () => socket.destroy(signal.reason);
    socket.once('error', reject);
    socket.once('close', () => {
      signal.removeEventListener('abort', onAbort);
      reject(new Error('Camera closed the TLS connection.'));
    });
    socket.once('secureConnect', () => {
      signal.removeEventListener('abort', onAbort);
      resolve(socket);
    });
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

export function probeRtsp(url: URL, credentials: StreamCredentials, signal: AbortSignal, servername?: string,
  pins?: CameraCertPins) {
  const endpoint = { host: url.hostname, port: Number(url.port) || (url.protocol === 'rtsps:' ? 322 : 554) };
  const uri = new URL(url);
  uri.username = '';
  uri.password = '';

  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    let socket: ReturnType<typeof connect> | undefined;
    let received = Buffer.alloc(0);
    let sequence = 0;
    let authenticate: string | undefined;
    let done = false;

    function finish(error?: ThinginoError) {
      if (done) return;
      done = true;
      signal.removeEventListener('abort', unavailable);
      socket?.destroy();
      if (error) reject(error);
      else resolve();
    }

    function unavailable() {
      finish(new ThinginoError(502, unreachableMessage));
    }

    function send() {
      const headers = [
        method + ' ' + uri.href + ' RTSP/1.0', 'CSeq: ' + ++sequence,
        'User-Agent: Cunea', 'Accept: application/sdp',
      ];
      if (authenticate) headers.push('Authorization: ' + authenticate);
      socket!.write(headers.join('\r\n') + '\r\n\r\n');
    }

    function receive(chunk: Buffer) {
      received = Buffer.concat([received, chunk]);
      if (received.length > 64 * 1024) return unavailable();
      const end = received.indexOf('\r\n\r\n');
      if (end < 0) return;
      const headers = received.toString('latin1', 0, end);
      const status = Number(/^RTSP\/\d\.\d (\d{3})\b/.exec(headers)?.[1]);
      if (status === 200) return finish();
      if (status !== 401) return unavailable();
      const contentLength = Number(/^Content-Length:[ \t]*(\d+)\s*$/im.exec(headers)?.[1] ?? 0);
      if (received.length < end + 4 + contentLength) return;
      received = Buffer.alloc(0);
      if (!authenticate && credentials.username) {
        authenticate = authorization(headers, uri.href, credentials);
        if (authenticate) {
          if (/^Connection:[ \t]*close\s*$/im.test(headers)) {
            socket!.off('close', unavailable);
            socket!.destroy();
            dial();
          } else send();
          return;
        }
      }
      finish(new ThinginoError(401, authMessage));
    }

    function attach(next: ReturnType<typeof connect>) {
      if (done) return next.destroy();
      socket = next;
      next.on('error', unavailable);
      next.once('close', unavailable);
      next.on('data', receive);
    }

    function dial() {
      if (url.protocol !== 'rtsps:') {
        attach(connect(endpoint, send));
        return;
      }
      void openRtspTls(url, servername, pins, signal).then((next) => {
        attach(next);
        if (!done) send();
      }, (error: Error) => {
        const message = error.message.startsWith('Camera TLS certificate') ? error.message :
          'Could not verify the camera’s encrypted stream. Check its certificate in Advanced security.';
        finish(new ThinginoError(502, message));
      });
    }

    dial();
    signal.addEventListener('abort', unavailable, { once: true });
  });
}

export async function verifyCameraStream(profile: CameraProfile, credentials: StreamCredentials, signal: AbortSignal,
  pins?: CameraCertPins) {
  const deadline = new AbortController();
  const probeSignal = AbortSignal.any([signal, deadline.signal]);
  try {
    const url = await Promise.race([
      cameraStreamUrl(profile, credentials),
      delay(4_500, undefined, { signal: probeSignal, ref: false }).then(() => {
        deadline.abort();
        throw new ThinginoError(502, unreachableMessage);
      }),
    ]);
    await probeRtsp(new URL(url), credentials, probeSignal, profile.host.endsWith('.local') ? profile.host : undefined, pins);
    return url;
  } catch (error) {
    if (error instanceof ThinginoError) throw error;
    throw new ThinginoError(502, unreachableMessage);
  } finally {
    deadline.abort();
  }
}

// go2rtc follows RTSP redirects itself. Block them before a client can leave the verified connection.
function verifiedRtspResponses() {
  let partial: Buffer = Buffer.alloc(0);
  let bodyBytes = 0;
  return new Transform({
    transform(incoming: Buffer, _encoding, done) {
      let chunk = partial.length ? Buffer.concat([partial, incoming]) : incoming;
      partial = Buffer.alloc(0);
      while (chunk.length) {
        if (bodyBytes) {
          const size = Math.min(bodyBytes, chunk.length);
          this.push(chunk.subarray(0, size));
          chunk = chunk.subarray(size);
          bodyBytes -= size;
          continue;
        }
        const interleaved = chunk[0] === 0x24;
        const separator = interleaved ? -1 : chunk.indexOf('\r\n\r\n');
        const headerBytes = interleaved ? 4 : separator + 4;
        if ((interleaved && chunk.length < 4) || (!interleaved && separator < 0)) {
          if (chunk.length > 64 * 1024) return done(new Error('Camera RTSP headers were too large.'));
          partial = chunk;
          break;
        }
        if (interleaved) {
          bodyBytes = chunk.readUInt16BE(2);
        } else {
          const header = chunk.toString('latin1', 0, separator);
          if (/^RTSP\/\d\.\d 3\d\d\b/.test(header)) return done(new Error('Camera RTSP redirects are unavailable.'));
          bodyBytes = Number(/^Content-Length:[ \t]*(\d+)\r?$/im.exec(header)?.[1] ?? 0);
          if (!Number.isSafeInteger(bodyBytes)) return done(new Error('Camera RTSP body length was invalid.'));
        }
        this.push(chunk.subarray(0, headerBytes));
        chunk = chunk.subarray(headerBytes);
      }
      done();
    },
  });
}

/** go2rtc and FFmpeg use loopback RTSP, while every connection to the camera uses verified TLS. */
export async function relayRtspTls(source: URL, host: string, pins: CameraCertPins) {
  const connections = new Set<ReturnType<typeof connect>>();
  const relay = createServer((client) => {
    connections.add(client);
    const controller = new AbortController();
    const close = () => client.destroy();
    client.on('error', close);
    client.once('close', () => {
      connections.delete(client);
      controller.abort();
    });
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(6_000)]);
    void openRtspTls(source, host.endsWith('.local') ? host : undefined, pins, signal).then((camera) => {
      if (client.destroyed) return camera.destroy();
      camera.on('error', close);
      camera.once('close', close);
      const responses = verifiedRtspResponses();
      responses.once('error', close);
      client.once('close', () => {
        camera.destroy();
        responses.destroy();
      });
      client.pipe(camera).pipe(responses).pipe(client);
    }, close);
  });
  await new Promise<void>((resolve, reject) => {
    relay.once('error', reject);
    relay.listen(0, '127.0.0.1', resolve);
  });
  const url = new URL(source.href.replace(/^rtsps:/, 'rtsp:'));
  url.host = '127.0.0.1:' + (relay.address() as AddressInfo).port;
  return {
    url: url.href,
    stop() {
      relay.close();
      for (const client of connections) client.destroy();
    },
  };
}
