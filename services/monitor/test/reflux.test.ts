import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  AcousticRefluxDetector, parseRefluxVlmResponse, REFLUX_ALERT_MESSAGE, REFLUX_PCM_SAMPLE_RATE,
  RefluxFusionEngine, RefluxVlmAnalyzer, SimulatedRefluxAnalyzer,
} from '../src/reflux.ts';
import type { RefluxAcousticCue, RefluxVisualCue, RefluxVisualLabel } from '../src/reflux.ts';

test('VLM parser reads strict JSON and bounds optional metadata', () => {
  const response = JSON.stringify({ label: 'spit_up_visible', confidence: 'high', reason: '  Pale\n liquid at the mouth. ' });
  assert.deepEqual(parseRefluxVlmResponse(response), {
    label: 'spit_up_visible', confidence: 'high', reason: 'Pale liquid at the mouth.',
  });
  assert.deepEqual(parseRefluxVlmResponse('{"label":"none"}'), { label: 'none' });
  assert.equal(parseRefluxVlmResponse(JSON.stringify({ label: 'unclear', reason: 'x'.repeat(300) })).reason?.length, 160);
});

test('VLM parser accepts fenced JSON and standalone fallback labels', () => {
  assert.deepEqual(parseRefluxVlmResponse('```json\n{"label":"gagging_posture","confidence":"medium"}\n```'), {
    label: 'gagging_posture', confidence: 'medium',
  });
  assert.deepEqual(parseRefluxVlmResponse(' Label: ARCHING_DISTRESS. '), { label: 'arching_distress' });
  assert.deepEqual(parseRefluxVlmResponse('"none"'), { label: 'none' });
});

test('VLM parser treats unknown, malformed, and speculative answers as unclear', () => {
  for (const value of [
    undefined, null, 1, '', '{}', '{"label":"reflux"}', '{"label":"spit_up_visible",}',
    '{"label":"spit_up_visible","confidence":"certain"}', '{"label":"spit_up_visible","reason":5}',
    '["spit_up_visible"]', 'I see no spit_up_visible.', 'label: none or arching_distress', 'none\nspit_up_visible',
  ]) {
    assert.deepEqual(parseRefluxVlmResponse(value), { label: 'unclear' });
  }
});

test('VLM uses native loopback Ollama, sends the baseline first, and skips recent or stale baselines', async (t) => {
  const requests: { url: string; body: {
    think: boolean; stream: boolean; model: string; messages: { content: string; images: string[] }[];
  } }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    requests.push({ url: url.href, body: JSON.parse(String(init.body)) });
    assert.equal(init.redirect, 'error');
    return Response.json({ message: { content: '{"label":"none"}' } });
  });
  assert.throws(() => new RefluxVlmAnalyzer({ baseUrl: 'http://camera.local:11434' }), /loopback/);
  const vlm = new RefluxVlmAnalyzer();
  const baseline = { jpeg: Buffer.from('baseline'), frameMs: 0 };
  const current = { jpeg: Buffer.from('current'), frameMs: 20_000 };
  assert.deepEqual(await vlm.analyze(current, baseline), { label: 'none' });
  await vlm.analyze({ ...current, frameMs: 9000 }, baseline);
  await vlm.analyze({ ...current, frameMs: 31_000 }, baseline);
  assert.equal(requests[0].url, 'http://127.0.0.1:11434/api/chat');
  assert.equal(requests[0].body.model, 'qwen3-vl:8b');
  assert.equal(requests[0].body.think, false);
  assert.equal(requests[0].body.stream, false);
  assert.match(requests[0].body.messages[0].content, /Image 1 is the BASELINE.*Image 2 is CURRENT/);
  const currentImage = current.jpeg.toString('base64');
  assert.deepEqual(requests[0].body.messages[0].images, [baseline.jpeg.toString('base64'), currentImage]);
  assert.deepEqual(requests.slice(1).map(({ body }) => body.messages[0].images), [[currentImage], [currentImage]]);
});

