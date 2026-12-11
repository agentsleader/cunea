import type { SoothingPcm } from './thingino-controls.ts';

export type CurtainSoundKind = 'brown' | 'pink' | 'rain' | 'womb';

export interface CurtainSynthesisOptions {
  durationSeconds: number;
  sampleRate?: number;
  gain?: number;
  fadeInMs?: number;
  fadeOutMs?: number;
  seed?: number;
}

export interface ShieldTriggerEvent {
  kind: CurtainSoundKind;
  durationSeconds: number;
  peakDb: number;
  baselineDb: number;
  deltaDb: number;
  attackMs: number;
  fadeOutMs: number;
  triggeredAt: string;
  pcm: Buffer;
  audio: SoothingPcm;
}

export interface NoiseMaskingShieldOptions {
  enabled?: boolean;
  kind?: CurtainSoundKind;
  spikeThresholdDb?: number;
  minPeakDb?: number;
  cooldownMs?: number;
  durationSeconds?: number;
  attackMs?: number;
  fadeOutMs?: number;
  gain?: number;
  baselineAlpha?: number;
  minBaselineSamples?: number;
  seed?: number;
  onTriggerShield?: (event: ShieldTriggerEvent) => void;
}

const DEFAULT_SAMPLE_RATE = 16_000;
const MIN_DB = -60;
const PCM_MAX = 32_767;
const PCM_SCALE = 32_768;

const CURTAIN_KINDS = new Set<CurtainSoundKind>(['brown', 'pink', 'rain', 'womb']);

/** Fast deterministic PRNG (Mulberry32) yielding uniform samples in [-1, 1). */
function createPrng(seed: number): () => number {
  let state = seed >>> 0;
  if (state === 0) state = 0x9e3779b9;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    const unit = ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
    return unit * 2 - 1;
  };
}

function defaultSeed(): number {
  return (Date.now() ^ Math.floor(Math.random() * 0xffffffff)) >>> 0 || 0x51a7f3c1;
}

function validateSynthesisOptions(kind: CurtainSoundKind, options: CurtainSynthesisOptions) {
  if (!CURTAIN_KINDS.has(kind)) {
    throw new RangeError(`Unsupported curtain sound kind: ${String(kind)}`);
  }
  const {
    durationSeconds,
    sampleRate = DEFAULT_SAMPLE_RATE,
    gain = 0.35,
    fadeInMs = 250,
    fadeOutMs = 500,
    seed,
  } = options;

  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 || durationSeconds > 3_600) {
    throw new RangeError('Curtain durationSeconds must be a finite number in (0, 3600].');
  }
  if (!Number.isSafeInteger(sampleRate) || sampleRate < 1_000 || sampleRate > 384_000) {
    throw new RangeError('Curtain sampleRate must be an integer between 1,000 and 384,000 Hz.');
  }
  if (!Number.isFinite(gain) || gain < 0 || gain > 1) {
    throw new RangeError('Curtain gain must be a finite number in [0, 1].');
  }
  if (!Number.isFinite(fadeInMs) || fadeInMs < 0) {
    throw new RangeError('Curtain fadeInMs must be a non-negative finite number.');
  }
  if (!Number.isFinite(fadeOutMs) || fadeOutMs < 0) {
    throw new RangeError('Curtain fadeOutMs must be a non-negative finite number.');
  }
  return {
    durationSeconds,
    sampleRate,
    gain,
    fadeInMs,
    fadeOutMs,
    seed: seed ?? defaultSeed(),
  };
}

/**
 * Synthesizes non-looping real-time mathematical nursery sound curtains as
 * signed 16-bit little-endian mono PCM (`s16le`, default 16 kHz).
 */
