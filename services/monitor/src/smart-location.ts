import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

export type CameraMountType =
  | 'overhead'
  | 'angled_high'
  | 'corner_wide'
  | 'side_level'
  | 'low_upward'
  | 'inverted';

export interface NormalizedPoint {
  x: number;
  y: number;
}

export interface NormalizedRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CalibrationPoseHint {
  bbox: NormalizedRect;
  headY?: number;
  hipY?: number;
}

export interface CalibrationFrameInput {
  width: number;
  height: number;
  luma: Uint8Array;
  poseHints?: ReadonlyArray<CalibrationPoseHint>;
}

export type LightingQuality = 'good' | 'low_ir' | 'overexposed' | 'too_dark';
export type CalibrationConfidence = 'high' | 'medium' | 'low';

export interface SmartLocationCalibration {
  cameraId: string;
  scannedAt: string;
  mountType: CameraMountType;
  pitchDegrees: number;
  rollDegrees: number;
  yawOffsetDegrees: number;
  recommendedRotation: 0 | 90 | 180 | 270;
  cribRoi: NormalizedRect;
  cribQuad: [NormalizedPoint, NormalizedPoint, NormalizedPoint, NormalizedPoint];
  railLineY: number;
  homography: number[];
  placementScore: number;
  coveragePct: number;
  lightingQuality: LightingQuality;
  warnings: string[];
  suggestions: string[];
  confidence: CalibrationConfidence;
}

export interface DecodedLumaFrame {
  width: number;
  height: number;
  luma: Uint8Array;
}

const MAX_ANALYSIS_DIM = 160;
const MIN_FRAME_DIM = 8;
const MAX_JPEG_BYTES = 16 * 1024 * 1024;
const JPEG_DECODE_TIMEOUT_MS = 5_000;
const CONTROL_CHAR_PATTERN = /\p{Cc}/u;
const CALIBRATIONS_FILENAME = 'camera-calibrations.json';

const VALID_MOUNT_TYPES = new Set<CameraMountType>([
  'overhead',
  'angled_high',
  'corner_wide',
  'side_level',
  'low_upward',
  'inverted',
]);

const VALID_LIGHTING = new Set<LightingQuality>(['good', 'low_ir', 'overexposed', 'too_dark']);
const VALID_CONFIDENCE = new Set<CalibrationConfidence>(['high', 'medium', 'low']);
const VALID_ROTATIONS = new Set<number>([0, 90, 180, 270]);

const CANONICAL_CRIB_FLOOR: readonly [
  NormalizedPoint,
  NormalizedPoint,
  NormalizedPoint,
  NormalizedPoint,
] = [
  { x: 0, y: 0 },
  { x: 1, y: 0 },
  { x: 1, y: 1 },
  { x: 0, y: 1 },
];

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

function normalizeSigned180(degrees: number): number {
  let angle = ((degrees + 180) % 360 + 360) % 360 - 180;
  if (angle === -180) angle = 180;
  return angle;
}

function assertValidCameraId(cameraId: unknown): asserts cameraId is string {
  if (typeof cameraId !== 'string' || !cameraId.trim() || CONTROL_CHAR_PATTERN.test(cameraId)) {
    throw new Error('Invalid cameraId: expected a non-empty string without control characters.');
  }
}

function quadArea(
  quad: readonly [NormalizedPoint, NormalizedPoint, NormalizedPoint, NormalizedPoint],
): number {
  let sum = 0;
  for (let i = 0; i < 4; i++) {
    const cur = quad[i]!;
    const next = quad[(i + 1) % 4]!;
    sum += cur.x * next.y - next.x * cur.y;
  }
  return Math.abs(sum) * 0.5;
}

function rectFromQuad(
  quad: readonly [NormalizedPoint, NormalizedPoint, NormalizedPoint, NormalizedPoint],
): NormalizedRect {
  let minX = 1;
  let minY = 1;
  let maxX = 0;
  let maxY = 0;
  for (const pt of quad) {
    if (pt.x < minX) minX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y > maxY) maxY = pt.y;
  }
  const x = clamp(minX, 0, 1);
  const y = clamp(minY, 0, 1);
  const width = clamp(maxX - x, 0.05, 1 - x);
  const height = clamp(maxY - y, 0.05, 1 - y);
  return {
    x: roundTo(x, 4),
    y: roundTo(y, 4),
    width: roundTo(width, 4),
    height: roundTo(height, 4),
  };
}

function quadFromRect(
  rect: NormalizedRect,
): [NormalizedPoint, NormalizedPoint, NormalizedPoint, NormalizedPoint] {
  const x0 = clamp(rect.x, 0, 0.95);
  const y0 = clamp(rect.y, 0, 0.95);
  const x1 = clamp(rect.x + rect.width, x0 + 0.05, 1);
  const y1 = clamp(rect.y + rect.height, y0 + 0.05, 1);
  return [
    { x: roundTo(x0, 4), y: roundTo(y0, 4) },
    { x: roundTo(x1, 4), y: roundTo(y0, 4) },
    { x: roundTo(x1, 4), y: roundTo(y1, 4) },
    { x: roundTo(x0, 4), y: roundTo(y1, 4) },
  ];
}

function downsampleLumaUniform(
  luma: Uint8Array,
  srcW: number,
  srcH: number,
): { width: number; height: number; luma: Uint8Array } {
  const maxDim = Math.max(srcW, srcH);
  if (maxDim <= MAX_ANALYSIS_DIM) {
    return { width: srcW, height: srcH, luma };
  }
  const scale = MAX_ANALYSIS_DIM / maxDim;
  const dstW = Math.max(MIN_FRAME_DIM, Math.round(srcW * scale));
  const dstH = Math.max(MIN_FRAME_DIM, Math.round(srcH * scale));
  const out = new Uint8Array(dstW * dstH);
  const xStep = srcW / dstW;
  const yStep = srcH / dstH;

  for (let dy = 0; dy < dstH; dy++) {
    const sy0 = Math.floor(dy * yStep);
    const sy1 = Math.min(srcH, Math.max(sy0 + 1, Math.ceil((dy + 1) * yStep)));
    const rowOffset = dy * dstW;
    for (let dx = 0; dx < dstW; dx++) {
      const sx0 = Math.floor(dx * xStep);
      const sx1 = Math.min(srcW, Math.max(sx0 + 1, Math.ceil((dx + 1) * xStep)));
      let sum = 0;
      let count = 0;
      for (let sy = sy0; sy < sy1; sy++) {
        const sRow = sy * srcW;
        for (let sx = sx0; sx < sx1; sx++) {
          sum += luma[sRow + sx]!;
          count++;
        }
      }
      out[rowOffset + dx] = count > 0 ? Math.round(sum / count) : 0;
    }
  }
  return { width: dstW, height: dstH, luma: out };
}

interface LightingMetrics {
  quality: LightingQuality;
  meanLuma: number;
  stdLuma: number;
  p05: number;
  p95: number;
  topMean: number;
  bottomMean: number;
  saturatedRatio: number;
}

