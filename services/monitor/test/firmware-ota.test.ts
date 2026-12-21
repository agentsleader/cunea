import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingHttpHeaders, RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import {
  FirmwareOtaManager,
  checkLatestFirmwareRelease,
  compareSemver,
  fetchCameraOtaInfo,
  parseSha256File,
  pushCameraOtaUpdate,
  validateReleaseAssetUrl,
  verifyFirmwareImage,
} from '../src/firmware-ota.ts';
import type { FirmwareOtaPhase } from '../src/firmware-ota.ts';
import {
  PQ_SIG_ALGORITHM,
  generateHybridPqKeypair,
  signFirmwareBuffer,
} from '../src/firmware-pqc.ts';

const BOARD_OS04 = 'wyze_cam4_t41nq_os04d10_atbm6062s';
const BOARD_GC46 = 'wyze_cam4_t41nq_gc4653_atbm6062s';
const TEST_CAMERA_KEY = 'a1b2c3d4'.repeat(8);

function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function makeSyntheticFirmware(sizeBytes: number, seed = 0x5a): Uint8Array {
  const bytes = new Uint8Array(sizeBytes);
  for (let i = 0; i < sizeBytes; i += 1) {
    bytes[i] = (seed + i * 31) & 0xff;
  }
  return bytes;
}

function flipBase64Bit(b64: string, byteIndex = 0, bitMask = 0x01): string {
  const buf = Buffer.from(b64, 'base64');
  buf[byteIndex] ^= bitMask;
  return buf.toString('base64');
}

async function startHttpServer(
  t: TestContext,
  handler: RequestListener,
): Promise<{ origin: string }> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const addr = server.address() as AddressInfo;
  return { origin: `http://127.0.0.1:${addr.port}` };
}

test('compareSemver handles leading v, patch/minor/major, pre-releases, and build metadata', () => {
  assert.equal(compareSemver('v0.7.1', '0.7.0'), 1);
  assert.equal(compareSemver('0.7.0', 'v0.7.1'), -1);
  assert.equal(compareSemver('v0.7.0', '0.7.0'), 0);
  assert.equal(compareSemver('V1.2.3', '1.2.3'), 0);
  assert.equal(compareSemver('1.0.0', '0.99.99'), 1);
  assert.equal(compareSemver('0.10.0', '0.2.0'), 1);
  assert.equal(compareSemver('0.7', '0.7.0'), 0);

  // Pre-release precedence per SemVer 2.0.0
  assert.equal(compareSemver('0.7.1-rc.1', '0.7.1'), -1);
  assert.equal(compareSemver('0.7.1', '0.7.1-rc.1'), 1);
  assert.equal(compareSemver('0.7.1-alpha.1', '0.7.1-beta.1'), -1);
  assert.equal(compareSemver('0.7.1-rc.2', '0.7.1-rc.10'), -1);
  assert.equal(compareSemver('0.7.1-alpha', '0.7.1-alpha.1'), -1);
  assert.equal(compareSemver('0.7.1-1', '0.7.1-alpha'), -1);
  assert.equal(compareSemver('v0.7.1-rc.1', '0.7.1-rc.1'), 0);

  // Build metadata does not affect precedence
  assert.equal(compareSemver('0.7.1+build.1', '0.7.1+build.2'), 0);

  assert.throws(() => compareSemver('not-a-version', '0.7.0'), /Invalid semantic version/);
  assert.throws(() => compareSemver('0.7.0', '0.7.0-alpha..1'), /Invalid pre-release/);
});

test('parseSha256File parses sha256sum outputs and rejects malformed or mismatched entries', () => {
  const hashA = 'a'.repeat(64);
  const hashB = 'B'.repeat(64);

  assert.equal(parseSha256File(`${hashA}  cunea-slim-${BOARD_OS04}.bin\n`), hashA);
  assert.equal(
    parseSha256File(`${hashB} *./out/cunea-slim-${BOARD_OS04}.bin\n`, `cunea-slim-${BOARD_OS04}.bin`),
    hashB.toLowerCase(),
  );
  assert.equal(parseSha256File(`${hashA}\n`, `cunea-slim-${BOARD_OS04}.bin`), hashA);

  const multiLine = [
    '# release checksums',
    `${hashA}  cunea-slim-${BOARD_OS04}.bin`,
    `${hashB}  cunea-slim-${BOARD_GC46}.bin`,
  ].join('\n');
  assert.equal(parseSha256File(multiLine, `cunea-slim-${BOARD_OS04}.bin`), hashA);
  assert.equal(parseSha256File(multiLine, `cunea-slim-${BOARD_GC46}.bin`), hashB.toLowerCase());

  assert.throws(() => parseSha256File(multiLine), /Multiple SHA-256 entries/);
  assert.throws(() => parseSha256File(multiLine, 'cunea-slim-unknown.bin'), /was not found/);
  assert.throws(
    () => parseSha256File(`${hashA}  other.bin`, `cunea-slim-${BOARD_OS04}.bin`),
    /was not found/,
  );
  assert.throws(() => parseSha256File(''), /empty/i);
  assert.throws(() => parseSha256File('abc123  file.bin'), /Invalid SHA-256/);
  assert.throws(() => parseSha256File(`${'g'.repeat(64)}  file.bin`), /Invalid SHA-256/);
});

