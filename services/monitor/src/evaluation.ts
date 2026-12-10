import type { Evaluation, RollEvent, RollWindow } from '@cunea/shared';

export const TEST_ROLLS: RollWindow[] = [{ onsetMs: 8_000, endMs: 12_000 }];

export function evaluate(windows: RollWindow[], events: RollEvent[]): Evaluation {
  const result: Evaluation = { missedRolls: 0, falseAlerts: 0, duplicates: 0, detections: [] };
  const matched = new Set<RollWindow>();
  for (const event of events) {
    if (event.kind === 'sound') continue;
    const window = windows.find(({ onsetMs, endMs }) => event.frameMs >= onsetMs && event.frameMs < endMs);
    if (!window) {
      result.falseAlerts++;
    } else if (matched.has(window)) {
      result.duplicates++;
    } else {
      matched.add(window);
      result.detections.push({
        eventId: event.id,
        onsetMs: window.onsetMs,
        serviceLatencyMs: Math.max(0, event.elapsedMs - window.onsetMs),
      });
    }
  }
  result.missedRolls = windows.length - matched.size;
  return result;
}

export function parseLabels(text: string): RollWindow[] {
  const windows: unknown = JSON.parse(text);
  if (!Array.isArray(windows)) throw new Error('Evaluation labels must be an array of roll windows.');
  let previousEnd = 0;
  for (const window of windows) {
    if (!window || !Number.isFinite(window.onsetMs) || window.onsetMs < previousEnd ||
        !Number.isFinite(window.endMs) || window.endMs <= window.onsetMs) {
      throw new Error('Roll windows must use nonnegative, increasing, nonoverlapping clip times in milliseconds.');
    }
    previousEnd = window.endMs;
  }
  return windows;
}