function analyzeLighting(luma: Uint8Array, width: number, height: number): LightingMetrics {
  const total = width * height;
  const hist = new Uint32Array(256);
  let sum = 0;
  let sumSq = 0;
  let saturated = 0;
  const topEnd = Math.max(1, Math.floor(height / 3));
  const botStart = Math.min(height - 1, Math.floor((height * 2) / 3));
  let topSum = 0;
  let topCount = 0;
  let botSum = 0;
  let botCount = 0;

  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const v = luma[row + x]!;
      hist[v]!++;
      sum += v;
      sumSq += v * v;
      if (v >= 245) saturated++;
      if (y < topEnd) {
        topSum += v;
        topCount++;
      } else if (y >= botStart) {
        botSum += v;
        botCount++;
      }
    }
  }

  const meanLuma = sum / total;
  const variance = Math.max(0, sumSq / total - meanLuma * meanLuma);
  const stdLuma = Math.sqrt(variance);
  const saturatedRatio = saturated / total;

  let p05 = 0;
  let p95 = 255;
  const target05 = total * 0.05;
  const target95 = total * 0.95;
  let acc = 0;
  let found05 = false;
  for (let i = 0; i < 256; i++) {
    acc += hist[i]!;
    if (!found05 && acc >= target05) {
      p05 = i;
      found05 = true;
    }
    if (acc >= target95) {
      p95 = i;
      break;
    }
  }

  let quality: LightingQuality = 'good';
  if (meanLuma < 24 || (p95 < 42 && stdLuma < 12)) {
    quality = 'too_dark';
  } else if (meanLuma > 228 || (saturatedRatio > 0.35 && meanLuma > 185)) {
    quality = 'overexposed';
  } else if (meanLuma < 65 && stdLuma < 28) {
    quality = 'low_ir';
  }

  return {
    quality,
    meanLuma,
    stdLuma,
    p05,
    p95,
    topMean: topCount > 0 ? topSum / topCount : meanLuma,
    bottomMean: botCount > 0 ? botSum / botCount : meanLuma,
    saturatedRatio,
  };
}

interface SobelField {
  gx: Float32Array;
  gy: Float32Array;
  mag: Float32Array;
  angleDeg: Float32Array;
  maxMag: number;
  edgeThreshold: number;
  strongCount: number;
}

function gaussianBlur5x5(luma: Uint8Array, width: number, height: number): Float32Array {
  const n = width * height;
  const tmp = new Float32Array(n);
  const out = new Float32Array(n);

  // Horizontal separable pass: [1, 4, 6, 4, 1] / 16
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const x0 = x >= 2 ? x - 2 : 0;
      const x1 = x >= 1 ? x - 1 : 0;
      const x3 = x + 1 < width ? x + 1 : width - 1;
      const x4 = x + 2 < width ? x + 2 : width - 1;
      tmp[row + x] =
        (luma[row + x0]! +
          4 * luma[row + x1]! +
          6 * luma[row + x]! +
          4 * luma[row + x3]! +
          luma[row + x4]!) *
        0.0625;
    }
  }

  // Vertical separable pass: [1, 4, 6, 4, 1] / 16
  for (let y = 0; y < height; y++) {
    const y0 = (y >= 2 ? y - 2 : 0) * width;
    const y1 = (y >= 1 ? y - 1 : 0) * width;
    const y2 = y * width;
    const y3 = (y + 1 < height ? y + 1 : height - 1) * width;
    const y4 = (y + 2 < height ? y + 2 : height - 1) * width;
    for (let x = 0; x < width; x++) {
      out[y2 + x] =
        (tmp[y0 + x]! +
          4 * tmp[y1 + x]! +
          6 * tmp[y2 + x]! +
          4 * tmp[y3 + x]! +
          tmp[y4 + x]!) *
        0.0625;
    }
  }

  return out;
}

function computeSobelField(luma: Uint8Array, width: number, height: number): SobelField {
  const smooth = gaussianBlur5x5(luma, width, height);
  const n = width * height;
  const gx = new Float32Array(n);
  const gy = new Float32Array(n);
  const mag = new Float32Array(n);
  const angleDeg = new Float32Array(n);

  let maxMag = 0;
  let magSum = 0;
  let interiorCount = 0;

  for (let y = 1; y < height - 1; y++) {
    const rowPrev = (y - 1) * width;
    const rowCur = y * width;
    const rowNext = (y + 1) * width;
    for (let x = 1; x < width - 1; x++) {
      const tl = smooth[rowPrev + x - 1]!;
      const tc = smooth[rowPrev + x]!;
      const tr = smooth[rowPrev + x + 1]!;
      const ml = smooth[rowCur + x - 1]!;
      const mr = smooth[rowCur + x + 1]!;
      const bl = smooth[rowNext + x - 1]!;
      const bc = smooth[rowNext + x]!;
      const br = smooth[rowNext + x + 1]!;

      const dx = -tl + tr - 2 * ml + 2 * mr - bl + br;
      const dy = -tl - 2 * tc - tr + bl + 2 * bc + br;
      const m = Math.hypot(dx, dy);
      const idx = rowCur + x;
      gx[idx] = dx;
      gy[idx] = dy;
      mag[idx] = m;
      if (m > maxMag) maxMag = m;
      magSum += m;
      interiorCount++;

      // Tangent angle along the edge in [0, 180): 0 = horizontal edge, 90 = vertical edge.
      let deg = (Math.atan2(dx, -dy) * 180) / Math.PI;
      if (deg < 0) deg += 180;
      if (deg >= 180) deg -= 180;
      angleDeg[idx] = deg;
    }
  }

  const meanMag = interiorCount > 0 ? magSum / interiorCount : 0;
  const edgeThreshold = Math.max(28, Math.min(maxMag * 0.22, Math.max(meanMag * 2.2, maxMag * 0.14)));

  let strongCount = 0;
  for (let i = 0; i < n; i++) {
    if (mag[i]! >= edgeThreshold) strongCount++;
  }

  return { gx, gy, mag, angleDeg, maxMag, edgeThreshold, strongCount };
}

interface OrientationSummary {
  rollDegrees: number;
  axisProminence: number;
  smoothHist: Float64Array;
}

function analyzeOrientationHistogram(
  sobel: SobelField,
  width: number,
  height: number,
): OrientationSummary {
  const hist = new Float64Array(180);
  const threshold = sobel.edgeThreshold;
  let totalWeight = 0;

  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const idx = row + x;
      const m = sobel.mag[idx]!;
      if (m < threshold) continue;
      const a = sobel.angleDeg[idx]!;
      const bin0 = Math.floor(a) % 180;
      const bin1 = (bin0 + 1) % 180;
      const frac = a - Math.floor(a);
      hist[bin0]! += m * (1 - frac);
      hist[bin1]! += m * frac;
      totalWeight += m;
    }
  }

  // Circular Gaussian smoothing (sigma = 1.5 deg, radius 4).
  const kernel = [0.0088, 0.036, 0.1093, 0.213, 0.2658, 0.213, 0.1093, 0.036, 0.0088];
  const smoothHist = new Float64Array(180);
  for (let b = 0; b < 180; b++) {
    let acc = 0;
    for (let k = -4; k <= 4; k++) {
      const idx = ((b + k) % 180 + 180) % 180;
      acc += hist[idx]! * kernel[k + 4]!;
    }
    smoothHist[b] = acc;
  }

  if (totalWeight <= 0) {
    return { rollDegrees: 0, axisProminence: 0, smoothHist };
  }

  // Score candidate roll angles r in [-45, +44]:
  // Direct orthogonal structural alignment (r and r+90) plus symmetric perspective pair bonus
  // around vertical (r+90 +/- alpha) so level trapezoids stay anchored at r=0 while tilted
  // rectangles peak sharply at their true roll angle.
  const scores = new Float64Array(90);
  let bestIdx = 45; // corresponds to r = 0
  let bestScore = -1;
  let scoreSum = 0;

  for (let i = 0; i < 90; i++) {
    const r = i - 45;
    const hBin = ((r % 180) + 180) % 180;
    const vBin = (hBin + 90) % 180;
    const direct = smoothHist[hBin]! + smoothHist[vBin]!;

    let symPair = 0;
    for (let alpha = 8; alpha <= 35; alpha++) {
      const leftBin = ((vBin - alpha) % 180 + 180) % 180;
      const rightBin = (vBin + alpha) % 180;
      const pairMin = Math.min(smoothHist[leftBin]!, smoothHist[rightBin]!);
      if (pairMin > 0) symPair += pairMin;
    }

    const totalScore = direct + symPair * 0.45;
    scores[i] = totalScore;
    scoreSum += totalScore;
    if (totalScore > bestScore) {
      bestScore = totalScore;
      bestIdx = i;
    }
  }

  // Parabolic sub-degree refinement around bestIdx (circular mod 90).
  const prevScore = scores[(bestIdx + 89) % 90]!;
  const curScore = scores[bestIdx]!;
  const nextScore = scores[(bestIdx + 1) % 90]!;
  const denom = prevScore - 2 * curScore + nextScore;
  let offset = 0;
  if (Math.abs(denom) > 1e-9) {
    offset = clamp(0.5 * (prevScore - nextScore) / denom, -0.5, 0.5);
  }

  let rollDegrees = bestIdx - 45 + offset;
  if (rollDegrees > 45) rollDegrees -= 90;
  if (rollDegrees < -45) rollDegrees += 90;

  const avgScore = scoreSum / 90;
  const axisProminence = avgScore > 0 ? bestScore / avgScore : 0;

  return { rollDegrees, axisProminence, smoothHist };
}