test('validateReleaseAssetUrl enforces HTTPS, allows loopback HTTP for tests, and blocks SSRF & credentials', () => {
  assert.equal(
    validateReleaseAssetUrl('https://api.github.com/repos/agentsleader/cunea/releases'),
    'https://api.github.com/repos/agentsleader/cunea/releases',
  );
  assert.equal(
    validateReleaseAssetUrl('https://github.com/agentsleader/cunea/releases/download/v0.7.1/cunea-slim-board.bin'),
    'https://github.com/agentsleader/cunea/releases/download/v0.7.1/cunea-slim-board.bin',
  );
  assert.equal(
    validateReleaseAssetUrl('http://127.0.0.1:43210/repos/agentsleader/cunea/releases'),
    'http://127.0.0.1:43210/repos/agentsleader/cunea/releases',
  );
  assert.equal(
    validateReleaseAssetUrl('http://[::1]:43210/asset.bin'),
    'http://[::1]:43210/asset.bin',
  );

  // Protocol downgrade / unsupported schemes
  assert.throws(() => validateReleaseAssetUrl('http://github.com/agentsleader/cunea/releases'), /https:\/\//);
  assert.throws(() => validateReleaseAssetUrl('http://localhost:8080/asset.bin'), /https:\/\//);
  assert.throws(() => validateReleaseAssetUrl('http://127.0.0.2:8080/asset.bin'), /https:\/\//);
  assert.throws(() => validateReleaseAssetUrl('file:///etc/passwd'), /Unsupported/);
  assert.throws(() => validateReleaseAssetUrl('ftp://github.com/asset.bin'), /Unsupported/);

  // Embedded credentials
  const credUrl = ['https://', 'alice', ':', 'demo', '@github.com/asset.bin'].join('');
  assert.throws(() => validateReleaseAssetUrl(credUrl), /embedded credentials/i);
  assert.throws(() => validateReleaseAssetUrl('https://alice@github.com/asset.bin'), /embedded credentials/i);

  // Private, link-local, CGNAT, and cloud metadata IPs
  const metadataIpv4 = [169, 254, 169, 254].join('.');
  const linkLocalIpv6 = ['fe80', '', '1'].join(':');
  const ulaIpv6 = ['fd00', '', '1'].join(':');
  const v4MappedMetadata = `::ffff:${metadataIpv4}`;
  const metadataHost = ['metadata', 'google', 'internal'].join('.');

  for (const blocked of [
    'https://10.0.0.1/fw.bin',
    'https://100.64.0.1/fw.bin',
    'https://172.16.0.1/fw.bin',
    'https://192.168.1.1/fw.bin',
    'https://169.254.1.1/fw.bin',
    `https://${metadataIpv4}/latest/meta-data/`,
    `https://[${linkLocalIpv6}]/fw.bin`,
    `https://[${ulaIpv6}]/fw.bin`,
    `https://[${v4MappedMetadata}]/fw.bin`,
    'https://0.0.0.0/fw.bin',
    'https://[::]/fw.bin',
    `https://${metadataHost}/computeMetadata/v1/`,
    'https://metadata.goog/computeMetadata/v1/',
    'https://camera.local/fw.bin',
    'https://localhost/fw.bin',
    'https://intranet/fw.bin',
  ]) {
    assert.throws(() => validateReleaseAssetUrl(blocked), `Expected SSRF block for ${blocked}`);
  }
});

test('verifyFirmwareImage enforces size bounds, board match, and SHA-256 integrity', () => {
  const bytes = makeSyntheticFirmware(4096, 0x33);
  const digest = sha256Hex(bytes);
  const assetName = `cunea-slim-${BOARD_OS04}.bin`;

  // Valid with custom bounds
  const ok = verifyFirmwareImage(bytes, digest, BOARD_OS04, assetName, {
    minBytes: 1024,
    maxBytes: 8192,
  });
  assert.deepEqual(ok, { sha256: digest, bytes: 4096 });

  // Default lower bound (1 MiB) rejects tiny images
  assert.throws(
    () => verifyFirmwareImage(bytes, digest, BOARD_OS04, assetName),
    /too small/i,
  );

  // Upper bound rejects oversized images
  assert.throws(
    () => verifyFirmwareImage(bytes, digest, BOARD_OS04, assetName, { minBytes: 512, maxBytes: 2048 }),
    /too large/i,
  );

  // Tampered single byte rejected
  const tampered = new Uint8Array(bytes);
  tampered[123] ^= 0x01;
  assert.throws(
    () => verifyFirmwareImage(tampered, digest, BOARD_OS04, assetName, { minBytes: 1024, maxBytes: 8192 }),
    /SHA-256 mismatch/i,
  );

  // Board mismatch and traversal rejected
  assert.throws(
    () =>
      verifyFirmwareImage(bytes, digest, BOARD_OS04, `cunea-slim-${BOARD_GC46}.bin`, {
        minBytes: 1024,
        maxBytes: 8192,
      }),
    /does not match expected board/i,
  );
  assert.throws(
    () =>
      verifyFirmwareImage(bytes, digest, BOARD_OS04, `cunea-slim-${BOARD_OS04}_extra.bin`, {
        minBytes: 1024,
        maxBytes: 8192,
      }),
    /does not match expected board/i,
  );
  assert.throws(
    () =>
      verifyFirmwareImage(bytes, digest, BOARD_OS04, `../cunea-slim-${BOARD_OS04}.bin`, {
        minBytes: 1024,
        maxBytes: 8192,
      }),
    /Invalid firmware asset name/i,
  );
});

test('PQ-signed OTA happy path verifies Ed25519 + ML-DSA-65 and forwards PQ headers to cunea-ota.cgi', async (t) => {
  const { privateBundle, publicTrustStore } = generateHybridPqKeypair('cunea-test-root-v1');
  const firmwareBytes = makeSyntheticFirmware(8192, 0x77);
  const firmwareSha = sha256Hex(firmwareBytes);
  const assetName = `cunea-slim-${BOARD_OS04}.bin`;
  const shaAssetName = `${assetName}.sha256`;
  const sigAssetName = `${assetName}.cuneasig.json`;
  const manifest = signFirmwareBuffer({
    buffer: firmwareBytes,
    board: BOARD_OS04,
    version: 'v0.7.1',
    filename: assetName,
    privateBundle,
  });

  const ghServer = await startHttpServer(t, (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/repos/agentsleader/cunea/releases') {
      const releases = [
        {
          tag_name: 'v0.9.0-draft',
          draft: true,
          html_url: `${ghServer.origin}/releases/v0.9.0-draft`,
          published_at: null,
          body: 'draft should be skipped',
          assets: [
            {
              name: assetName,
              size: firmwareBytes.byteLength,
              browser_download_url: `${ghServer.origin}/download/draft.bin`,
            },
          ],
        },
        {
          tag_name: 'v0.7.2',
          draft: false,
          html_url: `${ghServer.origin}/releases/v0.7.2`,
          published_at: '2026-12-20T12:00:00Z',
          body: 'Other board only',
          assets: [
            {
              name: `cunea-slim-${BOARD_GC46}.bin`,
              size: 4096,
              browser_download_url: `${ghServer.origin}/download/other.bin`,
            },
          ],
        },
        {
          tag_name: 'v0.7.1',
          draft: false,
          html_url: `${ghServer.origin}/releases/v0.7.1`,
          published_at: '2026-12-19T12:00:00Z',
          body: 'OTA hardening and Post-Quantum signature verification',
          assets: [
            {
              name: assetName,
              size: firmwareBytes.byteLength,
              browser_download_url: `${ghServer.origin}/download/redirect/${assetName}`,
            },
            {
              name: shaAssetName,
              size: 128,
              browser_download_url: `${ghServer.origin}/download/${shaAssetName}`,
            },
            {
              name: sigAssetName,
              size: 5120,
              browser_download_url: `${ghServer.origin}/download/${sigAssetName}`,
            },
          ],
        },
      ];
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(releases));
      return;
    }

    if (reqUrl.pathname === `/download/redirect/${assetName}`) {
      res.writeHead(302, { Location: `/download/final/${assetName}` });
      res.end();
      return;
    }

    if (reqUrl.pathname === `/download/final/${assetName}`) {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(firmwareBytes.byteLength),
      });
      res.end(Buffer.from(firmwareBytes));
      return;
    }

    if (reqUrl.pathname === `/download/${shaAssetName}`) {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`${firmwareSha}  ${assetName}\n`);
      return;
    }

    if (reqUrl.pathname === `/download/${sigAssetName}`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(manifest));
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });

  let uploadedSha: string | null = null;
  let uploadedBoard: string | null = null;
  let uploadedHeaders: IncomingHttpHeaders = {};
  let uploadedBody: Buffer | null = null;
  let infoKey: string | null = null;

  const camServer = await startHttpServer(t, (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && reqUrl.pathname === '/x/cunea-ota.cgi' && reqUrl.searchParams.get('info') === '1') {
      infoKey = String(req.headers['x-api-key'] ?? '');
      if (infoKey !== TEST_CAMERA_KEY) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          supported: true,
          board: BOARD_OS04,
          version: '0.7.0',
          upstream_commit: 'e76c6dc',
          ota_ready: true,
        }),
      );
      return;
    }

    if (req.method === 'POST' && reqUrl.pathname === '/x/cunea-ota.cgi') {
      uploadedHeaders = req.headers;
      uploadedSha = reqUrl.searchParams.get('sha256');
      uploadedBoard = reqUrl.searchParams.get('board');
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        uploadedBody = Buffer.concat(chunks);
        if (String(uploadedHeaders['x-api-key'] ?? '') !== TEST_CAMERA_KEY) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ accepted: true, status: 'flashing' }));
      });
      return;
    }

    res.writeHead(404);
    res.end('not found');
  });

  const observedPhases: FirmwareOtaPhase[] = [];
  const manager = new FirmwareOtaManager({
    onStateChange: (state) => {
      if (observedPhases[observedPhases.length - 1] !== state.phase) {
        observedPhases.push(state.phase);
      }
    },
  });

  // Initial state is idle
  assert.equal(manager.getState('cam-nursery').phase, 'idle');
  assert.equal(manager.getState('cam-nursery').signature, null);

  // Check camera discovers PQ-verified update 0.7.0 -> v0.7.1 before downloading .bin
  const checked = await manager.checkCamera({
    cameraId: 'cam-nursery',
    origin: camServer.origin,
    apiKey: TEST_CAMERA_KEY,
    apiBaseUrl: ghServer.origin,
    trustStore: publicTrustStore,
  });
  assert.equal(infoKey, TEST_CAMERA_KEY);
  assert.equal(checked.phase, 'idle');
  assert.equal(checked.error, null);
  assert.deepEqual(checked.cameraInfo, {
    supported: true,
    board: BOARD_OS04,
    version: '0.7.0',
    upstreamCommit: 'e76c6dc',
    otaReady: true,
  });
  assert.equal(checked.latestRelease?.latestVersion, 'v0.7.1');
  assert.equal(checked.latestRelease?.updateAvailable, true);
  assert.equal(checked.latestRelease?.assetName, assetName);
  assert.equal(checked.latestRelease?.signatureUrl, `${ghServer.origin}/download/${sigAssetName}`);
  assert.deepEqual(checked.signature, {
    required: true,
    status: 'pq-verified',
    algorithm: PQ_SIG_ALGORITHM,
    keyId: privateBundle.keyId,
    label: 'cunea-test-root-v1',
    ed25519Valid: true,
    mlDsa65Valid: true,
  });

  // Install update runs full pipeline and verifies upload + PQ headers
  observedPhases.length = 0;
  const installed = await manager.installUpdate({
    cameraId: 'cam-nursery',
    origin: camServer.origin,
    apiKey: TEST_CAMERA_KEY,
    apiBaseUrl: ghServer.origin,
    minBytes: 1024,
    maxBytes: 65536,
    trustStore: publicTrustStore,
  });

  assert.equal(installed.phase, 'rebooting');
  assert.equal(installed.progressPct, 100);
  assert.equal(installed.error, null);
  assert.equal(installed.signature?.status, 'pq-verified');
  assert.equal(installed.signature?.ed25519Valid, true);
  assert.equal(installed.signature?.mlDsa65Valid, true);
  assert.deepEqual(observedPhases, ['checking', 'downloading', 'verifying', 'uploading', 'rebooting']);
  assert.equal(manager.getState('cam-nursery').phase, 'rebooting');

  assert.equal(uploadedHeaders['x-api-key'], TEST_CAMERA_KEY);
  assert.equal(uploadedHeaders['x-cunea-sig-ed25519'], manifest.signatures.ed25519);
  assert.equal(uploadedHeaders['x-cunea-sig-mldsa65'], manifest.signatures.mlDsa65);
  assert.equal(uploadedHeaders['x-cunea-key-id'], manifest.keyId);
  assert.equal(uploadedHeaders['x-cunea-version'], 'v0.7.1');
  assert.equal(uploadedHeaders['x-cunea-filename'], assetName);
  assert.equal(uploadedSha, firmwareSha);
  assert.equal(uploadedBoard, BOARD_OS04);
  assert(uploadedBody !== null);
  assert.deepEqual(new Uint8Array(uploadedBody), firmwareBytes);
});

