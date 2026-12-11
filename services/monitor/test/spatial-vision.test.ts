import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  SmartZoneEngine,
  isPointInPolygon,
  polygonArea,
  polygonCentroid,
  validatePolygon,
} from '../src/smart-zones.ts';
import type { ZonePoint } from '../src/smart-zones.ts';
import {
  HEATMAP_COLS,
  HEATMAP_ROWS,
  MotionHeatmapTracker,
  SleepStageEstimator,
} from '../src/motion-heatmap.ts';
import { SmartDirector } from '../src/smart-director.ts';
import type { CameraActivitySignal } from '../src/smart-director.ts';

const SQUARE: ZonePoint[] = [
  { x: 0.2, y: 0.2 },
  { x: 0.6, y: 0.2 },
  { x: 0.6, y: 0.6 },
  { x: 0.2, y: 0.6 },
];

// Concave U-shaped polygon with an open inner notch at x in (0.3, 0.7), y in (0.1, 0.5)
const CONCAVE_U: ZonePoint[] = [
  { x: 0.1, y: 0.1 },
  { x: 0.3, y: 0.1 },
  { x: 0.3, y: 0.5 },
  { x: 0.7, y: 0.5 },
  { x: 0.7, y: 0.1 },
  { x: 0.9, y: 0.1 },
  { x: 0.9, y: 0.8 },
  { x: 0.1, y: 0.8 },
];

describe('smart-zones geometry helpers', () => {
  it('detects points inside and outside convex and concave polygons', () => {
    // Convex square
    assert.equal(isPointInPolygon({ x: 0.4, y: 0.4 }, SQUARE), true);
    assert.equal(isPointInPolygon({ x: 0.2, y: 0.4 }, SQUARE), true); // edge
    assert.equal(isPointInPolygon({ x: 0.1, y: 0.4 }, SQUARE), false);
    assert.equal(isPointInPolygon({ x: 0.8, y: 0.8 }, SQUARE), false);

    // Concave U-shape: inside left arm, right arm, and bottom bridge
    assert.equal(isPointInPolygon({ x: 0.2, y: 0.3 }, CONCAVE_U), true);
    assert.equal(isPointInPolygon({ x: 0.8, y: 0.3 }, CONCAVE_U), true);
    assert.equal(isPointInPolygon({ x: 0.5, y: 0.65 }, CONCAVE_U), true);

    // Concave notch must evaluate as OUTSIDE
    assert.equal(isPointInPolygon({ x: 0.5, y: 0.3 }, CONCAVE_U), false);
    assert.equal(isPointInPolygon({ x: 0.5, y: 0.05 }, CONCAVE_U), false);
    assert.equal(isPointInPolygon({ x: 0.95, y: 0.5 }, CONCAVE_U), false);
  });

  it('validates polygon point counts, bounds, and shoelace area', () => {
    const validSquare = validatePolygon(SQUARE);
    assert.equal(validSquare.valid, true);
    assert.ok(Math.abs(validSquare.area - 0.16) < 1e-9);
    assert.ok(Math.abs(polygonArea(CONCAVE_U) - 0.4) < 1e-9);

    // Too few points
    assert.equal(validatePolygon([{ x: 0.1, y: 0.1 }, { x: 0.5, y: 0.5 }]).valid, false);

    // Too many points (17 > 16)
    const seventeenGon: ZonePoint[] = Array.from({ length: 17 }, (_, i) => {
      const angle = (i / 17) * Math.PI * 2;
      return { x: 0.5 + 0.3 * Math.cos(angle), y: 0.5 + 0.3 * Math.sin(angle) };
    });
    assert.equal(validatePolygon(seventeenGon).valid, false);

    // Out-of-range coordinate
    assert.equal(validatePolygon([
      { x: -0.1, y: 0.2 },
      { x: 0.5, y: 0.2 },
      { x: 0.5, y: 0.5 },
    ]).valid, false);

    // Collinear zero-area polygon
    assert.equal(validatePolygon([
      { x: 0.1, y: 0.1 },
      { x: 0.5, y: 0.5 },
      { x: 0.9, y: 0.9 },
    ]).valid, false);
  });

  it('computes accurate polygon centroids', () => {
    const sqCenter = polygonCentroid(SQUARE);
    assert.ok(Math.abs(sqCenter.x - 0.4) < 1e-6);
    assert.ok(Math.abs(sqCenter.y - 0.4) < 1e-6);

    // Symmetric U-shape centroid should be horizontally centered at x = 0.5 and lower than 0.45
    const uCenter = polygonCentroid(CONCAVE_U);
    assert.ok(Math.abs(uCenter.x - 0.5) < 1e-6);
    assert.ok(uCenter.y > 0.48 && uCenter.y < 0.6);
  });
});