interface LinearFit {
  intercept: number;
  slope: number;
  count: number;
}

function fitRobustLine(xs: readonly number[], ys: readonly number[]): LinearFit | null {
  const n = xs.length;
  if (n < 2) return null;

  const fitSubset = (indices: readonly number[]): LinearFit | null => {
    const k = indices.length;
    if (k < 2) return null;
    let sumX = 0;
    let sumY = 0;
    for (const idx of indices) {
      sumX += xs[idx]!;
      sumY += ys[idx]!;
    }
    const meanX = sumX / k;
    const meanY = sumY / k;
    let num = 0;
    let den = 0;
    for (const idx of indices) {
      const dx = xs[idx]! - meanX;
      num += dx * (ys[idx]! - meanY);
      den += dx * dx;
    }
    if (den < 1e-9) {
      return { intercept: meanY, slope: 0, count: k };
    }
    const slope = num / den;
    const intercept = meanY - slope * meanX;
    return { intercept, slope, count: k };
  };

  const allIndices = Array.from({ length: n }, (_, i) => i);
  const initial = fitSubset(allIndices);
  if (!initial || n < 5) return initial;

  const residuals = allIndices.map((idx) => Math.abs(ys[idx]! - (initial.intercept + initial.slope * xs[idx]!)));
  const sorted = [...residuals].sort((a, b) => a - b);
  const mad = sorted[Math.floor(sorted.length / 2)]!;
  const cutoff = Math.max(2.0, mad * 2.5);
  const inliers = allIndices.filter((_, i) => residuals[i]! <= cutoff);
  if (inliers.length < Math.max(2, Math.floor(n * 0.4))) {
    return initial;
  }
  return fitSubset(inliers) ?? initial;
}

function weightedQuantile(pairs: readonly { pos: number; weight: number }[], q: number): number {
  if (pairs.length === 0) return 0;
  const sorted = [...pairs].sort((a, b) => a.pos - b.pos);
  let total = 0;
  for (const p of sorted) total += p.weight;
  if (total <= 0) return sorted[Math.floor(sorted.length * q)]!.pos;
  const target = total * clamp(q, 0, 1);
  let acc = 0;
  for (const p of sorted) {
    acc += p.weight;
    if (acc >= target) return p.pos;
  }
  return sorted[sorted.length - 1]!.pos;
}

interface CribGeometryEstimate {
  quad: [NormalizedPoint, NormalizedPoint, NormalizedPoint, NormalizedPoint];
  railLineY: number;
  convergence: number;
  slopeLeft: number;
  slopeRight: number;
  yawOffsetDegrees: number;
  slatPeriodicity: number;
  slatPeakCount: number;
  interiorVertRatio: number;
  hasStrongStructure: boolean;
}

function detectSlatPeriodicity(
  sobel: SobelField,
  width: number,
  height: number,
  yMinPx: number,
  yMaxPx: number,
  xMinPx: number,
  xMaxPx: number,
): { periodicity: number; peakCount: number; interiorVertRatio: number } {
  const y0 = clamp(Math.floor(yMinPx + (yMaxPx - yMinPx) * 0.18), 1, height - 2);
  const y1 = clamp(Math.ceil(yMaxPx - (yMaxPx - yMinPx) * 0.18), y0 + 1, height - 1);
  const x0 = clamp(Math.floor(xMinPx + (xMaxPx - xMinPx) * 0.08), 1, width - 2);
  const x1 = clamp(Math.ceil(xMaxPx - (xMaxPx - xMinPx) * 0.08), x0 + 1, width - 1);
  const spanX = x1 - x0;
  const spanY = y1 - y0;
  if (spanX < 12 || spanY < 6) {
    return { periodicity: 0, peakCount: 0, interiorVertRatio: 0 };
  }

  const profile = new Float64Array(spanX);
  let vertEnergy = 0;
  let horizEnergy = 0;

  for (let y = y0; y < y1; y++) {
    const row = y * width;
    for (let x = x0; x < x1; x++) {
      const idx = row + x;
      const ax = Math.abs(sobel.gx[idx]!);
      const ay = Math.abs(sobel.gy[idx]!);
      vertEnergy += ax;
      horizEnergy += ay;
      if (ax > ay * 1.4 && sobel.mag[idx]! >= sobel.edgeThreshold) {
        profile[x - x0]! += ax;
      }
    }
  }

  let maxVal = 0;
  let meanVal = 0;
  for (let i = 0; i < spanX; i++) {
    profile[i]! /= spanY;
    if (profile[i]! > maxVal) maxVal = profile[i]!;
    meanVal += profile[i]!;
  }
  meanVal /= spanX;

  const interiorVertRatio = horizEnergy > 1e-6 ? vertEnergy / horizEnergy : vertEnergy > 0 ? 10 : 0;

  if (maxVal < sobel.edgeThreshold * 0.25) {
    return { periodicity: 0, peakCount: 0, interiorVertRatio };
  }

  // Count distinct vertical slat peaks separated by at least 3 pixels.
  const peakCutoff = maxVal * 0.38;
  let peakCount = 0;
  let lastPeak = -10;
  for (let i = 1; i < spanX - 1; i++) {
    const v = profile[i]!;
    if (v >= peakCutoff && v >= profile[i - 1]! && v >= profile[i + 1]! && i - lastPeak >= 3) {
      peakCount++;
      lastPeak = i;
    }
  }

  // Normalized autocorrelation across plausible slat spacings (3px .. spanX/3).
  let denom = 0;
  for (let i = 0; i < spanX; i++) {
    const d = profile[i]! - meanVal;
    denom += d * d;
  }
  if (denom < 1e-6) {
    return { periodicity: 0, peakCount, interiorVertRatio };
  }

  const maxLag = Math.min(Math.floor(spanX / 3), Math.floor(spanX * 0.45));
  let bestCorr = 0;
  for (let lag = 3; lag <= maxLag; lag++) {
    let num = 0;
    for (let i = 0; i < spanX - lag; i++) {
      num += (profile[i]! - meanVal) * (profile[i + lag]! - meanVal);
    }
    const corr = num / denom;
    if (corr > bestCorr) bestCorr = corr;
  }

  return {
    periodicity: clamp(bestCorr, 0, 1),
    peakCount,
    interiorVertRatio,
  };
}

