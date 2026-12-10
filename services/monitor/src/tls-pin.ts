import { chmod, readFile } from 'node:fs/promises';
import type { ClientRequestArgs } from 'node:http';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { connect } from 'node:tls';
import type { ConnectionOptions, TLSSocket } from 'node:tls';
import { writePrivateJson } from './camera-secrets.ts';
import { resolveCameraAddress, validateCameraHost } from './thingino.ts';

const defaultPath = () => join(homedir(), '.cunea', 'camera-certs.json');
const missingPin = 'Camera TLS certificate is not trusted. Verify the camera before trusting its certificate.';
const mismatch = 'Camera TLS certificate changed — verify the camera before trusting the new certificate.';
const missingFingerprint = 'Camera did not present a valid SHA-256 TLS certificate fingerprint.';

export interface CameraCertPin {
  sha256: string;
  firstSeenAt: string;
  subject?: string;
}

interface PeerCertificate {
  fingerprint256?: string;
  subject?: unknown;
}

type Verification = { valid: true } | { valid: false; error: string };

function normalizeFingerprint(value: unknown) {
  if (typeof value !== 'string') return undefined;
  const fingerprint = value.trim();
  if (!/^(?:[a-f\d]{64}|(?:[a-f\d]{2}:){31}[a-f\d]{2})$/i.test(fingerprint)) return undefined;
  return fingerprint.replaceAll(':', '').toUpperCase();
}

/** Use open() to load persisted pins, or construct an in-memory store. */
export class CameraCertPins {
  #pins = new Map<string, CameraCertPin>();
  #pending: Promise<void> = Promise.resolve();
  #path?: string;

  static async open(path = defaultPath()) {
    const store = new CameraCertPins();
    store.#path = path;
    try {
      const data = JSON.parse(await readFile(path, 'utf8'));
      if (data?.version !== 1 || !data.pins || typeof data.pins !== 'object' || Array.isArray(data.pins)) {
        throw new Error();
      }
      for (const [host, value] of Object.entries(data.pins)) {
        const pin = value as Partial<CameraCertPin> | null;
        const sha256 = normalizeFingerprint(pin?.sha256);
        if (!sha256 || typeof pin?.firstSeenAt !== 'string' || !Number.isFinite(Date.parse(pin.firstSeenAt)) ||
            (pin.subject !== undefined && typeof pin.subject !== 'string') || validateCameraHost(host) !== host) {
          throw new Error();
        }
        store.#pins.set(host, { sha256, firstSeenAt: pin.firstSeenAt, ...(pin.subject !== undefined && { subject: pin.subject }) });
      }
      await chmod(dirname(path), 0o700);
      await chmod(path, 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Error('Cunea could not read the saved camera TLS pins.');
      }
    }
    return store;
  }

  get(host: string): CameraCertPin | undefined {
    const pin = this.#pins.get(validateCameraHost(host));
    return pin && { ...pin };
  }

  /** Records the first certificate for a host and returns the existing pin if another request won. */
  async pin(host: string, peer: PeerCertificate): Promise<CameraCertPin> {
    const key = validateCameraHost(host);
    const sha256 = normalizeFingerprint(peer.fingerprint256);
    if (!sha256) throw new Error(missingFingerprint);
    const subject = typeof peer.subject === 'string' ? peer.subject : undefined;
    return this.#update(async () => {
      const existing = this.#pins.get(key);
      if (existing) return { ...existing };
      const pin = { sha256, firstSeenAt: new Date().toISOString(), ...(subject !== undefined && { subject }) };
      const next = new Map(this.#pins).set(key, pin);
      await this.#save(next);
      return { ...pin };
    });
  }

  async unpin(host: string): Promise<boolean> {
    const key = validateCameraHost(host);
    return this.#update(async () => {
      const next = new Map(this.#pins);
      if (!next.delete(key)) return false;
      await this.#save(next);
      return true;
    });
  }

  #update<T>(update: () => Promise<T>) {
    const result = this.#pending.then(update);
    this.#pending = result.then(() => undefined, () => undefined);
    return result;
  }

  async #save(next: Map<string, CameraCertPin>) {
    try {
      if (this.#path) await writePrivateJson(this.#path, { version: 1, pins: Object.fromEntries(next) });
    } catch {
      throw new Error('Cunea could not save the camera TLS pins.');
    }
    this.#pins = next;
  }
}

function checkPin(pin: CameraCertPin | undefined, fingerprint: string): Verification {
  if (!pin) return { valid: false, error: missingPin };
  return pin.sha256 === fingerprint ? { valid: true } : { valid: false, error: mismatch };
}

