import type { CameraDayNightConfig, CameraNurseryState, CameraQuickControlState, SoothingSoundKind } from '@cunea/shared';
import { ThinginoError } from './thingino.ts';

export type { CameraNurseryState, CameraQuickControlState };

export type ThinginoControlsRequest = (path: string, options: RequestInit) => Promise<Response>;
export type CameraImagePatch = Partial<Pick<CameraNurseryState['image'], 'hflip' | 'vflip' | 'osdEnabled'>>;
export type CameraAudioPatch = Partial<Omit<CameraNurseryState['audio'], 'supported'>>;
export type CameraTimelapsePatch = Partial<Pick<CameraNurseryState['timelapse'], 'enabled' | 'interval' | 'playbackFps'>>;

const CONFIG = '/api/v1/config';
const PRIVACY = '/api/v1/actions/privacy';
const RECORD = '/api/v1/actions/record';
const HEARTBEAT = '/api/v1/runtime/heartbeat';
const GPIO_CONFIG = '/x/json-config-gpio.cgi';
const GPIO = '/x/json-gpio.cgi';
const TIMELAPSE = '/x/json-timelapse.cgi';
const ZOOM = '/x/zoom.cgi';
const RTSP_TLS = 'rtsp/tls';
const TIMESTAMP = 'streams/0/osd/time/enabled';
const OSD = 'streams/0/osd/enabled';
const MIC = 'audio/mic-enabled';
const SPEAKER = 'audio/spk-enabled';
const MIC_VOLUME = 'audio/mic-vol';
const MIC_GAIN = 'audio/mic-gain';
const MIC_NOISE_SUPPRESSION = 'audio/mic-noise-suppression';
const MIC_HIGH_PASS_FILTER = 'audio/mic-high-pass-filter';
const MIC_AGC = 'audio/mic-agc-enabled';
const SPEAKER_VOLUME = 'audio/spk-vol';
const MOTION = 'motion/enabled';

const agent = (path: string) => `/x/agent.cgi?${new URLSearchParams({ agent_path: path })}`;
const setting = (path: string) => agent(`/api/v1/settings/${path}`);
const jsonOptions = (method: 'POST' | 'PATCH', data: object): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(data),
});
const formOptions = (data: Record<string, string>): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(data).toString(),
});

type JsonObject = Record<string, unknown>;

function object(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined;
}

function boolean(value: unknown): boolean | undefined {
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  return undefined;
}

function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function firmwareError() {
  return new ThinginoError(502, 'Thingino could not complete the camera control request.');
}

function unsupported() {
  return new ThinginoError(501, 'This Thingino firmware does not support this camera control.');
}

function switchState(enabled: boolean | undefined): CameraNurseryState['privacy'] {
  return { supported: enabled !== undefined, enabled: enabled ?? false };
}

function requireBoolean(value: unknown, field: string) {
  if (typeof value !== 'boolean') throw new ThinginoError(400, `${field} must be a boolean.`);
}

function requireInteger(value: unknown, min: number, max: number, field: string) {
  if (!integer(value, min, max)) throw new ThinginoError(400, `${field} must be an integer from ${min} to ${max}.`);
}

function validatePatch<T extends object>(patch: T, fields: { [K in keyof T]-?: (value: unknown) => void }): T {
  if (!object(patch) || (Object.getPrototypeOf(patch) !== Object.prototype && Object.getPrototypeOf(patch) !== null)) {
    throw new ThinginoError(400, 'Camera settings must be an object.');
  }
  const copy: T = { ...patch };
  for (const [key, value] of Object.entries(copy)) {
    if (!Object.hasOwn(fields, key)) throw new ThinginoError(400, 'Camera settings include an unknown field.');
    if (value !== undefined) fields[key as keyof T](value);
  }
  return copy;
}

function parseTimelapse(payload: JsonObject | undefined) {
  const data = object(payload?.data);
  const config = object(data?.timelapse);
  const enabled = boolean(config?.enabled);
  const interval = config?.interval;
  const playbackFps = config?.playback_fps;
  if (payload?.ok !== true || enabled === undefined || !integer(interval, 2, 86400) || !integer(playbackFps, 1, 120)) {
    return undefined;
  }
  const storagePath = typeof data?.storage_path === 'string' ? data.storage_path : undefined;
  return { enabled, interval, playbackFps, storagePath, fileFrames: config?.file_frames, maxMb: config?.max_mb };
}

