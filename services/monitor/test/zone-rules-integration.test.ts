import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { MonitorSnapshot } from '@cunea/shared';
import type { PublicVisionStatus } from '../src/cloud-vision.ts';
import type { PrivacyPosture } from '../src/privacy-telemetry.ts';
import type { VlmZoneRule, ZoneRuleEvaluationResult } from '../src/zone-rules.ts';

const LOOPBACK = '127.0.0.1';
const pathTo = (file: string) => new URL(file, import.meta.url).href;
const VIEWER_HEADERS = { 'X-Cunea-Client': '1' };

interface RecordedVlmRequest {
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown>;
}

interface SerializedZoneRule extends VlmZoneRule {
  motionGated: boolean;
}

interface ProviderResponse extends PublicVisionStatus {
  activeTier: PublicVisionStatus['tierActive'];
  usage: PublicVisionStatus['usage'] & { checksToday: number };
}

function makeTestJpeg(width: number, height: number, bgColor: string, boxColor: string): Buffer {
  return execFileSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      `color=c=${bgColor}:s=${width}x${height}:d=0.1`,
      '-vf',
      `drawbox=x=160:y=72:w=256:h=180:color=${boxColor}:t=fill`,
      '-frames:v',
      '1',
      '-q:v',
      '4',
      '-f',
      'image2pipe',
      '-vcodec',
      'mjpeg',
      'pipe:1',
    ],
    { maxBuffer: 8 * 1024 * 1024 },
  );
}

function readJpegDimensions(jpeg: Uint8Array): { width: number; height: number } {
  assert.equal(jpeg[0], 0xff);
  assert.equal(jpeg[1], 0xd8);
  let offset = 2;
  while (offset + 8 < jpeg.length) {
    if (jpeg[offset] !== 0xff) {
      offset++;
      continue;
    }
    const marker = jpeg[offset + 1];
    offset += 2;
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    const length = (jpeg[offset] << 8) | jpeg[offset + 1];
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      const height = (jpeg[offset + 3] << 8) | jpeg[offset + 4];
      const width = (jpeg[offset + 5] << 8) | jpeg[offset + 6];
      return { width, height };
    }
    offset += length;
  }
  throw new Error('Could not find JPEG SOF marker.');
}

function extractImageDataUrl(body: Record<string, unknown>): string | null {
  const messages = body.messages;
  if (!Array.isArray(messages)) return null;
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const content = (msg as Record<string, unknown>).content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part && typeof part === 'object' && (part as Record<string, unknown>).type === 'image_url') {
        const imageUrl = (part as Record<string, unknown>).image_url as Record<string, unknown> | undefined;
        if (typeof imageUrl?.url === 'string') return imageUrl.url;
      }
    }
  }
  return null;
}

async function listen(server: ReturnType<typeof createTcpServer>) {
  server.listen(0, LOOPBACK);
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

async function waitFor(check: () => unknown | Promise<unknown>, failure: string, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(50);
  }
  assert.fail(failure);
}

async function startMockVlm(t: TestContext) {
  const requests: RecordedVlmRequest[] = [];
  let replyFn: (req: RecordedVlmRequest) => string = () => JSON.stringify({ ok: true });

  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const parsedBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      const recorded: RecordedVlmRequest = {
        url: req.url ?? '',
        headers: req.headers,
        body: parsedBody,
      };
      requests.push(recorded);
      const content = replyFn(recorded);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-mock-zone',
          choices: [{ index: 0, message: { role: 'assistant', content } }],
        }),
      );
    });
  });

  server.listen(0, LOOPBACK);
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  t.after(async () => {
    server.close();
    server.closeAllConnections?.();
  });

  return {
    baseUrl: `http://${LOOPBACK}:${port}/v1`,
    requests,
    setReply(fn: (req: RecordedVlmRequest) => string) {
      replyFn = fn;
    },
  };
}

