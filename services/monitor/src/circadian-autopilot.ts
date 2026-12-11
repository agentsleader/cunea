import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';

export type CircadianPhase = 'day' | 'bedtime' | 'sleeping' | 'sunrise';
export type AutopilotDevice = 'light' | 'fan' | 'humidifier' | 'sound_curtain';

export interface AutopilotAction {
  id: string;
  device: AutopilotDevice;
  command: string;
  payload: Record<string, unknown>;
  reason: string;
  issuedAt: string;
}

export interface CircadianConfig {
  enabled: boolean;
  bedtimeHour: number;
  wakeHour: number;
  targetTempMinF: number;
  targetTempMaxF: number;
  targetHumidityMinPct: number;
  targetHumidityMaxPct: number;
  deviceCooldownSeconds: number;
  lightTopic?: string;
  fanTopic?: string;
  humidifierTopic?: string;
}

export interface AutopilotInputs {
  nowMs?: number;
  isSleeping?: boolean;
  justWokeUp?: boolean;
  tempF?: number;
  humidityPct?: number;
  ambientDb?: number;
}

export interface AutopilotEvaluationResult {
  phase: CircadianPhase;
  actions: AutopilotAction[];
  suppressedDevices: AutopilotDevice[];
  evaluatedAt: string;
}

export interface AutopilotDeviceState {
  lightMode: 'day' | 'bedtime_amber' | 'sunrise_ramp' | null;
  fanOn: boolean;
  humidifierOn: boolean;
  soundCurtainOn: boolean;
}

export interface CircadianAutopilotOptions {
  dataDir?: string;
  filePath?: string;
  config?: Partial<CircadianConfig>;
  onAction?: (action: AutopilotAction) => void;
  maxHistory?: number;
}

export const FAN_ON_HYSTERESIS_F = 0.5;
export const FAN_OFF_HYSTERESIS_F = 1.0;
export const HUMIDIFIER_ON_HYSTERESIS_PCT = 3;
export const HUMIDIFIER_OFF_HYSTERESIS_PCT = 5;
export const BEDTIME_AMBER_KELVIN = 1_800;
export const BEDTIME_AMBER_BRIGHTNESS_PCT = 15;
export const SUNRISE_START_KELVIN = 2_000;
export const SUNRISE_END_KELVIN = 4_000;
export const SUNRISE_RAMP_MINUTES = 10;

export const DEFAULT_CIRCADIAN_CONFIG: Readonly<CircadianConfig> = Object.freeze({
  enabled: true,
  bedtimeHour: 19,
  wakeHour: 7,
  targetTempMinF: 68,
  targetTempMaxF: 72,
  targetHumidityMinPct: 40,
  targetHumidityMaxPct: 55,
  deviceCooldownSeconds: 300,
  lightTopic: 'cunea/nursery/light/set',
  fanTopic: 'cunea/nursery/fan/set',
  humidifierTopic: 'cunea/nursery/humidifier/set',
});

const CONFIG_FILENAME = 'circadian-autopilot.json';
const STORAGE_VERSION = 1;
const SUNRISE_WINDOW_HOURS = 1;
const DEFAULT_MAX_HISTORY = 100;
const SOUND_CURTAIN_DBFS_THRESHOLD = -26;
const SOUND_CURTAIN_SPL_THRESHOLD = 55;

