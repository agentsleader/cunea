import { randomUUID } from 'node:crypto';
import { ALERT_MESSAGE, UNKNOWN_POSITION } from '@cunea/shared';
import type { MonitorSnapshot, Position, RollEvent, RollWindow, RunMode } from '@cunea/shared';
import { evaluate } from './evaluation.ts';
import { readFrames } from './ffmpeg.ts';
import type { VideoInput } from './ffmpeg.ts';
import { advance, initialState } from './monitor-state.ts';
import type { MonitorConfig } from './monitor-state.ts';
import type { Detector, VideoFrame } from './detectors.ts';
import { AudioMonitor, SOUND_ALERT_MESSAGE } from './audio-monitor.ts';
import type { SoundAlert, SoundLevel } from './audio-monitor.ts';

export const quietAudio = { level: 0, db: -60, loud: false };

interface SessionOptions {
  mode: RunMode;
  detector?: Detector;
  input: VideoInput;
  mediaUrl: string;
  posterUrl: string | null;
  rollWindows: RollWindow[] | null;
  modelAvailable: boolean;
  modelInput: VideoInput['kind'];
  config: MonitorConfig;
  sampleMs: number;
  onLiveFrame?: (frame: VideoFrame, signal: AbortSignal) => void;
  onPositionChange?: (position: Position) => void;
  alertsPaused?: () => boolean;
  onRollEvent?: (event: RollEvent) => void;
  audioRtspUrl?: string;
  audioEnabled?: boolean;
  onSoundAlert?: (event: SoundAlert) => void;
  onAudioLevel?: (level: SoundLevel) => void;
}

interface Sample {
  frame: VideoFrame;
  signal: AbortSignal;
}

export class MonitorSession {
  private state = initialState;
  private view: MonitorSnapshot;
  private options: SessionOptions;
  private detector?: Detector;
  private dismissedThrough?: string;
  private loggedPosition?: Position;
  private publish: () => void;
  private watchdog: NodeJS.Timeout;
  private stopFrames?: () => void;
  private retry?: NodeJS.Timeout;
  private analysis = new AbortController();
  private detectorWork = new AbortController();
  private pending?: Sample;
  private processing = false;
  private disposed = false;
  private paused = false;
  private resuming = false;
  private reachedEnd = false;
  private sampleMs: number;
  private clipTime?: { startedAt: number; frameMs: number };
  private preview?: Buffer;
  private audio?: AudioMonitor;
  private audioEnabled: boolean;
  private startedAt = performance.now();

  constructor(options: SessionOptions, publish: () => void) {
    this.options = options;
    this.sampleMs = options.sampleMs;
    this.detector = options.detector;
    this.publish = publish;
    this.audioEnabled = options.audioEnabled ?? true;
    this.view = {
      runId: randomUUID(),
      mode: options.mode,
      source: options.detector?.source ?? 'preview',
      modelAvailable: options.modelAvailable,
      modelInput: options.modelInput,
      input: options.input.kind,
      mediaUrl: options.mediaUrl,
      posterUrl: options.posterUrl,
      status: 'connecting',
      offlineReason: null,
      finished: false,
      reading: null,
      positions: [],
      previewVersion: 0,
      events: [],
      evaluation: null,
      rollWindows: options.rollWindows,
      detectorError: null,
    };

    this.watchdog = setInterval(() => {
      if (!this.stopFrames || this.paused) return;
      const effectiveConfig = this.resuming && this.state.status === 'connecting'
        ? { ...this.options.config, stallMs: Math.max(this.options.config.stallMs, 8_000) }
        : this.options.config;
      const { state } = advance(this.state, { type: 'tick', now: performance.now() }, effectiveConfig);
      if (state !== this.state && state.status === 'offline') {
        this.resuming = false;
        this.state = state;
        this.onOffline();
      } else if (state.status === 'offline' && state.lastProgressAt !== null &&
                 performance.now() - state.lastProgressAt >= this.options.config.stallMs) {
        // An already-offline reconnect attempt can itself stall before its first frame.
        this.onOffline();
      }
    }, Math.min(250, options.config.stallMs));
    this.connect();
  }

