import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import {
  buildNodeRegistrationChallenge,
  generateNodeIdentity,
  signChallenge,
} from "../src/crypto-envelope.ts";
import {
  DeadManWatchdog,
  isWithinWatchSchedule,
  validateDeadManWebhookUrl,
  type DeadManFetchInit,
  type DeadManRule,
} from "../src/deadman.ts";
import type { HelloMessage, RelayToPeerMessage } from "../src/protocol.ts";
import { createRelayServer } from "../src/server.ts";
import { connectWebSocket, type WsConnection } from "../src/ws.ts";

interface RecordedRequest {
  url: string;
  init?: DeadManFetchInit;
  bodyJson: Record<string, unknown>;
}

function createMockFetch(status = 200) {
  const requests: RecordedRequest[] = [];
  const fetchImpl = async (url: string, init?: DeadManFetchInit) => {
    const bodyJson = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    requests.push({ url, init, bodyJson });
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: status === 200 ? "OK" : "Service Unavailable",
    };
  };
  return { fetchImpl, requests };
}

test("isWithinWatchSchedule handles overnight wrap (20:00-07:00), daytime windows, and timezone offsets", () => {
  const overnight = { startHour: 20, endHour: 7, timezoneOffsetMinutes: 0 };

  assert.equal(isWithinWatchSchedule(overnight, Date.UTC(2026, 0, 15, 19, 59, 59)), false);
  assert.equal(isWithinWatchSchedule(overnight, Date.UTC(2026, 0, 15, 20, 0, 0)), true);
  assert.equal(isWithinWatchSchedule(overnight, Date.UTC(2026, 0, 15, 23, 30, 0)), true);
  assert.equal(isWithinWatchSchedule(overnight, Date.UTC(2026, 0, 16, 0, 0, 0)), true);
  assert.equal(isWithinWatchSchedule(overnight, Date.UTC(2026, 0, 16, 3, 0, 0)), true);
  assert.equal(isWithinWatchSchedule(overnight, Date.UTC(2026, 0, 16, 6, 59, 59)), true);
  assert.equal(isWithinWatchSchedule(overnight, Date.UTC(2026, 0, 16, 7, 0, 0)), false);
  assert.equal(isWithinWatchSchedule(overnight, Date.UTC(2026, 0, 16, 14, 0, 0)), false);

  // UTC-5 (offset -300): 02:00 UTC is 21:00 local -> inside 20:00-07:00
  const overnightUtcMinus5 = { startHour: 20, endHour: 7, timezoneOffsetMinutes: -300 };
  assert.equal(isWithinWatchSchedule(overnightUtcMinus5, Date.UTC(2026, 0, 16, 2, 0, 0)), true);
  // 13:00 UTC is 08:00 local -> outside 20:00-07:00
  assert.equal(isWithinWatchSchedule(overnightUtcMinus5, Date.UTC(2026, 0, 16, 13, 0, 0)), false);

  // Daytime window 08:00-18:00
  const daytime = { startHour: 8, endHour: 18, timezoneOffsetMinutes: 0 };
  assert.equal(isWithinWatchSchedule(daytime, Date.UTC(2026, 0, 16, 7, 59, 0)), false);
  assert.equal(isWithinWatchSchedule(daytime, Date.UTC(2026, 0, 16, 8, 0, 0)), true);
  assert.equal(isWithinWatchSchedule(daytime, Date.UTC(2026, 0, 16, 17, 59, 0)), true);
  assert.equal(isWithinWatchSchedule(daytime, Date.UTC(2026, 0, 16, 18, 0, 0)), false);

  // alwaysActive overrides start/end bounds
  assert.equal(
    isWithinWatchSchedule(
      { alwaysActive: true, startHour: 20, endHour: 7 },
      Date.UTC(2026, 0, 16, 12, 0, 0),
    ),
    true,
  );
});

