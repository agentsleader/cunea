import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import test from 'node:test';
import { handleMcpJsonRpc, startStdioMcpServer } from '../src/mcp-server.ts';
import type { JsonRpcResponse, SpatialMcpContext } from '../src/mcp-server.ts';
import { BUILT_IN_PACKS, PackRegistry } from '../src/packs.ts';

test('the four built-in packs have clean defaults, private persistence, and isolated manifests', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'cnp-packs-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'private', 'packs.json');
  const registry = new PackRegistry(path);
  assert.deepEqual(BUILT_IN_PACKS.map(({ id }) => id), ['nursery', 'home-security', 'elder-care', 'pet-watch']);
  assert.deepEqual(registry.list().filter(({ enabled }) => enabled).map(({ id }) => id), ['nursery']);
  const elderCare = registry.list().find(({ id }) => id === 'elder-care')!;
  assert.match(elderCare.description, /zero-camera mmWave and coarse thermal/);
  assert.match(elderCare.privacyNote, /without identifiable images or audio/);
  elderCare.eventKinds.length = 0;
  elderCare.recommendedNodes.length = 0;
  assert.ok(registry.list().find(({ id }) => id === 'elder-care')!.eventKinds.includes('fall_alert'));
  assert.ok(registry.list().find(({ id }) => id === 'elder-care')!.recommendedNodes.length);

  registry.setEnabled('nursery', false);
  registry.setEnabled('elder-care', true);
  assert.throws(() => registry.setEnabled('__proto__', true), /Unknown spatial pack/);
  assert.throws(() => registry.isEnabled('unknown'), /Unknown spatial pack/);
  assert.throws(() => registry.setEnabled('pet-watch', 'true' as unknown as boolean), /boolean/);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(dirname(path)).mode & 0o777, 0o700);
  chmodSync(path, 0o644);
  chmodSync(dirname(path), 0o755);
  const reopened = new PackRegistry(path);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(dirname(path)).mode & 0o777, 0o700);
  assert.equal(reopened.isEnabled('nursery'), false);
  assert.equal(reopened.isEnabled('elder-care'), true);
  assert.equal(reopened.isEnabled('home-security'), false);
});

const marker = randomBytes(32).toString('base64url');
const rawFrame = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
const event = {
  id: 'climate-reading', kind: 'climate', room: 'Nursery', dataTier: 'semantic_only',
  summary: 'Climate reading', payload: { tempC: 21, humidityPct: 45 },
};

function testContext(): SpatialMcpContext {
  return {
    getHomeState: async () => ({
      rooms: [{ name: 'Nursery', climate: { tempC: 21, apiKey: marker }, snapshot: rawFrame }],
      activeCamera: { name: 'Crib Eye', status: 'online', streamUrl: 'rtsp://cam.local' },
      alertsPaused: false, breathing: { breathingBpm: 24 }, frame: rawFrame, apiKey: marker, arbitrary: marker,
    }),
    listNodes: () => [{
      id: 'sense', name: 'Nursery Sense', role: 'sense', status: 'online', capabilities: ['climate'],
      token: marker, tokenHash: marker, address: '192.168.1.20',
      telemetry: { humidityPct: 45, frame: 'data:image/jpeg;base64,' + rawFrame.toString('base64') },
    }],
    getSleepSummary: () => ({
      totalTrackedMinutes: 44, recentNaps: [{ durationMinutes: 44 }], wakeWindow: { minutesRemaining: 12 },
      nextNapWindow: { idealIso: '2026-01-01T12:00:00.000Z', confidence: 'medium', wakeWindowMinutes: 120 },
      recentEntries: [{ kind: 'position', position: 'Back', detail: marker }],
      wakeCorrelations: ['Possible stirring', 'Bearer ' + marker],
    }),
    getRecentEvents: () => Array.from({ length: 55 }, () => ({
      ...event, payload: { ...event.payload, rawFrame, clientSecret: marker },
    })),
    listPacks: () => [{
      id: 'nursery', enabled: true, privacyNote: 'Local processing', credentials: marker, description: marker,
    }],
    getAuditSummary: () => ({
      verified: true,
      entries: [{ kind: 'camera_paired', recordedAt: '2026-01-01T00:00:00.000Z', sequence: 7, actor: marker, detail: marker }],
    }),
  };
}

function request(method: string, params?: unknown) {
  return { jsonrpc: '2.0', id: 0, method, ...(params !== undefined && { params }) };
}

function result(response: JsonRpcResponse): unknown {
  assert.ok(response && 'result' in response, JSON.stringify(response));
  return response.result;
}

function toolValue(response: JsonRpcResponse): unknown {
  const value = result(response) as { content: { type: string; text: string }[] };
  assert.equal(value.content.length, 1);
  assert.equal(value.content[0].type, 'text');
  assert.ok(!value.content[0].text.includes(marker));
  assert.ok(!value.content[0].text.includes(rawFrame.toString('base64')));
  assert.ok(!value.content[0].text.includes('rtsp://'));
  return JSON.parse(value.content[0].text);
}

function errorCode(response: JsonRpcResponse): number {
  assert.ok(response && 'error' in response);
  return response.error.code;
}