describe('SmartZoneEngine', () => {
  it('triggers keep_in climb-out alerts with cooldowns and ignores adult movement', () => {
    const engine = new SmartZoneEngine();
    engine.upsertZone({
      id: 'crib-keep-in',
      cameraId: 'cam-crib',
      name: 'Crib Rails',
      kind: 'keep_in',
      points: SQUARE,
      enabled: true,
      cooldownSeconds: 30,
    });

    // Outside initially without ever being inside -> no alert
    assert.deepEqual(engine.evaluatePoint('cam-crib', { x: 0.05, y: 0.05 }, { nowMs: 1_000 }), []);

    // Baby detected inside crib
    assert.deepEqual(engine.evaluatePoint('cam-crib', { x: 0.4, y: 0.4 }, { nowMs: 2_000 }), []);

    // Adult standing outside should not fire climb-out or reset baby state
    assert.deepEqual(
      engine.evaluatePoint('cam-crib', { x: 0.9, y: 0.9 }, { isAdult: true, nowMs: 3_000 }),
      [],
    );

    // Baby climbs outside crib -> emits exited_keep_in
    const exitAlerts = engine.evaluatePoint('cam-crib', { x: 0.85, y: 0.85 }, { nowMs: 4_000 });
    assert.equal(exitAlerts.length, 1);
    assert.equal(exitAlerts[0].zoneId, 'crib-keep-in');
    assert.equal(exitAlerts[0].event, 'exited_keep_in');
    assert.equal(exitAlerts[0].autoPauseAlerts, false);

    // Re-enter and exit within 30s cooldown -> suppressed
    engine.evaluatePoint('cam-crib', { x: 0.4, y: 0.4 }, { nowMs: 10_000 });
    assert.deepEqual(engine.evaluatePoint('cam-crib', { x: 0.85, y: 0.85 }, { nowMs: 20_000 }), []);

    // Re-enter and exit after cooldown (>= 34_000) -> alerts again
    engine.evaluatePoint('cam-crib', { x: 0.4, y: 0.4 }, { nowMs: 33_000 });
    const afterCooldown = engine.evaluatePoint('cam-crib', { x: 0.85, y: 0.85 }, { nowMs: 35_000 });
    assert.equal(afterCooldown.length, 1);
    assert.equal(afterCooldown[0].event, 'exited_keep_in');
  });

  it('triggers keep_out danger entry alerts with cooldowns', () => {
    const engine = new SmartZoneEngine();
    engine.upsertZone({
      id: 'outlet-danger',
      cameraId: 'cam-room',
      name: 'Wall Outlet',
      kind: 'keep_out',
      points: CONCAVE_U,
      enabled: true,
      cooldownSeconds: 20,
    });

    // In concave notch (outside polygon) -> no alert
    assert.deepEqual(engine.evaluatePoint('cam-room', { x: 0.5, y: 0.3 }, { nowMs: 1_000 }), []);

    // Adult enters danger zone -> ignored
    assert.deepEqual(
      engine.evaluatePoint('cam-room', { x: 0.2, y: 0.3 }, { isAdult: true, nowMs: 1_500 }),
      [],
    );

    // Baby enters left arm of danger zone -> alerts
    const enterAlerts = engine.evaluatePoint('cam-room', { x: 0.2, y: 0.3 }, { nowMs: 2_000 });
    assert.equal(enterAlerts.length, 1);
    assert.equal(enterAlerts[0].event, 'entered_keep_out');
    assert.equal(enterAlerts[0].autoPauseAlerts, false);

    // Still inside during cooldown -> suppressed
    assert.deepEqual(engine.evaluatePoint('cam-room', { x: 0.2, y: 0.3 }, { nowMs: 10_000 }), []);

    // After 20s cooldown -> alerts again
    const repeatAlerts = engine.evaluatePoint('cam-room', { x: 0.8, y: 0.3 }, { nowMs: 22_000 });
    assert.equal(repeatAlerts.length, 1);
    assert.equal(repeatAlerts[0].event, 'entered_keep_out');
  });

  it('tracks doorway entry, autoPauseAlerts, and dwell duration on exit', () => {
    const engine = new SmartZoneEngine();
    engine.upsertZone({
      id: 'nursery-door',
      cameraId: 'cam-door',
      name: 'Nursery Door',
      kind: 'doorway',
      points: SQUARE,
      enabled: true,
      cooldownSeconds: 15,
    });

    const entered = engine.evaluatePoint('cam-door', { x: 0.4, y: 0.4 }, { isAdult: true, nowMs: 10_000 });
    assert.equal(entered.length, 1);
    assert.equal(entered[0].event, 'doorway_entered');
    assert.equal(entered[0].autoPauseAlerts, true);
    assert.equal(entered[0].dwellSeconds, 0);

    // Staying inside doorway does not re-emit entry alert
    assert.deepEqual(
      engine.evaluatePoint('cam-door', { x: 0.45, y: 0.45 }, { isAdult: true, nowMs: 14_500 }),
      [],
    );

    // Exiting doorway emits doorway_exited with dwellSeconds = 8.5
    const exited = engine.evaluatePoint('cam-door', { x: 0.9, y: 0.9 }, { isAdult: true, nowMs: 18_500 });
    assert.equal(exited.length, 1);
    assert.equal(exited[0].event, 'doorway_exited');
    assert.equal(exited[0].autoPauseAlerts, false);
    assert.equal(exited[0].dwellSeconds, 8.5);

    // Re-entering within cooldown (t=20_000 < 10_000 + 15_000) is suppressed
    assert.deepEqual(
      engine.evaluatePoint('cam-door', { x: 0.4, y: 0.4 }, { isAdult: true, nowMs: 20_000 }),
      [],
    );
  });

  it('persists zones atomically with 0600 permissions and reloads across instances', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cunea-smart-zones-'));
    try {
      const engine1 = new SmartZoneEngine(dir);
      const saved = engine1.upsertZone({
        cameraId: 'cam-1',
        name: 'Crib Perimeter',
        kind: 'keep_in',
        points: SQUARE,
        enabled: true,
        cooldownSeconds: 45,
      });
      engine1.upsertZone({
        id: 'door-2',
        cameraId: 'cam-2',
        name: 'Hallway Entry',
        kind: 'doorway',
        points: CONCAVE_U,
        enabled: true,
        cooldownSeconds: 10,
      });

      const filePath = join(dir, 'smart-zones.json');
      const mode = statSync(filePath).mode & 0o777;
      assert.equal(mode, 0o600);

      // Reload from disk in a fresh instance
      const engine2 = SmartZoneEngine.open(dir);
      assert.equal(engine2.listZones().length, 2);
      assert.equal(engine2.listZones('cam-1').length, 1);
      assert.equal(engine2.listZones('cam-1')[0].id, saved.id);
      assert.equal(engine2.listZones('cam-2')[0].id, 'door-2');

      // Delete zone and verify persistence
      assert.equal(engine2.deleteZone(saved.id), true);
      assert.equal(engine2.deleteZone('nonexistent'), false);

      const engine3 = new SmartZoneEngine(dir);
      assert.equal(engine3.listZones().length, 1);
      assert.equal(engine3.listZones('cam-1').length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('MotionHeatmapTracker', () => {
  it('splats Gaussian kernels, normalizes to [0, 1], and recovers hotspots accurately', () => {
    const tracker = new MotionHeatmapTracker(1_000);

    const empty = tracker.getSnapshot();
    assert.equal(empty.cols, HEATMAP_COLS);
    assert.equal(empty.rows, HEATMAP_ROWS);
    assert.equal(empty.values.length, HEATMAP_COLS * HEATMAP_ROWS);
    assert.equal(empty.maxValue, 0);
    assert.equal(empty.hotspot, null);
    assert.equal(empty.sampleCount, 0);

    // Splat at (0.25, 0.75)
    tracker.recordPoint(0.25, 0.75, 2.0, 1.6, 2_000);
    tracker.recordPoint(0.25, 0.75, 1.0, 1.6, 3_000);
    const snap = tracker.getSnapshot();

    assert.equal(snap.sampleCount, 2);
    assert.ok(snap.maxValue > 2.0);
    assert.ok(snap.hotspot !== null);
    assert.ok(Math.abs(snap.hotspot.x - 0.25) < 0.04, `expected x near 0.25, got ${snap.hotspot.x}`);
    assert.ok(Math.abs(snap.hotspot.y - 0.75) < 0.05, `expected y near 0.75, got ${snap.hotspot.y}`);

    // All normalized values lie in [0, 1] with exact peak = 1
    let minV = Infinity;
    let maxV = -Infinity;
    for (const v of snap.values) {
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }
    assert.ok(minV >= 0);
    assert.equal(maxV, 1);

    // Nearby cell has higher energy than distant corner
    const nearCol = Math.floor(0.25 * HEATMAP_COLS);
    const nearRow = Math.floor(0.75 * HEATMAP_ROWS);
    const nearVal = snap.values[nearRow * HEATMAP_COLS + nearCol];
    const farVal = snap.values[0];
    assert.ok(nearVal > 0.8);
    assert.ok(farVal < 0.01);

    // Decay reduces raw maxValue while keeping normalized peak at 1
    const beforeDecayMax = snap.maxValue;
    tracker.applyDecay(0.5);
    const decayed = tracker.getSnapshot();
    assert.ok(Math.abs(decayed.maxValue - beforeDecayMax * 0.5) < 1e-4);
    assert.equal(Math.max(...decayed.values), 1);

    // Reset clears grid
    tracker.reset(4_000);
    const cleared = tracker.getSnapshot();
    assert.equal(cleared.maxValue, 0);
    assert.equal(cleared.hotspot, null);
    assert.equal(cleared.sampleCount, 0);
  });

  it('supports bounding-box splats and recovers box center hotspot', () => {
    const tracker = new MotionHeatmapTracker(1_000);
    tracker.recordBBox({ x: 0.4, y: 0.2, width: 0.2, height: 0.4 }, 1.5, 5_000);
    const snap = tracker.getSnapshot();
    assert.ok(snap.hotspot !== null);
    assert.ok(Math.abs(snap.hotspot.x - 0.5) < 0.04);
    assert.ok(Math.abs(snap.hotspot.y - 0.4) < 0.05);
  });
});

describe('SleepStageEstimator', () => {
  it('returns unknown with insufficient samples', () => {
    const estimator = new SleepStageEstimator();
    estimator.addSample({ timestampMs: 1_000, motionEnergy: 0.01, breathingBpm: 25 });
    const est = estimator.estimate(2_000);
    assert.equal(est.stage, 'unknown');
    assert.equal(est.confidence, 'low');
    assert.equal(est.wellnessOnly, true);
  });

  it('classifies synthetic deep, active_rem, stirring, and awake windows', () => {
    const baseMs = 1_700_000_000_000;

    // 1. Deep sleep: near-zero motion + steady breathing (< 3.5 bpm SD) + quiet audio
    const deepEstimator = new SleepStageEstimator();
    const steadyBpm = [24, 25, 24.5, 25, 24.2, 24.8, 25.1, 24.6, 24.4, 25];
    steadyBpm.forEach((bpm, idx) => {
      deepEstimator.addSample({
        timestampMs: baseMs + idx * 25_000,
        motionEnergy: 0.01 + (idx % 2) * 0.005,
        breathingBpm: bpm,
        soundDb: -56,
      });
    });
    const deep = deepEstimator.estimate(baseMs + 250_000);
    assert.equal(deep.stage, 'deep');
    assert.equal(deep.confidence, 'high');
    assert.equal(deep.wellnessOnly, true);
    assert.ok(deep.breathingVariabilityBpm !== null && deep.breathingVariabilityBpm < 3.5);

    // 2. Active/REM sleep: subtle micro-twitches + irregular breathing (>= 3.5 bpm SD)
    const remEstimator = new SleepStageEstimator();
    const variableBpm = [20, 32, 22, 34, 21, 33, 23, 35, 22, 31];
    variableBpm.forEach((bpm, idx) => {
      remEstimator.addSample({
        timestampMs: baseMs + idx * 25_000,
        motionEnergy: 0.06 + (idx % 3) * 0.02,
        breathingBpm: bpm,
        soundDb: -50,
      });
    });
    const rem = remEstimator.estimate(baseMs + 250_000);
    assert.equal(rem.stage, 'active_rem');
    assert.equal(rem.wellnessOnly, true);
    assert.ok(rem.breathingVariabilityBpm !== null && rem.breathingVariabilityBpm >= 3.5);

    // 3. Stirring: moderate motion bursts
    const stirringEstimator = new SleepStageEstimator();
    const burstMotions = [0.06, 0.36, 0.12, 0.38, 0.08, 0.30, 0.10, 0.28];
    burstMotions.forEach((motionEnergy, idx) => {
      stirringEstimator.addSample({
        timestampMs: baseMs + idx * 30_000,
        motionEnergy,
        breathingBpm: 28 + (idx % 3),
        soundDb: -42,
      });
    });
    const stirring = stirringEstimator.estimate(baseMs + 240_000);
    assert.equal(stirring.stage, 'stirring');
    assert.equal(stirring.wellnessOnly, true);

    // 4. Awake via sustained high motion
    const awakeMotionEstimator = new SleepStageEstimator();
    for (let idx = 0; idx < 8; idx++) {
      awakeMotionEstimator.addSample({
        timestampMs: baseMs + idx * 25_000,
        motionEnergy: 0.65,
        breathingBpm: 36,
        soundDb: -40,
      });
    }
    const awakeMotion = awakeMotionEstimator.estimate(baseMs + 200_000);
    assert.equal(awakeMotion.stage, 'awake');
    assert.equal(awakeMotion.wellnessOnly, true);

    // 5. Awake via loud vocalization / crying
    const awakeCryEstimator = new SleepStageEstimator();
    for (let idx = 0; idx < 6; idx++) {
      awakeCryEstimator.addSample({
        timestampMs: baseMs + idx * 20_000,
        motionEnergy: 0.25,
        soundDb: idx >= 2 ? -20 : -45,
      });
    }
    const awakeCry = awakeCryEstimator.estimate(baseMs + 120_000);
    assert.equal(awakeCry.stage, 'awake');
    assert.equal(awakeCry.wellnessOnly, true);
  });

  it('prunes samples outside the rolling 5-minute window', () => {
    const estimator = new SleepStageEstimator({ windowMinutes: 5 });
    const t0 = 1_700_000_000_000;

    // Early awake burst
    for (let i = 0; i < 5; i++) {
      estimator.addSample({ timestampMs: t0 + i * 10_000, motionEnergy: 0.85, soundDb: -18 });
    }
    assert.equal(estimator.estimate(t0 + 50_000).stage, 'awake');

    // Six minutes later, calm deep sleep samples should classify as deep
    const tLater = t0 + 6 * 60_000;
    for (let i = 0; i < 6; i++) {
      estimator.addSample({
        timestampMs: tLater + i * 20_000,
        motionEnergy: 0.01,
        breathingBpm: 24.5 + (i % 2) * 0.4,
        soundDb: -58,
      });
    }
    assert.equal(estimator.estimate(tLater + 120_000).stage, 'deep');
  });
});

describe('SmartDirector', () => {
  function signal(
    cameraId: string,
    overrides: Partial<CameraActivitySignal> = {},
  ): CameraActivitySignal {
    return {
      cameraId,
      online: true,
      motionLevel: 0,
      audioDb: -60,
      hasAlert: false,
      hasPose: false,
      updatedAtMs: 1_000,
      ...overrides,
    };
  }

  it('enforces hold-time stability and hysteresis switch margin', () => {
    const director = new SmartDirector({ minHoldMs: 5_000, switchMargin: 0.2 });

    // Initial pick: cam-a has higher activity
    const first = director.evaluate([
      signal('cam-a', { motionLevel: 0.6, hasPose: true }),
      signal('cam-b', { motionLevel: 0.1 }),
    ], 10_000);
    assert.equal(first.activeCameraId, 'cam-a');
    assert.equal(first.switched, true);
    assert.equal(first.heldUntilMs, 15_000);

    // During hold window (t=12_000 < 15_000), cam-b gets loud audio but no alert -> must hold cam-a
    const duringHold = director.evaluate([
      signal('cam-a', { motionLevel: 0.1 }),
      signal('cam-b', { motionLevel: 0.8, audioDb: -15, hasPose: true }),
    ], 12_000);
    assert.equal(duringHold.activeCameraId, 'cam-a');
    assert.equal(duringHold.switched, false);

    // After hold window (t=15_500), cam-b leads by < 0.2 margin -> stays on cam-a (hysteresis)
    const smallMargin = director.evaluate([
      signal('cam-a', { motionLevel: 0.4 }),
      signal('cam-b', { motionLevel: 0.7 }), // score delta = (0.7 - 0.4) * 0.30 = 0.09 < 0.2
    ], 15_500);
    assert.equal(smallMargin.activeCameraId, 'cam-a');
    assert.equal(smallMargin.switched, false);

    // After hold window, cam-b leads by >= 0.2 (loud audio > -40 dBFS) -> switches cleanly
    const clearLead = director.evaluate([
      signal('cam-a', { motionLevel: 0.2, audioDb: -55 }),
      signal('cam-b', { motionLevel: 0.5, audioDb: -20, hasPose: true }),
    ], 16_000);
    assert.equal(clearLead.activeCameraId, 'cam-b');
    assert.equal(clearLead.switched, true);
    assert.equal(clearLead.heldUntilMs, 21_000);
  });

  it('immediately preempts hold window for active alerts', () => {
    const director = new SmartDirector({ minHoldMs: 10_000, switchMargin: 0.2 });

    const initial = director.evaluate([
      signal('cam-crib', { motionLevel: 0.5, hasPose: true }),
      signal('cam-wide', { motionLevel: 0.1 }),
    ], 1_000);
    assert.equal(initial.activeCameraId, 'cam-crib');

    // Only 500ms into a 10s hold window, cam-wide raises an alert -> preempts immediately
    const preempted = director.evaluate([
      signal('cam-crib', { motionLevel: 0.5, hasPose: true }),
      signal('cam-wide', { motionLevel: 0.1, hasAlert: true }),
    ], 1_500);
    assert.equal(preempted.activeCameraId, 'cam-wide');
    assert.equal(preempted.switched, true);
    assert.ok(preempted.scores['cam-wide'] > preempted.scores['cam-crib']);
  });

  it('honors camera pinning, disable flag, and offline failover', () => {
    const director = new SmartDirector({ minHoldMs: 5_000 });

    director.pinCamera('cam-crib');
    const pinned = director.evaluate([
      signal('cam-crib', { motionLevel: 0.0 }),
      signal('cam-wide', { motionLevel: 0.9, audioDb: -12, hasAlert: true }),
    ], 1_000);
    assert.equal(pinned.activeCameraId, 'cam-crib');

    // Release pin -> alert on cam-wide immediately takes over
    director.pinCamera(null);
    const unpinned = director.evaluate([
      signal('cam-crib', { motionLevel: 0.0 }),
      signal('cam-wide', { motionLevel: 0.9, audioDb: -12, hasAlert: true }),
    ], 2_000);
    assert.equal(unpinned.activeCameraId, 'cam-wide');

    // Disable auto-switching -> holds cam-wide even if cam-crib alerts
    director.setEnabled(false);
    const disabled = director.evaluate([
      signal('cam-crib', { hasAlert: true }),
      signal('cam-wide', { motionLevel: 0.0 }),
    ], 20_000);
    assert.equal(disabled.activeCameraId, 'cam-wide');
    assert.equal(disabled.switched, false);

    // If all cameras go offline -> activeCameraId becomes null
    const allOffline = director.evaluate([
      signal('cam-crib', { online: false }),
      signal('cam-wide', { online: false }),
    ], 25_000);
    assert.equal(allOffline.activeCameraId, null);
  });

  it('runs parallel synchronized captures with partial failure resilience', async () => {
    const director = new SmartDirector();
    const started: string[] = [];
    const seenEventIds = new Set<string>();
    let releaseCapture!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseCapture = resolve;
    });

    const capturePromise = director.triggerSynchronizedCapture(
      ['cam-crib', 'cam-wide', 'cam-crib', 'cam-offline'],
      async (cameraId, eventId) => {
        started.push(cameraId);
        seenEventIds.add(eventId);
        await gate;
        if (cameraId === 'cam-offline') {
          throw new Error('RTSP stream unreachable');
        }
        return { clipId: `clip-${cameraId}-${eventId.slice(0, 8)}` };
      },
      { nowMs: 1_700_000_000_000 },
    );

    // Yield microtasks and verify all 3 unique cameras started in parallel before gate resolved
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(started, ['cam-crib', 'cam-wide', 'cam-offline']);

    releaseCapture();
    const result = await capturePromise;

    assert.equal(seenEventIds.size, 1);
    assert.equal(result.eventId, [...seenEventIds][0]);
    assert.equal(result.triggeredAt, new Date(1_700_000_000_000).toISOString());
    assert.equal(result.captured.length, 3);

    assert.equal(result.captured[0].cameraId, 'cam-crib');
    assert.equal(result.captured[0].ok, true);
    assert.ok(result.captured[0].clipId?.startsWith('clip-cam-crib-'));

    assert.equal(result.captured[1].cameraId, 'cam-wide');
    assert.equal(result.captured[1].ok, true);
    assert.ok(result.captured[1].clipId?.startsWith('clip-cam-wide-'));

    assert.equal(result.captured[2].cameraId, 'cam-offline');
    assert.equal(result.captured[2].ok, false);
    assert.equal(result.captured[2].error, 'RTSP stream unreachable');
  });
});
