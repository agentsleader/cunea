import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergeDiscovery } from '../src/discover.ts';
import { dnsType, mdnsQuery, parseMdnsPacket } from '../src/discovery-mdns.ts';
import type { MdnsRecord, MdnsService } from '../src/discovery-mdns.ts';
import { onvifProbe, parseOnvifProbeMatches } from '../src/discovery-onvif.ts';

function labels(name: string) {
  return name.replace(/\.$/, '').split('.');
}

function wireName(name: string[]) {
  return Buffer.concat([...name.flatMap((label) => {
    const bytes = Buffer.from(label);
    return [Buffer.from([bytes.length]), bytes];
  }), Buffer.from([0])]);
}

function txt(values: string[]) {
  return Buffer.concat(values.flatMap((value) => {
    const bytes = Buffer.from(value);
    return [Buffer.from([bytes.length]), bytes];
  }));
}

function rr(name: Buffer, type: number, data: Buffer, ttl = 120) {
  const header = Buffer.alloc(10);
  header.writeUInt16BE(type);
  header.writeUInt16BE(type === dnsType.ptr ? 1 : 0x8001, 2);
  header.writeUInt32BE(ttl, 4);
  header.writeUInt16BE(data.length, 8);
  return Buffer.concat([name, header, data]);
}

function reply(answers: Buffer[], additional: Buffer[] = []) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0x8400, 2);
  header.writeUInt16BE(answers.length, 6);
  header.writeUInt16BE(additional.length, 10);
  return Buffer.concat([header, ...answers, ...additional]);
}

function pointer(offset: number) {
  return Buffer.from([0xc0 | (offset >> 8), offset & 0xff]);
}

function location(port: number, host: string) {
  const fields = Buffer.alloc(6);
  fields.writeUInt16BE(port, 4);
  return Buffer.concat([fields, wireName(labels(host))]);
}

function service(type: MdnsService, instance: string, host: string, port: number, values: string[] = []): MdnsRecord[] {
  const name = labels(type + '.local');
  const target = [instance, ...name];
  return [
    { type: dnsType.ptr, name, target },
    { type: dnsType.srv, name: target, target: labels(host), port },
    { type: dnsType.txt, name: target, values },
  ];
}

function a(host: string, address: string): MdnsRecord {
  return { type: dnsType.a, name: labels(host), address };
}

const messageId = 'uuid:22ca3d0f-4ce4-44e4-8a47-de6f4b4eedeb';

function envelope(body: string, id = messageId) {
  return Buffer.from('<?xml version="1.0" encoding="UTF-8"?>' +
    '<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" ' +
    'xmlns:a="http://schemas.xmlsoap.org/ws/2004/08/addressing" ' +
    'xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery">' +
    '<s:Header><a:RelatesTo>' + id + '</a:RelatesTo></s:Header>' +
    '<s:Body><d:ProbeMatches>' + body + '</d:ProbeMatches></s:Body></s:Envelope>');
}

function probeMatch(xaddrs: string, scopes = '') {
  return '<d:ProbeMatch><d:XAddrs>' + xaddrs + '</d:XAddrs><d:Scopes>' + scopes + '</d:Scopes></d:ProbeMatch>';
}

test('reads compressed DNS-SD names, addresses, and length-prefixed Thingino TXT records', () => {
  const browse = wireName(labels('_thingino._tcp.local.'));
  const instance = Buffer.concat([Buffer.from('\x0bNursery.Cam'), pointer(12)]);
  const instanceOffset = 12 + browse.length + 10;
  const ptr = rr(browse, dnsType.ptr, instance);
  const srv = rr(pointer(instanceOffset), dnsType.srv, location(80, 'Cam.Local.'));
  const addressOffset = 12 + ptr.length + 2 + 10 + 6;
  const values = ['PRODUCT=Wyze Cam 4', 'streamer=raptor', 'version=main+00414a1', 'mac=02:00:00:00:00:01'];
  const packet = reply([ptr], [
    srv, rr(pointer(instanceOffset), dnsType.txt, txt(values)),
    rr(pointer(addressOffset), dnsType.a, Buffer.from([192, 168, 1, 206])),
  ]);
  const records = parseMdnsPacket(packet);
  assert.deepEqual(records, [
    { type: dnsType.ptr, name: labels('_thingino._tcp.local'), target: ['Nursery.Cam', ...labels('_thingino._tcp.local')] },
    { type: dnsType.srv, name: ['Nursery.Cam', ...labels('_thingino._tcp.local')], target: ['Cam', 'Local'], port: 80 },
    { type: dnsType.txt, name: ['Nursery.Cam', ...labels('_thingino._tcp.local')], values },
    a('Cam.Local.', '192.168.1.206'),
  ]);
  assert.deepEqual(mergeDiscovery([...records, ...service('_rtsp._tcp', 'Camera RTSP', 'CAM.local', 554)]), [{
    id: '02:00:00:00:00:01', name: 'Wyze Cam v4', host: 'cam.local', address: '192.168.1.206',
    scheme: 'http', stream: { scheme: 'rtsp', port: 554, path: '/ch0' }, kind: 'thingino', sources: ['mdns'],
    product: 'Wyze Cam 4', version: 'main+00414a1', streamer: 'raptor', mac: '02:00:00:00:00:01', alreadyAdded: false,
  }]);
});

