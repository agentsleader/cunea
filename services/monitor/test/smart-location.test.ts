import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import {
  SmartLocationStore,
  analyzeSmartLocation,
  computeHomography,
  decodeJpegToLuma,
  projectToCribFloor,
} from '../src/smart-location.ts';
import type { NormalizedPoint } from '../src/smart-location.ts';

function createTempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'smart-location-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function drawLine(
  luma: Uint8Array,
  width: number,
  height: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  thickness: number,
  value: number,
): void {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy) * 2));
  const half = Math.max(0.5, thickness * 0.5);
  const r = Math.ceil(half);
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const cx = x0 + dx * t;
    const cy = y0 + dy * t;
    for (let oy = -r; oy <= r; oy++) {
      for (let ox = -r; ox <= r; ox++) {
        if (ox * ox + oy * oy > (half + 0.35) * (half + 0.35)) continue;
        const px = Math.round(cx + ox);
        const py = Math.round(cy + oy);
        if (px >= 0 && px < width && py >= 0 && py < height) {
          luma[py * width + px] = value;
        }
      }
    }
  }
}

function fillQuad(
  luma: Uint8Array,
  width: number,
  height: number,
  quad: readonly [NormalizedPoint, NormalizedPoint, NormalizedPoint, NormalizedPoint],
  value: number,
): void {
  const pts = quad.map((p) => ({ x: p.x * width, y: p.y * height }));
  const cross = (a: NormalizedPoint, b: NormalizedPoint, p: NormalizedPoint) =>
    (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = { x: x + 0.5, y: y + 0.5 };
      const c0 = cross(pts[0]!, pts[1]!, p);
      const c1 = cross(pts[1]!, pts[2]!, p);
      const c2 = cross(pts[2]!, pts[3]!, p);
      const c3 = cross(pts[3]!, pts[0]!, p);
      const allPos = c0 >= 0 && c1 >= 0 && c2 >= 0 && c3 >= 0;
      const allNeg = c0 <= 0 && c1 <= 0 && c2 <= 0 && c3 <= 0;
      if (allPos || allNeg) {
        luma[y * width + x] = value;
      }
    }
  }
}

function renderQuadCribScene(
  width: number,
  height: number,
  quad: readonly [NormalizedPoint, NormalizedPoint, NormalizedPoint, NormalizedPoint],
  options: { bg?: number; mattress?: number; rail?: number; railThickness?: number } = {},
): Uint8Array {
  const bg = options.bg ?? 52;
  const mattress = options.mattress ?? 112;
  const rail = options.rail ?? 220;
  const thickness = options.railThickness ?? 3;
  const luma = new Uint8Array(width * height).fill(bg);

  fillQuad(luma, width, height, quad, mattress);
  for (let i = 0; i < 4; i++) {
    const a = quad[i]!;
    const b = quad[(i + 1) % 4]!;
    drawLine(luma, width, height, a.x * width, a.y * height, b.x * width, b.y * height, thickness, rail);
  }
  return luma;
}

function rotatePointPixelSpace(
  pt: NormalizedPoint,
  width: number,
  height: number,
  angleDeg: number,
): NormalizedPoint {
  const cx = width * 0.5;
  const cy = height * 0.5;
  const rad = (angleDeg * Math.PI) / 180;
  const dx = pt.x * width - cx;
  const dy = pt.y * height - cy;
  const rx = dx * Math.cos(rad) - dy * Math.sin(rad) + cx;
  const ry = dx * Math.sin(rad) + dy * Math.cos(rad) + cy;
  return { x: rx / width, y: ry / height };
}

