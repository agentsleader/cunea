import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test, { before } from 'node:test';
import { MotionGate, MotionGatedDetector } from '../src/detectors.ts';
import type { Detector, VideoFrame } from '../src/detectors.ts';

const signal = new AbortController().signal;
const size = 64;

function jpeg(luma: (x: number, y: number) => number): Buffer {
  const pixels = Buffer.alloc(size * size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) pixels[y * size + x] = luma(x, y);
  }
  return execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-f', 'rawvideo',
    '-pixel_format', 'gray', '-video_size', `${size}x${size}`, '-i', 'pipe:0',
    '-frames:v', '1', '-c:v', 'mjpeg', '-threads', '1', '-q:v', '2', '-f', 'image2pipe', 'pipe:1',
  ], { input: pixels });
}

let still: Buffer;
let brighter: Buffer;
let brightest: Buffer;
let outside: Buffer;
let inside: Buffer;
before(() => {
  still = jpeg(() => 64);
  brighter = jpeg(() => 80);
  brightest = jpeg(() => 96);
  outside = jpeg((x) => x < 32 ? 224 : 64);
  inside = jpeg((x, y) => x < 32 || y < 32 ? 224 : 64);
});

function frame(frameMs: number, image = still): VideoFrame {
  return { frameMs, jpeg: image };
}

test('motion gate runs first and at the heartbeat from the last inference', async () => {
  const gate = new MotionGate();
  assert.equal(await gate.shouldInfer(frame(100), signal), true);
  assert.equal(await gate.shouldInfer(frame(200), signal), true);
  gate.recordInference(200);
  assert.equal(await gate.shouldInfer(frame(20_000), signal), false);
  assert.equal(await gate.shouldInfer(frame(20_199), signal), false);
  assert.equal(await gate.shouldInfer(frame(20_200), signal), true);
  gate.recordInference(20_200);
  assert.equal(await gate.shouldInfer(frame(20_201), signal), false);
});

test('the full frame is checked by default and a crib ROI ignores changes outside it', async () => {
  const full = new MotionGate();
  const roi = new MotionGate({ roi: { x: 0.5, y: 0, w: 0.5, h: 0.5 } });
  for (const gate of [full, roi]) {
    assert.equal(await gate.shouldInfer(frame(0), signal), true);
    gate.recordInference(0);
  }
  assert.equal(await full.shouldInfer(frame(500, outside), signal), true);
  assert.equal(await roi.shouldInfer(frame(500, outside), signal), false);
  assert.equal(await roi.shouldInfer(frame(1_000, inside), signal), true);
});

test('change is measured against the previous sample even when that sample was skipped', async () => {
  const gate = new MotionGate({ threshold: 0.08 });
  assert.equal(await gate.shouldInfer(frame(0), signal), true);
  gate.recordInference(0);
  assert.equal(await gate.shouldInfer(frame(500, brighter), signal), false);
  assert.equal(await gate.shouldInfer(frame(1_000, brightest), signal), false);
  assert.equal(await gate.shouldInfer(frame(1_500), signal), true);
});

test('a new timebase and a failed thumbnail both cause inference', async () => {
  const gate = new MotionGate();
  await gate.shouldInfer(frame(1_000), signal);
  gate.recordInference(1_000);
  assert.equal(await gate.shouldInfer(frame(1_100), signal), false);
  assert.equal(await gate.shouldInfer(frame(0), signal), true);
  gate.recordInference(0);
  assert.equal(await gate.shouldInfer(frame(100, Buffer.from('bad jpeg')), signal), true);
  gate.recordInference(100);
  assert.equal(await gate.shouldInfer(frame(200), signal), true);
  gate.recordInference(200);
  assert.equal(await gate.shouldInfer(frame(300), signal), false);
});

test('the motion threshold is strict and invalid gate settings are rejected', async () => {
  const gate = new MotionGate({ threshold: 0 });
  await gate.shouldInfer(frame(0), signal);
  gate.recordInference(0);
  assert.equal(await gate.shouldInfer(frame(500), signal), false);
  assert.equal(await gate.shouldInfer(frame(1_000, brighter), signal), true);
  assert.throws(() => new MotionGate({ roi: { x: 0.75, y: 0, w: 0.5, h: 1 } }), /ROI/);
  assert.throws(() => new MotionGate({ roi: { x: 0, y: 0, w: 1, h: 0 } }), /ROI/);
  assert.throws(() => new MotionGate({ threshold: NaN }), /threshold/);
  assert.throws(() => new MotionGate({ heartbeatMs: 0 }), /heartbeat/);
  await assert.rejects(gate.shouldInfer(frame(NaN), signal), /timestamp/);
});

test('the wrapper serializes samples and exposes fresh versus cached positions', async () => {
  const frames: number[] = [];
  const detector: Detector = {
    source: 'model',
    async detect({ frameMs }, receivedSignal) {
      frames.push(frameMs);
      assert.equal(receivedSignal, signal);
      return frameMs < 1_000 ? 'Back' : 'Side';
    },
  };
  const wrapped = new MotionGatedDetector(detector, new MotionGate({ heartbeatMs: 1_000 }));
  assert.equal(wrapped.source, 'model');
  assert.deepEqual(await Promise.all([
    wrapped.detectSample(frame(0), signal),
    wrapped.detectSample(frame(500), signal),
    wrapped.detectSample(frame(1_000), signal),
  ]), [
    { position: 'Back', inferred: true }, { position: 'Back', inferred: false },
    { position: 'Side', inferred: true },
  ]);
  assert.equal(await wrapped.detect(frame(1_100), signal), 'Side');
  assert.deepEqual(frames, [0, 1_000]);
});

test('failed inferences are retried and an aborted stream starts fresh on reconnect', async () => {
  const controller = new AbortController();
  let calls = 0;
  const wrapped = new MotionGatedDetector({
    source: 'model',
    async detect() {
      if (++calls === 2) throw new Error('model unavailable');
      return 'Tummy';
    },
  });
  assert.equal(await wrapped.detect(frame(0), controller.signal), 'Tummy');
  await assert.rejects(wrapped.detect(frame(500, outside), controller.signal), /unavailable/);
  assert.deepEqual(await wrapped.detectSample(frame(600, outside), controller.signal), {
    position: 'Tummy', inferred: true,
  });
  controller.abort();
  await assert.rejects(wrapped.detect(frame(700, outside), controller.signal), { name: 'AbortError' });
  assert.deepEqual(await wrapped.detectSample(frame(800, outside), signal), { position: 'Tummy', inferred: true });
  assert.equal(calls, 4);
});
