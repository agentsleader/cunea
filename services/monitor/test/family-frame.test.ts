import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import {
  FAMILY_FRAME_STORE_FILENAME,
  FamilyFrameStore,
  MAX_FAMILY_FRAME_MEDIA_BYTES,
  openFrameDelivery,
} from '../src/family-frame.ts';
import { openTransportEnvelope } from '../src/remote-transport.ts';

function createTempDataDir(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'cunea-family-frame-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, 'private');
}

function generateFrameKeyPair() {
  const pair = generateKeyPairSync('x25519');
  const spki = pair.publicKey.export({ format: 'der', type: 'spki' });
  const rawPublicKey = spki.subarray(12).toString('base64url');
  return {
    publicKey: pair.publicKey,
    privateKey: pair.privateKey,
    x25519PublicKey: rawPublicKey,
  };
}

test('FamilyFrameStore pairs frames with 0700/0600 private persistence, autoSync toggle, and revocation', (t) => {
  const dataDir = createTempDataDir(t);
  let clockMs = Date.UTC(2026, 2, 10, 9, 0, 0);
  const store = new FamilyFrameStore({ dataDir, now: () => clockMs });

  const frameAKeys = generateFrameKeyPair();
  const frameBKeys = generateFrameKeyPair();

  const frameA = store.pairFrame({
    label: "Grandma's Living-Room Frame",
    x25519PublicKey: frameAKeys.x25519PublicKey,
  });
  clockMs += 1_000;
  const frameB = store.pairFrame({
    label: "Grandpa's Kitchen Frame",
    x25519PublicKey: frameBKeys.x25519PublicKey,
    autoSyncDaily: false,
  });

  assert.equal(frameA.autoSyncDaily, true);
  assert.equal(frameB.autoSyncDaily, false);
  assert.equal(frameA.lastSyncedAt, null);
  assert.equal(frameA.itemCount, 0);

  // Duplicate X25519 public key must be rejected.
  assert.throws(() =>
    store.pairFrame({
      label: 'Duplicate Key Frame',
      x25519PublicKey: frameAKeys.x25519PublicKey,
    }),
  );

  // Invalid or low-order keys must be rejected.
  assert.throws(() =>
    store.pairFrame({
      label: 'Bad Key',
      x25519PublicKey: 'not-a-valid-key',
    }),
  );
  assert.throws(() =>
    store.pairFrame({
      label: 'Zero Key',
      x25519PublicKey: Buffer.alloc(32, 0).toString('base64url'),
    }),
  );

  // Verify 0700 directory and 0600 store file permissions.
  const storePath = join(dataDir, FAMILY_FRAME_STORE_FILENAME);
  assert.equal(statSync(dataDir).mode & 0o777, 0o700);
  assert.equal(statSync(storePath).mode & 0o777, 0o600);

  // Toggle autoSync and reload from disk into a fresh store instance.
  const updatedB = store.setAutoSync(frameB.id, true);
  assert.equal(updatedB.autoSyncDaily, true);

  const reloaded = new FamilyFrameStore({ dataDir });
  assert.equal(reloaded.listFrames().length, 2);
  assert.equal(reloaded.getFrame(frameB.id)?.autoSyncDaily, true);

  // Revoke Frame B and verify persistence + sealing rejection.
  assert.equal(reloaded.revokeFrame(frameB.id), true);
  assert.equal(reloaded.revokeFrame(frameB.id), false);
  assert.equal(reloaded.listFrames().length, 1);

  const afterRevoke = new FamilyFrameStore({ dataDir });
  assert.equal(afterRevoke.listFrames().length, 1);
  assert.equal(afterRevoke.getFrame(frameB.id), undefined);

  assert.throws(
    () =>
      afterRevoke.sealMediaForFrames({
        itemId: 'photo-revoked-check',
        kind: 'photo',
        caption: 'Should not seal for revoked frame',
        mimeType: 'image/jpeg',
        bytes: Buffer.from('synthetic-jpeg-bytes'),
        targetFrameIds: [frameB.id],
        approvedBy: 'parent-1',
      }),
    /revoked|not paired/i,
  );
});