test('unsigned release is blocked by default and only permitted with explicit allowUnsigned', async (t) => {
  const firmwareBytes = makeSyntheticFirmware(4096, 0x22);
  const firmwareSha = sha256Hex(firmwareBytes);
  const assetName = `cunea-slim-${BOARD_OS04}.bin`;
  const shaAssetName = `${assetName}.sha256`;

  const ghServer = await startHttpServer(t, (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/repos/agentsleader/cunea/releases') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            tag_name: 'v0.8.0',
            draft: false,
            html_url: `${ghServer.origin}/releases/v0.8.0`,
            published_at: '2026-12-21T00:00:00Z',
            body: 'Unsigned release',
            assets: [
              {
                name: assetName,
                size: firmwareBytes.byteLength,
                browser_download_url: `${ghServer.origin}/download/${assetName}`,
              },
              {
                name: shaAssetName,
                size: 128,
                browser_download_url: `${ghServer.origin}/download/${shaAssetName}`,
              },
            ],
          },
        ]),
      );
      return;
    }
    if (reqUrl.pathname === `/download/${shaAssetName}`) {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(`${firmwareSha}  ${assetName}\n`);
      return;
    }
    if (reqUrl.pathname === `/download/${assetName}`) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(Buffer.from(firmwareBytes));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  let postCount = 0;
  const camServer = await startHttpServer(t, (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && reqUrl.pathname === '/x/cunea-ota.cgi') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          supported: true,
          board: BOARD_OS04,
          version: '0.7.0',
          upstreamCommit: 'e76c6dc',
          otaReady: true,
        }),
      );
      return;
    }
    if (req.method === 'POST' && reqUrl.pathname === '/x/cunea-ota.cgi') {
      postCount += 1;
      req.resume();
      req.on('end', () => {
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ accepted: true, status: 'flashing' }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const manager = new FirmwareOtaManager();
  const checked = await manager.checkCamera({
    cameraId: 'cam-unsigned',
    origin: camServer.origin,
    apiKey: TEST_CAMERA_KEY,
    apiBaseUrl: ghServer.origin,
  });
  assert.equal(checked.signature?.status, 'unsigned');
  assert.equal(checked.signature?.required, true);

  // Default installUpdate must fail-closed before uploading
  const blocked = await manager.installUpdate({
    cameraId: 'cam-unsigned',
    origin: camServer.origin,
    apiKey: TEST_CAMERA_KEY,
    apiBaseUrl: ghServer.origin,
    minBytes: 1024,
    maxBytes: 65536,
  });
  assert.equal(blocked.phase, 'error');
  assert.equal(blocked.signature?.status, 'unsigned');
  assert.match(blocked.error ?? '', /Post-Quantum signature/i);
  assert.equal(postCount, 0);

  // Direct pushCameraOtaUpdate also fails closed by default
  await assert.rejects(
    pushCameraOtaUpdate({
      origin: camServer.origin,
      apiKey: TEST_CAMERA_KEY,
      board: BOARD_OS04,
      firmwareBytes,
      expectedSha256: firmwareSha,
      assetName,
      minBytes: 1024,
      maxBytes: 65536,
    }),
    /Post-Quantum firmware signature manifest/i,
  );
  assert.equal(postCount, 0);

  // Explicit allowUnsigned: true allows override for development/testing
  const allowed = await manager.installUpdate({
    cameraId: 'cam-unsigned',
    origin: camServer.origin,
    apiKey: TEST_CAMERA_KEY,
    apiBaseUrl: ghServer.origin,
    minBytes: 1024,
    maxBytes: 65536,
    allowUnsigned: true,
  });
  assert.equal(allowed.phase, 'rebooting');
  assert.equal(allowed.signature?.status, 'unsigned');
  assert.equal(allowed.signature?.required, false);
  assert.equal(postCount, 1);
});

