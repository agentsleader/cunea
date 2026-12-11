import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ApplePoseRuntime,
  CenterStageTracker,
  PosePhysicsTracker,
  estimateMotionCentroidFromGrid,
} from '../src/pose-engine.ts';
import type {
  PoseBBox,
  PoseKeypoint,
  PoseObservation,
  PoseVisionRunner,
} from '../src/pose-engine.ts';

function kp(name: string, x: number, y: number, confidence = 0.92): PoseKeypoint {
  return { name, x, y, confidence };
}

function rotatedTorsoObservation(
  angleDeg: number,
  timestampMs: number,
  { cx = 0.5, cy = 0.55, halfWidth = 0.08, halfTorso = 0.09 } = {},
): PoseObservation {
  const rad = (angleDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  // Horizontal torso oriented along the rotated shoulder/hip axis.
  const lsX = cx - halfWidth * cos - halfTorso * sin;
  const lsY = cy - halfWidth * sin + halfTorso * cos;
  const rsX = cx + halfWidth * cos - halfTorso * sin;
  const rsY = cy + halfWidth * sin + halfTorso * cos;

  const lhX = cx - halfWidth * cos + halfTorso * sin;
  const lhY = cy - halfWidth * sin - halfTorso * cos;
  const rhX = cx + halfWidth * cos + halfTorso * sin;
  const rhY = cy + halfWidth * sin - halfTorso * cos;

  const keypoints = [
    kp('leftShoulder', lsX, lsY),
    kp('rightShoulder', rsX, rsY),
    kp('leftHip', lhX, lhY),
    kp('rightHip', rhX, rhY),
  ];
  const xs = keypoints.map((p) => p.x);
  const ys = keypoints.map((p) => p.y);
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);

  return {
    timestampMs,
    keypoints,
    bbox: {
      x: minX,
      y: minY,
      width: Math.max(...xs) - minX,
      height: Math.max(...ys) - minY,
    },
    adultPresent: false,
    engine: 'apple-vision',
  };
}

test('PosePhysicsTracker computes roll angular velocity and triggers rollOnsetDetected on sustained rotation', () => {
  const tracker = new PosePhysicsTracker({
    rollVelocityThresholdDegPerSec: 35,
    minSustainedSamples: 2,
    windowMs: 3000,
  });

  // 0 deg -> 12 deg -> 24 deg over 200 ms steps = 60 deg/s sustained across 2 intervals.
  const s0 = tracker.update(rotatedTorsoObservation(0, 1000));
  assert.equal(s0.rollOnsetDetected, false);
  assert.equal(s0.rollVelocityDegPerSec, 0);
  assert.ok(s0.shoulderAngleDeg !== null && Math.abs(s0.shoulderAngleDeg) < 0.01);

  // Single fast sample must not immediately fire roll onset (debounce noise).
  const s1 = tracker.update(rotatedTorsoObservation(12, 1200));
  assert.equal(s1.rollOnsetDetected, false);
  assert.ok(Math.abs(s1.rollVelocityDegPerSec - 60) < 0.5, `expected ~60 deg/s, got ${s1.rollVelocityDegPerSec}`);

  // Second consecutive fast sample confirms roll onset and attaches first_roll milestone.
  const s2 = tracker.update(rotatedTorsoObservation(24, 1400));
  assert.equal(s2.rollOnsetDetected, true);
  assert.ok(Math.abs(s2.rollVelocityDegPerSec - 60) < 0.5);
  assert.equal(s2.postureHint, 'rolling');
  assert.equal(s2.milestone, 'first_roll');
});

test('PosePhysicsTracker handles +/-180 deg angle wraparound without false spikes', () => {
  const tracker = new PosePhysicsTracker();

  // Gentle 2 deg drift across the +179 / -179 wraparound over 500 ms = 4 deg/s (not 716 deg/s).
  tracker.update(rotatedTorsoObservation(179, 0));
  const s1 = tracker.update(rotatedTorsoObservation(-179, 500));
  const s2 = tracker.update(rotatedTorsoObservation(-177, 1000));

  assert.ok(s1.rollVelocityDegPerSec < 10, `wraparound velocity should be ~4 deg/s, got ${s1.rollVelocityDegPerSec}`);
  assert.ok(s2.rollVelocityDegPerSec < 10);
  assert.equal(s2.rollOnsetDetected, false);
});