test('FamilyFrameStore E2EE seals per frame: Frame A opens A, Frame B cannot open A, zero plaintext leaks', (t) => {
  const dataDir = createTempDataDir(t);
  const store = new FamilyFrameStore({
    dataDir,
    now: () => Date.UTC(2026, 2, 11, 8, 30, 0),
  });

  const frameAKeys = generateFrameKeyPair();
  const frameBKeys = generateFrameKeyPair();

  const frameA = store.pairFrame({
    label: "Grandma's Living-Room iPad",
    x25519PublicKey: frameAKeys.x25519PublicKey,
  });
  const frameB = store.pairFrame({
    label: 'Auntie Kitchen Pi Frame',
    x25519PublicKey: frameBKeys.x25519PublicKey,
  });

  const secretCaption = 'Morning smile in the crib - secret-caption-marker-98765';
  const rawPhotoBytes = Buffer.concat([
    Buffer.from('SYNTHETIC-PHOTO-HEADER-UNIQUE-BYTES-424242:', 'utf8'),
    randomBytes(256),
  ]);

  const deliveries = store.sealMediaForFrames({
    itemId: 'morning-reel-2026-03-11',
    kind: 'reel',
    caption: secretCaption,
    mimeType: 'video/mp4',
    bytes: rawPhotoBytes,
    approvedBy: 'parent-alex',
  });

  assert.equal(deliveries.length, 2);
  const deliveryA = deliveries.find((d) => d.frameId === frameA.id);
  const deliveryB = deliveries.find((d) => d.frameId === frameB.id);
  assert.ok(deliveryA);
  assert.ok(deliveryB);
  assert.notEqual(deliveryA.deliveryId, deliveryB.deliveryId);
  assert.notEqual(deliveryA.envelope.epk, deliveryB.envelope.epk);
  assert.notEqual(deliveryA.envelope.ct, deliveryB.envelope.ct);

  // 1. Frame A opens its delivery both directly via openTransportEnvelope and via openFrameDelivery.
  const rawOpenedA = JSON.parse(
    openTransportEnvelope(deliveryA.envelope, frameAKeys.privateKey).toString('utf8'),
  ) as {
    itemId: string;
    kind: string;
    caption: string;
    mimeType: string;
    dataBase64: string;
    createdAt: string;
  };
  assert.equal(rawOpenedA.itemId, 'morning-reel-2026-03-11');
  assert.equal(rawOpenedA.kind, 'reel');
  assert.equal(rawOpenedA.caption, secretCaption);
  assert.equal(rawOpenedA.mimeType, 'video/mp4');
  assert.deepEqual(Buffer.from(rawOpenedA.dataBase64, 'base64'), rawPhotoBytes);

  const openedA = openFrameDelivery(deliveryA, frameAKeys.privateKey);
  assert.deepEqual(Buffer.from(openedA.dataBase64, 'base64'), rawPhotoBytes);

  // 2. Frame B opens Frame B's own delivery.
  const openedB = openFrameDelivery(deliveryB, frameBKeys.privateKey);
  assert.equal(openedB.caption, secretCaption);
  assert.deepEqual(Buffer.from(openedB.dataBase64, 'base64'), rawPhotoBytes);

  // 3. Frame B CANNOT open Frame A's delivery, and Frame A CANNOT open Frame B's delivery.
  assert.throws(() => openTransportEnvelope(deliveryA.envelope, frameBKeys.privateKey));
  assert.throws(() => openFrameDelivery(deliveryA, frameBKeys.privateKey));
  assert.throws(() => openTransportEnvelope(deliveryB.envelope, frameAKeys.privateKey));
  assert.throws(() => openFrameDelivery(deliveryB, frameAKeys.privateKey));

  // 4. Zero plaintext bytes appear in either envelope.
  const envelopeASerialized = JSON.stringify(deliveryA.envelope);
  const envelopeBSerialized = JSON.stringify(deliveryB.envelope);
  const rawBase64 = rawPhotoBytes.toString('base64');
  const rawHeaderBase64 = Buffer.from('SYNTHETIC-PHOTO-HEADER-UNIQUE-BYTES-424242:', 'utf8').toString('base64').slice(0, 24);

  for (const serialized of [envelopeASerialized, envelopeBSerialized]) {
    assert.equal(serialized.includes(secretCaption), false);
    assert.equal(serialized.includes('secret-caption-marker-98765'), false);
    assert.equal(serialized.includes('SYNTHETIC-PHOTO-HEADER-UNIQUE-BYTES-424242'), false);
    assert.equal(serialized.includes(rawBase64), false);
    assert.equal(serialized.includes(rawHeaderBase64), false);
    assert.equal(serialized.includes('morning-reel-2026-03-11'), false);
  }

  // 5. Persisted store metadata tracks item count & sync time, never persists raw media bytes.
  const storedRaw = readFileSync(store.storeFilePath, 'utf8');
  assert.equal(storedRaw.includes(rawBase64), false);
  assert.equal(storedRaw.includes('SYNTHETIC-PHOTO-HEADER-UNIQUE-BYTES-424242'), false);
  assert.equal(store.getFrame(frameA.id)?.itemCount, 1);
  assert.equal(store.getFrame(frameB.id)?.itemCount, 1);
  assert.equal(store.listSharedItems().length, 1);
  assert.deepEqual(store.listSharedItems()[0].frameIds, [frameA.id, frameB.id]);
});

