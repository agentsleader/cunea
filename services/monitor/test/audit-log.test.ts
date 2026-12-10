import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { AuditLog } from '../src/audit-log.ts';
import type { AuditEntry } from '../src/audit-log.ts';

function auditFile(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'cunea-audit-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, 'private', 'audit.jsonl');
}

test('audit writes private JSONL, restores its permissions, and queries newest first', (t) => {
  const path = auditFile(t);
  const log = new AuditLog(path);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(log.recent(), []);
  const first = log.record({ kind: 'viewer_connected', actor: 'Parent', cameraId: 'crib' });
  const second = log.record({ kind: 'guest_viewer_connected', actor: 'Grandparent', cameraId: 'crib' });
  assert.equal(first.previousHash, null);
  assert.equal(second.previousHash, first.hash);
  assert.equal(log.verifyIntegrity(), true);
  assert.deepEqual(log.recent(), [second, first]);
  assert.deepEqual(log.recent(1), [second]);
  assert.deepEqual(log.recent(0), []);
  assert.deepEqual(readFileSync(path, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line)), [first, second]);

  log.recent()[0].actor = 'Changed';
  assert.equal(log.recent()[0].actor, 'Grandparent');
  chmodSync(path, 0o644);
  const reopened = new AuditLog(path);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(reopened.recent(), [second, first]);
  assert.equal(reopened.verifyIntegrity(second.hash), true);
});

test('retention atomically replaces the file and preserves the retained chain', (t) => {
  const path = auditFile(t);
  const log = new AuditLog(path, { maxEntries: 3 });
  const [first, second, third] = [1, 2, 3].map((n) => log.record({ kind: 'photo_taken', detail: `Photo ${n}` }));
  const oldFile = openSync(path, 'r');
  t.after(() => closeSync(oldFile));
  const fourth = log.record({ kind: 'guest_link_revoked', actor: 'Parent' });
  assert.equal(fourth.retainedFrom, second.sequence);
  assert.deepEqual(log.recent(), [fourth, third, second]);
  assert.match(readFileSync(oldFile, 'utf8'), /Photo 1/);
  assert.doesNotMatch(readFileSync(path, 'utf8'), /Photo 1/);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(second.previousHash, first.hash);
  assert.equal(log.verifyIntegrity(fourth.hash), true);

  const reopened = new AuditLog(path, { maxEntries: 3 });
  const fifth = reopened.record({ kind: 'camera_unpaired' });
  assert.equal(fifth.sequence, 5);
  assert.equal(fifth.previousHash, fourth.hash);
  assert.deepEqual(reopened.recent(), [fifth, fourth, third]);
  assert.equal(reopened.verifyIntegrity(), true);
});

test('audit strips controls, bounds strings, and redacts credentials in every field', (t) => {
  const path = auditFile(t);
  const log = new AuditLog(path);
  const cameraId = '35a3cc16-41be-4ba9-8cb9-665fee767416';
  const token = randomBytes(32).toString('base64url');
  const sanitized = log.record({
    kind: 'gesture_triggered', actor: '  Guest\u0000Viewer\n\t\u202e  ', cameraId,
    detail: 'Raised hand for the camera. '.repeat(30),
  });
  assert.equal(sanitized.actor, 'Guest Viewer');
  assert.equal(sanitized.cameraId, cameraId);
  assert.ok(sanitized.detail && sanitized.detail.length <= 256);

  const privateValues = [
    'my secret phrase', 'api-value', 'admin-secret', 'short-token', 'guest-value',
    'topsecret-header', 'encoded-basic-header', 'sk-testSecret', 'secret-in-url', token, 'eyJabc.abc.def',
  ];
  for (const credential of [
    `Password: "${privateValues[0]}"`, `api_key=${privateValues[1]}`, `x_api_key=${privateValues[2]}`,
    `access_token is ${privateValues[3]}`, `guestToken=${privateValues[4]}`, `Bearer ${privateValues[5]}`,
    `Basic ${privateValues[6]}`, privateValues[7], `rtsp://user:${privateValues[8]}@camera/crib`,
    `guest link /view/${privateValues[9]}`, privateValues[10],
  ]) {
    const entry = log.record({ kind: 'guest_link_created', actor: credential, detail: credential, cameraId: credential });
    assert.ok([entry.actor, entry.detail, entry.cameraId].every((value) => value?.includes('[redacted]')));
  }
  const persisted = readFileSync(path, 'utf8');
  for (const value of privateValues) assert.equal(persisted.includes(value), false);
  assert.equal(log.verifyIntegrity(), true);
  assert.throws(() => log.record({ kind: 'token=secret' as AuditEntry['kind'] }), /Unknown audit event kind/);
});

test('integrity checks detect edits, removed entries, and mismatched checkpoints', (t) => {
  const path = auditFile(t);
  const log = new AuditLog(path);
  log.record({ kind: 'viewer_connected', actor: 'Parent' });
  const head = log.record({ kind: 'privacy_toggled', detail: 'Privacy enabled' });
  const original = readFileSync(path, 'utf8');
  assert.equal(log.verifyIntegrity('0'.repeat(64)), false);

  writeFileSync(path, original.replace('Privacy enabled', 'Privacy disabled'));
  assert.equal(log.verifyIntegrity(), false);
  assert.throws(() => new AuditLog(path), /could not read or verify/);

  const [first, second] = original.trimEnd().split('\n');
  writeFileSync(path, first + '\n');
  assert.equal(log.verifyIntegrity(), false);
  assert.equal(new AuditLog(path).verifyIntegrity(head.hash), false);

  writeFileSync(path, second + '\n');
  assert.equal(log.verifyIntegrity(), false);
  assert.throws(() => new AuditLog(path), /could not read or verify/);
  writeFileSync(path, original);
  assert.equal(log.verifyIntegrity(), true);
});
