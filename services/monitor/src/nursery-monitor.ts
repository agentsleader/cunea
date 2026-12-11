import { randomUUID } from 'node:crypto';
import type { BreathingReading, CameraNurseryConfig, GestureEventSummary, RollEvent } from '@cunea/shared';
import { AppleVisionHandDetector, GestureEngine } from './gestures.ts';
import type { GestureTriggerEvent } from './gestures.ts';
import type { LocalVlmDetector, VideoFrame } from './detectors.ts';
import { BreathingMonitor } from './breathing.ts';

interface NurseryMonitorOptions {
  config: CameraNurseryConfig;
  sampleMs: number;
  model?: Pick<LocalVlmDetector, 'analyzeNurseryExtras'>;
  rtspUrl?: string;
  onGesture: (event: GestureTriggerEvent, signal: AbortSignal) => Promise<string>;
  onEvent: (event: RollEvent) => void;
  publish: () => void;
}

export class NurseryMonitor {
  private config: CameraNurseryConfig;
  private settings = new AbortController();
  private vision?: {
    detector: AppleVisionHandDetector;
    engine: GestureEngine;
    playback: AbortSignal;
    busy: boolean;
    retryAfter: number;
  };
  private streamOnline = false;
  private breathingMonitor?: BreathingMonitor;
  breathing?: BreathingReading;
  private extrasPending = false;
  private nextExtrasAt = 0;
  private readonly rulesFiredAt = new Map<string, number>();
  private pausedUntil = 0;
  private manualPause = false;
  lastGesture?: GestureEventSummary;

  private readonly options: NurseryMonitorOptions;

  constructor(options: NurseryMonitorOptions) {
    this.options = options;
    this.config = options.config;
  }

  get gesturesEnabled() { return this.config.gesturesEnabled; }
  get alertsPaused() { return this.pausedUntil > Date.now(); }
  get parentPausedUntil() { return this.alertsPaused ? new Date(this.pausedUntil).toISOString() : null; }

  setConfig(config: CameraNurseryConfig) {
    const roiChanged = JSON.stringify(this.config.cribRoi) !== JSON.stringify(config.cribRoi);
    const breathingChanged = this.config.breathingEnabled !== config.breathingEnabled;
    const gesturesChanged = this.config.gesturesEnabled !== config.gesturesEnabled;
    this.settings.abort();
    this.settings = new AbortController();
    if (roiChanged || !config.gesturesEnabled) this.closeVision();
    if (this.vision && gesturesChanged) this.vision.engine = this.gestureEngine(config);
    if (!config.parentAutoPause.enabled && !this.manualPause) this.pausedUntil = 0;
    this.config = config;
    if (breathingChanged || roiChanged) {
      this.stopBreathing();
      this.syncBreathing();
    }
    this.nextExtrasAt = 0;
    return roiChanged;
  }

  setStreamOnline(online: boolean) {
    if (this.streamOnline === online) return;
    this.streamOnline = online;
    if (online) this.syncBreathing();
    else {
      this.closeVision();
      this.stopBreathing();
    }
  }

  private stopBreathing() {
    this.breathingMonitor?.dispose();
    this.breathingMonitor = undefined;
    this.breathing = undefined;
  }

  private syncBreathing() {
    if (!this.streamOnline || !this.config.breathingEnabled || this.breathingMonitor) return;
    const url = this.options.rtspUrl ? URL.parse(this.options.rtspUrl) : null;
    if (url?.protocol !== 'rtsp:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
        !Number(url.port) || url.username || url.password) return;
    this.breathingMonitor = new BreathingMonitor({
      rtspUrl: url.href, enabled: true, cribRoi: this.config.cribRoi,
      onReading: (reading) => {
        this.breathing = reading;
        this.options.publish();
      },
    });
  }

  dispose() {
    this.settings.abort();
    this.stopBreathing();
    this.closeVision();
  }

