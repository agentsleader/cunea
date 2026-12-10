import { execFile, spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs, promisify } from 'node:util';
import type { VideoFrame } from './detectors.ts';
import {
  AcousticRefluxDetector, DEFAULT_REFLUX_MODEL, REFLUX_PCM_FRAME_BYTES, REFLUX_PCM_FRAME_MS,
  REFLUX_PCM_SAMPLE_RATE, RefluxFusionEngine, RefluxVlmAnalyzer, SimulatedRefluxAnalyzer,
} from './reflux.ts';
import type { RefluxCue, RefluxEvent, RefluxVisualAnalyzer } from './reflux.ts';

const usage = `Usage: node services/monitor/src/reflux-cli.ts --clip <mp4>
  [--simulated | --model qwen3-vl:8b] [--sample-ms 2000] [--out <new-report.md>]

The local model uses loopback Ollama. Set VLM_BASE_URL to override the default URL.
The simulated visual analyzer returns "none" for every frame. PCM analysis still runs when audio is present.
`;

const execFileAsync = promisify(execFile);

async function probeAudio(clip: string): Promise<number | undefined> {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'error', '-show_entries', 'stream=codec_type,start_time:format=start_time', '-of', 'json', clip,
  ]);
  const probe = JSON.parse(stdout) as {
    streams: { codec_type: string; start_time?: string }[];
    format?: { start_time?: string };
  };
  if (!probe.streams.some(({ codec_type }) => codec_type === 'video')) throw new Error('The clip has no video stream.');
  const audio = probe.streams.find(({ codec_type }) => codec_type === 'audio');
  if (!audio) return;
  // FFmpeg shifts both streams by the container start. Preserve any delay before the audio stream.
  const offset = Number(audio.start_time) - Number(probe.format?.start_time ?? 0);
  return Number.isFinite(offset) ? Math.max(0, Math.round(offset * REFLUX_PCM_SAMPLE_RATE)) : 0;
}

