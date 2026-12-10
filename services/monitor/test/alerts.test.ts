import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { ALERT_MESSAGE } from '@cunea/shared';
import type { RollEvent } from '@cunea/shared';
import { SOUND_ALERT_MESSAGE } from '../src/audio-monitor.ts';
import {
  AlertDispatcher,
  ConsoleLogChannel,
  MacNotificationChannel,
  PushoverChannel,
  WebhookChannel,
  createAlertDispatcherFromEnv,
} from '../src/alerts.ts';
import type { AlertChannel, AlertPayload } from '../src/alerts.ts';

const roll: RollEvent = {
  id: 'roll-1',
  source: 'model',
  message: ALERT_MESSAGE,
  detectedAt: '2026-12-09T05:00:00.000Z',
  frameMs: 8_000,
  elapsedMs: 8_750,
};

const payload: AlertPayload = {
  id: roll.id,
  kind: 'tummy_roll',
  title: 'Cunea',
  message: roll.message,
  source: roll.source,
  detectedAt: roll.detectedAt,
  frameMs: roll.frameMs,
};

const offline: AlertPayload = {
  id: 'offline-1',
  kind: 'camera_offline',
  title: 'Camera offline',
  message: 'The camera has been offline for 30 seconds.',
  source: 'model',
  detectedAt: roll.detectedAt,
};

const sound = {
  id: 'sound-1',
  message: SOUND_ALERT_MESSAGE,
  detectedAt: roll.detectedAt,
  db: -18,
};

const soundPayload: AlertPayload = {
  ...sound,
  kind: 'sound',
  title: 'Cunea · Nursery Sound Alert',
  source: 'model',
};

const credentials = { appToken: 'private-app-token', userKey: 'private-user-key' };

function stubFetch(
  t: TestContext,
  respond: (input: string | URL, init: RequestInit) => Response | Promise<Response> =
    () => Response.json({ status: 1 }),
) {
  const fetch = t.mock.fn(async (input: string | URL, init: RequestInit) => respond(input, init));
  t.mock.method(globalThis, 'fetch', fetch);
  return fetch;
}

function captureAlerts() {
  const received: AlertPayload[] = [];
  const channel: AlertChannel = {
    name: 'local',
    async send(alert) { received.push(alert); },
  };
  return { channel, received };
}

test('model rolls preserve event data, use URL defaults, and have no default cooldown', async () => {
  const { channel, received } = captureAlerts();
  const liveViewUrl = 'http://localhost:8081/live';
  const override = 'https://viewer.example/live';
  const dispatcher = new AlertDispatcher([channel], { liveViewUrl });
  const [delivery] = await dispatcher.dispatchRollEvent(roll);
  await dispatcher.dispatchRollEvent({ ...roll, id: 'roll-2' }, override);
  assert.deepEqual(received, [
    { ...payload, liveViewUrl },
    { ...payload, id: 'roll-2', liveViewUrl: override },
  ]);
  assert.equal(delivery.channel, 'local');
  assert.equal(delivery.ok, true);
  assert.equal(delivery.error, undefined);
  assert.equal(new Date(delivery.attemptedAt).toISOString(), delivery.attemptedAt);
  assert.ok(Number.isFinite(delivery.durationMs) && delivery.durationMs >= 0);
  assert.equal(dispatcher.history().length, 2);
});

test('simulated rolls and simulated offline payloads require explicit opt-in', async () => {
  const { channel, received } = captureAlerts();
  const simulatedRoll = { ...roll, source: 'simulated' } as const;
  const simulatedOffline = { ...offline, source: 'simulated' } as const;
  const blocked = new AlertDispatcher([channel], { cooldownMs: { tummy_roll: 60_000 } });
  assert.deepEqual(await blocked.dispatchRollEvent(simulatedRoll), []);
  assert.deepEqual(await blocked.dispatch(simulatedOffline), []);
  assert.deepEqual(blocked.history(), []);
  assert.deepEqual(received, []);
  assert.equal((await blocked.dispatchRollEvent(roll)).length, 1);

  const allowed = new AlertDispatcher([channel], { allowSimulated: true });
  await allowed.dispatchRollEvent(simulatedRoll);
  await allowed.dispatch(simulatedOffline);
  assert.deepEqual(received, [payload, { ...payload, source: 'simulated' }, simulatedOffline]);
});