async function startMonitor(
  t: TestContext,
  home: string,
  options: { env?: NodeJS.ProcessEnv; liveFrameJpeg?: Buffer } = {},
) {
  const reservation = createTcpServer();
  const port = await listen(reservation);
  await new Promise<void>((resolve) => reservation.close(() => resolve()));

  const entry = pathTo('../src/server.ts');
  const frameB64 = options.liveFrameJpeg ? options.liveFrameJpeg.toString('base64') : null;
  const sessionFfmpegStub = frameB64
    ? `
      const jpeg = Buffer.from(${JSON.stringify(frameB64)}, 'base64');
      export const readFrames = (_input, sampleMs, onFrame) => {
        let frameMs = 0;
        const timer = setInterval(() => { onFrame({ jpeg, frameMs }); frameMs += sampleMs; }, 50);
        return () => clearInterval(timer);
      };
    `
    : `
      import { readFileSync } from 'node:fs';
      const jpeg = readFileSync(new URL(${JSON.stringify(pathTo('../../../fixtures/poster.jpg'))}));
      export const readFrames = (_input, sampleMs, onFrame) => {
        let frameMs = 0;
        const timer = setInterval(() => { onFrame({ jpeg, frameMs }); frameMs += sampleMs; }, 50);
        return () => clearInterval(timer);
      };
    `;

  const replacements: [string, string, string][] = [
    [entry, 'node:fs/promises', `
      export { readFile } from 'node:fs/promises';
      import { stat as realStat } from 'node:fs/promises';
      export const stat = (path) => path.endsWith('/viewer/dist/index.html') ? Promise.resolve({}) : realStat(path);
    `],
    [entry, './rtsp-probe.ts', `
      export const verifyCameraStream = async () => 'rtsp://127.0.0.1:8554/fixture';
      export const relayRtspTls = async () => {};
    `],
    [entry, './go2rtc.ts', `
      export const startGo2rtc = async () => ({
        running: true,
        rtspUrl: 'rtsp://127.0.0.1:8554/fixture',
        stop: async () => {},
        setSoothingAudio: async () => {},
      });
    `],
    [pathTo('../src/session.ts'), './ffmpeg.ts', sessionFfmpegStub],
    [pathTo('../src/audio-monitor.ts'), 'node:child_process', `
      import { EventEmitter } from 'node:events';
      import { PassThrough } from 'node:stream';
      export const spawn = () => {
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.kill = () => { queueMicrotask(() => child.emit('close')); return true; };
        return child;
      };
    `],
  ];

  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { registerHooks } from 'node:module';
    const replacements = ${JSON.stringify(replacements)};
    registerHooks({ resolve(specifier, context, next) {
      const match = replacements.find(([parent, name]) => parent === context.parentURL && name === specifier);
      return match ? { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(match[2]) }
        : next(specifier, context);
    } });
    await import(${JSON.stringify(entry)});
  `], {
    env: {
      HOME: home,
      PORT: String(port),
      PATH: process.env.PATH,
      ALERT_MAC_ENABLED: 'false',
      ...options.env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const closed = once(child, 'close');
  t.after(async () => {
    child.kill();
    await closed;
  });

  const { stdout, stderr } = child;
  assert(stdout && stderr);
  let errors = '';
  stderr.setEncoding('utf8').on('data', (chunk) => { errors += chunk; });

  const origin = `http://${LOOPBACK}:${port}`;
  await new Promise<void>((resolve, reject) => {
    let output = '';
    stdout.setEncoding('utf8').on('data', (chunk) => {
      output += chunk;
      if (output.includes(origin)) resolve();
    });
    child.once('error', reject);
    child.once('exit', () => reject(new Error(errors || 'Monitor exited before listening.')));
  });

  function rawFetch(path: string, init: RequestInit = {}) {
    return fetch(origin + path, { signal: AbortSignal.timeout(10_000), ...init });
  }

  async function api<T>(
    path: string,
    expectedStatus = 200,
    method = 'GET',
    body?: unknown,
    headers: Record<string, string> = VIEWER_HEADERS,
  ): Promise<{ status: number; data: T; rawText: string }> {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const response = await rawFetch(path, {
      method,
      body: payload,
      headers: {
        ...(payload !== undefined && { 'Content-Type': 'application/json' }),
        ...headers,
      },
    });
    const rawText = await response.text();
    assert.equal(
      response.status,
      expectedStatus,
      `${method} ${path} expected ${expectedStatus}, got ${response.status}: ${rawText}`,
    );
    return {
      status: response.status,
      data: JSON.parse(rawText) as T,
      rawText,
    };
  }

  return { origin, rawFetch, api };
}

