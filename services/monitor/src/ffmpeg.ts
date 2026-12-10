import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { VideoFrame } from './detectors.ts';

export type VideoInput = { kind: 'clip'; path: string } | { kind: 'rtsp'; url: string; fastProbe?: boolean; fullResolution?: boolean };

const jpegStart = Buffer.from([0xff, 0xd8]);
const jpegEnd = Buffer.from([0xff, 0xd9]);

export function readFrames(
  input: VideoInput,
  sampleMs: number,
  onFrame: (frame: VideoFrame) => void,
  onClose: (complete: boolean) => void,
): () => void {
  const sourceArgs = input.kind === 'clip'
    ? ['-re', '-i', input.path]
    : ['-rtsp_transport', 'tcp', '-timeout', '15000000',
       ...(input.fastProbe
         ? ['-analyzeduration', '100000', '-probesize', '65536', '-thread_type', 'slice']
         : ['-analyzeduration', '1000000', '-probesize', '1000000']),
       '-i', input.url];
  // select preserves source PTS. An fps filter can invent timestamps for repeated frames.
  const filters = [
    'select=isnan(prev_selected_t)+gte(t-prev_selected_t\\,' + (sampleMs / 1000) + ')',
    ...(input.kind === 'rtsp' && input.fullResolution ? [] : ['scale=w=min(768\\,iw):h=-2']),
    'showinfo=checksum=0',
  ];
  const ffmpeg = spawn('ffmpeg', [
    '-hide_banner', '-nostdin', '-nostats',
    ...sourceArgs, '-map', '0:v:0', '-an', '-sn', '-dn',
    '-vf', filters.join(','), '-fps_mode', 'passthrough',
    '-threads', '1', '-c:v', 'mjpeg', '-q:v', '4', '-f', 'image2pipe', 'pipe:1',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  let buffer: Buffer = Buffer.alloc(0);
  let stopped = false;
  let killTimer: NodeJS.Timeout | undefined;
  const times: number[] = [];
  const images: Buffer[] = [];
  const lines = createInterface({ input: ffmpeg.stderr });

  function flush() {
    while (!stopped && times.length && images.length) {
      const frameMs = times.shift()!;
      const jpeg = images.shift()!;
      if (Number.isFinite(frameMs)) onFrame({ frameMs, jpeg });
    }
    if (!stopped && Math.max(times.length, images.length) > 64) {
      stop();
      onClose(false);
    }
  }

  lines.on('line', (line) => {
    const match = line.match(/Parsed_showinfo.*\bn:\s*\d+.*\bpts_time:(\S+)/);
    if (stopped || !match) return;
    times.push(Number(match[1]) * 1000);
    flush();
  });
  ffmpeg.stdout.on('data', (chunk: Buffer) => {
    if (stopped) return;
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length) {
      const start = buffer.indexOf(jpegStart);
      if (start < 0) {
        buffer = buffer.subarray(-1);
        break;
      }
      if (start > 0) buffer = buffer.subarray(start);
      const end = buffer.indexOf(jpegEnd, 2);
      if (end < 0) break;
      images.push(buffer.subarray(0, end + 2));
      buffer = buffer.subarray(end + 2);
    }
    flush();
  });
  ffmpeg.once('error', () => {
    if (stopped) return;
    stopped = true;
    onClose(false);
  });
  ffmpeg.once('close', (code) => {
    clearTimeout(killTimer);
    if (stopped) return;
    stopped = true;
    onClose(code === 0 && !times.length && !images.length);
  });

  function stop() {
    if (stopped) return;
    stopped = true;
    ffmpeg.kill('SIGTERM');
    killTimer = setTimeout(() => ffmpeg.kill('SIGKILL'), 1_000);
    killTimer.unref();
  }

  return stop;
}

export function captureLivePhoto(url: string, signal: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
    deadline.throwIfAborted();
    function cancel() {
      stop();
      reject(deadline.reason);
    }
    const stop = readFrames({ kind: 'rtsp', url, fullResolution: true }, 500, ({ jpeg }) => {
      deadline.removeEventListener('abort', cancel);
      stop();
      resolve(jpeg);
    }, () => {
      deadline.removeEventListener('abort', cancel);
      reject(new Error('The camera could not capture a photo.'));
    });
    deadline.addEventListener('abort', cancel, { once: true });
  });
}