test('cooldown is reserved before delivery, scoped by kind, and expires at its boundary', async (t) => {
  let now = 50;
  t.mock.method(performance, 'now', () => now);
  const { channel, received } = captureAlerts();
  const dispatcher = new AlertDispatcher([channel], { cooldownMs: { camera_offline: 1_000 } });
  const first = dispatcher.dispatch(offline);
  assert.deepEqual(await dispatcher.dispatch(offline), []);
  await first;
  now = 1_049;
  assert.deepEqual(await dispatcher.dispatch(offline), []);
  await dispatcher.dispatchRollEvent(roll);
  now = 1_050;
  await dispatcher.dispatch({ ...offline, id: 'offline-2' });
  assert.deepEqual(received, [offline, payload, { ...offline, id: 'offline-2' }]);
});

test('sound has its own default cooldown and does not affect roll or offline cooldowns', async (t) => {
  let now = 50;
  t.mock.method(performance, 'now', () => now);
  const { channel, received } = captureAlerts();
  const dispatcher = new AlertDispatcher([channel], { cooldownMs: { roll: 60_000, offline: 60_000 } });

  await dispatcher.dispatchRollEvent(roll);
  const firstSound = dispatcher.dispatchSoundAlert(sound);
  assert.deepEqual(await dispatcher.dispatchSoundAlert({ ...sound, id: 'duplicate' }), []);
  await firstSound;
  await dispatcher.dispatch(offline);
  now = 30_049;
  assert.deepEqual(await dispatcher.dispatchSoundAlert(sound), []);
  now = 30_050;
  const secondSound = { id: 'sound-2', message: sound.message, detectedAt: sound.detectedAt };
  await dispatcher.dispatchSoundAlert(secondSound);
  assert.deepEqual(await dispatcher.dispatchRollEvent(roll), []);
  assert.deepEqual(await dispatcher.dispatch(offline), []);
  now = 60_050;
  await dispatcher.dispatchRollEvent(roll);
  await dispatcher.dispatch(offline);
  assert.deepEqual(received, [payload, soundPayload, offline, {
    ...secondSound, kind: 'sound', title: soundPayload.title, source: 'model',
  }, payload, offline]);
});

test('sound cooldown can be disabled', async () => {
  const { channel, received } = captureAlerts();
  const dispatcher = new AlertDispatcher([channel], { cooldownMs: { sound: 0 } });
  await dispatcher.dispatchSoundAlert(sound);
  await dispatcher.dispatchSoundAlert({ ...sound, id: 'sound-2' });
  assert.deepEqual(received, [soundPayload, { ...soundPayload, id: 'sound-2' }]);
});