test('Vision provider config, SSRF rejection, CSRF guards, and zero API key leakage', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'cunea-zone-int-provider-'));
  t.after(() => rm(home, { recursive: true, force: true }));

  const mockVlm = await startMockVlm(t);
  const monitor = await startMonitor(t, home);

  // Initial unconfigured status
  const initial = await monitor.api<ProviderResponse>('/api/vision/provider');
  assert.equal(initial.data.tierActive, 'unconfigured');
  assert.equal(initial.data.activeTier, 'unconfigured');
  assert.equal(initial.data.cloud.enabled, false);
  assert.equal(initial.data.cloud.hasApiKey, false);
  assert.equal(initial.data.local.configured, false);
  assert.equal(initial.data.usage.checksToday, 0);

  // CSRF / viewer header enforcement on writes
  await monitor.api('/api/vision/provider', 403, 'POST', { enabled: false }, {});
  await monitor.api('/api/zone-rules/compile', 403, 'POST', { naturalPrompt: 'Watch crib' }, {});
  await monitor.api('/api/zone-rules/rule-1', 403, 'POST', { enabled: false }, {});
  await monitor.api('/api/zone-rules/rule-1/evaluate', 403, 'POST', { force: true }, {});
  await monitor.api('/api/zone-rules/rule-1', 403, 'DELETE', undefined, {});
  await monitor.api('/api/vision/provider', 403, 'GET', undefined, { Origin: 'https://evil.example' });

  // Method enforcement
  await monitor.api('/api/vision/provider', 405, 'DELETE');
  await monitor.api('/api/zone-rules', 405, 'POST', {});
  await monitor.api('/api/zone-rules/compile', 405, 'GET');

  // SSRF / invalid cloud vision URL rejections -> 400
  const blockedUrls = [
    'http://vision.example.com/v1',
    `https://${['10', '0', '0', '5'].join('.')}/v1`,
    `https://${['169', '254', '169', '254'].join('.')}/latest/meta-data`,
    `https://${['192', '168', '1', '42'].join('.')}/v1`,
    'https://metadata.google.internal/v1',
  ];
  for (const baseUrl of blockedUrls) {
    await monitor.api('/api/vision/provider', 400, 'POST', {
      enabled: true,
      baseUrl,
      model: 'gpt-4o-mini',
    });
  }

  // Enabling without model or baseUrl -> 400
  await monitor.api('/api/vision/provider', 400, 'POST', { enabled: true, baseUrl: mockVlm.baseUrl, model: '' });

  // Valid Cloud Vision config (loopback mock) — API key must NEVER leak back
  const syntheticApiKey = ['vision', 'synthetic', 'token', '99182'].join('-');
  const saved = await monitor.api<ProviderResponse>('/api/vision/provider', 200, 'POST', {
    enabled: true,
    baseUrl: mockVlm.baseUrl,
    model: 'vision-frontier-mock',
    apiKey: syntheticApiKey,
    maxChecksPerDay: 25,
    zeroRetention: true,
  });
  assert.equal(saved.data.tierActive, 'cloud');
  assert.equal(saved.data.activeTier, 'cloud');
  assert.equal(saved.data.cloud.enabled, true);
  assert.equal(saved.data.cloud.hasApiKey, true);
  assert.equal(saved.data.cloud.baseUrl, mockVlm.baseUrl);
  assert.equal(saved.data.cloud.model, 'vision-frontier-mock');
  assert.equal(saved.data.cloud.maxChecksPerDay, 25);
  assert.equal(saved.rawText.includes(syntheticApiKey), false);

  // Subsequent GET and partial POST without apiKey must preserve hasApiKey and never leak key
  const fetched = await monitor.api<ProviderResponse>('/api/vision/provider');
  assert.equal(fetched.data.cloud.hasApiKey, true);
  assert.equal(fetched.rawText.includes(syntheticApiKey), false);

  const partial = await monitor.api<ProviderResponse>('/api/vision/provider', 200, 'POST', {
    maxChecksPerDay: 40,
  });
  assert.equal(partial.data.cloud.hasApiKey, true);
  assert.equal(partial.data.cloud.maxChecksPerDay, 40);
  assert.equal(partial.rawText.includes(syntheticApiKey), false);
});