test('PosePhysicsTracker does not trigger roll onset during calm sleep with micro-jitter', () => {
  const tracker = new PosePhysicsTracker();

  const lyingFrame = (angleJitterDeg: number, timestampMs: number): PoseObservation => {
    const jitter = (angleJitterDeg * Math.PI) / 180;
    const keypoints = [
      kp('nose', 0.28, 0.5),
      kp('leftShoulder', 0.36, 0.44 + Math.sin(jitter) * 0.01),
      kp('rightShoulder', 0.36, 0.56 - Math.sin(jitter) * 0.01),
      kp('leftHip', 0.58, 0.45),
      kp('rightHip', 0.58, 0.55),
      kp('leftKnee', 0.7, 0.46),
      kp('rightKnee', 0.7, 0.54),
    ];
    return {
      timestampMs,
      keypoints,
      bbox: { x: 0.28, y: 0.44, width: 0.42, height: 0.12 },
      adultPresent: false,
      engine: 'apple-vision',
    };
  };

  const jitters = [0, 1.5, -1.0, 0.5, -0.5, 1.0];
  let lastState = tracker.getState();
  for (let i = 0; i < jitters.length; i++) {
    lastState = tracker.update(lyingFrame(jitters[i], i * 400));
    assert.equal(lastState.rollOnsetDetected, false);
    assert.equal(lastState.postureHint, 'supine_or_prone');
    assert.equal(lastState.milestone, undefined);
  }
});

test('PosePhysicsTracker detects sitting and pull_to_stand posture milestones', () => {
  const tracker = new PosePhysicsTracker();

  // Sitting baby: upright vertical torso, elevated head, knees tucked near hip level.
  const sittingObs: PoseObservation = {
    timestampMs: 1000,
    keypoints: [
      kp('nose', 0.5, 0.34),
      kp('neck', 0.5, 0.39),
      kp('leftShoulder', 0.43, 0.42),
      kp('rightShoulder', 0.57, 0.42),
      kp('leftHip', 0.44, 0.59),
      kp('rightHip', 0.56, 0.59),
      kp('leftKnee', 0.39, 0.62),
      kp('rightKnee', 0.61, 0.62),
    ],
    bbox: { x: 0.39, y: 0.34, width: 0.22, height: 0.28 },
    adultPresent: false,
    engine: 'apple-vision',
  };
  const sittingState = tracker.update(sittingObs);
  assert.equal(sittingState.postureHint, 'sitting');
  assert.equal(sittingState.milestone, 'sitting');
  assert.equal(sittingState.rollOnsetDetected, false);

  // Pull-to-stand: full vertical extension with head near crib rail height and legs extended below hips.
  tracker.reset();
  const standingObs: PoseObservation = {
    timestampMs: 2000,
    keypoints: [
      kp('nose', 0.5, 0.2),
      kp('neck', 0.5, 0.25),
      kp('leftShoulder', 0.44, 0.28),
      kp('rightShoulder', 0.56, 0.28),
      kp('leftHip', 0.45, 0.46),
      kp('rightHip', 0.55, 0.46),
      kp('leftKnee', 0.45, 0.6),
      kp('rightKnee', 0.55, 0.6),
      kp('leftAnkle', 0.46, 0.74),
      kp('rightAnkle', 0.54, 0.74),
    ],
    bbox: { x: 0.44, y: 0.2, width: 0.12, height: 0.54 },
    adultPresent: false,
    engine: 'apple-vision',
  };
  const standingState = tracker.update(standingObs);
  assert.equal(standingState.postureHint, 'standing');
  assert.equal(standingState.milestone, 'pull_to_stand');
  assert.equal(standingState.rollOnsetDetected, false);
});