test('detects overhead crib scene with low pitch, accurate cribRoi, and high placementScore', () => {
  const width = 160;
  const height = 120;
  const quad: [NormalizedPoint, NormalizedPoint, NormalizedPoint, NormalizedPoint] = [
    { x: 0.2, y: 0.18 },
    { x: 0.8, y: 0.18 },
    { x: 0.8, y: 0.82 },
    { x: 0.2, y: 0.82 },
  ];
  const luma = renderQuadCribScene(width, height, quad);

  const cal = analyzeSmartLocation('cam-overhead', { width, height, luma }, 1_700_000_000_000);

  assert.equal(cal.cameraId, 'cam-overhead');
  assert.equal(cal.scannedAt, '2023-11-14T22:13:20.000Z');
  assert.equal(cal.mountType, 'overhead');
  assert.ok(cal.pitchDegrees <= 15, `expected low pitchDegrees, got ${cal.pitchDegrees}`);
  assert.ok(Math.abs(cal.rollDegrees) <= 3, `expected near-zero rollDegrees, got ${cal.rollDegrees}`);
  assert.equal(cal.recommendedRotation, 0);
  assert.equal(cal.lightingQuality, 'good');
  assert.equal(cal.confidence, 'high');
  assert.ok(cal.placementScore >= 85, `expected high placementScore, got ${cal.placementScore}`);
  assert.ok(Math.abs(cal.cribRoi.x - 0.2) <= 0.05, `cribRoi.x=${cal.cribRoi.x}`);
  assert.ok(Math.abs(cal.cribRoi.y - 0.18) <= 0.05, `cribRoi.y=${cal.cribRoi.y}`);
  assert.ok(Math.abs(cal.cribRoi.width - 0.6) <= 0.08, `cribRoi.width=${cal.cribRoi.width}`);
  assert.ok(Math.abs(cal.cribRoi.height - 0.64) <= 0.08, `cribRoi.height=${cal.cribRoi.height}`);
  assert.ok(Math.abs(cal.railLineY - 0.18) <= 0.06, `railLineY=${cal.railLineY}`);
  assert.equal(cal.homography.length, 9);
});

test('detects tilted camera (+18 deg roll) within +/-4 deg and emits tilt warning and suggestion', () => {
  const width = 160;
  const height = 120;
  const baseQuad: [NormalizedPoint, NormalizedPoint, NormalizedPoint, NormalizedPoint] = [
    { x: 0.25, y: 0.22 },
    { x: 0.75, y: 0.22 },
    { x: 0.75, y: 0.78 },
    { x: 0.25, y: 0.78 },
  ];
  const tiltedQuad: [NormalizedPoint, NormalizedPoint, NormalizedPoint, NormalizedPoint] = [
    rotatePointPixelSpace(baseQuad[0], width, height, 18),
    rotatePointPixelSpace(baseQuad[1], width, height, 18),
    rotatePointPixelSpace(baseQuad[2], width, height, 18),
    rotatePointPixelSpace(baseQuad[3], width, height, 18),
  ];
  const luma = renderQuadCribScene(width, height, tiltedQuad);

  const cal = analyzeSmartLocation('cam-tilted', { width, height, luma });

  assert.ok(
    Math.abs(cal.rollDegrees - 18) <= 4,
    `expected rollDegrees within 18 +/- 4, got ${cal.rollDegrees}`,
  );
  assert.equal(cal.recommendedRotation, 0);
  assert.ok(
    cal.warnings.some((w) => /tilt|horizon/i.test(w)),
    `expected tilt warning, got: ${JSON.stringify(cal.warnings)}`,
  );
  assert.ok(
    cal.suggestions.some((s) => /level|rotat|straighten/i.test(s)),
    `expected leveling suggestion, got: ${JSON.stringify(cal.suggestions)}`,
  );
});

