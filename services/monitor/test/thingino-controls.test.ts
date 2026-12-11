import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateSoothingAudio, playSoothingAudio, ThinginoControlsClient } from '../src/thingino-controls.ts';
import type { SoothingSound, ThinginoControlsRequest } from '../src/thingino-controls.ts';

interface Call {
  method: string | undefined;
  route: string;
  originalPath: string;
  contentType: string | null;
  body: string | undefined;
}

const initialTimelapse = { enabled: true, interval: 25, playback_fps: 15, file_frames: 100, max_mb: 4096 };
const timelapseResponse = (timelapse = initialTimelapse) => ({
  ok: true, data: { timelapse, storage_path: '/mnt/mmcblk0p1/raptor/timelapse' },
});
const routes: Record<string, object> = {
  '/api/v1/config': {
    backend: { name: 'raptor', raw: { config_path: '/etc/raptor.conf' } },
    privacy: { enabled: true, channel: 'all' },
    storage: { autostart: true, channel: 0 },
    image: { hflip: true, vflip: false, brightness: 100 },
    streams: [{ id: 0, osd: { enabled: true, time: { enabled: false }, logo: { enabled: true } } }],
  },
  '/api/v1/capabilities/privacy': { enabled: true },
  '/api/v1/runtime/heartbeat': { white_state: 1, rec_ch0: true, rec_ch1: false },
  '/api/v1/runtime/recording': { supported: true, active: true, configured_autostart: true },
  '/api/v1/runtime/streams/0': { id: 0, rtsp_url: 'rtsps://192.168.1.25:322/ch0' },
  '/api/v1/settings/audio/mic-enabled': { mic_enabled: true },
  '/api/v1/settings/audio/spk-enabled': { spk_enabled: false },
  '/api/v1/settings/audio/mic-vol': { mic_vol: -5 },
  '/api/v1/settings/audio/mic-gain': { mic_gain: 0 },
  '/api/v1/settings/audio/mic-noise-suppression': { resource: { mic_noise_suppression: 2 } },
  '/api/v1/settings/audio/mic-high-pass-filter': { mic_high_pass_filter: false },
  '/api/v1/settings/audio/mic-agc-enabled': { mic_agc_enabled: 1 },
  '/api/v1/settings/audio/spk-vol': { spk_vol: 90 },
  '/api/v1/settings/motion/enabled': { enabled: false },
  '/x/json-config-gpio.cgi': { gpio: { led_b: 38, led_r: 39, white: 48 }, led: { startup_indicator: 'blue' },
    available_startup_indicators: 'blue,red' },
  '/x/zoom.cgi?info=1': { status: 'ok', supported: true, factor: 3000 },
  '/x/json-timelapse.cgi': timelapseResponse(),
};

function missingSetting(path: string) {
  return Response.json({ error: { message: `unsupported setting path: ${path}` } }, { status: 400 });
}

function camera(handler: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const request: ThinginoControlsRequest = (originalPath, options) => {
    const url = new URL(originalPath, 'http://crib.local');
    assert.equal(url.origin, 'http://crib.local');
    const headers = new Headers(options.headers);
    assert.equal(headers.get('Accept'), 'application/json');
    assert.equal(options.redirect, 'manual');
    assert.equal(options.cache, 'no-store');
    const route = url.pathname === '/x/agent.cgi' ? url.searchParams.get('agent_path') : url.pathname + url.search;
    assert.ok(route);
    const call = { method: options.method, route, originalPath, contentType: headers.get('Content-Type'),
      body: typeof options.body === 'string' ? options.body : undefined };
    calls.push(call);
    return Promise.resolve(handler(call));
  };
  return { client: new ThinginoControlsClient(request), calls };
}

function readFixture(call: Call) {
  if (call.route === '/api/v1/settings/rtsp/tls') return missingSetting('rtsp/tls');
  const fixture = routes[call.route];
  return fixture ? Response.json(fixture) : new Response(null, { status: 404 });
}

function patchAccepted(call: Call) {
  return Response.json({ status: 'accepted', applied: [], staged: [], restart_required: [], resource: JSON.parse(call.body!) });
}