function openDecoder(clip: string, args: string[]) {
  const child = spawn('ffmpeg', [
    '-hide_banner', '-nostdin', '-nostats', '-xerror', '-copyts', '-start_at_zero', '-i', clip, ...args,
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  const logs = createInterface({ input: child.stderr });
  const diagnostics: string[] = [];
  logs.on('line', (line) => {
    if (line.trim() && !line.includes('Parsed_showinfo')) {
      diagnostics.push(line.trim());
      if (diagnostics.length > 4) diagnostics.shift();
    }
  });
  let spawnError: Error | undefined;
  child.once('error', (error) => { spawnError = error; });
  const closed = new Promise<number | null>((finish) => child.once('close', finish));
  return {
    stdout: child.stdout,
    logs,
    async checkExit() {
      const code = await closed;
      if (spawnError) throw spawnError;
      if (code !== 0) throw new Error(`FFmpeg exited with code ${code}. ${diagnostics.join(' ')}`);
    },
    async close() {
      logs.close();
      if (child.exitCode === null && child.signalCode === null) child.kill();
      child.stdout.destroy();
      child.stderr.destroy();
      await closed;
    },
  };
}

const jpegEnd = Buffer.from([0xff, 0xd9]);

async function* readVideo(clip: string, sampleMs: number): AsyncGenerator<VideoFrame> {
  const video = openDecoder(clip, [
    '-map', '0:v:0', '-an', '-sn', '-dn',
    '-vf', `settb=1/1000,select=isnan(prev_selected_pts)+gte(pts-prev_selected_pts\\,${sampleMs}),showinfo=checksum=0`,
    '-fps_mode', 'passthrough', '-threads', '1', '-c:v', 'mjpeg', '-q:v', '3', '-f', 'image2pipe', 'pipe:1',
  ]);
  const lines = video.logs[Symbol.asyncIterator]();

  async function nextTimestamp(): Promise<number | undefined> {
    for (;;) {
      const { value, done } = await lines.next();
      if (done) return;
      const match = /Parsed_showinfo.*\bn:\s*\d+\s+pts:\s*(-?\d+)/.exec(value);
      if (match) return Number(match[1]);
    }
  }

  let buffer: Buffer = Buffer.alloc(0);
  try {
    for await (const chunk of video.stdout) {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      while (buffer.length >= 2) {
        if (buffer[0] !== 0xff || buffer[1] !== 0xd8) throw new Error('Expected a JPEG from FFmpeg.');
        const end = buffer.indexOf(jpegEnd, 2);
        if (end < 0) break;
        const frameMs = await nextTimestamp();
        if (frameMs === undefined) throw new Error('FFmpeg produced a JPEG without a timestamp.');
        yield { jpeg: buffer.subarray(0, end + 2), frameMs };
        buffer = buffer.subarray(end + 2);
      }
    }
    if (await nextTimestamp() !== undefined || buffer.length) throw new Error('FFmpeg produced an incomplete JPEG.');
    await video.checkExit();
  } finally {
    await video.close();
  }
}

interface AudioFrame {
  pcm: Buffer;
  startMs: number;
  endMs: number;
}

async function* readAudio(clip: string, startSample: number): AsyncGenerator<AudioFrame> {
  const audio = openDecoder(clip, [
    '-map', '0:a:0', '-vn', '-sn', '-dn',
    '-af', `aresample=${REFLUX_PCM_SAMPLE_RATE}:async=1:first_pts=${startSample}`,
    '-ac', '1', '-ar', String(REFLUX_PCM_SAMPLE_RATE), '-f', 's16le', 'pipe:1',
  ]);
  const audioStartMs = startSample * 1000 / REFLUX_PCM_SAMPLE_RATE;
  let frameIndex = 0;
  let tail: Buffer = Buffer.alloc(0);
  try {
    for await (const chunk of audio.stdout) {
      const buffer = tail.length ? Buffer.concat([tail, chunk]) : chunk;
      let offset = 0;
      for (; offset + REFLUX_PCM_FRAME_BYTES <= buffer.length; offset += REFLUX_PCM_FRAME_BYTES) {
        const startMs = audioStartMs + frameIndex++ * REFLUX_PCM_FRAME_MS;
        yield {
          pcm: buffer.subarray(offset, offset + REFLUX_PCM_FRAME_BYTES),
          startMs, endMs: startMs + REFLUX_PCM_FRAME_MS,
        };
      }
      tail = buffer.subarray(offset);
    }
    await audio.checkExit();
  } finally {
    await audio.close();
  }
}

interface TimelineEntry {
  cue: RefluxCue;
  inferenceMs?: number;
  baselineAgeMs?: number;
}

async function evaluateClip(clip: string, sampleMs: number, analyzer: RefluxVisualAnalyzer) {
  const wallStart = performance.now();
  const audioStartSample = await probeAudio(clip);
  const video = readVideo(clip, sampleMs);
  const audio = audioStartSample === undefined ? undefined : readAudio(clip, audioStartSample);
  const detector = new AcousticRefluxDetector();
  const fusion = new RefluxFusionEngine();
  const timeline: TimelineEntry[] = [];
  const events: RefluxEvent[] = [];
  const history: VideoFrame[] = [];
  let visualCount = 0;
  let audioCount = 0;
  let pcmFrames = 0;
  let minFloor = Infinity;
  let maxFloor = -Infinity;
  let totalInferenceMs = 0;
  let maxInferenceMs = 0;

  function record(entry: TimelineEntry) {
    timeline.push(entry);
    const event = fusion.ingest(entry.cue);
    if (event) events.push(event);
  }

  try {
    let image = await video.next();
    let sound = await audio?.next();
    while (!image.done || (sound && !sound.done)) {
      if (sound && !sound.done && (image.done || sound.value.endMs <= image.value.frameMs)) {
        for (const cue of detector.process(sound.value.pcm, sound.value.startMs)) {
          audioCount++;
          record({ cue });
        }
        pcmFrames++;
        const floor = detector.noiseFloorDb;
        if (floor !== undefined) {
          minFloor = Math.min(minFloor, floor);
          maxFloor = Math.max(maxFloor, floor);
        }
        sound = await audio?.next();
      } else if (!image.done) {
        const current = image.value;
        while (history[0] && current.frameMs - history[0].frameMs > 30_000) history.shift();
        let baseline: VideoFrame | undefined;
        let closestTo20Seconds = Infinity;
        for (const prior of history) {
          const age = current.frameMs - prior.frameMs;
          const distance = Math.abs(age - 20_000);
          if (age >= 10_000 && distance < closestTo20Seconds) {
            baseline = prior;
            closestTo20Seconds = distance;
          }
        }
        const started = performance.now();
        const reading = await analyzer.analyze(current, baseline);
        const inferenceMs = performance.now() - started;
        visualCount++;
        totalInferenceMs += inferenceMs;
        maxInferenceMs = Math.max(maxInferenceMs, inferenceMs);
        record({
          cue: { kind: 'visual', frameMs: current.frameMs, ...reading }, inferenceMs,
          baselineAgeMs: baseline && current.frameMs - baseline.frameMs,
        });
        // Keep at most one baseline candidate per second at high sampling rates.
        if (!history.length || current.frameMs - history[history.length - 1].frameMs >= 1000) history.push(current);
        image = await video.next();
      }
    }
  } finally {
    await Promise.all([video.return(undefined), audio?.return(undefined)]);
  }
  if (!visualCount) throw new Error('No video frames were decoded.');
  return {
    timeline, events, visualCount, audioCount, pcmFrames, audioStartSample,
    finalFloor: detector.noiseFloorDb, minFloor, maxFloor, totalInferenceMs, maxInferenceMs,
    wallMs: performance.now() - wallStart,
  };
}

function escapeMarkdown(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;').replaceAll('>', '&gt;').replace(/[\\|`*_[\]]/g, '\\$&');
}

function milliseconds(value: number): string {
  return value.toFixed(1).replace(/\.0$/, '');
}

function formatReport(clip: string, mode: string, sampleMs: number, result: Awaited<ReturnType<typeof evaluateClip>>): string {
  const audio = result.audioStartSample === undefined
    ? 'No audio track. Visual-only rules ran.'
    : `${result.pcmFrames} PCM frames (20 ms, 16 kHz mono). Audio starts at ${milliseconds(result.audioStartSample * 1000 / REFLUX_PCM_SAMPLE_RATE)} ms.`;
  const floor = result.finalFloor === undefined
    ? 'Unavailable (requires 1 s of audio calibration).'
    : `${result.finalFloor.toFixed(1)} dBFS final, range ${result.minFloor.toFixed(1)} to ${result.maxFloor.toFixed(1)} dBFS.`;
  const lines = [
    '# Reflux and spit-up cue evaluation', '',
    'Experimental cue to check live view. For offline evaluation of observable cues only.', '',
    `- **Clip** ${escapeMarkdown(clip)}`,
    `- **Visual analyzer** ${escapeMarkdown(mode)} · sample interval ${sampleMs} ms`,
    `- **Audio** ${audio}`,
    `- **Adaptive noise floor** ${floor}`,
    `- **Results** ${result.visualCount} visual readings, ${result.audioCount} acoustic cues, ${result.events.length} fused alerts.`,
    `- **Visual analysis latency** ${milliseconds(result.totalInferenceMs / result.visualCount)} ms mean, ${milliseconds(result.maxInferenceMs)} ms max.`,
    `- **Total offline runtime** ${milliseconds(result.wallMs)} ms including extraction and analysis.`,
    '', '## Cue timeline', '',
    '| Clip ms | Stream | Cue | Details | Visual analysis ms |',
    '| ---: | --- | --- | --- | ---: |',
  ];
  for (const { cue, inferenceMs, baselineAgeMs } of result.timeline) {
    const details = cue.kind === 'visual'
      ? [cue.confidence, cue.reason && escapeMarkdown(cue.reason), baselineAgeMs && `baseline ${baselineAgeMs} ms earlier`]
        .filter(Boolean).join(' · ') || '—'
      : `onset ${milliseconds(cue.onsetMs)} ms · peak ${cue.peakDb.toFixed(1)} dBFS · onset floor ${cue.noiseFloorDb.toFixed(1)} dBFS`;
    lines.push(`| ${milliseconds(cue.frameMs)} | ${cue.kind} | ${cue.label} | ${details} | ${inferenceMs === undefined ? '—' : milliseconds(inferenceMs)} |`);
  }

  lines.push('', '## Fused alerts', '');
  if (!result.events.length) lines.push('No fused alerts.');
  else {
    lines.push('| Clip ms | Confidence | Supporting cues | Evidence span (ms) | Alert |', '| ---: | --- | --- | ---: | --- |');
    for (const event of result.events) {
      const evidence = event.cues.map((cue) => `${cue.label} @ ${milliseconds(cue.frameMs)} ms`).join(', ');
      const first = Math.min(...event.cues.map((cue) => cue.kind === 'acoustic' ? cue.onsetMs : cue.frameMs));
      lines.push(`| ${milliseconds(event.frameMs)} | ${event.confidence} | ${evidence} | ${milliseconds(event.frameMs - first)} | ${event.message} ${event.summary} |`);
    }
    lines.push('', 'Evidence span measures clip time from the earliest supporting cue to the rule firing. Visual analysis time measures wall-clock runtime per sample. Labeled event onset and live delivery latency are unavailable in this report.');
  }
  return lines.join('\n') + '\n';
}

async function main() {
  const { values } = parseArgs({ options: {
    clip: { type: 'string' }, simulated: { type: 'boolean' }, model: { type: 'string' },
    'sample-ms': { type: 'string', default: '2000' }, out: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) {
    process.stdout.write(usage);
    return;
  }
  if (!values.clip) throw new Error('Provide --clip <mp4>.');
  if (values.simulated && values.model !== undefined) throw new Error('Choose either --simulated or --model.');
  const sampleMs = Number(values['sample-ms']);
  if (!Number.isSafeInteger(sampleMs) || sampleMs <= 0) throw new Error('--sample-ms must be a positive integer.');
  const model = values.model ?? DEFAULT_REFLUX_MODEL;
  const analyzer = values.simulated
    ? new SimulatedRefluxAnalyzer()
    : new RefluxVlmAnalyzer({ model, baseUrl: process.env.VLM_BASE_URL });
  const analysis = await evaluateClip(resolve(values.clip), sampleMs, analyzer);
  const report = formatReport(values.clip, values.simulated ? 'simulated (scripted none)' : model, sampleMs, analysis);
  if (values.out !== undefined) await writeFile(values.out, report, { flag: 'wx' });
  else process.stdout.write(report);
}

main().catch((error: unknown) => {
  process.stderr.write(`Reflux evaluation failed. ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