test('detects angled/corner mount trapezoid and projects all 4 cribQuad corners onto canonical crib floor', () => {
  const width = 160;
  const height = 120;
  const trapezoid: [NormalizedPoint, NormalizedPoint, NormalizedPoint, NormalizedPoint] = [
    { x: 0.34, y: 0.22 },
    { x: 0.76, y: 0.22 },
    { x: 0.90, y: 0.84 },
    { x: 0.14, y: 0.84 },
  ];
  const luma = renderQuadCribScene(width, height, trapezoid);

  const cal = analyzeSmartLocation('cam-corner', { width, height, luma });

  assert.ok(
    cal.mountType === 'angled_high' || cal.mountType === 'corner_wide',
    `expected angled_high or corner_wide, got ${cal.mountType}`,
  );
  assert.ok(cal.pitchDegrees >= 22 && cal.pitchDegrees <= 75, `pitchDegrees=${cal.pitchDegrees}`);
  assert.equal(cal.homography.length, 9);

  // Verify the trapezoid geometry was captured (bottom wider than top).
  const topW = cal.cribQuad[1].x - cal.cribQuad[0].x;
  const botW = cal.cribQuad[2].x - cal.cribQuad[3].x;
  assert.ok(botW > topW + 0.12, `expected trapezoidal bottom width (${botW}) > top width (${topW})`);

  // Verify homography maps all 4 cribQuad corners accurately to (0,0), (1,0), (1,1), (0,1).
  const expectedFloor: readonly NormalizedPoint[] = [
    { x: 0, y: 0 },
    { x: 1, y: 0 },
    { x: 1, y: 1 },
    { x: 0, y: 1 },
  ];
  for (let i = 0; i < 4; i++) {
    const mapped = projectToCribFloor(cal.cribQuad[i]!, cal.homography);
    assert.ok(
      Math.abs(mapped.x - expectedFloor[i]!.x) < 1e-4 &&
      Math.abs(mapped.y - expectedFloor[i]!.y) < 1e-4,
      `corner ${i}: expected (${expectedFloor[i]!.x}, ${expectedFloor[i]!.y}), got (${mapped.x}, ${mapped.y})`,
    );
  }

  // Verify center of crib projects close to the canonical crib center.
  const center = {
    x: (cal.cribQuad[0].x + cal.cribQuad[1].x + cal.cribQuad[2].x + cal.cribQuad[3].x) * 0.25,
    y: (cal.cribQuad[0].y + cal.cribQuad[1].y + cal.cribQuad[2].y + cal.cribQuad[3].y) * 0.25,
  };
  const mappedCenter = projectToCribFloor(center, cal.homography);
  assert.ok(mappedCenter.x > 0.35 && mappedCenter.x < 0.65, `center.x=${mappedCenter.x}`);
  assert.ok(mappedCenter.y > 0.35 && mappedCenter.y < 0.75, `center.y=${mappedCenter.y}`);
});

test('detects side_level mount with periodic vertical crib slats and low_upward mount', () => {
  const width = 160;
  const height = 120;

  // Side-level crib view with horizontal top/bottom rails and evenly spaced vertical slats.
  const sideLuma = new Uint8Array(width * height).fill(50);
  drawLine(sideLuma, width, height, 20, 26, 140, 26, 3, 225);
  drawLine(sideLuma, width, height, 20, 96, 140, 96, 3, 225);
  for (let x = 20; x <= 140; x += 15) {
    drawLine(sideLuma, width, height, x, 26, x, 96, 2.5, 220);
  }
  const sideCal = analyzeSmartLocation('cam-side', { width, height, luma: sideLuma });
  assert.equal(sideCal.mountType, 'side_level');
  assert.ok(sideCal.pitchDegrees >= 75 && sideCal.pitchDegrees <= 90, `side pitch=${sideCal.pitchDegrees}`);

  // Low upward view: wider top rail, narrower bottom rail, brighter ceiling at top.
  const upwardQuad: [NormalizedPoint, NormalizedPoint, NormalizedPoint, NormalizedPoint] = [
    { x: 0.12, y: 0.20 },
    { x: 0.88, y: 0.20 },
    { x: 0.72, y: 0.84 },
    { x: 0.28, y: 0.84 },
  ];
  const upwardLuma = renderQuadCribScene(width, height, upwardQuad, { bg: 60, mattress: 110, rail: 225 });
  for (let y = 0; y < 20; y++) {
    upwardLuma.fill(140, y * width, (y + 1) * width);
  }
  const upCal = analyzeSmartLocation('cam-upward', { width, height, luma: upwardLuma });
  assert.equal(upCal.mountType, 'low_upward');
  assert.ok(upCal.pitchDegrees > 90, `expected pitchDegrees > 90, got ${upCal.pitchDegrees}`);
});