export function synthesizeCurtainPcm(kind: CurtainSoundKind, options: CurtainSynthesisOptions): Buffer {
  const { durationSeconds, sampleRate, gain, fadeInMs, fadeOutMs, seed } = validateSynthesisOptions(kind, options);
  const samples = Math.round(durationSeconds * sampleRate);
  const pcm = Buffer.alloc(samples * 2);
  if (samples === 0) return pcm;

  const rand = createPrng(seed);
  const fadeInSamples = Math.min(samples, Math.round((fadeInMs / 1_000) * sampleRate));
  const fadeOutSamples = Math.min(samples, Math.round((fadeOutMs / 1_000) * sampleRate));

  // Paul Kellet 7-pole pink noise filter state.
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  let b3 = 0;
  let b4 = 0;
  let b5 = 0;
  let b6 = 0;

  // Leaky integrator brown noise + 1st-order DC blocker state.
  let brown = 0;
  let dcPrevX = 0;
  let dcPrevY = 0;
  const dcR = Math.exp((-2 * Math.PI * 14) / sampleRate);

  // Rain bed filter & active soft droplet oscillators.
  let rainLow = 0;
  let rainDcX = 0;
  let rainDcY = 0;
  const rainLpAlpha = 1 - Math.exp((-2 * Math.PI * 3_200) / sampleRate);
  const rainHpR = Math.exp((-2 * Math.PI * 180) / sampleRate);
  const dropletProb = 26 / sampleRate;
  interface Droplet {
    phase: number;
    omega: number;
    amp: number;
    decay: number;
  }
  const droplets: Droplet[] = [];

  // Womb fluid whoosh 2-pole low-pass filter state & 65 BPM heartbeat constants.
  let wombLp1 = 0;
  let wombLp2 = 0;
  const wombLpAlpha = 1 - Math.exp((-2 * Math.PI * 260) / sampleRate);
  const beatPeriodSec = 60 / 65;

  const nextPink = (): number => {
    const white = rand();
    b0 = 0.99886 * b0 + white * 0.0555179;
    b1 = 0.99332 * b1 + white * 0.0750759;
    b2 = 0.96900 * b2 + white * 0.1538520;
    b3 = 0.86650 * b3 + white * 0.3104856;
    b4 = 0.55000 * b4 + white * 0.5329522;
    b5 = -0.7616 * b5 - white * 0.0168980;
    const out = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.13;
    b6 = white * 0.115926;
    return out;
  };

  for (let i = 0; i < samples; i++) {
    let raw = 0;

    if (kind === 'pink') {
      const pink = nextPink();
      // Gentle DC blocker keeps long runs zero-centered.
      const y = pink - dcPrevX + dcR * dcPrevY;
      dcPrevX = pink;
      dcPrevY = y;
      raw = y * 1.15;
    } else if (kind === 'brown') {
      const white = rand();
      brown = 0.994 * brown + 0.036 * white;
      const y = brown - dcPrevX + dcR * dcPrevY;
      dcPrevX = brown;
      dcPrevY = y;
      raw = y * 2.4;
    } else if (kind === 'rain') {
      const pink = nextPink();
      rainLow += rainLpAlpha * (pink - rainLow);
      const bed = rainLow - rainDcX + rainHpR * rainDcY;
      rainDcX = rainLow;
      rainDcY = bed;

      // Poisson-distributed soft droplet impulses.
      if (droplets.length < 12 && (rand() + 1) * 0.5 < dropletProb) {
        const freq = 950 + ((rand() + 1) * 0.5) * 2_100;
        const decayMs = 10 + ((rand() + 1) * 0.5) * 22;
        droplets.push({
          phase: 0,
          omega: (2 * Math.PI * freq) / sampleRate,
          amp: 0.08 + ((rand() + 1) * 0.5) * 0.18,
          decay: Math.exp(-1_000 / (decayMs * sampleRate)),
        });
      }

      let dropSum = 0;
      for (let d = droplets.length - 1; d >= 0; d--) {
        const drop = droplets[d];
        dropSum += Math.sin(drop.phase) * drop.amp;
        drop.phase += drop.omega;
        drop.amp *= drop.decay;
        if (drop.amp < 1e-4) droplets.splice(d, 1);
      }

      raw = bed * 1.1 + dropSum;
    } else {
      // 'womb': 65 BPM double-peak "lub-dub" heartbeat over warm low-passed fluid whoosh.
      const t = i / sampleRate;
      const pink = nextPink();
      wombLp1 += wombLpAlpha * (pink - wombLp1);
      wombLp2 += wombLpAlpha * (wombLp1 - wombLp2);

      const cyclePos = t % beatPeriodSec;
      const whooshMod = 0.78 + 0.22 * Math.sin((2 * Math.PI * cyclePos) / beatPeriodSec);
      const whoosh = wombLp2 * 3.1 * whooshMod;

      // S1 ("lub") at ~0.12s, S2 ("dub") at ~0.35s within the 0.923s beat cycle.
      const dt1 = cyclePos - 0.12;
      const env1 = Math.exp(-(dt1 * dt1) / (2 * 0.032 * 0.032));
      const lub = env1 * (0.48 * Math.sin(2 * Math.PI * 56 * t) + 0.18 * Math.sin(2 * Math.PI * 92 * t));

      const dt2 = cyclePos - 0.35;
      const env2 = Math.exp(-(dt2 * dt2) / (2 * 0.025 * 0.025));
      const dub = env2 * (0.34 * Math.sin(2 * Math.PI * 74 * t) + 0.14 * Math.sin(2 * Math.PI * 116 * t));

      const combined = whoosh + lub + dub;
      const y = combined - dcPrevX + dcR * dcPrevY;
      dcPrevX = combined;
      dcPrevY = y;
      raw = y * 0.95;
    }

    // Raised-cosine click-free fade-in and fade-out envelopes.
    let envelope = 1;
    if (fadeInSamples > 0 && i < fadeInSamples) {
      envelope = Math.min(envelope, 0.5 - 0.5 * Math.cos((Math.PI * i) / fadeInSamples));
    }
    if (fadeOutSamples > 0 && i >= samples - fadeOutSamples) {
      const remaining = samples - 1 - i;
      envelope = Math.min(envelope, 0.5 - 0.5 * Math.cos((Math.PI * remaining) / fadeOutSamples));
    }

    // Smooth tanh soft-clipper prevents hard clipping at any gain <= 1.
    const limited = Math.tanh(raw) * gain * envelope;
    const sample = Math.max(-PCM_MAX, Math.min(PCM_MAX, Math.round(limited * PCM_MAX)));
    pcm.writeInt16LE(sample, i * 2);
  }

  return pcm;
}