test("validateDeadManWebhookUrl enforces HTTPS, permits loopback HTTP, and blocks SSRF targets & credentials", () => {
  assert.equal(
    validateDeadManWebhookUrl("https://hooks.example.org/v1/deadman"),
    "https://hooks.example.org/v1/deadman",
  );
  assert.equal(
    validateDeadManWebhookUrl("http://127.0.0.1:4329/webhook"),
    "http://127.0.0.1:4329/webhook",
  );
  assert.equal(
    validateDeadManWebhookUrl("http://[::1]:4329/webhook"),
    "http://[::1]:4329/webhook",
  );

  const blockedUrls = [
    "",
    "   ",
    "not-a-url",
    "ftp://hooks.example.org/deadman",
    "http://remote.example/hook",
    "http://remote/hook",
    "http://169.254.169.254/latest/meta-data/",
    "https://169.254.169.254/latest/meta-data/",
    "http://192.168.1.50/hook",
    "https://192.168.1.50/hook",
    "https://10.0.0.1/hook",
    "https://172.16.0.1/hook",
    "https://172.31.255.254/hook",
    "https://100.64.0.10/hook",
    "https://0.0.0.0/hook",
    "https://[::ffff:169.254.169.254]/latest",
    "https://[::ffff:192.168.1.50]/hook",
    "https://[fe80::1]/hook",
    "https://[fd00::1]/hook",
    "https://metadata.google.internal/computeMetadata/v1/",
    `https://${"user"}:${"synthetic"}@hooks.example.org/deadman`,
    `https://${"useronly"}@hooks.example.org/deadman`,
    "https://hooks.example.org/hook\ninjected",
  ];

  for (const invalid of blockedUrls) {
    assert.throws(
      () => validateDeadManWebhookUrl(invalid),
      `Expected URL to be rejected: ${invalid}`,
    );
  }
});

test("DeadManWatchdog enforces grace period, watch schedule, cooldown, and fires recovery on reconnect", async () => {
  const { fetchImpl, requests } = createMockFetch(200);
  const watchdog = new DeadManWatchdog({ fetchImpl });

  const rule: DeadManRule = {
    nodeId: "node-nursery-01",
    graceSeconds: 60,
    cooldownSeconds: 300,
    schedule: { startHour: 20, endHour: 7, timezoneOffsetMinutes: 0 },
    targets: [{ kind: "webhook", url: "https://alerts.example.org/cunea-deadman" }],
    enabled: true,
  };
  watchdog.configureRule(rule);

  // 02:55:00 UTC (inside 20:00-07:00 watch window)
  const t0 = Date.UTC(2026, 0, 16, 2, 55, 0);
  watchdog.recordOnline(rule.nodeId, t0);

  // Healthy heartbeat at +45s resets silence timer
  watchdog.recordHeartbeat(rule.nodeId, t0 + 45_000);
  await watchdog.evaluate(t0 + 90_000); // only 45s silent since heartbeat
  assert.equal(requests.length, 0);

  // Power cut happens right after t0 + 45s. At +104s (59s silent), still under 60s grace.
  await watchdog.evaluate(t0 + 104_000);
  assert.equal(requests.length, 0);

  // At +105s (60s silent >= graceSeconds), outage alert fires!
  const outageAt = t0 + 105_000;
  const eval1 = await watchdog.evaluate(outageAt);
  assert.equal(eval1.outageAlerts.length, 1);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].bodyJson, {
    type: "home_node_offline",
    nodeId: "node-nursery-01",
    silentSeconds: 60,
    detectedAt: new Date(outageAt).toISOString(),
  });

  const stateAfterOutage = watchdog.getState(rule.nodeId);
  assert.ok(stateAfterOutage);
  assert.equal(stateAfterOutage.online, false);
  assert.equal(stateAfterOutage.alertedAtMs, outageAt);
  assert.equal(stateAfterOutage.outageCount, 1);
  assert.equal(stateAfterOutage.lastError, null);

  // During 300s cooldown, repeated evaluations must NOT spam duplicate alerts.
  await watchdog.evaluate(outageAt + 60_000);
  await watchdog.evaluate(outageAt + 299_000);
  assert.equal(requests.length, 1);

  // Once cooldown (300s) expires while still offline, reminder outage alert fires.
  const reminderAt = outageAt + 300_000;
  const eval2 = await watchdog.evaluate(reminderAt);
  assert.equal(eval2.outageAlerts.length, 1);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].bodyJson.type, "home_node_offline");
  assert.equal(requests[1].bodyJson.silentSeconds, 360);
  assert.equal(watchdog.getState(rule.nodeId)?.outageCount, 1);

  // Power returns at 08:15 UTC (outside watch schedule); recovery notice MUST still fire!
  const recoveredAt = Date.UTC(2026, 0, 16, 8, 15, 0);
  watchdog.recordOnline(rule.nodeId, recoveredAt);
  const eval3 = await watchdog.evaluate(recoveredAt);
  assert.equal(eval3.recoveryAlerts.length, 1);
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[2].bodyJson, {
    type: "home_node_recovered",
    nodeId: "node-nursery-01",
    recoveredAt: new Date(recoveredAt).toISOString(),
  });

  const stateAfterRecovery = watchdog.getState(rule.nodeId);
  assert.ok(stateAfterRecovery);
  assert.equal(stateAfterRecovery.online, true);
  assert.equal(stateAfterRecovery.alertedAtMs, null);
  assert.equal(stateAfterRecovery.outageCount, 1);

  // Normal heartbeats after recovery must NOT trigger extra recovery alerts.
  watchdog.recordHeartbeat(rule.nodeId, recoveredAt + 10_000);
  await watchdog.evaluate(recoveredAt + 15_000);
  assert.equal(requests.length, 3);
});