test('tampered ML-DSA-65 signature is detected on check and blocked before downloading binary or uploading', async (t) => {
  const { privateBundle, publicTrustStore } = generateHybridPqKeypair('cunea-test-root-v1');
  const firmwareBytes = makeSyntheticFirmware(4096, 0x88);
  const firmwareSha = sha256Hex(firmwareBytes);
  const assetName = `cunea-slim-${BOARD_OS04}.bin`;
  const shaAssetName = `${assetName}.sha256`;
  const sigAssetName = `${assetName}.cuneasig.json`;

  const validManifest = signFirmwareBuffer({
    buffer: firmwareBytes,
    board: BOARD_OS04,
    version: 'v0.8.0',
    filename: assetName,
    privateBundle,
  });
  const tamperedManifest = {
    ...validManifest,
    signatures: {
      ...validManifest.signatures,
      mlDsa65: flipBase64Bit(validManifest.signatures.mlDsa65, 512, 0x01),
    },
  };

  let binDownloaded = false;
  const ghServer = await startHttpServer(t, (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/repos/agentsleader/cunea/releases') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            tag_name: 'v0.8.0',
            draft: false,
            html_url: `${ghServer.origin}/releases/v0.8.0`,
            published_at: '2026-12-21T00:00:00Z',
            body: 'Tampered ML-DSA-65 release',
            assets: [
              {
                name: assetName,
                size: firmwareBytes.byteLength,
                browser_download_url: `${ghServer.origin}/download/${assetName}`,
              },
              {
                name: shaAssetName,
                size: 128,
                browser_download_url: `${ghServer.origin}/download/${shaAssetName}`,
              },
              {
                name: sigAssetName,
                size: 5120,
                browser_download_url: `${ghServer.origin}/download/${sigAssetName}`,
              },
            ],
          },
        ]),
      );
      return;
    }
    if (reqUrl.pathname === `/download/${sigAssetName}`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(tamperedManifest));
      return;
    }
    if (reqUrl.pathname === `/download/${shaAssetName}`) {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(`${firmwareSha}  ${assetName}\n`);
      return;
    }
    if (reqUrl.pathname === `/download/${assetName}`) {
      binDownloaded = true;
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(Buffer.from(firmwareBytes));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  let postAttempted = false;
  const camServer = await startHttpServer(t, (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && reqUrl.pathname === '/x/cunea-ota.cgi') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          supported: true,
          board: BOARD_OS04,
          version: '0.7.0',
          upstreamCommit: 'e76c6dc',
          otaReady: true,
        }),
      );
      return;
    }
    if (req.method === 'POST') {
      postAttempted = true;
    }
    res.writeHead(500);
    res.end();
  });

  const manager = new FirmwareOtaManager();
  const checked = await manager.checkCamera({
    cameraId: 'cam-pq-tamper',
    origin: camServer.origin,
    apiKey: TEST_CAMERA_KEY,
    apiBaseUrl: ghServer.origin,
    trustStore: publicTrustStore,
  });
  assert.equal(checked.signature?.status, 'invalid');
  assert.equal(checked.signature?.ed25519Valid, true);
  assert.equal(checked.signature?.mlDsa65Valid, false);
  assert.match(checked.signature?.error ?? '', /ML-DSA-65/);

  const installed = await manager.installUpdate({
    cameraId: 'cam-pq-tamper',
    origin: camServer.origin,
    apiKey: TEST_CAMERA_KEY,
    apiBaseUrl: ghServer.origin,
    minBytes: 1024,
    maxBytes: 65536,
    trustStore: publicTrustStore,
  });
  assert.equal(installed.phase, 'error');
  assert.equal(installed.signature?.status, 'invalid');
  assert.equal(installed.signature?.mlDsa65Valid, false);
  assert.match(installed.error ?? '', /ML-DSA-65/);
  assert.equal(binDownloaded, false, 'Tampered manifest must abort before downloading .bin');
  assert.equal(postAttempted, false, 'Camera upload must never be called for tampered PQ signature');
});