// Fixed kernel LED names for the Raptor Wyze Cam v4. The GPIO test CGI has no read-only operation.
function statusColors(config: JsonObject | undefined) {
  const colors = typeof config?.available_startup_indicators === 'string'
    ? config.available_startup_indicators.split(',') : [];
  return { blue: colors.includes('blue'), red: colors.includes('red') };
}

async function runBounded<T>(tasks: ReadonlyArray<() => Promise<T>>, concurrency: number): Promise<T[]> {
  const results = new Array<T>(tasks.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, async () => {
    while (next < tasks.length) {
      const index = next++;
      results[index] = await tasks[index]();
    }
  }));
  return results;
}

export class ThinginoControlsClient {
  readonly #request: ThinginoControlsRequest;
  readonly #onRaptorDayNight?: (config: CameraDayNightConfig) => void;
  #pending: Promise<void> = Promise.resolve();

  constructor(request: ThinginoControlsRequest, onRaptorDayNight?: (config: CameraDayNightConfig) => void) {
    this.#request = request;
    this.#onRaptorDayNight = onRaptorDayNight;
  }

  async getQuickState(): Promise<CameraQuickControlState> {
    await this.#pending;
    const [config, heartbeat, gpio] = await runBounded<JsonObject | undefined>([
      () => this.#read(agent(CONFIG)),
      () => this.#read(agent(HEARTBEAT)),
      () => this.#read(GPIO_CONFIG),
    ], 3);
    const colors = statusColors(gpio);
    const statusLed = object(gpio?.led)?.startup_indicator;
    const dn = object(config?.daynight);
    const daynight: CameraDayNightConfig | undefined = dn
      ? {
          ...(typeof dn.enabled === 'boolean' && { enabled: dn.enabled }),
          force_mode: dn.force_mode === 'day' || dn.force_mode === 'night' ? dn.force_mode : '',
        }
      : undefined;
    if (daynight && object(config?.backend)?.name === 'raptor') {
      this.#onRaptorDayNight?.(daynight);
    }
    return {
      privacy: switchState(boolean(object(config?.privacy)?.enabled)),
      nightlight: switchState(boolean(heartbeat?.white_state)),
      statusLed: { supported: colors.blue || colors.red, enabled: (colors.blue || colors.red) &&
        typeof statusLed === 'string' && statusLed !== 'off' && statusLed !== '' },
      zoom: { supported: true, factor: 1000 },
      ...(daynight && { daynight }),
    };
  }

