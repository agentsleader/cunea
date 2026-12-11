import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { CribRoi } from '@cunea/shared';
import {
  BreathingAnalyzer, DEFAULT_BREATHING_VIDEO, GrayFrameReader, cribPixelBounds, grayVideoOutputArgs,
} from './breathing.ts';
import type { BreathingReading } from './breathing.ts';

const usage = `Usage: node services/monitor/src/breathing-cli.ts --clip <path> [--roi x,y,w,h]
       node services/monitor/src/breathing-cli.ts --simulated [--bpm 36] [--roi x,y,w,h]

ROI coordinates are normalized to the frame. JSON is written to stdout and a human summary to stderr.
`;

const format = DEFAULT_BREATHING_VIDEO;

function parseRoi(value: string | undefined): CribRoi | null {
  if (value === undefined) return null;
  const fields = value.split(',').map((field) => field.trim());
  if (fields.length !== 4 || fields.some((field) => !field || !Number.isFinite(Number(field)))) {
    throw new Error('--roi requires four numbers in x,y,w,h order.');
  }
  const [x, y, w, h] = fields.map(Number);
  return { x, y, w, h };
}

function simulate(bpm: number, roi: CribRoi | null, onFrame: (gray: Uint8Array) => void): void {
  const { width, height, fps } = format;
  const { left, top, right, bottom } = cribPixelBounds(width, height, roi);
  const x0 = left + Math.floor((right - left) / 4);
  const x1 = left + Math.ceil((right - left) / 2);
  const y0 = top + Math.floor((bottom - top) / 4);
  const y1 = top + Math.ceil((bottom - top) / 2);
  const gray = new Uint8Array(width * height).fill(112);
  for (let frame = 0; frame < 24 * fps; frame++) {
    const luma = 128 + 3 * Math.sin(2 * Math.PI * bpm / 60 * frame / fps);
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        // Spatial dithering lets a patch mean move by fractions of a gray level.
        gray[y * width + x] = Math.floor(luma + ((x + 3 * y) % 16) / 16);
      }
    }
    onFrame(gray);
  }
}

async function decodeClip(path: string, onFrame: (gray: Uint8Array) => void): Promise<void> {
  const child = spawn('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-xerror', '-protocol_whitelist', 'file',
    '-threads', '1', '-i', resolve(path), ...grayVideoOutputArgs(format),
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  const frames = new GrayFrameReader(format.width * format.height);
  let diagnostics = '';
  let spawnError: Error | undefined;
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { diagnostics = (diagnostics + chunk).slice(-2_000); });
  child.once('error', (error) => { spawnError = error; });
  const closed = new Promise<number | null>((done) => child.once('close', done));
  try {
    for await (const chunk of child.stdout) frames.push(chunk as Buffer, onFrame);
    const code = await closed;
    if (spawnError) throw spawnError;
    if (code !== 0) throw new Error(`FFmpeg could not decode the clip (${code}). ${diagnostics.trim()}`.trim());
    if (frames.remainingBytes) throw new Error('FFmpeg produced an incomplete grayscale frame.');
  } finally {
    if (child.exitCode === null && child.signalCode === null && !spawnError) child.kill('SIGKILL');
    await closed;
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    clip: { type: 'string' }, simulated: { type: 'boolean' }, bpm: { type: 'string' },
    roi: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) {
    process.stdout.write(usage);
    return;
  }
  const { clip, simulated } = values;
  if (Boolean(clip) === Boolean(simulated)) throw new Error('Choose either --clip <path> or --simulated.');
  if (!simulated && values.bpm !== undefined) throw new Error('--bpm applies to --simulated.');
  const bpm = Number(values.bpm ?? 36);
  if (!Number.isFinite(bpm) || bpm < 18 || bpm > 72) throw new Error('--bpm must be between 18 and 72.');

  const cribRoi = parseRoi(values.roi);
  const analyzer = new BreathingAnalyzer({ ...format, cribRoi });
  const framesByState = { calibrating: 0, steady: 0, motion: 0, paused_or_uncertain: 0 };
  let frameCount = 0;
  let lastSteady: BreathingReading | undefined;
  function analyze(gray: Uint8Array): void {
    const reading = analyzer.pushFrame(gray, frameCount * 1000 / format.fps);
    framesByState[reading.state]++;
    frameCount++;
    if (reading.state === 'steady') lastSteady = reading;
  }

  if (clip) await decodeClip(clip, analyze);
  else simulate(bpm, cribRoi, analyze);
  if (!frameCount) throw new Error('No video frames were decoded.');

  const reading = analyzer.getReading();
  console.log(JSON.stringify({
    mode: clip ? 'clip' : 'simulated', frameCount, framesByState, ...reading,
    ...(lastSteady && reading.state !== 'steady' && { lastSteady }),
  }));
  const rate = reading.breathsPerMinute === null ? 'rate unavailable' : `${reading.breathsPerMinute.toFixed(1)} breaths/min`;
  const state = reading.state.replaceAll('_', ' ');
  console.error(`Breathing wellness estimate · ${state} · ${rate} · ${Math.round(reading.confidence * 100)}% confidence. ${reading.reason ?? ''}`.trim());
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(`Breathing evaluation failed. ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
