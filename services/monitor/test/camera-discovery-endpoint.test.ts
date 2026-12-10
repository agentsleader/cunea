import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import type { IncomingHttpHeaders, OutgoingHttpHeaders } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { CameraDiscoveryResult } from '@cunea/shared';

async function localPort() {
  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const address = socket.address();
  assert(address && typeof address === 'object');
  await new Promise<void>((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
  return address.port;
}

test('camera discovery is local, opt-in for ONVIF, and coalesces or serializes overlapping requests',
  { timeout: 10_000 }, async (t) => {
    const port = await localPort();
    const home = await mkdtemp(join(tmpdir(), 'cunea-discovery-test-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    await mkdir(join(home, '.cunea'));
    await writeFile(join(home, '.cunea', 'cameras.json'), JSON.stringify({
      version: 1, devices: [{
        id: 'ef035656-02ff-46e4-81c0-b424554d05b5',
        name: 'Saved', host: 'CAM.LOCAL.', scheme: 'http',
      }],
    }));

    // Run the real HTTP server and registry with an isolated home and deterministic discovery input.
    const entry = new URL('../src/server.ts', import.meta.url).href;
    const discover = new URL('../src/discover.ts', import.meta.url).href;
    const replacements: Record<string, string> = {
      'node:os': 'export const homedir = () => ' + JSON.stringify(home) + ';',
      './discover.ts': [
        'import { setTimeout as delay } from "node:timers/promises";',
        'import { mergeDiscovery } from ' + JSON.stringify(discover) + ';',
        'let active = false;',
        'export async function discoverCameras({ includeOnvif, existingHosts }) {',
        '  if (active) throw new Error("Overlapping scans");',
        '  active = true;',
        '  process.send({ includeOnvif, existingHosts });',
        '  await delay(200);',
        '  active = false;',
        '  const name = ["_thingino", "_tcp", "local"];',
        '  const instance = ["Nursery", ...name];',
        '  const cameras = mergeDiscovery([',
        '    { type: 12, name, target: instance },',
        '    { type: 33, name: instance, target: ["cam", "local"], port: 80 },',
        '  ], includeOnvif ? [{ endpoints: [{ host: "192.168.1.50", scheme: "http", port: 80 }] }] : [], existingHosts);',
        '  return { cameras, scanned: { mdns: true, onvif: includeOnvif }, durationMs: 200 };',
        '}',
      ].join('\n'),
    };
    const bootstrap = [
      'import { registerHooks } from "node:module";',
      'const entry = ' + JSON.stringify(entry) + ';',
      'const replacements = ' + JSON.stringify(replacements) + ';',
      'registerHooks({ resolve(specifier, context, next) {',
      '  if (context.parentURL === entry && Object.hasOwn(replacements, specifier)) {',
      '    return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(replacements[specifier]) };',
      '  }',
      '  return next(specifier, context);',
      '} });',
      'await import(entry);',
    ].join('\n');
    const child = spawn(process.execPath, ['--input-type=module', '-e', bootstrap], {
      env: { PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    const closed = once(child, 'close');
    t.after(async () => { child.kill(); await closed; });
    const { stdout, stderr } = child;
    assert(stdout && stderr);
    const scans: unknown[] = [];
    child.on('message', (scan) => scans.push(scan));
    let errors = '';
    stderr.on('data', (chunk) => { errors += String(chunk); });
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', () => reject(new Error('Test monitor exited: ' + errors)));
      let output = '';
      stdout.on('data', (chunk) => {
        output += String(chunk);
        if (output.includes('Cunea monitor is available')) resolve();
      });
    });

    function call(path = '', headers: OutgoingHttpHeaders = {}, method = 'GET') {
      return new Promise<{ status?: number; headers: IncomingHttpHeaders; body: CameraDiscoveryResult }>((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port, path: '/api/camera/discover' + path, method, headers }, (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => { body += chunk; });
          res.once('error', reject);
          res.once('end', () => {
            try { resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(body) }); }
            catch (error) { reject(error); }
          });
        });
        req.once('error', reject);
        req.end();
      });
    }

    assert.equal((await call('', { Origin: 'https://outside.example' })).status, 403);
    assert.equal((await call('', { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
    assert.equal((await call('', { Host: 'outside.example:' + port })).status, 403);
    const wrongMethod = await call('', { 'X-Cunea-Client': '1' }, 'POST');
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.headers.allow, 'GET');
    assert.deepEqual(scans, []);

    const sameOrigin = { Origin: 'http://127.0.0.1:' + port, 'Sec-Fetch-Site': 'same-origin' };
    const [plain, disabled, optedIn, alternate] = await Promise.all([
      call('', sameOrigin), call('?onvif=false'), call('?onvif=1'), call('?onvif=true'),
    ]);
    for (const response of [plain, disabled, optedIn, alternate]) assert.equal(response.status, 200);
    assert.equal(plain.headers['cross-origin-resource-policy'], 'same-origin');
    assert.equal(plain.headers['cache-control'], 'no-store');
    assert.deepEqual(plain.body.scanned, { mdns: true, onvif: false });
    assert.deepEqual(disabled.body, plain.body);
    assert.deepEqual(optedIn.body.scanned, { mdns: true, onvif: true });
    assert.deepEqual(alternate.body, optedIn.body);
    assert.deepEqual(plain.body.cameras.map(({ host, alreadyAdded }) => [host, alreadyAdded]), [['cam.local', true]]);
    assert.deepEqual(optedIn.body.cameras.map(({ host, alreadyAdded }) => [host, alreadyAdded]), [
      ['cam.local', true], ['192.168.1.50', false],
    ]);
    assert.equal(scans.length, 2);
    assert(scans.some((scan) => JSON.stringify(scan) === '{"includeOnvif":false,"existingHosts":["cam.local"]}'));
    assert(scans.some((scan) => JSON.stringify(scan) === '{"includeOnvif":true,"existingHosts":["cam.local"]}'));
    assert.deepEqual((await call()).body.scanned, { mdns: true, onvif: false });
    assert.equal(scans.length, 3);
  });