export async function verifyPinnedPeerCertificate(
  host: string,
  peerCert: PeerCertificate,
  pins: CameraCertPins,
  options?: { trustOnFirstUse?: boolean },
): Promise<Verification> {
  const fingerprint = normalizeFingerprint(peerCert.fingerprint256);
  if (!fingerprint) return { valid: false, error: missingFingerprint };
  const existing = pins.get(host);
  if (existing || options?.trustOnFirstUse !== true) return checkPin(existing, fingerprint);
  const pin = await pins.pin(host, { fingerprint256: fingerprint, subject: peerCert.subject });
  return checkPin(pin, fingerprint);
}

type CameraLookup = NonNullable<Parameters<typeof resolveCameraAddress>[1]>;
type SocketCallback = (error: Error | null, socket: TLSSocket) => void;

function checkedPort(port: number) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RangeError('Enter a valid camera TLS port.');
  return port;
}

function waitForAbort<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    void task.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

async function openLanTls(
  host: string,
  port: number,
  servername: string,
  verify: (socket: TLSSocket) => void,
  signal?: AbortSignal,
  resolve?: CameraLookup,
): Promise<TLSSocket> {
  checkedPort(port);
  const timeout = AbortSignal.timeout(6000);
  const handshakeSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  handshakeSignal.throwIfAborted();
  const address = await waitForAbort(resolveCameraAddress(host, resolve), handshakeSignal);
  handshakeSignal.throwIfAborted();

  return new Promise((resolveSocket, reject) => {
    // The probe sends no application data. The pinned transport hands over the
    // socket only after verify has accepted the certificate on this connection.
    const socket = connect({ host: address, port, servername, rejectUnauthorized: false });
    const cleanup = () => handshakeSignal.removeEventListener('abort', onAbort);
    const fail = (error: Error) => {
      cleanup();
      socket.destroy();
      reject(error);
    };
    const onAbort = () => fail(handshakeSignal.reason);
    const onClose = () => fail(new Error('Camera closed the TLS connection during the handshake.'));
    handshakeSignal.addEventListener('abort', onAbort, { once: true });
    socket.once('error', fail);
    socket.once('close', onClose);
    socket.once('secureConnect', () => {
      try {
        verify(socket);
      } catch (error) {
        fail(error as Error);
        return;
      }
      cleanup();
      socket.removeListener('error', fail);
      socket.removeListener('close', onClose);
      resolveSocket(socket);
    });
  });
}

/** Collects the certificate without sending credentials or making a trust decision. */
export async function probeTlsCertificate(host: string, port: number, signal?: AbortSignal, resolve?: CameraLookup) {
  const camera = validateCameraHost(host);
  const socket = await openLanTls(camera, port, isIP(camera) ? '' : camera, () => {}, signal, resolve);
  try {
    const certificate = socket.getPeerX509Certificate();
    if (!certificate || !normalizeFingerprint(certificate.fingerprint256)) throw new Error(missingFingerprint);
    return { fingerprint256: certificate.fingerprint256, subject: certificate.subject };
  } finally {
    socket.destroySoon();
  }
}

export interface PinnedTlsOptions extends ConnectionOptions {
  defaultPort: 443;
  createConnection(options: Pick<ClientRequestArgs, 'port' | 'signal'>, callback: SocketCallback): undefined;
}

/**
 * Spread into https.request options with the default agent option left unset.
 * For raw RTSPS, call createConnection({ port, signal }, callback) and use the
 * returned socket from the callback. tls.connect(options) uses ordinary CA
 * verification and cannot authenticate a self-signed peer from its hash alone.
 */
export function createPinnedTlsOptions(host: string, pins: CameraCertPins, servername?: string): PinnedTlsOptions {
  const camera = validateCameraHost(host);
  const name = servername ?? camera;
  const sni = isIP(name) ? '' : name;
  const checkServerIdentity: NonNullable<ConnectionOptions['checkServerIdentity']> = (_, cert) => {
    const fingerprint = normalizeFingerprint(cert.fingerprint256);
    if (!fingerprint) return new Error(missingFingerprint);
    const result = checkPin(pins.get(camera), fingerprint);
    return result.valid ? undefined : new Error(result.error);
  };
  return {
    host: camera,
    defaultPort: 443,
    servername: sni,
    rejectUnauthorized: true,
    checkServerIdentity,
    lookup: (_, options, callback) => {
      void resolveCameraAddress(camera).then(
        (address) => options.all ? callback(null, [{ address, family: 4 }]) : callback(null, address, 4),
        (error: Error) => callback(error, '', 4),
      );
    },
    createConnection: (options, callback) => {
      // Node's HTTPS callback type requires a socket, but failed connections supply only an error.
      const reject = callback as (error: Error) => void;
      if (!pins.get(camera)) {
        reject(new Error(missingPin));
        return undefined;
      }
      void openLanTls(camera, Number(options.port ?? 443), sni, (socket) => {
        const error = checkServerIdentity(camera, socket.getPeerCertificate());
        if (error) throw error;
      }, options.signal).then((socket) => callback(null, socket), reject);
      return undefined;
    },
  };
}
