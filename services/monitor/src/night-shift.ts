import { randomUUID } from 'node:crypto';
import {
  closeSync, constants, fchmodSync, fstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export type CaregiverChannel = 'mac' | 'pushover' | 'whatsapp' | 'webhook';

export interface CaregiverProfile {
  id: string;
  name: string;
  channel?: CaregiverChannel;
  contactHint?: string;
}

export interface NightShiftSlot {
  caregiverId: string;
  startHour: number;
  endHour: number;
}

export interface NightShiftConfig {
  enabled: boolean;
  escalationSeconds: number;
  autoSilenceOnAdultPresent: boolean;
  caregivers: CaregiverProfile[];
  shifts: NightShiftSlot[];
}

export interface PendingEscalation {
  alertId: string;
  kind: string;
  message: string;
  primaryCaregiverId: string;
  backupCaregiverId: string | null;
  createdAt: string;
  escalateAt: string;
  acknowledgedBy: string | null;
  escalated: boolean;
  silencedReason: string | null;
}

export interface OnDutyAssignment {
  hour: number;
  primary: CaregiverProfile | null;
  backup: CaregiverProfile | null;
  activeSlot: NightShiftSlot | null;
}

export interface DispatchAlertInput {
  alertId: string;
  kind: string;
  message: string;
  nowMs?: number;
}

export type NightShiftNotifyFn = (
  caregiver: CaregiverProfile,
  alert: PendingEscalation,
  isEscalation: boolean,
) => void | Promise<void>;

export interface NightShiftState {
  config: NightShiftConfig;
  onDuty: OnDutyAssignment;
  pending: PendingEscalation[];
  history: PendingEscalation[];
}

export interface NightShiftCoordinatorOptions {
  dataDir?: string;
  configPath?: string;
  initialConfig?: Partial<NightShiftConfig>;
  onNotify?: NightShiftNotifyFn;
  now?: () => number;
  getLocalHour?: (ms: number) => number;
  setTimer?: (fn: () => void, delayMs: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export const DEFAULT_ESCALATION_SECONDS = 45;
export const MIN_ESCALATION_SECONDS = 10;
export const MAX_ESCALATION_SECONDS = 600;

const CHANNELS = new Set<CaregiverChannel>(['mac', 'pushover', 'whatsapp', 'webhook']);
const MAX_HISTORY_ENTRIES = 100;

export const DEFAULT_NIGHT_SHIFT_CONFIG: Readonly<NightShiftConfig> = Object.freeze({
  enabled: false,
  escalationSeconds: DEFAULT_ESCALATION_SECONDS,
  autoSilenceOnAdultPresent: true,
  caregivers: [],
  shifts: [],
});

export function clampEscalationSeconds(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_ESCALATION_SECONDS;
  return Math.min(MAX_ESCALATION_SECONDS, Math.max(MIN_ESCALATION_SECONDS, Math.round(value)));
}

function normalizeHour(value: unknown, allowTwentyFour = false): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError('Shift hour must be a finite number.');
  }
  const integer = Math.floor(value);
  if (allowTwentyFour && integer === 24) return 24;
  if (integer < 0 || integer > 23) {
    throw new RangeError(`Shift hour must be between 0 and ${allowTwentyFour ? 24 : 23}.`);
  }
  return integer;
}

function normalizeCaregiver(raw: unknown): CaregiverProfile {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Invalid caregiver profile.');
  }
  const { id, name, channel, contactHint } = raw as Record<string, unknown>;
  if (typeof id !== 'string' || !id.trim() || /\p{Cc}/u.test(id)) {
    throw new Error('Caregiver id must be a non-empty string without control characters.');
  }
  if (typeof name !== 'string' || !name.trim() || /\p{Cc}/u.test(name)) {
    throw new Error('Caregiver name must be a non-empty string without control characters.');
  }
  if (channel !== undefined && (typeof channel !== 'string' || !CHANNELS.has(channel as CaregiverChannel))) {
    throw new Error(`Unsupported caregiver notification channel: ${String(channel)}`);
  }
  if (contactHint !== undefined && (typeof contactHint !== 'string' || /\p{Cc}/u.test(contactHint))) {
    throw new Error('Caregiver contactHint must be a string without control characters.');
  }
  return {
    id: id.trim(),
    name: name.trim(),
    ...(channel !== undefined ? { channel: channel as CaregiverChannel } : {}),
    ...(contactHint !== undefined && contactHint.trim() ? { contactHint: contactHint.trim() } : {}),
  };
}