/** Wraps synthesized 16 kHz mono s16le PCM into the `SoothingPcm` format accepted by `go2rtc.setSoothingAudio`. */
export function buildSoothingCurtain(
  kind: CurtainSoundKind,
  options: Omit<CurtainSynthesisOptions, 'sampleRate'>,
): SoothingPcm {
  const pcm = synthesizeCurtainPcm(kind, { ...options, sampleRate: DEFAULT_SAMPLE_RATE });
  return {
    pcm,
    format: 'pcm_s16le',
    sampleRate: DEFAULT_SAMPLE_RATE,
    channels: 1,
  };
}

function computePcmDb(pcm: Int16Array | Buffer): number | undefined {
  let sampleCount: number;
  let squares = 0;
  if (Buffer.isBuffer(pcm)) {
    sampleCount = Math.floor(pcm.length / 2);
    for (let offset = 0; offset < sampleCount * 2; offset += 2) {
      const sample = pcm.readInt16LE(offset);
      squares += sample * sample;
    }
  } else {
    sampleCount = pcm.length;
    for (let i = 0; i < sampleCount; i++) {
      const sample = pcm[i];
      squares += sample * sample;
    }
  }
  if (!sampleCount) return undefined;
  const level = Math.sqrt(squares / sampleCount) / PCM_SCALE;
  if (level <= 0) return MIN_DB;
  return Math.max(MIN_DB, 20 * Math.log10(level));
}

/**
 * Active Noise-Masking Shield controller.
 *
 * Tracks the ambient nursery dBFS baseline via an exponential moving average,
 * detects sudden external shock transients (e.g. door slams, barking dogs, trucks),
 * and generates a pre-enveloped rapid-attack (150ms) -> hold -> gentle-fade (5s)
 * brown-noise curtain ready for `go2rtc.setSoothingAudio(...)`.
 */
export class NoiseMaskingShield {
  private readonly enabled: boolean;
  private readonly kind: CurtainSoundKind;
  private readonly spikeThresholdDb: number;
  private readonly minPeakDb: number;
  private readonly cooldownMs: number;
  private readonly durationSeconds: number;
  private readonly attackMs: number;
  private readonly fadeOutMs: number;
  private readonly gain: number;
  private readonly baselineAlpha: number;
  private readonly minBaselineSamples: number;
  private readonly seed?: number;
  private readonly onTriggerShield?: (event: ShieldTriggerEvent) => void;