test('Zone rules full CRUD, compile, cropped evaluation, motion gate, privacy telemetry, and alerts', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'cunea-zone-int-crud-'));
  t.after(() => rm(home, { recursive: true, force: true }));

  const frameA = makeTestJpeg(640, 360, '0x223344', '0xddccbb');
  const frameB = makeTestJpeg(640, 360, '0x223344', '0x11aa33');
  const mockVlm = await startMockVlm(t);
  const monitor = await startMonitor(t, home);

  // Configure Cloud Vision pointing at loopback mock VLM
  const syntheticApiKey = ['vision', 'synthetic', 'token', '55443'].join('-');
  await monitor.api<ProviderResponse>('/api/vision/provider', 200, 'POST', {
    enabled: true,
    baseUrl: mockVlm.baseUrl,
    model: 'vision-frontier-mock',
    apiKey: syntheticApiKey,
    maxChecksPerDay: 50,
    zeroRetention: true,
  });

  // Configure Night Shift so alert dispatch records escalation state
  await monitor.api('/api/nursery/shift', 200, 'POST', {
    enabled: true,
    escalationSeconds: 60,
    caregivers: [
      { id: 'cg-1', name: 'Parent A' },
      { id: 'cg-2', name: 'Parent B' },
    ],
    shifts: [
      { caregiverId: 'cg-1', startHour: 0, endHour: 24 },
    ],
  });

  // 1. Compile rule WITHOUT a camera frame (should still succeed with default or supplied zoneRect)
  mockVlm.setReply(() =>
    JSON.stringify({
      name: 'Porch Package Watch',
      zoneLabel: 'Front porch mat',
      evaluationPrompt: 'Is a delivery package visible on the front porch mat?',
      action: 'log_event',
      triggerMode: 'motion_gated',
      minConfidence: 0.7,
      holdChecks: 1,
      cooldownSeconds: 60,
    }),
  );

  const compiledNoFrame = await monitor.api<{ rule: SerializedZoneRule }>(
    '/api/zone-rules/compile',
    201,
    'POST',
    {
      cameraId: 'porch-cam',
      naturalPrompt: 'Watch the front porch mat and log when a package is delivered',
    },
  );
  assert.equal(compiledNoFrame.data.rule.cameraId, 'porch-cam');
  assert.equal(compiledNoFrame.data.rule.name, 'Porch Package Watch');
  assert.deepEqual(compiledNoFrame.data.rule.zoneRect, { x: 0, y: 0, width: 1, height: 1 });
  assert.equal(compiledNoFrame.data.rule.motionGated, true);

  // 2. Compile Keekaroo rule WITH jpegBase64 frame and auto-grounded zoneRect
  mockVlm.setReply(() =>
    JSON.stringify({
      name: 'Keekaroo Belt Check',
      zoneLabel: 'Keekaroo changing pad',
      evaluationPrompt: 'Is a baby on the Keekaroo pad without the safety strap buckled?',
      action: 'alert',
      triggerMode: 'motion_gated',
      minConfidence: 0.75,
      holdChecks: 1,
      cooldownSeconds: 0,
      zoneRect: { x: 0.25, y: 0.2, width: 0.4, height: 0.5 },
    }),
  );

  const compiledWithFrame = await monitor.api<{ rule: SerializedZoneRule }>(
    '/api/zone-rules/compile',
    201,
    'POST',
    {
      cameraId: 'nursery-cam',
      naturalPrompt: 'I have a Keekaroo pad zone — track it and alert when baby has no belt',
      jpegBase64: frameA.toString('base64'),
    },
  );
  const keekarooRule = compiledWithFrame.data.rule;
  assert.equal(keekarooRule.cameraId, 'nursery-cam');
  assert.equal(keekarooRule.name, 'Keekaroo Belt Check');
  assert.deepEqual(keekarooRule.zoneRect, { x: 0.25, y: 0.2, width: 0.4, height: 0.5 });

  // 3. List all rules and filter by cameraId
  const allRules = await monitor.api<{ rules: SerializedZoneRule[] }>('/api/zone-rules');
  assert.equal(allRules.data.rules.length, 2);
  const filteredRules = await monitor.api<{ rules: SerializedZoneRule[] }>('/api/zone-rules?cameraId=nursery-cam');
  assert.equal(filteredRules.data.rules.length, 1);
  assert.equal(filteredRules.data.rules[0].id, keekarooRule.id);

  // 4. Update rule fields + 404 on unknown ID
  await monitor.api('/api/zone-rules/nonexistent-rule-id', 404, 'POST', { enabled: false });
  const updated = await monitor.api<{ rule: SerializedZoneRule }>(
    `/api/zone-rules/${keekarooRule.id}`,
    200,
    'POST',
    {
      name: 'Keekaroo Safety Belt Alert',
      cooldownSeconds: 0,
      holdChecks: 1,
      enabled: true,
    },
  );
  assert.equal(updated.data.rule.name, 'Keekaroo Safety Belt Alert');

  // 5. Evaluate without any frame available -> 400; unknown rule -> 404
  await monitor.api(`/api/zone-rules/${keekarooRule.id}/evaluate`, 400, 'POST', { force: true });
  await monitor.api('/api/zone-rules/nonexistent-rule-id/evaluate', 404, 'POST', {
    force: true,
    jpegBase64: frameA.toString('base64'),
  });

  // 6. Evaluate with frameA (force: true) -> cropped JPEG sent, alert emitted, privacy telemetry updated
  const vlmCallsBeforeEval = mockVlm.requests.length;
  mockVlm.setReply(() =>
    JSON.stringify({
      subjectPresent: true,
      conditionMet: true,
      confidence: 0.96,
      reason: 'Baby is on the Keekaroo pad with the safety strap unbuckled.',
    }),
  );

  const eval1 = await monitor.api<{
    evaluation: ZoneRuleEvaluationResult & { alertTriggered: boolean };
    rule: SerializedZoneRule;
  }>(`/api/zone-rules/${keekarooRule.id}/evaluate`, 200, 'POST', {
    force: true,
    jpegBase64: frameA.toString('base64'),
  });

  assert.equal(eval1.data.evaluation.skippedByMotionGate, false);
  assert.equal(eval1.data.evaluation.conditionMet, true);
  assert.equal(eval1.data.evaluation.shouldAlert, true);
  assert.equal(eval1.data.evaluation.alertTriggered, true);
  assert.equal(eval1.data.evaluation.tier, 'cloud');
  assert.ok(eval1.data.evaluation.croppedBytes > 0);
  assert.equal(eval1.data.rule.triggerCount, 1);
  assert.equal(eval1.data.rule.lastVerdict?.conditionMet, true);

  // Confirm cropped image dimensions sent to VLM were smaller than full 640x360 frame
  assert.equal(mockVlm.requests.length, vlmCallsBeforeEval + 1);
  const evalReq = mockVlm.requests.at(-1)!;
  assert.equal(evalReq.headers['x-cunea-zero-retention'], '1');
  assert.equal(evalReq.headers['x-cunea-frame-scope'], 'cropped-zone');
  const dataUrl = extractImageDataUrl(evalReq.body);
  assert(dataUrl && dataUrl.startsWith('data:image/jpeg;base64,'));
  const sentBytes = Buffer.from(dataUrl.slice('data:image/jpeg;base64,'.length), 'base64');
  const sentDims = readJpegDimensions(sentBytes);
  assert.ok(sentDims.width < 640 && sentDims.height < 360, `Expected cropped dims < 640x360, got ${sentDims.width}x${sentDims.height}`);

  // Privacy posture transparently accounts for external cloud bytes
  const posture = await monitor.api<PrivacyPosture>('/api/privacy/posture');
  assert.equal(posture.data.airGapped, false);
  assert.ok(posture.data.externalCloudBytes >= eval1.data.evaluation.croppedBytes);
  assert.ok(posture.data.externalDestinations.some((dest) => dest.startsWith('vision-cloud:')));

  // Vision provider usage counter incremented
  const providerAfter = await monitor.api<ProviderResponse>('/api/vision/provider');
  assert.ok(providerAfter.data.usage.cloudChecksToday >= 3);
  assert.equal(providerAfter.data.usage.checksToday, providerAfter.data.usage.cloudChecksToday);

  // Spatial event + Night Shift alert pipeline received the alert
  const mcpEvents = await monitor.api<{ result: { content: Array<{ text: string }> } }>(
    '/api/mcp',
    200,
    'POST',
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_recent_events', arguments: { limit: 10 } } },
  );
  const eventsPayload = JSON.parse(mcpEvents.data.result.content[0].text) as Array<{ kind: string; summary: string }>;
  assert.ok(
    eventsPayload.some((ev) => ev.kind === 'zone_rule_alert' && ev.summary.includes('Keekaroo Safety Belt Alert')),
    'Expected zone_rule_alert spatial event',
  );
  const shiftState = await monitor.api<{ pending: Array<{ kind: string; message: string }> }>('/api/nursery/shift');
  assert.ok(
    shiftState.data.pending.some((item) => item.kind === 'zone_rule'),
    'Expected nightShift escalation for zone_rule alert',
  );

  // 7. Motion-gating: identical frame with force: false incurs 0 VLM calls
  const vlmCallsBeforeStatic = mockVlm.requests.length;
  const evalStatic = await monitor.api<{
    evaluation: ZoneRuleEvaluationResult;
    rule: SerializedZoneRule;
  }>(`/api/zone-rules/${keekarooRule.id}/evaluate`, 200, 'POST', {
    force: false,
    jpegBase64: frameA.toString('base64'),
  });
  assert.equal(evalStatic.data.evaluation.skippedByMotionGate, true);
  assert.equal(evalStatic.data.evaluation.tier, null);
  assert.equal(mockVlm.requests.length, vlmCallsBeforeStatic);

  // Changed zone pixels with force: false triggers a VLM call
  mockVlm.setReply(() =>
    JSON.stringify({
      subjectPresent: true,
      conditionMet: false,
      confidence: 0.91,
      reason: 'Safety strap is now fastened.',
    }),
  );
  const evalMoved = await monitor.api<{
    evaluation: ZoneRuleEvaluationResult;
    rule: SerializedZoneRule;
  }>(`/api/zone-rules/${keekarooRule.id}/evaluate`, 200, 'POST', {
    force: false,
    jpegBase64: frameB.toString('base64'),
  });
  assert.equal(evalMoved.data.evaluation.skippedByMotionGate, false);
  assert.equal(evalMoved.data.evaluation.conditionMet, false);
  assert.equal(evalMoved.data.evaluation.shouldAlert, false);
  assert.equal(mockVlm.requests.length, vlmCallsBeforeStatic + 1);

  // 8. Delete rule + 404 on repeat delete
  const deleted = await monitor.api<{ deleted: boolean; id: string }>(
    `/api/zone-rules/${keekarooRule.id}`,
    200,
    'DELETE',
  );
  assert.deepEqual(deleted.data, { deleted: true, id: keekarooRule.id });
  await monitor.api(`/api/zone-rules/${keekarooRule.id}`, 404, 'DELETE');

  const remaining = await monitor.api<{ rules: SerializedZoneRule[] }>('/api/zone-rules');
  assert.equal(remaining.data.rules.length, 1);
  assert.equal(remaining.data.rules[0].id, compiledNoFrame.data.rule.id);
});