test('reads the native Raptor configuration, leaves, runtime and CGI envelopes', async () => {
  const { client, calls } = camera(readFixture);
  assert.deepEqual(await client.getNurseryState(), {
    privacy: { supported: true, enabled: true },
    nightlight: { supported: true, enabled: true },
    statusLed: { supported: true, enabled: true },
    image: { supported: true, hflip: true, vflip: false, osdEnabled: false },
    zoom: { supported: true, factor: 3000 },
    audio: { supported: true, micEnabled: true, speakerEnabled: false, micVolume: -5, speakerVolume: 90,
      micGain: 0, micNoiseSuppression: 2, micHighPassFilter: false, micAgcEnabled: true },
    recording: { supported: true, enabled: true, mode: 'continuous' },
    timelapse: { supported: true, enabled: true, interval: 25, playbackFps: 15, storagePath: '/mnt/mmcblk0p1/raptor/timelapse' },
    onCameraMotion: { supported: true, enabled: false },
    rtspTls: { supported: false, enabled: true },
  });
  assert.equal(calls.find(({ route }) => route === '/api/v1/config')?.originalPath,
    '/x/agent.cgi?agent_path=%2Fapi%2Fv1%2Fconfig');
  assert.ok(calls.every(({ method, body }) => method === 'GET' && body === undefined));
});

test('getQuickState extracts daynight from config in a single pass and notifies Raptor priming', async () => {
  const primed: unknown[] = [];
  const { client } = camera((call) => {
    if (call.route === '/api/v1/config') {
      return Response.json({
        ...routes['/api/v1/config'],
        daynight: { enabled: true, force_mode: 'night' },
      });
    }
    return readFixture(call);
  });
  const withHook = new ThinginoControlsClient(
    (path, options) => {
      const url = new URL(path, 'http://crib.local');
      const route = url.pathname === '/x/agent.cgi' ? url.searchParams.get('agent_path')! : url.pathname + url.search;
      if (route === '/api/v1/config') {
        return Promise.resolve(Response.json({ ...routes['/api/v1/config'], daynight: { enabled: false, force_mode: 'day' } }));
      }
      const fixture = routes[route];
      return Promise.resolve(fixture ? Response.json(fixture) : new Response(null, { status: 404 }));
    },
    (dn) => primed.push(dn),
  );
  const quick = await client.getQuickState();
  assert.deepEqual(quick.daynight, { enabled: true, force_mode: 'night' });
  assert.deepEqual(quick.privacy, { supported: true, enabled: true });
  assert.deepEqual(quick.nightlight, { supported: true, enabled: true });
  assert.deepEqual(quick.statusLed, { supported: true, enabled: true });

  const primedQuick = await withHook.getQuickState();
  assert.deepEqual(primedQuick.daynight, { enabled: false, force_mode: 'day' });
  assert.deepEqual(primed, [{ enabled: false, force_mode: 'day' }]);
});

test('feature absence is independent across older builds and false settings remain supported', async () => {
  const { client } = camera((call) => {
    switch (call.route) {
      case '/api/v1/config': return Response.json({ privacy: { enabled: true } });
      case '/api/v1/capabilities/privacy': return Response.json({ enabled: false });
      case '/api/v1/runtime/heartbeat': return Response.json({ white_state: null });
      case '/api/v1/runtime/recording': return Response.json({ supported: false, active: false });
      case '/x/zoom.cgi?info=1': return Response.json({ status: 'ok', supported: false, factor: 1000 });
      case '/api/v1/settings/motion/enabled': return Response.json({ enabled: false });
      case '/api/v1/settings/rtsp/tls': return missingSetting('rtsp/tls');
      default: return new Response('older firmware', { status: 404 });
    }
  });
  assert.deepEqual(await client.getNurseryState(), {
    privacy: { supported: false, enabled: false },
    nightlight: { supported: false, enabled: false },
    statusLed: { supported: false, enabled: false },
    image: { supported: false, hflip: false, vflip: false, osdEnabled: false },
    zoom: { supported: false, factor: 1000 },
    audio: { supported: false, micEnabled: false, speakerEnabled: false },
    recording: { supported: false, enabled: false },
    timelapse: { supported: false, enabled: false, interval: 10, playbackFps: 30 },
    onCameraMotion: { supported: true, enabled: false },
    rtspTls: { supported: false, enabled: false },
  });
});

