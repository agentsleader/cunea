import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { CareDossierSummary } from '../src/care-logger.ts';
import type { PoseObservation } from '../src/pose-engine.ts';
import {
  careTotalsFromDossier,
  generateMorningRecap,
} from '../src/morning-recap.ts';
import {
  poseObservationToGuardianFrame,
  SafetyGuardian,
} from '../src/safety-guardian.ts';

describe('SafetyGuardian', () => {
  it('emits predictive climb_warning before crossing rail and climb_alert upon crossing', () => {
    const guardian = new SafetyGuardian({
      railLineY: 0.35,
      climbVelocityThresholdPerSec: 0.08,
      climbPredictHorizonSec: 2.0,
      cooldownSeconds: 30,
    });

    const t0 = Date.parse('2026-12-15T03:00:00.000Z');

    // Frame 1: lower body low in crib
    const a1 = guardian.evaluateFrame({
      timestampMs: t0,
      keypoints: {
        leftKnee: { x: 0.45, y: 0.64, confidence: 0.9 },
        rightKnee: { x: 0.55, y: 0.66, confidence: 0.9 },
        nose: { x: 0.5, y: 0.48, confidence: 0.9 },
      },
      torsoVisible: true,
      insideCrib: true,
    });
    assert.equal(a1.length, 0);

    // Frame 2 (1s later): moving upward at 0.14/s -> currY = 0.50, distance = 0.15, predicted ~1.07s <= 2.0s
    const a2 = guardian.evaluateFrame({
      timestampMs: t0 + 1000,
      keypoints: {
        leftKnee: { x: 0.45, y: 0.50, confidence: 0.92 },
        rightKnee: { x: 0.55, y: 0.54, confidence: 0.9 },
        nose: { x: 0.5, y: 0.34, confidence: 0.9 },
      },
      torsoVisible: true,
      insideCrib: true,
    });

    assert.equal(a2.length, 1);
    assert.equal(a2[0].kind, 'climb_warning');
    assert.equal(a2[0].severity, 'warning');
    assert.ok(a2[0].predictedCrossSeconds !== undefined);
    assert.ok(a2[0].predictedCrossSeconds > 0 && a2[0].predictedCrossSeconds <= 2.0);
    assert.ok(guardian.getState().climbRiskScore >= 0.65);

    // Frame 3 (2s later): knee crosses railLineY (0.34 <= 0.35) -> critical climb_alert
    const a3 = guardian.evaluateFrame({
      timestampMs: t0 + 2000,
      keypoints: {
        leftKnee: { x: 0.45, y: 0.34, confidence: 0.91 },
        rightKnee: { x: 0.55, y: 0.39, confidence: 0.88 },
        nose: { x: 0.5, y: 0.22, confidence: 0.9 },
      },
      torsoVisible: true,
      insideCrib: true,
    });

    assert.equal(a3.length, 1);
    assert.equal(a3[0].kind, 'climb_alert');
    assert.equal(a3[0].severity, 'critical');
    assert.equal(guardian.getState().lastAlert?.kind, 'climb_alert');
    assert.equal(guardian.getState().alerts.length, 2);
  });

  it('requires sustained frames at rail margin without prior upward crossing', () => {
    const guardian = new SafetyGuardian({ railLineY: 0.35, cooldownSeconds: 30 });
    const t0 = Date.parse('2026-12-15T03:05:00.000Z');

    // Single frame within railLineY + 0.03 margin (0.37 <= 0.38) does not fire alone
    const first = guardian.evaluateFrame({
      timestampMs: t0,
      keypoints: {
        leftHip: { x: 0.5, y: 0.37, confidence: 0.85 },
      },
      insideCrib: true,
    });
    assert.equal(first.length, 0);

    // Second consecutive frame at rail margin triggers critical climb_alert
    const second = guardian.evaluateFrame({
      timestampMs: t0 + 500,
      keypoints: {
        leftHip: { x: 0.5, y: 0.37, confidence: 0.86 },
      },
      insideCrib: true,
    });
    assert.equal(second.length, 1);
    assert.equal(second[0].kind, 'climb_alert');
    assert.equal(second[0].severity, 'critical');
  });

  it('triggers face_occlusion_check at >= 15s continuous occlusion and ignores brief 5s occlusion', () => {
    const guardian = new SafetyGuardian({ occlusionSeconds: 15, cooldownSeconds: 30 });
    const t0 = Date.parse('2026-12-15T03:10:00.000Z');

    // Face clearly visible (>= 0.35)
    assert.equal(
      guardian.evaluateFrame({
        timestampMs: t0,
        keypoints: { nose: { x: 0.5, y: 0.45, confidence: 0.88 } },
        torsoVisible: true,
        insideCrib: true,
      }).length,
      0,
    );

    // Brief 5-second occlusion -> should NOT trigger
    assert.equal(
      guardian.evaluateFrame({
        timestampMs: t0 + 1000,
        keypoints: { nose: { x: 0.5, y: 0.45, confidence: 0.05 } },
        torsoVisible: true,
        insideCrib: true,
      }).length,
      0,
    );
    assert.equal(
      guardian.evaluateFrame({
        timestampMs: t0 + 6000,
        keypoints: {},
        torsoVisible: true,
        insideCrib: true,
      }).length,
      0,
    );
    assert.equal(guardian.getState().faceOccludedSeconds, 5);

    // Face returns -> resets occlusion timer
    assert.equal(
      guardian.evaluateFrame({
        timestampMs: t0 + 7000,
        keypoints: { leftEye: { x: 0.48, y: 0.43, confidence: 0.72 } },
        torsoVisible: true,
        insideCrib: true,
      }).length,
      0,
    );
    assert.equal(guardian.getState().faceOccludedSeconds, 0);

    // Continuous occlusion starting at t0 + 8000
    assert.equal(
      guardian.evaluateFrame({
        timestampMs: t0 + 8000,
        keypoints: { nose: { x: 0.5, y: 0.45, confidence: 0.1 } },
        torsoVisible: true,
        insideCrib: true,
      }).length,
      0,
    );

    // At 14s elapsed -> still below 15s threshold
    assert.equal(
      guardian.evaluateFrame({
        timestampMs: t0 + 22_000,
        keypoints: {},
        torsoVisible: true,
        insideCrib: true,
      }).length,
      0,
    );

    // At 15s elapsed -> emits face_occlusion_check
    const triggered = guardian.evaluateFrame({
      timestampMs: t0 + 23_000,
      keypoints: {},
      torsoVisible: true,
      insideCrib: true,
    });
    assert.equal(triggered.length, 1);
    assert.equal(triggered[0].kind, 'face_occlusion_check');
    assert.equal(triggered[0].severity, 'warning');
    assert.equal(triggered[0].occludedSeconds, 15);
  });

  it('also detects face occlusion when headTextureContrast drops flat', () => {
    const guardian = new SafetyGuardian({ occlusionSeconds: 15, cooldownSeconds: 30 });
    const t0 = Date.parse('2026-12-15T03:20:00.000Z');

    guardian.evaluateFrame({
      timestampMs: t0,
      keypoints: { nose: { x: 0.5, y: 0.45, confidence: 0.85 } },
      headTextureContrast: 0.42,
      torsoVisible: true,
    });

    guardian.evaluateFrame({
      timestampMs: t0 + 1000,
      keypoints: { nose: { x: 0.5, y: 0.45, confidence: 0.55 } },
      headTextureContrast: 0.03,
      torsoVisible: true,
    });

    const alerts = guardian.evaluateFrame({
      timestampMs: t0 + 16_000,
      keypoints: { nose: { x: 0.5, y: 0.45, confidence: 0.5 } },
      headTextureContrast: 0.02,
      torsoVisible: true,
    });

    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].kind, 'face_occlusion_check');
  });

  it('suppresses both climb and face occlusion alerts when adultPresent is true', () => {
    const guardian = new SafetyGuardian({
      railLineY: 0.35,
      occlusionSeconds: 15,
      cooldownSeconds: 30,
    });
    const t0 = Date.parse('2026-12-15T03:30:00.000Z');

    // Establish visible face first
    guardian.evaluateFrame({
      timestampMs: t0,
      keypoints: {
        nose: { x: 0.5, y: 0.45, confidence: 0.9 },
        leftKnee: { x: 0.48, y: 0.65, confidence: 0.9 },
      },
      torsoVisible: true,
    });

    // Parent leans over crib: high keypoints + missing baby face for 20s -> zero alerts
    for (let step = 1; step <= 20; step++) {
      const alerts = guardian.evaluateFrame({
        timestampMs: t0 + step * 1000,
        keypoints: {
          leftKnee: { x: 0.48, y: Math.max(0.25, 0.65 - step * 0.05), confidence: 0.95 },
        },
        torsoVisible: true,
        insideCrib: true,
        adultPresent: true,
      });
      assert.equal(alerts.length, 0);
    }

    const state = guardian.getState();
    assert.equal(state.alerts.length, 0);
    assert.equal(state.faceOccludedSeconds, 0);
    assert.equal(state.climbRiskScore, 0);
  });

  it('enforces per-kind cooldown and supports config updates, reset, and PoseObservation adaptation', () => {
    const guardian = new SafetyGuardian({
      railLineY: 0.35,
      occlusionSeconds: 10,
      cooldownSeconds: 20,
    });
    const updated = guardian.updateConfig({ occlusionSeconds: 15 });
    assert.equal(updated.occlusionSeconds, 15);

    const t0 = Date.parse('2026-12-15T03:40:00.000Z');

    guardian.evaluateFrame({
      timestampMs: t0,
      keypoints: { nose: { x: 0.5, y: 0.4, confidence: 0.9 } },
      torsoVisible: true,
    });
    guardian.evaluateFrame({
      timestampMs: t0 + 1000,
      keypoints: {},
      torsoVisible: true,
    });

    // First alert at t0 + 16s
    const first = guardian.evaluateFrame({
      timestampMs: t0 + 16_000,
      keypoints: {},
      torsoVisible: true,
    });
    assert.equal(first.length, 1);
    assert.equal(first[0].kind, 'face_occlusion_check');

    // Within 20s cooldown -> suppressed
    const suppressed = guardian.evaluateFrame({
      timestampMs: t0 + 30_000,
      keypoints: {},
      torsoVisible: true,
    });
    assert.equal(suppressed.length, 0);

    // Past 20s cooldown -> allowed again
    const second = guardian.evaluateFrame({
      timestampMs: t0 + 37_000,
      keypoints: {},
      torsoVisible: true,
    });
    assert.equal(second.length, 1);
    assert.equal(second[0].kind, 'face_occlusion_check');

    // Adapter from PoseObservation works seamlessly
    const obs: PoseObservation = {
      timestampMs: t0 + 40_000,
      keypoints: [
        { name: 'nose', x: 0.5, y: 0.4, confidence: 0.9 },
        { name: 'leftShoulder', x: 0.44, y: 0.48, confidence: 0.85 },
      ],
      bbox: { x: 0.35, y: 0.35, width: 0.3, height: 0.4 },
      adultPresent: false,
      engine: 'apple-vision',
    };
    const adapted = poseObservationToGuardianFrame(obs, { insideCrib: true });
    assert.equal(adapted.torsoVisible, true);
    assert.equal(adapted.keypoints?.nose?.confidence, 0.9);

    guardian.reset();
    assert.equal(guardian.getState().alerts.length, 0);
    assert.equal(guardian.getState().lastAlert, null);
  });
});

