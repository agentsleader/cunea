import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { AppleVisionHandDetector, GESTURE_CATALOG, GestureEngine, classifyHandPose } from '../src/gestures.ts';
import type { HandDetection, HandLandmarks, HandPoint } from '../src/gestures.ts';

type Pose = Exclude<keyof typeof GESTURE_CATALOG, 'wave'> | 'fist';

function hand(pose: Pose, { x = 0.46, y = 0.65, scale = 1, mirror = false } = {}): HandDetection {
  function point(dx: number, dy: number): HandPoint {
    return { x: x + dx * scale * (mirror ? -1 : 1), y: y + dy * scale, confidence: 0.94 };
  }
  function finger(dx: number, dy: number, length: number, extended: boolean, spread = 0) {
    return extended ? [
      point(dx, dy), point(dx + spread * 0.48, dy - length * 0.48),
      point(dx + spread * 0.77, dy - length * 0.77), point(dx + spread, dy - length),
    ] as const : [
      point(dx, dy), point(dx, dy - 0.028), point(dx + 0.01, dy - 0.018), point(dx + 0.014, dy - 0.004),
    ] as const;
  }

  const thumb: readonly [HandPoint, HandPoint, HandPoint, HandPoint] = pose === 'open_palm' ? [
    point(-0.024, -0.034), point(-0.049, -0.055), point(-0.071, -0.073), point(-0.095, -0.087),
  ] : pose === 'thumbs_up' ? [
    point(-0.027, -0.02), point(-0.057, -0.034), point(-0.061, -0.073), point(-0.065, -0.112),
  ] : [
    point(-0.024, -0.033), point(-0.044, -0.06), point(-0.02, -0.071), point(0.009, -0.064),
  ];
  const open = pose === 'open_palm';
  const peace = pose === 'peace';
  const landmarks: HandLandmarks = [
    point(0, 0), ...thumb,
    ...finger(-0.045, -0.084, 0.085, open || peace || pose === 'shush', peace ? -0.024 : -0.01),
    ...finger(-0.009, -0.091, 0.097, open || peace, peace ? 0.019 : -0.004),
    ...finger(0.022, -0.083, 0.086, open, 0.006),
    ...finger(0.049, -0.071, 0.059, open, 0.01),
  ];
  const xs = landmarks.map((point) => point.x);
  const ys = landmarks.map((point) => point.y);
  const left = Math.min(...xs);
  const top = Math.min(...ys);
  return {
    landmarks, handedness: mirror ? 'right' : 'left',
    boundingBox: { x: left, y: top, w: Math.max(...xs) - left, h: Math.max(...ys) - top },
  };
}

test('classifies each static pose at different scales and with mirrored landmarks', () => {
  for (const pose of ['open_palm', 'thumbs_up', 'peace', 'shush', 'fist'] as const) {
    const expected = pose === 'fist' ? null : pose;
    assert.equal(classifyHandPose(hand(pose)), expected, pose);
    assert.equal(classifyHandPose(hand(pose, { mirror: true, scale: 0.6 })), expected, `mirrored ${pose}`);
  }
});

test('ignores sideways pointing, incomplete extensions, and unreliable joints', () => {
  for (const pose of ['thumbs_up', 'shush'] as const) {
    const detection = hand(pose);
    const landmarks: [...HandLandmarks] = [...detection.landmarks];
    for (const [i, { x, y }] of landmarks.entries()) landmarks[i] = { x: 1 - y, y: x };
    assert.equal(classifyHandPose({ ...detection, landmarks }), null, pose);
  }
  const detection = hand('shush');
  const partial: [...HandLandmarks] = [...detection.landmarks];
  partial[8] = { x: 0.43, y: 0.555, confidence: 0.94 };
  assert.equal(classifyHandPose({ ...detection, landmarks: partial }), null);
  const [wrist, ...rest] = detection.landmarks;
  assert.equal(classifyHandPose({ ...detection, landmarks: [{ ...wrist, confidence: 0.1 }, ...rest] }), null);
});

function hold(engine: GestureEngine, detection: HandDetection, from = 0) {
  for (const offset of [0, 400, 800]) assert.equal(engine.update([detection], from + offset), null);
  return engine.update([detection], from + 1200);
}

