export interface EventClipRecord {
  id: string;
  cameraId: string;
  reason: string;
  label: string;
  createdAt: string;
  durationSeconds: number;
  sizeBytes: number;
  milestone: boolean;
}

export interface SleepSession {
  startIso: string;
  endIso: string;
  durationMinutes: number;
  kind: 'nap' | 'overnight';
  wakingSound?: string;
  wakeCount: number;
}

export interface NapWindowPrediction {
  earliestIso: string;
  idealIso: string;
  latestIso: string;
  wakeWindowMinutes: number;
  confidence: 'high' | 'medium' | 'low';
  rationale: string;
}

export interface SleepCoachReport {
  sessions: SleepSession[];
  totalSleepMinutes24h: number;
  napCount24h: number;
  longestStretchMinutes: number;
  averageWakeWindowMinutes: number | null;
  currentlySleeping: boolean;
  currentStateSinceIso: string | null;
  nextNapWindow: NapWindowPrediction | null;
  generatedAt: string;
}

export type SpatialNodeRole = 'eye' | 'sense' | 'brain' | 'companion';
export type PrivacyDataTier = 'semantic_only' | 'encrypted_ring' | 'live_media';
export type SpatialNodeCapability =
  | 'video' | 'audio' | 'mmwave_breathing' | 'mmwave_presence' | 'thermal' | 'climate' | 'air_quality'
  | 'door' | 'nightlight' | 'speaker' | 'haptics' | 'vlm_compute' | 'button';

export interface SpatialNodeProfile {
  name: string;
  role: SpatialNodeRole;
  room: string;
  dataTier: PrivacyDataTier;
  capabilities: SpatialNodeCapability[];
  firmware?: string;
  address?: string;
}

export interface SpatialNodeSummary extends SpatialNodeProfile {
  id: string;
  status: 'online' | 'stale' | 'offline';
  pairedAt: string;
  lastSeenAt: string;
  telemetry?: Record<string, unknown>;
}

export interface SpatialEvent {
  id: string;
  kind: string;
  nodeId: string;
  room: string;
  dataTier: PrivacyDataTier;
  summary: string;
  payload: Record<string, unknown>;
  recordedAt: string;
}

export interface AutomationRuleSummary {
  id: string;
  name: string;
  enabled: boolean;
  triggerKind: string;
  room?: string;
  cooldownSeconds: number;
  action: { type: 'webhook' | 'pause_alerts' | 'soothe' | 'notify'; url?: string; minutes?: number; sound?: string; message?: string };
}

export interface SpatialPackManifest {
  id: 'nursery' | 'home-security' | 'elder-care' | 'pet-watch';
  name: string;
  lifeStage: string;
  description: string;
  privacyNote: string;
  recommendedNodes: string[];
  eventKinds: string[];
  defaultEnabled: boolean;
}

export type SpatialPackId = SpatialPackManifest['id'];
export type SpatialPackState = SpatialPackManifest & { enabled: boolean };