describe('generateMorningRecap', () => {
  it('generates valid SVG and offline HTML with accurate stats, timeline, and temp polyline', () => {
    const validJpegBase64 = Buffer.from([0xff, 0xd8, 0xff, 0xd9, 0x00, 0x01]).toString('base64');

    const card = generateMorningRecap({
      dateLabel: 'Dec 15, 2026',
      babyName: 'Maya',
      sleepBouts: [
        {
          startAt: '2026-12-14T20:00:00.000Z',
          endAt: '2026-12-15T02:12:00.000Z',
          durationMinutes: 372,
          stage: 'deep',
        },
        {
          startAt: '2026-12-15T02:45:00.000Z',
          endAt: '2026-12-15T06:57:00.000Z',
          durationMinutes: 252,
          stage: 'light',
        },
      ],
      wakeUps: 1,
      longestStretchMinutes: 372,
      totalSleepMinutes: 624,
      careTotals: {
        feeds: 2,
        totalOz: 9.5,
        wetDiapers: 3,
        dirtyDiapers: 1,
        meds: 1,
      },
      tempSeries: [
        { timestamp: '2026-12-14T20:00:00.000Z', tempF: 70.0, humidityPct: 48 },
        { timestamp: '2026-12-15T01:00:00.000Z', tempF: 68.5, humidityPct: 50 },
        { timestamp: '2026-12-15T06:00:00.000Z', tempF: 67.6, humidityPct: 52 },
      ],
      highlights: ['Settled quickly after 2:15 AM feed', 'Comfortable room temp all night'],
      snapshotJpegBase64: validJpegBase64,
      generatedAt: '2026-12-15T07:00:00.000Z',
    });

    assert.equal(card.dateLabel, 'Dec 15, 2026');
    assert.equal(card.headline, '10.4h total sleep · 6.2h longest stretch');
    assert.deepEqual(card.stats, {
      totalSleepHours: 10.4,
      longestStretchHours: 6.2,
      wakeUps: 1,
      feeds: 2,
      totalOz: 9.5,
      diapers: 4,
      avgTempF: 68.7,
      avgHumidityPct: 50,
    });

    assert.ok(card.svg.startsWith('<svg '));
    assert.ok(card.svg.endsWith('</svg>'));
    assert.ok(card.svg.includes('viewBox="0 0 1200 630"'));
    assert.ok(card.svg.includes('<polyline points="'));
    assert.ok(card.svg.includes(`href="data:image/jpeg;base64,${validJpegBase64}"`));

    assert.ok(card.html.startsWith('<!DOCTYPE html>'));
    assert.ok(card.html.includes('</html>'));
    assert.ok(card.html.includes(card.svg));
    assert.ok(!/https?:\/\//i.test(card.html.replace('http://www.w3.org/2000/svg', '')));
  });

  it('escapes XSS/SVG injection payloads in babyName and highlights and drops invalid base64', () => {
    const xssPayload = `<script>alert("xss"&'1')</script>`;
    const highlightPayload = `Check <img src=x onerror="alert('hi')"/> & "notes"`;

    const card = generateMorningRecap({
      babyName: xssPayload,
      dateLabel: `<b>Night & "Morning"</b>`,
      sleepBouts: [],
      wakeUps: 0,
      longestStretchMinutes: 0,
      totalSleepMinutes: 0,
      highlights: [highlightPayload],
      snapshotJpegBase64: `"><script>alert(1)</script>`,
      generatedAt: '2026-12-15T07:00:00.000Z',
    });

    assert.equal(card.headline, 'Quiet night logged');

    // No raw script/img/b tags or unescaped injection in SVG or HTML
    assert.ok(!card.svg.includes('<script>'));
    assert.ok(!card.html.includes('<script>'));
    assert.ok(!card.svg.includes('<img '));
    assert.ok(!card.html.includes('<img '));
    assert.ok(!card.svg.includes('<image '));

    // Escaped entities are present
    assert.ok(card.svg.includes('&lt;script&gt;'));
    assert.ok(card.svg.includes('&amp;'));
    assert.ok(card.svg.includes('&quot;'));
    assert.ok(card.svg.includes('&#39;'));
    assert.ok(card.html.includes('&lt;script&gt;'));
  });

  it('maps CareDossierSummary cleanly via careTotalsFromDossier', () => {
    const dossier: CareDossierSummary = {
      windowHours: 24,
      generatedAt: '2026-12-15T07:00:00.000Z',
      totalEntries: 7,
      feedCount: 3,
      totalOz: 12.5,
      totalMl: 369.7,
      totalNursingMinutes: 0,
      diaperCount: 3,
      wetDiapers: 2,
      dirtyDiapers: 1,
      bothDiapers: 0,
      medCount: 1,
      noteCount: 0,
      lastFeedAt: '2026-12-15T05:00:00.000Z',
      lastDiaperAt: '2026-12-15T05:10:00.000Z',
      lastMedsAt: '2026-12-14T21:00:00.000Z',
      lastMedSummary: 'Meds: Vitamin D 1 ml',
    };

    const totals = careTotalsFromDossier(dossier);
    assert.deepEqual(totals, {
      feeds: 3,
      totalOz: 12.5,
      wetDiapers: 2,
      dirtyDiapers: 1,
      meds: 1,
    });
  });
});