test('simulation returns a scripted sample and defaults to none', async () => {
  const analyzer = new SimulatedRefluxAnalyzer(new Map([[1000, { label: 'spit_up_visible', confidence: 'high' }]]));
  const jpeg = Buffer.alloc(0);
  assert.deepEqual(await analyzer.analyze({ jpeg, frameMs: 1000 }), { label: 'spit_up_visible', confidence: 'high' });
  assert.deepEqual(await analyzer.analyze({ jpeg, frameMs: 2000 }), { label: 'none' });
});

interface Signal {
  startMs: number;
  durationMs: number;
  kind: 'cough' | 'cry' | 'step';
  amplitude?: number;
}

function syntheticPcm(durationMs: number, signals: Signal[] = [], gain = 1): Buffer {
  const samplesPerMs = REFLUX_PCM_SAMPLE_RATE / 1000;
  const buffer = Buffer.alloc(durationMs * samplesPerMs * 2);
  let seed = 123456789;
  for (let index = 0; index < buffer.length / 2; index++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const white = seed / 2 ** 31 - 1;
    const ms = index / samplesPerMs;
    let sample = white * 0.015;
    for (const { startMs, durationMs, kind, amplitude = 0.24 } of signals) {
      const age = ms - startMs;
      if (age < 0 || age >= durationMs) continue;
      const t = age / 1000;
      if (kind === 'cry') {
        const phase = 2 * Math.PI * (430 * t + 12 * Math.sin(t * 2));
        sample += amplitude * (Math.sin(phase) + 0.36 * Math.sin(2 * phase));
      } else if (kind === 'cough') {
        const envelope = Math.min(1, (age + 1) / 5, (durationMs - age) / 8);
        sample += amplitude * envelope * (0.65 * white + 0.35 * Math.sin(2 * Math.PI * 2250 * t));
      } else {
        sample += amplitude * white;
      }
    }
    buffer.writeInt16LE(Math.round(sample * gain * 32767), index * 2);
  }
  return buffer;
}

const cough = (startMs: number, durationMs = 220): Signal => ({ startMs, durationMs, kind: 'cough' });
const cry = (startMs: number, durationMs = 2300, amplitude?: number): Signal =>
  ({ startMs, durationMs, amplitude, kind: 'cry' });

test('steady white noise is ignored and the floor adapts after a gain step', () => {
  const detector = new AcousticRefluxDetector();
  assert.deepEqual(detector.process(syntheticPcm(4000), 0), []);
  assert.ok(Math.abs(detector.noiseFloorDb! - (-41.25)) < 1);
  const louder = syntheticPcm(8000, [{ startMs: 0, durationMs: 8000, kind: 'step', amplitude: 0.1 }]);
  assert.deepEqual(detector.process(louder, 4000), []);
  assert.ok(Math.abs(detector.noiseFloorDb! - (-23.56)) < 1);
});

test('isolated hiccups, clicks, unclustered pulses, and long noisy sounds do not trigger', () => {
  const detector = new AcousticRefluxDetector();
  assert.deepEqual(detector.process(syntheticPcm(15_000, [
    cough(1200), cough(1500, 2), cough(1700, 16), cough(8600), cough(10_000, 900),
  ]), 0), []);
});

test('short sharp wet-cough-like pulses form non-overlapping clusters above white noise', () => {
  const detector = new AcousticRefluxDetector();
  const pcm = syntheticPcm(7000, [cough(1300), cough(2200), cough(3300), cough(4550)]);
  const cues: RefluxAcousticCue[] = [];
  // Feed irregular whole-sample chunks to exercise buffering across frame boundaries.
  for (let offset = 0; offset < pcm.length; offset += 1118) {
    cues.push(...detector.process(pcm.subarray(offset, offset + 1118), offset / 32));
  }
  assert.deepEqual(cues.map(({ label, onsetMs }) => [label, Math.round(onsetMs)]), [
    ['cough_gag_burst', 1300], ['cough_gag_burst', 3300],
  ]);
  assert.ok(Math.abs(cues[0].frameMs - 2440) < 21);
  assert.ok(cues.every(({ peakDb, noiseFloorDb }) => peakDb - noiseFloorDb > 10));
});

