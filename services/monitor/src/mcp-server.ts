import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { answerNurseryQuestion, SPATIAL_QA_MCP_TOOL } from './spatial-qa.ts';
import type { SpatialQaAnswer, SpatialQaContext } from './spatial-qa.ts';

const PROTOCOL_VERSION = '2024-11-05';
const MAX_EVENTS = 50;

type Awaitable<T> = T | Promise<T>;

/** Callback values are projected through the public metadata fields defined below. */
export interface SpatialMcpContext {
  getHomeState(): Awaitable<unknown>;
  listNodes(): Awaitable<unknown>;
  getSleepSummary(): Awaitable<unknown>;
  getRecentEvents(limit: number): Awaitable<unknown>;
  listPacks(): Awaitable<unknown>;
  getAuditSummary(): Awaitable<unknown>;
  getSpatialQaContext?(): Awaitable<SpatialQaContext>;
  askNursery?(question: string): Awaitable<SpatialQaAnswer | unknown>;
}

type RpcId = string | number | null;
export type JsonRpcResponse =
  | { jsonrpc: '2.0'; id: RpcId; result: unknown }
  | { jsonrpc: '2.0'; id: RpcId; error: { code: number; message: string } }
  | undefined;

type Schema = 'text' | 'number' | 'boolean' | { [field: string]: Schema } | readonly [Schema];
type JsonValue = string | number | boolean | null | JsonValue[] | { [field: string]: JsonValue };

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const credentialText = /(?:\b(?:bearer|basic)\s|\b(?:password|passphrase|passwd|pwd|api[_. -]?key|token|secret|authorization|credentials?|cookie|session[_. -]?id)["']?\s*[:=]|\b(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA|ASIA|tskey-)\w|\beyJ[\w-]+\.[\w-]+\.[\w-]+\b)/iu;
const urlOrMedia = /\b(?:[a-z][a-z0-9+.-]*:\/\/|data:|blob:)|<svg\b/i;

function safeText(value: string): string | undefined {
  if (value.length > 512) return;
  const text = value.normalize('NFKC').replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, ' ').trim();
  if (credentialText.test(text) || urlOrMedia.test(text)) return;
  if (text.match(/[A-Za-z0-9_+/-]{32,}={0,2}/g)?.some((part) => !uuid.test(part))) return;
  return text;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function project(value: unknown, schema: Schema, maxItems = 100): JsonValue | undefined {
  if (value === null) return null;
  if (schema === 'text') return typeof value === 'string' ? safeText(value) : undefined;
  if (schema === 'number') return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  if (schema === 'boolean') return typeof value === 'boolean' ? value : undefined;
  if (Array.isArray(schema)) {
    if (!Array.isArray(value)) return;
    const items: JsonValue[] = [];
    for (let index = 0; index < Math.min(maxItems, value.length); index++) {
      const item = project(Object.getOwnPropertyDescriptor(value, index)?.value, schema[0], maxItems);
      if (item !== undefined) items.push(item);
    }
    return items;
  }
  if (!isRecord(value)) return;
  const result: Record<string, JsonValue> = {};
  for (const [field, fieldSchema] of Object.entries<Schema>(schema)) {
    const projected = project(Object.getOwnPropertyDescriptor(value, field)?.value, fieldSchema, maxItems);
    if (projected !== undefined) result[field] = projected;
  }
  return result;
}

const climate = { tempC: 'number', tempF: 'number', humidityPct: 'number', co2Ppm: 'number', vocIndex: 'number' } as const;
const sensorReadings = {
  ...climate, breathingBpm: 'number', presence: 'boolean', doorOpen: 'boolean', fallDetected: 'boolean',
  batteryPct: 'number', buttonTap: 'boolean',
} as const;
const cameraStatus = { id: 'text', name: 'text', room: 'text', status: 'text', online: 'boolean', active: 'boolean' } as const;
const breathing = {
  breathingBpm: 'number', breathsPerMinute: 'number', state: 'text', confidence: 'number',
  signalQuality: 'text', sampleCount: 'number', windowSeconds: 'number', updatedAt: 'text', wellnessOnly: 'boolean',
} as const;
const roomState = {
  id: 'text', name: 'text', climate, breathing, breathingWellness: breathing, alertsPaused: 'boolean',
  camera: cameraStatus, presence: 'boolean',
} as const;
const auditEntry = {
  sequence: 'number', retainedFrom: 'number', kind: 'text', cameraId: 'text', recordedAt: 'text',
} as const;

const projections = {
  get_home_state: {
    rooms: [roomState], activeCamera: cameraStatus, cameraStatus: 'text', climate, breathing, breathingWellness: breathing,
    alertsPaused: 'boolean', alertsPausedUntil: 'text',
  },
  list_nodes: [{
    id: 'text', name: 'text', role: 'text', room: 'text', dataTier: 'text', capabilities: ['text'],
    firmware: 'text', status: 'text', pairedAt: 'text', lastSeenAt: 'text', telemetry: sensorReadings,
  }],
  get_sleep_summary: {
    windowHours: 'number', totalTrackedMinutes: 'number', rollAlerts: 'number', soundAlerts: 'number',
    parentCheckIns: 'number', customRuleAlerts: 'number', possibleWakeUps: 'number', wakeCorrelations: ['text'],
    positionBreakdown: { backPct: 'number', sidePct: 'number', tummyPct: 'number', unknownPct: 'number' },
    recentEntries: [{
      timestamp: 'text', cameraId: 'text', kind: 'text', position: 'text', db: 'number', tempF: 'number', humidityPct: 'number',
    }],
    recentNaps: [{ startedAt: 'text', endedAt: 'text', durationMinutes: 'number' }],
    wakeWindow: { predictedAt: 'text', startsAt: 'text', endsAt: 'text', minutesRemaining: 'number', confidence: 'number' },
    sessions: [{ startIso: 'text', endIso: 'text', durationMinutes: 'number', kind: 'text', wakeCount: 'number' }],
    nextNapWindow: {
      earliestIso: 'text', idealIso: 'text', latestIso: 'text', wakeWindowMinutes: 'number', confidence: 'text', rationale: 'text',
    },
    totalSleepMinutes24h: 'number', napCount24h: 'number', longestStretchMinutes: 'number',
    averageWakeWindowMinutes: 'number', currentlySleeping: 'boolean', currentStateSinceIso: 'text', generatedAt: 'text',
  },
  get_recent_events: [{
    id: 'text', kind: 'text', nodeId: 'text', room: 'text', dataTier: 'text', summary: 'text', recordedAt: 'text',
    cameraId: 'text', timestamp: 'text', position: 'text', message: 'text', source: 'text', detectedAt: 'text',
    payload: { ...sensorReadings, position: 'text', db: 'number' },
  }],
  list_packs: [{
    id: 'text', name: 'text', lifeStage: 'text', description: 'text', privacyNote: 'text',
    recommendedNodes: ['text'], eventKinds: ['text'], defaultEnabled: 'boolean', enabled: 'boolean',
  }],
  get_audit_summary: {
    entries: [auditEntry], count: 'number', retainedFrom: 'number', integrity: 'text', verified: 'boolean',
  },
  ask_nursery: {
    question: 'text',
    intent: 'text',
    answer: 'text',
    highlights: ['text'],
    matchingClipIds: ['text'],
    generatedAt: 'text',
  },
} as const satisfies Record<string, Schema>;

const tools = {
  get_home_state: { description: 'Read rooms, active camera status, climate, breathing wellness, and paused alerts.', load: (context: SpatialMcpContext) => context.getHomeState() },
  list_nodes: { description: 'List paired Eyes, Senses, Brains, and Companions and their online status.', load: (context: SpatialMcpContext) => context.listNodes() },
  get_sleep_summary: { description: 'Read recent sleep and nap summaries and the wake-window prediction.', load: (context: SpatialMcpContext) => context.getSleepSummary() },
  get_recent_events: { description: 'Read recent spatial and nursery events.', load: (context: SpatialMcpContext, limit: number) => context.getRecentEvents(limit) },
  list_packs: { description: 'List available life-stage packs and whether each is enabled.', load: (context: SpatialMcpContext) => context.listPacks() },
  get_audit_summary: { description: 'Read recent tamper-evident audit metadata.', load: (context: SpatialMcpContext) => context.getAuditSummary() },
};

const ERROR_MESSAGES = {
  '-32700': 'Parse error', '-32600': 'Invalid request', '-32601': 'Method not found',
  '-32602': 'Invalid params', '-32603': 'Internal error',
} as const;

function rpcError(id: RpcId, code: keyof typeof ERROR_MESSAGES, message: string = ERROR_MESSAGES[code]): JsonRpcResponse {
  return { jsonrpc: '2.0', id, error: { code: Number(code), message } };
}

function validParams(value: unknown, keys: readonly string[]): boolean {
  return isRecord(value) && Object.keys(value).every((key) => keys.includes(key) || (key === '_meta' && isRecord(value[key])));
}

export async function handleMcpJsonRpc(request: unknown, context: SpatialMcpContext): Promise<JsonRpcResponse> {
  if (!isRecord(request)) return rpcError(null, '-32600');
  const { jsonrpc, method, params = {}, id } = request;
  const notification = !Object.hasOwn(request, 'id');
  if (jsonrpc !== '2.0' || typeof method !== 'string' ||
      (!notification && id !== null && typeof id !== 'string' && !(typeof id === 'number' && Number.isFinite(id)))) {
    return rpcError(null, '-32600');
  }
  if (notification) return undefined;

  const responseId = id as RpcId;
  const success = (result: unknown): JsonRpcResponse => ({ jsonrpc: '2.0', id: responseId, result });
  const invalidParams = () => rpcError(responseId, '-32602');

  try {
    switch (method) {
      case 'initialize': {
        if (!validParams(params, ['protocolVersion', 'capabilities', 'clientInfo'])) return invalidParams();
        const { protocolVersion, capabilities, clientInfo } = params as Record<string, unknown>;
        if ((protocolVersion !== undefined && (typeof protocolVersion !== 'string' || !protocolVersion.length)) ||
            (capabilities !== undefined && !isRecord(capabilities)) ||
            (clientInfo !== undefined && (!isRecord(clientInfo) ||
              typeof clientInfo.name !== 'string' || typeof clientInfo.version !== 'string'))) return invalidParams();
        return success({
          protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} },
          serverInfo: { name: 'cunea-spatial-home', version: '0.1.0' },
        });
      }
      case 'notifications/initialized':
        return rpcError(responseId, '-32600');
      case 'ping':
        return validParams(params, []) ? success({}) : invalidParams();
      case 'tools/list': {
        if (!validParams(params, [])) return invalidParams();
        const hasAskNursery = typeof context.askNursery === 'function' || typeof context.getSpatialQaContext === 'function';
        const listedTools: unknown[] = Object.entries(tools).map(([name, { description }]) => ({
          name, description,
          inputSchema: {
            type: 'object', additionalProperties: false,
            properties: name === 'get_recent_events' ? {
              limit: { type: 'integer', minimum: 1, maximum: MAX_EVENTS, default: 20 },
            } : {},
          },
        }));
        if (hasAskNursery) {
          listedTools.push({
            name: SPATIAL_QA_MCP_TOOL.name,
            description: SPATIAL_QA_MCP_TOOL.description,
            inputSchema: {
              ...SPATIAL_QA_MCP_TOOL.inputSchema,
              additionalProperties: false,
            },
          });
        }
        return success({ tools: listedTools });
      }
      case 'tools/call': {
        if (!isRecord(params) || !validParams(params, ['name', 'arguments']) || typeof params.name !== 'string') {
          return invalidParams();
        }
        if (params.name === SPATIAL_QA_MCP_TOOL.name) {
          const hasAskNursery = typeof context.askNursery === 'function' || typeof context.getSpatialQaContext === 'function';
          if (!hasAskNursery) return rpcError(responseId, '-32602', 'Unknown tool');
          const args = Object.hasOwn(params, 'arguments') ? params.arguments : {};
          if (!isRecord(args) || Object.keys(args).some((key) => key !== 'question')) return invalidParams();
          const question = args.question;
          if (typeof question !== 'string' || !question.trim() || question.length > 500) return invalidParams();
          const data = context.askNursery
            ? await context.askNursery(question)
            : answerNurseryQuestion(question, await context.getSpatialQaContext!());
          const projected = project(data, projections.ask_nursery, 100);
          return success({ content: [{ type: 'text', text: JSON.stringify(projected ?? null) }] });
        }
        if (!Object.hasOwn(tools, params.name)) return rpcError(responseId, '-32602', 'Unknown tool');
        const name = params.name as keyof typeof tools;
        const recentEvents = name === 'get_recent_events';
        const args = Object.hasOwn(params, 'arguments') ? params.arguments : {};
        if (!isRecord(args) || Object.keys(args).some((key) => !recentEvents || key !== 'limit')) return invalidParams();
        const limit = Object.hasOwn(args, 'limit') ? args.limit : 20;
        if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_EVENTS) return invalidParams();

        const data = await tools[name].load(context, limit);
        const schema = name === 'get_audit_summary' && Array.isArray(data) ? [auditEntry] as const : projections[name];
        const projected = project(data, schema, recentEvents ? limit : 100);
        return success({ content: [{ type: 'text', text: JSON.stringify(projected ?? null) }] });
      }
      default:
        return rpcError(responseId, '-32601');
    }
  } catch {
    return rpcError(responseId, '-32603');
  }
}

/** Process newline-delimited JSON-RPC messages on the local stdio transport. */
export async function startStdioMcpServer(
  context: SpatialMcpContext, input: Readable = process.stdin, output: Writable = process.stdout,
): Promise<void> {
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.trim()) continue;
      let response: JsonRpcResponse;
      try {
        response = await handleMcpJsonRpc(JSON.parse(line), context);
      } catch {
        response = rpcError(null, '-32700');
      }
      if (response) {
        await new Promise<void>((resolve, reject) => {
          output.write(JSON.stringify(response) + '\n', (error) => error ? reject(error) : resolve());
        });
      }
    }
  } finally {
    lines.close();
  }
}
