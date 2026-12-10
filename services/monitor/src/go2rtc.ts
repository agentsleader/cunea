import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants, rmSync } from 'node:fs';
import { access, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import type { SoothingPcm } from './thingino-controls.ts';

interface Go2rtcOptions {
  cameraUrl: string;
  root: string;
  bin?: string;
  ports: { api: number; rtsp: number; webrtc: number };
  signal: AbortSignal;
  viewerOnly?: boolean;
}

export interface Go2rtc {
  rtspUrl: string;
  readonly running: boolean;
  request(media: 'webrtc' | 'mp4' | 'talk', signal: AbortSignal, offer?: string, guestLifetime?: AbortSignal): Promise<Response>;
  isTalkbackActive(): Promise<boolean>;
  setSoothingAudio(audio?: SoothingPcm): Promise<void>;
  stop(): Promise<void>;
}

async function serveSoothingAudio({ pcm, channels, sampleRate }: SoothingPcm) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  const path = '/' + randomBytes(24).toString('hex') + '.wav';
  const server = createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== path) return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': header.length + pcm.length });
    res.write(header);
    res.end(pcm);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  server.unref();
  const stop = () => {
    clearTimeout(expiry);
    server.close();
    server.closeAllConnections();
  };
  const expiry = setTimeout(stop, 15_000);
  expiry.unref();
  return { uri: 'http://127.0.0.1:' + (server.address() as AddressInfo).port + path, stop };
}

function withBackchannelRouting(offer?: string) {
  if (!offer) return;
  const sections = offer.split(/^m=/m);
  if (sections.length !== 2 || !sections[1].startsWith('audio ') || !/^a=sendonly\r?$/m.test(sections[1])) return;

  // go2rtc 1.10 classifies a send-only HTTP offer as an ingest producer. A
  // rejected recvonly media section selects its RTSP backchannel consumer path
  // without creating a second track or changing the browser's negotiation.
  return offer.trimEnd() + '\r\n' +
    'm=video 0 UDP/TLS/RTP/SAVPF 96\r\nc=IN IP4 0.0.0.0\r\na=mid:cunea-talk-routing\r\n' +
    'a=recvonly\r\na=rtpmap:96 VP8/90000\r\n';
}