test('a sharp, sustained tonal cry above white noise triggers once at 2 seconds', () => {
  const detector = new AcousticRefluxDetector();
  const cues = detector.process(syntheticPcm(6000, [cry(1600, 3500)]), 0);
  assert.equal(cues.length, 1);
  assert.equal(cues[0].label, 'acute_distress_cry');
  assert.equal(cues[0].onsetMs, 1600);
  assert.equal(cues[0].frameMs, 3600);
  assert.ok(cues[0].peakDb - cues[0].noiseFloorDb > 10);
});

test('a cry has to meet both the adaptive level and the sustain threshold', () => {
  const detector = new AcousticRefluxDetector();
  assert.deepEqual(detector.process(syntheticPcm(9500, [cry(1400, 1800), cry(5000, 2700, 0.021)]), 0), []);
});

test('low microphone gain preserves a cry that is sufficiently above its floor', () => {
  const detector = new AcousticRefluxDetector();
  const cues = detector.process(syntheticPcm(4000, [cry(1400)], 1 / 128), 0);
  assert.equal(cues.length, 1);
  assert.equal(cues[0].label, 'acute_distress_cry');
  assert.ok(cues[0].peakDb < -55);
});

test('an audio gap clears partial samples, calibration, and a pending burst', () => {
  const detector = new AcousticRefluxDetector();
  assert.deepEqual(detector.process(syntheticPcm(2005, [cough(1600)]), 0), []);
  assert.notEqual(detector.noiseFloorDb, undefined);
  assert.deepEqual(detector.process(syntheticPcm(2600, [cough(1200)]), 2500), []);
});

function visual(label: RefluxVisualLabel, frameMs: number, confidence?: RefluxVisualCue['confidence']): RefluxVisualCue {
  return { kind: 'visual', label, frameMs, confidence };
}

function acoustic(
  label: RefluxAcousticCue['label'], frameMs: number, onsetMs = frameMs - 500,
): RefluxAcousticCue {
  return { kind: 'acoustic', label, frameMs, onsetMs, peakDb: -21, noiseFloorDb: -45 };
}

test('single and low-confidence visual cues never alert alone', () => {
  const engine = new RefluxFusionEngine();
  assert.equal(engine.ingest(visual('spit_up_visible', 0, 'high')), undefined);
  assert.equal(engine.ingest(visual('spit_up_visible', 2000, 'low')), undefined);
  assert.equal(engine.ingest(visual('spit_up_visible', 4000)), undefined);
  const low = new RefluxFusionEngine();
  assert.equal(low.ingest(visual('gagging_posture', 1000, 'low')), undefined);
  assert.equal(low.ingest(acoustic('acute_distress_cry', 2000)), undefined);
});

test('correlated acoustic and visual cues fire immediately in either modality order', () => {
  const sequences = [
    [visual('gagging_posture', 2000), acoustic('cough_gag_burst', 17_000)],
    [acoustic('acute_distress_cry', 2500), visual('arching_distress', 6000)],
    [acoustic('acute_distress_cry', 8000), visual('spit_up_visible', 8000)],
  ];
  for (const [first, second] of sequences) {
    const engine = new RefluxFusionEngine();
    assert.equal(engine.ingest(first), undefined);
    const alert = engine.ingest(second);
    assert.ok(alert);
    assert.equal(alert.confidence, 'high');
    assert.deepEqual(alert.cues, [first, second]);
    assert.equal(alert.frameMs, second.frameMs);
    assert.equal(alert.message, REFLUX_ALERT_MESSAGE);
    assert.match(alert.id, /^[\da-f-]{36}$/);
    assert.ok(Number.isFinite(Date.parse(alert.detectedAt)));
    assert.ok(alert.summary);
  }
});

test('the window is configurable and rejects stale visual and acoustic evidence', () => {
  const engine = new RefluxFusionEngine({ correlationMs: 1000 });
  assert.equal(engine.ingest(visual('arching_distress', 0)), undefined);
  assert.equal(engine.ingest(acoustic('cough_gag_burst', 1001)), undefined);
  assert.equal(engine.ingest(visual('gagging_posture', 3000)), undefined);
  assert.throws(() => engine.ingest(visual('none', 2999)), /clip order/);
});

