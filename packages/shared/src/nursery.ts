export interface MobileDeviceSummary {
  id: string;
  name: string;
  createdAt: string;
  lastSeenAt: string;
  revokedAt?: string;
}

export interface MobilePairingSummary {
  active: boolean;
  expiresAt?: string;
}

export type BreathingState = 'calibrating' | 'steady' | 'motion' | 'paused_or_uncertain';

export interface BreathingReading {
  state: BreathingState;
  breathsPerMinute: number | null;
  confidence: number;
  signalQuality: 'good' | 'fair' | 'low';
  sampleCount: number;
  windowSeconds: number;
  updatedAt: string;
  wellnessOnly: true;
  reason?: string;
}

export type SafeSleepHazardKind =
  | 'loose_blanket' | 'stuffed_animal' | 'pillow_or_bumper' | 'cord_or_strap' | 'inclined_surface' | 'other';

export interface SafeSleepFinding {
  kind: SafeSleepHazardKind;
  label: string;
  severity: 'warn' | 'info';
}

export interface SafeSleepCheckResult {
  status: 'clear' | 'caution' | 'unclear';
  findings: SafeSleepFinding[];
  summary: string;
  checkedAt: string;
  model?: string;
}

export interface ParentVoiceClip {
  id: string;
  label: string;
  durationSeconds: number;
  createdAt: string;
  sizeBytes: number;
}

export interface SoothingSoundStats {
  trials: number;
  settleRate: number;
  avgSettleSeconds: number | null;
}

export interface NurseryV2Status {
  breathingEnabled?: boolean;
  breathing?: BreathingReading;
  lastSafeSleep?: SafeSleepCheckResult;
  voiceClips?: ParentVoiceClip[];
  recommendedSoothe?: string;
}