test('privacy and recording are agent actions, and motion uses its settings leaf', async () => {
  const { client, calls } = camera((call) => call.method === 'PATCH' ? patchAccepted(call) : Response.json({ status: 'accepted' }));
  await client.setPrivacy(true);
  await client.setPrivacy(false);
  await client.setRecording(true);
  await client.setRecording(false);
  await client.setOnCameraMotion(true);
  assert.deepEqual(calls.map(({ method, route, body }) => [method, route, JSON.parse(body!)]), [
    ['POST', '/api/v1/actions/privacy', { enabled: true }],
    ['POST', '/api/v1/actions/privacy', { enabled: false }],
    ['POST', '/api/v1/actions/record', { action: 'start', stream_id: 0 }],
    ['POST', '/api/v1/actions/record', { action: 'stop', stream_id: 0 }],
    ['PATCH', '/api/v1/settings/motion/enabled', { enabled: true }],
  ]);
  assert.ok(calls.every(({ contentType }) => contentType === 'application/json'));
});

test('white nightlight writes through json-imp and verifies the actual hardware state', async () => {
  let whiteState = 0;
  const { client, calls } = camera((call) => {
    if (call.route === '/api/v1/runtime/heartbeat') return Response.json({ white_state: whiteState });
    assert.equal(call.route, '/x/json-imp.cgi');
    assert.equal(call.method, 'POST');
    assert.equal(call.contentType, 'application/json');
    assert.ok(call.body?.endsWith('\n'));
    const payload = JSON.parse(call.body!);
    assert.equal(payload.cmd, 'white');
    whiteState = payload.val;
    // This is the Raptor WebUI CGI's no-message success response.
    return new Response('{"code":200,"result":"success","message":""\n');
  });
  await client.setNightlight(true);
  assert.equal(whiteState, 1);
  await client.setNightlight(false);
  assert.equal(whiteState, 0);
  assert.equal(calls.filter(({ route }) => route === '/x/json-imp.cgi').length, 2);
  assert.equal(calls.filter(({ route }) => route === '/api/v1/runtime/heartbeat').length, 0);

  const noop = camera(({ route }) => route === '/x/json-imp.cgi' ? new Response('ignored') : Response.json({ white_state: 0 }));
  await assert.rejects(noop.client.setNightlight(true), { status: 502 });
});

test('status LED persists the startup color and explicitly drives the Wyze status channels', async () => {
  const { client, calls } = camera((call) => {
    if (call.method === 'GET') return readFixture(call);
    if (call.route === '/x/json-config-gpio.cgi') return Response.json({ status: 'ok', message: 'GPIO configuration saved' });
    const form = new URLSearchParams(call.body);
    return Response.json({ pin: form.get('n'), status: Number(form.get('s')) });
  });
  await client.setStatusLed(false);
  await client.setStatusLed(true);
  assert.deepEqual(calls.map(({ method, route, body }) => [method, route, body]), [
    ['GET', '/x/json-config-gpio.cgi', undefined],
    ['POST', '/x/json-config-gpio.cgi', '{"startup_indicator":"off"}'],
    ['POST', '/x/json-gpio.cgi', 'n=led_r&s=0'],
    ['POST', '/x/json-gpio.cgi', 'n=led_b&s=0'],
    ['GET', '/x/json-config-gpio.cgi', undefined],
    ['POST', '/x/json-config-gpio.cgi', '{"startup_indicator":"blue"}'],
    ['POST', '/x/json-gpio.cgi', 'n=led_r&s=0'],
    ['POST', '/x/json-gpio.cgi', 'n=led_b&s=1'],
  ]);
  assert.ok(calls.filter(({ route }) => route === '/x/json-gpio.cgi').every(({ contentType }) =>
    contentType === 'application/x-www-form-urlencoded'));
});