test('nursery sound alerts reach Mac, Pushover, webhook, and console channels', async (t) => {
  const run = t.mock.fn(async (_file: string, _args: string[]) => {});
  const fetch = stubFetch(t);
  const log = t.mock.method(console, 'info', () => {});
  const webhookUrl = 'https://relay.example/updates';
  const liveViewUrl = 'http://127.0.0.1:4310';
  const dispatcher = new AlertDispatcher([
    new MacNotificationChannel({ sound: false, run }), new PushoverChannel(credentials),
    new WebhookChannel(webhookUrl), new ConsoleLogChannel(),
  ], { liveViewUrl });

  const deliveries = await dispatcher.dispatchSoundAlert(sound);
  assert.deepEqual(deliveries.map(({ channel, ok }) => [channel, ok]), [
    ['mac', true], ['pushover', true], ['webhook', true], ['console', true],
  ]);
  assert.equal(run.mock.callCount(), 1);
  const [file, args] = run.mock.calls[0].arguments;
  assert.equal(file, '/usr/bin/osascript');
  assert.deepEqual(args.slice(-2), [sound.message, soundPayload.title]);
  assert.equal(fetch.mock.callCount(), 2);
  const [[pushoverEndpoint, pushover], [webhookEndpoint, webhook]] = fetch.mock.calls.map((call) => call.arguments);
  assert.equal(pushoverEndpoint, 'https://api.pushover.net/1/messages.json');
  const form = new URLSearchParams(String(pushover.body));
  assert.deepEqual([form.get('title'), form.get('message'), form.get('url')], [
    soundPayload.title, sound.message, liveViewUrl,
  ]);
  assert.equal(String(webhookEndpoint), webhookUrl);
  assert.deepEqual(JSON.parse(String(webhook.body)), { ...soundPayload, liveViewUrl });
  assert.deepEqual(log.mock.calls[0].arguments, ['[Cunea alert] sound (model)']);
});

test('sync throws, rejected promises, and a stuck channel cannot stop a healthy channel', async () => {
  let markHealthy = () => {};
  const healthy = new Promise<void>((resolveHealthy) => { markHealthy = resolveHealthy; });
  let hungSignal: AbortSignal | undefined;
  const channels: AlertChannel[] = [
    {
      name: 'throws',
      send(alert) {
        alert.message = 'changed message';
        throw new Error('Bearer private-token');
      },
    },
    {
      name: 'rejects',
      async send() { throw 'https://user:private-password@example.test'; },
    },
    {
      name: 'stuck',
      send(_alert, signal) {
        hungSignal = signal;
        return new Promise<void>(() => {});
      },
    },
    {
      name: 'healthy',
      async send(alert) {
        assert.equal(alert.message, roll.message);
        markHealthy();
      },
    },
  ];
  const dispatcher = new AlertDispatcher(channels, { channelTimeoutMs: 20 });
  const deliveries = dispatcher.dispatch(payload);
  await Promise.race([healthy, deliveries]);
  assert.equal(hungSignal?.aborted, false);
  assert.deepEqual((await deliveries).map(({ channel, ok, error }) => [channel, ok, error]), [
    ['throws', false, 'Alert delivery failed.'],
    ['rejects', false, 'Alert delivery failed.'],
    ['stuck', false, 'Alert delivery timed out.'],
    ['healthy', true, undefined],
  ]);
  assert.equal(hungSignal?.aborted, true);
  assert.doesNotMatch(JSON.stringify(dispatcher.history()), /private-token|private-password/);
});

test('history retains the latest 50 completed attempts and returns defensive copies', async () => {
  const channels = Array.from({ length: 55 }, (_, index): AlertChannel => ({
    name: `channel-${index}`,
    async send() {},
  }));
  const dispatcher = new AlertDispatcher(channels);
  const deliveries = await dispatcher.dispatch({ ...payload, liveViewUrl: 'https://viewer.example/?key=private' });
  assert.equal(deliveries.length, 55);
  const expectedNames = channels.slice(-50).map((channel) => channel.name);
  const history = dispatcher.history();
  assert.deepEqual(history.map((entry) => entry.channel), expectedNames);
  assert.doesNotMatch(JSON.stringify(history), /viewer\.example|roll-1/);
  history[0].channel = 'edited history';
  deliveries[5].channel = 'edited return value';
  history.pop();
  assert.deepEqual(dispatcher.history().map((entry) => entry.channel), expectedNames);
});