test('detects inverted mount via pose hints (headY > hipY) and recommends 180 deg rotation', () => {
  const width = 160;
  const height = 120;
  const quad: [NormalizedPoint, NormalizedPoint, NormalizedPoint, NormalizedPoint] = [
    { x: 0.22, y: 0.20 },
    { x: 0.78, y: 0.20 },
    { x: 0.78, y: 0.80 },
    { x: 0.22, y: 0.80 },
  ];
  const luma = renderQuadCribScene(width, height, quad);

  const cal = analyzeSmartLocation('cam-inverted', {
    width,
    height,
    luma,
    poseHints: [
      {
        bbox: { x: 0.35, y: 0.32, width: 0.3, height: 0.36 },
        headY: 0.64,
        hipY: 0.42,
      },
    ],
  });

  assert.equal(cal.mountType, 'inverted');
  assert.equal(cal.recommendedRotation, 180);
  assert.ok(cal.warnings.some((w) => /upside-down|inverted/i.test(w)));
  assert.ok(cal.suggestions.some((s) => /180°|flip|upright/i.test(s)));
});

test('flags too_dark / occluded frame with low placementScore and low confidence', () => {
  const width = 160;
  const height = 120;
  const luma = new Uint8Array(width * height);
  for (let i = 0; i < luma.length; i++) {
    luma[i] = i % 7;
  }

  const cal = analyzeSmartLocation('cam-dark', { width, height, luma });

  assert.equal(cal.lightingQuality, 'too_dark');
  assert.equal(cal.confidence, 'low');
  assert.ok(cal.placementScore <= 30, `expected low placementScore, got ${cal.placementScore}`);
  assert.ok(cal.warnings.some((w) => /dark|obstructed/i.test(w)));
  assert.equal(cal.homography.length, 9);
  assert.ok(cal.homography.every((v) => Number.isFinite(v)));
});

test('downsamples high-resolution frame quickly and computes exact homography directly', () => {
  const width = 640;
  const height = 480;
  const quad: [NormalizedPoint, NormalizedPoint, NormalizedPoint, NormalizedPoint] = [
    { x: 0.2, y: 0.2 },
    { x: 0.8, y: 0.2 },
    { x: 0.8, y: 0.8 },
    { x: 0.2, y: 0.8 },
  ];
  const luma = renderQuadCribScene(width, height, quad, { railThickness: 8 });

  const start = performance.now();
  const cal = analyzeSmartLocation('cam-hd', { width, height, luma });
  const elapsedMs = performance.now() - start;

  assert.equal(cal.mountType, 'overhead');
  assert.ok(elapsedMs < 200, `expected fast scan, took ${elapsedMs.toFixed(1)}ms`);

  const src: [NormalizedPoint, NormalizedPoint, NormalizedPoint, NormalizedPoint] = [
    { x: 0.3, y: 0.2 },
    { x: 0.7, y: 0.25 },
    { x: 0.9, y: 0.85 },
    { x: 0.1, y: 0.8 },
  ];
  const h = computeHomography(src);
  assert.equal(h.length, 9);
  assert.ok(Math.abs(projectToCribFloor(src[0], h).x - 0) < 1e-9);
  assert.ok(Math.abs(projectToCribFloor(src[0], h).y - 0) < 1e-9);
  assert.ok(Math.abs(projectToCribFloor(src[1], h).x - 1) < 1e-9);
  assert.ok(Math.abs(projectToCribFloor(src[1], h).y - 0) < 1e-9);
  assert.ok(Math.abs(projectToCribFloor(src[2], h).x - 1) < 1e-9);
  assert.ok(Math.abs(projectToCribFloor(src[2], h).y - 1) < 1e-9);
  assert.ok(Math.abs(projectToCribFloor(src[3], h).x - 0) < 1e-9);
  assert.ok(Math.abs(projectToCribFloor(src[3], h).y - 1) < 1e-9);
});