  snapshot(): MonitorSnapshot {
    return {
      ...this.view,
      ...(this.dismissedThrough && { alertsDismissedAt: this.dismissedThrough }),
      status: this.paused ? 'paused' : this.reachedEnd ? 'ended' : this.state.status,
      offlineReason: this.paused ? null : this.state.offlineReason,
      ...(this.options.input.kind === 'rtsp' && {
        audio: { enabled: this.audioEnabled, ...(this.audio?.getLevel() ?? quietAudio) },
      }),
    };
  }

  liveFrame(): Buffer | undefined {
    return this.state.status === 'online' || this.paused ? this.preview : undefined;
  }

  pause() {
    if (this.disposed || this.paused || this.view.finished) return;
    this.paused = true;
    this.resuming = false;
    clearTimeout(this.retry);
    this.retry = undefined;
    this.stopFrames?.();
    this.stopFrames = undefined;
    this.analysis.abort();
    this.pending = undefined;
    this.logPosition(UNKNOWN_POSITION);
    this.syncAudio();
    this.publish();
  }

  resume() {
    if (this.disposed || !this.paused || this.view.finished) return;
    this.paused = false;
    this.resuming = this.options.input.kind === 'rtsp';
    this.state = initialState;
    this.connect();
    this.publish();
  }

  retryLive() {
    if (this.disposed || this.paused || this.options.input.kind !== 'rtsp' || this.state.status !== 'offline') return;
    clearTimeout(this.retry);
    this.retry = undefined;
    this.stopFrames?.();
    this.analysis.abort();
    this.connect();
  }

  dispose() {
    this.disposed = true;
    this.resuming = false;
    if (this.loggedPosition !== undefined) this.logPosition(UNKNOWN_POSITION);
    clearInterval(this.watchdog);
    clearTimeout(this.retry);
    this.stopFrames?.();
    this.analysis.abort();
    this.pending = undefined;
    this.audio?.dispose();
  }

  setAudioEnabled(enabled: boolean) {
    this.audioEnabled = enabled;
    this.syncAudio();
  }

  setDetector(detector: Detector | undefined) {
    this.detectorWork.abort();
    this.detectorWork = new AbortController();
    this.detector = detector;
    this.pending = undefined;
  }

  setSampling(sampleMs: number, previewOnly: boolean) {
    if (this.options.input.kind !== 'rtsp') return;
    if (this.sampleMs === sampleMs && Boolean(this.options.input.previewOnly) === previewOnly) return;
    this.sampleMs = sampleMs;
    this.options = { ...this.options, input: { ...this.options.input, previewOnly } };
    if (!this.disposed && !this.paused && this.stopFrames) {
      this.stopFrames();
      this.stopFrames = undefined;
      this.analysis.abort();
      this.pending = undefined;
      this.connect();
    }
  }

  addNurseryEvent(event: RollEvent) {
    if (event.kind === 'checkin') this.dismissedThrough = event.detectedAt;
    this.recordEvent(event);
    this.publish();
  }

  private syncAudio() {
    const rtspUrl = this.options.audioRtspUrl;
    if (!rtspUrl || this.disposed) return;
    if (!this.audioEnabled || this.paused || this.state.status === 'offline') {
      this.audio?.pause();
      return;
    }
    if (this.audio) this.audio.resume();
    else this.audio = new AudioMonitor({
      rtspUrl, onLevel: (level) => {
        this.options.onAudioLevel?.(level);
        this.publish();
      }, classifyAlerts: Boolean(this.options.onLiveFrame),
      onSoundAlert: (event) => {
        if (this.options.alertsPaused?.()) return;
        this.recordEvent({
          id: event.id, kind: 'sound', message: SOUND_ALERT_MESSAGE, source: 'model',
          detectedAt: event.detectedAt, frameMs: this.view.reading?.frameMs ?? 0,
          elapsedMs: Math.round(performance.now() - this.startedAt),
        });
        this.options.onSoundAlert?.(event);
        // AudioMonitor publishes meter updates at most every 200 ms.
        this.publish();
      },
    });
  }

