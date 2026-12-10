import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { ALERT_MESSAGE } from '@cunea/shared';
import type { Evaluation, Position, RollEvent } from '@cunea/shared';
import { LocalVlmDetector, MotionGatedDetector, SimulatedDetector } from './detectors.ts';
import type { Detector, VideoFrame } from './detectors.ts';
import { evaluate, parseLabels } from './evaluation.ts';
import { advance, initialState } from './monitor-state.ts';

interface Clip {
  name: string;
  video: string;
  labels: string;
}

interface ClipResult {
  name: string;
  metrics: Evaluation;
  positions: { frameMs: number; reading?: Position; position: Position; alert: boolean }[];
}

const help = `Usage: node services/monitor/src/eval-cli.ts (--manifest <file.json> | --clip <mp4> --labels <labels.json>)
  --detector simulated|local [--model qwen3-vl:8b] [--sample-ms 1000] [--motion-gate] [--out <report.md>]

Manifest: [{"clip":"clip.mp4","labels":"rolls.json","name":"Daylight roll"}]
The array can also be wrapped as {"clips":[...]}. Paths are relative to the manifest and name is optional.
Labels use roll windows in clip milliseconds. Local models use VLM_BASE_URL and VLM_API_KEY when set.
`;

async function readManifest(file: string): Promise<Clip[]> {
  const manifest: unknown = JSON.parse(await readFile(file, 'utf8'));
  const entries: unknown = manifest && typeof manifest === 'object' && 'clips' in manifest
    ? manifest.clips : manifest;
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('The manifest must contain a nonempty array of clips.');
  }
  const directory = dirname(resolve(file));
  return entries.map((entry: unknown, index) => {
    if (!entry || typeof entry !== 'object' || !('clip' in entry) || !('labels' in entry) ||
        typeof entry.clip !== 'string' || !entry.clip.trim() ||
        typeof entry.labels !== 'string' || !entry.labels.trim() ||
        ('name' in entry && (typeof entry.name !== 'string' || !entry.name.trim()))) {
      throw new Error(`Manifest entry ${index + 1} requires clip and labels paths and can include a name.`);
    }
    return {
      name: 'name' in entry && typeof entry.name === 'string' ? entry.name : basename(entry.clip),
      video: resolve(directory, entry.clip),
      labels: resolve(directory, entry.labels),
    };
  });
}

const jpegEnd = Buffer.from([0xff, 0xd9]);