function validateTopic(topic: unknown, field: string): string | undefined {
  if (topic === undefined) return undefined;
  if (
    typeof topic !== 'string' ||
    topic.trim().length === 0 ||
    topic.length > 256 ||
    /[+#\p{Cc}]/u.test(topic)
  ) {
    throw new RangeError(`Invalid MQTT topic for ${field}.`);
  }
  return topic.trim();
}

function validateConfig(raw: Partial<CircadianConfig>, base: CircadianConfig): CircadianConfig {
  const merged: CircadianConfig = {
    enabled: raw.enabled ?? base.enabled,
    bedtimeHour: raw.bedtimeHour ?? base.bedtimeHour,
    wakeHour: raw.wakeHour ?? base.wakeHour,
    targetTempMinF: raw.targetTempMinF ?? base.targetTempMinF,
    targetTempMaxF: raw.targetTempMaxF ?? base.targetTempMaxF,
    targetHumidityMinPct: raw.targetHumidityMinPct ?? base.targetHumidityMinPct,
    targetHumidityMaxPct: raw.targetHumidityMaxPct ?? base.targetHumidityMaxPct,
    deviceCooldownSeconds: raw.deviceCooldownSeconds ?? base.deviceCooldownSeconds,
    lightTopic: 'lightTopic' in raw ? validateTopic(raw.lightTopic, 'lightTopic') : base.lightTopic,
    fanTopic: 'fanTopic' in raw ? validateTopic(raw.fanTopic, 'fanTopic') : base.fanTopic,
    humidifierTopic: 'humidifierTopic' in raw
      ? validateTopic(raw.humidifierTopic, 'humidifierTopic')
      : base.humidifierTopic,
  };

  if (typeof merged.enabled !== 'boolean') {
    throw new TypeError('Circadian config "enabled" must be a boolean.');
  }
  if (!Number.isFinite(merged.bedtimeHour) || merged.bedtimeHour < 0 || merged.bedtimeHour >= 24) {
    throw new RangeError('bedtimeHour must be in [0, 24).');
  }
  if (!Number.isFinite(merged.wakeHour) || merged.wakeHour < 0 || merged.wakeHour >= 24) {
    throw new RangeError('wakeHour must be in [0, 24).');
  }
  if (
    !Number.isFinite(merged.targetTempMinF) ||
    !Number.isFinite(merged.targetTempMaxF) ||
    merged.targetTempMinF < 50 ||
    merged.targetTempMaxF > 90 ||
    merged.targetTempMinF >= merged.targetTempMaxF
  ) {
    throw new RangeError('Target temperature range must satisfy 50 <= min < max <= 90 °F.');
  }
  if (
    !Number.isFinite(merged.targetHumidityMinPct) ||
    !Number.isFinite(merged.targetHumidityMaxPct) ||
    merged.targetHumidityMinPct < 15 ||
    merged.targetHumidityMaxPct > 85 ||
    merged.targetHumidityMinPct >= merged.targetHumidityMaxPct
  ) {
    throw new RangeError('Target humidity range must satisfy 15 <= min < max <= 85%.');
  }
  if (
    !Number.isFinite(merged.deviceCooldownSeconds) ||
    merged.deviceCooldownSeconds < 0 ||
    merged.deviceCooldownSeconds > 86_400
  ) {
    throw new RangeError('deviceCooldownSeconds must be between 0 and 86,400 seconds.');
  }

  return merged;
}

function isHourInRange(hour: number, startHour: number, endHour: number): boolean {
  const h = ((hour % 24) + 24) % 24;
  const start = ((startHour % 24) + 24) % 24;
  const end = ((endHour % 24) + 24) % 24;
  if (start === end) return false;
  if (start < end) return h >= start && h < end;
  return h >= start || h < end;
}

function writePrivateJsonSync(filePath: string, data: object): void {
  const dir = dirname(filePath);
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    writeFileSync(tempPath, JSON.stringify(data, null, 2) + '\n', {
      mode: 0o600,
      flag: 'wx',
      flush: true,
    });
    chmodSync(tempPath, 0o600);
    renameSync(tempPath, filePath);
  } catch (error) {
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // Preserve the original write failure.
    }
    throw error;
  }
}

/**
 * Closed-Loop Circadian Room Autopilot:
 * - Melatonin-safe 1800K warm amber dim light on bedtime / sleeping
 * - Gentle 10-minute 2000K -> 4000K sunrise wake ramp
 * - Hysteresis-guarded climate control for fan and humidifier
 * - Strict per-device cooldowns preventing smart-plug / appliance short-cycling
 */
export class CircadianAutopilot {
  readonly #filePath?: string;
  readonly #onAction?: (action: AutopilotAction) => void;
  readonly #maxHistory: number;
  readonly #lastDeviceActionMs = new Map<AutopilotDevice, number>();
  readonly #history: AutopilotAction[] = [];

  #config: CircadianConfig;
  #phase: CircadianPhase = 'day';
  #lightMode: AutopilotDeviceState['lightMode'] = null;
  #fanOn = false;
  #humidifierOn = false;
  #soundCurtainOn = false;

