import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const firmwareDir = join(repo, 'firmware');
const run = promisify(execFile);

const shellScripts = [
  'board/cunea/post-build.sh',
  'rootfs-overlay/var/www/x/cunea-pair.cgi',
  'rootfs-overlay/var/www/x/cunea-p2p.cgi',
  'rootfs-overlay/var/www/x/cunea-ota.cgi',
  'rootfs-overlay/usr/sbin/cunea-pair-button',
  'rootfs-overlay/usr/sbin/cunea-p2p-agent.sh',
  'rootfs-overlay/etc/init.d/S96cunea-p2p',
  'rootfs-overlay/etc/init.d/S97cunea-firstboot',
  'scripts/convert-camera.sh',
  'scripts/make-firstboot-env.sh',
];

async function scratch(t: TestContext, prefix = 'cunea-firmware-test-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function* walkFiles(dir: string, prefix = ''): AsyncGenerator<string> {
  for (const entry of await readdir(join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (entry.name === '.build' || entry.name === 'out') continue;
      yield* walkFiles(dir, rel);
    } else if (entry.isFile()) {
      yield rel;
    }
  }
}

function parseCgi(stdout: string) {
  const sep = stdout.includes('\r\n\r\n') ? '\r\n\r\n' : '\n\n';
  const idx = stdout.indexOf(sep);
  assert.notEqual(idx, -1, `Expected CGI header separator in output: ${stdout}`);
  const headerBlock = stdout.slice(0, idx);
  const body = stdout.slice(idx + sep.length).trim();
  const statusLine = headerBlock.split(/\r?\n/).find((line) => line.startsWith('Status:'));
  assert(statusLine, `Missing Status header in ${headerBlock}`);
  const statusCode = Number.parseInt(statusLine.replace(/^Status:\s*/, '').split(' ')[0] ?? '', 10);
  return { statusCode, headers: headerBlock, json: JSON.parse(body) as Record<string, unknown> };
}

function runCgi(scriptPath: string, env: Record<string, string>, body?: Buffer) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn('/bin/sh', [scriptPath], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({
        code,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    });
    if (body && body.length > 0) {
      child.stdin.end(body);
    } else {
      child.stdin.end();
    }
  });
}

async function waitForFile(path: string, timeoutMs = 3000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      return await readFile(path, 'utf8');
    } catch {
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  throw new Error(`Timed out waiting for file: ${path}`);
}

test('all shell scripts under firmware/ parse cleanly as strict POSIX sh and are executable', async () => {
  for (const rel of shellScripts) {
    const full = join(firmwareDir, rel);
    const info = await stat(full);
    assert((info.mode & 0o111) !== 0, `${rel} must be executable`);
    const { stderr } = await run('/bin/sh', ['-n', full], { encoding: 'utf8' });
    assert.equal(stderr, '', `${rel} had syntax warnings`);
  }
});

test('UPSTREAM_PIN specifies a valid hex SHA and both Wyze Cam v4 boards', async () => {
  const raw = await readFile(join(firmwareDir, 'UPSTREAM_PIN'), 'utf8');
  const map = new Map<string, string>();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    assert(eq > 0, `Invalid UPSTREAM_PIN line: ${trimmed}`);
    map.set(trimmed.slice(0, eq), trimmed.slice(eq + 1));
  }
  const commit = map.get('UPSTREAM_COMMIT') ?? '';
  assert.match(commit, /^[0-9a-f]{7,40}$/i, `Invalid UPSTREAM_COMMIT: ${commit}`);
  assert.equal(map.get('UPSTREAM_REPO'), 'https://github.com/themactep/thingino-firmware.git');
  const boards = (map.get('SUPPORTED_BOARDS') ?? '').split(/\s+/).filter(Boolean);
  assert(boards.includes('wyze_cam4_t41nq_os04d10_atbm6062s'));
  assert(boards.includes('wyze_cam4_t41nq_gc4653_atbm6062s'));
  assert(boards.includes(map.get('DEFAULT_BOARD') ?? ''));
});