function normalizeShift(raw: unknown): NightShiftSlot {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Invalid night-shift slot.');
  }
  const { caregiverId, startHour, endHour } = raw as Record<string, unknown>;
  if (typeof caregiverId !== 'string' || !caregiverId.trim()) {
    throw new Error('Night-shift slot caregiverId must be a non-empty string.');
  }
  return {
    caregiverId: caregiverId.trim(),
    startHour: normalizeHour(startHour, false),
    endHour: normalizeHour(endHour, true),
  };
}

export function normalizeNightShiftConfig(
  raw: Partial<NightShiftConfig> | unknown,
  fallback: NightShiftConfig = DEFAULT_NIGHT_SHIFT_CONFIG,
): NightShiftConfig {
  const input = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const enabled = typeof input.enabled === 'boolean' ? input.enabled : fallback.enabled;
  const escalationSeconds = input.escalationSeconds !== undefined
    ? clampEscalationSeconds(input.escalationSeconds)
    : clampEscalationSeconds(fallback.escalationSeconds);
  const autoSilenceOnAdultPresent = typeof input.autoSilenceOnAdultPresent === 'boolean'
    ? input.autoSilenceOnAdultPresent
    : fallback.autoSilenceOnAdultPresent;

  const caregiversSource = Array.isArray(input.caregivers) ? input.caregivers : fallback.caregivers;
  const seenIds = new Set<string>();
  const caregivers: CaregiverProfile[] = [];
  for (const item of caregiversSource) {
    const profile = normalizeCaregiver(item);
    if (seenIds.has(profile.id)) {
      throw new Error(`Duplicate caregiver id: ${profile.id}`);
    }
    seenIds.add(profile.id);
    caregivers.push(profile);
  }

  const shiftsSource = Array.isArray(input.shifts) ? input.shifts : fallback.shifts;
  const shifts: NightShiftSlot[] = shiftsSource.map((slot) => normalizeShift(slot));

  return {
    enabled,
    escalationSeconds,
    autoSilenceOnAdultPresent,
    caregivers,
    shifts,
  };
}

export function hourMatchesShift(hour: number, slot: NightShiftSlot): boolean {
  const normalizedHour = ((Math.floor(hour) % 24) + 24) % 24;
  const start = ((Math.floor(slot.startHour) % 24) + 24) % 24;
  const end = slot.endHour === 24 ? 24 : ((Math.floor(slot.endHour) % 24) + 24) % 24;

  if (end === 24) {
    return normalizedHour >= start && normalizedHour < 24;
  }
  if (start === end) {
    return true;
  }
  if (start < end) {
    return normalizedHour >= start && normalizedHour < end;
  }
  // Overnight wrap (e.g. 22 -> 2 covers 22, 23, 0, 1).
  return normalizedHour >= start || normalizedHour < end;
}

function cloneCaregiver(profile: CaregiverProfile): CaregiverProfile {
  return { ...profile };
}

function cloneSlot(slot: NightShiftSlot): NightShiftSlot {
  return { ...slot };
}

function cloneConfig(config: NightShiftConfig): NightShiftConfig {
  return {
    enabled: config.enabled,
    escalationSeconds: config.escalationSeconds,
    autoSilenceOnAdultPresent: config.autoSilenceOnAdultPresent,
    caregivers: config.caregivers.map(cloneCaregiver),
    shifts: config.shifts.map(cloneSlot),
  };
}

function cloneEscalation(record: PendingEscalation): PendingEscalation {
  return { ...record };
}

function securePrivateDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const { mode } = fstatSync(fd);
    if (mode & 0o1000) {
      throw new Error('Use a dedicated private directory for night-shift configuration.');
    }
    if ((mode & 0o777) !== 0o700) {
      fchmodSync(fd, 0o700);
    }
  } finally {
    closeSync(fd);
  }
}

function readPrivateConfigFile(filePath: string): unknown {
  let fd: number;
  try {
    fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) {
      throw new Error('Invalid private night-shift configuration file.');
    }
    securePrivateDirectory(dirname(filePath));
    fchmodSync(fd, 0o600);
    return JSON.parse(readFileSync(fd, 'utf8'));
  } finally {
    closeSync(fd);
  }
}

function writePrivateConfigFile(filePath: string, value: NightShiftConfig): void {
  const directory = dirname(filePath);
  securePrivateDirectory(directory);
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  const fd = openSync(tempPath, 'wx', 0o600);
  try {
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, JSON.stringify(value, null, 2) + '\n', { flush: true });
    } finally {
      closeSync(fd);
    }
    renameSync(tempPath, filePath);
  } catch (error) {
    try { rmSync(tempPath, { force: true }); } catch { /* preserve primary write error */ }
    throw error;
  }
}

