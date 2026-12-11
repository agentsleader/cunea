import type { GestureEventSummary, NurseryClimate } from './camera.ts';

import type { EventClipRecord, SleepCoachReport, SpatialNodeSummary, SpatialPackState } from './ecosystem.ts';
import type { NurseryV2Status } from './nursery.ts';

export type * from './camera.ts';
export type * from './nursery.ts';
export type * from './ecosystem.ts';
export type * from './whatsapp.ts';
export * from './remote-transport.ts';
export * from './mobile-session.ts';
export { resolveServerUrl, validateMonitorServerUrl } from './server-config.ts';
export { DEFAULT_CAMERA_STREAM } from './camera.ts';

export const POSITIONS = ['Back', 'Side', 'Tummy', 'Can’t tell'] as const;
export type Position = (typeof POSITIONS)[number];
export const UNKNOWN_POSITION = POSITIONS[3];
export const ALERT_MESSAGE = 'Possible roll onto tummy. Check live view.';
export const SOUND_ALERT_MESSAGE = 'Possible crying or loud sound in nursery. Check live view.';

export type ResultSource = 'simulated' | 'model';
export type RunMode = 'test' | 'model' | 'live';
export type StreamStatus = 'ready' | 'connecting' | 'online' | 'paused' | 'offline' | 'ended';
export type OfflineReason = 'transport' | 'stall';

export interface PositionReading {
  position: Position;
  frameMs: number;
}

export interface RollEvent {
  id: string;
  /** An omitted kind is a roll alert. */
  kind?: 'roll' | 'sound' | 'rule' | 'checkin';
  message: string;
  source: ResultSource;
  frameMs: number;
  detectedAt: string;
  elapsedMs: number;
}

export interface RollWindow {
  onsetMs: number;
  endMs: number;
}

export interface Evaluation {
  missedRolls: number;
  falseAlerts: number;
  duplicates: number;
  detections: { eventId: string; onsetMs: number; serviceLatencyMs: number }[];
}

export interface NurserySnapshot extends NurseryV2Status {
  clips?: EventClipRecord[];
  sleepCoach?: SleepCoachReport;
  nodes?: SpatialNodeSummary[];
  packs?: SpatialPackState[];
  climate?: NurseryClimate | null;
  activeGuests: number;
  gesturesEnabled: boolean;
  lastGesture?: GestureEventSummary | null;
  parentPausedUntil?: string | null;
}

export interface MonitorSnapshot extends NurseryV2Status {
  clips?: EventClipRecord[];
  sleepCoach?: SleepCoachReport;
  nodes?: SpatialNodeSummary[];
  packs?: SpatialPackState[];
  runId: string | null;
  mode: RunMode;
  source: ResultSource | 'preview';
  modelAvailable: boolean;
  modelInput: 'clip' | 'rtsp';
  input: 'clip' | 'rtsp';
  mediaUrl: string;
  liveVideoUrls?: { webrtc: string; mp4: string; talk?: string };
  audio?: { enabled: boolean; level: number; db: number; loud: boolean };
  liveCamera?: { id: string; name: string };
  selectedCameraId?: string;
  startupCamera?: { id: string; error?: string; needsPassword?: boolean };
  posterUrl: string | null;
  status: StreamStatus;
  offlineReason: OfflineReason | null;
  finished: boolean;
  reading: PositionReading | null;
  positions: PositionReading[];
  previewVersion: number;
  events: RollEvent[];
  evaluation: Evaluation | null;
  rollWindows: RollWindow[] | null;
  detectorError: string | null;
  alertsDismissedAt?: string;
  nursery?: NurserySnapshot;
}

export interface GuestSnapshot {
  status: StreamStatus;
  cameraName: string;
  position: Position | null;
  liveVideoUrls?: { webrtc: string };
}

export interface SleepLogEntry {
  timestamp: string;
  cameraId: string;
  kind: 'position' | 'roll_alert' | 'sound_alert' | 'custom_rule' | 'parent_checkin' | 'gesture' | 'climate' | 'stirring';
  position?: Position;
  detail?: string;
  db?: number;
  tempF?: number;
  humidityPct?: number;
}

export interface SleepSummary {
  windowHours: number;
  totalTrackedMinutes: number;
  positionBreakdown: { backPct: number; sidePct: number; tummyPct: number; unknownPct: number };
  rollAlerts: number;
  soundAlerts: number;
  parentCheckIns: number;
  customRuleAlerts: number;
  possibleWakeUps: number;
  wakeCorrelations: string[];
  recentEntries: SleepLogEntry[];
}