test('filters small hands by frame height and guards the configured crib ROI', () => {
  const cribRoi = { x: 0.2, y: 0.2, w: 0.5, h: 0.55 };
  const small = hand('open_palm', { scale: 0.3 });
  const adult = hand('open_palm');
  const adultOutside = hand('open_palm', { x: 0.84 });
  assert.equal(hold(new GestureEngine(), small), null);
  assert.equal(hold(new GestureEngine(), { ...small, boundingBox: { ...small.boundingBox, w: 0.2 } }), null);
  assert.equal(hold(new GestureEngine({ cribRoi }), small), null);
  assert.equal(hold(new GestureEngine({ cribRoi, ignoreInsideCribRoi: false }), small), null);
  assert.equal(hold(new GestureEngine({ cribRoi }), adult), null);
  assert.equal(hold(new GestureEngine({ cribRoi }), adultOutside)?.gesture, 'open_palm');
  assert.equal(hold(new GestureEngine({ cribRoi, ignoreInsideCribRoi: false }), adult)?.gesture, 'open_palm');
});

test('fires a sustained hold once, with the catalog action and supplied capture time', () => {
  for (const pose of ['open_palm', 'thumbs_up', 'peace', 'shush'] as const) {
    const engine = new GestureEngine();
    const detection = hand(pose);
    assert.equal(engine.update([detection], 0), null);
    assert.equal(engine.update([detection], 400), null);
    assert.equal(engine.update([hand('fist')], 600), null);
    for (const time of [800, 1200, 1600, 1999]) assert.equal(engine.update([detection], time), null);
    const detectedAt = '2026-12-09T09:00:00.000Z';
    const event = engine.update([detection], 2000, Date.parse(detectedAt));
    const { action, label } = GESTURE_CATALOG[pose];
    assert.deepEqual(event, {
      id: `${pose}:${Date.parse(detectedAt)}:2000`, gesture: pose, action, label,
      detectedAt, frameMs: 2000, confidence: 0.94,
    });
    for (let time = 2400; time <= 7600; time += 400) assert.equal(engine.update([detection], time), null);
  }
});

test('tolerates one missed frame but resets after two misses or a gap over 600 ms', () => {
  const detection = hand('peace');
  const tolerated = new GestureEngine();
  assert.equal(tolerated.update([detection], 0), null);
  assert.equal(tolerated.update([], 300), null);
  assert.equal(tolerated.update([detection], 600), null);
  assert.equal(tolerated.update([detection], 1200)?.gesture, 'peace');

  for (const missing of [[100, 200], [300]]) {
    const engine = new GestureEngine();
    assert.equal(engine.update([detection], 0), null);
    for (const time of missing) assert.equal(engine.update([], time), null);
    const resume = missing.length === 2 ? 400 : 601;
    assert.equal(hold(engine, detection, resume)?.frameMs, resume + 1200);
  }
});

test('cooldown applies per gesture and a released gesture can re-arm', () => {
  const engine = new GestureEngine();
  const palm = hand('open_palm');
  assert.equal(hold(engine, palm)?.gesture, 'open_palm');
  assert.equal(hold(engine, hand('peace'), 1400)?.gesture, 'peace');
  assert.equal(hold(engine, palm, 2800), null);
  for (let time = 4400; time <= 6400; time += 400) assert.equal(engine.update([palm], time), null);
  assert.equal(engine.update([hand('fist')], 6500), null);
  assert.equal(hold(engine, palm, 6600)?.gesture, 'open_palm');
});

test('recognizes two wave reversals even after the static hold deadline, with no privacy event', () => {
  const engine = new GestureEngine();
  const positions = [0.45, 0.48, 0.43, 0.48, 0.43];
  for (let i = 0; i < positions.length - 1; i++) {
    assert.equal(engine.update([hand('open_palm', { x: positions[i] })], i * 400), null);
  }
  const palm = hand('open_palm', { x: 0.43 });
  const event = engine.update([palm], 1600);
  assert.equal(event?.gesture, 'wave');
  assert.equal(event.action, 'toggle_nightlight');
  for (let time = 2000; time <= 8000; time += 400) assert.equal(engine.update([palm], time), null);
});