test('Mac notifications pass text as separate arguments and play the default Ping', async (t) => {
  const run = t.mock.fn(async (_file: string, _args: string[], _signal?: AbortSignal) => {});
  const channel = new MacNotificationChannel({ run });
  const signal = new AbortController().signal;
  const title = '--title "quoted"';
  const message = 'Line one\nLine two \\ $ & " 🍃';
  await channel.send({ ...payload, title, message }, signal);
  assert.equal(run.mock.callCount(), 2);
  const [[notify, args, notifySignal], [play, sound, playSignal]] = run.mock.calls.map((call) => call.arguments);
  assert.equal(notify, '/usr/bin/osascript');
  assert.deepEqual(args, [
    '-e',
    'on run argv\n  display notification (item 1 of argv) with title (item 2 of argv)\nend run',
    '--', message, title,
  ]);
  assert.equal(play, '/usr/bin/afplay');
  assert.deepEqual(sound, ['/System/Library/Sounds/Ping.aiff']);
  assert.equal(notifySignal, signal);
  assert.equal(playSignal, signal);
});

test('Mac audio can be disabled or use a custom path and still runs if the banner fails', async (t) => {
  const quiet = t.mock.fn(async (_file: string, _args: string[]) => {});
  const silentChannel = new MacNotificationChannel({ sound: false, run: quiet });
  await silentChannel.send(payload);
  assert.equal(quiet.mock.callCount(), 1);
  await assert.rejects(silentChannel.send(payload, AbortSignal.abort('private reason')), /was cancelled/);
  assert.equal(quiet.mock.callCount(), 1);

  const run = t.mock.fn(async (file: string, _args: string[]) => {
    if (file === '/usr/bin/osascript') throw new Error('private command output');
  });
  const mac = new MacNotificationChannel({ sound: '-custom sound.aiff', run });
  await assert.rejects(mac.send(payload), { message: 'Mac notification command failed.' });
  assert.deepEqual(run.mock.calls[1].arguments, ['/usr/bin/afplay', [resolve('-custom sound.aiff')], undefined]);
});

test('Pushover posts normal-priority form data and includes the live view link', async (t) => {
  const fetch = stubFetch(t);
  const liveViewUrl = 'https://viewer.example/watch?a=1&b=2';
  await new PushoverChannel(credentials).send({ ...payload, liveViewUrl });
  assert.equal(fetch.mock.callCount(), 1);
  const [endpoint, init] = fetch.mock.calls[0].arguments;
  assert.equal(endpoint, 'https://api.pushover.net/1/messages.json');
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.ok(init.body instanceof URLSearchParams);
  assert.deepEqual(Object.fromEntries(init.body), {
    token: credentials.appToken,
    user: credentials.userKey,
    title: payload.title,
    message: payload.message,
    priority: '0',
    url: liveViewUrl,
  });
});

test('Pushover supplies emergency defaults, bounds retries, and honors custom sounds', async (t) => {
  const fetch = stubFetch(t);
  await new PushoverChannel({ ...credentials, priority: 2 }).send(payload);
  await new PushoverChannel({
    ...credentials, priority: 2, retrySeconds: 5, expireSeconds: 50_000, sound: 'siren',
  }).send(payload);
  await new PushoverChannel({ ...credentials, priority: -2, sound: 'vibrate', retrySeconds: 45 }).send(payload);
  const forms = fetch.mock.calls.map(({ arguments: [, init] }) => new URLSearchParams(String(init.body)));
  assert.deepEqual(forms.map((form) => ['priority', 'retry', 'expire', 'sound', 'url'].map((key) => form.get(key))), [
    ['2', '60', '300', 'persistent', null],
    ['2', '30', '10800', 'siren', null],
    ['-2', null, null, 'vibrate', null],
  ]);
});