  private baselineDb?: number;
  private baselineSamples = 0;
  private lastTriggerAt = -Infinity;
  private paused = false;
  private triggerCount = 0;

  constructor(options: NoiseMaskingShieldOptions = {}) {
    this.enabled = options.enabled ?? true;
    this.kind = options.kind ?? 'brown';
    this.spikeThresholdDb = options.spikeThresholdDb ?? 14;
    this.minPeakDb = options.minPeakDb ?? -26;
    this.cooldownMs = options.cooldownMs ?? 45_000;
    this.durationSeconds = options.durationSeconds ?? 12;
    this.attackMs = options.attackMs ?? 150;
    this.fadeOutMs = options.fadeOutMs ?? 5_000;
    this.gain = options.gain ?? 0.36;
    this.baselineAlpha = options.baselineAlpha ?? 0.08;
    this.minBaselineSamples = options.minBaselineSamples ?? 3;
    this.seed = options.seed;
    this.onTriggerShield = options.onTriggerShield;
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
  }

  isPaused(): boolean {
    return this.paused;
  }

  getBaselineDb(): number | undefined {
    return this.baselineDb;
  }

  reset({ preserveCooldown = false } = {}): void {
    this.baselineDb = undefined;
    this.baselineSamples = 0;
    if (!preserveCooldown) this.lastTriggerAt = -Infinity;
  }

  /** Generates the pre-enveloped 150ms fast-attack -> hold -> 5s fade PCM buffer ready for `go2rtc.setSoothingAudio`. */
  synthesizeShieldAudio(): SoothingPcm {
    const seed = this.seed === undefined ? undefined : (this.seed + this.triggerCount * 0x9e3779b1) >>> 0;
    return buildSoothingCurtain(this.kind, {
      durationSeconds: this.durationSeconds,
      gain: this.gain,
      fadeInMs: this.attackMs,
      fadeOutMs: this.fadeOutMs,
      seed,
    });
  }

  /** Observes a raw PCM chunk (16 kHz mono s16le) and triggers the shield on shock transients. */
  observePcm(pcm: Int16Array | Buffer, nowMs: number): ShieldTriggerEvent | undefined {
    const db = computePcmDb(pcm);
    if (db === undefined) return undefined;
    return this.observeDb(db, nowMs);
  }

  /** Observes a nursery dBFS level measurement and triggers the shield on shock transients. */
  observeDb(db: number, nowMs: number): ShieldTriggerEvent | undefined {
    if (!this.enabled || this.paused || !Number.isFinite(db) || !Number.isFinite(nowMs)) {
      return undefined;
    }

    const clampedDb = Math.max(MIN_DB, db);
    if (this.baselineDb === undefined) {
      this.baselineDb = clampedDb;
      this.baselineSamples = 1;
      return undefined;
    }

    const currentBaseline = this.baselineDb;
    const deltaDb = clampedDb - currentBaseline;
    const isShockSpike =
      this.baselineSamples >= this.minBaselineSamples &&
      deltaDb >= this.spikeThresholdDb &&
      clampedDb >= this.minPeakDb;

    if (isShockSpike) {
      if (nowMs - this.lastTriggerAt < this.cooldownMs) {
        return undefined;
      }
      this.lastTriggerAt = nowMs;
      this.triggerCount++;
      const audio = this.synthesizeShieldAudio();
      const event: ShieldTriggerEvent = {
        kind: this.kind,
        durationSeconds: this.durationSeconds,
        peakDb: clampedDb,
        baselineDb: currentBaseline,
        deltaDb,
        attackMs: this.attackMs,
        fadeOutMs: this.fadeOutMs,
        triggeredAt: new Date().toISOString(),
        pcm: audio.pcm,
        audio,
      };
      this.onTriggerShield?.(event);
      return event;
    }

    // Update ambient baseline EMA only on non-shock frames so transient spikes do not mask follow-ups.
    this.baselineDb = currentBaseline + this.baselineAlpha * (clampedDb - currentBaseline);
    this.baselineSamples++;
    return undefined;
  }
}
