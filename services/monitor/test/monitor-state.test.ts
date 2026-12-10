import assert from 'node:assert/strict';
import test from 'node:test';
import { UNKNOWN_POSITION } from '@cunea/shared';
import type { Position } from '@cunea/shared';
import { advance, initialState } from '../src/monitor-state.ts';

const config = { tummyReadings: 2, backReadings: 2, stallMs: 2_000 };

function monitor() {
  let state = initialState;
  let alerts = 0;
  let nextFrame = 0;

  function send(input: Parameters<typeof advance>[1]) {
    const result = advance(state, input, config);
    state = result.state;
    if (result.alert) alerts++;
  }

  function read(position: Position) {
    const frameMs = nextFrame += 500;
    send({ type: 'frame', frameMs, now: frameMs });
    send({ type: 'reading', frameMs, position });
  }

  send({ type: 'transport-open', now: 0 });
  return { send, read, get alerts() { return alerts; }, get state() { return state; } };
}

test('only consecutive Tummy readings confirm a roll, emitting one alert', () => {
  const m = monitor();
  m.read('Back');
  m.read('Side');
  m.read('Tummy');
  assert.equal(m.state.position, 'Side');
  m.read(UNKNOWN_POSITION);
  m.read('Tummy');
  assert.equal(m.alerts, 0);
  m.read('Tummy');
  assert.equal(m.state.position, 'Tummy');
  assert.equal(m.alerts, 1);
  m.read('Tummy');
  m.read('Tummy');
  assert.equal(m.alerts, 1);
});

test('occlusion, Side and a single Back do not re-arm a previous alert', () => {
  const m = monitor();
  for (const position of ['Tummy', 'Tummy', UNKNOWN_POSITION, 'Side', 'Back', 'Side', 'Tummy', 'Tummy'] as const) {
    m.read(position);
  }
  assert.equal(m.state.armed, false);
  assert.equal(m.alerts, 1);
});

test('confirmed Back re-arms exactly one later roll', () => {
  const m = monitor();
  for (const position of ['Back', 'Tummy', 'Tummy', 'Back', 'Back', 'Side', 'Tummy', 'Tummy', 'Tummy'] as const) {
    m.read(position);
  }
  assert.equal(m.state.armed, false);
  assert.equal(m.alerts, 2);
});

test('transport loss clears position and confirmation counts without re-arming', () => {
  const m = monitor();
  m.read('Tummy');
  m.read('Tummy');
  m.read('Back');
  m.send({ type: 'transport-lost' });
  assert.equal(m.state.position, UNKNOWN_POSITION);
  assert.equal(m.state.status, 'offline');
  assert.equal(m.state.offlineReason, 'transport');
  assert.equal(m.state.backCount, 0);
  m.send({ type: 'reading', frameMs: 9_000, position: 'Back' });
  m.send({ type: 'transport-open', now: 10_000 });
  assert.equal(m.state.status, 'offline');
  // A reconnect can reset camera PTS to zero.
  m.send({ type: 'frame', frameMs: 0, now: 10_001 });
  m.send({ type: 'reading', frameMs: 0, position: 'Tummy' });
  m.read('Tummy');
  assert.equal(m.state.status, 'online');
  assert.equal(m.state.position, 'Tummy');
  assert.equal(m.alerts, 1);
});

test('repeated or decreasing timestamps cannot keep the stream online or count as confirmations', () => {
  const m = monitor();
  m.read('Tummy');
  m.send({ type: 'frame', frameMs: 500, now: 1_500 });
  m.send({ type: 'frame', frameMs: 400, now: 2_000 });
  m.send({ type: 'reading', frameMs: 500, position: 'Tummy' });
  assert.equal(m.alerts, 0);
  m.send({ type: 'tick', now: 2_499 });
  assert.equal(m.state.status, 'online');
  m.send({ type: 'tick', now: 2_500 });
  assert.equal(m.state.status, 'offline');
  assert.equal(m.state.offlineReason, 'stall');
  m.read('Tummy');
  assert.equal(m.state.status, 'online');
  assert.equal(m.alerts, 0);
  m.read('Tummy');
  assert.equal(m.alerts, 1);
});

test('a stream with no first frame stalls; completed clips stay ended', () => {
  const m = monitor();
  m.send({ type: 'tick', now: 2_000 });
  assert.equal(m.state.offlineReason, 'stall');
  m.read('Back');
  m.send({ type: 'end' });
  m.send({ type: 'tick', now: 5_000 });
  assert.equal(m.state.status, 'ended');
});