test('image and audio PATCHes use the exact Raptor leaf names and preserve other overlays', async () => {
  const { client, calls } = camera(patchAccepted);
  await client.setImage({ hflip: true, vflip: true, osdEnabled: true });
  await client.setImage({ osdEnabled: false });
  await client.setAudio({ micEnabled: false, speakerEnabled: true, micVolume: -30, speakerVolume: 120 });
  await client.setAudio({ micEnabled: true, speakerEnabled: false });
  await client.setAudio({ micGain: 31, micNoiseSuppression: 0, micHighPassFilter: true, micAgcEnabled: false });
  await client.setImage({});
  await client.setAudio({});
  const patches = calls.map(({ method, route, body }) => [method, route.replace('/api/v1/settings/', ''), JSON.parse(body!)]);
  assert.deepEqual(patches, [
    ['PATCH', 'image/hflip', { hflip: true }],
    ['PATCH', 'image/vflip', { vflip: true }],
    ['PATCH', 'streams/0/osd/time/enabled', { enabled: true }],
    ['PATCH', 'streams/0/osd/enabled', { enabled: true }],
    ['PATCH', 'streams/0/osd/time/enabled', { enabled: false }],
    ['PATCH', 'audio/spk-enabled', { spk_enabled: true }],
    ['PATCH', 'audio/mic-vol', { mic_vol: -30 }],
    ['PATCH', 'audio/spk-vol', { spk_vol: 120 }],
    ['PATCH', 'audio/mic-enabled', { mic_enabled: false }],
    ['PATCH', 'audio/mic-enabled', { mic_enabled: true }],
    ['PATCH', 'audio/spk-enabled', { spk_enabled: false }],
    ['PATCH', 'audio/mic-gain', { mic_gain: 31 }],
    ['PATCH', 'audio/mic-noise-suppression', { mic_noise_suppression: 0 }],
    ['PATCH', 'audio/mic-high-pass-filter', { mic_high_pass_filter: true }],
    ['PATCH', 'audio/mic-agc-enabled', { mic_agc_enabled: false }],
  ]);
});

test('zoom probes hardware support before issuing the firmware GET change', async () => {
  const { client, calls } = camera((call) => call.route === '/x/zoom.cgi?f=4000'
    ? Response.json({ status: 'ok', factor: 4000, mode: 'inplace' }) : readFixture(call));
  await client.setZoom(4000);
  assert.deepEqual(calls.map(({ method, route }) => [method, route]), [
    ['GET', '/x/zoom.cgi?info=1'], ['GET', '/x/zoom.cgi?f=4000'],
  ]);
  const unavailable = camera(() => Response.json({ status: 'ok', supported: false, factor: 1000 }));
  await assert.rejects(unavailable.client.setZoom(2000), { status: 501 });
  assert.equal(unavailable.calls.length, 1);
});

test('timelapse submits the full form and serializes partial updates without losing settings', async () => {
  let state = { ...initialTimelapse };
  const { client, calls } = camera((call) => {
    if (call.method === 'POST') {
      assert.equal(call.contentType, 'application/x-www-form-urlencoded');
      const body = new URLSearchParams(call.body);
      state = {
        enabled: body.get('enabled') === 'true', interval: Number(body.get('interval')),
        playback_fps: Number(body.get('playback_fps')), file_frames: Number(body.get('file_frames')),
        max_mb: Number(body.get('max_mb')),
      };
    }
    return Response.json(timelapseResponse(state));
  });
  await Promise.all([client.setTimelapse({ enabled: false, interval: 2 }), client.setTimelapse({ playbackFps: 120 })]);
  await client.setTimelapse({});
  assert.deepEqual(calls.map(({ method, body }) => [method, body]), [
    ['GET', undefined], ['POST', 'enabled=false&interval=2&playback_fps=15&file_frames=100&max_mb=4096'],
    ['GET', undefined], ['POST', 'enabled=false&interval=2&playback_fps=120&file_frames=100&max_mb=4096'],
  ]);
  assert.deepEqual(state, { enabled: false, interval: 2, playback_fps: 120, file_frames: 100, max_mb: 4096 });
});

test('RTSP TLS uses a dedicated settings leaf only when the firmware exposes it', async () => {
  let tls = false;
  const future = camera((call) => {
    if (call.route !== '/api/v1/settings/rtsp/tls') return readFixture(call);
    if (call.method === 'GET') return Response.json({ tls });
    tls = JSON.parse(call.body!).tls;
    return patchAccepted(call);
  });
  assert.deepEqual((await future.client.getNurseryState()).rtspTls, { supported: true, enabled: false });
  await future.client.setRtspTls(true);
  assert.deepEqual((await future.client.getNurseryState()).rtspTls, { supported: true, enabled: true });
  assert.ok(future.calls.some(({ method, route, body }) =>
    method === 'PATCH' && route === '/api/v1/settings/rtsp/tls' && body === '{"tls":true}'));
  const current = camera(readFixture);
  await assert.rejects(current.client.setRtspTls(true), { status: 501 });
  assert.deepEqual(current.calls.map(({ method, route }) => [method, route]), [['GET', '/api/v1/settings/rtsp/tls']]);
});