test('rejects malformed mDNS packets and skips goodbyes', () => {
  const name = ['cam', '_thingino', '_tcp', 'local'];
  const record = rr(wireName(name), dnsType.txt, txt(['product=Camera']));
  const matching = reply([record]);
  matching.writeUInt16BE(513);
  assert.equal(parseMdnsPacket(matching, 513).length, 1);
  for (const packet of [
    Buffer.alloc(3), Buffer.alloc(9_001), matching,
    reply([record]).subarray(0, -1),
    reply([rr(wireName(name), dnsType.txt, Buffer.from([5, 65]))]),
    reply([rr(pointer(12), dnsType.txt, txt(['product=cycle']))]),
    reply([rr(wireName(name), dnsType.srv, Buffer.alloc(5))]),
    reply([rr(wireName(name), dnsType.txt, txt(['product=goodbye']), 0)]),
    mdnsQuery([{ name, type: dnsType.ptr }], 0),
  ]) assert.deepEqual(parseMdnsPacket(packet), []);
});

test('merges by host, address, and MAC and sorts Thingino, RTSP, then ONVIF', () => {
  const records = [
    ...service('_thingino._tcp', 'Nursery', 'cam.local', 80, ['mac=02-00-00-00-00-01']),
    ...service('_thingino._tcp', 'Wi-Fi nursery', 'wifi.local', 80, ['mac=020000000001', 'product=Wyze']),
    ...service('_https._tcp', 'Nursery setup', 'Cam.LOCAL.', 443),
    ...service('_rtsp._tcp', 'Nursery', 'cam.local', 8554),
    ...service('_rtsps._tcp', 'Nursery secure', 'video.local', 8443),
    ...service('_rtsp._tcp', 'Driveway', 'driveway.local', 10554),
    ...service('_rtsp._tcp', 'Backyard', 'backyard.local', 554),
    ...service('_https._tcp', 'Printer settings', 'printer.local', 443),
    a('cam.local', '192.168.1.206'), a('wifi.local', '192.168.1.227'), a('video.local', '192.168.1.227'),
  ];
  const onvif = parseOnvifProbeMatches(envelope(
    probeMatch('http://192.168.1.227:8080/onvif/device_service') +
    probeMatch('https://10.0.0.24:8443/onvif/device_service', 'onvif://www.onvif.org/name/Alley'),
  ));
  const cameras = mergeDiscovery(records, onvif, ['WIFI.LOCAL.', '10.0.0.24']);
  assert.deepEqual(cameras.map(({ name, kind }) => [name, kind]), [
    ['Nursery', 'thingino'], ['Backyard', 'rtsp'], ['Driveway', 'rtsp'], ['Alley', 'onvif'],
  ]);
  assert.deepEqual(cameras[0], {
    id: '02:00:00:00:00:01', name: 'Nursery', host: 'cam.local', address: '192.168.1.206', kind: 'thingino',
    scheme: 'http', stream: { scheme: 'rtsps', port: 8443, path: '/ch0' }, sources: ['mdns', 'onvif'],
    product: 'Wyze', mac: '02:00:00:00:00:01', alreadyAdded: true,
  });
  assert.deepEqual(cameras[2].stream, { scheme: 'rtsp', port: 10554, path: '/' });
  assert.equal(cameras[2].alreadyAdded, false);
  assert.deepEqual(cameras[3].stream, { scheme: 'rtsp', port: 554, path: '/stream1' });
  assert.equal(cameras[3].scheme, 'https');
  assert.equal(cameras[3].alreadyAdded, true);
});

test('Thingino advertises a friendly Wyze Cam v4 label and uses HTTP by default', () => {
  const records = [
    ...service('_thingino._tcp', 'cam', 'cam.local', 80, ['product=wyze_cam4_t41nq_os04d10_atbm6062s']),
    ...service('_https._tcp', 'cam', 'cam.local', 443),
  ];
  const [camera] = mergeDiscovery(records);
  assert.equal(camera.name, 'Wyze Cam v4');
  assert.equal(camera.host, 'cam.local');
  assert.equal(camera.scheme, 'http');
});

test('defaults ports for missing RTSP and advertised RTSPS ports and caps camera results', () => {
  const records = service('_thingino._tcp', 'Camera', 'cam.local', 80);
  assert.equal(mergeDiscovery(records)[0].stream.port, 554);
  assert.deepEqual(mergeDiscovery([...records, ...service('_rtsps._tcp', 'Secure camera', 'cam.local', 0)])[0].stream,
    { scheme: 'rtsps', port: 322, path: '/ch0' });
  const many = Array.from({ length: 70 }, (_, index) =>
    service('_rtsp._tcp', String(index).padStart(2, '0'), 'camera-' + index + '.local', 554)).flat();
  assert.equal(mergeDiscovery(many).length, 50);
  assert.equal(mergeDiscovery(many).at(-1)?.name, '49');
});