function poseUnionRect(poseHints: ReadonlyArray<CalibrationPoseHint> | undefined): NormalizedRect | null {
  if (!poseHints || poseHints.length === 0) return null;
  let minX = 1;
  let minY = 1;
  let maxX = 0;
  let maxY = 0;
  let found = false;

  for (const hint of poseHints) {
    const b = hint.bbox;
    if (!b || !Number.isFinite(b.x) || !Number.isFinite(b.y) ||
        !Number.isFinite(b.width) || !Number.isFinite(b.height) ||
        b.width <= 0 || b.height <= 0) {
      continue;
    }
    minX = Math.min(minX, clamp(b.x, 0, 1));
    minY = Math.min(minY, clamp(b.y, 0, 1));
    maxX = Math.max(maxX, clamp(b.x + b.width, 0, 1));
    maxY = Math.max(maxY, clamp(b.y + b.height, 0, 1));
    found = true;
  }

  if (!found || maxX <= minX || maxY <= minY) return null;
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

function estimateCribGeometry(
  sobel: SobelField,
  width: number,
  height: number,
  rollDegrees: number,
  poseHints?: ReadonlyArray<CalibrationPoseHint>,
): CribGeometryEstimate {
  const totalPixels = width * height;
  const edgeRatio = sobel.strongCount / Math.max(1, totalPixels);
  const poseRect = poseUnionRect(poseHints);

  const fallbackFromPoseOrDefault = (): CribGeometryEstimate => {
    const baseRect: NormalizedRect = poseRect
      ? {
          x: clamp(poseRect.x - poseRect.width * 0.25, 0.04, 0.85),
          y: clamp(poseRect.y - poseRect.height * 0.25, 0.04, 0.85),
          width: clamp(poseRect.width * 1.5, 0.15, 0.92),
          height: clamp(poseRect.height * 1.5, 0.15, 0.92),
        }
      : { x: 0.15, y: 0.15, width: 0.7, height: 0.7 };
    const clampedRect: NormalizedRect = {
      x: baseRect.x,
      y: baseRect.y,
      width: Math.min(baseRect.width, 1 - baseRect.x),
      height: Math.min(baseRect.height, 1 - baseRect.y),
    };
    const quad = quadFromRect(clampedRect);
    return {
      quad,
      railLineY: roundTo(clampedRect.y, 4),
      convergence: 0,
      slopeLeft: 0,
      slopeRight: 0,
      yawOffsetDegrees: 0,
      slatPeriodicity: 0,
      slatPeakCount: 0,
      interiorVertRatio: 0,
      hasStrongStructure: false,
    };
  };

  if (edgeRatio < 0.003 || sobel.strongCount < 20) {
    return fallbackFromPoseOrDefault();
  }

  // De-rotate strong edge points in isotropic pixel coordinates around the frame center.
  const cx = width * 0.5;
  const cy = height * 0.5;
  const rad = (rollDegrees * Math.PI) / 180;
  const cosR = Math.cos(-rad);
  const sinR = Math.sin(-rad);
  const cosBack = Math.cos(rad);
  const sinBack = Math.sin(rad);

  interface EdgeSample {
    rx: number;
    ry: number;
    weight: number;
    isHoriz: boolean;
  }

  const samples: EdgeSample[] = [];
  const yWeights: { pos: number; weight: number }[] = [];

  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const idx = row + x;
      const m = sobel.mag[idx]!;
      if (m < sobel.edgeThreshold) continue;

      // Require at least one strong neighbor in 3x3 to reject single-pixel speckle.
      let neighborStrong = 0;
      for (let ny = -1; ny <= 1; ny++) {
        const nRow = (y + ny) * width;
        for (let nx = -1; nx <= 1; nx++) {
          if (nx === 0 && ny === 0) continue;
          if (sobel.mag[nRow + x + nx]! >= sobel.edgeThreshold * 0.65) {
            neighborStrong++;
          }
        }
      }
      if (neighborStrong === 0) continue;

      const dx = x - cx;
      const dy = y - cy;
      const rx = dx * cosR - dy * sinR + cx;
      const ry = dx * sinR + dy * cosR + cy;

      // Check if edge is horizontal in the de-rotated frame.
      let derotAngle = ((sobel.angleDeg[idx]! - rollDegrees) % 180 + 180) % 180;
      if (derotAngle > 90) derotAngle = 180 - derotAngle;
      const isHoriz = derotAngle < 22;

      samples.push({ rx, ry, weight: m, isHoriz });
      yWeights.push({ pos: ry, weight: m });
    }
  }

  if (samples.length < 16) {
    return fallbackFromPoseOrDefault();
  }

  const yTopPx = weightedQuantile(yWeights, 0.015);
  const yBotPx = weightedQuantile(yWeights, 0.985);
  const spanY = yBotPx - yTopPx;
  if (spanY < height * 0.12) {
    return fallbackFromPoseOrDefault();
  }

  // Group de-rotated edge samples into horizontal strips across [yTopPx, yBotPx].
  const numStrips = clamp(Math.round(spanY / 2), 10, 48);
  const stripBins: { pos: number; weight: number }[][] = Array.from({ length: numStrips }, () => []);

  for (const s of samples) {
    if (s.ry < yTopPx || s.ry > yBotPx) continue;
    const stripIdx = clamp(Math.floor(((s.ry - yTopPx) / spanY) * numStrips), 0, numStrips - 1);
    stripBins[stripIdx]!.push({ pos: s.rx, weight: s.weight });
  }

  const rowYs: number[] = [];
  const rowLefts: number[] = [];
  const rowRights: number[] = [];

  for (let i = 0; i < numStrips; i++) {
    const bin = stripBins[i]!;
    if (bin.length < 2) continue;
    const stripY = yTopPx + ((i + 0.5) / numStrips) * spanY;
    const xL = weightedQuantile(bin, 0.02);
    const xR = weightedQuantile(bin, 0.98);
    if (xR - xL < width * 0.08) continue;
    rowYs.push(stripY);
    rowLefts.push(xL);
    rowRights.push(xR);
  }

  if (rowYs.length < 4) {
    return fallbackFromPoseOrDefault();
  }

  // Exclude very top/bottom strips when fitting side slopes to avoid top/bottom horizontal rail corners pulling slope.
  const trimMargin = Math.max(1, Math.floor(rowYs.length * 0.08));
  const fitYs = rowYs.length >= 8 ? rowYs.slice(trimMargin, rowYs.length - trimMargin) : rowYs;
  const fitLs = rowYs.length >= 8 ? rowLefts.slice(trimMargin, rowLefts.length - trimMargin) : rowLefts;
  const fitRs = rowYs.length >= 8 ? rowRights.slice(trimMargin, rowRights.length - trimMargin) : rowRights;

  const leftFit = fitRobustLine(fitYs, fitLs);
  const rightFit = fitRobustLine(fitYs, fitRs);
  if (!leftFit || !rightFit) {
    return fallbackFromPoseOrDefault();
  }

  const evalLeft = (y: number): number => leftFit.intercept + leftFit.slope * y;
  const evalRight = (y: number): number => rightFit.intercept + rightFit.slope * y;

  let tlX = evalLeft(yTopPx);
  let trX = evalRight(yTopPx);
  let blX = evalLeft(yBotPx);
  let brX = evalRight(yBotPx);
  let tlY = yTopPx;
  let trY = yTopPx;
  let blY = yBotPx;
  let brY = yBotPx;

  // Enforce non-degenerate widths.
  const minWidthPx = width * 0.1;
  if (trX - tlX < minWidthPx) {
    const mid = (tlX + trX) * 0.5;
    tlX = mid - minWidthPx * 0.5;
    trX = mid + minWidthPx * 0.5;
  }
  if (brX - blX < minWidthPx) {
    const mid = (blX + brX) * 0.5;
    blX = mid - minWidthPx * 0.5;
    brX = mid + minWidthPx * 0.5;
  }

  const wTop = trX - tlX;
  const wBottom = brX - blX;
  const convergence = (wBottom - wTop) / Math.max(wTop, wBottom, 1e-4);

  // Estimate yaw offset from horizontal centerline drift and left/right slope asymmetry.
  const bMid = 0.5 * (leftFit.slope + rightFit.slope);
  const slopeYawDeg = (Math.atan(bMid) * 180) / Math.PI;
  const quadMidXNorm = ((tlX + trX + blX + brX) * 0.25) / width;
  const centerShiftYawDeg = Math.abs(convergence) > 0.08 ? (quadMidXNorm - 0.5) * 35 : 0;
  const yawOffsetDegrees = clamp(slopeYawDeg * 1.35 + centerShiftYawDeg, -60, 60);

  // Rotate corners back from de-rotated isotropic pixel space to camera normalized coordinates.
  const toCameraNorm = (rx: number, ry: number): NormalizedPoint => {
    const dx = rx - cx;
    const dy = ry - cy;
    const px = dx * cosBack - dy * sinBack + cx;
    const py = dx * sinBack + dy * cosBack + cy;
    return {
      x: roundTo(clamp(px / width, 0, 1), 4),
      y: roundTo(clamp(py / height, 0, 1), 4),
    };
  };

  let quad: [NormalizedPoint, NormalizedPoint, NormalizedPoint, NormalizedPoint] = [
    toCameraNorm(tlX, tlY),
    toCameraNorm(trX, trY),
    toCameraNorm(brX, brY),
    toCameraNorm(blX, blY),
  ];

  // If poseHints extend outside the edge-derived ROI, gently expand ROI bounds if needed.
  if (poseRect && quadArea(quad) < 0.02) {
    return fallbackFromPoseOrDefault();
  }

  // Locate upper crib rail elevation from horizontal-edge density in upper 45% of crib.
  const upperBandStart = yTopPx;
  const upperBandEnd = yTopPx + spanY * 0.45;
  const railBins = 24;
  const railProfile = new Float64Array(railBins);
  for (const s of samples) {
    if (!s.isHoriz || s.ry < upperBandStart || s.ry > upperBandEnd) continue;
    const b = clamp(Math.floor(((s.ry - upperBandStart) / Math.max(1, upperBandEnd - upperBandStart)) * railBins), 0, railBins - 1);
    railProfile[b]! += s.weight;
  }
  let bestRailBin = 0;
  let bestRailEnergy = 0;
  for (let b = 0; b < railBins; b++) {
    if (railProfile[b]! > bestRailEnergy) {
      bestRailEnergy = railProfile[b]!;
      bestRailBin = b;
    }
  }
  const railDerotY = bestRailEnergy > 0
    ? upperBandStart + ((bestRailBin + 0.5) / railBins) * (upperBandEnd - upperBandStart)
    : yTopPx;
  const railMidDerotX = (tlX + trX) * 0.5;
  const railPoint = toCameraNorm(railMidDerotX, railDerotY);

  // Measure interior vertical slat periodicity (in original pixel coordinates when near-level).
  const minXAll = Math.min(tlX, blX);
  const maxXAll = Math.max(trX, brX);
  const slatStats = detectSlatPeriodicity(sobel, width, height, yTopPx, yBotPx, minXAll, maxXAll);

  // If pose hint is provided and extends outside the edge box, blend slightly so baby stays enclosed.
  if (poseRect) {
    const roi = rectFromQuad(quad);
    const poseOutside =
      poseRect.x < roi.x - 0.02 ||
      poseRect.y < roi.y - 0.02 ||
      poseRect.x + poseRect.width > roi.x + roi.width + 0.02 ||
      poseRect.y + poseRect.height > roi.y + roi.height + 0.02;
    if (poseOutside && quadArea(quad) < 0.08) {
      const merged: NormalizedRect = {
        x: Math.min(roi.x, clamp(poseRect.x - 0.05, 0, 1)),
        y: Math.min(roi.y, clamp(poseRect.y - 0.05, 0, 1)),
        width: 0,
        height: 0,
      };
      const maxX = Math.max(roi.x + roi.width, clamp(poseRect.x + poseRect.width + 0.05, 0, 1));
      const maxY = Math.max(roi.y + roi.height, clamp(poseRect.y + poseRect.height + 0.05, 0, 1));
      merged.width = maxX - merged.x;
      merged.height = maxY - merged.y;
      quad = quadFromRect(merged);
    }
  }

  return {
    quad,
    railLineY: roundTo(clamp(railPoint.y, 0, 1), 4),
    convergence,
    slopeLeft: leftFit.slope,
    slopeRight: rightFit.slope,
    yawOffsetDegrees,
    slatPeriodicity: slatStats.periodicity,
    slatPeakCount: slatStats.peakCount,
    interiorVertRatio: slatStats.interiorVertRatio,
    hasStrongStructure: true,
  };
}