test('rollback to an older firmware version is blocked before downloading or uploading', async (t) => {
  const { privateBundle, publicTrustStore } = generateHybridPqKeypair('cunea-test-root-v1');
  const firmwareBytes = makeSyntheticFirmware(4096, 0x99);
  const firmwareSha = sha256Hex(firmwareBytes);
  const assetName = `cunea-slim-${BOARD_OS04}.bin`;
  const shaAssetName = `${assetName}.sha256`;
  const sigAssetName = `${assetName}.cuneasig.json`;

  const manifest = signFirmwareBuffer({
    buffer: firmwareBytes,
    board: BOARD_OS04,
    version: 'v0.7.1',
    filename: assetName,
    privateBundle,
  });

  let binDownloaded = false;
  const ghServer = await startHttpServer(t, (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/repos/agentsleader/cunea/releases') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            tag_name: 'v0.7.1',
            draft: false,
            html_url: `${ghServer.origin}/releases/v0.7.1`,
            published_at: '2026-12-19T00:00:00Z',
            body: 'Older release',
            assets: [
              {
                name: assetName,
                size: firmwareBytes.byteLength,
                browser_download_url: `${ghServer.origin}/download/${assetName}`,
              },
              {
                name: shaAssetName,
                size: 128,
                browser_download_url: `${ghServer.origin}/download/${shaAssetName}`,
              },
              {
                name: sigAssetName,
                size: 5120,
                browser_download_url: `${ghServer.origin}/download/${sigAssetName}`,
              },
            ],
          },
        ]),
      );
      return;
    }
    if (reqUrl.pathname === `/download/${sigAssetName}`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(manifest));
      return;
    }
    if (reqUrl.pathname === `/download/${shaAssetName}`) {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(`${firmwareSha}  ${assetName}\n`);
      return;
    }
    if (reqUrl.pathname === `/download/${assetName}`) {
      binDownloaded = true;
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(Buffer.from(firmwareBytes));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  let postAttempted = false;
  const camServer = await startHttpServer(t, (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && reqUrl.pathname === '/x/cunea-ota.cgi') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          supported: true,
          board: BOARD_OS04,
          version: '0.8.0',
          upstreamCommit: 'e76c6dc',
          otaReady: true,
        }),
      );
      return;
    }
    if (req.method === 'POST') {
      postAttempted = true;
    }
    res.writeHead(500);
    res.end();
  });

  const manager = new FirmwareOtaManager();
  const installed = await manager.installUpdate({
    cameraId: 'cam-rollback',
    origin: camServer.origin,
    apiKey: TEST_CAMERA_KEY,
    apiBaseUrl: ghServer.origin,
    minBytes: 1024,
    maxBytes: 65536,
    trustStore: publicTrustStore,
  });

  assert.equal(installed.phase, 'error');
  assert.match(installed.error ?? '', /Rollback rejected/i);
  assert.equal(binDownloaded, false);
  assert.equal(postAttempted, false);
});