test('CenterStageTracker smoothly damps pan/zoom, enforces deadzone, clamps zoom, and returns to 1x when empty', () => {
  const tracker = new CenterStageTracker({
    trackTauMs: 400,
    returnTauMs: 600,
    panDeadzone: 0.06,
    zoomDeadzone: 0.08,
    targetFillFraction: 0.48,
  });

  // Target in lower-right quadrant, medium size (~0.24 span -> desired zoom = 2.0, pan = (+0.5, +0.4)).
  const target: PoseBBox = { x: 0.63, y: 0.58, width: 0.24, height: 0.24 };

  const f1 = tracker.update(target, 0);
  assert.equal(f1.targetFound, true);
  assert.equal(f1.active, true);
  // Smooth damping: first frame moves partway toward 2.0, not instantaneously.
  assert.ok(f1.zoom > 1.0 && f1.zoom < 1.8, `expected smooth initial zoom, got ${f1.zoom}`);
  assert.ok(f1.panX > 0 && f1.panX < 0.5);

  // Settle onto target over several seconds.
  let settled = f1;
  for (let t = 200; t <= 4000; t += 200) {
    settled = tracker.update(target, t);
  }
  assert.ok(Math.abs(settled.zoom - 2.0) < 0.02, `expected settled zoom ~2.0, got ${settled.zoom}`);
  assert.ok(Math.abs(settled.panX - 0.5) < 0.02, `expected settled panX ~0.5, got ${settled.panX}`);
  assert.ok(Math.abs(settled.panY - 0.4) < 0.02, `expected settled panY ~0.4, got ${settled.panY}`);

  // Micro-jitter inside deadzone must not move the settled camera!
  const jitteredA: PoseBBox = { x: 0.635, y: 0.584, width: 0.242, height: 0.242 };
  const jitteredB: PoseBBox = { x: 0.626, y: 0.576, width: 0.238, height: 0.238 };
  const afterA = tracker.update(jitteredA, 4200);
  const afterB = tracker.update(jitteredB, 4400);
  assert.ok(Math.abs(afterA.panX - settled.panX) < 0.005);
  assert.ok(Math.abs(afterB.panX - afterA.panX) < 0.005);
  assert.ok(Math.abs(afterB.zoom - afterA.zoom) < 0.005);

  // Tiny subject clamps zoom strictly to 2.5 max.
  const tinyTarget: PoseBBox = { x: 0.02, y: 0.02, width: 0.06, height: 0.06 };
  let zoomedMax = afterB;
  for (let t = 4600; t <= 9000; t += 200) {
    zoomedMax = tracker.update(tinyTarget, t);
  }
  assert.ok(zoomedMax.zoom <= 2.5 && zoomedMax.zoom >= 2.45, `expected clamped ~2.5, got ${zoomedMax.zoom}`);
  assert.ok(zoomedMax.panX >= -1 && zoomedMax.panX <= 1);
  assert.ok(zoomedMax.panY >= -1 && zoomedMax.panY <= 1);

  // Huge subject clamps zoom strictly to 1.0 min.
  const hugeObs: PoseObservation = {
    timestampMs: 9200,
    keypoints: [],
    bbox: { x: 0.05, y: 0.05, width: 0.9, height: 0.9 },
    adultPresent: true,
    engine: 'apple-vision',
  };
  let zoomedMin = tracker.update(hugeObs);
  for (let t = 9400; t <= 14_000; t += 200) {
    zoomedMin = tracker.update({ ...hugeObs, timestampMs: t });
  }
  assert.ok(zoomedMin.zoom >= 1.0 && zoomedMin.zoom <= 1.02);

  // Empty frames gently return to 1.0x centered and clear active flag once settled.
  tracker.update(tinyTarget, 14_200);
  const peak = tracker.update(tinyTarget, 15_200);
  assert.ok(peak.zoom > 1.5);

  const returning = tracker.update(null, 15_600);
  assert.equal(returning.targetFound, false);
  assert.equal(returning.active, true);
  assert.ok(returning.zoom < peak.zoom && returning.zoom > 1.0);

  let atRest = returning;
  for (let t = 16_000; t <= 24_000; t += 400) {
    atRest = tracker.update(null, t);
  }
  assert.equal(atRest.zoom, 1.0);
  assert.equal(atRest.panX, 0);
  assert.equal(atRest.panY, 0);
  assert.equal(atRest.targetFound, false);
  assert.equal(atRest.active, false);
});

test('estimateMotionCentroidFromGrid locates synthetic moving blocks and ignores static noise', () => {
  const width = 32;
  const height = 32;
  const prev = new Uint8Array(width * height).fill(80);
  const curr = new Uint8Array(width * height).fill(80);

  // Static / sub-threshold noise -> null.
  curr[0] = 85;
  curr[1] = 84;
  assert.equal(estimateMotionCentroidFromGrid(prev, curr, width, height), null);

  // Paint a 6x4 moving block at cols [20..25], rows [12..15].
  for (let row = 12; row <= 15; row++) {
    for (let col = 20; col <= 25; col++) {
      curr[row * width + col] = 160;
    }
  }

  const box = estimateMotionCentroidFromGrid(prev, curr, width, height);
  assert.ok(box !== null);
  assert.ok(Math.abs(box.x - 20 / 32) < 1e-6);
  assert.ok(Math.abs(box.y - 12 / 32) < 1e-6);
  assert.ok(Math.abs(box.width - 6 / 32) < 1e-6);
  assert.ok(Math.abs(box.height - 4 / 32) < 1e-6);

  // Directly feeds into CenterStageTracker as a fallback target.
  const stage = new CenterStageTracker();
  const frame = stage.update(box, 1000);
  assert.equal(frame.targetFound, true);
  assert.ok(frame.panX > 0, 'block is on right half so panX should move positive');
  assert.ok(frame.zoom > 1.0);
});