function solveLinearSystem8(a: Float64Array[], b: Float64Array): Float64Array | null {
  const n = 8;
  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let pivotAbs = Math.abs(a[col]![col]!);
    for (let row = col + 1; row < n; row++) {
      const candidate = Math.abs(a[row]![col]!);
      if (candidate > pivotAbs) {
        pivotAbs = candidate;
        pivotRow = row;
      }
    }
    if (pivotAbs < 1e-10) return null;

    if (pivotRow !== col) {
      const tmpRow = a[col]!;
      a[col] = a[pivotRow]!;
      a[pivotRow] = tmpRow;
      const tmpB = b[col]!;
      b[col] = b[pivotRow]!;
      b[pivotRow] = tmpB;
    }

    const pivot = a[col]![col]!;
    for (let row = col + 1; row < n; row++) {
      const factor = a[row]![col]! / pivot;
      if (factor === 0) continue;
      a[row]![col] = 0;
      for (let k = col + 1; k < n; k++) {
        a[row]![k]! -= factor * a[col]![k]!;
      }
      b[row]! -= factor * b[col]!;
    }
  }

  const solution = new Float64Array(n);
  for (let row = n - 1; row >= 0; row--) {
    let sum = b[row]!;
    for (let col = row + 1; col < n; col++) {
      sum -= a[row]![col]! * solution[col]!;
    }
    const diag = a[row]![row]!;
    if (Math.abs(diag) < 1e-10) return null;
    solution[row] = sum / diag;
  }
  return solution;
}

/**
 * Solves the 8-DOF 3x3 projective homography mapping 4 source points to 4 destination points
 * using Gaussian elimination with partial pivoting. Returns a 9-element row-major matrix.
 */
export function computeHomography(
  srcQuad: readonly [NormalizedPoint, NormalizedPoint, NormalizedPoint, NormalizedPoint],
  dstQuad: readonly [NormalizedPoint, NormalizedPoint, NormalizedPoint, NormalizedPoint] = CANONICAL_CRIB_FLOOR,
): number[] {
  const a: Float64Array[] = [];
  const b = new Float64Array(8);

  for (let i = 0; i < 4; i++) {
    const src = srcQuad[i]!;
    const dst = dstQuad[i]!;
    const x = src.x;
    const y = src.y;
    const u = dst.x;
    const v = dst.y;

    a.push(new Float64Array([x, y, 1, 0, 0, 0, -u * x, -u * y]));
    b[2 * i] = u;

    a.push(new Float64Array([0, 0, 0, x, y, 1, -v * x, -v * y]));
    b[2 * i + 1] = v;
  }

  const sol = solveLinearSystem8(a, b);
  if (!sol || sol.some((val) => !Number.isFinite(val))) {
    // Graceful affine fallback derived from source bounding box.
    const roi = rectFromQuad(srcQuad);
    const sx = 1 / Math.max(0.05, roi.width);
    const sy = 1 / Math.max(0.05, roi.height);
    return [
      normalizeZero(sx),
      0,
      normalizeZero(-roi.x * sx),
      0,
      normalizeZero(sy),
      normalizeZero(-roi.y * sy),
      0,
      0,
      1,
    ];
  }

  return [
    normalizeZero(sol[0]!),
    normalizeZero(sol[1]!),
    normalizeZero(sol[2]!),
    normalizeZero(sol[3]!),
    normalizeZero(sol[4]!),
    normalizeZero(sol[5]!),
    normalizeZero(sol[6]!),
    normalizeZero(sol[7]!),
    1,
  ];
}