async function reservePort(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    port: (server.address() as AddressInfo).port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function guestPorts() {
  const reservations: Awaited<ReturnType<typeof reservePort>>[] = [];
  try {
    for (let i = 0; i < 3; i++) reservations.push(await reservePort());
    return { api: reservations[0].port, rtsp: reservations[1].port, webrtc: reservations[2].port };
  } finally {
    await Promise.all(reservations.map(({ close }) => close()));
  }
}

export async function startGo2rtc({ cameraUrl, root, bin, ports, signal, viewerOnly = false }: Go2rtcOptions): Promise<Go2rtc | undefined> {
  const binary = bin ? resolve(bin) : join(root, 'bin/go2rtc');
  const apiAddress = '127.0.0.1:' + ports.api;
  const rtspAddress = '127.0.0.1:' + ports.rtsp;
  const webrtcAddress = '127.0.0.1:' + ports.webrtc;
  const password = randomBytes(24).toString('hex');
  let directory: string | undefined;
  let router: Go2rtc | undefined;

  try {
    signal.throwIfAborted();
    await access(binary, constants.X_OK);
    if (!(await stat(binary)).isFile()) return;
    directory = await mkdtemp(join(tmpdir(), 'cunea-go2rtc-'));
    const path = join(directory, 'go2rtc.yaml');
    const source = cameraUrl.split('#', 1)[0];
    const config = {
      app: { modules: ['api', 'rtsp', 'webrtc', 'mp4', 'ffmpeg', 'exec'] },
      api: {
        listen: apiAddress, local_auth: true, username: 'cunea', password,
        allow_paths: viewerOnly ? ['/api/webrtc'] : ['/api/webrtc', '/api/stream.mp4', '/api/streams'],
      },
      rtsp: { listen: rtspAddress },
      webrtc: {
        listen: webrtcAddress, candidates: [webrtcAddress], ice_servers: [],
        filters: { loopback: true, ips: ['127.0.0.1'], networks: ['udp4', 'tcp4'] },
      },
      ffmpeg: {
        rtsp: '-timeout {timeout} -user_agent go2rtc/ffmpeg -rtsp_transport tcp -i {input}',
        // Fixed headroom and a short peak limiter avoid sustained gain changes in quiet audio.
        opus: '-c:a libopus -b:a 64k -ar:a 48000 -ac:a 1 -application audio -vbr on ' +
          '-compression_level 5 -af highpass=f=80,volume=-3dB,' +
          'alimiter=limit=0.8:attack=2:release=40:level=false:latency=true',
      },
      log: { format: 'json', output: 'stdout', level: 'disabled', api: 'info', rtsp: 'info' },
      // PLAY requests a fresh keyframe on the existing camera session. Audio
      // negotiation can finish while FFmpeg starts the compatible audio track.
      streams: {
        // Both consumers share one camera session. The separate input keeps
        // FFmpeg out of its own producer list during RTSP codec negotiation.
        crib_raw: source + '#backchannel=0#keyframe=play',
        crib: ['rtsp://' + rtspAddress + '/crib_raw#backchannel=0', 'ffmpeg:crib_raw#audio=opus'],
        // Talk opens its own RTSP session and only matches the camera's audio backchannel.
        ...(!viewerOnly && { crib_talk: source + '#backchannel=1#media=audio' }),
      },
    };
    // JSON is YAML-compatible. Escape go2rtc's variable syntax in literal URLs.
    await writeFile(path, JSON.stringify(config).replaceAll('${', '\\u0024{'), { mode: 0o600, flag: 'wx' });
    signal.throwIfAborted();

    const env = { PATH: process.env.PATH };
    const child = spawn(binary, ['-c', path], { env, stdio: ['ignore', 'pipe', 'ignore'] });
    const output = createInterface({ input: child.stdout });
    let resolveReady: (ready: boolean) => void;
    const ready = new Promise<boolean>((resolve) => { resolveReady = resolve; });
    const listening = new Set<string>();
    output.on('line', (line) => {
      // Only observe the listener announcements. Camera errors can contain the source URL.
      try {
        const { message, addr } = JSON.parse(line);
        if (message === '[api] listen' && addr === apiAddress) listening.add('api');
        if (message === '[rtsp] listen' && addr === rtspAddress) listening.add('rtsp');
        if (listening.size === 2) resolveReady(true);
      } catch {
        // Discard anything outside the structured startup messages.
      }
    });
    const drainLogs = () => {
      output.close();
      child.stdout.resume();
    };
    let running = true;
    let shutdown: Promise<void> | undefined;
    let pendingAudio = Promise.resolve();
    let audioSource: Awaited<ReturnType<typeof serveSoothingAudio>> | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    const guestRelays = new Map<AbortSignal, Promise<Go2rtc | undefined>>();
    function guestRelay(lifetime: AbortSignal) {
      lifetime.throwIfAborted();
      const cached = guestRelays.get(lifetime);
      if (cached) return cached;
      // The bundled WebRTC egress API provides no per-peer teardown endpoint. A private relay
      // for this link lets the service terminate media even if a guest ignores its SSE disconnect.
      const guest = guestPorts().then((ports) => startGo2rtc({
        cameraUrl: 'rtsp://' + rtspAddress + '/crib_raw', root, bin, ports, signal: lifetime, viewerOnly: true,
      }));
      guestRelays.set(lifetime, guest);
      const stop = () => {
        guestRelays.delete(lifetime);
        void guest.then((relay) => relay?.stop()).catch(() => undefined);
      };
      lifetime.addEventListener('abort', stop, { once: true });
      void guest.then((relay) => {
        if (!relay || lifetime.aborted) {
          lifetime.removeEventListener('abort', stop);
          stop();
        }
      }).catch(() => {
        lifetime.removeEventListener('abort', stop);
        guestRelays.delete(lifetime);
      });
      return guest;
    }
    const killOnExit = () => {
      child.kill('SIGKILL');
      rmSync(directory!, { recursive: true, force: true });
    };
    child.once('error', () => resolveReady(false));
    const closed = new Promise<void>((resolveClose) => {
      child.once('close', () => {
        running = false;
        audioSource?.stop();
        resolveReady(false);
        clearTimeout(killTimer);
        process.off('exit', killOnExit);
        resolveClose();
      });
    });
    process.once('exit', killOnExit);

    const authorization = 'Basic ' + Buffer.from('cunea:' + password).toString('base64');
    async function playAudio(source = '') {
      const query = new URLSearchParams({ dst: 'crib_talk', src: source });
      const response = await fetch('http://' + apiAddress + '/api/streams?' + query, {
        method: 'POST', headers: { authorization }, signal: AbortSignal.timeout(5_000), redirect: 'error',
      });
      await response.body?.cancel();
      if (!response.ok) throw new Error('The camera speaker is unavailable.');
    }

    async function stopAudio() {
      if (!audioSource) return;
      audioSource.stop();
      await playAudio();
      audioSource = undefined;
    }

    router = {
      get running() { return running && !shutdown; },
      rtspUrl: 'rtsp://' + rtspAddress + '/crib_raw',
      async request(media, requestSignal, offer, guestLifetime) {
        if (guestLifetime) {
          if (media !== 'webrtc' || viewerOnly) return new Response(null, { status: 403 });
          const relay = await guestRelay(guestLifetime);
          requestSignal.throwIfAborted();
          guestLifetime.throwIfAborted();
          if (!relay?.running) return new Response(null, { status: 503 });
          return relay.request('webrtc', AbortSignal.any([requestSignal, guestLifetime]), offer);
        }
        if (viewerOnly && media !== 'webrtc') return new Response(null, { status: 403 });
        const isSdp = media !== 'mp4';
        if (media === 'talk') {
          offer = withBackchannelRouting(offer);
          if (!offer) return new Response(null, { status: 400 });
        }
        const endpoint = isSdp
          ? '/api/webrtc?src=' + (media === 'talk' ? 'crib_talk' : 'crib')
          : '/api/stream.mp4?src=crib_raw&video=h264&audio=aac';
        const response = await fetch('http://' + apiAddress + endpoint, {
          method: isSdp ? 'POST' : 'GET',
          headers: isSdp ? { authorization, 'Content-Type': 'application/sdp' } : { authorization },
          body: isSdp ? offer : undefined, signal: requestSignal, redirect: 'error',
        });
        if (media !== 'talk') return response;
        if (!response.ok || response.headers.get('Content-Type') !== 'application/sdp') {
          // go2rtc may include an RTSP URL in error responses.
          await response.body?.cancel();
          return new Response(null, { status: response.ok ? 502 : response.status });
        }
        // Remove the rejected section from the answer to the browser's original offer.
        const [answer] = (await response.text()).split(/^m=video /m, 1);
        return new Response(answer, { status: response.status, headers: { 'Content-Type': 'application/sdp' } });
      },
      async isTalkbackActive() {
        const response = await fetch('http://' + apiAddress + '/api/streams?src=crib_talk', {
          headers: { authorization }, signal: AbortSignal.timeout(2_000), redirect: 'error',
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error('The camera speaker is unavailable.');
        }
        const stream = await response.json() as { consumers?: { protocol?: string; format_name?: string }[] };
        return stream.consumers?.some(({ protocol, format_name }) =>
          protocol?.startsWith('http') && format_name === 'webrtc/whep') ?? false;
      },
      setSoothingAudio(audio) {
        const result = pendingAudio.then(async () => {
          if (!running || shutdown) throw new Error('The camera speaker is unavailable.');
          await stopAudio();
          if (!audio || shutdown) return;
          audioSource = await serveSoothingAudio(audio);
          try {
            await playAudio('ffmpeg:' + audioSource.uri + '#audio=auto#input=file');
          } catch (error) {
            // Closing the source also prevents a late FFmpeg start after a timeout.
            audioSource.stop();
            throw error;
          }
        });
        pendingAudio = result.catch(() => undefined);
        return result;
      },
      stop() {
        for (const guest of guestRelays.values()) void guest.then((relay) => relay?.stop()).catch(() => undefined);
        guestRelays.clear();
        shutdown ??= pendingAudio.then(async () => {
          if (running) {
            await stopAudio().catch(() => undefined);
            child.kill('SIGTERM');
            killTimer = setTimeout(() => child.kill('SIGKILL'), 1_000);
            killTimer.unref();
          }
          await closed;
        });
        return shutdown;
      },
    };

    try {
      if (!(await Promise.race([ready, delay(4_000, false, { signal, ref: false })]))) {
        await router.stop();
        return;
      }
    } finally {
      drainLogs();
    }
    return router;
  } catch {
    await router?.stop();
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true });
  }
}