test('wave needs 4% horizontal excursions, two reversals in 1800 ms, and the same hand', () => {
  const jitter = new GestureEngine();
  const slow = new GestureEngine();
  const alternating = new GestureEngine();
  for (let i = 0; i < 5; i++) {
    const smallMotion = hand('open_palm', { x: i % 2 ? 0.47 : 0.45 });
    const oscillating = hand('open_palm', { x: i % 2 ? 0.51 : 0.45 });
    const otherHand = { ...oscillating, handedness: i % 2 ? 'right' as const : 'left' as const };
    assert.equal(jitter.update([smallMotion], i * 300)?.gesture, i === 4 ? 'open_palm' : undefined);
    // The first four distinct oscillation samples span 1801 ms, with each actual gap within 600 ms.
    const time = [0, 600, 1200, 1800, 1801][i];
    assert.equal(slow.update([i < 3 ? oscillating : hand('open_palm', { x: i === 3 ? 0.45 : 0.51 })], time), null);
    assert.equal(alternating.update([otherHand], i * 300), null);
  }
});

const exec = promisify(execFile);
const sourcePath = fileURLToPath(new URL('../src/gestures-vision.swift', import.meta.url));
const jpegPath = fileURLToPath(new URL('../../../fixtures/poster.jpg', import.meta.url));

test('reports Vision unavailable without a Swift compiler', async () => {
  const module = new URL('../src/gestures.ts', import.meta.url).href;
  await exec(process.execPath, ['--input-type=module', '--eval', `
    import assert from 'node:assert/strict';
    import { AppleVisionHandDetector } from ${JSON.stringify(module)};
    const detector = new AppleVisionHandDetector();
    assert.equal(await detector.start(), false);
    assert.equal(detector.available, false);
    assert.deepEqual(await detector.detect(Buffer.alloc(0)), []);
    await detector.close();
  `], { env: { ...process.env, PATH: '' }, timeout: 10_000 });
});

test('Swift helper compiles without warnings and serves JPEGs over a persistent daemon', {
  skip: process.platform !== 'darwin', timeout: 90_000,
}, async (t) => {
  if (!await exec('swiftc', ['--version'], { timeout: 5000 }).then(() => true, () => false)) {
    t.skip('swiftc is unavailable');
    return;
  }

  const dir = await mkdtemp(join(tmpdir(), 'cunea-gestures-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const binary = join(dir, 'hands');
  const compiled = await exec('swiftc', ['-O', '-warnings-as-errors', sourcePath, '-o', binary], { timeout: 60_000 });
  assert.equal(compiled.stderr, '');
  const oneShot = await exec(binary, [jpegPath], { timeout: 15_000 });
  assert.ok(Array.isArray(JSON.parse(oneShot.stdout).hands));

  const jpeg = await readFile(jpegPath);
  const child = spawn(binary, ['--daemon'], { stdio: ['pipe', 'pipe', 'ignore'], signal: t.signal });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  const exited = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  const request = JSON.stringify({ jpegBase64: jpeg.toString('base64') }) + '\n';
  const latency: number[] = [];
  for (let i = 0; i < 6; i++) {
    const reply = once(lines, 'line', { signal: AbortSignal.timeout(5000) });
    const start = performance.now();
    child.stdin.write(request);
    const [line] = await reply;
    latency.push(performance.now() - start);
    const { hands } = JSON.parse(line) as { hands: HandDetection[] };
    assert.ok(Array.isArray(hands));
    assert.ok(hands.length <= 2);
    for (const hand of hands) {
      assert.equal(hand.landmarks.length, 21);
      assert.ok(hand.landmarks.every(({ x, y }) => x >= 0 && x <= 1 && y >= 0 && y <= 1));
    }
  }
  child.stdin.end();
  assert.deepEqual(await exited, [0, null]);
  t.diagnostic(`Poster round-trip cold ${latency[0].toFixed(1)} ms, warm max ${Math.max(...latency.slice(1)).toFixed(1)} ms`);

  const detector = new AppleVisionHandDetector();
  t.after(() => detector.close());
  assert.equal(await detector.start(), true);
  assert.equal(detector.available, true);
  const [posterHands, invalidHands, morePosterHands] = await Promise.all([
    detector.detect(jpeg), detector.detect(Buffer.alloc(0)), detector.detect(jpeg),
  ]);
  assert.equal(posterHands.length, JSON.parse(oneShot.stdout).hands.length);
  assert.equal(morePosterHands.length, posterHands.length);
  assert.deepEqual(invalidHands, []);
  const engine = new GestureEngine();
  for (const frameMs of [0, 400, 800, 1200]) assert.equal(engine.update(posterHands, frameMs), null);
  await detector.close();
  assert.equal(detector.available, false);
});