/**
 * Applies a 9-element row-major 3x3 projective homography to a normalized camera coordinate,
 * clamping the projected point safely into the canonical top-down crib floor [0..1, 0..1].
 */
export function projectToCribFloor(
  point: NormalizedPoint,
  homography: readonly number[],
): NormalizedPoint {
  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
    throw new Error('Invalid point coordinates for crib-floor projection.');
  }
  if (!Array.isArray(homography) || homography.length !== 9 || homography.some((v) => typeof v !== 'number' || !Number.isFinite(v))) {
    throw new Error('Invalid homography: expected a 9-element finite numeric array.');
  }

  const x = point.x;
  const y = point.y;
  const denom = homography[6]! * x + homography[7]! * y + homography[8]!;
  if (!Number.isFinite(denom) || Math.abs(denom) < 1e-9) {
    return { x: clamp(x, 0, 1), y: clamp(y, 0, 1) };
  }

  const u = (homography[0]! * x + homography[1]! * y + homography[2]!) / denom;
  const v = (homography[3]! * x + homography[4]! * y + homography[5]!) / denom;
  return {
    x: clamp(u, 0, 1),
    y: clamp(v, 0, 1),
  };
}

function classifyPoseInversion(poseHints: ReadonlyArray<CalibrationPoseHint> | undefined): 'inverted' | 'upright' | 'none' {
  if (!poseHints || poseHints.length === 0) return 'none';
  let invertedCount = 0;
  let uprightCount = 0;
  for (const hint of poseHints) {
    if (typeof hint.headY === 'number' && Number.isFinite(hint.headY) &&
        typeof hint.hipY === 'number' && Number.isFinite(hint.hipY)) {
      if (hint.headY > hint.hipY + 0.02) {
        invertedCount++;
      } else if (hint.headY < hint.hipY - 0.02) {
        uprightCount++;
      }
    }
  }
  if (invertedCount > 0 && invertedCount >= uprightCount) return 'inverted';
  if (uprightCount > 0) return 'upright';
  return 'none';
}

function recommendedRotationFor(mountType: CameraMountType, rollDegrees: number): 0 | 90 | 180 | 270 {
  if (mountType === 'inverted' || Math.abs(rollDegrees) > 135) return 180;
  if (rollDegrees >= 60 && rollDegrees <= 135) return 270;
  if (rollDegrees <= -60 && rollDegrees >= -135) return 90;
  return 0;
}

/**
 * Analyzes a single grayscale camera frame (plus optional pose hints) to determine camera mount
 * angle, perspective geometry, crib bounds, rail elevation, homography, and placement guidance.
 */
export function analyzeSmartLocation(
  cameraId: string,
  frame: CalibrationFrameInput,
  nowMs = Date.now(),
): SmartLocationCalibration {
  assertValidCameraId(cameraId);
  if (!frame || !Number.isInteger(frame.width) || !Number.isInteger(frame.height) ||
      frame.width < MIN_FRAME_DIM || frame.height < MIN_FRAME_DIM) {
    throw new Error(`Invalid calibration frame dimensions (minimum ${MIN_FRAME_DIM}x${MIN_FRAME_DIM}).`);
  }
  if (!(frame.luma instanceof Uint8Array) || frame.luma.length < frame.width * frame.height) {
    throw new Error('Invalid calibration frame luma buffer.');
  }
  const timestampMs = Number.isFinite(nowMs) ? nowMs : Date.now();

  const working = downsampleLumaUniform(frame.luma, frame.width, frame.height);
  const lighting = analyzeLighting(working.luma, working.width, working.height);
  const sobel = computeSobelField(working.luma, working.width, working.height);
  const orientation = analyzeOrientationHistogram(sobel, working.width, working.height);
  const geometry = estimateCribGeometry(
    sobel,
    working.width,
    working.height,
    orientation.rollDegrees,
    frame.poseHints,
  );

  const poseInversion = classifyPoseInversion(frame.poseHints);
  const cribRoi = rectFromQuad(geometry.quad);
  const coveragePct = roundTo(
    lighting.quality === 'too_dark' && !geometry.hasStrongStructure
      ? 0
      : clamp(quadArea(geometry.quad) * 100, 0, 100),
    1,
  );

  // Determine mount type and pitch estimate.
  let mountType: CameraMountType;
  let pitchDegrees: number;

  const visualInvertedGradient =
    poseInversion !== 'upright' &&
    lighting.bottomMean - lighting.topMean > 42 &&
    geometry.convergence < -0.16 &&
    cribRoi.y + cribRoi.height * 0.5 < 0.48;

  if (poseInversion === 'inverted' || visualInvertedGradient) {
    mountType = 'inverted';
    pitchDegrees = roundTo(clamp(25 + Math.abs(geometry.convergence) * 85, 15, 75), 1);
  } else if (
    geometry.hasStrongStructure &&
    Math.abs(geometry.convergence) < 0.14 &&
    geometry.slatPeakCount >= 4 &&
    geometry.slatPeriodicity >= 0.32 &&
    geometry.interiorVertRatio >= 1.35
  ) {
    mountType = 'side_level';
    pitchDegrees = roundTo(clamp(82 + (1 - Math.abs(geometry.convergence)) * 6, 75, 90), 1);
  } else if (geometry.convergence < -0.10) {
    mountType = 'low_upward';
    pitchDegrees = roundTo(clamp(94 + Math.abs(geometry.convergence) * 65, 92, 130), 1);
  } else if (geometry.convergence > 0.10) {
    const absLeft = Math.abs(geometry.slopeLeft);
    const absRight = Math.abs(geometry.slopeRight);
    const slopeAsymmetry = absLeft + absRight > 1e-4
      ? Math.abs(absLeft - absRight) / (absLeft + absRight)
      : 0;
    const isCorner =
      Math.abs(geometry.yawOffsetDegrees) >= 12 ||
      slopeAsymmetry >= 0.25 ||
      (geometry.convergence >= 0.30 && coveragePct < 58);
    mountType = isCorner ? 'corner_wide' : 'angled_high';
    pitchDegrees = roundTo(clamp(18 + geometry.convergence * 110, 22, 72), 1);
  } else {
    mountType = 'overhead';
    pitchDegrees = roundTo(clamp(Math.abs(geometry.convergence) * 120, 0, 18), 1);
  }

  const rawRoll = roundTo(normalizeSigned180(orientation.rollDegrees), 1);
  const rollDegrees = mountType === 'inverted'
    ? roundTo(normalizeSigned180(rawRoll + 180), 1)
    : rawRoll;
  const yawOffsetDegrees = roundTo(clamp(geometry.yawOffsetDegrees, -60, 60), 1);
  const recommendedRotation = recommendedRotationFor(mountType, rollDegrees);
  const homography = computeHomography(geometry.quad, CANONICAL_CRIB_FLOOR);

  // Compute placement score, warnings, and actionable parent suggestions.
  const warnings: string[] = [];
  const suggestions: string[] = [];
  let score = 100;

  if (lighting.quality === 'too_dark') {
    score -= 55;
    warnings.push('Image is too dark or lens appears obstructed.');
    suggestions.push('Verify IR night vision is active and remove any lens cover or obstruction.');
  } else if (lighting.quality === 'overexposed') {
    score -= 35;
    warnings.push('Strong glare or overexposure is washing out crib details.');
    suggestions.push('Angle the camera away from windows or direct lamps and lower exposure gain.');
  } else if (lighting.quality === 'low_ir') {
    score -= 15;
    warnings.push('Low infrared illumination reduces edge clarity.');
    suggestions.push('Ensure nothing near the camera reflects IR light back into the sensor.');
  }

  if (!geometry.hasStrongStructure) {
    score -= 35;
    if (lighting.quality !== 'too_dark') {
      warnings.push('Crib rails were not clearly visible in the scanned frame.');
      suggestions.push('Reposition the camera so the crib perimeter is clearly in frame, then scan again.');
    }
  }

  if (mountType === 'inverted') {
    score -= 45;
    warnings.push('Camera feed appears upside-down (inverted mount detected).');
    suggestions.push('Enable 180° image rotation in camera settings or remount the camera upright.');
  } else if (mountType === 'low_upward') {
    score -= 30;
    warnings.push('Camera is mounted low and tilted upward, which limits mattress visibility.');
    suggestions.push('Mount the camera above crib-rail height angled gently downward for full mattress coverage.');
  } else if (mountType === 'side_level') {
    score -= 15;
    warnings.push('Side-level angle looks through crib slats, which may partially obstruct sleep monitoring.');
    suggestions.push('Raise the camera 25–40 cm above the top rail to look over the slats.');
  } else if (mountType === 'corner_wide') {
    score -= 8;
  } else if (mountType === 'angled_high') {
    score -= 4;
  }

  const effectiveTilt = mountType === 'inverted'
    ? Math.abs(normalizeSigned180(rollDegrees - 180))
    : Math.abs(rollDegrees);

  if (effectiveTilt >= 8) {
    score -= Math.min(25, (effectiveTilt - 5) * 1.15);
    warnings.push(`Camera horizon is tilted by ${roundTo(effectiveTilt, 1)}°.`);
    suggestions.push(`Level the camera mount by rotating it roughly ${Math.round(effectiveTilt)}° to straighten the horizon.`);
  }

  if (coveragePct < 15) {
    score -= Math.min(25, (15 - coveragePct) * 1.5);
    warnings.push(`Crib occupies only ${coveragePct}% of the frame.`);
    suggestions.push('Move the camera closer to the crib or zoom in slightly so the mattress fills more of the view.');
  } else if (coveragePct > 88) {
    score -= 10;
    warnings.push('Camera is very close to the crib, risking partial framing near the rails.');
    suggestions.push('Pull the camera back slightly so all four crib corners stay comfortably inside the frame.');
  }

  const clippedEdge = geometry.quad.some(
    (pt) => pt.x <= 0.02 || pt.x >= 0.98 || pt.y <= 0.02 || pt.y >= 0.98,
  );
  if (clippedEdge && geometry.hasStrongStructure) {
    score -= 8;
    warnings.push('One or more crib corners touch the edge of the frame.');
    suggestions.push('Adjust camera framing slightly so all four crib rails have a small margin around them.');
  }

  const placementScore = clamp(Math.round(score), 0, 100);

  let confidence: CalibrationConfidence;
  if (lighting.quality === 'too_dark' || (!geometry.hasStrongStructure && poseInversion === 'none')) {
    confidence = 'low';
  } else if (
    geometry.hasStrongStructure &&
    (lighting.quality === 'good' || lighting.quality === 'low_ir') &&
    orientation.axisProminence >= 1.8 &&
    coveragePct >= 12
  ) {
    confidence = 'high';
  } else {
    confidence = 'medium';
  }

  return {
    cameraId,
    scannedAt: new Date(timestampMs).toISOString(),
    mountType,
    pitchDegrees,
    rollDegrees,
    yawOffsetDegrees,
    recommendedRotation,
    cribRoi,
    cribQuad: geometry.quad,
    railLineY: geometry.railLineY,
    homography,
    placementScore,
    coveragePct,
    lightingQuality: lighting.quality,
    warnings,
    suggestions,
    confidence,
  };
}