test('slim-cunea.fragment has valid Buildroot Kconfig syntax and enforces privacy defaults', async () => {
  const raw = await readFile(join(firmwareDir, 'configs/slim-cunea.fragment'), 'utf8');
  const lines = raw.split(/\r?\n/);
  const validLine = /^(?:# BR2_[A-Z0-9_]+ is not set|#.*|BR2_[A-Z0-9_]+=(?:y|n|[0-9]+|".*")|\s*)$/;
  for (const [index, line] of lines.entries()) {
    assert.match(line, validLine, `Invalid Kconfig syntax at line ${index + 1}: ${line}`);
  }
  assert.match(raw, /^BR2_PACKAGE_THINGINO_WEBUI_PARANOID=y$/m);
  assert.match(raw, /^BR2_PACKAGE_THINGINO_STREAMER_RAPTOR=y$/m);
  assert.match(raw, /^BR2_PACKAGE_THINGINO_RAPTOR_TLS=y$/m);
  assert.match(raw, /^BR2_PACKAGE_THINGINO_KOPT_IPV6=y$/m);
  assert.match(raw, /^# BR2_PACKAGE_THINGINO_SYSUPGRADE is not set$/m);
  assert.match(raw, /^# BR2_PACKAGE_THINGINO_HA is not set$/m);
  assert.match(raw, /^# BR2_PACKAGE_TELEGRAMBOT is not set$/m);
  assert.match(raw, /^# BR2_PACKAGE_SUBZEROCLAW is not set$/m);
  assert.match(raw, /^BR2_PACKAGE_THINGINO_VPN_NONE=y$/m);
});

test('cunea-pair.cgi and cunea-pair-button enforce IPv4/IPv6 private LAN, reject bad sources, and allow exactly one concurrent winner', async (t) => {
  const dir = await scratch(t, 'cunea-pair-test-');
  const windowPath = join(dir, 'cunea-pair-window');
  const keyPath = join(dir, 'thingino-api.key');
  const cgi = join(firmwareDir, 'rootfs-overlay/var/www/x/cunea-pair.cgi');
  const button = join(firmwareDir, 'rootfs-overlay/usr/sbin/cunea-pair-button');

  const baseEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    CUNEA_PAIR_WINDOW: windowPath,
    CUNEA_API_KEY_FILE: keyPath,
    CUNEA_PAIR_CHIME: join(dir, 'missing.opus'),
    CUNEA_BUTTON_CHIME: join(dir, 'missing.opus'),
  };

  // Accepted private IPv4 & private IPv6 LAN clients
  for (const addr of ['192.168.1.9', '10.0.0.5', '172.16.1.9', '169.254.10.1', 'fe80::1234', 'fd98::1']) {
    const { stdout } = await run('/bin/sh', [cgi], {
      env: { ...baseEnv, REMOTE_ADDR: addr, REQUEST_METHOD: 'GET', QUERY_STRING: 'status=1' },
      encoding: 'utf8',
    });
    const res = parseCgi(stdout);
    assert.equal(res.statusCode, 200, `Expected 200 for ${addr}`);
    assert.equal(res.json.installed, true);
    assert.equal(res.json.pairing, false);
  }

  // Rejected public, loopback, IPv4-mapped IPv6, and shell injection payloads
  for (const badAddr of [
    '8.8.8.8',
    '127.0.0.1',
    '::1',
    '::ffff:192.168.1.9',
    'fe80::1$(touch /tmp/pwn)',
    '192.168.1.9;id',
    '',
  ]) {
    const { stdout } = await run('/bin/sh', [cgi], {
      env: { ...baseEnv, REMOTE_ADDR: badAddr, REQUEST_METHOD: 'GET', QUERY_STRING: 'status=1' },
      encoding: 'utf8',
    });
    const res = parseCgi(stdout);
    assert.equal(res.statusCode, 403, `Expected 403 for ${badAddr}`);
  }

  // Open 30s pairing window via physical button script
  await run('/bin/sh', [button], { env: baseEnv, encoding: 'utf8' });

  const activeStatus = parseCgi(
    (
      await run('/bin/sh', [cgi], {
        env: { ...baseEnv, REMOTE_ADDR: 'fe80::1234', REQUEST_METHOD: 'GET', QUERY_STRING: 'status=1' },
        encoding: 'utf8',
      })
    ).stdout,
  );
  assert.equal(activeStatus.statusCode, 200);
  assert.equal(activeStatus.json.pairing, true);
  assert(typeof activeStatus.json.remainingSec === 'number' && activeStatus.json.remainingSec > 0);

  // Concurrent claim race: launch 8 simultaneous POSTs; exactly ONE must win (200) and 7 must lose (403)
  const contenders = Array.from({ length: 8 }, (_, i) =>
    run('/bin/sh', [cgi], {
      env: {
        ...baseEnv,
        REMOTE_ADDR: i % 2 === 0 ? 'fe80::1234' : '192.168.1.9',
        REQUEST_METHOD: 'POST',
        CONTENT_TYPE: 'application/json',
      },
      encoding: 'utf8',
    }).then(({ stdout }) => parseCgi(stdout)),
  );
  const results = await Promise.all(contenders);
  const winners = results.filter((r) => r.statusCode === 200);
  const losers = results.filter((r) => r.statusCode === 403);
  assert.equal(winners.length, 1, `Expected 1 winner, got ${winners.length}`);
  assert.equal(losers.length, 7, `Expected 7 losers, got ${losers.length}`);

  const mintedKey = winners[0]?.json.api_key;
  assert.equal(typeof mintedKey, 'string');
  assert.match(mintedKey as string, /^[0-9a-f]{64}$/);
  const keyInfo = await stat(keyPath);
  assert.equal(keyInfo.mode & 0o777, 0o600, 'Minted API key must be mode 0600');
  assert.equal((await readFile(keyPath, 'utf8')).trim(), mintedKey);
});

test('S97cunea-firstboot hides watermarks (never privacy), safely parses firstboot.env without injection, and writes idempotency marker', async (t) => {
  const dir = await scratch(t, 'cunea-firstboot-test-');
  const root = join(dir, 'root');
  const mockBin = join(dir, 'bin');
  const raptorLog = join(dir, 'raptorctl.log');
  const fwLog = join(dir, 'fw_setenv.log');
  const pwnMarker = join(dir, 'pwned');

  await mkdir(join(root, 'etc'), { recursive: true });
  await mkdir(join(root, 'mnt/mmcblk0p1'), { recursive: true });
  await mkdir(mockBin, { recursive: true });

  await writeFile(join(root, 'etc/hosts'), '127.0.0.1\tlocalhost\n127.0.1.1\tthingino-t41nq\n');
  await writeFile(
    join(root, 'etc/thingino-button.conf'),
    'DEVICE=auto\nKEY_ENTER TIMED 20 firstboot -f\n',
  );
  await writeFile(join(root, 'etc/thingino-api.key'), '0'.repeat(64) + '\n', { mode: 0o644 });

  // Mock raptorctl and fw_setenv
  await writeFile(
    join(mockBin, 'raptorctl'),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "${raptorLog}"\n`,
    { mode: 0o755 },
  );
  await writeFile(
    join(mockBin, 'fw_setenv'),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "${fwLog}"\n`,
    { mode: 0o755 },
  );

  // Drop a firstboot env containing a valid hostname + a shell injection attempt in SSID
  const envFile = join(root, 'mnt/mmcblk0p1/cunea-firstboot.env');
  await writeFile(
    envFile,
    [
      'CUNEA_HOSTNAME=nursery-cam',
      `CUNEA_WIFI_SSID=$(touch ${pwnMarker})`,
      'CUNEA_ENABLE_P2P=1',
      'CUNEA_RELAY_URL=wss://relay.example/v1',
    ].join('\n') + '\n',
  );

  const firstboot = join(firmwareDir, 'rootfs-overlay/etc/init.d/S97cunea-firstboot');
  const env = {
    PATH: `${mockBin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
    CUNEA_ROOT: root,
  };

  await run('/bin/sh', [firstboot, 'start'], { env, encoding: 'utf8' });

  // Injection MUST NOT execute, and plaintext env file MUST be deleted
  await assert.rejects(stat(pwnMarker), { code: 'ENOENT' });
  await assert.rejects(stat(envFile), { code: 'ENOENT' });
  await assert.rejects(stat(fwLog), { code: 'ENOENT' });

  // Valid hostname and P2P config applied
  assert.equal((await readFile(join(root, 'etc/hostname'), 'utf8')).trim(), 'nursery-cam');
  assert.match(await readFile(join(root, 'etc/hosts'), 'utf8'), /^127\.0\.1\.1\tnursery-cam$/m);
  const p2pConf = await readFile(join(root, 'etc/cunea-p2p.conf'), 'utf8');
  assert.match(p2pConf, /^ENABLE_P2P=1$/m);
  assert.match(p2pConf, /^RELAY_URL=wss:\/\/relay\.example\/v1$/m);

  // Raptor OSD watermark calls: logo, camera, uptime, timestamp hidden + saved; privacy NEVER touched
  const raptorCalls = (await readFile(raptorLog, 'utf8')).trim().split('\n');
  for (const elem of ['logo', 'camera', 'uptime', 'timestamp']) {
    assert(raptorCalls.includes(`rod hide-element ${elem}`), `Missing hide-element ${elem}`);
    assert(raptorCalls.includes(`config set osd.${elem} visible false`), `Missing config set osd.${elem}`);
  }
  assert(raptorCalls.includes('config save'), 'Missing raptorctl config save');
  assert(!raptorCalls.some((line) => line.includes('privacy')), 'Privacy mode must never be modified');

  // Button pairing wired while preserving 20s factory reset
  const btnConf = await readFile(join(root, 'etc/thingino-button.conf'), 'utf8');
  assert.match(btnConf, /KEY_ENTER TIMED 2 \/usr\/sbin\/cunea-pair-button/);
  assert.match(btnConf, /KEY_ENTER TIMED 20 firstboot -f/);

  // API key tightened to 0600, mDNS & release metadata written, idempotency marker created
  assert.equal((await stat(join(root, 'etc/thingino-api.key'))).mode & 0o777, 0o600);
  assert.match(await readFile(join(root, 'etc/mdns.d/cunea-eye.service'), 'utf8'), /^type _cunea-eye\._tcp$/m);
  assert.match(await readFile(join(root, 'etc/cunea-release'), 'utf8'), /^UPSTREAM_COMMIT="e76c6dc"$/m);
  assert((await stat(join(root, 'etc/cunea-firstboot.done'))).isFile());

  // Re-running start is idempotent (raptorctl is NOT invoked a second time)
  const countBefore = raptorCalls.length;
  await run('/bin/sh', [firstboot, 'start'], { env, encoding: 'utf8' });
  const countAfter = (await readFile(raptorLog, 'utf8')).trim().split('\n').length;
  assert.equal(countAfter, countBefore);
});

test('post-build.sh hardens session.sh against cookie path traversal, hides raptor.conf watermarks, and strips outbound helpers', async (t) => {
  const dir = await scratch(t, 'cunea-postbuild-test-');
  const target = join(dir, 'target');
  await mkdir(join(target, 'etc'), { recursive: true });
  await mkdir(join(target, 'usr/sbin'), { recursive: true });
  await mkdir(join(target, 'var/www/x'), { recursive: true });

  await writeFile(
    join(target, 'etc/raptor.conf'),
    [
      '[osd.logo]',
      'visible = true',
      '[osd.camera]',
      'visible = true',
      '[osd.uptime]',
      'visible = true',
      '[osd.timestamp]',
      'visible = true',
      '[privacy]',
      'enabled = true',
    ].join('\n') + '\n',
  );
  await writeFile(join(target, 'etc/thingino-button.conf'), 'DEVICE=auto\nKEY_ENTER TIMED 20 firstboot -f\n');
  await writeFile(join(target, 'usr/sbin/send2telegram'), '#!/bin/sh\n', { mode: 0o755 });
  await writeFile(join(target, 'usr/sbin/send2termbin'), '#!/bin/sh\n', { mode: 0o755 });
  await writeFile(
    join(target, 'var/www/x/session.sh'),
    [
      '#!/bin/sh',
      'SESSION_DIR="/tmp/sessions"',
      'validate_session() {',
      '\t[ -f "$SESSION_DIR/$1" ]',
      '}',
      'delete_session() {',
      '\trm -f "$SESSION_DIR/$1"',
      '}',
    ].join('\n') + '\n',
  );

  await run('/bin/sh', [join(firmwareDir, 'board/cunea/post-build.sh'), target], { encoding: 'utf8' });

  const raptorConf = await readFile(join(target, 'etc/raptor.conf'), 'utf8');
  assert.equal((raptorConf.match(/^visible = false$/gm) ?? []).length, 4);
  assert.match(raptorConf, /\[privacy\]\nenabled = true/);
  await assert.rejects(stat(join(target, 'usr/sbin/send2telegram')), { code: 'ENOENT' });
  await assert.rejects(stat(join(target, 'usr/sbin/send2termbin')), { code: 'ENOENT' });

  // Verify patched session.sh blocks path traversal and accepts valid 32-hex IDs
  const sessionSh = join(target, 'var/www/x/session.sh');
  const sessDir = join(dir, 'sessions');
  await mkdir(sessDir, { recursive: true });
  const victim = join(dir, 'victim-file');
  await writeFile(victim, 'keep-me');
  const validId = 'a'.repeat(32);
  await writeFile(join(sessDir, validId), 'username=root\n');

  await run(
    '/bin/sh',
    [
      '-c',
      `. "${sessionSh}"; SESSION_DIR="${sessDir}"; ! validate_session "../victim-file" && ! delete_session "../victim-file" && validate_session "${validId}"`,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(await readFile(victim, 'utf8'), 'keep-me');

  // Verify pinned PQ root public key is installed in TARGET_DIR with 0644 permissions
  const targetPubKey = join(target, 'etc/cunea-ota-root.pub.json');
  const pubInfo = await stat(targetPubKey);
  assert.equal(pubInfo.mode & 0o777, 0o644);
  assert.equal(
    await readFile(targetPubKey, 'utf8'),
    await readFile(join(firmwareDir, 'keys/cunea-release-root.pub.json'), 'utf8'),
  );
});

test('make-firstboot-env.sh validates inputs and creates a 0600 env file', async (t) => {
  const dir = await scratch(t, 'cunea-envgen-test-');
  const out = join(dir, 'cunea-firstboot.env');
  const tool = join(firmwareDir, 'scripts/make-firstboot-env.sh');
  await chmod(tool, 0o755);

  await run('/bin/sh', [tool, '--hostname', 'nursery-cam', '--ssid', 'example-ssid', '--out', out], {
    encoding: 'utf8',
  });
  const info = await stat(out);
  assert.equal(info.mode & 0o777, 0o600);
  const text = await readFile(out, 'utf8');
  assert.match(text, /^CUNEA_HOSTNAME=nursery-cam$/m);
  assert.match(text, /^CUNEA_WIFI_SSID=example-ssid$/m);

  await assert.rejects(
    run('/bin/sh', [tool, '--hostname', 'Bad_Host;id', '--out', out], { encoding: 'utf8' }),
    { code: 2 },
  );
});

test('cunea-ota.cgi enforces LAN + X-API-Key, serves release info, validates board/size/sha256, and invokes flasher only on verified payloads', async (t) => {
  const dir = await scratch(t, 'cunea-ota-test-');
  const tmpStage = join(dir, 'stage');
  await mkdir(tmpStage, { recursive: true });

  const cgi = join(firmwareDir, 'rootfs-overlay/var/www/x/cunea-ota.cgi');
  const keyPath = join(dir, 'thingino-api.key');
  const releasePath = join(dir, 'cunea-release');
  const osReleasePath = join(dir, 'os-release');
  const flashMarker = join(dir, 'flasher-invoked.txt');
  const mockFlasher = join(dir, 'mock-flasher.sh');

  const validKey = 'a'.repeat(64);
  const wrongKey = 'b'.repeat(64);
  const board = 'wyze_cam4_t41nq_os04d10_atbm6062s';
  const otherBoard = 'wyze_cam4_t41nq_gc4653_atbm6062s';

  await writeFile(keyPath, `${validKey}\n`, { mode: 0o600 });
  await writeFile(
    releasePath,
    [
      'CUNEA_FIRMWARE_NAME="Cunea Slim-Thingino"',
      'CUNEA_FIRMWARE_VERSION="0.1.0"',
      'UPSTREAM_COMMIT="e76c6dc"',
      `BOARD="${board}"`,
    ].join('\n') + '\n',
    { mode: 0o644 },
  );
  await writeFile(
    osReleasePath,
    `IMAGE_ID=${otherBoard}-4.4\nVERSION_ID=fallback-1.2\n`,
    { mode: 0o644 },
  );
  await writeFile(
    mockFlasher,
    [
      '#!/bin/sh',
      'set -eu',
      'fw="$1"',
      'bytes=$(wc -c <"$fw" | tr -d "[:space:]")',
      'if command -v sha256sum >/dev/null 2>&1; then',
      '  digest=$(sha256sum "$fw" | awk "{print \\$1}")',
      'else',
      '  digest=$(shasum -a 256 "$fw" | awk "{print \\$1}")',
      'fi',
      `printf '%s|%s|%s\\n' "$fw" "$bytes" "$digest" > "${flashMarker}"`,
    ].join('\n') + '\n',
    { mode: 0o755 },
  );

  const baseEnv: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    CUNEA_API_KEY_FILE: keyPath,
    CUNEA_RELEASE_FILE: releasePath,
    CUNEA_OS_RELEASE_FILE: osReleasePath,
    CUNEA_OTA_PUBKEY_FILE: join(firmwareDir, 'rootfs-overlay/etc/cunea-ota-root.pub.json'),
    CUNEA_OTA_PQC_VERIFY_CMD: join(dir, 'no-pqc-verifier'),
    CUNEA_OTA_TMPDIR: tmpStage,
    CUNEA_OTA_MIN_BYTES: '16',
    CUNEA_OTA_MAX_BYTES: '4096',
    CUNEA_OTA_FLASH_CMD: mockFlasher,
  };

  // 1. Reject public, loopback, IPv4-mapped IPv6, and empty REMOTE_ADDR (403)
  for (const badAddr of ['8.8.8.8', '127.0.0.1', '::1', '::ffff:192.168.1.9', '']) {
    const { stdout } = await runCgi(cgi, {
      ...baseEnv,
      REMOTE_ADDR: badAddr,
      HTTP_X_API_KEY: validKey,
      REQUEST_METHOD: 'GET',
      QUERY_STRING: 'info=1',
    });
    assert.equal(parseCgi(stdout).statusCode, 403, `Expected 403 for ${badAddr}`);
  }

  // 2. Reject missing, wrong, malformed X-API-Key and unpaired camera (401)
  for (const badKey of ['', wrongKey, 'short', 'g'.repeat(64)]) {
    const { stdout } = await runCgi(cgi, {
      ...baseEnv,
      REMOTE_ADDR: '192.168.1.9',
      HTTP_X_API_KEY: badKey,
      REQUEST_METHOD: 'GET',
      QUERY_STRING: 'info=1',
    });
    assert.equal(parseCgi(stdout).statusCode, 401, `Expected 401 for key=${badKey}`);
  }
  {
    const { stdout } = await runCgi(cgi, {
      ...baseEnv,
      CUNEA_API_KEY_FILE: join(dir, 'missing-key'),
      REMOTE_ADDR: '192.168.1.9',
      HTTP_X_API_KEY: validKey,
      REQUEST_METHOD: 'GET',
      QUERY_STRING: 'info=1',
    });
    assert.equal(parseCgi(stdout).statusCode, 401, 'Expected 401 when unpaired');
  }

  // 3. GET ?info=1 returns accurate release metadata on IPv4 & IPv6 private LAN
  for (const lanAddr of ['192.168.1.9', 'fe80::1234', 'fd98::1']) {
    const { stdout } = await runCgi(cgi, {
      ...baseEnv,
      REMOTE_ADDR: lanAddr,
      HTTP_X_API_KEY: validKey,
      REQUEST_METHOD: 'GET',
      QUERY_STRING: 'info=1',
    });
    const res = parseCgi(stdout);
    assert.equal(res.statusCode, 200, `Expected 200 for ${lanAddr}`);
    assert.deepEqual(res.json, {
      supported: true,
      board,
      version: '0.1.0',
      upstreamCommit: 'e76c6dc',
      otaReady: true,
      pqSigning: {
        algorithm: 'hybrid-ed25519-ml-dsa-65',
        pinnedKeyId: 'cunea-pq-3f5d64479f4cf5a9',
        onDeviceVerifier: false,
        antiRollback: true,
      },
    });
  }

  // 4. GET ?info=1 falls back to /etc/os-release when /etc/cunea-release is absent
  {
    const { stdout } = await runCgi(cgi, {
      ...baseEnv,
      CUNEA_RELEASE_FILE: join(dir, 'no-cunea-release'),
      REMOTE_ADDR: '10.0.0.5',
      HTTP_X_API_KEY: validKey,
      REQUEST_METHOD: 'GET',
      QUERY_STRING: 'info=1',
    });
    const res = parseCgi(stdout);
    assert.equal(res.statusCode, 200);
    assert.equal(res.json.board, otherBoard);
    assert.equal(res.json.version, 'fallback-1.2');
    assert.equal(res.json.upstreamCommit, 'unknown');
  }

  const payload = Buffer.from('CUNEA-SLIM-THINGINO-VERIFIED-OTA-IMAGE-PAYLOAD-0123456789');
  const payloadSha = createHash('sha256').update(payload).digest('hex');
  const wrongSha = '0'.repeat(64);

  // 5. Reject browser cross-origin POST (403)
  {
    const { stdout } = await runCgi(
      cgi,
      {
        ...baseEnv,
        REMOTE_ADDR: '192.168.1.9',
        HTTP_X_API_KEY: validKey,
        HTTP_ORIGIN: 'https://evil.example',
        REQUEST_METHOD: 'POST',
        QUERY_STRING: `sha256=${payloadSha}&board=${board}`,
        CONTENT_LENGTH: String(payload.length),
      },
      payload,
    );
    assert.equal(parseCgi(stdout).statusCode, 403);
  }

  // 6. Reject mismatched board (409 Conflict)
  {
    const { stdout } = await runCgi(
      cgi,
      {
        ...baseEnv,
        REMOTE_ADDR: '192.168.1.9',
        HTTP_X_API_KEY: validKey,
        REQUEST_METHOD: 'POST',
        QUERY_STRING: `sha256=${payloadSha}&board=${otherBoard}`,
        CONTENT_LENGTH: String(payload.length),
      },
      payload,
    );
    assert.equal(parseCgi(stdout).statusCode, 409);
  }

  // 7. Reject oversized payload (413 Payload Too Large)
  {
    const { stdout } = await runCgi(
      cgi,
      {
        ...baseEnv,
        REMOTE_ADDR: '192.168.1.9',
        HTTP_X_API_KEY: validKey,
        REQUEST_METHOD: 'POST',
        QUERY_STRING: `sha256=${payloadSha}&board=${board}`,
        CONTENT_LENGTH: '8192',
      },
      payload,
    );
    assert.equal(parseCgi(stdout).statusCode, 413);
  }

  // 8. Reject tampered SHA-256 (400) and verify temp file is cleaned up
  {
    const { stdout } = await runCgi(
      cgi,
      {
        ...baseEnv,
        REMOTE_ADDR: '192.168.1.9',
        HTTP_X_API_KEY: validKey,
        REQUEST_METHOD: 'POST',
        QUERY_STRING: `sha256=${wrongSha}&board=${board}`,
        CONTENT_LENGTH: String(payload.length),
      },
      payload,
    );
    assert.equal(parseCgi(stdout).statusCode, 400);
    const leftover = (await readdir(tmpStage)).filter((f) => f.startsWith('cunea-ota.'));
    assert.deepEqual(leftover, [], `Expected temp files cleaned up, found: ${leftover.join(', ')}`);
  }

  // 8b. Reject malformed base64 PQ signature headers even without on-device verifier (400)
  for (const badHeader of [
    { HTTP_X_CUNEA_SIG_ED25519: 'not!valid@base64$(id)' },
    { HTTP_X_CUNEA_SIG_MLDSA65: 'bad===padding' },
  ] as Record<string, string>[]) {
    const { stdout } = await runCgi(
      cgi,
      {
        ...baseEnv,
        ...badHeader,
        REMOTE_ADDR: '192.168.1.9',
        HTTP_X_API_KEY: validKey,
        REQUEST_METHOD: 'POST',
        QUERY_STRING: `sha256=${payloadSha}&board=${board}`,
        CONTENT_LENGTH: String(payload.length),
      },
      payload,
    );
    assert.equal(parseCgi(stdout).statusCode, 400);
  }

  // Flasher must NEVER have been invoked by any rejected request
  await assert.rejects(stat(flashMarker), { code: 'ENOENT' });

  // 9. Valid POST returns 202 Accepted and invokes flasher with verified staged firmware
  {
    const { stdout } = await runCgi(
      cgi,
      {
        ...baseEnv,
        REMOTE_ADDR: 'fe80::1234',
        HTTP_X_API_KEY: validKey,
        REQUEST_METHOD: 'POST',
        QUERY_STRING: `sha256=${payloadSha}&board=${board}`,
        CONTENT_LENGTH: String(payload.length),
      },
      payload,
    );
    const res = parseCgi(stdout);
    assert.equal(res.statusCode, 202);
    assert.deepEqual(res.json, {
      ok: true,
      status: 'flashing',
      board,
      sha256: payloadSha,
      bytes: payload.length,
      pqVerified: false,
    });

    const recorded = (await waitForFile(flashMarker)).trim();
    const [stagedPath, recordedBytes, recordedDigest] = recorded.split('|');
    assert(stagedPath?.startsWith(join(tmpStage, 'cunea-ota.')), `Unexpected staged path: ${stagedPath}`);
    assert.equal(recordedBytes, String(payload.length));
    assert.equal(recordedDigest, payloadSha);
  }
});

test('cunea-ota.cgi reports pqSigning metadata, enforces semver anti-rollback, and verifies hybrid Ed25519 + ML-DSA-65 signatures on-device', async (t) => {
  const dir = await scratch(t, 'cunea-ota-pqc-test-');
  const tmpStage = join(dir, 'stage');
  await mkdir(tmpStage, { recursive: true });

  const cgi = join(firmwareDir, 'rootfs-overlay/var/www/x/cunea-ota.cgi');
  const pqcSignScript = join(firmwareDir, 'scripts/pqc-sign.mjs');
  const keyPath = join(dir, 'thingino-api.key');
  const releasePath = join(dir, 'cunea-release');
  const flashMarker = join(dir, 'flasher-invoked.txt');
  const mockFlasher = join(dir, 'mock-flasher.sh');
  const pqcVerifierWrapper = join(dir, 'cunea-pqc-verify');
  const privKeyPath = join(dir, 'test-root.priv.json');
  const pubKeyPath = join(dir, 'test-root.pub.json');

  const validKey = 'c'.repeat(64);
  const board = 'wyze_cam4_t41nq_os04d10_atbm6062s';
  const filename = `cunea-slim-${board}.bin`;
  const fwFilePath = join(dir, filename);
  const sigFilePath = `${fwFilePath}.cuneasig.json`;

  await writeFile(keyPath, `${validKey}\n`, { mode: 0o600 });
  await writeFile(
    releasePath,
    [
      'CUNEA_FIRMWARE_NAME="Cunea Slim-Thingino"',
      'CUNEA_FIRMWARE_VERSION="0.7.1"',
      'UPSTREAM_COMMIT="e76c6dc"',
      `BOARD="${board}"`,
    ].join('\n') + '\n',
    { mode: 0o644 },
  );
  await writeFile(
    mockFlasher,
    `#!/bin/sh\nset -eu\nprintf '%s\\n' "$1" > "${flashMarker}"\n`,
    { mode: 0o755 },
  );
  await writeFile(
    pqcVerifierWrapper,
    `#!/bin/sh\nexec "${process.execPath}" "${pqcSignScript}" "$@"\n`,
    { mode: 0o755 },
  );

  // Generate a fresh hybrid Ed25519 + NIST FIPS 204 ML-DSA-65 test keypair
  const keygenOut = await run(
    process.execPath,
    [pqcSignScript, 'keygen', '--out', privKeyPath, '--pub-out', pubKeyPath, '--label', 'test-pq-root'],
    { encoding: 'utf8' },
  );
  const keygenInfo = JSON.parse(keygenOut.stdout) as { keyId: string };
  assert.match(keygenInfo.keyId, /^cunea-pq-[0-9a-f]{16}$/);

  // Create and sign a v0.8.0 firmware image
  const payload = Buffer.from('CUNEA-SLIM-THINGINO-PQ-SIGNED-FIRMWARE-IMAGE-V080-0123456789');
  await writeFile(fwFilePath, payload);
  await run(
    process.execPath,
    [
      pqcSignScript,
      'sign',
      '--file',
      fwFilePath,
      '--board',
      board,
      '--version',
      'v0.8.0',
      '--key',
      privKeyPath,
      '--out',
      sigFilePath,
    ],
    { encoding: 'utf8' },
  );
  const manifest = JSON.parse(await readFile(sigFilePath, 'utf8')) as {
    keyId: string;
    version: string;
    filename: string;
    sha256: string;
    signatures: { ed25519: string; mlDsa65: string };
  };

  const baseEnv: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    CUNEA_API_KEY_FILE: keyPath,
    CUNEA_RELEASE_FILE: releasePath,
    CUNEA_OTA_PUBKEY_FILE: pubKeyPath,
    CUNEA_OTA_PQC_VERIFY_CMD: pqcVerifierWrapper,
    CUNEA_OTA_TMPDIR: tmpStage,
    CUNEA_OTA_MIN_BYTES: '16',
    CUNEA_OTA_MAX_BYTES: '4096',
    CUNEA_OTA_FLASH_CMD: mockFlasher,
  };

  // 1. GET ?info=1 reports pqSigning metadata with pinnedKeyId and onDeviceVerifier: true
  {
    const { stdout } = await runCgi(cgi, {
      ...baseEnv,
      REMOTE_ADDR: '192.168.1.9',
      HTTP_X_API_KEY: validKey,
      REQUEST_METHOD: 'GET',
      QUERY_STRING: 'info=1',
    });
    const res = parseCgi(stdout);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json.pqSigning, {
      algorithm: 'hybrid-ed25519-ml-dsa-65',
      pinnedKeyId: keygenInfo.keyId,
      onDeviceVerifier: true,
      antiRollback: true,
    });
  }

  // 1b. GET ?info=1 reports pinnedKeyId: "none" when pubkey file is missing
  {
    const { stdout } = await runCgi(cgi, {
      ...baseEnv,
      CUNEA_OTA_PUBKEY_FILE: join(dir, 'missing-pub.json'),
      REMOTE_ADDR: '192.168.1.9',
      HTTP_X_API_KEY: validKey,
      REQUEST_METHOD: 'GET',
      QUERY_STRING: 'info=1',
    });
    const res = parseCgi(stdout);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json.pqSigning, {
      algorithm: 'hybrid-ed25519-ml-dsa-65',
      pinnedKeyId: 'none',
      onDeviceVerifier: true,
      antiRollback: true,
    });
  }

  // 2. Reject semver rollback (v0.6.0 on a 0.7.1 camera -> 409 Conflict)
  {
    const { stdout } = await runCgi(
      cgi,
      {
        ...baseEnv,
        REMOTE_ADDR: '192.168.1.9',
        HTTP_X_API_KEY: validKey,
        REQUEST_METHOD: 'POST',
        QUERY_STRING: `sha256=${manifest.sha256}&board=${board}`,
        CONTENT_LENGTH: String(payload.length),
        HTTP_X_CUNEA_VERSION: 'v0.6.0',
        HTTP_X_CUNEA_KEY_ID: manifest.keyId,
        HTTP_X_CUNEA_FILENAME: manifest.filename,
        HTTP_X_CUNEA_SIG_ED25519: manifest.signatures.ed25519,
        HTTP_X_CUNEA_SIG_MLDSA65: manifest.signatures.mlDsa65,
      },
      payload,
    );
    const res = parseCgi(stdout);
    assert.equal(res.statusCode, 409);
    assert.match(String(res.json.error), /Rollback rejected/i);
  }

  // 3. Reject missing PQ headers when on-device verifier is present (403 Forbidden)
  {
    const { stdout } = await runCgi(
      cgi,
      {
        ...baseEnv,
        REMOTE_ADDR: '192.168.1.9',
        HTTP_X_API_KEY: validKey,
        REQUEST_METHOD: 'POST',
        QUERY_STRING: `sha256=${manifest.sha256}&board=${board}`,
        CONTENT_LENGTH: String(payload.length),
      },
      payload,
    );
    assert.equal(parseCgi(stdout).statusCode, 403);
  }

  // 4. Reject tampered ML-DSA-65 PQ signature (403 Forbidden, no flasher invoked, temp files cleaned up)
  {
    const orig = manifest.signatures.mlDsa65;
    const tamperedPqSig = (orig[0] === 'A' ? 'B' : 'A') + orig.slice(1);
    const { stdout } = await runCgi(
      cgi,
      {
        ...baseEnv,
        REMOTE_ADDR: '192.168.1.9',
        HTTP_X_API_KEY: validKey,
        REQUEST_METHOD: 'POST',
        QUERY_STRING: `sha256=${manifest.sha256}&board=${board}`,
        CONTENT_LENGTH: String(payload.length),
        HTTP_X_CUNEA_VERSION: manifest.version,
        HTTP_X_CUNEA_KEY_ID: manifest.keyId,
        HTTP_X_CUNEA_FILENAME: manifest.filename,
        HTTP_X_CUNEA_SIG_ED25519: manifest.signatures.ed25519,
        HTTP_X_CUNEA_SIG_MLDSA65: tamperedPqSig,
      },
      payload,
    );
    const res = parseCgi(stdout);
    assert.equal(res.statusCode, 403);
    assert.equal(res.json.error, 'Post-quantum hybrid signature verification failed; staged firmware deleted.');
    const leftover = (await readdir(tmpStage)).filter((f) => f.startsWith('cunea-ota'));
    assert.deepEqual(leftover, [], `Expected staged files cleaned up, found: ${leftover.join(', ')}`);
  }

  // Flasher must NEVER have been invoked by any rejected request
  await assert.rejects(stat(flashMarker), { code: 'ENOENT' });

  // 5. Valid hybrid Ed25519 + ML-DSA-65 signature -> 202 Accepted (pqVerified: true) and flasher invoked
  {
    const { stdout } = await runCgi(
      cgi,
      {
        ...baseEnv,
        REMOTE_ADDR: 'fe80::1234',
        HTTP_X_API_KEY: validKey,
        REQUEST_METHOD: 'POST',
        QUERY_STRING: `sha256=${manifest.sha256}&board=${board}`,
        CONTENT_LENGTH: String(payload.length),
        HTTP_X_CUNEA_VERSION: manifest.version,
        HTTP_X_CUNEA_KEY_ID: manifest.keyId,
        HTTP_X_CUNEA_FILENAME: manifest.filename,
        HTTP_X_CUNEA_SIG_ED25519: manifest.signatures.ed25519,
        HTTP_X_CUNEA_SIG_MLDSA65: manifest.signatures.mlDsa65,
      },
      payload,
    );
    const res = parseCgi(stdout);
    assert.equal(res.statusCode, 202);
    assert.deepEqual(res.json, {
      ok: true,
      status: 'flashing',
      board,
      sha256: manifest.sha256,
      bytes: payload.length,
      pqVerified: true,
    });

    const stagedPath = (await waitForFile(flashMarker)).trim();
    assert(stagedPath.startsWith(join(tmpStage, 'cunea-ota.')), `Unexpected staged path: ${stagedPath}`);
    const leftoverSigs = (await readdir(tmpStage)).filter((f) => f.startsWith('cunea-ota-sig.'));
    assert.deepEqual(leftoverSigs, [], `Expected temp sig manifests cleaned up, found: ${leftoverSigs.join(', ')}`);
  }
});

test('firmware/ contains zero private brand, home path, personal IP, or MAC leaks', async () => {
  const legacyBrandRe = new RegExp('ter' + 'so', 'i');
  const homePathRe = new RegExp('/' + '(?:Users|home)/', 'i');
  const macRe = /(?<![\da-f])(?:[\da-f]{2}([:-])(?:[\da-f]{2}\1){4}[\da-f]{2})(?![\da-f])/i;
  const privateIpv4Re = /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/;

  let fileCount = 0;
  for await (const rel of walkFiles(firmwareDir)) {
    fileCount += 1;
    assert.doesNotMatch(rel, legacyBrandRe, `Forbidden brand in path: ${rel}`);
    const text = await readFile(join(firmwareDir, rel), 'utf8');
    assert.doesNotMatch(text, legacyBrandRe, `Forbidden brand in ${rel}`);
    assert.doesNotMatch(text, homePathRe, `Home path leak in ${rel}`);
    assert.doesNotMatch(text, macRe, `MAC address leak in ${rel}`);
    assert.doesNotMatch(text, privateIpv4Re, `Private IPv4 leak in ${rel}`);
  }
  assert(fileCount >= 14, `Expected at least 14 firmware files, found ${fileCount}`);
});
