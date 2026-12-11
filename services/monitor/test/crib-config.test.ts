import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, rmdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { DEFAULT_NURSERY_CONFIG, NurseryConfigStore } from '../src/crib-config.ts';
import type { CustomWatchRule } from '../src/crib-config.ts';

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'cunea-crib-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, '.cunea', 'nursery-config.json');
  return { path, store: await NurseryConfigStore.open(path) };
}

const watchRule: CustomWatchRule = {
  id: 'climbs-out', text: 'Tell me if the toddler climbs out of the crib', enabled: true, cooldownMinutes: 5,
};

test('nursery config defaults, deep patches and per-camera values persist privately', async (t) => {
  const { path, store } = await fixture(t);
  assert.deepEqual(store.get('missing'), {
    cribRoi: null,
    parentAutoPause: { enabled: true, pauseMinutes: 5 },
    stirringGrace: { enabled: true, graceSeconds: 90 },
    autoSoothe: { enabled: false, sound: 'shush', durationSeconds: 60 },
    gesturesEnabled: false,
    breathingEnabled: false,
    customRules: [],
  });

  const roi = { x: 0.2, y: 0.25, w: 0.5, h: 0.75 };
  const initial = store.update('crib', { cribRoi: roi, parentAutoPause: { pauseMinutes: 8 }, customRules: [watchRule] });
  const update = store.update('crib', {
    parentAutoPause: { enabled: false }, stirringGrace: { graceSeconds: 120 },
    autoSoothe: { enabled: true, sound: 'lullaby' }, gesturesEnabled: true,
  });
  await Promise.all([initial, update, store.update('other', { stirringGrace: { enabled: false } })]);
  const expected = {
    cribRoi: roi,
    parentAutoPause: { enabled: false, pauseMinutes: 8 },
    stirringGrace: { enabled: true, graceSeconds: 120 },
    autoSoothe: { enabled: true, sound: 'lullaby', durationSeconds: 60 },
    gesturesEnabled: true,
    breathingEnabled: false,
    customRules: [watchRule],
  };
  assert.deepEqual(store.get('crib'), expected);
  const saved = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(saved.version, 1);
  assert.deepEqual(saved.cameras.crib, expected);
  assert.deepEqual(await readdir(dirname(path)), ['nursery-config.json']);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await stat(dirname(path))).mode & 0o777, 0o700);

  await chmod(path, 0o644);
  await chmod(dirname(path), 0o755);
  const reopened = await NurseryConfigStore.open(path);
  assert.deepEqual(reopened.get('crib'), expected);
  assert.deepEqual(reopened.get('other').stirringGrace, { enabled: false, graceSeconds: 90 });
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await stat(dirname(path))).mode & 0o777, 0o700);

  const copy = store.get('crib');
  copy.cribRoi!.x = 0;
  copy.customRules[0].text = 'Changed elsewhere';
  const defaults = store.get('missing');
  defaults.autoSoothe.sound = 'white_noise';
  assert.deepEqual(store.get('crib'), expected);
  assert.deepEqual(store.get('missing'), DEFAULT_NURSERY_CONFIG);
});

test('crib ROI accepts normalized edges and rejects out-of-frame or undersized boxes', async (t) => {
  const { path, store } = await fixture(t);
  const roi = { x: 0.9, y: 0, w: 0.1, h: 1 };
  await store.update('crib', { cribRoi: roi });
  const saved = await readFile(path, 'utf8');
  for (const invalid of [
    { ...roi, x: -0.01 }, { ...roi, y: -0.01 }, { ...roi, x: 1 }, { ...roi, y: 0.01 },
    { ...roi, w: 0.099 }, { ...roi, h: 0.05 }, { ...roi, w: Infinity }, { ...roi, y: NaN },
    { ...roi, x: '0.9' }, { x: 0, y: 0, w: 1 }, [],
  ]) {
    await assert.rejects(store.update('crib', { cribRoi: invalid }), /crib ROI/i);
  }
  assert.equal(await readFile(path, 'utf8'), saved);
  assert.deepEqual(store.get('crib').cribRoi, roi);
  assert.equal((await store.update('crib', { cribRoi: null })).cribRoi, null);
});

test('custom watch rules enforce their camera-local cap, IDs, text and settings', async (t) => {
  const { store } = await fixture(t);
  const five = Array.from({ length: 5 }, (_, i) => ({ ...watchRule, id: String(i), text: 'x'.repeat(160) }));
  await store.update('crib', { customRules: five });
  await store.update('other', { customRules: five });
  for (const invalid of [
    [...five, watchRule], [watchRule, watchRule], [{ ...watchRule, id: '' }], [{ ...watchRule, text: 'x'.repeat(161) }],
    [{ ...watchRule, text: '   ' }], [{ ...watchRule, text: 'a\nb' }], [{ ...watchRule, text: 'a\x00b' }],
    [{ ...watchRule, text: 'a\u0085b' }], [{ ...watchRule, enabled: 'yes' }], [{ ...watchRule, cooldownMinutes: -1 }],
    [{ ...watchRule, cooldownMinutes: Infinity }], [null], new Array(1), {},
  ]) {
    await assert.rejects(store.update('crib', { customRules: invalid }), /rule/i);
  }
  await assert.rejects(store.update('crib', { parentAutoPause: { pauseMinutes: -1 } }), /parent auto-pause/);
  await assert.rejects(store.update('crib', { stirringGrace: { enabled: 1 } }), /stirring grace/);
  await assert.rejects(store.update('crib', { autoSoothe: { sound: 'custom.mp3' } }), /auto-soothe/);
  await assert.rejects(store.update('crib', { gesturesEnabled: 'true' }), /gestures/);
  assert.deepEqual(store.get('crib').customRules, five);
  assert.deepEqual((await store.update('crib', { customRules: [] })).customRules, []);
  assert.deepEqual(store.get('other').customRules, five);
});

test('removing a camera resets its defaults and leaves other cameras persisted', async (t) => {
  const { path, store } = await fixture(t);
  await store.update('crib', { customRules: [watchRule] });
  await store.update('__proto__', { gesturesEnabled: true });
  await store.remove('crib');
  await store.remove('missing');
  assert.deepEqual(store.get('crib'), DEFAULT_NURSERY_CONFIG);
  const reopened = await NurseryConfigStore.open(path);
  assert.deepEqual(reopened.get('crib'), DEFAULT_NURSERY_CONFIG);
  assert.equal(reopened.get('__proto__').gesturesEnabled, true);
  assert.deepEqual(Object.keys(JSON.parse(await readFile(path, 'utf8')).cameras), ['__proto__']);
});

test('a failed atomic save preserves the last config and allows a later update', async (t) => {
  const { path, store } = await fixture(t);
  const original = await store.update('crib', { parentAutoPause: { pauseMinutes: 10 } });
  const backup = path + '.backup';
  await rename(path, backup);
  await mkdir(path);
  await assert.rejects(store.update('crib', { gesturesEnabled: true }));
  assert.deepEqual(store.get('crib'), original);
  assert.deepEqual((await readdir(dirname(path))).sort(), ['nursery-config.json', 'nursery-config.json.backup']);

  await rmdir(path);
  await rename(backup, path);
  const next = await store.update('crib', { autoSoothe: { enabled: true } });
  assert.equal(next.gesturesEnabled, false);
  assert.equal(next.parentAutoPause.pauseMinutes, 10);
  assert.deepEqual((await NurseryConfigStore.open(path)).get('crib'), next);
});
