import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { readPrivateRegistry, writePrivateRegistry } from './cnp-nodes.ts';
import type { SpatialPackManifest, SpatialPackId, SpatialPackState as SpatialPack } from '@cunea/shared';
export type { SpatialPackManifest, SpatialPackId, SpatialPackState as SpatialPack } from '@cunea/shared';


const builtInPacks: SpatialPackManifest[] = [
  {
    id: 'nursery',
    name: 'Nursery',
    lifeStage: 'Infants and young children',
    description: 'Track naps, nursery climate, and crib activity. Add an Eye for camera-based position readings.',
    privacyNote: 'Share semantic readings by default. Live camera access is opt-in.',
    recommendedNodes: ['Eye with video', 'Sense with climate or mmWave breathing'],
    eventKinds: ['climate', 'mmwave_breathing', 'position', 'roll_alert', 'sound_alert', 'stirring'],
    defaultEnabled: true,
  },
  {
    id: 'home-security',
    name: 'Home Security',
    lifeStage: 'Households',
    description: 'Follow door activity and room presence, with optional camera monitoring.',
    privacyNote: 'Door and presence sensors provide event metadata without requiring a camera.',
    recommendedNodes: ['Sense with door sensing', 'Sense with mmWave presence', 'Optional Eye'],
    eventKinds: ['door_opened', 'door_closed', 'mmwave_presence'],
    defaultEnabled: false,
  },
  {
    id: 'elder-care',
    name: 'Elder Care',
    lifeStage: 'Older adults',
    description: 'Use zero-camera mmWave and coarse thermal sensing for presence and possible fall alerts.',
    privacyNote: 'Coarse thermal readings and mmWave produce semantic events without identifiable images or audio.',
    recommendedNodes: ['Sense with mmWave presence and coarse thermal', 'Companion with a button'],
    eventKinds: ['mmwave_presence', 'fall_alert', 'button_tap', 'climate'],
    defaultEnabled: false,
  },
  {
    id: 'pet-watch',
    name: 'Pet Watch',
    lifeStage: 'Households with pets',
    description: 'Track room presence and climate, with an optional camera for check-ins.',
    privacyNote: 'Presence and climate sensors can operate without video.',
    recommendedNodes: ['Sense with mmWave presence or climate', 'Optional Eye'],
    eventKinds: ['mmwave_presence', 'climate', 'door_opened', 'door_closed'],
    defaultEnabled: false,
  },
];

export const BUILT_IN_PACKS = Object.freeze(builtInPacks.map((pack) => Object.freeze({
  ...pack, recommendedNodes: Object.freeze(pack.recommendedNodes), eventKinds: Object.freeze(pack.eventKinds),
})));

const defaults = new Map(BUILT_IN_PACKS.map(({ id, defaultEnabled }) => [id, defaultEnabled]));

function packId(value: string): SpatialPackId {
  if (!defaults.has(value as SpatialPackId)) throw new TypeError('Unknown spatial pack.');
  return value as SpatialPackId;
}

export class PackRegistry {
  readonly #path: string;
  #overrides = new Map<SpatialPackId, boolean>();

  /** Use one registry instance per file in a directory dedicated to private monitor data. */
  constructor(path = resolve(homedir(), '.cunea', 'packs.json')) {
    this.#path = resolve(path);
    try {
      const stored = readPrivateRegistry(this.#path);
      if (stored === undefined) return;
      const { version, enabled } = stored as { version?: unknown; enabled?: unknown };
      if (version !== 1 || !enabled || typeof enabled !== 'object' || Array.isArray(enabled)) throw new Error();
      for (const [id, value] of Object.entries(enabled)) {
        if (typeof value !== 'boolean') throw new Error();
        this.#overrides.set(packId(id), value);
      }
    } catch {
      throw new Error('Cunea could not read the saved spatial packs.');
    }
  }

  list(): SpatialPack[] {
    return BUILT_IN_PACKS.map((pack) => ({
      ...pack, recommendedNodes: [...pack.recommendedNodes], eventKinds: [...pack.eventKinds],
      enabled: this.isEnabled(pack.id),
    }));
  }

  isEnabled(id: string): boolean {
    const knownId = packId(id);
    return this.#overrides.get(knownId) ?? defaults.get(knownId)!;
  }

  setEnabled(id: string, enabled: boolean): void {
    const knownId = packId(id);
    if (typeof enabled !== 'boolean') throw new TypeError('Pack enabled state must be a boolean.');
    const overrides = new Map(this.#overrides).set(knownId, enabled);
    writePrivateRegistry(this.#path, { version: 1, enabled: Object.fromEntries(overrides) });
    this.#overrides = overrides;
  }
}
