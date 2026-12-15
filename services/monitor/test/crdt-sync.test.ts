import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import {
  CRDT_COLLECTIONS,
  CRDT_STATE_FILENAME,
  CrdtSyncLedger,
  advanceHlc,
  compareHlc,
  openSyncDelta,
  receiveHlc,
  sealSyncDelta,
} from '../src/crdt-sync.ts';
import type { CrdtDeltaPacket, HlcTimestamp } from '../src/crdt-sync.ts';

function createTempDataDir(t: TestContext, label: string): string {
  const root = mkdtempSync(join(tmpdir(), `crdt-sync-${label}-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, 'state');
}

function generatePeerX25519Keys() {
  const pair = generateKeyPairSync('x25519');
  const spki = pair.publicKey.export({ format: 'der', type: 'spki' });
  const rawPub = spki.subarray(12);
  const privateKeyPem = pair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  return {
    publicKeyB64Url: rawPub.toString('base64url'),
    publicKeyB64: rawPub.toString('base64'),
    privateKeyPem,
    privateKeyObject: pair.privateKey,
  };
}

function snapshotCanonicalState(ledger: CrdtSyncLedger): string {
  const snapshot: Record<string, unknown> = {
    clock: ledger.getClock(),
    collections: Object.fromEntries(
      CRDT_COLLECTIONS.map((collection) => [collection, ledger.list(collection)]),
    ),
  };
  return JSON.stringify(snapshot);
}

function populateConcurrentOfflineEdits(
  mom: CrdtSyncLedger,
  dad: CrdtSyncLedger,
  hub: CrdtSyncLedger,
): void {
  const baseMs = Date.UTC(2026, 4, 15, 2, 0, 0);

  // Concurrent edits to the EXACT same key at the exact same wallMs (deterministic nodeId tie-break).
  mom.put('night_shift', 'active-parent', { caregiver: 'mom', handoffNote: 'fed at 02:00' }, baseMs);
  dad.put('night_shift', 'active-parent', { caregiver: 'dad', handoffNote: 'rocking to sleep' }, baseMs);
  hub.put('night_shift', 'active-parent', { caregiver: 'hub-auto', mode: 'standby' }, baseMs);

  // Concurrent edit vs tombstone delete on the same key (delete at later wallMs wins everywhere).
  mom.put('care_log', 'bottle-0200', { oz: 4, formula: 'warm' }, baseMs + 1_000);
  dad.remove('care_log', 'bottle-0200', baseMs + 2_000);

  // Concurrent tombstone delete vs later re-put (higher HLC re-put resurrects key everywhere).
  dad.put('smart_zones', 'crib-rail', { enabled: true, sensitivity: 0.7 }, baseMs + 500);
  hub.remove('smart_zones', 'crib-rail', baseMs + 1_500);
  mom.put('smart_zones', 'crib-rail', { enabled: true, sensitivity: 0.9 }, baseMs + 3_000);

  // Independent offline records across all remaining collections.
  mom.put('milestones', 'first-roll', { date: '2026-05-15', note: 'rolled front to back' }, baseMs + 4_000);
  dad.put('sleep_sessions', 'nap-morning', { durationMin: 75, quality: 'deep' }, baseMs + 4_100);
  hub.put('cry_profile', 'hunger-baseline', { dominantHz: 460, confidence: 0.92 }, baseMs + 4_200);
  hub.put('calibrations', 'camera-exposure', { iso: 400, irCut: true }, baseMs + 4_300);

  // Same-node sequential update + delete.
  mom.put('care_log', 'diaper-0215', { kind: 'wet' }, baseMs + 5_000);
  mom.put('care_log', 'diaper-0215', { kind: 'wet', creamApplied: true }, baseMs + 5_500);
  dad.put('care_log', 'temp-draft', { note: 'mistake' }, baseMs + 6_000);
  dad.remove('care_log', 'temp-draft', baseMs + 6_500);
}

test('CRDT algebraic laws (commutativity, associativity, idempotency): 3 nodes converge byte-for-byte under different sync orders and duplicate replays', (t) => {
  // Universe 1: sync order A -> B -> C (then gossip back to all nodes).
  const mom1 = CrdtSyncLedger.open(createTempDataDir(t, 'u1-mom'), { nodeId: 'mom-iphone' });
  const dad1 = CrdtSyncLedger.open(createTempDataDir(t, 'u1-dad'), { nodeId: 'dad-mac' });
  const hub1 = CrdtSyncLedger.open(createTempDataDir(t, 'u1-hub'), { nodeId: 'nursery-hub' });
  populateConcurrentOfflineEdits(mom1, dad1, hub1);

  const u1Step1 = dad1.mergeDelta(mom1.getDeltaSince(dad1.getClock()));
  assert.ok(u1Step1.applied > 0);
  assert.ok(u1Step1.conflictsResolved >= 2);

  const u1Step2 = hub1.mergeDelta(dad1.getDeltaSince(hub1.getClock()));
  assert.ok(u1Step2.applied > 0);
  assert.ok(u1Step2.conflictsResolved >= 2);

  // Complete transitive convergence back to mom1 and dad1.
  mom1.mergeDelta(hub1.getDeltaSince(mom1.getClock()));
  dad1.mergeDelta(hub1.getDeltaSince(dad1.getClock()));

  // Universe 2: completely different sync order C -> A -> B (then gossip back).
  const mom2 = CrdtSyncLedger.open(createTempDataDir(t, 'u2-mom'), { nodeId: 'mom-iphone' });
  const dad2 = CrdtSyncLedger.open(createTempDataDir(t, 'u2-dad'), { nodeId: 'dad-mac' });
  const hub2 = CrdtSyncLedger.open(createTempDataDir(t, 'u2-hub'), { nodeId: 'nursery-hub' });
  populateConcurrentOfflineEdits(mom2, dad2, hub2);

  const hubToMom = hub2.getDeltaSince(mom2.getClock());
  mom2.mergeDelta(hubToMom);

  const momToDad = mom2.getDeltaSince(dad2.getClock());
  dad2.mergeDelta(momToDad);

  const dadToHub = dad2.getDeltaSince(hub2.getClock());
  hub2.mergeDelta(dadToHub);

  const dadToMom = dad2.getDeltaSince(mom2.getClock());
  mom2.mergeDelta(dadToMom);

  // Idempotency: replay duplicate deltas multiple times across nodes.
  const replay1 = mom2.mergeDelta(hubToMom);
  assert.equal(replay1.applied, 0);
  assert.equal(replay1.conflictsResolved, 0);
  assert.equal(replay1.ignored, hubToMom.operations.length);

  const replay2 = dad2.mergeDelta(momToDad);
  assert.equal(replay2.applied, 0);
  assert.equal(replay2.conflictsResolved, 0);
  assert.equal(replay2.ignored, momToDad.operations.length);

  const fullFromHub = hub1.getDeltaSince({});
  const replayFull = mom1.mergeDelta(fullFromHub);
  assert.equal(replayFull.applied, 0);
  assert.equal(replayFull.conflictsResolved, 0);
  assert.equal(replayFull.ignored, fullFromHub.operations.length);

  // Prove ALL 6 nodes across both sync orders converged to the EXACT same byte-for-byte state.
  const expectedSnapshot = snapshotCanonicalState(mom1);
  assert.equal(snapshotCanonicalState(dad1), expectedSnapshot);
  assert.equal(snapshotCanonicalState(hub1), expectedSnapshot);
  assert.equal(snapshotCanonicalState(mom2), expectedSnapshot);
  assert.equal(snapshotCanonicalState(dad2), expectedSnapshot);
  assert.equal(snapshotCanonicalState(hub2), expectedSnapshot);

  // Verify specific conflict resolutions match deterministic LWW-by-HLC rules.
  // Tie-break at identical wallMs+counter: 'nursery-hub' > 'mom-iphone' > 'dad-mac'.
  assert.deepEqual(mom1.get('night_shift', 'active-parent'), { caregiver: 'hub-auto', mode: 'standby' });
  // Later tombstone delete wins over earlier put.
  assert.equal(mom1.get('care_log', 'bottle-0200'), undefined);
  assert.equal(dad1.get('care_log', 'temp-draft'), undefined);
  // Later put resurrects key after earlier tombstone.
  assert.deepEqual(hub1.get('smart_zones', 'crib-rail'), { enabled: true, sensitivity: 0.9 });
  // Sequential update preserved.
  assert.deepEqual(dad1.get('care_log', 'diaper-0215'), { kind: 'wet', creamApplied: true });

  // Verify summary reports all peers and excludes tombstones from counts.
  const summary = mom1.getSummary();
  assert.equal(summary.nodeId, 'mom-iphone');
  assert.deepEqual(summary.peersSeen, ['dad-mac', 'nursery-hub']);
  assert.equal(summary.collections.care_log, 1);
  assert.equal(summary.collections.night_shift, 1);
  assert.equal(summary.collections.smart_zones, 1);
  assert.equal(summary.collections.milestones, 1);
  assert.equal(summary.collections.sleep_sessions, 1);
  assert.equal(summary.collections.cry_profile, 1);
  assert.equal(summary.collections.calibrations, 1);
  assert.equal(summary.totalRecords, 7);
});

test('HLC clock drift resilience: stays strictly monotonic when host wall clock jumps backwards by 60 seconds', (t) => {
  const t0 = Date.UTC(2026, 4, 15, 10, 0, 0);
  let hlc: HlcTimestamp = { wallMs: 0, counter: 0, nodeId: 'nursery-hub' };

  const h1 = advanceHlc(hlc, t0, 'nursery-hub');
  assert.deepEqual(h1, { wallMs: t0, counter: 0, nodeId: 'nursery-hub' });

  // Same millisecond increments counter.
  const h2 = advanceHlc(h1, t0, 'nursery-hub');
  assert.deepEqual(h2, { wallMs: t0, counter: 1, nodeId: 'nursery-hub' });
  assert.equal(compareHlc(h2, h1), 1);

  // Clock jumps backwards by 60 seconds -> wallMs held, counter strictly increments.
  const driftedMs = t0 - 60_000;
  const h3 = advanceHlc(h2, driftedMs, 'nursery-hub');
  assert.deepEqual(h3, { wallMs: t0, counter: 2, nodeId: 'nursery-hub' });
  assert.equal(compareHlc(h3, h2), 1);

  const h4 = advanceHlc(h3, driftedMs - 5_000, 'nursery-hub');
  assert.deepEqual(h4, { wallMs: t0, counter: 3, nodeId: 'nursery-hub' });
  assert.equal(compareHlc(h4, h3), 1);

  // Remote timestamp further in the future pulls receiveHlc forward.
  const remoteFuture: HlcTimestamp = { wallMs: t0 + 120_000, counter: 4, nodeId: 'mom-iphone' };
  const h5 = receiveHlc(h4, remoteFuture, driftedMs, 'nursery-hub');
  assert.deepEqual(h5, { wallMs: t0 + 120_000, counter: 5, nodeId: 'nursery-hub' });
  assert.equal(compareHlc(h5, h4), 1);
  assert.equal(compareHlc(h5, remoteFuture), 1);

  // End-to-end ledger writes remain strictly monotonic under 60-second backward drift.
  const ledger = CrdtSyncLedger.open(createTempDataDir(t, 'drift'), { nodeId: 'dad-mac' });
  const op1 = ledger.put('care_log', 'entry-1', { step: 1 }, t0);
  const op2 = ledger.put('care_log', 'entry-1', { step: 2 }, t0 - 60_000);
  const op3 = ledger.put('care_log', 'entry-1', { step: 3 }, t0 - 60_000);
  const op4 = ledger.remove('care_log', 'entry-1', t0 - 30_000);
  const op5 = ledger.put('care_log', 'entry-1', { step: 5 }, t0 + 5_000);

  assert.equal(compareHlc(op2.hlc, op1.hlc), 1);
  assert.equal(compareHlc(op3.hlc, op2.hlc), 1);
  assert.equal(compareHlc(op4.hlc, op3.hlc), 1);
  assert.equal(compareHlc(op5.hlc, op4.hlc), 1);
  assert.equal(op2.hlc.wallMs, t0);
  assert.equal(op2.hlc.counter, 1);
  assert.equal(op5.hlc.wallMs, t0 + 5_000);
  assert.equal(op5.hlc.counter, 0);
  assert.deepEqual(ledger.get('care_log', 'entry-1'), { step: 5 });
});

test('Delta efficiency: getDeltaSince returns only unseen operations and handles transitive peer deltas', (t) => {
  const baseMs = Date.UTC(2026, 4, 15, 12, 0, 0);
  const nodeA = CrdtSyncLedger.open(createTempDataDir(t, 'delta-a'), { nodeId: 'mom-iphone' });
  const nodeB = CrdtSyncLedger.open(createTempDataDir(t, 'delta-b'), { nodeId: 'dad-mac' });
  const nodeC = CrdtSyncLedger.open(createTempDataDir(t, 'delta-c'), { nodeId: 'nursery-hub' });

  nodeA.put('care_log', 'feed-1', { oz: 3 }, baseMs);
  nodeA.put('care_log', 'feed-2', { oz: 4 }, baseMs + 1_000);
  nodeA.put('care_log', 'feed-3', { oz: 5 }, baseMs + 2_000);

  // Sync A -> B completely.
  const firstDelta = nodeA.getDeltaSince(nodeB.getClock());
  assert.equal(firstDelta.operations.length, 3);
  nodeB.mergeDelta(firstDelta);

  // Once caught up, delta is empty.
  const emptyDelta = nodeA.getDeltaSince(nodeB.getClock());
  assert.equal(emptyDelta.operations.length, 0);

  // Add 1 more op on A -> delta for B contains ONLY seq 4.
  nodeA.put('care_log', 'feed-4', { oz: 6 }, baseMs + 3_000);
  const incremental = nodeA.getDeltaSince(nodeB.getClock());
  assert.equal(incremental.operations.length, 1);
  assert.equal(incremental.operations[0].seq, 4);
  assert.equal(incremental.operations[0].key, 'feed-4');
  nodeB.mergeDelta(incremental);

  // B adds 1 local op; C already saw mom-iphone up to seq 2.
  nodeB.put('sleep_sessions', 'nap-1', { durationMin: 50 }, baseMs + 4_000);
  const deltaForC = nodeB.getDeltaSince({ 'mom-iphone': 2 });
  assert.equal(deltaForC.operations.length, 3);
  assert.deepEqual(
    deltaForC.operations.map((op) => `${op.hlc.nodeId}:${op.seq}`),
    ['mom-iphone:3', 'mom-iphone:4', 'dad-mac:1'],
  );

  // Merging delta into C delivers only those unseen entries.
  const resC = nodeC.mergeDelta(deltaForC);
  assert.equal(resC.applied, 3);
  assert.equal(resC.ignored, 0);
  assert.deepEqual(nodeC.get('care_log', 'feed-4'), { oz: 6 });
  assert.deepEqual(nodeC.get('sleep_sessions', 'nap-1'), { durationMin: 50 });
});

test('E2EE delta sync: sealSyncDelta and openSyncDelta round-trip, reject wrong key or tampering, and leak zero plaintext', (t) => {
  const baseMs = Date.UTC(2026, 4, 15, 14, 0, 0);
  const sender = CrdtSyncLedger.open(createTempDataDir(t, 'e2ee-sender'), { nodeId: 'mom-iphone' });
  const recipient = CrdtSyncLedger.open(createTempDataDir(t, 'e2ee-recipient'), { nodeId: 'dad-mac' });

  const secretMarker = 'PRIVATE-NURSERY-NOTE-SECRET-739104';
  sender.put(
    'milestones',
    'secret-milestone-key-42',
    { note: secretMarker, location: 'living-room' },
    baseMs,
  );
  sender.put('cry_profile', 'evening-pattern', { label: 'overtired', hz: 510 }, baseMs + 500);

  const delta = sender.getDeltaSince(recipient.getClock());
  const recipientKeys = generatePeerX25519Keys();
  const attackerKeys = generatePeerX25519Keys();

  // Round-trip with base64url public key & PEM private key.
  const sealed = sealSyncDelta(delta, recipientKeys.publicKeyB64Url);
  assert.equal(sealed.fromNodeId, 'mom-iphone');
  assert.equal(sealed.sentAt, delta.sentAt);
  assert.equal(sealed.envelope.v, 1);

  // Zero plaintext leaked anywhere in the encrypted transport envelope.
  const envelopeJson = JSON.stringify(sealed.envelope);
  assert.equal(envelopeJson.includes(secretMarker), false);
  assert.equal(envelopeJson.includes('secret-milestone-key-42'), false);
  assert.equal(envelopeJson.includes('milestones'), false);
  assert.equal(envelopeJson.includes('evening-pattern'), false);
  assert.equal(envelopeJson.includes('overtired'), false);

  // Intended recipient opens and merges cleanly.
  const opened = openSyncDelta(sealed, recipientKeys.privateKeyPem);
  assert.deepEqual(opened, delta);

  const merged = recipient.mergeDelta(opened);
  assert.equal(merged.applied, 2);
  assert.deepEqual(recipient.get('milestones', 'secret-milestone-key-42'), {
    note: secretMarker,
    location: 'living-room',
  });

  // Also supports standard base64 public key encoding & KeyObject private key.
  const sealedFromStdB64 = sealSyncDelta(delta, recipientKeys.publicKeyB64);
  const openedWithKeyObj = openSyncDelta(sealedFromStdB64, recipientKeys.privateKeyObject);
  assert.deepEqual(openedWithKeyObj, delta);

  // Wrong recipient private key MUST fail.
  assert.throws(() => openSyncDelta(sealed, attackerKeys.privateKeyPem));

  // Tampered metadata (fromNodeId / sentAt) MUST fail.
  assert.throws(
    () => openSyncDelta({ ...sealed, fromNodeId: 'spoofed-node' }, recipientKeys.privateKeyPem),
    /metadata mismatch/i,
  );
  assert.throws(
    () => openSyncDelta({ ...sealed, sentAt: '2026-05-15T23:59:59.000Z' }, recipientKeys.privateKeyPem),
    /metadata mismatch/i,
  );

  // Tampered ciphertext MUST fail GCM authentication.
  const flippedChar = sealed.envelope.ct.endsWith('A') ? 'B' : 'A';
  const tamperedCt = `${sealed.envelope.ct.slice(0, -1)}${flippedChar}`;
  assert.throws(() =>
    openSyncDelta(
      { ...sealed, envelope: { ...sealed.envelope, ct: tamperedCt } },
      recipientKeys.privateKeyPem,
    ),
  );
});

test('0700/0600 atomic persistence, reload of nodeId/clock/records/tombstones, O_NOFOLLOW protection, and log compaction', (t) => {
  const dataDir = createTempDataDir(t, 'persist');
  const baseMs = Date.UTC(2026, 4, 15, 16, 0, 0);

  // First open without nodeId generates and persists a stable random nodeId immediately.
  const ledger1 = CrdtSyncLedger.open(dataDir);
  const generatedNodeId = ledger1.nodeId;
  assert.match(generatedNodeId, /^node_[0-9a-f]{16}$/);

  const statePath = join(dataDir, CRDT_STATE_FILENAME);
  assert.equal(statSync(dataDir).mode & 0o777, 0o700);
  assert.equal(statSync(statePath).mode & 0o777, 0o600);

  ledger1.put('care_log', 'feed-1', { oz: 4 }, baseMs);
  ledger1.put('care_log', 'to-delete', { temp: true }, baseMs + 100);
  ledger1.remove('care_log', 'to-delete', baseMs + 200);

  // Merge a remote peer's delta so clock and peersSeen contain remote metadata too.
  const peer = CrdtSyncLedger.open(createTempDataDir(t, 'persist-peer'), { nodeId: 'dad-mac' });
  peer.put('calibrations', 'audio-gain', { db: -3 }, baseMs + 300);
  ledger1.mergeDelta(peer.getDeltaSince(ledger1.getClock()), baseMs + 400);

  assert.equal(statSync(statePath).mode & 0o777, 0o600);

  // Reopen from disk and confirm full state restoration including tombstones.
  const ledger2 = CrdtSyncLedger.open(dataDir);
  assert.equal(ledger2.nodeId, generatedNodeId);
  assert.deepEqual(ledger2.getClock(), { [generatedNodeId]: 3, 'dad-mac': 1 });
  assert.deepEqual(ledger2.get('care_log', 'feed-1'), { oz: 4 });
  assert.equal(ledger2.get('care_log', 'to-delete'), undefined);
  assert.deepEqual(ledger2.get('calibrations', 'audio-gain'), { db: -3 });
  assert.deepEqual(ledger2.getSummary().peersSeen, ['dad-mac']);

  // Confirm persisted tombstone beats a stale remote put for the deleted key.
  const stalePacket: CrdtDeltaPacket = {
    fromNodeId: 'dad-mac',
    sentAt: new Date(baseMs + 500).toISOString(),
    clock: { 'dad-mac': 2 },
    operations: [
      {
        opId: 'dad-mac:2:stale',
        collection: 'care_log',
        key: 'to-delete',
        hlc: { wallMs: baseMs + 150, counter: 0, nodeId: 'dad-mac' },
        deleted: false,
        value: { resurrected: false },
        seq: 2,
      },
    ],
  };
  const staleRes = ledger2.mergeDelta(stalePacket, baseMs + 500);
  assert.equal(staleRes.applied, 0);
  assert.equal(staleRes.ignored, 1);
  assert.equal(staleRes.conflictsResolved, 1);
  assert.equal(ledger2.get('care_log', 'to-delete'), undefined);

  // Reopening with a conflicting explicit nodeId throws.
  assert.throws(
    () => CrdtSyncLedger.open(dataDir, { nodeId: 'wrong-node-id' }),
    /does not match persisted ledger nodeId/i,
  );

  // Symlinked state file is rejected via O_NOFOLLOW.
  const symlinkDir = createTempDataDir(t, 'symlink');
  const outsideDir = createTempDataDir(t, 'outside');
  mkdirSync(outsideDir, { recursive: true, mode: 0o700 });
  const decoyFile = join(outsideDir, 'decoy.json');
  writeFileSync(decoyFile, '{}', { mode: 0o600 });
  const tempLedger = CrdtSyncLedger.open(symlinkDir, { nodeId: 'sym-test' });
  rmSync(tempLedger.stateFilePath);
  symlinkSync(decoyFile, tempLedger.stateFilePath);
  assert.throws(() => CrdtSyncLedger.open(symlinkDir));

  // maxLogEntries compacts superseded operations while retaining winning records.
  const compactLedger = CrdtSyncLedger.open(createTempDataDir(t, 'compact'), {
    nodeId: 'nursery-hub',
    maxLogEntries: 3,
  });
  for (let i = 1; i <= 6; i += 1) {
    compactLedger.put('sleep_sessions', 'current-nap', { revision: i }, baseMs + i * 1_000);
  }
  compactLedger.put('sleep_sessions', 'other-nap', { revision: 1 }, baseMs + 7_000);
  assert.equal(compactLedger.getSummary().totalOperations, 3);
  assert.deepEqual(compactLedger.get('sleep_sessions', 'current-nap'), { revision: 6 });
  assert.deepEqual(compactLedger.get('sleep_sessions', 'other-nap'), { revision: 1 });
});

test('Validation guards reject invalid collections, prototype-pollution keys, and malformed delta packets', (t) => {
  const ledger = CrdtSyncLedger.open(createTempDataDir(t, 'validation'), { nodeId: 'mom-iphone' });

  assert.throws(() => ledger.put('invalid_collection' as 'care_log', 'k1', { ok: true }));
  assert.throws(() => ledger.put('care_log', '__proto__', { ok: true }));
  assert.throws(() => ledger.put('care_log', 'k1', undefined));
  assert.throws(() => ledger.getDeltaSince({ constructor: 1 } as Record<string, number>));
  assert.throws(() =>
    ledger.mergeDelta({
      fromNodeId: 'dad-mac',
      sentAt: 'not-a-timestamp',
      clock: {},
      operations: [],
    }),
  );
  assert.throws(() =>
    ledger.mergeDelta({
      fromNodeId: 'dad-mac',
      sentAt: new Date().toISOString(),
      clock: { 'dad-mac': -1 },
      operations: [],
    }),
  );
});