test('ApplePoseRuntime handles valid responses, adultPresent privacy flag, malformed JSON, timeouts, and dispose', async () => {
  const responses: Array<() => Promise<string | null>> = [
    // Frame 1: baby + adult leaning in -> adultPresent=true, primary pose picks baby!
    async () =>
      JSON.stringify({
        ok: true,
        elapsedMs: 6.4,
        people: [
          {
            keypoints: [
              kp('nose', 0.3, 0.1),
              kp('leftShoulder', 0.2, 0.2),
              kp('rightShoulder', 0.45, 0.2),
              kp('leftHip', 0.22, 0.72),
            ],
            bbox: { x: 0.2, y: 0.1, width: 0.3, height: 0.65 },
            adultPresent: true,
          },
          {
            keypoints: [
              kp('nose', 0.55, 0.5),
              kp('leftShoulder', 0.5, 0.54),
              kp('rightShoulder', 0.6, 0.54),
            ],
            bbox: { x: 0.5, y: 0.5, width: 0.12, height: 0.16 },
            adultPresent: false,
          },
        ],
      }),
    // Frame 2: malformed JSON string -> resiliently returns null without throwing.
    async () => '{"ok": true, "people": [BROKEN_JSON',
    // Frame 3: runner reports ok: false -> returns null.
    async () => JSON.stringify({ ok: false, elapsedMs: 1.1, people: [], error: 'decode error' }),
    // Frame 4: valid calm baby with no adult (recovery after malformed frames).
    async () =>
      JSON.stringify({
        ok: true,
        elapsedMs: 7.8,
        people: [
          {
            keypoints: [kp('nose', 0.48, 0.52), kp('neck', 0.49, 0.55)],
            bbox: { x: 0.45, y: 0.5, width: 0.14, height: 0.15 },
            adultPresent: false,
          },
        ],
      }),
    // Frame 5: hung runner -> triggers timeout protection and returns null.
    async () => new Promise<string>(() => {}),
  ];

  let idx = 0;
  let disposed = false;
  const mockRunner: PoseVisionRunner = {
    async start() {
      return true;
    },
    async detect() {
      const handler = responses[idx++];
      return handler ? handler() : null;
    },
    async dispose() {
      disposed = true;
    },
  };

  const runtime = new ApplePoseRuntime({ runner: mockRunner, timeoutMs: 40 });
  assert.equal(await runtime.start(), true);
  assert.equal(runtime.available, true);

  const obs1 = await runtime.detect(Buffer.from('fake-jpeg-1'), 1000);
  assert.ok(obs1 !== null);
  assert.equal(obs1.engine, 'apple-vision');
  assert.equal(obs1.adultPresent, true, 'must flag adultPresent for Auto Parent Privacy Mask');
  assert.equal(obs1.keypoints.length, 3, 'selects non-adult baby pose as primary when both are present');
  assert.equal(runtime.lastElapsedMs, 6.4);

  const obs2 = await runtime.detect(Buffer.from('fake-jpeg-2'), 1200);
  assert.equal(obs2, null);

  const obs3 = await runtime.detect(Buffer.from('fake-jpeg-3'), 1400);
  assert.equal(obs3, null);

  const obs4 = await runtime.detect('/tmp/frame4.jpg', 1600);
  assert.ok(obs4 !== null);
  assert.equal(obs4.adultPresent, false);
  assert.equal(obs4.timestampMs, 1600);
  assert.equal(runtime.lastElapsedMs, 7.8);

  const obs5 = await runtime.detect(Buffer.from('fake-jpeg-5'), 1800);
  assert.equal(obs5, null);

  await runtime.dispose();
  assert.equal(disposed, true);
  assert.equal(runtime.available, false);
  assert.equal(await runtime.detect(Buffer.from('after-dispose'), 2000), null);
});

test('ApplePoseRuntime auto-disables cleanly on non-macOS platforms', async () => {
  const runtime = new ApplePoseRuntime({ platform: 'linux' });
  assert.equal(await runtime.start(), false);
  assert.equal(runtime.available, false);
  assert.equal(await runtime.detect(Buffer.from('fake'), 1000), null);
  await runtime.dispose();
});