test('decodeJpegToLuma validates invalid payloads safely', async () => {
  await assert.rejects(() => decodeJpegToLuma(new Uint8Array(0)), /Invalid JPEG payload size/);
  await assert.rejects(() => decodeJpegToLuma(new Uint8Array([0x00, 0x01, 0x02, 0x03])), /SOI marker/);
  await assert.rejects(() => decodeJpegToLuma(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), 8, 8), /target dimensions/);
});

test('SmartLocationStore persists calibrations with 0700 dir, 0600 file, reload, list, delete, and O_NOFOLLOW', (t) => {
  const root = createTempDir(t);
  const dataDir = join(root, 'private-calibrations');

  const quad: [NormalizedPoint, NormalizedPoint, NormalizedPoint, NormalizedPoint] = [
    { x: 0.2, y: 0.2 },
    { x: 0.8, y: 0.2 },
    { x: 0.8, y: 0.8 },
    { x: 0.2, y: 0.8 },
  ];
  const luma = renderQuadCribScene(160, 120, quad);
  const calA = analyzeSmartLocation('cam-a', { width: 160, height: 120, luma }, 1_700_000_001_000);
  const calB = analyzeSmartLocation('cam-b', { width: 160, height: 120, luma }, 1_700_000_002_000);

  const store = SmartLocationStore.open(dataDir);
  assert.equal(store.getCalibration('cam-a'), null);
  assert.deepEqual(store.listCalibrations(), []);

  store.saveCalibration(calA);
  store.saveCalibration(calB);

  const dirMode = statSync(dataDir).mode & 0o777;
  const filePath = join(dataDir, 'camera-calibrations.json');
  const fileMode = statSync(filePath).mode & 0o777;
  assert.equal(dirMode, 0o700, `expected 0700 directory mode, got ${dirMode.toString(8)}`);
  assert.equal(fileMode, 0o600, `expected 0600 file mode, got ${fileMode.toString(8)}`);

  // Reload from disk in a fresh store instance.
  const reloaded = SmartLocationStore.open(dataDir);
  assert.deepEqual(reloaded.getCalibration('cam-a'), calA);
  assert.deepEqual(reloaded.getCalibration('cam-b'), calB);
  assert.deepEqual(
    reloaded.listCalibrations().map((c) => c.cameraId),
    ['cam-a', 'cam-b'],
  );

  // Delete and verify persisted removal.
  assert.equal(reloaded.deleteCalibration('cam-a'), true);
  assert.equal(reloaded.deleteCalibration('cam-a'), false);
  const afterDelete = SmartLocationStore.open(dataDir);
  assert.equal(afterDelete.getCalibration('cam-a'), null);
  assert.deepEqual(
    afterDelete.listCalibrations().map((c) => c.cameraId),
    ['cam-b'],
  );

  // Verify O_NOFOLLOW rejects symlink at camera-calibrations.json.
  const symlinkDir = join(root, 'symlink-dir');
  const decoy = join(root, 'decoy.json');
  writeFileSync(decoy, JSON.stringify({ version: 1, calibrations: {} }));
  SmartLocationStore.open(symlinkDir).saveCalibration(calA);
  rmSync(join(symlinkDir, 'camera-calibrations.json'));
  symlinkSync(decoy, join(symlinkDir, 'camera-calibrations.json'));
  assert.throws(() => SmartLocationStore.open(symlinkDir));
});
