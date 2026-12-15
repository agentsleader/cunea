import { fft } from './acoustic-lab.ts';
import { parseCareTranscript } from './care-logger.ts';

export type WhisperActionType =
  | 'pause_alerts'
  | 'resume_alerts'
  | 'soothe_start'
  | 'soothe_stop'
  | 'amber_light'
  | 'escalate_backup'
  | 'ack_shift'
  | 'care_log'
  | 'unknown';

export interface WhisperCommandResult {
  recognized: boolean;
  wakeWordMatched: boolean;
  action: WhisperActionType;
  params: Record<string, unknown>;
  careEvent?: ReturnType<typeof parseCareTranscript>;
  transcript: string;
  confidence: number;
  recordedAt: string;
}

export interface VoiceGateResult {
  isAdultSpeechCandidate: boolean;
  estimatedF0Hz: number;
  rmsDb: number;
  reason: string;
}

export interface ParseWhisperOptions {
  requireWakeWord?: boolean;
  nowMs?: number;
}

export interface WhisperCommandEngineOptions {
  enabled?: boolean;
  requireWakeWord?: boolean;
  maxHistory?: number;
}

export interface WhisperCommandEngineState {
  enabled: boolean;
  requireWakeWord: boolean;
  historyCount: number;
  lastCommand: WhisperCommandResult | null;
  recentCommands: WhisperCommandResult[];
}

const DEFAULT_SAMPLE_RATE = 16_000;
const PCM16_SCALE = 32_768;
const FLOOR_DB = -90;
const MIN_VOICE_DB = -44;
const ADULT_MIN_F0_HZ = 75;
const ADULT_MAX_F0_HZ = 380;
const CRY_SEARCH_MAX_F0_HZ = 850;
const DEFAULT_MAX_HISTORY = 25;

const WAKE_WORD_PREFIX = /^(?:(?:hey|ok|okay|hi)\s+)?(?:cunea|nursery)\b[\s,.:;!?-]*/i;

const SPOKEN_MINUTES: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  ten: 10,
  fifteen: 15,
  twenty: 20,
  thirty: 30,
  forty: 40,
  'forty-five': 45,
  'forty five': 45,
  sixty: 60,
};