  async getNurseryState(): Promise<CameraNurseryState> {
    await this.#pending;
    const [config, privacyCaps, heartbeat, gpio, zoom, mic, speaker, micVolume, speakerVolume,
      micGain, micNoiseSuppression, micHighPass, micAgc, recording, timelapse, motion, rtsp] =
      await runBounded<unknown>([
        () => this.#read(agent(CONFIG)), () => this.#read(agent('/api/v1/capabilities/privacy')), () => this.#read(agent(HEARTBEAT)),
        () => this.#read(GPIO_CONFIG), () => this.#read(`${ZOOM}?info=1`), () => this.#readSetting(MIC, 'mic_enabled'),
        () => this.#readSetting(SPEAKER, 'spk_enabled'), () => this.#readSetting(MIC_VOLUME, 'mic_vol'),
        () => this.#readSetting(SPEAKER_VOLUME, 'spk_vol'), () => this.#readSetting(MIC_GAIN, 'mic_gain'),
        () => this.#readSetting(MIC_NOISE_SUPPRESSION, 'mic_noise_suppression'),
        () => this.#readSetting(MIC_HIGH_PASS_FILTER, 'mic_high_pass_filter'),
        () => this.#readSetting(MIC_AGC, 'mic_agc_enabled'), () => this.#read(agent('/api/v1/runtime/recording')),
        () => this.#read(TIMELAPSE), () => this.#readSetting(MOTION, 'enabled'), () => this.#readSetting(RTSP_TLS, 'tls'),
      ], 3) as [
        JsonObject | undefined, JsonObject | undefined, JsonObject | undefined, JsonObject | undefined,
        JsonObject | undefined, unknown, unknown, unknown, unknown, unknown, unknown, unknown, unknown,
        JsonObject | undefined, JsonObject | undefined, unknown, unknown,
      ];
    const colors = statusColors(gpio);
    const statusLed = object(gpio?.led)?.startup_indicator;
    const image = object(config?.image);
    const mainStream = Array.isArray(config?.streams) ? object(config.streams[0]) : undefined;
    const osd = object(mainStream?.osd);
    const osdMaster = boolean(osd?.enabled);
    const osdTime = boolean(object(osd?.time)?.enabled);
    const hflip = boolean(image?.hflip);
    const vflip = boolean(image?.vflip);
    const micEnabled = boolean(mic);
    const speakerEnabled = boolean(speaker);
    const micHighPassFilter = boolean(micHighPass);
    const micAgcEnabled = boolean(micAgc);
    const zoomFactor = zoom?.status === 'ok' && zoom.supported === true && integer(zoom.factor, 1000, 8000)
      ? zoom.factor : undefined;
    const timelapseConfig = parseTimelapse(timelapse);
    const recordingMain = boolean(heartbeat?.rec_ch0);
    const recordingSub = boolean(heartbeat?.rec_ch1);
    const hasRecordingHeartbeat = recordingMain !== undefined || recordingSub !== undefined;
    const recordingSupported = boolean(recording?.supported) ?? hasRecordingHeartbeat;
    const continuous = boolean(recording?.configured_autostart) ?? boolean(object(config?.storage)?.autostart);
    const recordingEnabled = boolean(recording?.active) ??
      (hasRecordingHeartbeat ? recordingMain === true || recordingSub === true : continuous ?? false);
    const rtspWritable = boolean(rtsp);
    let rtspEnabled = rtspWritable ?? boolean(object(config?.rtsp)?.tls);
    if (rtspEnabled === undefined) {
      const stream = await this.#read(agent('/api/v1/runtime/streams/0'));
      const url = stream?.rtsp_url;
      if (typeof url === 'string' && /^rtsps?:\/\//i.test(url)) rtspEnabled = /^rtsps:/i.test(url);
    }

    return {
      privacy: switchState(privacyCaps?.enabled === false ? undefined : boolean(object(config?.privacy)?.enabled)),
      nightlight: switchState(boolean(heartbeat?.white_state)),
      statusLed: { supported: colors.blue || colors.red, enabled: (colors.blue || colors.red) &&
        typeof statusLed === 'string' && statusLed !== 'off' && statusLed !== '' },
      image: {
        supported: hflip !== undefined && vflip !== undefined && (osdTime !== undefined || osdMaster !== undefined),
        hflip: hflip ?? false,
        vflip: vflip ?? false,
        osdEnabled: osdMaster !== false && (osdTime ?? osdMaster ?? false),
      },
      zoom: { supported: zoomFactor !== undefined, factor: zoomFactor ?? 1000 },
      audio: {
        supported: micEnabled !== undefined && speakerEnabled !== undefined,
        micEnabled: micEnabled ?? false,
        speakerEnabled: speakerEnabled ?? false,
        ...(integer(micVolume, -30, 120) && { micVolume }),
        ...(integer(micGain, 0, 31) && { micGain }),
        ...(integer(micNoiseSuppression, 0, 3) && { micNoiseSuppression }),
        ...(micHighPassFilter !== undefined && { micHighPassFilter }),
        ...(micAgcEnabled !== undefined && { micAgcEnabled }),
        ...(integer(speakerVolume, -30, 120) && { speakerVolume }),
      },
      recording: {
        supported: recordingSupported,
        enabled: recordingSupported && recordingEnabled,
        ...(recordingSupported && continuous && { mode: 'continuous' }),
      },
      timelapse: {
        supported: timelapseConfig !== undefined,
        enabled: timelapseConfig?.enabled ?? false,
        interval: timelapseConfig?.interval ?? 10,
        playbackFps: timelapseConfig?.playbackFps ?? 30,
        ...(timelapseConfig?.storagePath !== undefined && { storagePath: timelapseConfig.storagePath }),
      },
      onCameraMotion: switchState(boolean(motion)),
      rtspTls: { supported: rtspWritable !== undefined, enabled: rtspEnabled ?? false },
    };
  }

  async setPrivacy(enabled: boolean): Promise<void> {
    requireBoolean(enabled, 'Privacy');
    return this.#write(() => this.#action(PRIVACY, { enabled }));
  }

  async setNightlight(enabled: boolean): Promise<void> {
    requireBoolean(enabled, 'Nightlight');
    return this.#write(async () => {
      const request = jsonOptions('POST', { cmd: 'white', val: enabled ? 1 : 0 });
      // json-imp.cgi's no-message success reply omits the closing brace (`{"code":200,"result":"success","message":""\n`).
      // Avoid calling agent/heartbeat before/after because json-imp invalidates agentctl cache (~1.6s per cold read).
      const response = await this.#exchange('/x/json-imp.cgi', { ...request, body: `${request.body}\n` });
      if (this.#missing(response.status)) {
        await response.body?.cancel().catch(() => undefined);
        throw unsupported();
      }
      const text = await response.text().catch(() => '');
      if (!response.ok || !text.includes('"result":"success"')) throw firmwareError();
    });
  }

  async setStatusLed(enabled: boolean): Promise<void> {
    requireBoolean(enabled, 'Status LED');
    return this.#write(async () => {
      const colors = statusColors(await this.#read(GPIO_CONFIG));
      if (!colors.blue && !colors.red) throw unsupported();
      const activeColor = colors.blue ? 'blue' : 'red';
      const config = await this.#requireJson(GPIO_CONFIG,
        jsonOptions('POST', { startup_indicator: enabled ? activeColor : 'off' }));
      if (config.status !== 'ok') throw firmwareError();
      if (colors.red) await this.#setLed('led_r', enabled && activeColor === 'red');
      if (colors.blue) await this.#setLed('led_b', enabled);
    });
  }

  async setImage(patch: CameraImagePatch): Promise<void> {
    const values = validatePatch(patch, {
      hflip: (value) => requireBoolean(value, 'Horizontal flip'),
      vflip: (value) => requireBoolean(value, 'Vertical flip'),
      osdEnabled: (value) => requireBoolean(value, 'Timestamp overlay'),
    });
    return this.#write(async () => {
      if (values.hflip !== undefined) await this.#patchSetting('image/hflip', 'hflip', values.hflip);
      if (values.vflip !== undefined) await this.#patchSetting('image/vflip', 'vflip', values.vflip);
      if (values.osdEnabled !== undefined) {
        await this.#patchSetting(TIMESTAMP, 'enabled', values.osdEnabled);
        if (values.osdEnabled) await this.#patchSetting(OSD, 'enabled', true);
      }
    });
  }

  async setZoom(factor: number): Promise<void> {
    requireInteger(factor, 1000, 4000, 'Zoom factor');
    return this.#write(async () => {
      const info = await this.#read(`${ZOOM}?info=1`);
      if (info?.status !== 'ok' || info.supported !== true) throw unsupported();
      const result = await this.#requireJson(`${ZOOM}?f=${factor}`);
      if (result.status !== 'ok' || result.factor !== factor) throw firmwareError();
    });
  }

  async setAudio(patch: CameraAudioPatch): Promise<void> {
    const values = validatePatch(patch, {
      micEnabled: (value) => requireBoolean(value, 'Microphone'),
      speakerEnabled: (value) => requireBoolean(value, 'Speaker'),
      micVolume: (value) => requireInteger(value, -30, 120, 'Microphone volume'),
      micGain: (value) => requireInteger(value, 0, 31, 'Microphone gain'),
      micNoiseSuppression: (value) => requireInteger(value, 0, 3, 'Noise suppression'),
      micHighPassFilter: (value) => requireBoolean(value, 'High-pass filter'),
      micAgcEnabled: (value) => requireBoolean(value, 'Automatic gain control'),
      speakerVolume: (value) => requireInteger(value, -30, 120, 'Speaker volume'),
    });
    return this.#write(async () => {
      if (values.micEnabled === true) await this.#patchSetting(MIC, 'mic_enabled', true);
      if (values.speakerEnabled === true) await this.#patchSetting(SPEAKER, 'spk_enabled', true);
      if (values.micVolume !== undefined) await this.#patchSetting(MIC_VOLUME, 'mic_vol', values.micVolume);
      if (values.micGain !== undefined) await this.#patchSetting(MIC_GAIN, 'mic_gain', values.micGain);
      if (values.micNoiseSuppression !== undefined) {
        await this.#patchSetting(MIC_NOISE_SUPPRESSION, 'mic_noise_suppression', values.micNoiseSuppression);
      }
      if (values.micHighPassFilter !== undefined) {
        await this.#patchSetting(MIC_HIGH_PASS_FILTER, 'mic_high_pass_filter', values.micHighPassFilter);
      }
      if (values.micAgcEnabled !== undefined) await this.#patchSetting(MIC_AGC, 'mic_agc_enabled', values.micAgcEnabled);
      if (values.speakerVolume !== undefined) await this.#patchSetting(SPEAKER_VOLUME, 'spk_vol', values.speakerVolume);
      if (values.micEnabled === false) await this.#patchSetting(MIC, 'mic_enabled', false);
      if (values.speakerEnabled === false) await this.#patchSetting(SPEAKER, 'spk_enabled', false);
    });
  }

  async setRecording(enabled: boolean): Promise<void> {
    requireBoolean(enabled, 'Recording');
    return this.#write(() => this.#action(RECORD, { action: enabled ? 'start' : 'stop', stream_id: 0 }));
  }

  async setTimelapse(patch: CameraTimelapsePatch): Promise<void> {
    const values = validatePatch(patch, {
      enabled: (value) => requireBoolean(value, 'Timelapse'),
      interval: (value) => requireInteger(value, 2, 86400, 'Timelapse interval'),
      playbackFps: (value) => requireInteger(value, 1, 120, 'Timelapse playback FPS'),
    });
    if (Object.values(values).every((value) => value === undefined)) return;
    return this.#write(async () => {
      // The CGI resets omitted fields to defaults, including rotation and storage quota.
      const current = parseTimelapse(await this.#read(TIMELAPSE));
      if (!current) throw unsupported();
      if ((current.fileFrames !== 0 && !integer(current.fileFrames, 60, 1_000_000_000)) ||
          !integer(current.maxMb, 0, 1_000_000_000)) throw firmwareError();
      const enabled = values.enabled ?? current.enabled;
      const interval = values.interval ?? current.interval;
      const playbackFps = values.playbackFps ?? current.playbackFps;
      const updated = parseTimelapse(await this.#requireJson(TIMELAPSE, formOptions({
        enabled: String(enabled), interval: String(interval), playback_fps: String(playbackFps),
        file_frames: String(current.fileFrames), max_mb: String(current.maxMb),
      })));
      if (updated?.enabled !== enabled || updated.interval !== interval || updated.playbackFps !== playbackFps ||
          updated.fileFrames !== current.fileFrames || updated.maxMb !== current.maxMb) throw firmwareError();
    });
  }

  async setOnCameraMotion(enabled: boolean): Promise<void> {
    requireBoolean(enabled, 'Camera motion detection');
    return this.#write(() => this.#patchSetting(MOTION, 'enabled', enabled));
  }

  async setRtspTls(enabled: boolean): Promise<void> {
    requireBoolean(enabled, 'RTSP TLS');
    return this.#write(async () => {
      // The inspected Raptor adapter exposes the scheme in runtime/streams/0.
      // Its generic config PATCH ignores rtsp.tls, so require a dedicated leaf before writing.
      if (boolean(await this.#readSetting(RTSP_TLS, 'tls')) === undefined) throw unsupported();
      await this.#patchSetting(RTSP_TLS, 'tls', enabled);
    });
  }

  #write(operation: () => Promise<void>): Promise<void> {
    const result = this.#pending.then(operation);
    this.#pending = result.catch(() => undefined);
    return result;
  }

  async #setLed(pin: 'led_r' | 'led_b', enabled: boolean) {
    const level = enabled ? 1 : 0;
    const result = await this.#requireJson(GPIO, formOptions({ n: pin, s: String(level) }));
    if (result.pin !== pin || result.status !== level) throw firmwareError();
  }

  async #action(path: string, body: object) {
    const result = await this.#requireJson(agent(path), jsonOptions('POST', body));
    if (result.status !== 'accepted') throw firmwareError();
  }

  async #readSetting(path: string, field: string) {
    const result = await this.#read(setting(path));
    return result?.[field] ?? object(result?.resource)?.[field];
  }

  async #patchSetting(path: string, field: string, value: number | boolean) {
    const result = await this.#requireJson(setting(path), jsonOptions('PATCH', { [field]: value }));
    if (result.status !== 'accepted' || object(result.resource)?.[field] !== value) throw firmwareError();
  }

  async #exchange(path: string, options: RequestInit): Promise<Response> {
    const headers = new Headers(options.headers);
    headers.set('Accept', 'application/json');
    try {
      return await this.#request(path, { method: 'GET', ...options, headers, cache: 'no-store', redirect: 'manual' });
    } catch (error) {
      if (error instanceof ThinginoError) throw error;
      throw firmwareError();
    }
  }

  #missing(status: number) {
    return status === 404 || status === 405 || status === 410 || status === 501;
  }

  async #read(path: string, options: RequestInit = {}): Promise<JsonObject | undefined> {
    const response = await this.#exchange(path, options);
    if (this.#missing(response.status)) {
      await response.body?.cancel().catch(() => undefined);
      return undefined;
    }
    if (response.status === 401 || response.status === 403 || response.status === 302) {
      await response.body?.cancel().catch(() => undefined);
      throw new ThinginoError(401, 'Thingino rejected the camera session. Connect to Thingino again.');
    }
    const result = object(await response.json().catch(() => undefined));
    const message = object(result?.error)?.message;
    // The native agent reports missing adapter resources as HTTP 400 with these prefixes.
    if (response.status === 400 && typeof message === 'string' &&
        /^unsupported (?:setting path|runtime resource|capability resource):/.test(message)) return undefined;
    if (!response.ok || !result || result.error || result.ok === false || result.status === 'error') throw firmwareError();
    return result;
  }

  async #requireJson(path: string, options?: RequestInit): Promise<JsonObject> {
    const result = await this.#read(path, options);
    if (!result) throw unsupported();
    return result;
  }
}

