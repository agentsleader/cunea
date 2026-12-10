import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startGo2rtc } from '../src/go2rtc.ts';
import { generateSoothingAudio } from '../src/thingino-controls.ts';

const source = 'rtsp://user:synthetic%23pass@camera.invalid/ch0?test=${CAMERA}';
const cameraUrl = source + '#backchannel=0#media=video';
const ports = { api: 21984, rtsp: 28554, webrtc: 28555 };

test('isolates the passive and talkback streams in one private relay', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cunea-go2rtc-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, 'test-router');
  const report = join(root, 'report.json');
  await writeFile(bin, `#!${process.execPath}
const { readFileSync, statSync, writeFileSync } = require('node:fs');
const path = process.argv[3];
const config = JSON.parse(readFileSync(path, 'utf8'));
writeFileSync(${JSON.stringify(report)}, JSON.stringify({
  path, config, pid: process.pid, mode: statSync(path).mode & 0o777,
  inheritedCameraUrl: 'RTSP_URL' in process.env,
  args: process.argv.slice(2),
}));
console.log(JSON.stringify({ message: '[api] listen', addr: config.api.listen }));
console.log(JSON.stringify({ message: '[rtsp] listen', addr: config.rtsp.listen }));
setInterval(() => {}, 1000);
`, { mode: 0o700 });

  const signal = new AbortController().signal;
  const router = await startGo2rtc({ cameraUrl, root, bin, ports, signal });
  assert.ok(router);
  try {
    const { path, config, pid, mode, inheritedCameraUrl, args } = JSON.parse(await readFile(report, 'utf8'));
    assert.deepEqual(args, ['-c', path]);
    assert.equal(inheritedCameraUrl, false);
    assert.equal(mode, 0o600);
    assert.deepEqual(config.streams, {
      crib_raw: source + '#backchannel=0#keyframe=play',
      crib: ['rtsp://127.0.0.1:28554/crib_raw#backchannel=0', 'ffmpeg:crib_raw#audio=opus'],
      crib_talk: source + '#backchannel=1#media=audio',
    });
    assert.equal(config.api.listen, '127.0.0.1:21984');
    assert.equal(config.api.local_auth, true);
    assert.deepEqual(config.api.allow_paths, ['/api/webrtc', '/api/stream.mp4', '/api/streams']);
    assert.equal(config.rtsp.listen, '127.0.0.1:28554');
    assert.equal(config.webrtc.listen, '127.0.0.1:28555');
    assert.deepEqual(config.webrtc.candidates, ['127.0.0.1:28555']);
    assert.deepEqual(config.webrtc.ice_servers, []);
    assert.deepEqual(config.webrtc.filters, { loopback: true, ips: ['127.0.0.1'], networks: ['udp4', 'tcp4'] });
    assert.equal(config.ffmpeg.rtsp,
      '-timeout {timeout} -user_agent go2rtc/ffmpeg -rtsp_transport tcp -i {input}');
    assert.equal(config.ffmpeg.opus, '-c:a libopus -b:a 64k -ar:a 48000 -ac:a 1 -application audio -vbr on ' +
      '-compression_level 5 -af highpass=f=80,volume=-3dB,' +
      'alimiter=limit=0.8:attack=2:release=40:level=false:latency=true');
    assert.ok(config.app.modules.includes('ffmpeg'));
    assert.ok(config.app.modules.includes('exec'));
    assert.equal(router.running, true);
    assert.equal(router.rtspUrl, 'rtsp://127.0.0.1:28554/crib_raw');
    await assert.rejects(readFile(path), { code: 'ENOENT' });

    const audioAnswer = 'v=0\r\na=group:BUNDLE 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 0\r\na=recvonly\r\n';
    const answer = new Response(audioAnswer + 'm=video 0 UDP/TLS/RTP/SAVPF 0\r\na=inactive\r\n', {
      status: 201, headers: { 'Content-Type': 'application/sdp' },
    });
    const upstreamError = new Response(source, { status: 500, statusText: source, headers: { 'X-Camera': source } });
    const realFetch = globalThis.fetch;
    const fetch = t.mock.method(globalThis, 'fetch', async () => new Response());
    fetch.mock.mockImplementationOnce(async () => answer, 2);
    fetch.mock.mockImplementationOnce(async () => upstreamError, 3);
    const talkOffer = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 0\r\na=sendonly\r\n';
    const talkSignal = new AbortController().signal;
    await router.request('webrtc', signal, 'v=0\r\n');
    await router.request('mp4', signal);
    assert.equal((await router.request('talk', talkSignal, talkOffer.replace('sendonly', 'sendrecv'))).status, 400);
    const accepted = await router.request('talk', talkSignal, talkOffer);
    assert.equal(accepted.status, 201);
    assert.equal(accepted.headers.get('Content-Type'), 'application/sdp');
    assert.equal(await accepted.text(), audioAnswer);
    const rejected = await router.request('talk', talkSignal, talkOffer);
    assert.equal(rejected.status, 500);
    assert.equal(rejected.statusText, '');
    assert.equal(rejected.headers.get('X-Camera'), null);
    assert.equal(await rejected.text(), '');
    assert.equal(upstreamError.bodyUsed, true);

    const [webrtc, mp4, talk] = fetch.mock.calls.map(({ arguments: [url, init] }) => ({ url, init }));
    assert.equal(webrtc.url, 'http://127.0.0.1:21984/api/webrtc?src=crib');
    assert.equal(webrtc.init?.method, 'POST');
    assert.equal(webrtc.init?.body, 'v=0\r\n');
    assert.equal(mp4.url, 'http://127.0.0.1:21984/api/stream.mp4?src=crib_raw&video=h264&audio=aac');
    assert.equal(mp4.init?.method, 'GET');
    assert.equal(mp4.init?.signal, signal);
    assert.equal(talk.url, 'http://127.0.0.1:21984/api/webrtc?src=crib_talk');
    assert.equal(talk.init?.method, 'POST');
    assert.equal(talk.init?.body, talkOffer + 'm=video 0 UDP/TLS/RTP/SAVPF 96\r\nc=IN IP4 0.0.0.0\r\n' +
      'a=mid:cunea-talk-routing\r\na=recvonly\r\na=rtpmap:96 VP8/90000\r\n');
    assert.equal(talk.init?.signal, talkSignal);
    assert.equal(talk.init?.redirect, 'error');
    const headers = new Headers(talk.init?.headers);
    assert.equal(headers.get('Content-Type'), 'application/sdp');
    assert.equal(headers.get('Authorization'), 'Basic ' + Buffer.from('cunea:' + config.api.password).toString('base64'));

    const sources: string[] = [];
    fetch.mock.mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.pathname, '/api/streams');
      assert.equal(url.searchParams.get('dst'), 'crib_talk');
      assert.equal(init?.method, 'POST');
      assert.equal(new Headers(init?.headers).get('Authorization'), headers.get('Authorization'));
      const source = url.searchParams.get('src')!;
      sources.push(source);
      if (source) {
        assert.match(source, /^ffmpeg:http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]+\.wav#audio=auto#input=file$/);
        const wave = await realFetch(source.slice('ffmpeg:'.length).split('#', 1)[0]);
        const bytes = Buffer.from(await wave.arrayBuffer());
        assert.equal(wave.headers.get('content-type'), 'audio/wav');
        assert.equal(bytes.toString('ascii', 0, 4), 'RIFF');
        assert.equal(bytes.readUInt32LE(24), 16000);
        assert.equal(bytes.readUInt32LE(40), 32000);
      }
      return new Response(null, { status: 200 });
    });
    await router.setSoothingAudio(generateSoothingAudio('white_noise', 1));
    await router.setSoothingAudio(generateSoothingAudio('lullaby', 1));
    assert.equal(sources.length, 3);
    assert.equal(sources[1], '');
    assert.notEqual(sources[0], sources[2]);
    await Promise.all([router.stop(), router.stop()]);
    assert.equal(sources.length, 4);
    assert.equal(sources[3], '');
    assert.equal(router.running, false);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  } finally {
    await router.stop();
  }
});

test('reports the relay unavailable when the default binary is absent', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'cunea-go2rtc-missing-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const router = await startGo2rtc({ cameraUrl, root, ports, signal: new AbortController().signal });
  assert.equal(router, undefined);
});
