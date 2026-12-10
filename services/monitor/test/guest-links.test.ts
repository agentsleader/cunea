import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { GUEST_VIEW_PERMISSIONS, GuestLinkStore } from '../src/guest-links.ts';

const input = { label: 'Grandparent', cameraId: 'crib-camera', ttlMinutes: 15 };

function guestFile(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'cunea-guests-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, 'private', 'guests.json');
}

test('guest links are camera-scoped and only return their 32-byte token at creation', () => {
  const store = new GuestLinkStore();
  const { token, ...link } = store.create(input);
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(Buffer.from(token, 'base64url').length, 32);
  assert.notEqual(token, store.create(input).token);
  assert.deepEqual(store.list()[0], { ...link, activeViewers: 0 });
  assert.deepEqual(store.verify(token), {
    id: link.id, label: input.label, cameraId: input.cameraId, expiresAt: link.expiresAt,
  });
  assert.deepEqual(GUEST_VIEW_PERMISSIONS, ['live_view', 'position']);
  assert.equal(Object.isFrozen(GUEST_VIEW_PERMISSIONS), true);
  assert.throws(() => store.create({ ...input, label: `Share ${token}` }), /valid guest label/);
});

test('TTL bounds are inclusive and links expire at the exact deadline', (t) => {
  const now = Date.parse('2026-01-01T00:00:00.000Z');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const store = new GuestLinkStore();
  for (const ttlMinutes of [0, 14, 721, NaN, Infinity]) {
    assert.throws(() => store.create({ ...input, ttlMinutes }), RangeError);
  }

  const short = store.create(input);
  const long = store.create({ ...input, ttlMinutes: 720 });
  assert.equal(Date.parse(short.createdAt), now);
  assert.equal(Date.parse(short.expiresAt) - now, 15 * 60_000);
  assert.equal(Date.parse(long.expiresAt) - now, 720 * 60_000);
  const release = store.trackViewer(short.id);
  t.mock.timers.tick(15 * 60_000 - 1);
  assert.ok(store.verify(short.token));
  assert.equal(release.signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(release.signal.aborted, true);
  assert.equal(store.verify(short.token), null);
  assert.deepEqual(store.list().map(({ id }) => id), [long.id]);
  assert.equal(store.activeGuestCount(), 0);
  assert.throws(() => store.trackViewer(short.id), /unavailable/);
  release();
});

test('verification uses fixed-length constant-time comparisons for every candidate', (t) => {
  const crypto = createRequire(import.meta.url)('node:crypto') as typeof import('node:crypto');
  const compare = t.mock.method(crypto, 'timingSafeEqual');
  syncBuiltinESMExports();
  try {
    const store = new GuestLinkStore();
    const first = store.create(input);
    const last = store.create(input);
    assert.equal(store.verify(first.token)?.id, first.id);
    assert.equal(compare.mock.callCount(), 2);
    assert.equal(store.verify(last.token)?.id, last.id);
    assert.equal(compare.mock.callCount(), 4);
    assert.equal(store.verify(randomBytes(32).toString('base64url')), null);
    assert.equal(compare.mock.callCount(), 6);
    assert.equal(store.verify('short or invalid'), null);
    assert.ok(compare.mock.calls.every(({ arguments: args }) => args.every((arg) => Buffer.isBuffer(arg) && arg.length === 32)));
  } finally {
    compare.mock.restore();
    syncBuiltinESMExports();
  }
});

test('viewer releases are idempotent and revocation disconnects only the matching link immediately', () => {
  const revoked: string[] = [];
  const store = new GuestLinkStore({ onRevoke: (id) => {
    revoked.push(id);
    assert.equal(store.list().some((link) => link.id === id), false);
  } });
  const first = store.create(input);
  const second = store.create({ ...input, cameraId: 'other-camera' });
  const releaseFirst = store.trackViewer(first.id);
  const releasePeer = store.trackViewer(first.id);
  const releaseSecond = store.trackViewer(second.id);
  assert.equal(store.activeGuestCount(), 3);
  assert.deepEqual(store.list().map(({ activeViewers }) => activeViewers), [2, 1]);
  releaseFirst();
  releaseFirst();
  assert.equal(store.activeGuestCount(), 2);

  assert.equal(store.revoke(first.id), true);
  assert.deepEqual(revoked, [first.id]);
  assert.equal(releasePeer.signal.aborted, true);
  assert.equal(releaseSecond.signal.aborted, false);
  assert.equal(store.verify(first.token), null);
  assert.throws(() => store.trackViewer(first.id), /unavailable/);
  assert.equal(store.revoke(first.id), false);
  releasePeer();
  assert.equal(store.activeGuestCount(), 1);
  releaseSecond();
  assert.equal(store.activeGuestCount(), 0);
});

test('private persistence contains only the token hash and survives reopening and revocation', (t) => {
  const path = guestFile(t);
  const store = GuestLinkStore.open(path);
  const { token, id } = store.create(input);
  const release = store.trackViewer(id);
  const contents = readFileSync(path, 'utf8');
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(contents.includes(token), false);
  assert.equal(JSON.parse(contents).links[0].tokenHash, createHash('sha256').update(token).digest('hex'));
  assert.equal(contents.includes('activeViewers'), false);
  release();

  chmodSync(path, 0o644);
  const reopened = GuestLinkStore.open(path);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(reopened.verify(token)?.id, id);
  assert.equal(reopened.activeGuestCount(), 0);
  assert.equal(reopened.revoke(id), true);
  assert.equal(GuestLinkStore.open(path).verify(token), null);
});

test('malformed persisted links fail closed with a generic error', (t) => {
  const path = guestFile(t);
  const { token } = GuestLinkStore.open(path).create(input);
  writeFileSync(path, JSON.stringify({ version: 1, links: [{ tokenHash: token }] }));
  assert.throws(() => GuestLinkStore.open(path), { message: 'Cunea could not read the saved guest links.' });
});