test('handles stock Thingino cameras (404 and HTML redirect) gracefully without flashing', async (t) => {
  const stock404 = await startHttpServer(t, (_req, res) => {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('404 Not Found');
  });

  const stockRedirect = await startHttpServer(t, (_req, res) => {
    res.writeHead(302, { Location: '/x/login.cgi', 'Content-Type': 'text/html' });
    res.end('<html><body>Redirecting...</body></html>');
  });

  const info404 = await fetchCameraOtaInfo(stock404.origin, TEST_CAMERA_KEY);
  assert.deepEqual(info404, {
    supported: false,
    board: null,
    version: null,
    upstreamCommit: null,
    otaReady: false,
  });

  const infoRedirect = await fetchCameraOtaInfo(stockRedirect.origin, TEST_CAMERA_KEY);
  assert.deepEqual(infoRedirect, {
    supported: false,
    board: null,
    version: null,
    upstreamCommit: null,
    otaReady: false,
  });

  const manager = new FirmwareOtaManager();
  const checked = await manager.checkCamera({
    cameraId: 'cam-stock',
    origin: stock404.origin,
    apiKey: TEST_CAMERA_KEY,
  });
  assert.equal(checked.cameraInfo?.supported, false);
  assert.equal(checked.latestRelease, null);
  assert.equal(checked.error, null);

  const installed = await manager.installUpdate({
    cameraId: 'cam-stock',
    origin: stockRedirect.origin,
    apiKey: TEST_CAMERA_KEY,
  });
  assert.equal(installed.phase, 'error');
  assert.match(installed.error ?? '', /does not support Cunea OTA/i);
});