/**
 * Decodes JPEG bytes into a compact raw grayscale (luma) buffer using ffmpeg stdin->stdout
 * with strict timeout and output size bounds.
 */
export function decodeJpegToLuma(
  jpegBytes: Uint8Array,
  targetWidth = 160,
  targetHeight = 120,
): Promise<DecodedLumaFrame> {
  if (!(jpegBytes instanceof Uint8Array) || jpegBytes.length < 4 || jpegBytes.length > MAX_JPEG_BYTES) {
    return Promise.reject(new Error('Invalid JPEG payload size.'));
  }
  if (jpegBytes[0] !== 0xff || jpegBytes[1] !== 0xd8) {
    return Promise.reject(new Error('Invalid JPEG header: expected SOI marker.'));
  }
  if (!Number.isInteger(targetWidth) || !Number.isInteger(targetHeight) ||
      targetWidth < 16 || targetWidth > 640 || targetHeight < 16 || targetHeight > 640) {
    return Promise.reject(new Error('Invalid target dimensions: expected integers between 16 and 640.'));
  }

  const expectedBytes = targetWidth * targetHeight;
  const maxStdoutBytes = expectedBytes + 1024;

  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'mjpeg',
        '-i',
        'pipe:0',
        '-frames:v',
        '1',
        '-vf',
        `scale=${targetWidth}:${targetHeight}:flags=fast_bilinear,format=gray`,
        '-f',
        'rawvideo',
        '-pix_fmt',
        'gray',
        'pipe:1',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      clearTimeout(killTimer);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), 500);
      killTimer.unref();
      rejectPromise(err);
    };

    const timeoutTimer = setTimeout(() => {
      fail(new Error('Timed out while decoding JPEG snapshot to luma.'));
    }, JPEG_DECODE_TIMEOUT_MS);
    timeoutTimer.unref();

    child.stdout.on('data', (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxStdoutBytes) {
        fail(new Error('Decoded luma frame exceeded size cap.'));
        return;
      }
      chunks.push(chunk);
    });

    child.stdin.on('error', () => {
      // Handled via child close/error events.
    });

    child.once('error', (err) => {
      fail(new Error(`Failed to spawn ffmpeg for JPEG decode: ${err.message}`));
    });

    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code !== 0) {
        rejectPromise(new Error(`ffmpeg exited with code ${code ?? 'unknown'} while decoding JPEG.`));
        return;
      }
      const combined = Buffer.concat(chunks, totalBytes);
      if (combined.length < expectedBytes) {
        rejectPromise(new Error(`Incomplete luma output: expected ${expectedBytes} bytes, got ${combined.length}.`));
        return;
      }
      const luma = new Uint8Array(expectedBytes);
      luma.set(combined.subarray(0, expectedBytes));
      resolvePromise({ width: targetWidth, height: targetHeight, luma });
    });

    child.stdin.end(jpegBytes);
  });
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNormalizedPoint(value: unknown): value is NormalizedPoint {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const pt = value as Record<string, unknown>;
  return isFiniteNumber(pt.x) && pt.x >= 0 && pt.x <= 1 && isFiniteNumber(pt.y) && pt.y >= 0 && pt.y <= 1;
}

function isNormalizedRect(value: unknown): value is NormalizedRect {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rect = value as Record<string, unknown>;
  return (
    isFiniteNumber(rect.x) && rect.x >= 0 && rect.x <= 1 &&
    isFiniteNumber(rect.y) && rect.y >= 0 && rect.y <= 1 &&
    isFiniteNumber(rect.width) && rect.width > 0 && rect.width <= 1 &&
    isFiniteNumber(rect.height) && rect.height > 0 && rect.height <= 1
  );
}