export type SoothingSound = Exclude<SoothingSoundKind, 'stop'> | 'pink-noise' | 'brown-noise' | 'chime';

export interface SoothingPcm {
  pcm: Buffer;
  format: 'pcm_s16le';
  sampleRate: 16000;
  channels: 1;
}

export function generateSoothingAudio(sound: SoothingSound, durationSeconds = 8): SoothingPcm {
  if (!['white_noise', 'lullaby', 'pink-noise', 'brown-noise', 'shush', 'chime'].includes(sound)) {
    throw new ThinginoError(400, 'Choose a soothing sound.');
  }
  requireInteger(durationSeconds, 1, 60, 'Sound duration');
  const sampleRate = 16000;
  const samples = sampleRate * durationSeconds;
  const pcm = Buffer.alloc(samples * 2);
  const notes = [261.63, 329.63, 392, 329.63, 293.66, 261.63];
  let brown = 0;
  let low = 0;
  let mid = 0;
  let high = 0;

  for (let i = 0; i < samples; i++) {
    const time = i / sampleRate;
    let sample: number;
    if (sound === 'chime' || sound === 'lullaby') {
      const noteTime = time % 0.8;
      const phase = 2 * Math.PI * notes[Math.floor(time / 0.8) % notes.length] * noteTime;
      sample = (Math.sin(phase) + 0.18 * Math.sin(phase * 2)) * Math.min(1, noteTime / 0.04) * Math.exp(-6 * noteTime);
    } else {
      const white = Math.random() * 2 - 1;
      if (sound === 'white_noise') {
        sample = white * 0.5;
      } else if (sound === 'brown-noise') {
        brown = 0.993 * brown + 0.025 * white;
        sample = 4 * brown;
      } else {
        // Three leaky filters approximate a pink spectrum over the speaker's range.
        low = 0.99765 * low + 0.099046 * white;
        mid = 0.963 * mid + 0.2965164 * white;
        high = 0.57 * high + 1.0526913 * white;
        sample = (low + mid + high + 0.1848 * white) * 0.32;
        if (sound === 'shush') sample *= 0.12 + 0.88 * Math.sin(Math.PI * time / 2.6) ** 2;
      }
    }
    const fade = Math.min(1, i / (sampleRate / 8), (samples - 1 - i) / (sampleRate / 8));
    pcm.writeInt16LE(Math.round(4700 * fade * Math.tanh(sample)), i * 2);
  }
  return { pcm, format: 'pcm_s16le', sampleRate, channels: 1 };
}

/** Raptor talkback uses WHIP. The sender encodes the PCM for its negotiated camera backchannel codec. */
export async function playSoothingAudio(
  sound: SoothingSound,
  sendToBackchannel: (audio: SoothingPcm) => Promise<void>,
  durationSeconds?: number,
): Promise<void> {
  const audio = generateSoothingAudio(sound, durationSeconds);
  try {
    await sendToBackchannel(audio);
  } catch {
    throw new ThinginoError(502, 'Thingino could not play the soothing sound over the speaker backchannel.');
  }
}