test('two distinct consecutive spit-up readings alert at high confidence', () => {
  const engine = new RefluxFusionEngine();
  const first = visual('spit_up_visible', 1000, 'medium');
  const second = visual('spit_up_visible', 3000, 'high');
  assert.equal(engine.ingest(first), undefined);
  assert.equal(engine.ingest(first), undefined);
  const alert = engine.ingest(second);
  assert.equal(alert?.confidence, 'high');
  assert.deepEqual(alert?.cues, [first, second]);
});

test('an unclear or ordinary reading resets the visual streak without alerting', () => {
  const engine = new RefluxFusionEngine();
  assert.equal(engine.ingest(visual('spit_up_visible', 1000)), undefined);
  assert.equal(engine.ingest(visual('unclear', 3000)), undefined);
  assert.equal(engine.ingest(visual('spit_up_visible', 5000)), undefined);
  assert.equal(engine.ingest(visual('none', 7000)), undefined);
  assert.equal(engine.ingest(visual('spit_up_visible', 9000)), undefined);
  assert.equal(engine.ingest(visual('spit_up_visible', 11_000))?.confidence, 'high');
});

test('two consecutive distress posture readings alert at medium confidence', () => {
  const engine = new RefluxFusionEngine();
  assert.equal(engine.ingest(visual('arching_distress', 0)), undefined);
  const alert = engine.ingest(visual('gagging_posture', 2000));
  assert.equal(alert?.confidence, 'medium');
  assert.equal(alert?.frameMs, 2000);
});

test('two distinct cough or gag clusters alert at medium confidence even with a cry between them', () => {
  const engine = new RefluxFusionEngine();
  const first = acoustic('cough_gag_burst', 3000, 1000);
  const second = acoustic('cough_gag_burst', 6000, 4500);
  assert.equal(engine.ingest(first), undefined);
  assert.equal(engine.ingest(first), undefined);
  assert.equal(engine.ingest(acoustic('acute_distress_cry', 5000, 3000)), undefined);
  const alert = engine.ingest(second);
  assert.equal(alert?.confidence, 'medium');
  assert.deepEqual(alert?.cues, [first, second]);
});

test('cooldown suppresses both confidence levels and accepts new evidence at its boundary', () => {
  const engine = new RefluxFusionEngine();
  engine.ingest(visual('gagging_posture', 0));
  assert.equal(engine.ingest(visual('gagging_posture', 2000))?.confidence, 'medium');
  assert.equal(engine.ingest(acoustic('acute_distress_cry', 3000)), undefined);
  engine.ingest(visual('spit_up_visible', 4000));
  assert.equal(engine.ingest(visual('spit_up_visible', 6000)), undefined);
  engine.ingest(visual('spit_up_visible', 60_000));
  assert.equal(engine.ingest(visual('spit_up_visible', 62_000))?.confidence, 'high');
});

test('a sustained visual streak cannot repeat its unimodal alert after cooldown', () => {
  const engine = new RefluxFusionEngine();
  engine.ingest(visual('spit_up_visible', 0));
  assert.ok(engine.ingest(visual('spit_up_visible', 2000)));
  for (let ms = 4000; ms <= 80_000; ms += 2000) {
    assert.equal(engine.ingest(visual('spit_up_visible', ms)), undefined);
  }
});

test('simulated CLI evaluates staged-roll.mp4 and handles its absent audio track', { timeout: 15_000 }, async () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const { stdout, stderr } = await promisify(execFile)(process.execPath, [
    'services/monitor/src/reflux-cli.ts', '--clip', 'fixtures/staged-roll.mp4', '--simulated',
  ], { cwd: root, timeout: 12_000 });
  assert.equal(stderr, '');
  assert.match(stdout, /No audio track/);
  assert.match(stdout, /6 visual readings, 0 acoustic cues, 0 fused alerts/);
  assert.match(stdout, /\| 10000 \| visual \| none \| baseline 10000 ms earlier/);
  assert.match(stdout, /Adaptive noise floor/);
  assert.match(stdout, /Visual analysis latency/);
  assert.match(stdout, /No fused alerts/);
});