test('Pushover failures retain HTTP status or a safe error, never response details', async (t) => {
  const secret = JSON.stringify(credentials);
  const responses = [
    Response.json({ status: 0, errors: [secret] }, { status: 400 }),
    Response.json({ status: 0, errors: [secret] }),
    new Response(secret.slice(0, -1)),
  ];
  stubFetch(t, () => responses.shift()!);
  const channel = new PushoverChannel(credentials);
  await assert.rejects(channel.send(payload), { message: 'Alert endpoint returned HTTP 400.' });
  await assert.rejects(channel.send(payload), { message: 'Pushover did not accept the alert.' });
  const dispatcher = new AlertDispatcher([channel]);
  await dispatcher.dispatch(payload);
  assert.equal(dispatcher.history()[0].error, 'Alert HTTP request failed.');
  assert.doesNotMatch(JSON.stringify(dispatcher.history()), /private-app-token|private-user-key/);
});

test('webhooks send JSON and optional Bearer auth and discard response bodies', async (t) => {
  let cancelledBodies = 0;
  const fetch = stubFetch(t, () => new Response(new ReadableStream({ cancel() { cancelledBodies++; } })));
  const endpoint = 'http://relay.example:8123/api/cunea';
  const liveViewUrl = 'https://viewer.example/live';
  await new WebhookChannel(endpoint, 'private-hook-token').send({ ...offline, liveViewUrl });
  await new WebhookChannel(endpoint).send(offline);
  const [[url, init], [, anonymous]] = fetch.mock.calls.map((call) => call.arguments);
  assert.equal(String(url), endpoint);
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'error');
  assert.deepEqual(JSON.parse(String(init.body)), { ...offline, liveViewUrl });
  assert.equal(new Headers(init.headers).get('content-type'), 'application/json');
  assert.equal(new Headers(init.headers).get('authorization'), 'Bearer private-hook-token');
  assert.equal(new Headers(anonymous.headers).get('authorization'), null);
  assert.equal(cancelledBodies, 2);
});

test('webhook timeout is ten seconds and both timeout and caller cancellation abort fetch', async (t) => {
  const timeout = new AbortController();
  const timeoutSignal = t.mock.method(AbortSignal, 'timeout', (_ms: number) => timeout.signal);
  const fetch = stubFetch(t, (_input, init) => new Promise<Response>((_, reject) => {
    init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
  }));
  const channel = new WebhookChannel('https://relay.example');
  const caller = new AbortController();
  const first = channel.send(payload, caller.signal);
  caller.abort(new Error('private cancellation cause'));
  await assert.rejects(first, { message: 'Alert delivery was cancelled.' });
  await assert.rejects(channel.send(payload, caller.signal), { message: 'Alert delivery was cancelled.' });
  const second = channel.send(payload);
  timeout.abort(new Error('private timeout cause'));
  await assert.rejects(second, { message: 'Alert HTTP request timed out.' });
  assert.equal(fetch.mock.callCount(), 2);
  assert.deepEqual(timeoutSignal.mock.calls.map((call) => call.arguments[0]), [10_000, 10_000, 10_000]);
});

test('invalid webhook URLs and network errors omit credentials from errors', async (t) => {
  const fetch = stubFetch(t, () => { throw new Error('Bearer private-hook-token at ?password=private-password'); });
  for (const url of ['invalid?secret=private', 'ftp://relay.example', 'https://user:private-password@relay.example']) {
    const channel = new WebhookChannel(url);
    await assert.rejects(channel.send(payload), { message: 'Webhook URL must be HTTP(S) with no embedded credentials.' });
  }
  assert.equal(fetch.mock.callCount(), 0);
  const valid = new WebhookChannel('https://relay.example/?password=private-password', 'private-hook-token');
  await assert.rejects(valid.send(payload), { message: 'Alert HTTP request failed.' });
  assert.equal(fetch.mock.callCount(), 1);
});