test("DeadManWatchdog skips outage alerts outside watch schedule and handles Pushover + errors cleanly", async () => {
  const { fetchImpl, requests } = createMockFetch(200);
  const syntheticToken = `tok_${randomBytes(6).toString("hex")}`;
  const syntheticUser = `usr_${randomBytes(6).toString("hex")}`;

  const watchdog = new DeadManWatchdog({ fetchImpl });
  watchdog.configureRule({
    nodeId: "node-nursery-02",
    graceSeconds: 30,
    cooldownSeconds: 60,
    schedule: { startHour: 20, endHour: 7, timezoneOffsetMinutes: 0 },
    targets: [
      {
        kind: "pushover",
        url: "http://127.0.0.1:4399/pushover-mock",
        appToken: syntheticToken,
        userKey: syntheticUser,
      },
    ],
    enabled: true,
  });

  // Node goes offline at 14:00 UTC (outside 20:00-07:00 schedule)
  const daytime = Date.UTC(2026, 0, 16, 14, 0, 0);
  watchdog.recordOnline("node-nursery-02", daytime);
  watchdog.recordOffline("node-nursery-02", daytime);

  await watchdog.evaluate(daytime + 120_000);
  assert.equal(requests.length, 0);

  // Still offline when 20:00 UTC arrives -> Pushover alert fires
  const nightStart = Date.UTC(2026, 0, 16, 20, 0, 0);
  await watchdog.evaluate(nightStart);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "http://127.0.0.1:4399/pushover-mock");
  assert.equal(requests[0].bodyJson.token, syntheticToken);
  assert.equal(requests[0].bodyJson.user, syntheticUser);
  assert.equal(requests[0].bodyJson.priority, 1);

  // Failing target surfaces lastError without crashing evaluate()
  const failingMock = createMockFetch(503);
  const failingWatchdog = new DeadManWatchdog({ fetchImpl: failingMock.fetchImpl });
  failingWatchdog.configureRule({
    nodeId: "node-err",
    graceSeconds: 10,
    cooldownSeconds: 60,
    schedule: { alwaysActive: true },
    targets: [{ kind: "webhook", url: "https://alerts.example.org/failing" }],
    enabled: true,
  });
  failingWatchdog.recordOnline("node-err", 1_000);
  const failedEval = await failingWatchdog.evaluate(15_000);
  assert.equal(failedEval.outageAlerts.length, 0);
  assert.equal(failedEval.errors.length, 1);
  assert.match(failingWatchdog.getState("node-err")?.lastError ?? "", /HTTP 503/);
  assert.equal(failingWatchdog.getState("node-err")?.alertedAtMs, null);

  // start / stop / listStates / removeRule lifecycle
  watchdog.start(5_000);
  assert.equal(watchdog.listStates().length, 1);
  assert.equal(watchdog.removeRule("node-nursery-02"), true);
  assert.equal(watchdog.removeRule("node-nursery-02"), false);
  watchdog.stop();
});