test('extracts ONVIF XAddrs and decoded scopes and correlates ProbeMatches', () => {
  const probe = onvifProbe(messageId).toString();
  assert.match(probe, /<a:MessageID>uuid:22ca3d0f-4ce4-44e4-8a47-de6f4b4eedeb<\/a:MessageID>/);
  assert.match(probe, /<d:Types>dn:NetworkVideoTransmitter<\/d:Types>/);
  const packet = envelope(probeMatch(
    'http://10.1.2.3:2020/onvif/device_service https://Patio.Local.:8443/onvif/device_service?one=1&amp;two=2',
    'onvif://www.onvif.org/name/%ZZ onvif://www.onvif.org/name/Patio%20%E2%98%80 ' +
      'onvif://www.onvif.org/hardware/Tapo%20C120 onvif://www.onvif.org/location/outdoors',
  ));
  const matches = parseOnvifProbeMatches(packet, messageId);
  assert.deepEqual(matches, [{
    endpoints: [
      { host: '10.1.2.3', scheme: 'http', port: 2020 },
      { host: 'Patio.Local.', scheme: 'https', port: 8443 },
    ],
    name: 'Patio ☀', product: 'Tapo C120',
  }]);
  assert.deepEqual(mergeDiscovery([], matches), [{
    id: 'patio.local', name: 'Patio ☀', host: 'patio.local', address: '10.1.2.3', scheme: 'https',
    kind: 'onvif', sources: ['onvif'], stream: { scheme: 'rtsp', port: 554, path: '/stream1' },
    product: 'Tapo C120', alreadyAdded: false,
  }]);
  assert.deepEqual(parseOnvifProbeMatches(packet, 'uuid:other'), []);
});

test('rejects malformed, oversized, and entity-bearing SOAP replies', () => {
  const valid = probeMatch('http://192.168.1.1/onvif/device_service');
  for (const packet of [
    envelope(valid).subarray(0, -1),
    envelope(valid.replace('</d:XAddrs>', '</s:XAddrs>')),
    envelope(valid.replace('<d:XAddrs>', '<d:XAddrs invalid=>')),
    envelope(valid.replace('<d:XAddrs>', '<d:XAddrs invalid="&unknown;">')),
    envelope(valid.replace('<d:XAddrs>', '<d:XAddrs><!DOCTYPE XAddrs [<!ENTITY x "http://10.1.2.3">]>')),
    envelope(probeMatch('&unknown;')),
    envelope(probeMatch('http://10.1.2.3:65536/onvif/device_service')),
    envelope(probeMatch('http://10.1.2.3/' + 'x'.repeat(16_384))),
    Buffer.from('<d:ProbeMatches>' + valid + '</d:ProbeMatches>'),
  ]) assert.deepEqual(parseOnvifProbeMatches(packet), []);
});

test('filters unsafe hosts and addresses and bounds untrusted TXT and scope strings', () => {
  const records = [
    ...['8.8.8.8', '127.0.0.1', '169.254.55.4', 'bad..local', 'bad_name.local', 'cam.local\n', 'outside.example'].flatMap(
      (host, index) => service('_thingino._tcp', 'Unsafe ' + index, host, 80),
    ),
    ...service('_rtsp._tcp', 'Mixed', 'mixed.local', 554),
    a('mixed.local', '192.168.10.2'), a('mixed.local', '8.8.8.8'),
    ...service('_rtsp._tcp', 'Link-local', 'link.local', 554), a('link.local', '169.254.55.4'),
    ...service('_thingino._tcp', 'Bad\u0000name', 'good.local', 80, [
      'product=' + 'a'.repeat(240), 'version=bad\u0007value', 'streamer=bad\u202evalue', 'mac=02:foo',
    ]),
  ];
  const onvif = parseOnvifProbeMatches(envelope(
    probeMatch('http://8.8.8.8 http://127.0.0.1 http://169.254.22.3 https://public.example http://bad..local ' +
      'http://mixed.local http://good.local@10.0.1.2 http://0x0a000102 http://192.168.01.1 http://[::1]') +
    probeMatch('http://172.31.0.1:8080', 'onvif://www.onvif.org/name/bad%00name ' +
      'onvif://www.onvif.org/hardware/' + 'b'.repeat(200)),
  ));
  const cameras = mergeDiscovery(records, onvif);
  assert.deepEqual(cameras.map(({ host, address, name, product }) => ({ host, address, name, product })), [
    { host: 'good.local', address: null, name: 'good.local', product: 'a'.repeat(128) },
    { host: '172.31.0.1', address: '172.31.0.1', name: '172.31.0.1', product: 'b'.repeat(128) },
  ]);
  assert.equal(cameras[0].version, undefined);
  assert.equal(cameras[0].streamer, undefined);
  assert.equal(cameras[0].mac, undefined);
});