  constructor(options: CircadianAutopilotOptions = {}) {
    this.#onAction = options.onAction;
    this.#maxHistory = options.maxHistory ?? DEFAULT_MAX_HISTORY;
    if (!Number.isSafeInteger(this.#maxHistory) || this.#maxHistory < 1) {
      throw new RangeError('maxHistory must be a positive safe integer.');
    }

    if (options.filePath) {
      this.#filePath = resolve(options.filePath);
    } else if (options.dataDir) {
      this.#filePath = resolve(options.dataDir, CONFIG_FILENAME);
    }

    this.#config = { ...DEFAULT_CIRCADIAN_CONFIG };

    let loadedFromDisk = false;
    if (this.#filePath) {
      loadedFromDisk = this.#loadFromDisk(this.#filePath);
    }

    if (options.config) {
      this.#config = validateConfig(options.config, this.#config);
      this.#persist();
    } else if (this.#filePath && !loadedFromDisk) {
      this.#persist();
    }
  }

  static open(
    dataDir: string,
    options: Omit<CircadianAutopilotOptions, 'dataDir' | 'filePath'> = {},
  ): CircadianAutopilot {
    return new CircadianAutopilot({ ...options, dataDir });
  }

  get filePath(): string | undefined {
    return this.#filePath;
  }

  getConfig(): CircadianConfig {
    return { ...this.#config };
  }

  updateConfig(patch: Partial<CircadianConfig>): CircadianConfig {
    this.#config = validateConfig(patch, this.#config);
    this.#persist();
    return this.getConfig();
  }

  getPhase(): CircadianPhase {
    return this.#phase;
  }

  getDeviceState(): AutopilotDeviceState {
    return {
      lightMode: this.#lightMode,
      fanOn: this.#fanOn,
      humidifierOn: this.#humidifierOn,
      soundCurtainOn: this.#soundCurtainOn,
    };
  }

  getRecentActions(): AutopilotAction[] {
    return this.#history.map((action) => ({
      ...action,
      payload: { ...action.payload },
    }));
  }

  /** Determines the circadian phase from sleep telemetry and local wall-clock hour. */
  determinePhase(inputs: AutopilotInputs): CircadianPhase {
    if (inputs.justWokeUp === true) return 'sunrise';
    if (inputs.isSleeping === true) return 'sleeping';

    const nowMs = inputs.nowMs ?? Date.now();
    const date = new Date(nowMs);
    const localHour = date.getHours() + date.getMinutes() / 60;
    const sunriseEndHour = (this.#config.wakeHour + SUNRISE_WINDOW_HOURS) % 24;

    if (isHourInRange(localHour, this.#config.wakeHour, sunriseEndHour)) {
      return 'sunrise';
    }
    if (isHourInRange(localHour, this.#config.bedtimeHour, this.#config.wakeHour)) {
      return 'bedtime';
    }
    return 'day';
  }

  /**
   * Evaluates current circadian phase and room telemetry, emitting any required
   * device actions while honoring hysteresis bands and strict per-device cooldowns.
   */
  evaluate(inputs: AutopilotInputs = {}): AutopilotEvaluationResult {
    const nowMs = inputs.nowMs ?? Date.now();
    if (!Number.isFinite(nowMs)) {
      throw new RangeError('nowMs must be a finite timestamp in milliseconds.');
    }

    const evaluatedAt = new Date(nowMs).toISOString();
    const phase = this.determinePhase(inputs);
    this.#phase = phase;

    const actions: AutopilotAction[] = [];
    const suppressedDevices: AutopilotDevice[] = [];

    if (!this.#config.enabled) {
      return { phase, actions, suppressedDevices, evaluatedAt };
    }

    const tryEmit = (
      device: AutopilotDevice,
      command: string,
      payload: Record<string, unknown>,
      reason: string,
      commit: () => void,
    ): boolean => {
      const cooldownMs = this.#config.deviceCooldownSeconds * 1_000;
      const lastMs = this.#lastDeviceActionMs.get(device);
      if (lastMs !== undefined && nowMs - lastMs < cooldownMs) {
        if (!suppressedDevices.includes(device)) {
          suppressedDevices.push(device);
        }
        return false;
      }

      commit();
      this.#lastDeviceActionMs.set(device, nowMs);

      const action: AutopilotAction = {
        id: randomUUID(),
        device,
        command,
        payload,
        reason,
        issuedAt: evaluatedAt,
      };
      actions.push(action);
      this.#history.push(action);
      if (this.#history.length > this.#maxHistory) {
        this.#history.splice(0, this.#history.length - this.#maxHistory);
      }
      this.#onAction?.(action);
      return true;
    };

    // 1. Circadian Lighting Control
    if (phase === 'bedtime' || phase === 'sleeping') {
      if (this.#lightMode !== 'bedtime_amber') {
        tryEmit(
          'light',
          'bedtime_amber',
          {
            state: 'on',
            brightnessPct: BEDTIME_AMBER_BRIGHTNESS_PCT,
            kelvin: BEDTIME_AMBER_KELVIN,
            blueLightPct: 0,
            ...(this.#config.lightTopic ? { topic: this.#config.lightTopic } : {}),
          },
          `Circadian phase "${phase}": setting warm ${BEDTIME_AMBER_KELVIN}K amber dim light (${BEDTIME_AMBER_BRIGHTNESS_PCT}%) to protect melatonin.`,
          () => {
            this.#lightMode = 'bedtime_amber';
          },
        );
      }
    } else if (phase === 'sunrise') {
      if (this.#lightMode !== 'sunrise_ramp') {
        tryEmit(
          'light',
          'sunrise_ramp',
          {
            state: 'on',
            startKelvin: SUNRISE_START_KELVIN,
            endKelvin: SUNRISE_END_KELVIN,
            startBrightnessPct: 5,
            endBrightnessPct: 80,
            rampMinutes: SUNRISE_RAMP_MINUTES,
            ...(this.#config.lightTopic ? { topic: this.#config.lightTopic } : {}),
          },
          inputs.justWokeUp
            ? `Wake-up detected: starting ${SUNRISE_RAMP_MINUTES}-minute gentle sunrise ramp (${SUNRISE_START_KELVIN}K to ${SUNRISE_END_KELVIN}K).`
            : `Sunrise window reached: starting ${SUNRISE_RAMP_MINUTES}-minute gentle sunrise ramp (${SUNRISE_START_KELVIN}K to ${SUNRISE_END_KELVIN}K).`,
          () => {
            this.#lightMode = 'sunrise_ramp';
          },
        );
      }
    } else if (this.#lightMode === null) {
      // Initial daytime baseline — record without issuing a spurious command.
      this.#lightMode = 'day';
    } else if (this.#lightMode !== 'day') {
      tryEmit(
        'light',
        'daylight_off',
        {
          state: 'off',
          brightnessPct: 0,
          kelvin: SUNRISE_END_KELVIN,
          ...(this.#config.lightTopic ? { topic: this.#config.lightTopic } : {}),
        },
        'Circadian phase "day": ending overnight/sunrise nursery lighting.',
        () => {
          this.#lightMode = 'day';
        },
      );
    }

    // 2. Temperature Fan Hysteresis (ON >= targetTempMaxF + 0.5°F, OFF < targetTempMaxF - 1.0°F)
    if (inputs.tempF !== undefined && Number.isFinite(inputs.tempF)) {
      const fanOnThreshold = this.#config.targetTempMaxF + FAN_ON_HYSTERESIS_F;
      const fanOffThreshold = this.#config.targetTempMaxF - FAN_OFF_HYSTERESIS_F;

      if (!this.#fanOn && inputs.tempF >= fanOnThreshold) {
        tryEmit(
          'fan',
          'on',
          {
            state: 'on',
            tempF: inputs.tempF,
            targetTempMaxF: this.#config.targetTempMaxF,
            ...(this.#config.fanTopic ? { topic: this.#config.fanTopic } : {}),
          },
          `Room temperature ${inputs.tempF.toFixed(1)}°F exceeded upper comfort band (${this.#config.targetTempMaxF}°F + ${FAN_ON_HYSTERESIS_F}°F hysteresis).`,
          () => {
            this.#fanOn = true;
          },
        );
      } else if (this.#fanOn && inputs.tempF < fanOffThreshold) {
        tryEmit(
          'fan',
          'off',
          {
            state: 'off',
            tempF: inputs.tempF,
            targetTempMaxF: this.#config.targetTempMaxF,
            ...(this.#config.fanTopic ? { topic: this.#config.fanTopic } : {}),
          },
          `Room temperature ${inputs.tempF.toFixed(1)}°F cooled below off-band (${fanOffThreshold.toFixed(1)}°F).`,
          () => {
            this.#fanOn = false;
          },
        );
      }
    }

    // 3. Humidity Humidifier Hysteresis (ON <= targetHumidityMinPct - 3%, OFF >= targetHumidityMinPct + 5%)
    if (inputs.humidityPct !== undefined && Number.isFinite(inputs.humidityPct)) {
      const humidifierOnThreshold = this.#config.targetHumidityMinPct - HUMIDIFIER_ON_HYSTERESIS_PCT;
      const humidifierOffThreshold = this.#config.targetHumidityMinPct + HUMIDIFIER_OFF_HYSTERESIS_PCT;

      if (!this.#humidifierOn && inputs.humidityPct <= humidifierOnThreshold) {
        tryEmit(
          'humidifier',
          'on',
          {
            state: 'on',
            humidityPct: inputs.humidityPct,
            targetHumidityMinPct: this.#config.targetHumidityMinPct,
            ...(this.#config.humidifierTopic ? { topic: this.#config.humidifierTopic } : {}),
          },
          `Room humidity ${inputs.humidityPct.toFixed(1)}% dropped below lower comfort band (${this.#config.targetHumidityMinPct}% - ${HUMIDIFIER_ON_HYSTERESIS_PCT}% hysteresis).`,
          () => {
            this.#humidifierOn = true;
          },
        );
      } else if (this.#humidifierOn && inputs.humidityPct >= humidifierOffThreshold) {
        tryEmit(
          'humidifier',
          'off',
          {
            state: 'off',
            humidityPct: inputs.humidityPct,
            targetHumidityMinPct: this.#config.targetHumidityMinPct,
            ...(this.#config.humidifierTopic ? { topic: this.#config.humidifierTopic } : {}),
          },
          `Room humidity ${inputs.humidityPct.toFixed(1)}% recovered to off-band (${humidifierOffThreshold.toFixed(1)}%).`,
          () => {
            this.#humidifierOn = false;
          },
        );
      }
    }

    // 4. Optional Acoustic Sound Curtain support while sleeping
    if (inputs.ambientDb !== undefined && Number.isFinite(inputs.ambientDb)) {
      const loudAmbient =
        (inputs.ambientDb <= 0 && inputs.ambientDb >= SOUND_CURTAIN_DBFS_THRESHOLD) ||
        inputs.ambientDb >= SOUND_CURTAIN_SPL_THRESHOLD;

      if (phase === 'sleeping' && loudAmbient && !this.#soundCurtainOn) {
        tryEmit(
          'sound_curtain',
          'on',
          {
            state: 'on',
            kind: 'brown',
            gain: 0.35,
            ambientDb: inputs.ambientDb,
          },
          `Elevated ambient sound (${inputs.ambientDb.toFixed(1)} dB) detected during sleep: engaging brown-noise sound curtain.`,
          () => {
            this.#soundCurtainOn = true;
          },
        );
      } else if ((phase === 'sunrise' || phase === 'day') && this.#soundCurtainOn) {
        tryEmit(
          'sound_curtain',
          'off',
          {
            state: 'off',
            fadeOutSeconds: 10,
          },
          `Circadian phase "${phase}": fading out sound curtain.`,
          () => {
            this.#soundCurtainOn = false;
          },
        );
      }
    }

    return { phase, actions, suppressedDevices, evaluatedAt };
  }

  #loadFromDisk(filePath: string): boolean {
    let raw: string;
    try {
      const fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (!fstatSync(fd).isFile()) {
          throw new Error('Circadian autopilot config path is not a regular file.');
        }
        fchmodSync(fd, 0o600);
        raw = readFileSync(fd, 'utf8');
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw new Error('Could not read saved circadian autopilot configuration.');
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('Saved circadian autopilot configuration contains invalid JSON.');
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid circadian autopilot configuration format.');
    }
    const { version, config } = parsed as Record<string, unknown>;
    if (version !== STORAGE_VERSION || !config || typeof config !== 'object' || Array.isArray(config)) {
      throw new Error('Unsupported circadian autopilot configuration version.');
    }

    this.#config = validateConfig(config as Partial<CircadianConfig>, this.#config);
    return true;
  }

  #persist(): void {
    if (!this.#filePath) return;
    writePrivateJsonSync(this.#filePath, {
      version: STORAGE_VERSION,
      config: this.#config,
    });
  }
}