  frame(frame: VideoFrame, playback: AbortSignal) {
    if (!this.alertsPaused) this.manualPause = false;
    if (this.config.gesturesEnabled) void this.detectGesture(frame, playback);
    const { model } = this.options;
    const { parentAutoPause, customRules } = this.config;
    if (!model || this.extrasPending || Date.now() < this.nextExtrasAt ||
        (!parentAutoPause.enabled && !customRules.some(({ enabled }) => enabled))) return;

    this.extrasPending = true;
    this.nextExtrasAt = Date.now() + 5_000;
    const signal = AbortSignal.any([playback, this.settings.signal]);
    void model.analyzeNurseryExtras(frame, { checkParentPresent: parentAutoPause.enabled, customRules }, signal)
      .then(({ parentPresent, triggeredRules }) => {
        if (signal.aborted) return;
        const now = Date.now();
        if (parentPresent && parentAutoPause.pauseMinutes > 0 && !this.manualPause) {
          const wasPaused = this.alertsPaused;
          this.pauseAlerts(parentAutoPause.pauseMinutes);
          if (!wasPaused) this.addEvent(frame.frameMs, 'checkin', 'Caregiver seen in the nursery.');
        }
        if (this.alertsPaused) return;
        for (const rule of customRules) {
          if (!rule.enabled || !triggeredRules.some(({ id }) => id === rule.id) ||
              now - (this.rulesFiredAt.get(rule.id) ?? -Infinity) < rule.cooldownMinutes * 60_000) continue;
          this.rulesFiredAt.set(rule.id, now);
          this.addEvent(frame.frameMs, 'rule', rule.text);
        }
      }).catch(() => undefined).finally(() => { this.extrasPending = false; });
  }

  pauseAlerts(minutes: number) {
    const duration = Math.min(minutes, 24 * 60);
    this.pausedUntil = Date.now() + duration * 60_000;
  }

  togglePauseAlerts() {
    this.manualPause = !this.alertsPaused;
    if (this.manualPause) this.pauseAlerts(this.config.parentAutoPause.pauseMinutes || 5);
    else this.pausedUntil = 0;
    return this.alertsPaused;
  }

  checkIn(frameMs: number) {
    this.addEvent(frameMs, 'checkin', 'Parent check-in recorded.');
  }

  private addEvent(frameMs: number, kind: 'rule' | 'checkin', message: string) {
    this.options.onEvent({ id: randomUUID(), kind, source: 'model', message,
      detectedAt: new Date().toISOString(), frameMs, elapsedMs: frameMs });
  }

  private closeVision() {
    void this.vision?.detector.close().catch(() => undefined);
    this.vision = undefined;
  }

  private gestureEngine(config: CameraNurseryConfig) {
    return new GestureEngine({ cribRoi: config.cribRoi ?? undefined, maxGapMs: this.options.sampleMs * 2.5 });
  }

  private async detectGesture(frame: VideoFrame, playback: AbortSignal) {
    if (process.platform !== 'darwin') return;
    if (this.vision?.playback !== playback) {
      this.closeVision();
      this.vision = {
        detector: new AppleVisionHandDetector(),
        engine: this.gestureEngine(this.config),
        playback, busy: false, retryAfter: 0,
      };
    }
    const vision = this.vision;
    if (vision.busy || Date.now() < vision.retryAfter) return;
    const now = Date.now();
    const signal = AbortSignal.any([playback, this.settings.signal]);
    vision.busy = true;
    try {
      const hands = await vision.detector.detect(frame.jpeg);
      if (!vision.detector.available) vision.retryAfter = Date.now() + 30_000;
      if (signal.aborted) return;
      const event = this.config.gesturesEnabled && vision.engine.update(hands, frame.frameMs, now);
      if (!event) return;
      const label = await this.options.onGesture(event, signal).catch(() => 'Gesture seen. The action couldn’t finish.');
      if (signal.aborted) return;
      this.lastGesture = { id: event.id, gesture: event.gesture, action: event.action, label, detectedAt: event.detectedAt };
      this.options.publish();
    } catch {
      // Actions on cameras without a speaker, nightlight, or admin connection may be unavailable.
    } finally {
      vision.busy = false;
    }
  }
}
