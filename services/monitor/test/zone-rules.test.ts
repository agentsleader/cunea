import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  extractJsonObject,
  validateCloudVisionUrl,
  VisionRouter,
} from '../src/cloud-vision.ts';
import {
  compileNaturalZoneRule,
  computeJpegPatchSignature,
  computeSignatureDelta,
  cropJpegToZone,
  evaluateZoneRule,
  groundZoneWithVlm,
  ZoneRuleStore,
} from '../src/zone-rules.ts';

interface RecordedRequest {
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown>;
}

function makeTestJpeg(width: number, height: number, color: string, boxColor: string): Buffer {
  return execFileSync(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      `color=c=${color}:s=${width}x${height}:d=0.1`,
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

function extractImageDataUrlFromBody(body: Record<string, unknown>): string | null {
  const messages = body.messages;
  if (!Array.isArray(messages)) return null;
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const content = (msg as Record<string, unknown>).content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part && typeof part === 'object' && (part as Record<string, unknown>).type === 'image_url') {
        const img = (part as Record<string, unknown>).image_url as Record<string, unknown> | undefined;
        if (typeof img?.url === 'string') return img.url;
      }
    }
  }
  return null;
}

describe('Cloud Vision Provider & VLM-Native Zone Rule Engine', () => {
  let tmpDir: string;
  let frameA: Buffer;
  let frameB: Buffer;
  let mockBaseUrl: string;
  let server: ReturnType<typeof createServer>;
  let requests: RecordedRequest[] = [];
  let nextReply: (req: RecordedRequest) => string = () => JSON.stringify({ ok: true });

  before(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'cunea-zone-rules-test-'));
    frameA = makeTestJpeg(640, 360, '0x223344', '0xddccbb');
    frameB = makeTestJpeg(640, 360, '0x223344', '0x11aa33');

    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const parsedBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
        const recorded: RecordedRequest = {
          url: req.url ?? '',
          headers: req.headers,
          body: parsedBody,
        };
        requests.push(recorded);
        const content = nextReply(recorded);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: 'chatcmpl-test',
            choices: [{ index: 0, message: { role: 'assistant', content } }],
          }),
        );
      });
    });

    await new Promise<void>((resolveListen) => {
      server.listen(0, '127.0.0.1', () => resolveListen());
    });
    const addr = server.address() as AddressInfo;
    mockBaseUrl = `http://127.0.0.1:${addr.port}/v1`;
  });

  after(async () => {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('validateCloudVisionUrl enforces HTTPS remotely, blocks private/metadata/credentials, allows loopback', () => {
    assert.equal(validateCloudVisionUrl('https://vision.example.com/v1/'), 'https://vision.example.com/v1');
    assert.equal(validateCloudVisionUrl('http://127.0.0.1:8080/v1'), 'http://127.0.0.1:8080/v1');
    assert.equal(validateCloudVisionUrl('http://[::1]:8080/v1'), 'http://[::1]:8080/v1');

    // Non-loopback HTTP must be rejected
    assert.throws(() => validateCloudVisionUrl('http://vision.example.com/v1'), /https:\/\//);

    // Embedded credentials must be rejected
    assert.throws(() => validateCloudVisionUrl('https://user:secret@vision.example.com/v1'), /credentials/i);

    // RFC1918, CGNAT, link-local / cloud metadata, and private IPv6 must be rejected
    const blockedHosts = [
      ['10', '0', '0', '5'].join('.'),
      ['172', '16', '0', '1'].join('.'),
      ['192', '168', '1', '42'].join('.'),
      ['169', '254', '169', '254'].join('.'),
      ['100', '64', '0', '9'].join('.'),
      'metadata.google.internal',
      '[fd00::1]',
      '[fe80::1]',
      '[::ffff:a00:1]',
    ];
    for (const host of blockedHosts) {
      assert.throws(() => validateCloudVisionUrl(`https://${host}/v1`), `Expected ${host} to be rejected`);
    }
  });

  it('extractJsonObject parses plain JSON and markdown fenced JSON safely', () => {
    assert.deepEqual(extractJsonObject('{"found":true,"x":0.2}'), { found: true, x: 0.2 });
    assert.deepEqual(
      extractJsonObject('Here is the result:\n```json\n{"conditionMet": true, "confidence": 0.94}\n```'),
      { conditionMet: true, confidence: 0.94 },
    );
    assert.equal(extractJsonObject('not json at all'), null);
  });

  it('cropJpegToZone produces a valid smaller cropped JPEG inside the zone and validates input', async () => {
    const originalDims = readJpegDimensions(frameA);
    assert.equal(originalDims.width, 640);
    assert.equal(originalDims.height, 360);

    const cropped = await cropJpegToZone(frameA, { x: 0.25, y: 0.2, width: 0.4, height: 0.5 }, { padding: 0.05 });
    assert.equal(cropped[0], 0xff);
    assert.equal(cropped[1], 0xd8);
    const croppedDims = readJpegDimensions(cropped);
    assert.ok(croppedDims.width < originalDims.width, `Expected width ${croppedDims.width} < ${originalDims.width}`);
    assert.ok(croppedDims.height < originalDims.height, `Expected height ${croppedDims.height} < ${originalDims.height}`);
    assert.ok(croppedDims.width >= 200 && croppedDims.width <= 360);
    assert.ok(croppedDims.height >= 160 && croppedDims.height <= 240);

    await assert.rejects(() => cropJpegToZone(Buffer.from('not-a-jpeg'), { x: 0, y: 0, width: 0.5, height: 0.5 }));
  });

  it('compileNaturalZoneRule compiles Keekaroo belt rule via VLM with auto-grounding and fallback grounding', async () => {
    const dir = join(tmpDir, 'compile-test');
    const router = VisionRouter.open(dir);
    router.updateCloudConfig({
      enabled: true,
      baseUrl: mockBaseUrl,
      model: 'cunea-vision-frontier',
      apiKey: 'test-vision-key-placeholder',
      maxChecksPerDay: 50,
      zeroRetention: true,
    });

    requests = [];
    nextReply = () =>
      [
        '```json',
        JSON.stringify({
          name: 'Keekaroo Belt Safety Check',
          zoneLabel: 'Keekaroo changing pad',
          evaluationPrompt: 'Is a baby on the Keekaroo changing pad with the safety strap unbuckled or not fastened?',
          action: 'alert',
          triggerMode: 'motion_gated',
          minConfidence: 0.75,
          holdChecks: 1,
          cooldownSeconds: 60,
          zoneRect: { x: 0.25, y: 0.2, width: 0.4, height: 0.5 },
        }),
        '```',
      ].join('\n');

    const rule = await compileNaturalZoneRule(router, {
      cameraId: 'nursery-cam-1',
      naturalPrompt: 'I have a Keekaroo pad zone, track it and alert when no belt is set with baby',
      frameJpeg: frameA,
    });

    assert.equal(rule.cameraId, 'nursery-cam-1');
    assert.equal(rule.name, 'Keekaroo Belt Safety Check');
    assert.equal(rule.zoneLabel, 'Keekaroo changing pad');
    assert.equal(rule.action, 'alert');
    assert.equal(rule.triggerMode, 'motion_gated');
    assert.equal(rule.holdChecks, 1);
    assert.deepEqual(rule.zoneRect, { x: 0.25, y: 0.2, width: 0.4, height: 0.5 });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].headers['x-cunea-zero-retention'], '1');
    assert.equal(requests[0].headers['x-cunea-frame-scope'], 'cropped-zone');

    // Also verify groundZoneWithVlm directly
    nextReply = () =>
      JSON.stringify({
        found: true,
        label: 'Keekaroo pad',
        x: 0.22,
        y: 0.18,
        width: 0.42,
        height: 0.52,
        confidence: 0.93,
        reason: 'Peanut-shaped changing pad clearly visible in upper center.',
      });
    const grounded = await groundZoneWithVlm(router, frameA, 'Keekaroo changing pad');
    assert.equal(grounded.found, true);
    assert.equal(grounded.tier, 'cloud');
    assert.deepEqual(grounded.rect, { x: 0.22, y: 0.18, width: 0.42, height: 0.52 });
  });

  it('evaluateZoneRule sends cropped JPEG with zero-retention header, alerts when unbuckled, stays silent when buckled, and skips static frames via motion gate', async () => {
    const dir = join(tmpDir, 'eval-test');
    const router = VisionRouter.open(dir);
    router.updateCloudConfig({
      enabled: true,
      baseUrl: mockBaseUrl,
      model: 'cunea-vision-frontier',
      apiKey: 'test-vision-key-placeholder',
      maxChecksPerDay: 50,
      zeroRetention: true,
    });
    const store = ZoneRuleStore.open(dir);

    const nowIso = new Date(1_700_000_000_000).toISOString();
    const rule = store.saveRule({
      id: 'rule-keekaroo-belt',
      cameraId: 'nursery-cam-1',
      name: 'Keekaroo Belt Check',
      naturalPrompt: 'I have a Keekaroo pad zone, track it and alert when no belt is set with baby',
      zoneLabel: 'Keekaroo changing pad',
      zoneRect: { x: 0.25, y: 0.2, width: 0.4, height: 0.5 },
      evaluationPrompt: 'Is a baby on the changing pad with the safety belt unbuckled?',
      triggerMode: 'motion_gated',
      minConfidence: 0.75,
      holdChecks: 1,
      cooldownSeconds: 120,
      action: 'alert',
      enabled: true,
      providerPreference: 'cloud',
      createdAt: nowIso,
      updatedAt: nowIso,
      lastEvaluatedAt: null,
      lastVerdict: null,
      triggerCount: 0,
    });

    // Verify patch signatures distinguish identical vs changed frames
    const sigA1 = await computeJpegPatchSignature(frameA, rule.zoneRect);
    const sigA2 = await computeJpegPatchSignature(frameA, rule.zoneRect);
    const sigB = await computeJpegPatchSignature(frameB, rule.zoneRect);
    assert.equal(sigA1.length, 256);
    assert.equal(computeSignatureDelta(sigA1, sigA2), 0);
    assert.ok(computeSignatureDelta(sigA1, sigB) > 0.1);

    requests = [];
    // 1. First frame: baby present, belt unbuckled -> shouldAlert = true
    nextReply = () =>
      JSON.stringify({
        subjectPresent: true,
        conditionMet: true,
        confidence: 0.95,
        reason: 'Baby is on the Keekaroo pad and the safety strap is hanging open.',
      });

    const eval1 = await evaluateZoneRule(router, store, rule.id, frameA, { nowMs: 1_700_000_000_000 });
    assert.equal(eval1.skippedByMotionGate, false);
    assert.equal(eval1.subjectPresent, true);
    assert.equal(eval1.conditionMet, true);
    assert.equal(eval1.shouldAlert, true);
    assert.equal(eval1.consecutiveHits, 1);
    assert.equal(eval1.tier, 'cloud');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].headers['x-cunea-zero-retention'], '1');
    assert.equal(requests[0].headers['x-cunea-frame-scope'], 'cropped-zone');

    // Confirm VLM actually received the smaller cropped JPEG, not full 640x360 frame
    const sentDataUrl = extractImageDataUrlFromBody(requests[0].body);
    assert.ok(sentDataUrl !== null && sentDataUrl.startsWith('data:image/jpeg;base64,'));
    const sentJpeg = Buffer.from(sentDataUrl.slice('data:image/jpeg;base64,'.length), 'base64');
    const sentDims = readJpegDimensions(sentJpeg);
    assert.ok(sentDims.width < 640 && sentDims.height < 360);

    // 2. Identical static frame -> skipped by motion gate with ZERO VLM HTTP calls!
    const evalStatic = await evaluateZoneRule(router, store, rule.id, frameA, { nowMs: 1_700_000_010_000 });
    assert.equal(evalStatic.skippedByMotionGate, true);
    assert.equal(evalStatic.shouldAlert, false);
    assert.equal(evalStatic.tier, null);
    assert.equal(requests.length, 1, 'Static frame must NOT invoke VLM HTTP endpoint');

    // 3. Motion occurs (frameB) and belt is now buckled -> stays silent
    nextReply = () =>
      JSON.stringify({
        subjectPresent: true,
        conditionMet: false,
        confidence: 0.97,
        reason: 'Safety belt is securely buckled across baby on the pad.',
      });
    const evalBuckled = await evaluateZoneRule(router, store, rule.id, frameB, { nowMs: 1_700_000_020_000 });
    assert.equal(evalBuckled.skippedByMotionGate, false);
    assert.equal(evalBuckled.subjectPresent, true);
    assert.equal(evalBuckled.conditionMet, false);
    assert.equal(evalBuckled.shouldAlert, false);
    assert.equal(evalBuckled.consecutiveHits, 0);
    assert.equal(requests.length, 2);

    // Confirm persisted trigger count and verdict in reloaded store
    const reloadedStore = ZoneRuleStore.open(dir);
    const persisted = reloadedStore.getRule(rule.id);
    assert.ok(persisted);
    assert.equal(persisted.triggerCount, 1);
    assert.equal(persisted.lastVerdict?.conditionMet, false);
  });

  it('VisionRouter enforces maxChecksPerDay budget cap, redacts apiKey, and writes 0600 files', async () => {
    const dir = join(tmpDir, 'budget-test');
    const secretKey = 'placeholder-secret-never-echoed';
    const router = VisionRouter.open(dir);
    router.updateCloudConfig({
      enabled: true,
      baseUrl: mockBaseUrl,
      model: 'cunea-vision-frontier',
      apiKey: secretKey,
      maxChecksPerDay: 2,
      zeroRetention: true,
    });

    // Verify apiKey is NEVER exposed in public status
    const status = router.getPublicStatus();
    const { local: localInfo } = status;
    assert.equal(status.tierActive, 'cloud');
    assert.equal(status.cloud.hasApiKey, true);
    assert.equal(localInfo.configured, false);
    assert.equal(JSON.stringify(status).includes(secretKey), false);

    // Updating another field preserves existing apiKey
    router.updateCloudConfig({ maxChecksPerDay: 2, zeroRetention: true });
    assert.equal(router.getPublicStatus().cloud.hasApiKey, true);

    requests = [];
    nextReply = () => JSON.stringify({ ok: true });
    await router.callVisionJson({ userPrompt: 'Check 1' });
    await router.callVisionJson({ userPrompt: 'Check 2' });

    assert.equal(router.getUsageSnapshot().cloudChecksToday, 2);
    assert.equal(router.getUsageSnapshot().budgetRemainingToday, 0);

    // Third cloud check must be blocked by daily budget cap
    await assert.rejects(
      () => router.callVisionJson({ userPrompt: 'Check 3', preferTier: 'cloud' }),
      /daily budget exhausted/i,
    );

    // Configuring local endpoint allows automatic fallback when cloud budget is 0
    router.setLocalEndpoint({ baseUrl: mockBaseUrl, model: 'qwen-local-vlm' });
    const fallbackResult = await router.callVisionJson({ userPrompt: 'Fallback check', preferTier: 'auto' });
    assert.equal(fallbackResult.tier, 'local');
    assert.equal(fallbackResult.model, 'qwen-local-vlm');
    assert.equal(router.getUsageSnapshot().localChecksToday, 1);

    // Verify 0700 directory and 0600 file permissions for cloud-vision.json, vision-usage.json, and zone-rules.json
    const store = ZoneRuleStore.open(dir);
    const nowIso = new Date().toISOString();
    store.saveRule({
      id: 'perm-rule',
      cameraId: 'cam-1',
      name: 'Permission Test Rule',
      naturalPrompt: 'Watch doorway',
      zoneLabel: 'Doorway',
      zoneRect: { x: 0.1, y: 0.1, width: 0.3, height: 0.4 },
      evaluationPrompt: 'Is the door open?',
      triggerMode: 'interval',
      minConfidence: 0.7,
      holdChecks: 1,
      cooldownSeconds: 30,
      action: 'log_event',
      enabled: true,
      providerPreference: 'auto',
      createdAt: nowIso,
      updatedAt: nowIso,
      lastEvaluatedAt: null,
      lastVerdict: null,
      triggerCount: 0,
    });

    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(statSync(join(dir, 'cloud-vision.json')).mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, 'vision-usage.json')).mode & 0o777, 0o600);
    assert.equal(statSync(join(dir, 'zone-rules.json')).mode & 0o777, 0o600);

    // Reopening VisionRouter restores persisted config and usage accurately
    const reopened = VisionRouter.open(dir);
    assert.equal(reopened.getPublicStatus().cloud.hasApiKey, true);
    assert.equal(reopened.getUsageSnapshot().cloudChecksToday, 2);
    assert.equal(reopened.getUsageSnapshot().totalCloudChecks, 2);

    // Clearing apiKey with empty string removes it
    reopened.updateCloudConfig({ apiKey: '' });
    assert.equal(reopened.getPublicStatus().cloud.hasApiKey, false);
  });

  it('supports fallback grounding, holdChecks/cooldown hysteresis, and ZoneRuleStore CRUD', async () => {
    const dir = join(tmpDir, 'hysteresis-crud-test');
    const router = VisionRouter.open(dir, {
      localBaseUrl: mockBaseUrl,
      localModel: 'qwen-local-vlm',
    });
    const store = ZoneRuleStore.open(dir);

    // Fallback grounding: 1st call returns rule without zoneRect, 2nd call grounds the zone
    requests = [];
    let callIdx = 0;
    nextReply = () => {
      callIdx++;
      if (callIdx === 1) {
        return JSON.stringify({
          name: 'Playmat Watch',
          zoneLabel: 'Nursery playmat',
          evaluationPrompt: 'Is the baby near the heater?',
          action: 'whatsapp_photo',
          triggerMode: 'interval',
          minConfidence: 0.8,
          holdChecks: 2,
          cooldownSeconds: 60,
        });
      }
      return JSON.stringify({
        found: true,
        label: 'Nursery playmat',
        x: 0.1,
        y: 0.2,
        width: 0.5,
        height: 0.4,
        confidence: 0.91,
        reason: 'Playmat detected.',
      });
    };

    const compiled = await compileNaturalZoneRule(router, {
      cameraId: 'cam-playroom',
      naturalPrompt: 'Watch nursery playmat and send whatsapp photo if baby is near heater',
      frameJpeg: frameA,
    });
    assert.equal(requests.length, 2);
    assert.equal(compiled.action, 'whatsapp_photo');
    assert.equal(compiled.holdChecks, 2);
    assert.deepEqual(compiled.zoneRect, { x: 0.1, y: 0.2, width: 0.5, height: 0.4 });

    store.saveRule(compiled);
    assert.equal(store.listRules('cam-playroom').length, 1);
    assert.equal(store.listRules('other-cam').length, 0);

    // Hysteresis: holdChecks=2 -> 1st hit does not alert, 2nd hit alerts, 3rd hit within cooldown stays silent, 4th after cooldown alerts
    nextReply = () =>
      JSON.stringify({
        subjectPresent: true,
        conditionMet: true,
        confidence: 0.92,
        reason: 'Baby close to heater.',
      });

    const hit1 = await evaluateZoneRule(router, store, compiled.id, frameA, { nowMs: 1_000 });
    assert.equal(hit1.consecutiveHits, 1);
    assert.equal(hit1.shouldAlert, false);

    const hit2 = await evaluateZoneRule(router, store, compiled.id, frameA, { nowMs: 5_000 });
    assert.equal(hit2.consecutiveHits, 2);
    assert.equal(hit2.shouldAlert, true);

    const hitInCooldown = await evaluateZoneRule(router, store, compiled.id, frameA, { nowMs: 20_000 });
    assert.equal(hitInCooldown.consecutiveHits, 3);
    assert.equal(hitInCooldown.shouldAlert, false);

    const hitAfterCooldown = await evaluateZoneRule(router, store, compiled.id, frameA, { nowMs: 70_000 });
    assert.equal(hitAfterCooldown.shouldAlert, true);

    // Update & delete
    const updated = store.updateRule(compiled.id, { enabled: false, name: 'Playmat Watch Paused' });
    assert.equal(updated.enabled, false);
    assert.equal(updated.name, 'Playmat Watch Paused');
    assert.equal(store.deleteRule(compiled.id), true);
    assert.equal(store.deleteRule(compiled.id), false);
    assert.equal(store.getRule(compiled.id), undefined);
  });
});