test('Local VLM env wiring + live camera background zone evaluation stays motion-gated and air-gapped', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'cunea-zone-int-live-'));
  t.after(() => rm(home, { recursive: true, force: true }));

  const liveFrame = makeTestJpeg(640, 360, '0x223344', '0xddccbb');
  const mockVlm = await startMockVlm(t);
  const monitor = await startMonitor(t, home, {
    liveFrameJpeg: liveFrame,
    env: {
      VLM_BASE_URL: mockVlm.baseUrl,
      VLM_MODEL: 'qwen2.5-vl-local',
    },
  });

  // Verify local tier wired automatically from VLM_BASE_URL / VLM_MODEL
  const provider = await monitor.api<ProviderResponse>('/api/vision/provider');
  assert.equal(provider.data.tierActive, 'local');
  assert.equal(provider.data.activeTier, 'local');
  assert.equal(provider.data.local.configured, true);
  assert.equal(provider.data.local.baseUrl, mockVlm.baseUrl);
  assert.equal(provider.data.local.model, 'qwen2.5-vl-local');

  // Add & start mocked live camera
  const added = await monitor.api<{ id: string }>('/api/camera/devices', 201, 'POST', {
    name: 'Nursery Live',
    host: 'nursery.local',
    scheme: 'http',
    kind: 'rtsp',
  });
  const cameraId = added.data.id;
  await monitor.api(`/api/camera/watch?id=${encodeURIComponent(cameraId)}`, 201, 'POST', {});

  await waitFor(async () => {
    const snap = await monitor.api<MonitorSnapshot>('/api/snapshot');
    return snap.data.status === 'online';
  }, 'Live camera never came online.');

  // Compile zone rule WITHOUT jpegBase64 — monitor should grab live frame automatically
  let zoneEvalCount = 0;
  mockVlm.setReply((req) => {
    const messages = req.body.messages as Array<{ role?: string; content?: unknown }>;
    const systemText = typeof messages?.[0]?.content === 'string' ? messages[0].content : '';
    if (systemText.includes('compile a natural-language')) {
      return JSON.stringify({
        name: 'Live Keekaroo Watch',
        zoneLabel: 'Keekaroo pad',
        evaluationPrompt: 'Is baby unbuckled on the Keekaroo pad?',
        action: 'alert',
        triggerMode: 'motion_gated',
        minConfidence: 0.7,
        holdChecks: 1,
        cooldownSeconds: 60,
        zoneRect: { x: 0.25, y: 0.2, width: 0.4, height: 0.5 },
      });
    }
    if (systemText.includes('cropped home camera zone')) {
      zoneEvalCount++;
      return JSON.stringify({
        subjectPresent: true,
        conditionMet: true,
        confidence: 0.92,
        reason: 'Baby detected on Keekaroo pad without belt.',
      });
    }
    return JSON.stringify({ position: 'Back', confidence: 0.9, reason: 'Baby on back' });
  });

  const compiled = await monitor.api<{ rule: SerializedZoneRule }>(
    '/api/zone-rules/compile',
    201,
    'POST',
    {
      cameraId,
      naturalPrompt: 'Track the Keekaroo pad and alert if baby has no belt',
    },
  );
  const ruleId = compiled.data.rule.id;
  assert.deepEqual(compiled.data.rule.zoneRect, { x: 0.25, y: 0.2, width: 0.4, height: 0.5 });

  // Wait for live background evaluation hook to evaluate the rule once and emit an alert event
  await waitFor(async () => {
    const list = await monitor.api<{ rules: SerializedZoneRule[] }>(`/api/zone-rules?cameraId=${encodeURIComponent(cameraId)}`);
    const rule = list.data.rules.find((item) => item.id === ruleId);
    return rule && rule.lastEvaluatedAt !== null && rule.triggerCount >= 1;
  }, 'Background live zone-rule evaluator did not run.');

  // Verify the rule event landed in the live monitor snapshot events
  const snap = await monitor.api<MonitorSnapshot>('/api/snapshot');
  assert.ok(
    snap.data.events.some((ev) => ev.kind === 'rule' && ev.message.includes('Live Keekaroo Watch')),
    'Expected background zone-rule alert in live snapshot events',
  );

  // Confirm static live frames did not trigger runaway VLM calls
  assert.equal(zoneEvalCount, 1, `Expected 1 initial VLM evaluation on static live feed, got ${zoneEvalCount}`);

  // Local VLM tier must keep privacy posture completely air-gapped (0 external cloud bytes)
  const posture = await monitor.api<PrivacyPosture>('/api/privacy/posture');
  assert.equal(posture.data.airGapped, true);
  assert.equal(posture.data.externalCloudBytes, 0);
});