test('aborts before upload and transitions to error when downloaded binary fails SHA-256 verification', async (t) => {
  const { privateBundle, publicTrustStore } = generateHybridPqKeypair('cunea-test-root-v1');
  const genuineBytes = makeSyntheticFirmware(4096, 0x11);
  const genuineSha = sha256Hex(genuineBytes);
  const tamperedBytes = new Uint8Array(genuineBytes);
  tamperedBytes[0] ^= 0xff;
  const assetName = `cunea-slim-${BOARD_OS04}.bin`;
  const shaAssetName = `${assetName}.sha256`;
  const sigAssetName = `${assetName}.cuneasig.json`;
  const manifest = signFirmwareBuffer({
    buffer: genuineBytes,
    board: BOARD_OS04,
    version: 'v0.8.0',
    filename: assetName,
    privateBundle,
  });

  const ghServer = await startHttpServer(t, (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/repos/agentsleader/cunea/releases') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            tag_name: 'v0.8.0',
            draft: false,
            html_url: `${ghServer.origin}/releases/v0.8.0`,
            published_at: '2026-12-21T00:00:00Z',
            body: 'Tampered release test',
            assets: [
              {
                name: assetName,
                size: tamperedBytes.byteLength,
                browser_download_url: `${ghServer.origin}/download/${assetName}`,
              },
              {
                name: shaAssetName,
                size: 128,
                browser_download_url: `${ghServer.origin}/download/${shaAssetName}`,
              },
              {
                name: sigAssetName,
                size: 5120,
                browser_download_url: `${ghServer.origin}/download/${sigAssetName}`,
              },
            ],
          },
        ]),
      );
      return;
    }
    if (reqUrl.pathname === `/download/${assetName}`) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(Buffer.from(tamperedBytes));
      return;
    }
    if (reqUrl.pathname === `/download/${shaAssetName}`) {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(`${genuineSha}  ${assetName}\n`);
      return;
    }
    if (reqUrl.pathname === `/download/${sigAssetName}`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(manifest));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  let postAttempted = false;
  const camServer = await startHttpServer(t, (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && reqUrl.pathname === '/x/cunea-ota.cgi') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          supported: true,
          board: BOARD_OS04,
          version: '0.7.0',
          upstreamCommit: 'e76c6dc',
          otaReady: true,
        }),
      );
      return;
    }
    if (req.method === 'POST') {
      postAttempted = true;
    }
    res.writeHead(500);
    res.end();
  });

  const manager = new FirmwareOtaManager();
  const result = await manager.installUpdate({
    cameraId: 'cam-tamper',
    origin: camServer.origin,
    apiKey: TEST_CAMERA_KEY,
    apiBaseUrl: ghServer.origin,
    minBytes: 1024,
    maxBytes: 65536,
    trustStore: publicTrustStore,
  });

  assert.equal(result.phase, 'error');
  assert.match(result.error ?? '', /SHA-256 mismatch/i);
  assert.equal(postAttempted, false, 'Camera upload must never be called for tampered firmware');
});