function defaultSetTimer(fn: () => void, delayMs: number): ReturnType<typeof setTimeout> {
  const handle = setTimeout(fn, delayMs);
  handle.unref?.();
  return handle;
}

function defaultClearTimer(handle: unknown): void {
  clearTimeout(handle as ReturnType<typeof setTimeout>);
}

export class NightShiftCoordinator {
  readonly #configPath: string;
  readonly #onNotify?: NightShiftNotifyFn;
  readonly #now: () => number;
  readonly #getLocalHour: (ms: number) => number;
  readonly #setTimer: (fn: () => void, delayMs: number) => unknown;
  readonly #clearTimer: (handle: unknown) => void;
  readonly #pending = new Map<string, PendingEscalation>();
  readonly #timers = new Map<string, unknown>();
  readonly #history: PendingEscalation[] = [];
  #config: NightShiftConfig;
  #disposed = false;

  constructor(options: NightShiftCoordinatorOptions = {}) {
    const dataDir = options.dataDir ?? join(homedir(), '.cunea');
    this.#configPath = options.configPath ?? join(dataDir, 'night-shift.json');
    this.#onNotify = options.onNotify;
    this.#now = options.now ?? Date.now;
    this.#getLocalHour = options.getLocalHour ?? ((ms) => new Date(ms).getHours());
    this.#setTimer = options.setTimer ?? defaultSetTimer;
    this.#clearTimer = options.clearTimer ?? defaultClearTimer;

    const stored = readPrivateConfigFile(this.#configPath);
    if (stored !== undefined) {
      this.#config = normalizeNightShiftConfig(stored);
    } else if (options.initialConfig !== undefined) {
      this.#config = normalizeNightShiftConfig(options.initialConfig);
    } else {
      this.#config = cloneConfig(DEFAULT_NIGHT_SHIFT_CONFIG);
    }
  }

  static async open(options: NightShiftCoordinatorOptions = {}): Promise<NightShiftCoordinator> {
    return new NightShiftCoordinator(options);
  }

  get configPath(): string {
    return this.#configPath;
  }

  getConfig(): NightShiftConfig {
    return cloneConfig(this.#config);
  }

  updateConfig(patch: Partial<NightShiftConfig>): NightShiftConfig {
    const updated = normalizeNightShiftConfig(patch, this.#config);
    writePrivateConfigFile(this.#configPath, updated);
    this.#config = updated;
    return cloneConfig(this.#config);
  }

  setConfig(config: NightShiftConfig): NightShiftConfig {
    const validated = normalizeNightShiftConfig(config, DEFAULT_NIGHT_SHIFT_CONFIG);
    writePrivateConfigFile(this.#configPath, validated);
    this.#config = validated;
    return cloneConfig(this.#config);
  }

  save(): void {
    writePrivateConfigFile(this.#configPath, this.#config);
  }

  getOnDuty(nowMs = this.#now()): OnDutyAssignment {
    const hour = ((Math.floor(this.#getLocalHour(nowMs)) % 24) + 24) % 24;
    const caregiverById = new Map(this.#config.caregivers.map((caregiver) => [caregiver.id, caregiver]));

    let activeSlot: NightShiftSlot | null = null;
    let primary: CaregiverProfile | null = null;

    for (const slot of this.#config.shifts) {
      if (!hourMatchesShift(hour, slot)) continue;
      const candidate = caregiverById.get(slot.caregiverId);
      if (candidate) {
        activeSlot = slot;
        primary = candidate;
        break;
      }
    }

    if (!primary && this.#config.caregivers.length > 0) {
      primary = this.#config.caregivers[0];
    }

    let backup: CaregiverProfile | null = null;
    if (primary) {
      if (activeSlot) {
        const nextHour = activeSlot.endHour % 24;
        for (const slot of this.#config.shifts) {
          if (slot.caregiverId === primary.id) continue;
          if (!hourMatchesShift(nextHour, slot)) continue;
          const nextCaregiver = caregiverById.get(slot.caregiverId);
          if (nextCaregiver) {
            backup = nextCaregiver;
            break;
          }
        }
      }
      if (!backup) {
        backup = this.#config.caregivers.find((caregiver) => caregiver.id !== primary.id) ?? null;
      }
    }

    return {
      hour,
      primary: primary ? cloneCaregiver(primary) : null,
      backup: backup ? cloneCaregiver(backup) : null,
      activeSlot: activeSlot ? cloneSlot(activeSlot) : null,
    };
  }

  dispatchAlert(input: DispatchAlertInput): PendingEscalation | null {
    if (this.#disposed || !this.#config.enabled) return null;
    if (typeof input.alertId !== 'string' || !input.alertId.trim()) {
      throw new Error('Alert alertId must be a non-empty string.');
    }

    const nowMs = input.nowMs ?? this.#now();
    const { primary, backup } = this.getOnDuty(nowMs);
    if (!primary) return null;

    this.#cancelTimer(input.alertId);

    const delayMs = this.#config.escalationSeconds * 1_000;
    const record: PendingEscalation = {
      alertId: input.alertId.trim(),
      kind: input.kind,
      message: input.message,
      primaryCaregiverId: primary.id,
      backupCaregiverId: backup ? backup.id : null,
      createdAt: new Date(nowMs).toISOString(),
      escalateAt: new Date(nowMs + delayMs).toISOString(),
      acknowledgedBy: null,
      escalated: false,
      silencedReason: null,
    };

    this.#pending.set(record.alertId, record);
    this.#emitNotify(primary, record, false);

    if (backup) {
      const backupProfile = cloneCaregiver(backup);
      const alertId = record.alertId;
      const timerHandle = this.#setTimer(() => {
        this.#timers.delete(alertId);
        if (this.#disposed) return;
        const active = this.#pending.get(alertId);
        if (!active || active.acknowledgedBy !== null || active.silencedReason !== null || active.escalated) {
          return;
        }
        active.escalated = true;
        this.#emitNotify(backupProfile, active, true);
      }, delayMs);
      this.#timers.set(alertId, timerHandle);
    }

    return cloneEscalation(record);
  }

  acknowledge(alertIdOrAll: string, caregiverName: string, reason?: string): PendingEscalation[] {
    const actor = caregiverName.trim() || 'caregiver';
    const silencedReason = reason?.trim() ? reason.trim() : null;
    const targets: PendingEscalation[] = [];

    if (alertIdOrAll === 'all' || alertIdOrAll === '*') {
      for (const record of this.#pending.values()) {
        targets.push(record);
      }
    } else {
      const match = this.#pending.get(alertIdOrAll);
      if (match) targets.push(match);
    }

    const resolved: PendingEscalation[] = [];
    for (const record of targets) {
      this.#cancelTimer(record.alertId);
      record.acknowledgedBy = actor;
      if (silencedReason !== null) {
        record.silencedReason = silencedReason;
      }
      this.#pending.delete(record.alertId);
      this.#pushHistory(record);
      resolved.push(cloneEscalation(record));
    }

    return resolved;
  }

  onAdultEnteredRoom(nowMs = this.#now()): PendingEscalation[] {
    void nowMs;
    if (!this.#config.autoSilenceOnAdultPresent) return [];
    if (this.#pending.size === 0) return [];
    return this.acknowledge('all', 'adult_in_room', 'adult_entered_room');
  }

  getState(nowMs = this.#now()): NightShiftState {
    return {
      config: this.getConfig(),
      onDuty: this.getOnDuty(nowMs),
      pending: [...this.#pending.values()].map(cloneEscalation),
      history: this.#history.map(cloneEscalation),
    };
  }

  dispose(): void {
    this.#disposed = true;
    for (const handle of this.#timers.values()) {
      this.#clearTimer(handle);
    }
    this.#timers.clear();
  }

  #cancelTimer(alertId: string): void {
    const handle = this.#timers.get(alertId);
    if (handle !== undefined) {
      this.#clearTimer(handle);
      this.#timers.delete(alertId);
    }
  }

  #pushHistory(record: PendingEscalation): void {
    this.#history.push(cloneEscalation(record));
    if (this.#history.length > MAX_HISTORY_ENTRIES) {
      this.#history.splice(0, this.#history.length - MAX_HISTORY_ENTRIES);
    }
  }

  #emitNotify(caregiver: CaregiverProfile, alert: PendingEscalation, isEscalation: boolean): void {
    if (!this.#onNotify) return;
    try {
      const result = this.#onNotify(cloneCaregiver(caregiver), cloneEscalation(alert), isEscalation);
      if (result && typeof (result as Promise<void>).catch === 'function') {
        void (result as Promise<void>).catch(() => undefined);
      }
    } catch {
      // Notification callbacks must not disrupt timer state or alert tracking.
    }
  }
}
