import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, stat, symlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { CameraSnapshot } from '@cunea/shared';
import { MAX_SNAPSHOT_BYTES, SnapshotStore, snapshotDisposition } from '../src/snapshots.ts';

const poster = new URL('../../../fixtures/poster.jpg', import.meta.url);
const jpeg = await readFile(poster);
const camera = { id: 'crib', name: 'Nursery / East' };
const date = new Date('2026-12-09T19:03:05.123Z');

async function scratch(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'cunea-snapshots-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('persists a private JPEG and its dimensions, lists newest first, and deletes the pair', async (t) => {
  const directory = join(await scratch(t), 'snapshots');
  const store = new SnapshotStore(directory);
  assert.deepEqual(await store.list(), []);
  const first = await store.save(camera, jpeg, date);
  const second = await store.save(camera, jpeg, new Date(+date + 1000));
  assert.equal(first.cameraId, 'crib');
  assert.equal(first.cameraName, 'Nursery / East');
  assert.equal(first.capturedAt, date.toISOString());
  assert.equal(first.url, '/api/snapshots/' + first.id + '.jpg');
  assert.equal(first.width, 768);
  assert.equal(first.height, 512);
  assert.equal(first.bytes, jpeg.length);

  const path = join(directory, first.id);
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  assert.equal((await stat(path)).mode & 0o777, 0o700);
  assert.equal((await stat(join(path, 'metadata.json'))).mode & 0o777, 0o600);
  assert.equal((await stat(join(path, 'photo.jpg'))).mode & 0o777, 0o600);

  const reopened = new SnapshotStore(directory);
  assert.deepEqual(await reopened.list(), [second, first]);
  assert.deepEqual(await reopened.read(first.id), { photo: first, jpeg });
  assert.equal(snapshotDisposition(first, false), 'inline');
  assert.equal(snapshotDisposition(first, true),
    'attachment; filename="cunea-nursery-east-2026-12-09T19-03-05-123Z.jpg"');
  assert.equal(await reopened.delete(first.id), true);
  assert.equal(await reopened.delete(first.id), false);
  assert.equal(await reopened.read(first.id), undefined);
  assert.deepEqual(await readdir(directory), [second.id]);
});

test('rejects invalid or oversized JPEGs and traversal before touching a photo', async (t) => {
  const directory = join(await scratch(t), 'snapshots');
  const store = new SnapshotStore(directory);
  for (const invalid of [Buffer.from('not a JPEG'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]), jpeg.subarray(0, -2)]) {
    await assert.rejects(store.save(camera, invalid), { status: 400 });
  }
  await assert.rejects(store.save(camera, Buffer.alloc(MAX_SNAPSHOT_BYTES + 1)), { status: 413 });

  const photo = await store.save(camera, jpeg, date);
  for (const id of ['../' + photo.id, '%2e%2e%2f' + photo.id, '/' + photo.id, photo.id + '\n', photo.id + '.jpg']) {
    assert.throws(() => store.read(id), { status: 404 });
    assert.throws(() => store.delete(id), { status: 404 });
  }
  const symlinkId = '00000000-0000-0000-0000-000000000001';
  await symlink(join(directory, photo.id), join(directory, symlinkId), 'dir');
  assert.equal(await store.read(symlinkId), undefined);
  assert.equal(await store.delete(symlinkId), false);
  assert.deepEqual(await store.list(), [photo]);
});

test('caps stored history across concurrent captures', async (t) => {
  const directory = join(await scratch(t), 'snapshots');
  const store = new SnapshotStore(directory, 2);
  const [first, second, third] = await Promise.all([0, 1, 2].map((offset) =>
    store.save(camera, jpeg, new Date(+date + offset))));
  assert.deepEqual(await store.list(), [third, second]);
  assert.equal(await store.read(first.id), undefined);
  assert.deepEqual((await readdir(directory)).sort(), [second.id, third.id].sort());
});