test('invalid input is rejected before any camera request, including partially valid patches', async () => {
  const { client, calls } = camera(readFixture);
  const cases = [
    () => client.setPrivacy('false' as never), () => client.setNightlight(1 as never),
    () => client.setStatusLed(null as never), () => client.setRecording(0 as never),
    () => client.setOnCameraMotion({} as never), () => client.setRtspTls(undefined as never),
    () => client.setImage({ hflip: true, osdEnabled: 'false' as never }), () => client.setImage([] as never),
    () => client.setImage({ brightness: 1 } as never), () => client.setAudio(null as never),
    () => client.setAudio({ speakerEnabled: true, micVolume: -31 }), () => client.setAudio({ speakerVolume: 121 }),
    () => client.setAudio({ micVolume: 1.5 }), () => client.setAudio({ micEnabled: 1 as never }),
    () => client.setAudio({ micVolume: 0, micGain: 32 }), () => client.setAudio({ micGain: -1 }),
    () => client.setAudio({ micNoiseSuppression: 4 }), () => client.setAudio({ micNoiseSuppression: 1.5 }),
    () => client.setAudio({ micHighPassFilter: 1 as never }), () => client.setAudio({ micAgcEnabled: 'false' as never }),
    () => client.setTimelapse({ enabled: 'yes' as never }), () => client.setTimelapse({ interval: 1 }),
    () => client.setTimelapse({ interval: 86401 }), () => client.setTimelapse({ playbackFps: 0 }),
    () => client.setTimelapse({ playbackFps: 121 }), () => client.setTimelapse({ storagePath: '/tmp' } as never),
    ...[999, 4001, 2000.5, NaN, Infinity, '2000'].map((factor) => () => client.setZoom(factor as number)),
  ];
  for (const invalid of cases) await assert.rejects(invalid, { status: 400 });
  assert.deepEqual(calls, []);
});

test('remote failures and transport exceptions never leak response messages', async () => {
  const generic = 'Thingino could not complete the camera control request.';
  const boom = camera(() => Response.json({ error: { message: 'upstream secret' } }, { status: 502 }));
  await assert.rejects(boom.client.setRecording(true), { status: 502, message: generic });
  await assert.rejects(boom.client.getNurseryState(), { status: 502, message: generic });
  const transport = camera(() => { throw new Error('private upstream URL'); });
  await assert.rejects(transport.client.setPrivacy(true), { status: 502, message: generic });
  const missing = camera(() => new Response(null, { status: 404 }));
  await assert.rejects(missing.client.setOnCameraMotion(true), { status: 501 });
  const rejected = camera(() => Response.json({ status: 'error', reason: 'private upstream reason' }));
  await assert.rejects(rejected.client.setPrivacy(true), { status: 502, message: generic });
  const login = camera(() => new Response(null, { status: 302, headers: { Location: '/login.html' } }));
  await assert.rejects(login.client.getNurseryState(), { status: 401 });
});

test('soothing sounds produce faded mono 16 kHz PCM for an injected backchannel', async () => {
  for (const sound of ['pink-noise', 'brown-noise', 'shush', 'chime'] as const) {
    const { pcm, ...format } = generateSoothingAudio(sound, 1);
    assert.deepEqual(format, { format: 'pcm_s16le', sampleRate: 16000, channels: 1 });
    assert.equal(pcm.length, 32000);
    assert.equal(pcm.readInt16LE(0), 0);
    assert.equal(pcm.readInt16LE(pcm.length - 2), 0);
    let peak = 0;
    for (let i = 0; i < pcm.length; i += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)));
    assert.ok(peak > 200 && peak <= 4700);
  }
  let sent = false;
  await playSoothingAudio('shush', async (audio) => {
    assert.equal(audio.pcm.length, 32000);
    assert.equal(audio.format, 'pcm_s16le');
    sent = true;
  }, 1);
  assert.equal(sent, true);
  assert.throws(() => generateSoothingAudio('remote-file' as SoothingSound), { status: 400 });
  assert.throws(() => generateSoothingAudio('chime', 61), { status: 400 });
  await assert.rejects(playSoothingAudio('chime', async () => { throw new Error('upstream secret'); }, 1), {
    status: 502, message: 'Thingino could not play the soothing sound over the speaker backchannel.',
  });
});