test('FamilyFrameStore enforces 12 MiB media limit and respects autoSyncDaily filtering', (t) => {
  const dataDir = createTempDataDir(t);
  const store = new FamilyFrameStore({ dataDir });

  const frameA = store.pairFrame({
    label: 'Auto-Sync Frame',
    x25519PublicKey: generateFrameKeyPair().x25519PublicKey,
    autoSyncDaily: true,
  });
  const frameB = store.pairFrame({
    label: 'Manual-Only Frame',
    x25519PublicKey: generateFrameKeyPair().x25519PublicKey,
    autoSyncDaily: false,
  });

  // Omitting targetFrameIds only delivers to autoSyncDaily frames.
  const autoDeliveries = store.sealMediaForFrames({
    itemId: 'daily-photo-1',
    kind: 'photo',
    caption: 'Nap time',
    mimeType: 'image/jpeg',
    bytes: Buffer.from('synthetic-photo-payload'),
    approvedBy: 'parent-1',
  });
  assert.equal(autoDeliveries.length, 1);
  assert.equal(autoDeliveries[0].frameId, frameA.id);

  // Explicit targetFrameIds can target a manual-only frame.
  const manualDeliveries = store.sealMediaForFrames({
    itemId: 'manual-photo-2',
    kind: 'photo',
    caption: 'First steps',
    mimeType: 'image/png',
    bytes: Buffer.from('synthetic-png-payload'),
    targetFrameIds: [frameB.id],
    approvedBy: 'parent-1',
  });
  assert.equal(manualDeliveries.length, 1);
  assert.equal(manualDeliveries[0].frameId, frameB.id);

  // Reject empty media and media > 12 MiB.
  assert.throws(
    () =>
      store.sealMediaForFrames({
        itemId: 'empty-item',
        kind: 'photo',
        caption: 'Empty',
        mimeType: 'image/jpeg',
        bytes: new Uint8Array(0),
        approvedBy: 'parent-1',
      }),
    RangeError,
  );

  assert.throws(
    () =>
      store.sealMediaForFrames({
        itemId: 'oversized-reel',
        kind: 'reel',
        caption: 'Too large',
        mimeType: 'video/mp4',
        bytes: new Uint8Array(MAX_FAMILY_FRAME_MEDIA_BYTES + 1),
        approvedBy: 'parent-1',
      }),
    RangeError,
  );
});