test('the local API saves upload and fallback photos and serves attachment downloads', { timeout: 10_000 }, async (t) => {
  const directory = await scratch(t);
  const reservation = createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const address = reservation.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  await new Promise<void>((resolve) => reservation.close(() => resolve()));

  const entry = new URL('../src/server.ts', import.meta.url).href;
  const replacements = {
    'node:os': 'export const homedir = () => ' + JSON.stringify(directory),
    'node:fs/promises': 'export { readFile } from "node:fs/promises"; export const stat = async () => ({});',
    './rtsp-probe.ts': 'export const verifyCameraStream = async () => "rtsp://192.168.1.25/ch0"; export const relayRtspTls = () => {};',
    './go2rtc.ts': 'export const startGo2rtc = async () => undefined;',
    './session.ts': `
      import { readFileSync } from 'node:fs';
      const jpeg = readFileSync(new URL(${JSON.stringify(poster.href)}));
      export const quietAudio = {};
      export class MonitorSession {
        snapshot() { return { input: 'rtsp', status: 'online' }; }
        liveFrame() { return jpeg; }
        dispose() {}
      }
    `,
  };
  const isolatedHome = ['server.ts', 'snapshots.ts', 'tls-pin.ts'].map((name) => new URL('../src/' + name, import.meta.url).href);
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { registerHooks } from 'node:module';
    const entry = ${JSON.stringify(entry)};
    const replacements = ${JSON.stringify(replacements)};
    const isolatedHome = ${JSON.stringify(isolatedHome)};
    registerHooks({ resolve(specifier, context, next) {
      if ((context.parentURL === entry && Object.hasOwn(replacements, specifier)) ||
          (specifier === 'node:os' && isolatedHome.includes(context.parentURL))) {
        return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(replacements[specifier]) };
      }
      return next(specifier, context);
    } });
    await import(entry);
  `], { env: { PORT: String(port), ALERT_MAC_ENABLED: 'false' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = once(child, 'close');
  t.after(async () => { child.kill(); await closed; });
  const origin = 'http://127.0.0.1:' + port;
  let errors = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { errors += chunk; });
  await new Promise<void>((resolve, reject) => {
    let output = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      output += chunk;
      if (output.includes(origin)) resolve();
    });
    child.once('error', reject);
    child.once('exit', () => reject(new Error(errors)));
  });

  const post = (path: string, body: object) => fetch(origin + path, {
    method: 'POST', headers: { 'X-Cunea-Client': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const device = await post('/api/camera/devices', {
    profile: { name: camera.name, host: '192.168.1.25', scheme: 'http' }, credentials: {},
  });
  assert.equal(device.status, 201);
  const { id: cameraId } = await device.json();
  const upload = (body: Blob, headers?: HeadersInit, query = '?cameraId=' + cameraId) => fetch(
    origin + '/api/snapshots' + query,
    { method: 'POST', headers: { 'X-Cunea-Client': '1', ...headers }, body },
  );
  assert.equal((await upload(new Blob(['bad'], { type: 'image/jpeg' }))).status, 400);
  assert.equal((await upload(new Blob([new Uint8Array(MAX_SNAPSHOT_BYTES + 1)], { type: 'image/jpeg' }))).status, 413);
  const photoBody = new Blob([Uint8Array.from(jpeg)], { type: 'image/jpeg' });
  assert.equal((await upload(photoBody, { Origin: 'https://outside.example' })).status, 403);
  assert.equal((await upload(photoBody, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  const result = await upload(photoBody);
  assert.equal(result.status, 201);
  const photo: CameraSnapshot = await result.json();
  assert.equal(photo.cameraId, cameraId);
  assert.equal(result.headers.get('Location'), photo.url);
  const fallback = await post('/api/snapshots', { cameraId });
  assert.equal(fallback.status, 201);
  const newest: CameraSnapshot = await fallback.json();
  assert.notEqual(newest.id, photo.id);
  assert.deepEqual(await (await fetch(origin + '/api/snapshots')).json(), { snapshots: [newest, photo] });

  const inline = await fetch(origin + photo.url);
  assert.equal(inline.headers.get('Content-Disposition'), 'inline');
  assert.equal(inline.headers.get('Cross-Origin-Resource-Policy'), 'same-origin');
  assert.equal(inline.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(inline.headers.get('Cache-Control'), 'no-store');
  const download = await fetch(origin + photo.url + '?download=1');
  assert.equal(download.headers.get('Content-Type'), 'image/jpeg');
  assert.equal(download.headers.get('Content-Disposition'), snapshotDisposition(photo, true));
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), jpeg);
  const path = origin + '/api/snapshots/' + photo.id;
  assert.equal((await fetch(path, { method: 'DELETE' })).status, 403);
  assert.equal((await fetch(path, { method: 'DELETE', headers: { 'X-Cunea-Client': '1' } })).status, 204);
  assert.equal((await fetch(origin + photo.url)).status, 404);
  assert.equal((await fetch(origin + '/api/snapshots/%2e%2e%2fcameras.json.jpg')).status, 404);
});
