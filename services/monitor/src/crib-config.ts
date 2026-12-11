import { chmod, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { writePrivateJson } from './camera-secrets.ts';

import type { CameraNurseryConfig, CribRoi, CustomWatchRule, SoothingSelection } from '@cunea/shared';
export type { CameraNurseryConfig, CribRoi, CustomWatchRule } from '@cunea/shared';

export const DEFAULT_NURSERY_CONFIG = Object.freeze({
  cribRoi: null,
  parentAutoPause: Object.freeze({ enabled: true, pauseMinutes: 5 }),
  stirringGrace: Object.freeze({ enabled: true, graceSeconds: 90 }),
  autoSoothe: Object.freeze({ enabled: false, sound: 'shush' as const, durationSeconds: 60 }),
  gesturesEnabled: false,
  breathingEnabled: false,
  customRules: Object.freeze([]),
});

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

function fields(value: unknown, keys: readonly string[], label: string): Record<string, unknown> {
  if (!isObject(value) || Object.keys(value).some((key) => !keys.includes(key))) {
    throw new Error('Invalid ' + label + '.');
  }
  return value;
}

function checkedId(id: unknown, label: string): asserts id is string {
  if (typeof id !== 'string' || !id.trim() || /\p{Cc}/u.test(id)) throw new Error('Invalid ' + label + ' ID.');
}

function isDuration(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function readRoi(value: unknown): CribRoi | null {
  if (value === null) return null;
  const { x, y, w, h } = fields(value, ['x', 'y', 'w', 'h'], 'crib ROI');
  if (!isDuration(x) || !isDuration(y) || !isDuration(w) || !isDuration(h) ||
      w < 0.1 || h < 0.1 || x + w > 1 || y + h > 1) {
    throw new Error('Crib ROI must fit within the normalized frame and be at least 0.1 × 0.1.');
  }
  return { x, y, w, h };
}

function readRules(value: unknown): CustomWatchRule[] {
  if (!Array.isArray(value) || value.length > 5) throw new Error('Use at most 5 custom watch rules per camera.');
  const ids = new Set<string>();
  return Array.from(value, (rule: unknown) => {
    const { id, text, enabled, cooldownMinutes } = fields(rule,
      ['id', 'text', 'enabled', 'cooldownMinutes'], 'custom watch rule');
    checkedId(id, 'custom watch rule');
    if (ids.has(id)) throw new Error('Custom watch rule IDs must be unique for each camera.');
    if (typeof text !== 'string' || !text.trim() || [...text].length > 160 || /\p{Cc}/u.test(text)) {
      throw new Error('Custom watch rule text must contain 1 to 160 characters and no control characters.');
    }
    if (typeof enabled !== 'boolean' || !isDuration(cooldownMinutes)) throw new Error('Invalid custom watch rule settings.');
    ids.add(id);
    return { id, text, enabled, cooldownMinutes };
  });
}

export function isSoothingSelection(value: unknown): value is SoothingSelection {
  return value === 'white_noise' || value === 'shush' || value === 'lullaby' || value === 'adaptive' ||
    (typeof value === 'string' && /^clip:[a-f0-9-]{8,64}$/.test(value));
}

function readConfig(value: unknown, previous: CameraNurseryConfig | typeof DEFAULT_NURSERY_CONFIG): CameraNurseryConfig {
  const {
    cribRoi = previous.cribRoi, parentAutoPause = {}, stirringGrace = {}, autoSoothe = {},
    gesturesEnabled = previous.gesturesEnabled, customRules = previous.customRules,
    breathingEnabled = previous.breathingEnabled,
  } = fields(value, Object.keys(DEFAULT_NURSERY_CONFIG), 'nursery configuration');
  const pause = { ...previous.parentAutoPause, ...fields(parentAutoPause, ['enabled', 'pauseMinutes'], 'parent auto-pause') };
  const grace = { ...previous.stirringGrace, ...fields(stirringGrace, ['enabled', 'graceSeconds'], 'stirring grace') };
  const soothe = { ...previous.autoSoothe, ...fields(autoSoothe, ['enabled', 'sound', 'durationSeconds'], 'auto-soothe') };
  if (typeof pause.enabled !== 'boolean' || !isDuration(pause.pauseMinutes)) throw new Error('Invalid parent auto-pause.');
  if (typeof grace.enabled !== 'boolean' || !isDuration(grace.graceSeconds)) throw new Error('Invalid stirring grace.');
  if (typeof soothe.enabled !== 'boolean' || !isDuration(soothe.durationSeconds) ||
      !isSoothingSelection(soothe.sound)) {
    throw new Error('Invalid auto-soothe.');
  }
  if (typeof gesturesEnabled !== 'boolean') {
    throw new Error('Invalid gestures setting.');
  }
  if (typeof breathingEnabled !== 'boolean') throw new Error('Invalid breathing wellness setting.');
  return {
    cribRoi: readRoi(cribRoi), parentAutoPause: pause, stirringGrace: grace, autoSoothe: soothe,
    gesturesEnabled, breathingEnabled,
    customRules: readRules(customRules),
  };
}

export class NurseryConfigStore {
  readonly #path: string;
  #cameras = new Map<string, CameraNurseryConfig>();
  #pending = Promise.resolve();

  private constructor(path: string) {
    this.#path = path;
  }

  static async open(path = join(homedir(), '.cunea', 'nursery-config.json')): Promise<NurseryConfigStore> {
    const store = new NurseryConfigStore(path);
    let contents: string;
    try {
      contents = await readFile(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return store;
      throw error;
    }
    await chmod(dirname(path), 0o700);
    await chmod(path, 0o600);
    try {
      const data: unknown = JSON.parse(contents);
      if (!isObject(data) || data.version !== 1 || !isObject(data.cameras)) throw new Error();
      for (const [id, config] of Object.entries(data.cameras)) {
        checkedId(id, 'camera');
        store.#cameras.set(id, readConfig(config, DEFAULT_NURSERY_CONFIG));
      }
    } catch (cause) {
      throw new Error('Could not read the saved Cunea nursery configuration.', { cause });
    }
    return store;
  }

  get(cameraId: string): CameraNurseryConfig {
    const config = this.#cameras.get(cameraId);
    return config ? structuredClone(config) : { ...structuredClone(DEFAULT_NURSERY_CONFIG), customRules: [] };
  }

  async update(cameraId: string, patch: unknown): Promise<CameraNurseryConfig> {
    checkedId(cameraId, 'camera');
    const input = structuredClone(patch);
    return this.#change((cameras) => {
      const config = readConfig(input, cameras.get(cameraId) ?? DEFAULT_NURSERY_CONFIG);
      cameras.set(cameraId, config);
      return structuredClone(config);
    });
  }

  async remove(cameraId: string): Promise<void> {
    checkedId(cameraId, 'camera');
    await this.#change((cameras) => {
      cameras.delete(cameraId);
    });
  }

  #change<T>(apply: (cameras: Map<string, CameraNurseryConfig>) => T): Promise<T> {
    const operation = this.#pending.then(async () => {
      const cameras = new Map(this.#cameras);
      const result = apply(cameras);
      await writePrivateJson(this.#path, { version: 1, cameras: Object.fromEntries(cameras) });
      this.#cameras = cameras;
      return result;
    });
    this.#pending = operation.then(() => undefined, () => undefined);
    return operation;
  }
}