function validateAndCloneCalibration(value: unknown): SmartLocationCalibration {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid calibration record.');
  }
  const cal = value as Record<string, unknown>;
  assertValidCameraId(cal.cameraId);
  if (typeof cal.scannedAt !== 'string' || !Number.isFinite(Date.parse(cal.scannedAt))) {
    throw new Error('Invalid calibration scannedAt timestamp.');
  }
  if (typeof cal.mountType !== 'string' || !VALID_MOUNT_TYPES.has(cal.mountType as CameraMountType)) {
    throw new Error('Invalid calibration mountType.');
  }
  if (!isFiniteNumber(cal.pitchDegrees) || cal.pitchDegrees < 0 || cal.pitchDegrees > 180) {
    throw new Error('Invalid calibration pitchDegrees.');
  }
  if (!isFiniteNumber(cal.rollDegrees) || cal.rollDegrees < -180 || cal.rollDegrees > 180) {
    throw new Error('Invalid calibration rollDegrees.');
  }
  if (!isFiniteNumber(cal.yawOffsetDegrees) || cal.yawOffsetDegrees < -60 || cal.yawOffsetDegrees > 60) {
    throw new Error('Invalid calibration yawOffsetDegrees.');
  }
  if (typeof cal.recommendedRotation !== 'number' || !VALID_ROTATIONS.has(cal.recommendedRotation)) {
    throw new Error('Invalid calibration recommendedRotation.');
  }
  if (!isNormalizedRect(cal.cribRoi)) {
    throw new Error('Invalid calibration cribRoi.');
  }
  if (!Array.isArray(cal.cribQuad) || cal.cribQuad.length !== 4 || !cal.cribQuad.every(isNormalizedPoint)) {
    throw new Error('Invalid calibration cribQuad.');
  }
  if (!isFiniteNumber(cal.railLineY) || cal.railLineY < 0 || cal.railLineY > 1) {
    throw new Error('Invalid calibration railLineY.');
  }
  if (!Array.isArray(cal.homography) || cal.homography.length !== 9 || !cal.homography.every(isFiniteNumber)) {
    throw new Error('Invalid calibration homography.');
  }
  if (!isFiniteNumber(cal.placementScore) || cal.placementScore < 0 || cal.placementScore > 100) {
    throw new Error('Invalid calibration placementScore.');
  }
  if (!isFiniteNumber(cal.coveragePct) || cal.coveragePct < 0 || cal.coveragePct > 100) {
    throw new Error('Invalid calibration coveragePct.');
  }
  if (typeof cal.lightingQuality !== 'string' || !VALID_LIGHTING.has(cal.lightingQuality as LightingQuality)) {
    throw new Error('Invalid calibration lightingQuality.');
  }
  if (!Array.isArray(cal.warnings) || !cal.warnings.every((w) => typeof w === 'string')) {
    throw new Error('Invalid calibration warnings.');
  }
  if (!Array.isArray(cal.suggestions) || !cal.suggestions.every((s) => typeof s === 'string')) {
    throw new Error('Invalid calibration suggestions.');
  }
  if (typeof cal.confidence !== 'string' || !VALID_CONFIDENCE.has(cal.confidence as CalibrationConfidence)) {
    throw new Error('Invalid calibration confidence.');
  }

  return {
    cameraId: cal.cameraId,
    scannedAt: cal.scannedAt,
    mountType: cal.mountType as CameraMountType,
    pitchDegrees: cal.pitchDegrees,
    rollDegrees: cal.rollDegrees,
    yawOffsetDegrees: cal.yawOffsetDegrees,
    recommendedRotation: cal.recommendedRotation as 0 | 90 | 180 | 270,
    cribRoi: {
      x: cal.cribRoi.x,
      y: cal.cribRoi.y,
      width: cal.cribRoi.width,
      height: cal.cribRoi.height,
    },
    cribQuad: [
      { x: cal.cribQuad[0]!.x, y: cal.cribQuad[0]!.y },
      { x: cal.cribQuad[1]!.x, y: cal.cribQuad[1]!.y },
      { x: cal.cribQuad[2]!.x, y: cal.cribQuad[2]!.y },
      { x: cal.cribQuad[3]!.x, y: cal.cribQuad[3]!.y },
    ],
    railLineY: cal.railLineY,
    homography: [...cal.homography],
    placementScore: cal.placementScore,
    coveragePct: cal.coveragePct,
    lightingQuality: cal.lightingQuality as LightingQuality,
    warnings: [...cal.warnings],
    suggestions: [...cal.suggestions],
    confidence: cal.confidence as CalibrationConfidence,
  };
}

/**
 * Private persistent store for per-camera Smart Location calibrations in
 * `<dataDir>/camera-calibrations.json` using 0700 directory permissions,
 * 0600 file permissions, O_NOFOLLOW protection, and atomic temp+rename writes.
 */
export class SmartLocationStore {
  readonly #dataDir: string;
  readonly #filePath: string;
  readonly #calibrations = new Map<string, SmartLocationCalibration>();

  private constructor(dataDir: string) {
    this.#dataDir = resolve(dataDir);
    this.#filePath = join(this.#dataDir, CALIBRATIONS_FILENAME);
    this.#loadFromDisk();
  }

  static open(dataDir: string): SmartLocationStore {
    if (typeof dataDir !== 'string' || !dataDir.trim() || CONTROL_CHAR_PATTERN.test(dataDir)) {
      throw new Error('Invalid dataDir for SmartLocationStore.');
    }
    return new SmartLocationStore(dataDir);
  }

  saveCalibration(cal: SmartLocationCalibration): SmartLocationCalibration {
    const validated = validateAndCloneCalibration(cal);
    this.#calibrations.set(validated.cameraId, validated);
    this.#persist();
    return validateAndCloneCalibration(validated);
  }

  getCalibration(cameraId: string): SmartLocationCalibration | null {
    assertValidCameraId(cameraId);
    const existing = this.#calibrations.get(cameraId);
    return existing ? validateAndCloneCalibration(existing) : null;
  }

  listCalibrations(): SmartLocationCalibration[] {
    return Array.from(this.#calibrations.values())
      .sort((a, b) => a.cameraId.localeCompare(b.cameraId))
      .map((entry) => validateAndCloneCalibration(entry));
  }

  deleteCalibration(cameraId: string): boolean {
    assertValidCameraId(cameraId);
    const existed = this.#calibrations.delete(cameraId);
    if (existed) {
      this.#persist();
    }
    return existed;
  }

  #loadFromDisk(): void {
    let raw: string;
    try {
      const fd = openSync(this.#filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (!fstatSync(fd).isFile()) {
          throw new Error('Calibration storage path must be a regular file.');
        }
        fchmodSync(fd, 0o600);
        raw = readFileSync(fd, 'utf8');
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }

    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid camera-calibrations.json format.');
    }
    const record = parsed as Record<string, unknown>;
    if (record.version !== 1 || !record.calibrations || typeof record.calibrations !== 'object' || Array.isArray(record.calibrations)) {
      throw new Error('Invalid camera-calibrations.json schema.');
    }

    for (const [cameraId, entry] of Object.entries(record.calibrations as Record<string, unknown>)) {
      const cal = validateAndCloneCalibration(entry);
      if (cal.cameraId !== cameraId) {
        throw new Error(`Mismatched cameraId in camera-calibrations.json for "${cameraId}".`);
      }
      this.#calibrations.set(cameraId, cal);
    }
  }

  #persist(): void {
    const calibrations: Record<string, SmartLocationCalibration> = {};
    for (const [cameraId, cal] of this.#calibrations.entries()) {
      calibrations[cameraId] = validateAndCloneCalibration(cal);
    }
    const payload = JSON.stringify({ version: 1, calibrations }, null, 2) + '\n';
    const temporary = `${this.#filePath}.${randomUUID()}.tmp`;

    try {
      mkdirSync(this.#dataDir, { recursive: true, mode: 0o700 });
      chmodSync(this.#dataDir, 0o700);

      // Guard against symlink replacement at the target path before renaming.
      try {
        const existingStat = lstatSync(this.#filePath);
        if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
          throw new Error('Refusing to overwrite non-regular calibration storage file.');
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }

      const fd = openSync(
        temporary,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      try {
        fchmodSync(fd, 0o600);
        writeFileSync(fd, payload, 'utf8');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }

      renameSync(temporary, this.#filePath);
    } catch (error) {
      try {
        rmSync(temporary, { force: true });
      } catch {
        // Preserve original persistence error.
      }
      throw error;
    }
  }
}