test('environment wiring honors credentials, emergency overrides, simulation, and the viewer URL', async (t) => {
  const fetch = stubFetch(t);
  const mac = t.mock.method(MacNotificationChannel.prototype, 'send', async () => {});
  const env = {
    ALERT_MAC_ENABLED: 'false',
    ALERT_ALLOW_SIMULATED: 'true',
    PUSHOVER_APP_TOKEN: credentials.appToken,
    PUSHOVER_USER_KEY: credentials.userKey,
    PUSHOVER_PRIORITY: '2',
    PUSHOVER_SOUND: 'echo',
    PUSHOVER_RETRY_S: '45',
    PUSHOVER_EXPIRE_S: '600',
    ALERT_WEBHOOK_URL: 'https://relay.example/updates',
    ALERT_WEBHOOK_TOKEN: 'private-hook-token',
  };
  const liveViewUrl = 'https://viewer.example/live';
  const dispatcher = createAlertDispatcherFromEnv(env, liveViewUrl);
  const simulated = { ...roll, source: 'simulated' } as const;
  const deliveries = await dispatcher.dispatchRollEvent(simulated);
  assert.deepEqual(deliveries.map(({ channel, ok }) => [channel, ok]), [['pushover', true], ['webhook', true]]);
  assert.equal(mac.mock.callCount(), 0);
  const [[, pushover], [, webhook]] = fetch.mock.calls.map((call) => call.arguments);
  const form = new URLSearchParams(String(pushover.body));
  assert.deepEqual(['priority', 'retry', 'expire', 'sound', 'url'].map((key) => form.get(key)), [
    '2', '45', '600', 'echo', liveViewUrl,
  ]);
  assert.equal(new Headers(webhook.headers).get('authorization'), 'Bearer private-hook-token');
  assert.deepEqual(JSON.parse(String(webhook.body)), { ...payload, source: 'simulated', liveViewUrl });
  assert.doesNotMatch(JSON.stringify(dispatcher.history()), /private-|viewer\.example/);

  const blocked = createAlertDispatcherFromEnv({ ...env, ALERT_ALLOW_SIMULATED: undefined });
  assert.deepEqual(await blocked.dispatchRollEvent(simulated), []);
  const incomplete = createAlertDispatcherFromEnv({ ALERT_MAC_ENABLED: 'false', PUSHOVER_APP_TOKEN: credentials.appToken });
  assert.deepEqual(await incomplete.dispatchRollEvent(roll), []);
  assert.equal(fetch.mock.callCount(), 2);
});

test('environment defaults enable Mac only on Darwin and a malformed webhook stays isolated', async (t) => {
  const mac = t.mock.method(MacNotificationChannel.prototype, 'send', async () => {});
  const fetch = stubFetch(t);
  const dispatcher = createAlertDispatcherFromEnv({
    ALERT_MAC_SOUND: 'false',
    ALERT_WEBHOOK_URL: 'invalid?password=private-password',
    PUSHOVER_APP_TOKEN: credentials.appToken,
    PUSHOVER_USER_KEY: credentials.userKey,
    PUSHOVER_PRIORITY: '9',
  });
  const deliveries = await dispatcher.dispatch(offline);
  const expected = [['pushover', true], ['webhook', false]];
  if (process.platform === 'darwin') expected.unshift(['mac', true]);
  assert.deepEqual(deliveries.map(({ channel, ok }) => [channel, ok]), expected);
  assert.equal(mac.mock.callCount(), process.platform === 'darwin' ? 1 : 0);
  assert.equal(fetch.mock.callCount(), 1);
  const [, init] = fetch.mock.calls[0].arguments;
  assert.equal(new URLSearchParams(String(init.body)).get('priority'), '0');
  assert.doesNotMatch(JSON.stringify(dispatcher.history()), /private-password/);
});

test('the optional console channel logs alert kind and source without the payload or URL', async (t) => {
  const log = t.mock.method(console, 'info', () => {});
  const channel = new ConsoleLogChannel();
  await channel.send({ ...payload, liveViewUrl: 'https://viewer.example/?secret=private' });
  assert.equal(log.mock.callCount(), 1);
  assert.deepEqual(log.mock.calls[0].arguments, ['[Cunea alert] tummy_roll (model)']);
});