function validateSampleRate(sampleRate: number): void {
  if (!Number.isSafeInteger(sampleRate) || sampleRate < 1_000 || sampleRate > 384_000) {
    throw new RangeError('Audio sample rate must be an integer between 1,000 and 384,000 Hz.');
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function nextPowerOfTwo(n: number): number {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

function toNormalizedFloat64(pcm: Float32Array | Int16Array): Float64Array {
  const out = new Float64Array(pcm.length);
  if (pcm instanceof Int16Array) {
    for (let i = 0; i < pcm.length; i++) {
      out[i] = pcm[i] / PCM16_SCALE;
    }
  } else {
    for (let i = 0; i < pcm.length; i++) {
      const sample = pcm[i];
      out[i] = Number.isFinite(sample) ? sample : 0;
    }
  }
  return out;
}

function computeStats(samples: Float64Array, start = 0, length = samples.length): { mean: number; power: number; db: number } {
  if (length <= 0) return { mean: 0, power: 0, db: FLOOR_DB };
  let sum = 0;
  let sq = 0;
  const end = start + length;
  for (let i = start; i < end; i++) {
    const v = samples[i];
    sum += v;
    sq += v * v;
  }
  const mean = sum / length;
  const power = Math.max(0, sq / length - mean * mean);
  const db = power > 0 ? Math.max(FLOOR_DB, 10 * Math.log10(power)) : FLOOR_DB;
  return { mean, power, db };
}

function estimateWidebandPitchYin(
  samples: Float64Array,
  start: number,
  frameSize: number,
  mean: number,
  sampleRate: number,
): { f0Hz: number; aperiodicity: number } | null {
  const half = Math.floor(frameSize / 2);
  const minLag = Math.max(2, Math.floor(sampleRate / CRY_SEARCH_MAX_F0_HZ));
  const maxLag = Math.min(half - 1, Math.ceil(sampleRate / ADULT_MIN_F0_HZ));
  if (maxLag <= minLag) return null;

  const diff = new Float64Array(maxLag + 1);
  for (let tau = 1; tau <= maxLag; tau++) {
    let sum = 0;
    for (let j = 0; j < half; j++) {
      const delta = (samples[start + j] - mean) - (samples[start + j + tau] - mean);
      sum += delta * delta;
    }
    diff[tau] = sum;
  }

  const cmndf = new Float64Array(maxLag + 1);
  cmndf[0] = 1;
  let runningSum = 0;
  for (let tau = 1; tau <= maxLag; tau++) {
    runningSum += diff[tau];
    cmndf[tau] = runningSum > 0 ? (diff[tau] * tau) / runningSum : 1;
  }

  // First local minimum below strict threshold selects true fundamental rather than sub-harmonics.
  let bestTau = -1;
  for (let tau = minLag; tau <= maxLag; tau++) {
    if (cmndf[tau] < 0.2) {
      while (tau + 1 <= maxLag && cmndf[tau + 1] < cmndf[tau]) {
        tau++;
      }
      bestTau = tau;
      break;
    }
  }

  if (bestTau === -1) {
    let minVal = 1;
    for (let tau = minLag; tau <= maxLag; tau++) {
      if (cmndf[tau] < minVal) {
        minVal = cmndf[tau];
        bestTau = tau;
      }
    }
    if (bestTau === -1 || minVal > 0.38) return null;
  }

  let refinedTau = bestTau;
  if (bestTau > minLag && bestTau < maxLag) {
    const s0 = cmndf[bestTau - 1];
    const s1 = cmndf[bestTau];
    const s2 = cmndf[bestTau + 1];
    const denom = 2 * (2 * s1 - s2 - s0);
    if (Math.abs(denom) > 1e-12) {
      refinedTau = bestTau + clamp((s2 - s0) / denom, -0.5, 0.5);
    }
  }

  const f0Hz = sampleRate / refinedTau;
  if (!Number.isFinite(f0Hz)) return null;
  return { f0Hz, aperiodicity: cmndf[bestTau] };
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
}

/**
 * Local VAD + adult-voice vs. baby-cry gate.
 * Accepts voiced adult speech (75–380 Hz) above the noise floor while rejecting
 * silence, steady broadband white/ambient noise, and high-pitched infant cries (> 380 Hz).
 */
export function evaluateAdultVoiceGate(
  pcm: Float32Array | Int16Array,
  sampleRate = DEFAULT_SAMPLE_RATE,
): VoiceGateResult {
  validateSampleRate(sampleRate);
  const samples = toNormalizedFloat64(pcm);
  if (samples.length < 64) {
    return {
      isAdultSpeechCandidate: false,
      estimatedF0Hz: 0,
      rmsDb: FLOOR_DB,
      reason: 'Audio buffer too short for voice gate evaluation.',
    };
  }

  const overall = computeStats(samples);
  const rmsDb = roundTo(overall.db, 2);
  if (overall.db < MIN_VOICE_DB) {
    return {
      isAdultSpeechCandidate: false,
      estimatedF0Hz: 0,
      rmsDb,
      reason: `Audio level (${rmsDb} dBFS) is below voice activity threshold (${MIN_VOICE_DB} dBFS).`,
    };
  }

  // 40 ms analysis window gives lag coverage down to 75 Hz (~213 samples at 16 kHz).
  const frameSize = Math.min(samples.length, Math.max(512, Math.round(sampleRate * 0.04)));
  const hopSize = Math.max(128, Math.floor(frameSize / 2));
  const fftSize = Math.max(1_024, nextPowerOfTwo(frameSize));
  const real = new Float64Array(fftSize);
  const imag = new Float64Array(fftSize);
  const avgSpectrum = new Float64Array(fftSize / 2 + 1);
  const hann = Float64Array.from(
    { length: frameSize },
    (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / Math.max(1, frameSize - 1)),
  );

  const f0Estimates: number[] = [];
  let activeFrames = 0;
  let voicedFrames = 0;
  const activePowerFloor = 10 ** (MIN_VOICE_DB / 10);

  for (let start = 0; start + frameSize <= samples.length; start += hopSize) {
    const stat = computeStats(samples, start, frameSize);
    if (stat.power < activePowerFloor) continue;
    activeFrames++;

    const pitch = estimateWidebandPitchYin(samples, start, frameSize, stat.mean, sampleRate);
    if (pitch && pitch.aperiodicity <= 0.35) {
      voicedFrames++;
      f0Estimates.push(pitch.f0Hz);
    }

    real.fill(0);
    imag.fill(0);
    for (let i = 0; i < frameSize; i++) {
      real[i] = (samples[start + i] - stat.mean) * hann[i];
    }
    fft(real, imag);
    for (let bin = 1; bin < avgSpectrum.length; bin++) {
      avgSpectrum[bin] += real[bin] * real[bin] + imag[bin] * imag[bin];
    }
  }

  if (activeFrames === 0) {
    return {
      isAdultSpeechCandidate: false,
      estimatedF0Hz: 0,
      rmsDb,
      reason: 'No active speech frames detected above noise floor.',
    };
  }

  // Spectral flatness over 80–4000 Hz distinguishes broadband noise from harmonic speech.
  const binHz = sampleRate / fftSize;
  let specSum = 0;
  let logSum = 0;
  let specBins = 0;
  for (let bin = 1; bin < avgSpectrum.length; bin++) {
    const hz = bin * binHz;
    if (hz < 80 || hz > 4_000) continue;
    const p = avgSpectrum[bin] / activeFrames;
    specSum += p;
    logSum += Math.log(Math.max(p, 1e-24));
    specBins++;
  }
  const meanSpec = specBins > 0 ? specSum / specBins : 0;
  const flatness = meanSpec > 0 ? Math.exp(logSum / specBins) / meanSpec : 1;
  const voicedRatio = voicedFrames / activeFrames;
  const estimatedF0Hz = f0Estimates.length > 0 ? roundTo(median(f0Estimates), 1) : 0;

  if (flatness > 0.38 || voicedRatio < 0.25 || estimatedF0Hz === 0) {
    return {
      isAdultSpeechCandidate: false,
      estimatedF0Hz,
      rmsDb,
      reason: `Rejected steady broadband/unvoiced noise (spectral flatness ${flatness.toFixed(2)}, voiced ${(voicedRatio * 100).toFixed(0)}%).`,
    };
  }

  if (estimatedF0Hz > ADULT_MAX_F0_HZ) {
    return {
      isAdultSpeechCandidate: false,
      estimatedF0Hz,
      rmsDb,
      reason: `Rejected high-pitched infant cry/vocalization (${estimatedF0Hz} Hz > ${ADULT_MAX_F0_HZ} Hz adult ceiling).`,
    };
  }

  if (estimatedF0Hz < ADULT_MIN_F0_HZ) {
    return {
      isAdultSpeechCandidate: false,
      estimatedF0Hz,
      rmsDb,
      reason: `Rejected low mechanical rumble (${estimatedF0Hz} Hz < ${ADULT_MIN_F0_HZ} Hz adult floor).`,
    };
  }

  return {
    isAdultSpeechCandidate: true,
    estimatedF0Hz,
    rmsDb,
    reason: `Accepted adult speech candidate (${estimatedF0Hz} Hz, ${rmsDb} dBFS, flatness ${flatness.toFixed(2)}).`,
  };
}

function parsePauseMinutes(text: string): number | undefined {
  const hourMatch = text.match(/\b(\d+(?:\.\d+)?)\s*(?:hours?|hrs?)\b/i);
  if (hourMatch) {
    const hrs = Number(hourMatch[1]);
    if (Number.isFinite(hrs) && hrs > 0) return Math.round(hrs * 60);
  }
  if (/\b(?:an|one)\s+hour\b/i.test(text)) return 60;

  const numMatch = text.match(/\b(\d+(?:\.\d+)?)\s*(?:minutes?|mins?|m)\b/i);
  if (numMatch) {
    const mins = Number(numMatch[1]);
    if (Number.isFinite(mins) && mins > 0) return Math.round(mins);
  }

  const spokenPattern = new RegExp(
    `\\b(${Object.keys(SPOKEN_MINUTES).join('|')})\\s*(?:minutes?|mins?)\\b`,
    'i',
  );
  const spokenMatch = text.match(spokenPattern);
  if (spokenMatch) {
    return SPOKEN_MINUTES[spokenMatch[1].toLowerCase()];
  }
  return undefined;
}

function detectSoothePreset(text: string): string {
  if (/\bbrown\s+noise\b/i.test(text)) return 'brown_noise';
  if (/\bpink\s+noise\b/i.test(text)) return 'pink_noise';
  if (/\bwhite\s+noise\b/i.test(text)) return 'white_noise';
  if (/\brain\b/i.test(text)) return 'rain';
  if (/\bocean|waves?\b/i.test(text)) return 'ocean';
  if (/\bheartbeat|womb\b/i.test(text)) return 'heartbeat';
  if (/\blullaby\b/i.test(text)) return 'lullaby';
  return 'shush';
}

/**
 * Deterministic 3 AM nursery command parser for hands-free camera-mic utterances.
 * Supports optional wake phrase (`hey cunea`, `cunea`, `nursery`), alert controls,
 * Sound Curtain controls, amber night-light, backup escalation, shift acknowledgement,
 * and automatic care-log delegation via `parseCareTranscript`.
 */
export function parseWhisperCommand(
  transcript: string,
  options: ParseWhisperOptions = {},
): WhisperCommandResult {
  const rawTranscript = typeof transcript === 'string' ? transcript.trim() : '';
  const recordedAt = new Date(
    options.nowMs !== undefined && Number.isFinite(options.nowMs) ? options.nowMs : Date.now(),
  ).toISOString();

  if (!rawTranscript) {
    return {
      recognized: false,
      wakeWordMatched: false,
      action: 'unknown',
      params: {},
      transcript: '',
      confidence: 0,
      recordedAt,
    };
  }

  const wakeMatch = rawTranscript.match(WAKE_WORD_PREFIX);
  const wakeWordMatched = wakeMatch !== null;
  const commandText = wakeMatch ? rawTranscript.slice(wakeMatch[0].length).trim() : rawTranscript;

  if (options.requireWakeWord && !wakeWordMatched) {
    return {
      recognized: false,
      wakeWordMatched: false,
      action: 'unknown',
      params: {},
      transcript: rawTranscript,
      confidence: 0,
      recordedAt,
    };
  }

  if (!commandText) {
    return {
      recognized: false,
      wakeWordMatched,
      action: 'unknown',
      params: {},
      transcript: rawTranscript,
      confidence: 0,
      recordedAt,
    };
  }

  // 1. Pause / snooze alerts.
  if (
    /\b(?:pause|snooze|mute|silence)\b.*\b(?:alerts?|monitoring|notifications?)\b/i.test(commandText) ||
    /^(?:please\s+)?(?:pause|snooze)(?:\s+(?:for\s+)?(?:\d+|one|two|three|four|five|ten|fifteen|twenty|thirty|forty(?:-|\s)five|sixty|an)\s*(?:minutes?|mins?|m|hours?|hrs?))?$/i.test(commandText)
  ) {
    const durationMinutes = parsePauseMinutes(commandText) ?? 15;
    return {
      recognized: true,
      wakeWordMatched,
      action: 'pause_alerts',
      params: { durationMinutes },
      transcript: rawTranscript,
      confidence: 0.95,
      recordedAt,
    };
  }

  // 2. Resume alerts.
  if (
    /\b(?:resume|unpause|unmute|enable|start)\b.*\b(?:alerts?|monitoring|notifications?)\b/i.test(commandText) ||
    /\balerts?\s+on\b/i.test(commandText) ||
    /^(?:please\s+)?(?:resume|unpause)$/i.test(commandText)
  ) {
    return {
      recognized: true,
      wakeWordMatched,
      action: 'resume_alerts',
      params: {},
      transcript: rawTranscript,
      confidence: 0.95,
      recordedAt,
    };
  }

  // 3. Stop Sound Curtain / soothing audio (checked before soothe_start).
  if (
    /\b(?:stop|turn\s+off|shut\s+off|off|end|cancel|kill)\b.*\b(?:sound|sounds|noise|shush|shushing|rain|curtain|sooth(?:e|ing)|lullaby|audio)\b/i.test(commandText) ||
    /\b(?:sound|sounds|noise|shush|shushing|rain|curtain|sooth(?:e|ing)|lullaby)\s+off\b/i.test(commandText)
  ) {
    return {
      recognized: true,
      wakeWordMatched,
      action: 'soothe_stop',
      params: {},
      transcript: rawTranscript,
      confidence: 0.94,
      recordedAt,
    };
  }

  // 4. Start Sound Curtain / soothing audio.
  if (
    /\b(?:shush(?:ing)?|brown\s+noise|pink\s+noise|white\s+noise|rain\s+sound|rain|ocean\s+sound|heartbeat|womb\s+sound|lullaby|sound\s+curtain|soothe|soothing)\b/i.test(commandText)
  ) {
    const preset = detectSoothePreset(commandText);
    return {
      recognized: true,
      wakeWordMatched,
      action: 'soothe_start',
      params: { preset },
      transcript: rawTranscript,
      confidence: 0.93,
      recordedAt,
    };
  }

  // 5. Amber / nursery night light.
  if (
    /\b(?:amber|night|warm|red|dim|nursery)\s*-?\s*(?:light|lamp|glow)\b/i.test(commandText) ||
    /\b(?:light|lamp)\s+(?:on|off)\b/i.test(commandText)
  ) {
    const enabled = !/\b(?:off|disable|shut\s+off|turn\s+off)\b/i.test(commandText);
    const brightnessMatch = commandText.match(/\b(\d{1,3})\s*%/);
    const params: Record<string, unknown> = { enabled, color: 'amber' };
    if (brightnessMatch) {
      params.brightnessPct = clamp(Number(brightnessMatch[1]), 0, 100);
    }
    return {
      recognized: true,
      wakeWordMatched,
      action: 'amber_light',
      params,
      transcript: rawTranscript,
      confidence: 0.93,
      recordedAt,
    };
  }

  // 6. Escalate to backup caregiver.
  if (
    /\b(?:wake\s+(?:up\s+)?(?:backup|partner|spouse)|escalate(?:\s+backup)?|call\s+backup|tag\s+in|need\s+backup|get\s+backup|need\s+help)\b/i.test(commandText)
  ) {
    return {
      recognized: true,
      wakeWordMatched,
      action: 'escalate_backup',
      params: { urgent: true },
      transcript: rawTranscript,
      confidence: 0.95,
      recordedAt,
    };
  }

  // 7. Acknowledge active shift / cry.
  if (
    /\b(?:i(?:'ve|\s+have)?\s+got\s+(?:it|this|her|him|baby)|got\s+it|i(?:'m|\s+am)\s+up|im\s+up|on\s+my\s+way|my\s+turn|taking\s+(?:the\s+)?shift|ack(?:nowledge)?(?:\s+shift)?|i(?:'ll|\s+will)\s+go)\b/i.test(commandText)
  ) {
    return {
      recognized: true,
      wakeWordMatched,
      action: 'ack_shift',
      params: {},
      transcript: rawTranscript,
      confidence: 0.94,
      recordedAt,
    };
  }

  // 8. Delegate feeding / diaper / medication / explicit note logs to care-logger.
  const explicitLogPrefix = /^(?:log|record|note|add)\s+/i;
  const hasExplicitLogPrefix = explicitLogPrefix.test(commandText);
  const careText = hasExplicitLogPrefix ? commandText.replace(explicitLogPrefix, '').trim() : commandText;
  if (careText) {
    const careEvent = parseCareTranscript(careText, {
      recordedBy: 'whisper',
      recordedAt,
    });
    if (careEvent.kind !== 'note' || hasExplicitLogPrefix) {
      return {
        recognized: true,
        wakeWordMatched,
        action: 'care_log',
        params: {
          kind: careEvent.kind,
          summary: careEvent.summary,
        },
        careEvent,
        transcript: rawTranscript,
        confidence: careEvent.kind === 'note' ? 0.85 : 0.92,
        recordedAt,
      };
    }
  }

  return {
    recognized: false,
    wakeWordMatched,
    action: 'unknown',
    params: {},
    transcript: rawTranscript,
    confidence: 0,
    recordedAt,
  };
}

/**
 * Stateful 3 AM hands-free command engine tracking enablement, wake-word policy,
 * and a bounded rolling history of recent commands (default last 25).
 */
export class WhisperCommandEngine {
  #enabled: boolean;
  #requireWakeWord: boolean;
  readonly #maxHistory: number;
  #history: WhisperCommandResult[] = [];
  #lastCommand: WhisperCommandResult | null = null;

  constructor(options: WhisperCommandEngineOptions = {}) {
    this.#enabled = options.enabled ?? true;
    this.#requireWakeWord = options.requireWakeWord ?? false;
    const maxHistory = options.maxHistory ?? DEFAULT_MAX_HISTORY;
    if (!Number.isSafeInteger(maxHistory) || maxHistory < 1 || maxHistory > 500) {
      throw new RangeError('maxHistory must be an integer between 1 and 500.');
    }
    this.#maxHistory = maxHistory;
  }

  setEnabled(enabled: boolean): void {
    this.#enabled = Boolean(enabled);
  }

  setRequireWakeWord(requireWakeWord: boolean): void {
    this.#requireWakeWord = Boolean(requireWakeWord);
  }

  processTranscript(text: string, opts: ParseWhisperOptions = {}): WhisperCommandResult {
    const recordedAt = new Date(
      opts.nowMs !== undefined && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now(),
    ).toISOString();

    if (!this.#enabled) {
      return {
        recognized: false,
        wakeWordMatched: false,
        action: 'unknown',
        params: { disabled: true },
        transcript: typeof text === 'string' ? text.trim() : '',
        confidence: 0,
        recordedAt,
      };
    }

    const result = parseWhisperCommand(text, {
      requireWakeWord: opts.requireWakeWord ?? this.#requireWakeWord,
      nowMs: opts.nowMs,
    });

    if (result.recognized) {
      this.#lastCommand = result;
      this.#history.push(result);
      if (this.#history.length > this.#maxHistory) {
        this.#history = this.#history.slice(-this.#maxHistory);
      }
    }

    return result;
  }

  getState(): WhisperCommandEngineState {
    return {
      enabled: this.#enabled,
      requireWakeWord: this.#requireWakeWord,
      historyCount: this.#history.length,
      lastCommand: this.#lastCommand ? { ...this.#lastCommand, params: { ...this.#lastCommand.params } } : null,
      recentCommands: [...this.#history]
        .reverse()
        .map((entry) => ({ ...entry, params: { ...entry.params } })),
    };
  }
}