test('prevents concurrent double-flashes on the same camera and handles up-to-date cameras cleanly', async (t) => {
  const { privateBundle, publicTrustStore } = generateHybridPqKeypair('cunea-test-root-v1');
  const firmwareBytes = makeSyntheticFirmware(4096, 0x42);
  const firmwareSha = sha256Hex(firmwareBytes);
  const assetName = `cunea-slim-${BOARD_OS04}.bin`;
  const shaAssetName = `${assetName}.sha256`;
  const sigAssetName = `${assetName}.cuneasig.json`;
  const manifest = signFirmwareBuffer({
    buffer: firmwareBytes,
    board: BOARD_OS04,
    version: 'v0.7.1',
    filename: assetName,
    privateBundle,
  });

  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  };
  const downloadGate = deferred();
  const downloadStarted = deferred();

  const ghServer = await startHttpServer(t, (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (reqUrl.pathname === '/repos/agentsleader/cunea/releases') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            tag_name: 'v0.7.1',
            draft: false,
            html_url: `${ghServer.origin}/releases/v0.7.1`,
            published_at: '2026-12-21T00:00:00Z',
            body: 'Release notes',
            assets: [
              {
                name: assetName,
                size: firmwareBytes.byteLength,
                browser_download_url: `${ghServer.origin}/download/${assetName}`,
              },
              {
                name: shaAssetName,
                size: 128,
                browser_download_url: `${ghServer.origin}/download/${shaAssetName}`,
              },
              {
                name: sigAssetName,
                size: 5120,
                browser_download_url: `${ghServer.origin}/download/${sigAssetName}`,
              },
            ],
          },
        ]),
      );
      return;
    }
    if (reqUrl.pathname === `/download/${sigAssetName}`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(manifest));
      return;
    }
    if (reqUrl.pathname === `/download/${shaAssetName}`) {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(`${firmwareSha}  ${assetName}\n`);
      return;
    }
    if (reqUrl.pathname === `/download/${assetName}`) {
      downloadStarted.resolve();
      void downloadGate.promise.then(() => {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(Buffer.from(firmwareBytes));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  let cameraVersion = '0.7.0';
  const camServer = await startHttpServer(t, (req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && reqUrl.pathname === '/x/cunea-ota.cgi') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          supported: true,
          board: BOARD_OS04,
          version: cameraVersion,
          upstreamCommit: 'e76c6dc',
          otaReady: true,
        }),
      );
      return;
    }
    if (req.method === 'POST' && reqUrl.pathname === '/x/cunea-ota.cgi') {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ accepted: true, status: 'rebooting' }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const manager = new FirmwareOtaManager();
  const firstRun = manager.installUpdate({
    cameraId: 'cam-concurrent',
    origin: camServer.origin,
    apiKey: TEST_CAMERA_KEY,
    apiBaseUrl: ghServer.origin,
    minBytes: 1024,
    maxBytes: 65536,
    trustStore: publicTrustStore,
  });

  await downloadStarted.promise;

  await assert.rejects(
    manager.installUpdate({
      cameraId: 'cam-concurrent',
      origin: camServer.origin,
      apiKey: TEST_CAMERA_KEY,
      apiBaseUrl: ghServer.origin,
      minBytes: 1024,
      maxBytes: 65536,
      trustStore: publicTrustStore,
    }),
    /already in progress/i,
  );

  // Release the download and verify the original job still completes cleanly
  downloadGate.resolve();
  const finished = await firstRun;
  assert.equal(finished.phase, 'rebooting');

  // Now simulate camera already running 0.7.1 -> up_to_date without downloading
  cameraVersion = '0.7.1';
  const upToDate = await manager.installUpdate({
    cameraId: 'cam-concurrent',
    origin: camServer.origin,
    apiKey: TEST_CAMERA_KEY,
    apiBaseUrl: ghServer.origin,
    minBytes: 1024,
    maxBytes: 65536,
    trustStore: publicTrustStore,
  });
  assert.equal(upToDate.phase, 'up_to_date');
  assert.equal(upToDate.latestRelease?.updateAvailable, false);
});

test('pushCameraOtaUpdate rejects locally on invalid checksum before touching the network and checkLatestFirmwareRelease returns null when board absent', async () => {
  let called = false;
  const neverFetch: typeof fetch = async () => {
    called = true;
    throw new Error('network should not be called');
  };

  const bytes = makeSyntheticFirmware(2048, 0x09);
  await assert.rejects(
    pushCameraOtaUpdate({
      origin: 'http://127.0.0.1:9999',
      apiKey: TEST_CAMERA_KEY,
      board: BOARD_OS04,
      firmwareBytes: bytes,
      expectedSha256: '0'.repeat(64),
      assetName: `cunea-slim-${BOARD_OS04}.bin`,
      minBytes: 1024,
      maxBytes: 8192,
      fetchImpl: neverFetch,
    }),
    /SHA-256 mismatch/i,
  );
  assert.equal(called, false);

  const emptyReleaseFetch: typeof fetch = async () =>
    new Response(JSON.stringify([]), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  const missing = await checkLatestFirmwareRelease(BOARD_OS04, '0.7.0', {
    apiBaseUrl: 'http://127.0.0.1:9999',
    fetchImpl: emptyReleaseFetch,
  });
  assert.equal(missing, null);
});