function nextWsJson(ws: WsConnection, timeoutMs = 3_000): Promise<RelayToPeerMessage> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", onMessage);
      reject(new Error(`Timed out waiting for WebSocket message after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref();
    const onMessage = (data: string | Buffer, isBinary: boolean) => {
      if (isBinary || typeof data !== "string") return;
      clearTimeout(timer);
      ws.off("message", onMessage);
      resolve(JSON.parse(data) as RelayToPeerMessage);
    };
    ws.on("message", onMessage);
  });
}

test("Relay server integrates DeadManWatchdog hooks, HTTP admin endpoints, SSRF checks, and secret redaction", async () => {
  let fakeNowMs = Date.UTC(2026, 0, 16, 2, 0, 0);
  const { fetchImpl, requests } = createMockFetch(200);
  const syntheticPushoverToken = `ptok_${randomBytes(6).toString("hex")}`;
  const syntheticPushoverUser = `pusr_${randomBytes(6).toString("hex")}`;
  const webhookUrl = `https://hooks.example.org/deadman/${randomBytes(6).toString("hex")}`;

  const relay = createRelayServer({
    host: "127.0.0.1",
    port: 0,
    deadmanIntervalMs: 60_000,
    deadman: {
      fetchImpl,
      now: () => fakeNowMs,
    },
  });

  const info = await relay.listen();
  try {
    // 1. SSRF and invalid rule payloads return 400
    const ssrfRes = await fetch(`${info.url}/deadman/rules`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        nodeId: "node-ssrf",
        graceSeconds: 30,
        cooldownSeconds: 60,
        schedule: { alwaysActive: true },
        targets: [{ kind: "webhook", url: "http://169.254.169.254/latest/meta-data/" }],
        enabled: true,
      }),
    });
    assert.equal(ssrfRes.status, 400);

    const invalidJsonRes = await fetch(`${info.url}/deadman/rules`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not-json",
    });
    assert.equal(invalidJsonRes.status, 400);

    // Oversized body (>16 KiB) is rejected with 413
    const oversizedRes = await fetch(`${info.url}/deadman/rules`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ nodeId: "node-big", pad: "x".repeat(20_000) }),
    });
    assert.equal(oversizedRes.status, 413);

    // 2. Valid rule configuration succeeds and never echoes webhook URL or Pushover secrets
    const nodeIdentity = generateNodeIdentity();
    const createRes = await fetch(`${info.url}/deadman/rules`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        nodeId: nodeIdentity.nodeId,
        graceSeconds: 60,
        cooldownSeconds: 300,
        schedule: { alwaysActive: true },
        targets: [
          { kind: "webhook", url: webhookUrl },
          {
            kind: "pushover",
            url: "http://127.0.0.1:4398/pushover-local",
            appToken: syntheticPushoverToken,
            userKey: syntheticPushoverUser,
          },
        ],
        enabled: true,
      }),
    });
    assert.equal(createRes.status, 200);
    const createRaw = await createRes.text();
    assert.ok(!createRaw.includes(webhookUrl), "Rule response must not leak webhook URL");
    assert.ok(!createRaw.includes(syntheticPushoverToken), "Rule response must not leak Pushover token");
    assert.ok(!createRaw.includes(syntheticPushoverUser), "Rule response must not leak Pushover user key");
    const createBody = JSON.parse(createRaw) as { ok: boolean; nodeId: string; targetCount: number };
    assert.equal(createBody.ok, true);
    assert.equal(createBody.nodeId, nodeIdentity.nodeId);
    assert.equal(createBody.targetCount, 2);

    // 3. Connect and register home node -> recordOnline
    const ws1 = await connectWebSocket(info.wsUrl);
    const hello1 = (await nextWsJson(ws1)) as HelloMessage;
    assert.equal(hello1.type, "hello");
    const regSig1 = signChallenge(
      buildNodeRegistrationChallenge(hello1.nonce, nodeIdentity.nodeId),
      nodeIdentity.ed25519PrivateKeyPem,
    );
    ws1.sendJson({
      type: "register_node",
      nodeId: nodeIdentity.nodeId,
      ed25519PublicKey: nodeIdentity.ed25519PublicKeyB64,
      x25519PublicKey: nodeIdentity.x25519PublicKeyB64,
      signature: regSig1,
    });
    const reg1 = await nextWsJson(ws1);
    assert.equal(reg1.type, "registered");

    const statusOnlineRes = await fetch(`${info.url}/deadman/status`);
    assert.equal(statusOnlineRes.status, 200);
    const statusOnlineRaw = await statusOnlineRes.text();
    assert.ok(!statusOnlineRaw.includes(webhookUrl), "Status must not leak webhook URL");
    assert.ok(!statusOnlineRaw.includes(syntheticPushoverToken), "Status must not leak Pushover token");
    assert.ok(!statusOnlineRaw.includes(syntheticPushoverUser), "Status must not leak Pushover user key");
    const statusOnline = JSON.parse(statusOnlineRaw) as {
      ok: boolean;
      states: Array<{ nodeId: string; online: boolean; lastSeenMs: number | null }>;
    };
    assert.equal(statusOnline.ok, true);
    const onlineEntry = statusOnline.states.find((s) => s.nodeId === nodeIdentity.nodeId);
    assert.ok(onlineEntry);
    assert.equal(onlineEntry.online, true);
    assert.equal(onlineEntry.lastSeenMs, fakeNowMs);

    // 4. WebSocket ping advances heartbeat timestamp
    fakeNowMs += 20_000;
    const pongWait = new Promise<void>((resolve) => ws1.once("pong", () => resolve()));
    ws1.sendPing(Buffer.from("hb"));
    await pongWait;
    assert.equal(relay.deadman.getState(nodeIdentity.nodeId)?.lastSeenMs, fakeNowMs);

    // 5. Disconnect triggers recordOffline and outage alert after grace period
    const disconnectedAt = fakeNowMs;
    const closeWait = new Promise<void>((resolve) => ws1.once("close", () => resolve()));
    ws1.close(1000, "power_cut");
    await closeWait;
    // Allow server socket close handler to complete
    await new Promise((resolve) => setTimeout(resolve, 25));

    const stateOffline = relay.deadman.getState(nodeIdentity.nodeId);
    assert.equal(stateOffline?.online, false);

    fakeNowMs = disconnectedAt + 65_000;
    const outageEval = await relay.deadman.evaluate(fakeNowMs);
    assert.equal(outageEval.outageAlerts.length, 1);
    assert.equal(requests.length, 2); // webhook + pushover

    // 6. Reconnect triggers recovery alert
    fakeNowMs += 30_000;
    const ws2 = await connectWebSocket(info.wsUrl);
    const hello2 = (await nextWsJson(ws2)) as HelloMessage;
    const regSig2 = signChallenge(
      buildNodeRegistrationChallenge(hello2.nonce, nodeIdentity.nodeId),
      nodeIdentity.ed25519PrivateKeyPem,
    );
    ws2.sendJson({
      type: "register_node",
      nodeId: nodeIdentity.nodeId,
      ed25519PublicKey: nodeIdentity.ed25519PublicKeyB64,
      x25519PublicKey: nodeIdentity.x25519PublicKeyB64,
      signature: regSig2,
    });
    const reg2 = await nextWsJson(ws2);
    assert.equal(reg2.type, "registered");

    const recoveryEval = await relay.deadman.evaluate(fakeNowMs);
    assert.equal(recoveryEval.recoveryAlerts.length, 1);
    assert.equal(requests.length, 4);
    ws2.close(1000, "done");

    // 7. DELETE /deadman/rules/:nodeId removes rule cleanly
    const del1 = await fetch(`${info.url}/deadman/rules/${encodeURIComponent(nodeIdentity.nodeId)}`, {
      method: "DELETE",
    });
    assert.equal(del1.status, 200);
    const del1Body = (await del1.json()) as { ok: boolean; removed: boolean };
    assert.equal(del1Body.ok, true);
    assert.equal(del1Body.removed, true);

    const del2 = await fetch(`${info.url}/deadman/rules/${encodeURIComponent(nodeIdentity.nodeId)}`, {
      method: "DELETE",
    });
    assert.equal(del2.status, 404);
  } finally {
    await relay.close();
  }
});