async function* readClipFrames(video: string, sampleMs: number): AsyncGenerator<VideoFrame> {
  const filters = [
    'settb=1/1000', 'setpts=PTS-STARTPTS',
    `select=isnan(prev_selected_pts)+gte(pts-prev_selected_pts\\,${sampleMs})`,
    'scale=w=min(768\\,iw):h=-2', 'showinfo=checksum=0',
  ];
  const ffmpeg = spawn('ffmpeg', [
    '-hide_banner', '-nostdin', '-nostats', '-xerror', '-i', video,
    '-map', '0:v:0', '-an', '-sn', '-dn', '-vf', filters.join(','),
    '-fps_mode', 'passthrough', '-threads', '1', '-c:v', 'mjpeg', '-q:v', '4',
    '-f', 'image2pipe', 'pipe:1',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  let spawnError: Error | undefined;
  ffmpeg.once('error', (error) => { spawnError = error; });
  const closed = new Promise<number | null>((done) => ffmpeg.once('close', done));
  const lines = createInterface({ input: ffmpeg.stderr });
  const logs = lines[Symbol.asyncIterator]();
  const diagnostics: string[] = [];

  async function nextFrameMs(): Promise<number | undefined> {
    for (;;) {
      const { value: line, done } = await logs.next();
      if (done) return;
      const match = /Parsed_showinfo.*\bn:\s*\d+\s+pts:\s*(-?\d+)/.exec(line);
      if (match) return Number(match[1]);
      if (line.trim()) {
        diagnostics.push(line.trim());
        if (diagnostics.length > 4) diagnostics.shift();
      }
    }
  }

  let buffer: Buffer = Buffer.alloc(0);
  try {
    // Pull JPEGs from stdout as the detector finishes. The pipe applies backpressure to FFmpeg.
    for await (const chunk of ffmpeg.stdout) {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      while (buffer.length >= 2) {
        if (buffer[0] !== 0xff || buffer[1] !== 0xd8) throw new Error('Invalid JPEG from FFmpeg.');
        const end = buffer.indexOf(jpegEnd, 2);
        if (end === -1) break;
        const jpeg = buffer.subarray(0, end + jpegEnd.length);
        buffer = buffer.subarray(end + jpegEnd.length);
        const frameMs = await nextFrameMs();
        if (frameMs === undefined) throw new Error('FFmpeg emitted an image without a timestamp.');
        yield { jpeg, frameMs };
      }
    }
    if (await nextFrameMs() !== undefined) throw new Error('FFmpeg emitted an incomplete frame.');
    const code = await closed;
    if (spawnError) throw spawnError;
    if (code !== 0) throw new Error(`FFmpeg exited with code ${code}. ${diagnostics.join(' ')}`);
    if (buffer.length) throw new Error('FFmpeg emitted an incomplete frame.');
  } finally {
    lines.close();
    ffmpeg.stdout.destroy();
    ffmpeg.stderr.destroy();
    if (ffmpeg.exitCode === null && ffmpeg.signalCode === null) ffmpeg.kill();
    await closed;
  }
}

const monitorConfig = { tummyReadings: 2, backReadings: 2, stallMs: 4_000 };

async function evaluateClip(clip: Clip, detector: Detector, sampleMs: number, motionGate: boolean): Promise<ClipResult> {
  const windows = parseLabels(await readFile(clip.labels, 'utf8'));
  const gate = motionGate ? new MotionGatedDetector(detector) : undefined;
  const signal = new AbortController().signal;
  const positions: ClipResult['positions'] = [];
  const events: RollEvent[] = [];
  let state = advance(initialState, { type: 'transport-open', now: 0 }, monitorConfig).state;
  let completedMs = 0;

  for await (const frame of readClipFrames(clip.video, sampleMs)) {
    const { frameMs } = frame;
    state = advance(state, { type: 'frame', frameMs, now: frameMs }, monitorConfig).state;
    const started = performance.now();
    const sample = gate ? await gate.detectSample(frame, signal) : {
      position: await detector.detect(frame, signal), inferred: true,
    };
    completedMs = Math.max(frameMs, completedMs) + (performance.now() - started);
    const reading = sample.inferred ? sample.position : undefined;
    let alert = false;
    if (reading !== undefined) {
      const result = advance(state, { type: 'reading', frameMs, position: reading }, monitorConfig);
      state = result.state;
      alert = result.alert === true;
    }
    if (alert) {
      events.push({
        id: String(events.length + 1), message: ALERT_MESSAGE, source: detector.source,
        frameMs, detectedAt: new Date().toISOString(), elapsedMs: Math.round(completedMs),
      });
    }
    positions.push({ frameMs, reading, position: state.position, alert });
  }

  if (!positions.length) throw new Error('No video frames were decoded.');
  return { name: clip.name, metrics: evaluate(windows, events), positions };
}

function escapeTable(text: string): string {
  return text.replaceAll('\\', '\\\\').replaceAll('|', '\\|').replace(/[\r\n]+/g, ' ');
}

function report(results: ClipResult[], mode: string, sampleMs: number, motionGate: boolean): string {
  const rows = results.map(({ name, metrics, positions }) => {
    const { detections, ...counts } = metrics;
    return {
      name, frames: positions.length, readings: positions.filter((row) => row.reading !== undefined).length,
      ...counts, matched: detections.length,
      latencyMs: detections.reduce((sum, detection) => sum + detection.serviceLatencyMs, 0),
    };
  });
  const total: (typeof rows)[number] = {
    name: '**Total**', frames: 0, readings: 0, missedRolls: 0, falseAlerts: 0, duplicates: 0, matched: 0, latencyMs: 0,
  };
  for (const row of rows) {
    total.frames += row.frames;
    total.readings += row.readings;
    total.missedRolls += row.missedRolls;
    total.falseAlerts += row.falseAlerts;
    total.duplicates += row.duplicates;
    total.matched += row.matched;
    total.latencyMs += row.latencyMs;
  }

  const lines = [
    '# Crib position evaluation', '',
    `Detector **${escapeTable(mode)}** · Sampling **${sampleMs} ms** · Motion gate **${motionGate ? 'on' : 'off'}**`, '',
    '| Clip | Frames | Readings | Missed rolls | False alerts | Duplicates | Mean latency (ms) |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const row of [...rows, total]) {
    const mean = row.matched ? (row.latencyMs / row.matched).toFixed(1) : '—';
    lines.push(`| ${escapeTable(row.name)} | ${row.frames} | ${row.readings} | ${row.missedRolls} | ${row.falseAlerts} | ${row.duplicates} | ${mean} |`);
  }
  lines.push('', 'Latency runs from labeled roll onset to alert on a clip clock that includes sequential detector processing and any backlog. The total mean is weighted by matched rolls.');
  if (motionGate) lines.push('', 'A dash in the reading column marks a frame skipped by the motion gate.');
  if (mode === 'simulated') lines.push('', 'The simulated detector uses the staged Back → Side → Tummy sequence for every clip.');

  for (const { name, positions } of results) {
    lines.push('', `## ${escapeTable(name)}`, '',
      '| Clip time (ms) | Reading | Monitor position | Alert |', '| ---: | --- | --- | --- |');
    for (const { frameMs, reading, position, alert } of positions) {
      lines.push(`| ${frameMs} | ${reading ?? '—'} | ${position} | ${alert ? 'Yes' : '—'} |`);
    }
  }
  return lines.join('\n') + '\n';
}

async function main() {
  const { values } = parseArgs({ options: {
    manifest: { type: 'string' }, clip: { type: 'string' }, labels: { type: 'string' },
    detector: { type: 'string' }, model: { type: 'string', default: 'qwen3-vl:8b' },
    'sample-ms': { type: 'string', default: '1000' }, 'motion-gate': { type: 'boolean', default: false },
    out: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) {
    process.stdout.write(help);
    return;
  }
  if (values.detector !== 'simulated' && values.detector !== 'local') {
    throw new Error('Choose --detector simulated or --detector local.');
  }
  const sampleMs = Number(values['sample-ms']);
  if (!Number.isSafeInteger(sampleMs) || sampleMs <= 0) throw new Error('--sample-ms must be a positive integer.');

  let clips: Clip[];
  if (values.manifest && values.clip === undefined && values.labels === undefined) {
    clips = await readManifest(values.manifest);
  } else if (values.manifest === undefined && values.clip && values.labels) {
    clips = [{ name: basename(values.clip), video: resolve(values.clip), labels: resolve(values.labels) }];
  } else {
    throw new Error('Provide --manifest or both --clip and --labels.');
  }
  const detector = values.detector === 'simulated' ? new SimulatedDetector() : new LocalVlmDetector(
    process.env.VLM_BASE_URL ?? 'http://127.0.0.1:11434/v1', values.model, process.env.VLM_API_KEY,
  );
  const results: ClipResult[] = [];
  for (const clip of clips) {
    try {
      results.push(await evaluateClip(clip, detector, sampleMs, values['motion-gate']));
    } catch (error) {
      throw new Error(`${clip.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const mode = values.detector === 'simulated' ? 'simulated' : `local (${values.model})`;
  const markdown = report(results, mode, sampleMs, values['motion-gate']);
  if (values.out) await writeFile(values.out, markdown);
  process.stdout.write(markdown);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