test('MCP initializes at the supported version and advertises only six read-only tools', async () => {
  const context = testContext();
  const initialized = await handleMcpJsonRpc(request('initialize', {
    protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'Fixture client', version: '1' },
  }), context);
  assert.deepEqual(initialized, {
    jsonrpc: '2.0', id: 0, result: {
      protocolVersion: '2024-11-05', capabilities: { tools: {} },
      serverInfo: { name: 'cunea-spatial-home', version: '0.1.0' },
    },
  });
  assert.equal(await handleMcpJsonRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, context), undefined);
  const listing = result(await handleMcpJsonRpc(request('tools/list'), context)) as {
    tools: { name: string; inputSchema: { type: string; properties: { limit?: { maximum: number } } } }[];
  };
  assert.deepEqual(listing.tools.map(({ name }) => name), [
    'get_home_state', 'list_nodes', 'get_sleep_summary', 'get_recent_events', 'list_packs', 'get_audit_summary',
  ]);
  assert.ok(listing.tools.every(({ inputSchema }) => inputSchema.type === 'object'));
  assert.equal(listing.tools[3].inputSchema.properties.limit?.maximum, 50);
});

test('all six MCP tools project public metadata and bound event results', async (t) => {
  const context = testContext();
  const recent = t.mock.method(context, 'getRecentEvents', context.getRecentEvents);
  const call = async (name: string, args?: object) =>
    toolValue(await handleMcpJsonRpc(request('tools/call', { name, ...(args && { arguments: args }) }), context));

  assert.deepEqual(await call('get_home_state'), {
    rooms: [{ name: 'Nursery', climate: { tempC: 21 } }],
    activeCamera: { name: 'Crib Eye', status: 'online' }, breathing: { breathingBpm: 24 }, alertsPaused: false,
  });
  assert.deepEqual(await call('list_nodes'), [{
    id: 'sense', name: 'Nursery Sense', role: 'sense', status: 'online',
    capabilities: ['climate'], telemetry: { humidityPct: 45 },
  }]);
  assert.deepEqual(await call('get_sleep_summary'), {
    totalTrackedMinutes: 44, recentNaps: [{ durationMinutes: 44 }], wakeWindow: { minutesRemaining: 12 },
    nextNapWindow: { idealIso: '2026-01-01T12:00:00.000Z', confidence: 'medium', wakeWindowMinutes: 120 },
    recentEntries: [{ kind: 'position', position: 'Back' }], wakeCorrelations: ['Possible stirring'],
  });
  assert.deepEqual(await call('get_recent_events', { limit: 2 }), [event, event]);
  assert.equal((await call('get_recent_events') as unknown[]).length, 20);
  assert.equal((await call('get_recent_events', { limit: 50 }) as unknown[]).length, 50);
  assert.deepEqual(recent.mock.calls.map(({ arguments: args }) => args), [[2], [20], [50]]);
  assert.deepEqual(await call('list_packs'), [{ id: 'nursery', enabled: true, privacyNote: 'Local processing' }]);
  assert.deepEqual(await call('get_audit_summary'), {
    verified: true, entries: [{ kind: 'camera_paired', recordedAt: '2026-01-01T00:00:00.000Z', sequence: 7 }],
  });
});

test('MCP rejects invalid envelopes, methods, tools, and params with clean JSON-RPC errors', async () => {
  const context = testContext();
  assert.equal(errorCode(await handleMcpJsonRpc(null, context)), -32600);
  assert.equal(errorCode(await handleMcpJsonRpc({ ...request('initialize'), id: {} }, context)), -32600);
  assert.equal(errorCode(await handleMcpJsonRpc(request('camera/start'), context)), -32601);
  assert.equal(errorCode(await handleMcpJsonRpc(request('tools/list', []), context)), -32602);
  assert.equal(errorCode(await handleMcpJsonRpc(request('initialize', { clientInfo: 'fixture' }), context)), -32602);
  for (const name of ['revoke_node', 'constructor', '__proto__']) {
    assert.equal(errorCode(await handleMcpJsonRpc(request('tools/call', { name }), context)), -32602);
  }
  for (const limit of [0, 51, 1.5, '5', null]) {
    assert.equal(errorCode(await handleMcpJsonRpc(request('tools/call', {
      name: 'get_recent_events', arguments: { limit },
    }), context)), -32602);
  }
  for (const args of [{ unexpected: true }, [], null]) {
    assert.equal(errorCode(await handleMcpJsonRpc(request('tools/call', { name: 'list_packs', arguments: args }),
      context)), -32602);
  }
  context.listNodes = async () => { throw new Error(marker); };
  const failed = await handleMcpJsonRpc(request('tools/call', { name: 'list_nodes' }), context);
  assert.equal(errorCode(failed), -32603);
  assert.ok(!JSON.stringify(failed).includes(marker));
});

test('stdio sends one JSON line per response and stays silent for notifications', async () => {
  const context = testContext();
  const input = Readable.from([
    JSON.stringify(request('initialize')) + '\r\n',
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n',
    'malformed\n',
    JSON.stringify(request('tools/list')) + '\n',
  ]);
  let printed = '';
  const output = new Writable({
    write(chunk: Buffer, _encoding, done) { printed += chunk.toString('utf8'); done(); },
  });
  await startStdioMcpServer(context, input, output);
  const lines = printed.trimEnd().split('\n').map((line) => JSON.parse(line));
  assert.equal(lines.length, 3);
  assert.equal(lines[0].result.protocolVersion, '2024-11-05');
  assert.equal(lines[1].error.code, -32700);
  assert.equal(lines[2].result.tools.length, 6);
});