test("Relay server enforces adminToken and loopback-only policy on /deadman/* endpoints", async () => {
  const syntheticAdmin = `adm_${randomBytes(8).toString("hex")}`;
  const relayWithToken = createRelayServer({
    host: "127.0.0.1",
    port: 0,
    adminToken: syntheticAdmin,
  });
  const infoToken = await relayWithToken.listen();
  try {
    const unauth = await fetch(`${infoToken.url}/deadman/status`);
    assert.equal(unauth.status, 401);

    const wrong = await fetch(`${infoToken.url}/deadman/status`, {
      headers: { authorization: `Bearer wrong_${randomBytes(4).toString("hex")}` },
    });
    assert.equal(wrong.status, 401);

    const ok = await fetch(`${infoToken.url}/deadman/status`, {
      headers: { authorization: `Bearer ${syntheticAdmin}` },
    });
    assert.equal(ok.status, 200);
  } finally {
    await relayWithToken.close();
  }

  // Without adminToken, non-loopback forwarded IP is blocked with 403 when trustProxy is true
  const relayProxy = createRelayServer({
    host: "127.0.0.1",
    port: 0,
    trustProxy: true,
  });
  const infoProxy = await relayProxy.listen();
  try {
    const remoteAttempt = await fetch(`${infoProxy.url}/deadman/status`, {
      headers: { "x-forwarded-for": "203.0.113.5" },
    });
    assert.equal(remoteAttempt.status, 403);
  } finally {
    await relayProxy.close();
  }
});
