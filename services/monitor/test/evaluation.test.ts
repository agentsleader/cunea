import assert from 'node:assert/strict';
import test from 'node:test';
import { ALERT_MESSAGE } from '@cunea/shared';
import type { RollEvent } from '@cunea/shared';
import { evaluate, parseLabels } from '../src/evaluation.ts';

test('scores one detection per labeled roll and counts misses, duplicates and false alerts', () => {
  function event(id: string, frameMs: number, elapsedMs: number): RollEvent {
    return { id, message: ALERT_MESSAGE, source: 'model', frameMs, elapsedMs, detectedAt: '2026-12-08T00:00:00Z' };
  }
  assert.deepEqual(evaluate([{ onsetMs: 2_000, endMs: 3_000 }, { onsetMs: 8_000, endMs: 9_000 }], [
    event('outside', 1_500, 1_600),
    event('match', 2_500, 2_710),
    event('duplicate', 2_800, 2_820),
  ]), {
    missedRolls: 1, falseAlerts: 1, duplicates: 1,
    detections: [{ eventId: 'match', onsetMs: 2_000, serviceLatencyMs: 710 }],
  });
});

test('accepts labeled no-roll clips and rejects overlapping or reversed windows', () => {
  assert.deepEqual(parseLabels('[]'), []);
  assert.throws(() => parseLabels('[{"onsetMs":2,"endMs":4},{"onsetMs":3,"endMs":6}]'));
  assert.throws(() => parseLabels('[{"onsetMs":4,"endMs":2}]'));
});