  private connect() {
    this.analysis = new AbortController();
    this.state = advance(this.state, { type: 'transport-open', now: performance.now() }, this.options.config).state;
    this.syncAudio();
    const { input } = this.options;
    // A reconnect gives FFmpeg the full probe budget if the fast path stalled.
    const source = this.state.status === 'offline' && input.kind === 'rtsp' && input.fastProbe
      ? { ...input, fastProbe: false } : input;
    this.stopFrames = readFrames(source, this.sampleMs, (frame) => {
      const now = performance.now();
      const { state } = advance(this.state, { type: 'frame', frameMs: frame.frameMs, now }, this.options.config);
      if (state === this.state) return;
      this.resuming = false;
      const reconnected = this.state.status === 'offline';
      this.state = state;
      if (reconnected) this.syncAudio();
      this.clipTime ??= { startedAt: now, frameMs: frame.frameMs };
      if (this.options.input.kind === 'rtsp') {
        this.preview = frame.jpeg;
        this.view.previewVersion++;
        if (!this.detector) this.logPosition(UNKNOWN_POSITION);
        this.options.onLiveFrame?.(frame, this.analysis.signal);
      }
      if (this.detector) this.pending = { frame, signal: this.analysis.signal };
      this.publish();
      void this.pump();
    }, (complete) => {
      this.stopFrames = undefined;
      if (complete && this.options.input.kind === 'clip' && this.clipTime) {
        this.reachedEnd = true;
        this.publish();
        this.finishIfReady();
      } else {
        this.state = advance(this.state, { type: 'transport-lost' }, this.options.config).state;
        this.onOffline();
      }
    });
  }

  private onOffline() {
    this.stopFrames?.();
    this.stopFrames = undefined;
    this.analysis.abort();
    this.pending = undefined;
    this.syncAudio();
    this.preview = undefined;
    this.view.reading = null;
    if (this.loggedPosition !== undefined) this.logPosition(UNKNOWN_POSITION);
    if (this.options.input.kind === 'rtsp') {
      this.view.positions = [];
      this.retry = setTimeout(() => this.connect(), 1_000);
    }
    this.publish();
  }

  private async pump() {
    const detector = this.detector;
    if (!detector || this.processing || !this.pending || this.disposed) return;
    this.processing = true;
    const { frame, signal: playback } = this.pending;
    const signal = AbortSignal.any([playback, this.detectorWork.signal]);
    this.pending = undefined;
    try {
      const position = await detector.detect(frame, signal);
      if (signal.aborted || detector !== this.detector) return;
      this.view.detectorError = null;
      this.record(position, frame.frameMs);
    } catch (error) {
      if (signal.aborted || detector !== this.detector) return;
      this.view.detectorError = error instanceof Error ? error.message : 'The detector is unavailable.';
      this.record(UNKNOWN_POSITION, frame.frameMs);
    } finally {
      this.processing = false;
      void this.pump();
      this.finishIfReady();
    }
  }

  private record(position: Position, frameMs: number) {
    const { state, alert } = advance(this.state, { type: 'reading', frameMs, position }, this.options.config);
    if (state === this.state) return;
    const alertsPaused = this.options.alertsPaused?.();
    // Leave a suppressed roll armed so a continuing tummy reading can alert after the pause.
    this.state = alert && alertsPaused ? { ...state, armed: true } : state;
    this.view.reading = { position, frameMs };
    this.logPosition(state.position);
    if (state.position !== this.view.positions.at(-1)?.position) {
      this.view.positions.push({ frameMs, position: state.position });
      if (this.view.input === 'rtsp') this.view.positions = this.view.positions.slice(-40);
    }
    if (alert && this.detector && !alertsPaused) {
      const clock = this.clipTime!;
      const rollEvent: RollEvent = {
        id: randomUUID(),
        message: ALERT_MESSAGE,
        source: this.detector.source,
        frameMs,
        detectedAt: new Date().toISOString(),
        elapsedMs: Math.round(Math.max(frameMs, clock.frameMs + performance.now() - clock.startedAt)),
      };
      this.recordEvent(rollEvent);
      this.options.onRollEvent?.(rollEvent);
    }
    this.publish();
  }

  private logPosition(position: Position) {
    if (!this.options.onPositionChange || this.loggedPosition === position) return;
    this.loggedPosition = position;
    this.options.onPositionChange(position);
  }

  private recordEvent(event: RollEvent) {
    this.view.events.push(event);
    if (this.view.input === 'rtsp' && this.view.events.length > 40) this.view.events.shift();
  }

  private finishIfReady() {
    if (!this.reachedEnd || this.processing || this.pending || this.view.finished || this.disposed) return;
    this.state = advance(this.state, { type: 'end' }, this.options.config).state;
    this.view.finished = true;
    if (this.view.rollWindows) this.view.evaluation = evaluate(this.view.rollWindows, this.view.events);
    this.publish();
  }
}
