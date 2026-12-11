import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { extname, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { UNKNOWN_POSITION } from '@cunea/shared';
import type { AutomationRuleSummary, CameraNurseryConfig, EventClipRecord, GuestSnapshot, Position, SleepLogEntry, SoothingSelection, ParentVoiceClip, SafeSleepCheckResult, CameraDevice, CameraDiscoveryResult, CameraPairingStatus, CameraProfile, CameraTlsPinStatus, MonitorSnapshot, RunMode } from '@cunea/shared';
import { createAlertDispatcherFromEnv } from './alerts.ts';
import { MotionGatedDetector, SimulatedDetector } from './detectors.ts';
import { MotionGate } from './motion.ts';
import { parseLabels, TEST_ROLLS } from './evaluation.ts';
import { captureLivePhoto } from './ffmpeg.ts';
import type { VideoInput } from './ffmpeg.ts';
import { startGo2rtc } from './go2rtc.ts';
import type { Go2rtc } from './go2rtc.ts';
import { MonitorSession, quietAudio } from './session.ts';
import { MAX_SNAPSHOT_BYTES, SnapshotError, SnapshotStore, snapshotDisposition } from './snapshots.ts';
import type { StreamCredentials } from './camera-secrets.ts';
import { CameraRegistry, readProfile, watchCredentials } from './cameras.ts';
import { discoverCameras } from './discover.ts';
import { relayRtspTls, verifyCameraStream } from './rtsp-probe.ts';
import { isThinginoApiKey, ThinginoError } from './thingino.ts';
import type { ThinginoClient } from './thingino.ts';
import { playSoothingAudio } from './thingino-controls.ts';
import type { CameraAudioPatch, CameraImagePatch, CameraTimelapsePatch } from './thingino-controls.ts';
import { CameraCertPins, probeTlsCertificate, verifyPinnedPeerCertificate } from './tls-pin.ts';

import { isSoothingSelection, NurseryConfigStore } from './crib-config.ts';
import { SleepLog, summarizeSleep } from './sleep-log.ts';
import { GuestLinkStore } from './guest-links.ts';
import type { GuestLinkAccess } from './guest-links.ts';
import { AuditLog } from './audit-log.ts';
import type { AuditEvent } from './audit-log.ts';
import { WhatsAppError, WhatsAppStore } from './whatsapp.ts';
import { ClimateTracker } from './nursery-sensors.ts';
import type { NurseryClimateReading } from './nursery-sensors.ts';
import { GESTURE_CATALOG } from './gestures.ts';
import type { GestureTriggerEvent } from './gestures.ts';
import { NurseryMonitor } from './nursery-monitor.ts';
import { buildPairingPayload, isAllowedLanHost, listLanAddresses, MobilePairingStore } from './mobile-pairing.ts';
import { runSafeSleepCheck } from './safe-sleep.ts';
import { AdaptiveSoother, ParentVoiceBank } from './voice-bank.ts';
import type { AdaptiveSound } from './voice-bank.ts';
import type { SoundLevel } from './audio-monitor.ts';
import { EventClipStore, RingBufferRecorder } from './ring-buffer.ts';
import { analyzeSleepCoach } from './sleep-coach.ts';
import { buildPediatricDossier } from './pediatric-dossier.ts';
import { AutomationRuleEngine, readAutomationRule, readPrivateRegistry, SpatialEventBus, SpatialNodeRegistry, writePrivateRegistry } from './cnp-nodes.ts';
import type { ClaimNodeInput } from './cnp-nodes.ts';
import { PackRegistry } from './packs.ts';
import { handleMcpJsonRpc } from './mcp-server.ts';
import type { SpatialMcpContext } from './mcp-server.ts';
import { createVisionDetector, MlxVlmDetector } from './vision-providers.ts';
import type { VisionProviderKind } from './vision-providers.ts';
import { HomeAssistantBridge } from './ha-bridge.ts';
import { createRemoteTransportManager } from './remote-transport.ts';
import type { RemoteApiRequest, RemoteApiResponse, TransportConfigPatch } from './remote-transport.ts';
import { buildSoothingCurtain, NoiseMaskingShield } from './sound-curtain.ts';
import type { CurtainSoundKind, ShieldTriggerEvent } from './sound-curtain.ts';
import { buildMorningHighlightReel, GrowthTimelapseStore, sanitizeCameraId } from './timelapse-reel.ts';
import { answerNurseryQuestion } from './spatial-qa.ts';
import type { SpatialQaContext } from './spatial-qa.ts';
import { AirGapTracker, TallyLightController } from './privacy-telemetry.ts';
import type { ViewerKind } from './privacy-telemetry.ts';
import { ApplePoseRuntime, CenterStageTracker, PosePhysicsTracker } from './pose-engine.ts';
import type { PoseObservation } from './pose-engine.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const fixture = resolve(root, 'fixtures/staged-roll.mp4');
const poster = resolve(root, 'fixtures/poster.jpg');
const modelClip = process.env.STAGED_MP4 ? resolve(process.env.STAGED_MP4) : fixture;
const pins = await CameraCertPins.open();
const cameras = await CameraRegistry.open(resolve(homedir(), '.cunea', 'cameras.json'), pins);
const photos = new SnapshotStore();
const nurseryDirectory = resolve(homedir(), '.cunea');
const [nurseryConfigs, sleepLog, whatsapp] = await Promise.all([
  NurseryConfigStore.open(resolve(nurseryDirectory, 'nursery-config.json')),
  SleepLog.open(resolve(nurseryDirectory, 'sleep-log.jsonl')),
  WhatsAppStore.open(resolve(nurseryDirectory, 'whatsapp.json')),
]);
const guestLinks = GuestLinkStore.open(resolve(nurseryDirectory, 'guest-links.json'), {
  onRevoke: stopGuestMedia,
});
const auditLog = AuditLog.open(resolve(nurseryDirectory, 'audit.jsonl'));
const climate = new ClimateTracker();
let climateCameraId: string | undefined;
const clipStore = new EventClipStore(resolve(nurseryDirectory, 'clips'));
let recentClips = await clipStore.list().catch((): EventClipRecord[] => []);
const timelapseStore = new GrowthTimelapseStore(nurseryDirectory);
const morningReelPath = resolve(nurseryDirectory, 'timelapse', 'morning-highlight.mp4');
const lastTimelapsePaths = new Map<string, string>();
const tallyLight = new TallyLightController({
  enabled: false,
  setLed: async (enabled) => {
    const id = activeCameraId ?? cameras.selectedId;
    const camera = id ? cameras.get(id) : undefined;
    if (camera) await camera.controls.setStatusLed(enabled);
  },
  onError: () => undefined,
});
const airGap = new AirGapTracker({
  tallyLight,
  auditChainValid: () => auditLog.verifyIntegrity(),
});
const poseRuntime = new ApplePoseRuntime();
const posePhysics = new PosePhysicsTracker();
const centerStage = new CenterStageTracker({ enabled: false });
let poseEnabled = false;
let lastPoseObservation: PoseObservation | null = null;
let lastPoseFrameAt = 0;
let poseInFlight = false;
let shieldEnabled = false;
let lastShieldTrigger: Omit<ShieldTriggerEvent, 'pcm' | 'audio'> | null = null;
const noiseShield = new NoiseMaskingShield({
  enabled: true,
  kind: 'brown',
  durationSeconds: 20,
  onTriggerShield: (event) => {
    const { pcm: _pcm, audio, ...meta } = event;
    lastShieldTrigger = meta;
    const active = router;
    if (!active?.running || session?.snapshot().status !== 'online' || talkNegotiations || Date.now() < soothingUntil) {
      return;
    }
    soothingUntil = Date.now() + event.durationSeconds * 1_000;
    void active.setSoothingAudio(audio).catch(() => undefined);
    publish();
  },
});
noiseShield.pause();
const spatialEvents = new SpatialEventBus();
const nodes = new SpatialNodeRegistry(resolve(nurseryDirectory, 'nodes.json'), spatialEvents);
const packs = new PackRegistry(resolve(nurseryDirectory, 'packs.json'));
const automationPath = resolve(nurseryDirectory, 'automations.json');
let automationRules = loadAutomationRules();
const automations = new AutomationRuleEngine(automationRules, {
  pause_alerts: ({ minutes }) => {
    if (minutes !== undefined) nursery?.pauseAlerts(minutes);
    publish();
  },
  soothe: async ({ sound }) => {
    if (activeCameraId && isSoothingSelection(sound)) await playCameraSound(activeCameraId, sound);
  },
  notify: ({ message }, event) => {
    if (!message) return;
    const id = randomUUID();
    const detectedAt = new Date().toISOString();
    spatialEvents.emit({ ...event, id, kind: 'automation_notification', summary: message, payload: {}, recordedAt: detectedAt });
    session?.addNurseryEvent({ id, kind: 'rule', message, source: 'model', detectedAt, frameMs: 0, elapsedMs: 0 });
  },
});
const unsubscribeSpatialEvents = spatialEvents.subscribe(async (event) => {
  if (event.kind !== 'automation_notification') await automations.evaluate(event);
});
const homeAssistant = createHomeAssistantBridge();
const voiceDirectory = resolve(nurseryDirectory, 'soothe-clips');
const voiceBank = new ParentVoiceBank(voiceDirectory);
const adaptiveSoother = new AdaptiveSoother(voiceDirectory);
let voiceClips = await voiceBank.listClips().catch((): ParentVoiceClip[] => []);
let soundRecommendation: { cameraId: string; sound: AdaptiveSound } | undefined;
let recommendationVersion = 0;
const lastSafeSleep = new Map<string, SafeSleepCheckResult>();
const vlmProvider = (process.env.VLM_PROVIDER ?? 'ollama') as VisionProviderKind;
const vlmBaseUrl = process.env.VLM_BASE_URL ??
  (vlmProvider === 'mlx' ? 'http://127.0.0.1:8080' : 'http://127.0.0.1:11434/v1');
const vlmOptions = { allowPrivateNetwork: process.env.VLM_ALLOW_PRIVATE === '1' };
const baseModelDetector = process.env.VLM_MODEL
  ? createVisionDetector({ kind: vlmProvider, baseUrl: vlmBaseUrl, model: process.env.VLM_MODEL,
    apiKey: process.env.VLM_API_KEY, ...vlmOptions })
  : undefined;
function modelFor(cribRoi?: CameraNurseryConfig['cribRoi']) {
  return baseModelDetector && process.env.MOTION_GATE !== '0'
    ? new MotionGatedDetector(baseModelDetector, new MotionGate({ roi: cribRoi ?? undefined }))
    : baseModelDetector;
}
const sampleMs = integer('SAMPLE_MS', 500, 250, 5_000);
const config = {
  tummyReadings: integer('TUMMY_READINGS', 2, 2, 30),
  backReadings: integer('BACK_READINGS', 2, 2, 30),
  stallMs: integer('STALL_MS', 4_000, sampleMs * 2, 60_000),
};
const port = integer('PORT', 4310, 1024, 65535);
const requestedBind = process.env.BIND_HOST?.trim().toLowerCase() || '0.0.0.0';
const lanEnabled = process.env.LAN_BIND === '1' && requestedBind !== 'localhost' && !isLoopbackPeer(requestedBind);
const bindHost = lanEnabled ? requestedBind : '127.0.0.1';
const wildcardBind = bindHost === '0.0.0.0' || bindHost === '::';
const mobilePairing = lanEnabled ? MobilePairingStore.open(resolve(nurseryDirectory, 'mobile-devices.json')) : undefined;
const go2rtcPorts = {
  api: integer('GO2RTC_API_PORT', 1984, 1024, 65535),
  rtsp: integer('GO2RTC_RTSP_PORT', 8554, 1024, 65535),
  webrtc: integer('GO2RTC_WEBRTC_PORT', 8555, 1024, 65535),
};
const alerts = createAlertDispatcherFromEnv(process.env, 'http://127.0.0.1:' + port);
const remoteTransport = createRemoteTransportManager({
  dataDir: nurseryDirectory,
  port,
  lanBound: lanEnabled,
  dispatchLocalApi: dispatchRemoteApi,
});
if (process.env.RELAY_URL?.trim()) {
  void remoteTransport.updateConfig({
    relayEnabled: true,
    relayUrl: process.env.RELAY_URL.trim(),
  }).catch(() => undefined);
}

const ready: MonitorSnapshot = {
  runId: null, mode: 'live', source: 'preview', modelAvailable: Boolean(baseModelDetector),
  modelInput: 'rtsp', input: 'rtsp', mediaUrl: '/media/live.jpg',
  posterUrl: null, status: 'ready', offlineReason: null, finished: false,
  reading: null, positions: [], previewVersion: 0, events: [], evaluation: null,
  rollWindows: null, detectorError: null,
};
let session: MonitorSession | undefined;
let nursery: NurseryMonitor | undefined;
let nightlight: { timer: NodeJS.Timeout; stop: () => Promise<void> } | undefined;
let soothingUntil = 0;
let soothingRequest = 0;
let soothingTrial: {
  cameraId: string;
  sound: AdaptiveSound;
  startedAt: number;
  peakDb: number | undefined;
  quietSince?: number;
  lastLevelAt?: number;
  lastDb?: number;
  timer: NodeJS.Timeout;
} | undefined;
let activeAudio: { level: SoundLevel; at: number } | undefined;
let activeRtsp: { url: string; lifetime: AbortController } | undefined;
let autoSootheAfter = 0;
let talkNegotiations = 0;
let router: Go2rtc | undefined;
let routerStopped = Promise.resolve();
let recorder: RingBufferRecorder | undefined;
let recorderStopped = Promise.resolve();
let manualCapture: Promise<EventClipRecord> | undefined;
const lastAlertClip = new Map<'roll' | 'sound', number>();
let lastSleepPositionAt = -Infinity;
let lastSleepPosition: Position = UNKNOWN_POSITION;
let tlsRelay: Awaited<ReturnType<typeof relayRtspTls>> | undefined;
let audioEnabled = true;
let activeCameraId: string | undefined;
let activeCameraAddress: string | undefined;
let startingCamera: { id?: string; controller: AbortController } | undefined;
const startupId = cameras.startupId() ?? cameras.selectedId;
let startupCamera: MonitorSnapshot['startupCamera'] = startupId ? { id: startupId } : undefined;
const clients = new Set<ServerResponse>();
let lastPublishedJson = '';
let lastClientPingAt = 0;
const pairedRequests = new WeakSet<IncomingMessage>();
const mobileResponses = new Map<string, Set<ServerResponse>>();
const mobileTryLimits = new Map<string, number>();
let mobileTries = 0;
const guestClients = new Map<ServerResponse, { token: string; link: GuestLinkAccess; lastJson?: string }>();
const guestMedia = new Map<string, { controller: AbortController; timer: NodeJS.Timeout }>();
const liveRequests = new Set<AbortController>();
const liveVideoUrls = { webrtc: '/api/live/webrtc', mp4: '/api/live/mp4', talk: '/api/live/talk' };

function snapshot(): MonitorSnapshot {
  const view = session?.snapshot() ?? ready;
  const selectedCameraId = startupCamera?.id ?? cameras.selectedId;
  const cameraId = activeCameraId ?? selectedCameraId;
  const details = {
    voiceClips,
    clips: recentClips,
    nodes: nodes.listNodes(),
    packs: packs.list(),
    ...(cameraId && {
      breathingEnabled: nurseryConfigs.get(cameraId).breathingEnabled,
      lastSafeSleep: lastSafeSleep.get(cameraId),
      recommendedSoothe: soundRecommendation?.cameraId === cameraId ? soundRecommendation?.sound : undefined,
    }),
    breathing: nursery?.breathing,
  };
  const nurseryStatus = {
    ...details,
    climate: climate.latest(),
    activeGuests: guestLinks.activeGuestCount(),
    gesturesEnabled: nursery?.gesturesEnabled ?? false,
    lastGesture: nursery?.lastGesture ?? null,
    parentPausedUntil: nursery?.parentPausedUntil ?? null,
  };
  if (view.input !== 'rtsp') return { ...view, ...details, selectedCameraId, nursery: nurseryStatus };
  const camera = activeCameraId && cameras.profile(activeCameraId);
  return {
    ...view,
    ...details,
    nursery: nurseryStatus,
    selectedCameraId,
    startupCamera,
    audio: view.audio ?? { enabled: audioEnabled, ...quietAudio },
    ...(camera && { liveCamera: { id: camera.id, name: camera.name } }),
    ...(router?.running && { liveVideoUrls }),
  };
}

function canStream(view: MonitorSnapshot) {
  return Boolean(view.liveVideoUrls && (view.status === 'connecting' || view.status === 'online'));
}

function stopGuestMedia(id: string) {
  const lease = guestMedia.get(id);
  if (!lease) return;
  guestMedia.delete(id);
  clearTimeout(lease.timer);
  lease.controller.abort();
}

function guestMediaSignal(link: GuestLinkAccess) {
  const existing = guestMedia.get(link.id);
  if (existing) return existing.controller.signal;
  const controller = new AbortController();
  const remainingMs = Date.parse(link.expiresAt) - Date.now();
  const timer = setTimeout(() => stopGuestMedia(link.id), remainingMs).unref();
  guestMedia.set(link.id, { controller, timer });
  return controller.signal;
}

function stopLiveRequests() {
  for (const id of guestMedia.keys()) stopGuestMedia(id);
  for (const request of liveRequests) request.abort();
  liveRequests.clear();
}

function sendSnapshot(res: ServerResponse, message: string) {
  if (res.writableNeedDrain) {
    res.destroy();
    clients.delete(res);
    guestClients.delete(res);
  } else {
    res.write(message);
    airGap.recordLocal(Buffer.byteLength(message));
  }
}

function publish() {
  const status = session?.snapshot().status;
  nursery?.setStreamOnline(status === 'online');
  if (status !== 'online' && (soothingTrial || activeAudio)) {
    cancelSoothing();
    activeAudio = undefined;
  }
  const view = snapshot();
  syncEventRecorder(view);
  if (status === 'online' && activeCameraId && lastSleepPosition !== UNKNOWN_POSITION &&
      Date.now() - lastSleepPositionAt >= 5 * 60_000) recordSleepPosition(activeCameraId, lastSleepPosition);
  homeAssistant?.publishSnapshot(view);
  if ((liveRequests.size || guestMedia.size) && !canStream(view)) stopLiveRequests();
  if (clients.size) {
    const json = JSON.stringify(view);
    const now = Date.now();
    if (json !== lastPublishedJson) {
      lastPublishedJson = json;
      lastClientPingAt = now;
      const message = 'data: ' + json + '\n\n';
      for (const client of clients) sendSnapshot(client, message);
    } else if (now - lastClientPingAt >= 2_000) {
      lastClientPingAt = now;
      for (const client of clients) sendSnapshot(client, 'event: ping\ndata:\n\n');
    }
  } else {
    lastPublishedJson = '';
  }
  for (const [client, entry] of guestClients) sendGuestSnapshot(client, entry, view);
}

function clearPlayback() {
  if (recorder) {
    const stopped = recorder.dispose().catch(() => undefined);
    recorderStopped = Promise.all([recorderStopped, stopped]).then(() => undefined);
    recorder = undefined;
  }
  lastAlertClip.clear();
  stopLiveRequests();
  stopNightlight();
  nursery?.dispose();
  nursery = undefined;
  activeRtsp?.lifetime.abort();
  activeRtsp = undefined;
  cancelSoothing();
  noiseShield.reset({ preserveCooldown: true });
  activeAudio = undefined;
  autoSootheAfter = 0;
  posePhysics.reset();
  centerStage.reset();
  lastPoseObservation = null;
  lastPoseFrameAt = 0;
  session?.dispose();
  session = undefined;
  lastSleepPosition = UNKNOWN_POSITION;
  lastSleepPositionAt = -Infinity;
  tlsRelay?.stop();
  tlsRelay = undefined;
  activeCameraId = undefined;
  activeCameraAddress = undefined;
  refreshSoundRecommendation(cameras.selectedId);
  if (router) routerStopped = router.stop();
  router = undefined;
}

function stopPlayback() {
  startingCamera?.controller.abort();
  startupCamera = undefined;
  clearPlayback();
}

function liveSampling(detector: unknown, gesturesEnabled?: boolean) {
  const previewOnly = !detector && !gesturesEnabled && !poseEnabled;
  const effectiveSampleMs = previewOnly && !process.env.SAMPLE_MS
    ? Math.min(1_000, Math.floor(config.stallMs / 2))
    : sampleMs;
  return { previewOnly, effectiveSampleMs };
}

function poseStatus() {
  return {
    enabled: poseEnabled,
    available: poseRuntime.available,
    observation: lastPoseObservation,
    physics: posePhysics.getState(),
    centerStage: centerStage.getFrame(),
  };
}

function shieldStatus() {
  return {
    enabled: shieldEnabled,
    baselineDb: noiseShield.getBaselineDb() ?? null,
    lastTrigger: lastShieldTrigger,
  };
}

function handlePoseFrame(jpeg: Buffer, signal: AbortSignal) {
  if (!poseEnabled || poseInFlight || signal.aborted) return;
  const now = Date.now();
  if (now - lastPoseFrameAt < 500) return;
  lastPoseFrameAt = now;
  poseInFlight = true;
  void poseRuntime.detect(jpeg, now).then((observation) => {
    if (!poseEnabled || signal.aborted) return;
    if (observation) {
      lastPoseObservation = observation;
      posePhysics.update(observation);
      centerStage.update(observation, observation.timestampMs);
      publish();
    }
  }).catch(() => undefined).finally(() => {
    poseInFlight = false;
  });
}

function start(mode: RunMode, input: VideoInput, modelLabels: MonitorSnapshot['rollWindows'] = null) {
  const isTest = mode === 'test';
  const id = input.kind === 'rtsp' ? activeCameraId : undefined;
  const nurseryConfig = id ? nurseryConfigs.get(id) : undefined;
  const detector = isTest ? new SimulatedDetector() : modelFor(nurseryConfig?.cribRoi);
  const sampling = !isTest && input.kind === 'rtsp'
    ? liveSampling(detector, nurseryConfig?.gesturesEnabled)
    : undefined;
  const sessionInput = sampling && input.kind === 'rtsp' ? { ...input, previewOnly: sampling.previewOnly } : input;
  const monitoring = id && nurseryConfig && input.kind === 'rtsp' ? new NurseryMonitor({
    config: nurseryConfig, model: baseModelDetector, sampleMs, publish, rtspUrl: input.url,
    onGesture: (event, signal) => handleGesture(id, input.url, event, signal),
    onEvent: (event) => {
      recordSleep(id, event.kind === 'rule' ? 'custom_rule' : 'parent_checkin',
        { timestamp: event.detectedAt, detail: event.message });
      session?.addNurseryEvent(event);
    },
  }) : undefined;
  nursery = monitoring;
  if (input.kind === 'rtsp') activeRtsp = { url: input.url, lifetime: new AbortController() };
  refreshSoundRecommendation(id ?? cameras.selectedId);
  session = new MonitorSession({
    mode, detector, input: sessionInput, config,
    sampleMs: isTest ? 500 : sampling?.effectiveSampleMs ?? sampleMs,
    modelAvailable: ready.modelAvailable,
    modelInput: input.kind,
    mediaUrl: isTest ? '/media/staged-roll.mp4' : input.kind === 'clip' ? '/media/model.mp4' : '/media/live.jpg',
    posterUrl: input.kind === 'clip' && input.path === fixture ? '/media/poster.jpg' : null,
    rollWindows: isTest ? TEST_ROLLS : mode === 'model' ? modelLabels : null,
    ...(id && monitoring && {
      onLiveFrame: (frame, signal) => {
        monitoring.frame(frame, signal);
        handlePoseFrame(frame.jpeg, signal);
      },
      onPositionChange: (position) => recordSleepPosition(id, position),
      alertsPaused: () => monitoring.alertsPaused,
    }),
    onRollEvent: (event) => {
      void alerts.dispatchRollEvent(event).catch(() => undefined);
      if (id) {
        recordSleep(id, 'roll_alert', { timestamp: event.detectedAt, detail: event.message });
        recordSpatialAlert(id, 'roll', event);
      }
    },
    audioRtspUrl: router?.rtspUrl, audioEnabled,
    onAudioLevel: trackSoothingAudio,
    onSoundAlert: (event) => {
      void alerts.dispatchSoundAlert(event).catch(() => undefined);
      if (id) {
        recordSleep(id, 'sound_alert', { timestamp: event.detectedAt, db: event.db, detail: event.classification?.kind });
        recordSpatialAlert(id, 'sound', event);
        const { autoSoothe } = nurseryConfigs.get(id);
        if (autoSoothe.enabled && autoSoothe.durationSeconds > 0 && Date.now() >= autoSootheAfter) {
          void playCameraSound(id, autoSoothe.sound, autoSoothe.durationSeconds, true, event.db).catch(() => undefined);
        }
      }
    },
  }, publish);
  publish();
  return snapshot();
}

function createHomeAssistantBridge() {
  const brokerUrl = process.env.MQTT_BROKER_URL;
  if (!brokerUrl) return undefined;
  try {
    return new HomeAssistantBridge({ brokerUrl, username: process.env.MQTT_USERNAME,
      password: process.env.MQTT_PASSWORD, topicPrefix: process.env.MQTT_TOPIC_PREFIX });
  } catch {
    console.error('Cunea could not configure the Home Assistant bridge.');
  }
}

function syncEventRecorder(view: MonitorSnapshot) {
  if (view.status !== 'online' || !activeCameraId || !router?.running) {
    recorder?.pause();
  } else if (recorder) {
    recorder.resume();
  } else {
    try { recorder = new RingBufferRecorder({ rtspUrl: router.rtspUrl, portableMp4: true }); }
    catch { /* A temporary recording failure must leave live monitoring available. */ }
  }
}

async function refreshClips() {
  recentClips = await clipStore.list();
  publish();
}

function recordSpatialAlert(cameraId: string, kind: 'roll' | 'sound',
  { id, message, detectedAt }: { id: string; message: string; detectedAt: string }) {
  const ring = recorder;
  const now = performance.now();
  if (ring && now - (lastAlertClip.get(kind) ?? -Infinity) >= 30_000) {
    lastAlertClip.set(kind, now);
    void ring.captureEvent({ store: clipStore, cameraId, reason: kind, label: kind === 'roll' ? 'Roll alert' : 'Sound alert' })
      .then(refreshClips).catch(() => undefined);
  }
  spatialEvents.emit({ id, kind: kind + '_alert', nodeId: cameraId,
    room: cameras.profile(cameraId)?.name ?? 'Nursery', dataTier: 'semantic_only',
    summary: message, payload: {}, recordedAt: detectedAt });
  queueAlertPhoto(cameraId, message);
}

function currentCameraPhoto() {
  return session?.snapshot().status === 'online' ? session.liveFrame() : undefined;
}

async function sendWhatsAppPhoto(jpeg: Buffer, cameraId: string, actor: string, caption?: string, signal?: AbortSignal) {
  const result = await whatsapp.sendPhoto({ jpeg, caption, signal });
  airGap.recordExternal(jpeg.length, result.provider);
  recordAudit({ kind: 'whatsapp_photo_sent', actor, cameraId, detail: result.provider });
  return result;
}

function queueAlertPhoto(cameraId: string, caption: string) {
  const { configured, autoAlertPhotos } = whatsapp.getPublicConfig();
  if (!configured || !autoAlertPhotos || !whatsapp.canAutoSend() || cameraId !== activeCameraId) return;
  const jpeg = currentCameraPhoto();
  const signal = activeRtsp?.lifetime.signal;
  if (!jpeg || !signal) return;
  whatsapp.markAutoSent();
  setImmediate(() => {
    if (signal.aborted || !whatsapp.getPublicConfig().autoAlertPhotos) return;
    void sendWhatsAppPhoto(jpeg, cameraId, 'Automatic alert', caption, signal).catch(() => undefined);
  });
}

function recordSleepPosition(cameraId: string, position: Position) {
  lastSleepPosition = position;
  lastSleepPositionAt = Date.now();
  recordSleep(cameraId, 'position', { position });
}

function recordClimate(reading: NurseryClimateReading, cameraId = activeCameraId ?? cameras.selectedId) {
  const result = climate.update(reading);
  if (climate.latest()?.recordedAt === result.recordedAt) climateCameraId = cameraId;
  if (cameraId) recordSleep(cameraId, 'climate', { timestamp: result.recordedAt,
    tempF: result.tempF, humidityPct: result.humidityPct });
  return result;
}

function recordSleep(cameraId: string, kind: SleepLogEntry['kind'],
  fields: Partial<Omit<SleepLogEntry, 'cameraId' | 'kind'>> = {}) {
  void sleepLog.append({ timestamp: new Date().toISOString(), cameraId, kind, ...fields })
    .catch(() => console.error('Cunea could not write a sleep log entry.'));
}

function recordAudit(event: AuditEvent) {
  try { auditLog.record(event); }
  catch { console.error('Cunea could not write an audit entry.'); }
}

function stopNightlight() {
  if (!nightlight) return;
  clearTimeout(nightlight.timer);
  void nightlight.stop().catch(() => undefined);
  nightlight = undefined;
}

async function handleGesture(id: string, rtspUrl: string, event: GestureTriggerEvent, signal: AbortSignal) {
  signal.throwIfAborted();
  recordAudit({ kind: 'gesture_triggered', actor: 'Gesture', detail: event.gesture, cameraId: id });
  recordSleep(id, 'gesture', { detail: event.gesture, timestamp: event.detectedAt });
  switch (event.gesture) {
    case 'open_palm':
      return nursery?.togglePauseAlerts() ? 'Alerts paused' : 'Alerts resumed';
    case 'thumbs_up':
      nursery?.checkIn(event.frameMs);
      return 'Check-in recorded';
    case 'peace': {
      const camera = cameras.profile(id);
      if (!camera) throw new Error('Camera unavailable.');
      const jpeg = await captureLivePhoto(rtspUrl, signal);
      signal.throwIfAborted();
      await photos.save(camera, jpeg, new Date(event.detectedAt));
      recordAudit({ kind: 'photo_taken', actor: 'Gesture', cameraId: id });
      return 'Photo saved';
    }
    case 'shush': {
      const sound = Date.now() < soothingUntil ? 'stop' : nurseryConfigs.get(id).autoSoothe.sound;
      await playCameraSound(id, sound);
      return sound === 'stop' ? 'Soothing sound stopped' : 'Soothing sound playing';
    }
    case 'wave': {
      const camera = cameras.get(id);
      if (!camera) throw new Error('Camera unavailable.');
      const stop = () => camera.controls.setNightlight(false);
      await camera.controls.setNightlight(true);
      if (signal.aborted) {
        await stop();
        signal.throwIfAborted();
      }
      clearTimeout(nightlight?.timer);
      nightlight = { stop, timer: setTimeout(stopNightlight, 120_000).unref() };
      return 'Nightlight on for two minutes';
    }
  }
}

const THINGINO_DEFAULT_CREDENTIALS: StreamCredentials = { username: 'thingino', password: 'thingino' };

async function verifyWithDefaults(
  camera: CameraProfile, credentials: StreamCredentials, allowDefaults: boolean, signal: AbortSignal,
) {
  try {
    return { cameraUrl: await verifyCameraStream(camera, credentials, signal, pins), credentials };
  } catch (error) {
    const isThingino = camera.kind === 'thingino' || camera.stream.path === '/ch0';
    if (allowDefaults && !credentials.username && isThingino && error instanceof ThinginoError && error.status === 401) {
      return {
        cameraUrl: await verifyCameraStream(camera, THINGINO_DEFAULT_CREDENTIALS, signal, pins),
        credentials: THINGINO_DEFAULT_CREDENTIALS,
      };
    }
    throw error;
  }
}

async function connectCamera(
  camera: CameraProfile & { id?: string }, credentials: StreamCredentials, save: () => Promise<CameraDevice>,
  reuseSession = false, allowDefaults = false,
) {
  if (startingCamera) throw new ThinginoError(409, 'A camera feed is already starting.');
  const { id } = camera;
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, shutdown.signal]);
  startingCamera = { id, controller };
  let next: Go2rtc | undefined;
  let nextTlsRelay: typeof tlsRelay;
  try {
    const verified = await verifyWithDefaults(camera, credentials, allowDefaults, signal);
    const { cameraUrl, credentials: activeCredentials } = verified;
    signal.throwIfAborted();
    const address = new URL(cameraUrl).host;
    if (reuseSession && id === activeCameraId && address === activeCameraAddress && session && router?.running) {
      session.retryLive();
      return await save();
    }
    clearPlayback();
    await routerStopped;
    const upstream = new URL(cameraUrl);
    if (upstream.protocol === 'rtsps:') nextTlsRelay = await relayRtspTls(upstream, camera.host, pins);
    const source = nextTlsRelay?.url ?? cameraUrl;
    next = await startGo2rtc({ cameraUrl: source, root, signal, bin: process.env.GO2RTC_BIN, ports: go2rtcPorts });
    signal.throwIfAborted();
    // Direct FFmpeg input puts the URL in its process arguments.
    if (!next && activeCredentials.username) {
      throw new ThinginoError(503, 'The private stream relay is unavailable. Check the go2rtc installation.');
    }
    const device = await save();
    signal.throwIfAborted();
    router = next;
    next = undefined;
    tlsRelay = nextTlsRelay;
    nextTlsRelay = undefined;
    activeCameraId = device.id;
    activeCameraAddress = address;
    startupCamera = undefined;
    start('live', { kind: 'rtsp', url: router?.rtspUrl ?? source, fastProbe: Boolean(router) });
    return device;
  } catch (error) {
    if (signal.aborted) throw new ThinginoError(409, 'Starting the camera feed was canceled.');
    throw error;
  } finally {
    controller.abort();
    nextTlsRelay?.stop();
    await next?.stop();
    startingCamera = undefined;
  }
}

async function watchCamera(id: string | null, value: unknown) {
  const camera = cameras.profile(id ?? cameras.selectedId ?? '');
  if (!camera) throw new ThinginoError(404, 'Select a camera from Camera settings.');
  const { credentials, update } = watchCredentials(value, cameras.credentials(camera.id));
  const allowDefaults = update === undefined && !credentials.username;
  await connectCamera(camera, credentials, () => cameras.activate(camera.id, update), update === undefined, allowDefaults);
  return snapshot();
}

async function addCamera(value: unknown) {
  if (!value || typeof value !== 'object' || !('profile' in value)) return cameras.add(value);
  if (Object.keys(value).some((key) => key !== 'profile' && key !== 'credentials') || !('credentials' in value)) {
    throw new ThinginoError(400, 'Enter a camera profile and login details.');
  }
  const profile = readProfile(value.profile);
  if (cameras.list().some(({ host }) => host === profile.host)) {
    throw new ThinginoError(409, 'This camera is already saved. Select it in Settings to connect.');
  }
  const { credentials, update } = watchCredentials(value.credentials);
  const allowDefaults = update === undefined && !credentials.username;
  return connectCamera(profile, credentials, () => cameras.add(profile, { credentials: update ?? null }), false, allowDefaults);
}

function cameraEndpointChanged(id: string | null) {
  if (startingCamera && startingCamera.id === id) startingCamera.controller.abort();
  if (startupCamera?.id === id) startupCamera = undefined;
  if (activeCameraId === id) {
    clearPlayback();
    publish();
  }
}

const mime: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.mp4': 'video/mp4',
  '.jpg': 'image/jpeg', '.png': 'image/png', '.ico': 'image/x-icon', '.ttf': 'font/ttf',
  '.woff': 'font/woff', '.woff2': 'font/woff2',
};

function respond(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

const cameraMethods: Readonly<Record<string, readonly string[]>> = {
  '/api/camera/discover': ['GET'],
  '/api/camera/devices': ['GET', 'POST'],
  '/api/camera/devices/update': ['POST'],
  '/api/camera/devices/remove': ['POST'],
  '/api/camera/watch': ['POST'],
  '/api/camera/status': ['GET'],
  '/api/camera/pair': ['GET', 'POST'],
  '/api/camera/unpair': ['POST'],
  '/api/camera/auth': ['POST'],
  '/api/camera/logout': ['POST'],
  '/api/camera/network': ['GET', 'POST'],
  '/api/camera/wifi-scan': ['GET'],
  '/api/camera/daynight': ['GET', 'POST'],
  '/api/camera/reboot': ['POST'],
  '/api/camera/controls': ['GET'],
  '/api/camera/controls/privacy': ['POST'],
  '/api/camera/controls/nightlight': ['POST'],
  '/api/camera/controls/status-led': ['POST'],
  '/api/camera/controls/image': ['POST'],
  '/api/camera/controls/zoom': ['POST'],
  '/api/camera/controls/audio': ['POST'],
  '/api/camera/controls/recording': ['POST'],
  '/api/camera/controls/timelapse': ['POST'],
  '/api/camera/controls/motion': ['POST'],
  '/api/camera/controls/sound': ['POST'],
  '/api/camera/soothe': ['POST'],
  '/api/camera/tls': ['GET'],
  '/api/camera/tls/trust': ['POST'],
  '/api/camera/tls/forget': ['POST'],
};

const cameraScans = new Map<boolean, Promise<CameraDiscoveryResult>>();

function discoverNearby(includeOnvif: boolean) {
  const pending = cameraScans.get(includeOnvif);
  if (pending) return pending;
  const previous = Array.from(cameraScans.values()).at(-1);
  const work = (previous?.catch(() => undefined) ?? Promise.resolve()).then(() =>
    discoverCameras({ includeOnvif, existingHosts: cameras.list().map((camera) => camera.host) }),
  ).finally(() => { cameraScans.delete(includeOnvif); });
  cameraScans.set(includeOnvif, work);
  return work;
}

async function readCameraBody(req: IncomingMessage, limit = 8 * 1024): Promise<unknown> {
  if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    throw new ThinginoError(415, 'Expected JSON camera settings.');
  }
  if (Number(req.headers['content-length']) > limit) {
    req.resume();
    throw new ThinginoError(413, 'The request is too large.');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) {
      req.resume();
      throw new ThinginoError(413, 'Camera settings are too large.');
    }
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new ThinginoError(400, 'Expected valid JSON camera settings.'); }
}

function settingValue(body: unknown, name: string) {
  if (!body || typeof body !== 'object' || Object.keys(body).length !== 1 || !Object.hasOwn(body, name)) {
    throw new ThinginoError(400, 'Check the setting name and value.');
  }
  return (body as Record<string, unknown>)[name];
}

function readPairing(body: unknown): (camera: ThinginoClient) => Promise<string> {
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const { mode, ...input } = body as Record<string, unknown>;
    if (mode === 'button' && !Object.keys(input).length) return (camera) => camera.claimButtonPairing();
    if (mode === 'password') {
      const password = settingValue(input, 'password');
      if (typeof password === 'string') return (camera) => camera.pairWithPassword(password);
    }
    if (mode === 'apiKey') {
      const key = settingValue(input, 'apiKey');
      if (!isThinginoApiKey(key)) throw new ThinginoError(400, 'Enter a valid 64-character Thingino API key.');
      return async (camera) => {
        await camera.unlock({ apiKey: key });
        return key;
      };
    }
  }
  throw new ThinginoError(400, 'Choose a camera pairing method and enter its details.');
}

function enabledSetting(body: unknown) {
  const enabled = settingValue(body, 'enabled');
  if (typeof enabled !== 'boolean') throw new ThinginoError(400, 'Choose whether to turn the setting on or off.');
  return enabled;
}

function tlsStatus(host: string): CameraTlsPinStatus {
  const pin = pins.get(host);
  return pin ? { host, pinned: true, sha256: pin.sha256, firstSeenAt: pin.firstSeenAt } : { host, pinned: false };
}

async function trustCameraCertificate(camera: CameraDevice) {
  const port = camera.scheme === 'https' || camera.stream.scheme !== 'rtsps' ? 443 : camera.stream.port;
  const peer = await probeTlsCertificate(camera.host, port, shutdown.signal).catch(() => {
    throw new ThinginoError(502, 'Could not read the camera certificate. Check that its encrypted connection is available.');
  });
  if (!cameras.profile(camera.id)) throw new ThinginoError(409, 'Camera settings changed. Open them again.');
  const verified = await verifyPinnedPeerCertificate(camera.host, peer, pins, { trustOnFirstUse: true });
  if (!verified.valid) throw new ThinginoError(409, verified.error);
  return tlsStatus(camera.host);
}

function availableSounds(): AdaptiveSound[] {
  return ['shush', 'white_noise', 'lullaby', ...voiceClips.map(({ id }): AdaptiveSound => `clip:${id}`)];
}

async function recommendSound(cameraId: string): Promise<AdaptiveSound> {
  const available = availableSounds();
  const recommended = await adaptiveSoother.recommendSound(cameraId, available);
  return available.find((sound) => sound === recommended) ?? 'shush';
}

function refreshSoundRecommendation(cameraId = activeCameraId ?? cameras.selectedId) {
  const version = ++recommendationVersion;
  if (!cameraId) return;
  void recommendSound(cameraId).then((sound) => {
    if (version !== recommendationVersion) return;
    soundRecommendation = { cameraId, sound };
    publish();
  }).catch(() => undefined);
}

function cancelSoothing() {
  soothingRequest++;
  soothingUntil = 0;
  clearTimeout(soothingTrial?.timer);
  soothingTrial = undefined;
}

function finishSoothing(trial: NonNullable<typeof soothingTrial>, settled: boolean) {
  if (soothingTrial !== trial) return;
  clearTimeout(trial.timer);
  soothingTrial = undefined;
  const { cameraId, sound, peakDb, lastDb, lastLevelAt, startedAt, quietSince } = trial;
  if (peakDb === undefined || lastDb === undefined || lastLevelAt === undefined || Date.now() - lastLevelAt > 1_000) return;
  void adaptiveSoother.recordOutcome({
    cameraId, sound, settled, peakDropDb: Math.max(0, peakDb - lastDb),
    ...(settled && quietSince !== undefined && { settleSeconds: (quietSince - startedAt) / 1_000 }),
  }).then(() => refreshSoundRecommendation()).catch(() => console.error('Cunea could not save a soothing outcome.'));
}

function trackSoothingAudio(level: SoundLevel) {
  const now = Date.now();
  activeAudio = { level, at: now };
  if (shieldEnabled) noiseShield.observeDb(level.db, now);
  const trial = soothingTrial;
  if (!trial) return;
  trial.lastLevelAt = now;
  trial.lastDb = level.db;
  if (level.loud) {
    trial.peakDb = Math.max(trial.peakDb ?? -Infinity, level.db);
    trial.quietSince = undefined;
  } else if (trial.peakDb !== undefined) {
    trial.quietSince ??= now;
    if (adaptiveSoother.shouldFadeOut({ quietSinceMs: trial.quietSince, nowMs: now, fadeThresholdMs: 1_500 })) {
      finishSoothing(trial, true);
    }
  }
}

const CURTAIN_SOUNDS = new Set<CurtainSoundKind>(['brown', 'pink', 'rain', 'womb']);
function isCurtainSound(value: unknown): value is CurtainSoundKind {
  return typeof value === 'string' && CURTAIN_SOUNDS.has(value as CurtainSoundKind);
}

async function sootheCamera(id: string | undefined, body: unknown) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some((key) => key !== 'sound' && key !== 'durationSeconds')) {
    throw new ThinginoError(400, 'Choose a soothing sound or stop playback.');
  }
  const { sound, durationSeconds } = body as { sound?: unknown; durationSeconds?: unknown };
  if (sound !== 'stop' && !isSoothingSelection(sound) && !isCurtainSound(sound)) {
    throw new ThinginoError(400, 'Choose a soothing sound or stop playback.');
  }
  if (durationSeconds !== undefined &&
      (typeof durationSeconds !== 'number' || !Number.isInteger(durationSeconds) || durationSeconds < 1 || durationSeconds > 60)) {
    throw new ThinginoError(400, 'Choose a sound duration between 1 and 60 seconds.');
  }
  await playCameraSound(id, sound, durationSeconds);
}

async function playCameraSound(id: string | undefined, selection: SoothingSelection | CurtainSoundKind | 'stop', seconds = 8,
  automatic = false, alertDb?: number) {
  const active = router;
  const online = () => session?.snapshot().status === 'online';
  if (!id || id !== activeCameraId || !active?.running || (selection !== 'stop' && !online())) {
    throw new ThinginoError(409, 'Open the live feed to play a soothing sound.');
  }
  if (selection === 'stop') {
    cancelSoothing();
    await active.setSoothingAudio();
    return;
  }
  if (talkNegotiations || await active.isTalkbackActive?.()) {
    if (!automatic) throw new ThinginoError(409, 'Finish talking before playing a soothing sound.');
    return;
  }
  if (talkNegotiations || active !== router || !online() ||
      (automatic && (Date.now() < Math.max(soothingUntil, autoSootheAfter) || nursery?.alertsPaused))) return;
  const duration = Math.max(1, Math.min(60, Math.round(seconds)));
  cancelSoothing();
  const requestId = soothingRequest;
  soothingUntil = Date.now() + duration * 1_000;
  if (automatic) autoSootheAfter = soothingUntil + 30_000;
  try {
    const sound = selection === 'adaptive' || (automatic && !isCurtainSound(selection) && !availableSounds().includes(selection))
      ? await recommendSound(id) : selection;
    const current = () => requestId === soothingRequest && active === router && !talkNegotiations && online();
    const clipId = sound.startsWith('clip:') ? sound.slice(5) : undefined;
    const pcm = clipId ? await voiceBank.readClipPcm(clipId, { loopToSeconds: duration }).catch(() => {
      throw new ThinginoError(404, 'This voice clip is unavailable.');
    }) : undefined;
    if (!current()) return;
    const startedAt = Date.now();
    const peakDb = alertDb ?? (activeAudio?.level.loud && startedAt - activeAudio.at <= 1_000 ? activeAudio.level.db : undefined);
    const send = (audio: Parameters<Go2rtc['setSoothingAudio']>[0]) => active.setSoothingAudio(audio);
    if (pcm) {
      await send({ pcm, format: 'pcm_s16le', sampleRate: 16000, channels: 1 }).catch(() => {
        throw new ThinginoError(502, 'Thingino could not play the voice clip over the speaker backchannel.');
      });
    } else if (isCurtainSound(sound)) {
      const curtainAudio = buildSoothingCurtain(sound, { durationSeconds: duration });
      await send(curtainAudio).catch(() => {
        throw new ThinginoError(502, 'Thingino could not play the sound curtain over the speaker backchannel.');
      });
    } else if (sound === 'shush' || sound === 'white_noise' || sound === 'lullaby') {
      await playSoothingAudio(sound, send, duration);
    }
    if (!current()) return;
    soothingUntil = Date.now() + duration * 1_000;
    if (automatic) autoSootheAfter = soothingUntil + 30_000;
    if (!isCurtainSound(sound)) {
      const timer = setTimeout(() => finishSoothing(trial, false), duration * 1_000).unref();
      const trial: NonNullable<typeof soothingTrial> = { cameraId: id, sound, startedAt, peakDb, timer };
      soothingTrial = trial;
    }
  } catch (error) {
    if (requestId === soothingRequest) {
      cancelSoothing();
      if (automatic) autoSootheAfter = 0;
    }
    throw error;
  }
}

async function handleCamera(req: IncomingMessage, res: ServerResponse, url: URL) {
  const path = url.pathname;
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const origin = req.headers.origin;
  const site = req.headers['sec-fetch-site'];
  if ((origin !== undefined && origin !== 'http://' + req.headers.host) ||
      (site !== undefined && site !== 'same-origin') ||
      (req.method === 'POST' && !localViewer(req))) {
    return respond(res, 403, { error: 'Open camera settings from the local viewer.' });
  }
  const methods = cameraMethods[path];
  if (!methods) return respond(res, 404, { error: 'Camera endpoint unavailable.' });
  if (!methods.includes(req.method ?? '')) {
    res.setHeader('Allow', methods.join(', '));
    return respond(res, 405, { error: 'Method unavailable.' });
  }
  try {
    if (path === '/api/camera/discover') {
      const includeOnvif = url.searchParams.get('onvif') === '1' || url.searchParams.get('onvif') === 'true';
      return respond(res, 200, await discoverNearby(includeOnvif));
    }
    const id = url.searchParams.get('id');
    if (path === '/api/camera/devices') {
      if (req.method === 'GET') return respond(res, 200, { devices: cameras.list() });
      return respond(res, 201, await addCamera(await readCameraBody(req)));
    }
    if (path === '/api/camera/devices/update') {
      const updated = await cameras.update(id, await readCameraBody(req));
      if (updated.id !== id) cameraEndpointChanged(id);
      return respond(res, 200, updated);
    }
    if (path === '/api/camera/devices/remove') {
      await cameras.remove(id);
      cameraEndpointChanged(id);
      return respond(res, 200, { removed: true });
    }
    if (path === '/api/camera/watch') return respond(res, 201, await watchCamera(id, await readCameraBody(req)));
    if (path === '/api/camera/soothe') {
      await sootheCamera(id ?? activeCameraId, await readCameraBody(req));
      return respond(res, 200, { status: 'ok' });
    }
    const camera = cameras.get(id);
    if (path === '/api/camera/status') {
      return respond(res, 200, camera ? await camera.status() :
        { configured: false, host: null, authenticated: false, authMode: null });
    }
    if (!camera) return respond(res, 503, { error: 'Add a local Thingino camera first.' });
    const deviceId = id ?? cameras.list()[0].id;
    if (path.startsWith('/api/camera/tls')) {
      const device = id === null ? cameras.list()[0] : cameras.profile(id)!;
      if (path === '/api/camera/tls/trust') return respond(res, 200, await trustCameraCertificate(device));
      if (path === '/api/camera/tls/forget') {
        const removed = await pins.unpin(device.host);
        if (removed && device.stream.scheme === 'rtsps') cameraEndpointChanged(device.id);
      }
      return respond(res, 200, tlsStatus(device.host));
    }
    if (path.startsWith('/api/camera/controls')) {
      const controls = camera.controls;
      if (req.method === 'GET') {
        return respond(res, 200, url.searchParams.get('quick') === '1'
          ? await controls.getQuickState()
          : await controls.getNurseryState());
      }
      const body = await readCameraBody(req);
      switch (path) {
        case '/api/camera/controls/privacy': {
          const enabled = enabledSetting(body);
          await controls.setPrivacy(enabled);
          recordAudit({ kind: 'privacy_toggled', actor: 'Local viewer', cameraId: deviceId,
            detail: enabled ? 'Privacy on' : 'Privacy off' });
          break;
        }
        case '/api/camera/controls/nightlight':
          await controls.setNightlight(enabledSetting(body));
          if (deviceId === activeCameraId && nightlight) {
            clearTimeout(nightlight.timer);
            nightlight = undefined;
          }
          break;
        case '/api/camera/controls/status-led': await controls.setStatusLed(enabledSetting(body)); break;
        case '/api/camera/controls/image': await controls.setImage(body as CameraImagePatch); break;
        case '/api/camera/controls/zoom': await controls.setZoom(settingValue(body, 'factor') as number); break;
        case '/api/camera/controls/audio': await controls.setAudio(body as CameraAudioPatch); break;
        case '/api/camera/controls/recording': await controls.setRecording(enabledSetting(body)); break;
        case '/api/camera/controls/timelapse': await controls.setTimelapse(body as CameraTimelapsePatch); break;
        case '/api/camera/controls/motion': await controls.setOnCameraMotion(enabledSetting(body)); break;
        case '/api/camera/controls/sound': await sootheCamera(id ?? cameras.list()[0].id, body); break;
      }
      return respond(res, 200, { status: 'ok' });
    }
    switch (path) {
      case '/api/camera/pair': {
        if (req.method === 'GET') {
          const { supported, active, remainingSec } = await camera.getButtonPairingStatus();
          const status: CameraPairingStatus = {
            paired: cameras.profile(deviceId)?.hasPairedAdmin === true,
            buttonSupported: supported, buttonWindowActive: active, remainingSec,
          };
          return respond(res, 200, status);
        }
        const status = await cameras.pairAdmin(deviceId, readPairing(await readCameraBody(req)));
        recordAudit({ kind: 'camera_paired', actor: 'Local viewer', cameraId: deviceId });
        return respond(res, 200, { paired: true, status });
      }
      case '/api/camera/unpair': {
        const status = await cameras.clearAdminKey(deviceId);
        recordAudit({ kind: 'camera_unpaired', actor: 'Local viewer', cameraId: deviceId });
        return respond(res, 200, { paired: false, status });
      }
      case '/api/camera/auth': {
        const body = await readCameraBody(req);
        return respond(res, 200, await cameras.withAdminCamera(deviceId, (client) => client.unlock(body)));
      }
      case '/api/camera/logout':
        return respond(res, 200, await cameras.withAdminCamera(deviceId, (client) => client.logout()));
      case '/api/camera/network': {
        if (req.method === 'GET') return respond(res, 200, await camera.getNetworkConfig());
        const saved = await camera.updateNetworkConfig(await readCameraBody(req));
        // Report a confirmed save even when the camera drops the connection during apply.
        const rebooting = saved.restart_pending && await camera.reboot().then(() => true, () => false);
        return respond(res, 200, { ...saved, rebooting });
      }
      case '/api/camera/wifi-scan':
        return respond(res, 200, await camera.scanWifi());
      case '/api/camera/daynight':
        return respond(res, 200, req.method === 'GET' ? await camera.getDayNightConfig() :
          await camera.updateDayNightConfig(await readCameraBody(req)));
      case '/api/camera/reboot':
        return respond(res, 200, await camera.reboot());
    }
  } catch (error) {
    if (error instanceof ThinginoError) return respond(res, error.status, { error: error.message });
    return respond(res, 502, { error: 'Thingino could not complete the camera request.' });
  }
}

function isReceiveOnlyOffer(offer: string) {
  const lines = offer.trimEnd().split(/\r?\n/);
  const sections = offer.split(/\r?\nm=/);
  const [session, ...tracks] = sections;
  const direction = /^a=(?:recvonly|sendonly|sendrecv|inactive)(?:$|[: \t])/i;
  return lines[0] === 'v=0' && lines.every((line) => /^[a-z]=[^\r\u0000]*$/.test(line)) &&
    !session.split(/\r?\n/).some((line) => direction.test(line)) &&
    tracks.length >= 1 && tracks.length <= 2 &&
    new Set(tracks.map((track) => track.split(' ', 1)[0])).size === tracks.length &&
    tracks.some((track) => /^(video|audio) [1-9]\d* /.test(track)) &&
    tracks.every((track) => /^(video|audio) \d+ \S+ .+/.test(track) &&
      track.split(/\r?\n/).filter((line) => direction.test(line)).join() === 'a=recvonly');
}

function isTalkOffer(offer: string) {
  const lines = offer.split(/\r?\n/);
  const media = lines.filter((line) => line.startsWith('m='));
  const directions = lines.filter((line) => /^a=(sendonly|sendrecv|recvonly|inactive)(?:$|[: \t])/i.test(line));
  const audio = media[0];
  return lines[0] === 'v=0' && media.length === 1 && /^m=audio [1-9]\d* \S+ .+/.test(audio) &&
    directions.length === 1 && directions[0] === 'a=sendonly' &&
    lines.indexOf(directions[0]) > lines.indexOf(audio) &&
    lines.every((line, index) => /^[a-z]=[^\r\u0000]*$/.test(line) || (index === lines.length - 1 && !line));
}

function sameOrigin(req: IncomingMessage, allowDirectNavigation = false) {
  const origin = req.headers.origin;
  const site = req.headers['sec-fetch-site'];
  return (origin === undefined || origin === 'http://' + req.headers.host) &&
    (site === undefined || site === 'same-origin' || (allowDirectNavigation && site === 'none'));
}

function localViewer(req: IncomingMessage) {
  return sameOrigin(req) && (pairedRequests.has(req) || req.headers['x-cunea-client'] === '1');
}

async function readSnapshotUpload(req: IncomingMessage) {
  if (Number(req.headers['content-length']) > MAX_SNAPSHOT_BYTES) {
    req.resume();
    throw new SnapshotError(413, 'The photo is too large.');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_SNAPSHOT_BYTES) {
      req.resume();
      throw new SnapshotError(413, 'The photo is too large.');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function handleSnapshots(req: IncomingMessage, res: ServerResponse, url: URL) {
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const origin = req.headers.origin;
  const site = req.headers['sec-fetch-site'];
  const write = req.method === 'POST' || req.method === 'DELETE';
  if ((origin !== undefined && origin !== 'http://' + req.headers.host) ||
      (site !== undefined && site !== 'same-origin' && site !== 'none') || (write && !localViewer(req))) {
    return respond(res, 403, { error: 'Open Photos from the local viewer.' });
  }

  const collection = url.pathname === '/api/snapshots';
  const item = /^\/api\/snapshots\/([a-f0-9-]+)(\.jpg)?$/.exec(url.pathname);
  if (!collection && !item) return respond(res, 404, { error: 'Photo not found.' });
  const methods = collection ? ['GET', 'POST'] : item?.[2] ? ['GET', 'HEAD'] : ['DELETE'];
  if (!methods.includes(req.method ?? '')) {
    res.setHeader('Allow', methods.join(', '));
    return respond(res, 405, { error: 'Method unavailable.' });
  }

  try {
    if (req.method === 'DELETE') {
      if (!(await photos.delete(item![1]))) return respond(res, 404, { error: 'Photo not found.' });
      return res.writeHead(204, { 'Cache-Control': 'no-store' }).end();
    }
    if (item) {
      const stored = await photos.read(item[1]);
      if (!stored) return respond(res, 404, { error: 'Photo not found.' });
      const { photo, jpeg } = stored;
      return res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Content-Length': jpeg.length,
        'Content-Disposition': snapshotDisposition(photo, url.searchParams.get('download') === '1'),
        'Cache-Control': 'no-store',
      }).end(req.method === 'HEAD' ? undefined : jpeg);
    }
    if (req.method === 'GET') return respond(res, 200, { snapshots: await photos.list() });

    const capturedAt = new Date();
    const contentType = req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
    let cameraId: unknown;
    if (contentType === 'image/jpeg') {
      cameraId = url.searchParams.get('cameraId') ?? undefined;
    } else if (contentType === 'application/json') {
      const body = await readCameraBody(req);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new SnapshotError(400, 'Expected a camera selection.');
      }
      cameraId = (body as { cameraId?: unknown }).cameraId;
    } else {
      throw new SnapshotError(415, 'Send a JPEG photo or a JSON camera selection.');
    }

    if (cameraId !== undefined && typeof cameraId !== 'string') {
      throw new SnapshotError(400, 'Choose a camera to photograph.');
    }
    const camera = cameras.profile(cameraId ?? activeCameraId ?? '');
    if (!camera) throw new SnapshotError(404, 'Camera not found.');
    const jpeg = contentType === 'image/jpeg' ? await readSnapshotUpload(req) :
      camera.id === activeCameraId ? session?.liveFrame() : undefined;
    if (!jpeg) throw new SnapshotError(409, 'Wait for a live camera frame and try again.');
    const photo = await photos.save(camera, jpeg, capturedAt);
    recordAudit({ kind: 'photo_taken', actor: 'Local viewer', cameraId: camera.id });
    res.setHeader('Location', photo.url);
    return respond(res, 201, photo);
  } catch (error) {
    if (error instanceof SnapshotError || error instanceof ThinginoError) {
      return respond(res, error.status, { error: error.message });
    }
    throw error;
  }
}

async function readWhatsAppCaption(req: IncomingMessage): Promise<string | undefined> {
  if (req.headers['content-length'] === '0' ||
      (req.headers['content-length'] === undefined && req.headers['transfer-encoding'] === undefined)) return;
  const body = await readCameraBody(req);
  const caption = (body as { caption?: unknown } | null)?.caption;
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      (caption !== undefined && (typeof caption !== 'string' || caption.length > 1024))) {
    throw new WhatsAppError(400, 'Send an optional caption of up to 1024 characters.');
  }
  return caption;
}

async function handleWhatsApp(req: IncomingMessage, res: ServerResponse, url: URL, loopback: boolean) {
  const config = url.pathname === '/api/whatsapp/config';
  const live = url.pathname === '/api/whatsapp/send-live';
  const id = /^\/api\/snapshots\/([^/]+)\/whatsapp$/.exec(url.pathname)?.[1];
  if (!config && !live && !id) return respond(res, 404, { error: 'WhatsApp endpoint unavailable.' });
  if (config && req.method === 'GET') {
    if (!sameOrigin(req, true)) return respond(res, 403, { error: 'Open the monitor viewer.' });
    return respond(res, 200, whatsapp.getPublicConfig());
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', config ? 'GET, POST' : 'POST');
    return respond(res, 405, { error: 'Method unavailable.' });
  }
  if (!localViewer(req) || (config && (!loopback || req.headers['x-cunea-client'] !== '1'))) {
    return respond(res, 403, { error: 'Open WhatsApp settings or Photos from the monitor viewer.' });
  }

  try {
    if (config) return respond(res, 200, await whatsapp.update(await readCameraBody(req, 16 * 1024)));
    const caption = await readWhatsAppCaption(req);
    const request = new AbortController();
    const close = () => request.abort();
    res.once('close', close);
    if (res.destroyed) close();
    try {
      const actor = pairedRequests.has(req) ? 'Paired viewer' : 'Local viewer';
      if (live) {
        if (!whatsapp.getPublicConfig().configured) {
          throw new WhatsAppError(400, 'Set up WhatsApp photo sending in Settings.');
        }
        const cameraId = activeCameraId;
        const jpeg = currentCameraPhoto();
        if (!cameraId || !jpeg) throw new WhatsAppError(409, 'Wait for a live camera frame and try again.');
        return respond(res, 200, await sendWhatsAppPhoto(jpeg, cameraId, actor, caption, request.signal));
      }
      const stored = await photos.read(id!);
      if (!stored) return respond(res, 404, { error: 'Photo not found.' });
      return respond(res, 200, await sendWhatsAppPhoto(stored.jpeg, stored.photo.cameraId, actor, caption, request.signal));
    } finally {
      res.off('close', close);
    }
  } catch (error) {
    if (error instanceof WhatsAppError || error instanceof SnapshotError || error instanceof ThinginoError) {
      return respond(res, error.status, { error: error.message });
    }
    throw error;
  }
}

async function proxyLive(req: IncomingMessage, res: ServerResponse, media: keyof typeof liveVideoUrls,
  guest?: { link: GuestLinkAccess; token: string }) {
  const isSdp = media !== 'mp4';
  if (req.method !== (isSdp ? 'POST' : 'GET')) {
    return respond(res, 405, { error: 'Method unavailable.' });
  }
  if (!localViewer(req)) {
    return respond(res, 403, { error: 'Open the live feed from the local viewer.' });
  }
  const active = router;

  const request = new AbortController();
  let reservingTalk = false;
  const abort = () => request.abort();
  liveRequests.add(request);
  res.once('close', abort);
  const stopUpload = () => { if (!req.complete) req.destroy(); };
  request.signal.addEventListener('abort', stopUpload, { once: true });
  const timeout = setTimeout(abort, isSdp ? 8_000 : 12_000);
  try {
    let offer: string | undefined;
    if (isSdp) {
      if (req.headers['content-type'] !== 'application/sdp') {
        return respond(res, 415, { error: 'Expected an SDP offer.' });
      }
      let size = 0;
      const chunks: Buffer[] = [];
      for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > 64 * 1024) {
          req.resume();
          return respond(res, 413, { error: 'The SDP offer is too large.' });
        }
        chunks.push(chunk);
      }
      offer = Buffer.concat(chunks).toString('utf8');
      if (media === 'talk' ? !isTalkOffer(offer) : !isReceiveOnlyOffer(offer)) {
        return respond(res, 400, { error: media === 'talk' ? 'Expected a send-only audio SDP offer.' :
          'Expected a receive-only SDP offer.' });
      }
    }
    if (guest && (!guestLinks.verify(guest.token) || activeCameraId !== guest.link.cameraId)) {
      return respond(res, 403, { error: 'This guest camera is unavailable.' });
    }
    if (active !== router || !active?.running || !canStream(snapshot())) {
      return respond(res, 503, { error: 'The live feed is unavailable.' });
    }
    if (media === 'talk') {
      reservingTalk = true;
      talkNegotiations++;
      const hadSoothing = soothingUntil > Date.now();
      cancelSoothing();
      if (hadSoothing) await active.setSoothingAudio();
    }
    const guestSignal = guest && guestMediaSignal(guest.link);
    const signal = guestSignal ? AbortSignal.any([request.signal, guestSignal]) : request.signal;
    // A guest browser initiates ICE against the relay's loopback candidate.
    // Ignore guest-supplied candidate destinations so signaling cannot make the relay probe the network.
    if (guest || pairedRequests.has(req)) offer = offer?.replace(/^a=candidate:[^\r\n]*\r?\n?/gm, '');
    const upstream = await active.request(media, signal, offer, guestSignal);
    const contentType = upstream.headers.get('content-type') ?? '';
    const validType = isSdp ? contentType === 'application/sdp' :
      /^video\/mp4(?:;\s*codecs="[a-zA-Z0-9., ]+")?$/.test(contentType);
    if (!upstream.ok || !upstream.body || !validType) {
      await upstream.body?.cancel();
      return respond(res, 502, { error: 'The live feed is unavailable.' });
    }

    const headers = {
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
    };
    if (isSdp) {
      const answer = await upstream.text();
      signal.throwIfAborted();
      res.writeHead(upstream.status, headers).end(answer);
    } else {
      clearTimeout(timeout);
      res.writeHead(200, headers).flushHeaders();
      await pipeline(Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]), res,
        { signal: request.signal });
    }
  } catch {
    if (res.headersSent) res.destroy();
    else if (!res.destroyed) respond(res, 502, { error: 'The live feed is unavailable.' });
  } finally {
    clearTimeout(timeout);
    request.signal.removeEventListener('abort', stopUpload);
    res.off('close', abort);
    liveRequests.delete(request);
    if (reservingTalk) talkNegotiations--;
  }
}

async function sendFile(req: IncomingMessage, res: ServerResponse, path: string) {
  const file = await stat(path).catch(() => null);
  if (!file?.isFile()) return respond(res, 404, { error: 'File unavailable.' });
  const headers: Record<string, string | number> = {
    'Content-Type': mime[extname(path)] ?? 'application/octet-stream',
    'Content-Length': file.size,
    'Accept-Ranges': 'bytes',
  };
  if (path === modelClip && modelClip !== fixture) headers['Cache-Control'] = 'no-store';
  let start = 0;
  let end = file.size - 1;
  if (req.headers.range) {
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
    if (range?.[1]) {
      start = Number(range[1]);
      if (range[2]) end = Math.min(end, Number(range[2]));
    } else if (range?.[2]) {
      start = Math.max(0, file.size - Number(range[2]));
    }
    if (!range || (!range[1] && !range[2]) || start > end || !Number.isSafeInteger(start)) {
      res.writeHead(416, { 'Content-Range': 'bytes */' + file.size }).end();
      return;
    }
    headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + file.size;
    headers['Content-Length'] = end - start + 1;
  }
  res.writeHead(req.headers.range ? 206 : 200, headers);
  if (req.method === 'HEAD' || file.size === 0) return res.end();
  const stream = createReadStream(path, { start, end });
  stream.once('error', () => res.destroy());
  res.once('close', () => stream.destroy());
  stream.pipe(res);
}


const nurseryRoutes: Record<string, readonly string[]> = {
  '/api/nursery/config': ['GET', 'POST'],
  '/api/nursery/sleep': ['GET'],
  '/api/nursery/sleep-coach': ['GET'],
  '/api/nursery/dossier': ['GET'],
  '/api/nursery/climate': ['GET', 'POST'],
  '/api/nursery/audit': ['GET'],
  '/api/nursery/gestures': ['GET'],
  '/api/nursery/safe-sleep': ['POST'],
  '/api/nursery/pause': ['POST'],
  '/api/nursery/voice-clips': ['GET', 'POST'],
  '/api/nursery/shield': ['GET', 'POST'],
  '/api/nursery/timelapse': ['GET'],
  '/api/nursery/timelapse/capture': ['POST'],
  '/api/nursery/timelapse/export': ['POST'],
  '/api/nursery/timelapse/video': ['GET', 'HEAD'],
  '/api/nursery/morning-reel': ['POST'],
  '/api/nursery/morning-reel/video': ['GET', 'HEAD'],
  '/api/nursery/ask': ['POST'],
  '/api/nursery/pose': ['GET', 'POST'],
  '/api/guests': ['GET', 'POST'],
  '/api/guests/revoke': ['POST'],
};

async function readOptionalJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (req.headers['content-length'] === '0' ||
      (req.headers['content-length'] === undefined && req.headers['transfer-encoding'] === undefined)) {
    return {};
  }
  const body = await readCameraBody(req);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ThinginoError(400, 'Expected a JSON object.');
  }
  return body as Record<string, unknown>;
}

async function buildSpatialQaContext(requestedCameraId?: string): Promise<SpatialQaContext> {
  const cameraId = requestedCameraId ?? activeCameraId ?? cameras.selectedId;
  const camera = cameraId ? cameras.profile(cameraId) : undefined;
  const [sleepEntries, clips] = await Promise.all([
    cameraId ? sleepLog.read(cameraId) : Promise.resolve([]),
    cameraId ? clipStore.list(cameraId) : clipStore.list(),
  ]);
  const now = Date.now();
  return {
    cameraName: camera?.name ?? 'Nursery',
    sleepEntries,
    sleepCoach: coachReport(sleepEntries, now),
    clips,
    auditEntries: auditLog.recent(200),
    climate: !cameraId || climateCameraId === cameraId || climateCameraId === undefined ? climate.latest() : null,
    nodes: nodes.listNodes(),
    now,
  };
}

function selectedNurseryCamera(url: URL) {
  const id = url.searchParams.get('id') ?? activeCameraId ?? cameras.selectedId;
  if (!id || !cameras.profile(id)) throw new ThinginoError(404, 'Choose a saved camera.');
  return id;
}

function ecosystemCamera(url: URL, fallback = activeCameraId ?? cameras.selectedId) {
  const id = url.searchParams.get('cameraId') ?? fallback;
  const camera = id ? cameras.profile(id) : undefined;
  if (id !== undefined && !camera) throw new ThinginoError(404, 'Choose a saved camera.');
  return camera;
}

function coachReport(entries: readonly SleepLogEntry[], now = Date.now(), babyAgeMonths?: number, days = 7) {
  const cutoff = now - days * 24 * 3_600_000;
  return analyzeSleepCoach(entries.filter(({ timestamp }) => Date.parse(timestamp) >= cutoff), { now, babyAgeMonths });
}

async function handleSleepCoach(res: ServerResponse, url: URL) {
  const camera = ecosystemCamera(url);
  const age = url.searchParams.get('babyAgeMonths');
  const babyAgeMonths = age === null ? undefined : Number(age);
  if (babyAgeMonths !== undefined && (!age?.trim() || !Number.isFinite(babyAgeMonths) || babyAgeMonths < 0)) {
    throw new ThinginoError(400, 'Enter an age in months.');
  }
  res.setHeader('Cache-Control', 'no-store');
  return respond(res, 200, coachReport(camera ? await sleepLog.read(camera.id) : [], Date.now(), babyAgeMonths));
}

async function handleDossier(res: ServerResponse, url: URL) {
  const camera = ecosystemCamera(url);
  if (!camera) throw new ThinginoError(404, 'Choose a saved camera.');
  const windowHours = Number(url.searchParams.get('hours') ?? 48);
  const format = url.searchParams.get('format') ?? 'json';
  if (!Number.isFinite(windowHours) || windowHours <= 0 || windowHours > 336) {
    throw new ThinginoError(400, 'Choose a dossier window up to 14 days.');
  }
  if (format !== 'html' && format !== 'json') throw new ThinginoError(400, 'Choose HTML or JSON.');
  const [sleepEntries, clips] = await Promise.all([sleepLog.read(camera.id), clipStore.list(camera.id)]);
  const now = Date.now();
  const dossier = buildPediatricDossier({
    cameraName: camera.name, windowHours, generatedAt: now, sleepEntries, clips,
    sleepCoach: coachReport(sleepEntries, now, undefined, Math.max(7, windowHours / 24)),
    climate: climateCameraId === camera.id ? climate.latest() ?? undefined : undefined,
    breathing: activeCameraId === camera.id ? nursery?.breathing : undefined,
  });
  res.setHeader('Cache-Control', 'no-store');
  if (format === 'html') {
    return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" }).end(dossier.html);
  }
  return respond(res, 200, dossier);
}

async function safeSleep(req: IncomingMessage, res: ServerResponse, url: URL) {
  const cameraId = activeCameraId;
  const source = activeRtsp;
  const offline = () => new ThinginoError(409, 'Open the live camera before checking the crib.');
  const isOnline = () => source === activeRtsp && session?.snapshot().status === 'online';
  if (!cameraId || !source || !isOnline() || (url.searchParams.has('id') && url.searchParams.get('id') !== cameraId)) {
    throw offline();
  }
  const request = new AbortController();
  const close = () => request.abort();
  res.once('close', close);
  const signal = AbortSignal.any([request.signal, source.lifetime.signal]);
  try {
    const jpeg = await captureLivePhoto(source.url, signal).catch(() => { throw offline(); });
    if (!isOnline()) throw offline();
    const { cribRoi } = nurseryConfigs.get(cameraId);
    const mlx = baseModelDetector instanceof MlxVlmDetector ? baseModelDetector : undefined;
    const result = await runSafeSleepCheck({
      jpeg, baseUrl: process.env.VLM_MODEL ? vlmBaseUrl : '', model: process.env.VLM_MODEL ?? '',
      apiKey: process.env.VLM_API_KEY, ...vlmOptions, cribRoi, signal,
      requestVision: mlx && ((prompt, requestSignal) => mlx.ask({ jpeg, frameMs: 0 }, prompt, requestSignal)),
    });
    if (signal.aborted || !isOnline()) throw offline();
    const previous = lastSafeSleep.get(cameraId);
    if (!previous || result.checkedAt >= previous.checkedAt) lastSafeSleep.set(cameraId, result);
    recordAudit({ kind: 'safe_sleep_checked', actor: pairedRequests.has(req) ? 'Paired viewer' : 'Local viewer',
      cameraId, detail: result.status });
    publish();
    return respond(res, 200, result);
  } finally {
    res.off('close', close);
  }
}

const MAX_VOICE_BYTES = 2 * 1024 * 1024;
const MAX_VOICE_BASE64 = Math.ceil(MAX_VOICE_BYTES / 3) * 4;

async function saveVoiceClip(req: IncomingMessage) {
  const body = await readCameraBody(req, MAX_VOICE_BASE64 + 1024);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ThinginoError(400, 'Enter a voice clip.');
  const { label, audioBase64, mimeType } = body as Record<string, unknown>;
  if (typeof label !== 'string' || typeof mimeType !== 'string' || !/^audio\/[\w.+-]+(?:;[^\r\n]*)?$/i.test(mimeType) ||
      mimeType.length > 128 || typeof audioBase64 !== 'string') {
    throw new ThinginoError(400, 'Enter a label, audio recording, and audio format.');
  }
  if (audioBase64.length > MAX_VOICE_BASE64) throw new ThinginoError(413, 'Upload audio up to 2 MiB.');
  if (!audioBase64.length || audioBase64.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(audioBase64)) {
    throw new ThinginoError(400, 'Expected a base64 audio recording.');
  }
  const audioBuffer = Buffer.from(audioBase64, 'base64');
  if (audioBuffer.length > MAX_VOICE_BYTES) throw new ThinginoError(413, 'Upload audio up to 2 MiB.');
  if (audioBuffer.toString('base64').replace(/=+$/, '') !== audioBase64.replace(/=+$/, '')) {
    throw new ThinginoError(400, 'Expected a base64 audio recording.');
  }
  return voiceBank.saveClip({ label, audioBuffer, mimeType });
}

async function publishVoiceBank() {
  voiceClips = await voiceBank.listClips();
  refreshSoundRecommendation();
  publish();
}

async function handleNursery(req: IncomingMessage, res: ServerResponse, url: URL) {
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const write = req.method === 'POST' || req.method === 'DELETE';
  const allowDirect = (req.method === 'GET' || req.method === 'HEAD') && (
    url.pathname === '/api/nursery/dossier' ||
    url.pathname === '/api/nursery/timelapse/video' ||
    url.pathname === '/api/nursery/morning-reel/video'
  );
  if (!sameOrigin(req, allowDirect) || (write && !localViewer(req))) {
    return respond(res, 403, { error: 'Open nursery settings from the local viewer.' });
  }
  const clipId = /^\/api\/nursery\/voice-clips\/([a-f0-9-]{8,64})$/.exec(url.pathname)?.[1];
  const methods = clipId ? ['DELETE'] : Object.hasOwn(nurseryRoutes, url.pathname) ? nurseryRoutes[url.pathname] : undefined;
  if (!methods) return respond(res, 404, { error: 'Nursery endpoint unavailable.' });
  if (!methods.includes(req.method ?? '')) {
    res.setHeader('Allow', methods.join(', '));
    return respond(res, 405, { error: 'Method unavailable.' });
  }
  try {
    const actor = pairedRequests.has(req) ? 'Paired viewer' : 'Local viewer';
    if (clipId) {
      if (!await voiceBank.deleteClip(clipId)) return respond(res, 404, { error: 'Voice clip not found.' });
      recordAudit({ kind: 'voice_clip_deleted', actor, detail: clipId, cameraId: activeCameraId });
      await publishVoiceBank();
      return respond(res, 200, { deleted: true });
    }
    switch (url.pathname) {
      case '/api/nursery/safe-sleep':
        return await safeSleep(req, res, url);
      case '/api/nursery/pause': {
        const body = await readCameraBody(req).catch(() => ({}));
        const minutes = body && typeof body === 'object' && typeof (body as { minutes?: unknown }).minutes === 'number'
          ? (body as { minutes: number }).minutes : 15;
        if (!Number.isFinite(minutes) || minutes < 1 || minutes > 180) {
          throw new ThinginoError(400, 'Choose a pause duration from 1 to 180 minutes.');
        }
        nursery?.pauseAlerts(minutes);
        publish();
        return respond(res, 200, { pausedMinutes: minutes, parentPausedUntil: snapshot().nursery?.parentPausedUntil ?? null });
      }
      case '/api/nursery/voice-clips': {
        if (write) {
          const clip = await saveVoiceClip(req);
          recordAudit({ kind: 'voice_clip_saved', actor, detail: clip.id, cameraId: activeCameraId });
          await publishVoiceBank();
          return respond(res, 201, { clip });
        }
        const id = url.searchParams.has('id') ? selectedNurseryCamera(url) : activeCameraId ?? cameras.selectedId;
        const [stats, recommendedSound] = id ? await Promise.all([adaptiveSoother.getStats(id), recommendSound(id)]) : [{}, undefined];
        return respond(res, 200, { clips: voiceClips, stats, recommendedSound: recommendedSound ?? null });
      }
      case '/api/nursery/config': {
        const id = selectedNurseryCamera(url);
        if (!write) return respond(res, 200, nurseryConfigs.get(id));
        const body = await readCameraBody(req);
        const config = await nurseryConfigs.update(id, body);
        if (activeCameraId === id) {
          const detector = modelFor(config.cribRoi);
          if (nursery?.setConfig(config)) session?.setDetector(detector);
          const { previewOnly, effectiveSampleMs } = liveSampling(detector, config.gesturesEnabled);
          session?.setSampling(effectiveSampleMs, previewOnly);
          publish();
        }
        return respond(res, 200, config);
      }
      case '/api/nursery/sleep': {
        const cameraId = selectedNurseryCamera(url);
        const hours = Number(url.searchParams.get('hours') ?? 12);
        if (!Number.isFinite(hours) || hours <= 0 || hours > 336) throw new ThinginoError(400, 'Choose a sleep window up to 14 days.');
        const entries = await sleepLog.read(cameraId);
        const end = Date.now();
        return respond(res, 200, summarizeSleep(entries, end - hours * 3_600_000, end));
      }
      case '/api/nursery/sleep-coach':
        return await handleSleepCoach(res, url);
      case '/api/nursery/dossier':
        return await handleDossier(res, url);
      case '/api/nursery/climate': {
        if (!write) return respond(res, 200, climate.latest());
        const body = await readCameraBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new TypeError('Enter a climate reading.');
        const reading = body as NurseryClimateReading;
        const { source, recordedAt } = reading;
        if ((source !== undefined && (typeof source !== 'string' || source.length > 128 || /\p{Cc}/u.test(source))) ||
            (recordedAt !== undefined && (typeof recordedAt !== 'string' || Date.parse(recordedAt) > Date.now() + 60_000))) {
          throw new TypeError('Check the climate reading source and time.');
        }
        const cameraId = url.searchParams.has('id') ? selectedNurseryCamera(url) : activeCameraId ?? cameras.selectedId;
        const result = recordClimate(reading, cameraId);
        publish();
        return respond(res, 200, result);
      }
      case '/api/nursery/audit': {
        const limit = Number(url.searchParams.get('limit') ?? 50);
        if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new ThinginoError(400, 'Choose between 1 and 500 entries.');
        return respond(res, 200, { entries: auditLog.recent(limit) });
      }
      case '/api/nursery/gestures':
        return respond(res, 200, { available: process.platform === 'darwin', catalog: GESTURE_CATALOG });
      case '/api/nursery/shield': {
        if (!write) return respond(res, 200, shieldStatus());
        const enabled = enabledSetting(await readCameraBody(req));
        shieldEnabled = enabled;
        if (enabled) {
          noiseShield.reset({ preserveCooldown: true });
          noiseShield.resume();
        } else {
          noiseShield.pause();
        }
        publish();
        return respond(res, 200, shieldStatus());
      }
      case '/api/nursery/timelapse': {
        const requested = url.searchParams.get('cameraId') ?? url.searchParams.get('id');
        const cameraId = requested ?? activeCameraId ?? cameras.selectedId;
        if (requested && !cameras.profile(requested)) throw new ThinginoError(404, 'Choose a saved camera.');
        if (!cameraId || !cameras.profile(cameraId)) {
          return respond(res, 200, { cameraId: null, totalDays: 0, firstDate: null, lastDate: null, days: [] });
        }
        return respond(res, 200, await timelapseStore.listDays(cameraId));
      }
      case '/api/nursery/timelapse/capture': {
        const body = await readOptionalJsonBody(req);
        const requested = typeof body.cameraId === 'string'
          ? body.cameraId
          : (url.searchParams.get('cameraId') ?? url.searchParams.get('id'));
        const cameraId = requested ?? activeCameraId ?? cameras.selectedId;
        if (!cameraId || !cameras.profile(cameraId)) throw new ThinginoError(404, 'Choose a saved camera.');
        let jpeg = cameraId === activeCameraId ? session?.liveFrame() : undefined;
        if (!jpeg && cameraId === activeCameraId && activeRtsp) {
          jpeg = await captureLivePhoto(activeRtsp.url, activeRtsp.lifetime.signal).catch(() => undefined);
        }
        if (!jpeg) throw new ThinginoError(409, 'Wait for a live camera frame and try again.');
        const saved = await timelapseStore.recordDailyFrame(cameraId, jpeg, { force: true });
        return respond(res, 201, saved);
      }
      case '/api/nursery/timelapse/export': {
        const body = await readOptionalJsonBody(req);
        const requested = typeof body.cameraId === 'string'
          ? body.cameraId
          : (url.searchParams.get('cameraId') ?? url.searchParams.get('id'));
        const cameraId = requested ?? activeCameraId ?? cameras.selectedId;
        if (!cameraId || !cameras.profile(cameraId)) throw new ThinginoError(404, 'Choose a saved camera.');
        const fps = body.fps;
        if (fps !== undefined && (typeof fps !== 'number' || !Number.isFinite(fps) || fps < 0.5 || fps > 60)) {
          throw new ThinginoError(400, 'Choose a timelapse frame rate between 0.5 and 60 fps.');
        }
        try {
          const exported = await timelapseStore.exportTimelapseMp4(cameraId, fps !== undefined ? { fps } : {});
          lastTimelapsePaths.set(cameraId, exported.path);
          return respond(res, 200, {
            ...exported,
            url: '/api/nursery/timelapse/video?cameraId=' + encodeURIComponent(cameraId),
          });
        } catch (error) {
          if (error instanceof Error && /^No (?:daily timelapse|readable JPEG) frames/.test(error.message)) {
            throw new ThinginoError(409, error.message);
          }
          throw error;
        }
      }
      case '/api/nursery/timelapse/video': {
        const requested = url.searchParams.get('cameraId') ?? url.searchParams.get('id');
        const cameraId = requested ?? activeCameraId ?? cameras.selectedId;
        if (!cameraId || !cameras.profile(cameraId)) {
          return respond(res, 404, { error: 'Timelapse video unavailable.' });
        }
        const videoPath = lastTimelapsePaths.get(cameraId) ??
          resolve(nurseryDirectory, 'timelapse', sanitizeCameraId(cameraId), 'timelapse.mp4');
        if (url.searchParams.get('download') === '1') {
          res.setHeader('Content-Disposition', 'attachment; filename="timelapse.mp4"');
        }
        return await sendFile(req, res, videoPath);
      }
      case '/api/nursery/morning-reel': {
        const body = await readOptionalJsonBody(req);
        const { cameraId, windowHours, maxClips, maxDurationSeconds } = body;
        if (cameraId !== undefined && (typeof cameraId !== 'string' || !cameras.profile(cameraId))) {
          throw new ThinginoError(404, 'Choose a saved camera.');
        }
        if (windowHours !== undefined && (typeof windowHours !== 'number' || !Number.isFinite(windowHours) || windowHours <= 0 || windowHours > 168)) {
          throw new ThinginoError(400, 'Choose a morning reel window up to 168 hours.');
        }
        if (maxClips !== undefined && (typeof maxClips !== 'number' || !Number.isInteger(maxClips) || maxClips < 1 || maxClips > 20)) {
          throw new ThinginoError(400, 'Choose between 1 and 20 highlight clips.');
        }
        if (maxDurationSeconds !== undefined && (typeof maxDurationSeconds !== 'number' || !Number.isFinite(maxDurationSeconds) || maxDurationSeconds <= 0 || maxDurationSeconds > 180)) {
          throw new ThinginoError(400, 'Choose a highlight reel duration up to 180 seconds.');
        }
        const clips = await clipStore.list(cameraId);
        try {
          const reel = await buildMorningHighlightReel(clips, {
            outPath: morningReelPath,
            resolveClipPath: async (clip) => (await clipStore.readClip(clip.id))?.path ?? null,
            ...(windowHours !== undefined && { windowHours }),
            ...(maxClips !== undefined && { maxClips }),
            ...(maxDurationSeconds !== undefined && { maxDurationSeconds }),
          });
          return respond(res, 200, { ...reel, url: '/api/nursery/morning-reel/video' });
        } catch (error) {
          if (error instanceof Error && error.message.startsWith('No eligible clips')) {
            throw new ThinginoError(409, error.message);
          }
          throw error;
        }
      }
      case '/api/nursery/morning-reel/video': {
        if (url.searchParams.get('download') === '1') {
          res.setHeader('Content-Disposition', 'attachment; filename="morning-highlight.mp4"');
        }
        return await sendFile(req, res, morningReelPath);
      }
      case '/api/nursery/ask': {
        const body = await readCameraBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new ThinginoError(400, 'Enter a question about the nursery.');
        }
        const { question, cameraId } = body as { question?: unknown; cameraId?: unknown };
        if (typeof question !== 'string' || !question.trim() || question.length > 500) {
          throw new ThinginoError(400, 'Enter a nursery question up to 500 characters.');
        }
        if (cameraId !== undefined && (typeof cameraId !== 'string' || !cameras.profile(cameraId))) {
          throw new ThinginoError(404, 'Choose a saved camera.');
        }
        const qaContext = await buildSpatialQaContext(cameraId);
        return respond(res, 200, answerNurseryQuestion(question, qaContext));
      }
      case '/api/nursery/pose': {
        if (!write) return respond(res, 200, poseStatus());
        const enabled = enabledSetting(await readCameraBody(req));
        poseEnabled = enabled;
        centerStage.setEnabled(enabled);
        if (enabled) {
          await poseRuntime.start();
        } else {
          posePhysics.reset();
          centerStage.reset();
          lastPoseObservation = null;
          lastPoseFrameAt = 0;
        }
        if (activeCameraId) {
          const cfg = nurseryConfigs.get(activeCameraId);
          const detector = modelFor(cfg.cribRoi);
          const { previewOnly, effectiveSampleMs } = liveSampling(detector, cfg.gesturesEnabled);
          session?.setSampling(effectiveSampleMs, previewOnly);
        }
        publish();
        return respond(res, 200, poseStatus());
      }
      case '/api/guests': {
        if (!write) return respond(res, 200, { links: guestLinks.list() });
        const body = await readCameraBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new TypeError('Enter guest link details.');
        const { label, cameraId, ttlMinutes } = body as { label: string; cameraId: string; ttlMinutes: number };
        if (typeof cameraId !== 'string' || !cameras.profile(cameraId)) throw new ThinginoError(404, 'Choose a saved camera.');
        const { token, ...created } = guestLinks.create({ label, cameraId, ttlMinutes });
        recordAudit({ kind: 'guest_link_created', actor: 'Local viewer', detail: created.label, cameraId });
        return respond(res, 201, { link: { ...created, activeViewers: 0 }, guestUrl: url.origin + '/guest/' + token });
      }
      case '/api/guests/revoke': {
        const link = guestLinks.list().find(({ id }) => id === url.searchParams.get('id'));
        if (!link || !guestLinks.revoke(link.id)) throw new ThinginoError(404, 'Guest link unavailable.');
        recordAudit({ kind: 'guest_link_revoked', actor: 'Local viewer', detail: link.label, cameraId: link.cameraId });
        publish();
        return respond(res, 200, { revoked: true });
      }
    }
  } catch (error) {
    if (error instanceof ThinginoError) return respond(res, error.status, { error: error.message });
    if ((error as NodeJS.ErrnoException).code) throw error;
    return respond(res, 400, { error: error instanceof Error ? error.message : 'Check the nursery settings.' });
  }
}

function privateResponse(res: ServerResponse) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

async function handlePrivacy(req: IncomingMessage, res: ServerResponse, url: URL) {
  privateResponse(res);
  const write = req.method === 'POST';
  if (!sameOrigin(req) || (write && !localViewer(req))) {
    return respond(res, 403, { error: 'Open privacy settings from the local viewer.' });
  }
  try {
    if (url.pathname === '/api/privacy/posture') {
      if (req.method !== 'GET') {
        res.setHeader('Allow', 'GET');
        return respond(res, 405, { error: 'Method unavailable.' });
      }
      return respond(res, 200, airGap.getPosture());
    }
    if (url.pathname === '/api/privacy/tally') {
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return respond(res, 405, { error: 'Method unavailable.' });
      }
      const enabled = enabledSetting(await readCameraBody(req));
      tallyLight.setEnabled(enabled);
      return respond(res, 200, airGap.getPosture());
    }
    return respond(res, 404, { error: 'Privacy endpoint unavailable.' });
  } catch (error) {
    if (error instanceof ThinginoError) return respond(res, error.status, { error: error.message });
    throw error;
  }
}

async function handleClips(req: IncomingMessage, res: ServerResponse, url: URL) {
  privateResponse(res);
  if (!sameOrigin(req, req.method === 'GET' || req.method === 'HEAD')) {
    return respond(res, 403, { error: 'Open clips from the local viewer.' });
  }
  const path = url.pathname;
  const item = /^\/api\/clips\/([a-f0-9-]{8,64})(?:\/(video|milestone))?$/.exec(path);
  try {
    if (path === '/api/clips' && req.method === 'GET') {
      return respond(res, 200, { clips: await clipStore.list(url.searchParams.get('cameraId') ?? undefined) });
    }
    if (path === '/api/clips/capture' && req.method === 'POST') {
      const cameraId = activeCameraId;
      if (!cameraId || !recorder || !router?.running || session?.snapshot().status !== 'online') {
        return respond(res, 409, { error: 'Start a live camera to save a clip.' });
      }
      if (manualCapture) return respond(res, 409, { error: 'A clip is already being saved.' });
      manualCapture = recorder.captureEvent({ store: clipStore, cameraId, reason: 'manual', label: 'Saved clip', postRollMs: 0 });
      try {
        const clip = await manualCapture;
        await refreshClips();
        return respond(res, 201, { clip });
      } catch (error) {
        if (error instanceof Error && (error.name === 'AbortError' ||
            /^(Event recording is inactive|No recent completed video segments)/.test(error.message))) {
          return respond(res, 409, { error: 'Clip recording is warming up or the camera feed was interrupted.' });
        }
        throw error;
      } finally { manualCapture = undefined; }
    }
    if (item) {
      const [, id, operation] = item;
      if (operation === 'video' && (req.method === 'GET' || req.method === 'HEAD')) {
        const clip = await clipStore.readClip(id);
        if (!clip) return respond(res, 404, { error: 'Clip not found.' });
        if (url.searchParams.get('download') === '1') res.setHeader('Content-Disposition', 'attachment; filename="clip-' + id + '.mp4"');
        return await sendFile(req, res, clip.path);
      }
      if (operation === 'milestone' && req.method === 'POST') {
        const milestone = settingValue(await readCameraBody(req), 'milestone');
        if (typeof milestone !== 'boolean') throw new ThinginoError(400, 'Choose whether to pin this clip.');
        if (!await clipStore.setMilestone(id, milestone)) return respond(res, 404, { error: 'Clip not found.' });
        await refreshClips();
        return respond(res, 200, { milestone });
      }
      if (!operation && req.method === 'DELETE') {
        if (!await clipStore.delete(id)) return respond(res, 404, { error: 'Clip not found.' });
        await refreshClips();
        return respond(res, 200, { deleted: true });
      }
    }
  } catch (error) {
    if (error instanceof ThinginoError) return respond(res, error.status, { error: error.message });
    throw error;
  }
  if (!item && path !== '/api/clips' && path !== '/api/clips/capture') return respond(res, 404, { error: 'Clip not found.' });
  return respond(res, 405, { error: 'Method unavailable.' });
}

function loadAutomationRules(): AutomationRuleSummary[] {
  const saved = readPrivateRegistry(automationPath);
  if (saved === undefined) return [];
  const { version, rules } = saved as { version?: unknown; rules?: unknown };
  if (version !== 1 || !Array.isArray(rules)) throw new Error('Cunea could not read saved automations.');
  return rules.map((rule) => {
    if (typeof rule?.id !== 'string' || !/^[a-f0-9-]{36}$/.test(rule.id)) throw new Error('Invalid saved automation.');
    return readAutomationRule(rule, rule.id);
  });
}

function saveAutomationRules(rules: AutomationRuleSummary[]) {
  writePrivateRegistry(automationPath, { version: 1, rules });
  automations.setRules(rules);
  automationRules = rules;
}

const mcpContext: SpatialMcpContext = {
  getHomeState: () => {
    const view = snapshot();
    const activeCamera = view.liveCamera && { ...view.liveCamera, status: view.status, active: true, online: view.status === 'online' };
    const roomClimate = climate.latest();
    const alertsPausedUntil = nursery?.parentPausedUntil ?? null;
    const rooms = [...new Set([
      ...(activeCamera ? [activeCamera.name] : []), ...nodes.listNodes().map(({ room }) => room),
    ])].map((name) => ({
      name, ...(activeCamera?.name === name && { camera: activeCamera, climate: roomClimate,
        breathingWellness: nursery?.breathing, alertsPaused: Boolean(alertsPausedUntil) }),
    }));
    return { rooms, activeCamera: activeCamera ?? null, cameraStatus: view.status, climate: roomClimate,
      breathingWellness: nursery?.breathing, alertsPaused: Boolean(alertsPausedUntil), alertsPausedUntil };
  },
  listNodes: () => nodes.listNodes(),
  getSleepSummary: async () => {
    const cameraId = activeCameraId ?? cameras.selectedId;
    return coachReport(cameraId ? await sleepLog.read(cameraId) : []);
  },
  getRecentEvents: (limit) => spatialEvents.recent(limit),
  listPacks: () => packs.list(),
  getAuditSummary: () => {
    const entries = auditLog.recent();
    return {
      entries: entries.map(({ sequence, retainedFrom, kind, cameraId, recordedAt }) => ({ sequence, retainedFrom, kind, cameraId, recordedAt })),
      count: entries.length, verified: auditLog.verifyIntegrity(),
    };
  },
  getSpatialQaContext: () => buildSpatialQaContext(),
};

const nodePath = /^\/api\/nodes\/([a-f0-9-]{36})(\/telemetry)?$/;

async function handleSpatial(req: IncomingMessage, res: ServerResponse, url: URL) {
  privateResponse(res);
  if (!sameOrigin(req)) return respond(res, 403, { error: 'Open spatial settings from the local viewer.' });
  const { pathname } = url;
  const { method } = req;
  const node = nodePath.exec(pathname);
  const pack = /^\/api\/packs\/([a-z-]+)$/.exec(pathname)?.[1];
  const automation = /^\/api\/automations\/([a-f0-9-]{36})$/.exec(pathname)?.[1];
  try {
    if (pathname === '/api/nodes' && method === 'GET') {
      return respond(res, 200, { nodes: nodes.listNodes(), pairing: nodes.pairingStatus() });
    }
    if (pathname === '/api/nodes/pair/start' && method === 'POST') {
      return respond(res, 201, nodes.startNodePairing());
    }
    if (pathname === '/api/nodes/claim' && method === 'POST') {
      const body = await readCameraBody(req);
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new TypeError('Enter node pairing details.');
      const { code, secret, name, role, room, capabilities, dataTier, firmware, address } = body as ClaimNodeInput;
      try {
        const claimed = nodes.claimNode({ code, secret, name, role, room, capabilities, dataTier, firmware, address });
        publish();
        return respond(res, 201, claimed);
      } catch (error) {
        if (error instanceof Error && error.message === 'The node pairing code or secret is invalid or expired.') {
          return respond(res, 403, { error: error.message });
        }
        throw error;
      }
    }
    if (node) {
      const [, id, telemetry] = node;
      if (telemetry && method === 'POST') {
        const authorization = req.headers.authorization;
        if (!/^Bearer [A-Za-z0-9_-]{43}$/i.test(authorization ?? '') || !nodes.verifyNode(id, authorization)) {
          return respond(res.setHeader('WWW-Authenticate', 'Bearer'), 401, { error: 'Pair this spatial node with the monitor.' });
        }
        const body = await readCameraBody(req);
        if (!nodes.verifyNode(id, authorization)) {
          return respond(res.setHeader('WWW-Authenticate', 'Bearer'), 401, { error: 'Pair this spatial node with the monitor.' });
        }
        const updated = nodes.ingestTelemetry(id, body as Record<string, unknown>);
        const { tempC, humidityPct } = body as NurseryClimateReading;
        // Wider temperature ranges are valid for spatial nodes, such as outdoor sensors.
        const temp = tempC !== undefined && tempC >= -10 && tempC <= 50 ? tempC : undefined;
        if (temp !== undefined || humidityPct !== undefined) {
          recordClimate({ tempC: temp, humidityPct, source: updated.name, recordedAt: updated.lastSeenAt });
        }
        publish();
        return respond(res, 200, { node: updated });
      }
      if (!telemetry && method === 'DELETE') {
        if (!nodes.revokeNode(id)) return respond(res, 404, { error: 'Node not found.' });
        publish();
        return respond(res, 200, { revoked: true });
      }
    }
    if (pathname === '/api/packs' && method === 'GET') return respond(res, 200, { packs: packs.list() });
    if (pack && method === 'POST') {
      if (!packs.list().some(({ id }) => id === pack)) return respond(res, 404, { error: 'Pack not found.' });
      packs.setEnabled(pack, enabledSetting(await readCameraBody(req)));
      publish();
      return respond(res, 200, { packs: packs.list() });
    }
    if (pathname === '/api/automations') {
      if (method === 'GET') return respond(res, 200, { rules: automationRules });
      if (method === 'POST') {
        const rule = readAutomationRule(await readCameraBody(req), randomUUID());
        if (rule.action.type === 'soothe' && !isSoothingSelection(rule.action.sound)) throw new TypeError('Choose a soothing sound.');
        saveAutomationRules([...automationRules, rule]);
        return respond(res, 201, { rule });
      }
    }
    if (automation && method === 'DELETE') {
      const rules = automationRules.filter(({ id }) => id !== automation);
      if (rules.length === automationRules.length) return respond(res, 404, { error: 'Automation not found.' });
      saveAutomationRules(rules);
      return respond(res, 200, { deleted: true });
    }
    if (pathname === '/api/mcp' && method === 'POST') {
      const result = await handleMcpJsonRpc(await readCameraBody(req), mcpContext);
      return result === undefined ? res.writeHead(204).end() : respond(res, 200, result);
    }
  } catch (error) {
    if (error instanceof ThinginoError) return respond(res, error.status, { error: error.message });
    if (error instanceof TypeError || error instanceof RangeError) return respond(res, 400, { error: error.message });
    throw error;
  }
  return respond(res, 404, { error: 'Spatial endpoint unavailable.' });
}

function sendGuestSnapshot(
  client: ServerResponse,
  entry: { token: string; link: GuestLinkAccess; lastJson?: string },
  view: MonitorSnapshot,
) {
  const { token, link } = entry;
  const camera = cameras.profile(link.cameraId);
  const active = camera?.id === activeCameraId && view.input === 'rtsp';
  const guest: GuestSnapshot = {
    status: active ? view.status : 'offline',
    cameraName: camera?.name ?? 'Nursery camera',
    position: active && view.status === 'online' ? view.reading?.position ?? null : null,
    ...(active && canStream(view) && { liveVideoUrls: { webrtc: '/api/guest/webrtc?token=' + token } }),
  };
  const guestJson = JSON.stringify(guest);
  if (guestJson === entry.lastJson) return;
  entry.lastJson = guestJson;
  sendSnapshot(client, 'data: ' + guestJson + '\n\n');
}

async function handleGuest(req: IncomingMessage, res: ServerResponse, url: URL) {
  const page = url.pathname.startsWith('/guest/');
  const stream = url.pathname === '/api/guest/stream';
  const webrtc = url.pathname === '/api/guest/webrtc';
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  if (!page && !stream && !webrtc) return respond(res, 404, { error: 'Guest endpoint unavailable.' });
  const method = webrtc ? 'POST' : 'GET';
  if (req.method !== method) {
    res.setHeader('Allow', method);
    return respond(res, 405, { error: 'Method unavailable.' });
  }
  if (!page && (!sameOrigin(req) || (webrtc && !localViewer(req)))) {
    return respond(res, 403, { error: 'Open the guest feed from the shared link.' });
  }
  const token = (page ? url.pathname.slice('/guest/'.length) : url.searchParams.get('token')) ?? '';
  const link = guestLinks.verify(token);
  if (page) {
    res.setHeader('Content-Security-Policy', [
      "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "font-src 'self' data:",
      "img-src 'self' data:", 'connect-src ' + url.origin + '/api/guest/stream ' + url.origin + '/api/guest/webrtc',
      "media-src blob:", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'",
    ].join('; '));
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), display-capture=()');
    if (!link || !cameras.profile(link.cameraId)) {
      return res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' }).end(
        '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
        '<title>Cunea guest link</title><body style="font:1rem system-ui;background:#f5f4f8;color:#252130;padding:clamp(1rem,8vw,5rem)">' +
        '<main><h1>This guest link is unavailable</h1><p>Ask the person who shared it for a new link.</p></main></body></html>');
    }
    return respond(res, 200, { stream: '/api/guest/stream?token=' + encodeURIComponent(token),
      webrtc: '/api/guest/webrtc?token=' + encodeURIComponent(token) });
  }
  if (!link || !cameras.profile(link.cameraId)) return respond(res, 403, { error: 'This guest link is unavailable.' });
  if (webrtc) {
    if (link.cameraId !== activeCameraId) return respond(res, 403, { error: 'This guest camera is unavailable.' });
    return proxyLive(req, res, 'webrtc', { link, token });
  }
  const release = guestLinks.trackViewer(link.id);
  const viewerId = randomUUID();
  tallyLight.addViewer(viewerId, 'guest');
  const disconnect = () => {
    guestClients.delete(res);
    tallyLight.removeViewer(viewerId);
    res.end();
  };
  res.once('close', () => {
    guestClients.delete(res);
    tallyLight.removeViewer(viewerId);
    release.signal.removeEventListener('abort', disconnect);
    release();
    if (!Array.from(guestClients.values()).some((client) => client.link.id === link.id)) stopGuestMedia(link.id);
    if (!shutdown.signal.aborted) publish();
  });
  release.signal.addEventListener('abort', disconnect, { once: true });
  recordAudit({ kind: 'guest_viewer_connected', actor: link.label, cameraId: link.cameraId });
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive' });
  guestClients.set(res, { token, link });
  publish();
}

function advertisedLanHosts() {
  if (!lanEnabled) return [];
  if (wildcardBind) return listLanAddresses();
  return [bindHost].filter((host) => isAllowedLanHost(host + ':' + port, { port, lanHosts: [host] }));
}

function rememberMobileResponse(deviceId: string, res: ServerResponse) {
  const responses = mobileResponses.get(deviceId) ?? new Set<ServerResponse>();
  responses.add(res);
  mobileResponses.set(deviceId, responses);
  res.once('close', () => {
    responses.delete(res);
    if (!responses.size) mobileResponses.delete(deviceId);
  });
}

async function handleMobile(req: IncomingMessage, res: ServerResponse, url: URL, loopback: boolean) {
  const claim = url.pathname === '/api/mobile/claim' && req.method === 'POST';
  const start = url.pathname === '/api/mobile/pair/start' && req.method === 'POST';
  const device = /^\/api\/mobile\/devices\/([a-f0-9-]{36})$/.exec(url.pathname)?.[1];
  const write = req.method !== 'GET';
  if (!sameOrigin(req) || (!claim && (!loopback || (write && !localViewer(req))))) {
    return respond(res, 403, { error: 'Open mobile pairing on the Mac.' });
  }

  const hosts = advertisedLanHosts();
  const urls = hosts.map((host) => 'http://' + host + ':' + port);
  if (url.pathname === '/api/mobile/devices' && !write) {
    return respond(res, 200, { lanEnabled, urls, devices: mobilePairing?.listDevices() ?? [],
      pairing: mobilePairing?.pairingStatus() ?? { active: false } });
  }
  if (!mobilePairing) return respond(res, 403, { error: 'Enable LAN binding on the Mac to pair a phone.' });

  if (start) {
    if (!hosts.length) return respond(res, 409, { error: 'Connect the Mac to your home Wi-Fi first.' });
    const pairing = mobilePairing.startPairing();
    mobileTries = 0;
    mobileTryLimits.clear();
    const qrPayloads = hosts.map((host) => buildPairingPayload({ host, port, ...pairing }));
    return respond(res, 200, { ...pairing, urls, qrPayloads });
  }
  if (claim) {
    if (!mobilePairing.pairingStatus().active) return respond(res, 403, { error: 'The pairing code is invalid or expired.' });
    const address = req.socket.remoteAddress ?? '';
    const attempts = mobileTryLimits.get(address) ?? 0;
    if (mobileTries >= 30 || attempts >= 8) return respond(res, 429, { error: 'Start a new pairing code on the Mac.' });
    mobileTries++;
    mobileTryLimits.set(address, attempts + 1);
    try {
      const body = await readCameraBody(req);
      if (!body || typeof body !== 'object') throw new ThinginoError(400, 'Enter a pairing code and device name.');
      const { code, secret, deviceName } = body as Record<string, unknown>;
      if (typeof code !== 'string' || !/^\d{6}$/.test(code) || typeof deviceName !== 'string' ||
          (secret !== undefined && (typeof secret !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(secret)))) {
        throw new ThinginoError(400, 'Enter a pairing code and device name.');
      }
      return respond(res, 200, mobilePairing.claimPairing({ code, secret, deviceName }));
    } catch (error) {
      if (error instanceof ThinginoError) return respond(res, error.status, { error: error.message });
      return respond(res, 403, { error: 'The pairing code or device details could not be accepted.' });
    }
  }
  if (device && req.method === 'DELETE') {
    if (!mobilePairing.revokeDevice(device)) return respond(res, 404, { error: 'Device not found.' });
    for (const client of mobileResponses.get(device) ?? []) client.destroy();
    return respond(res, 200, { revoked: true });
  }
  return respond(res, 404, { error: 'Mobile pairing endpoint unavailable.' });
}

function isLoopbackPeer(address: string | undefined) {
  return address === '::1' || /^(::ffff:)?127\./i.test(address ?? '');
}

async function dispatchRemoteApi(req: RemoteApiRequest): Promise<RemoteApiResponse> {
  const method = req.method.toUpperCase();
  const path = req.path.split('?')[0];
  if (method === 'GET' && path === '/api/snapshot') {
    return { status: 200, body: snapshot() };
  }
  if (method === 'GET' && path === '/api/alerts/history') {
    return { status: 200, body: alerts.history() };
  }
  if (method === 'GET' && path === '/api/clips') {
    return { status: 200, body: { clips: recentClips } };
  }
  if (method === 'GET' && path === '/api/nursery/climate') {
    return { status: 200, body: climate.latest() };
  }
  if (method === 'GET' && path === '/api/nursery/sleep-summary') {
    const cameraId = activeCameraId ?? cameras.selectedId;
    const entries = cameraId ? await sleepLog.read(cameraId) : [];
    const end = Date.now();
    return { status: 200, body: summarizeSleep(entries, end - 12 * 3_600_000, end) };
  }
  if (method === 'GET' && path === '/api/nodes') {
    return { status: 200, body: { nodes: nodes.listNodes() } };
  }
  if (method === 'GET' && path === '/api/packs') {
    return { status: 200, body: { packs: packs.list() } };
  }
  if (method === 'GET' && path === '/api/automations') {
    return { status: 200, body: { rules: automationRules } };
  }
  if (method === 'GET' && path === '/api/remote/status') {
    return { status: 200, body: await remoteTransport.getStatus() };
  }
  if (method === 'GET' && path === '/api/privacy/posture') {
    return { status: 200, body: airGap.getPosture() };
  }
  if (method === 'POST' && path === '/api/pause') {
    session?.pause();
    cancelSoothing();
    void router?.setSoothingAudio().catch(() => undefined);
    return { status: 200, body: snapshot() };
  }
  if (method === 'POST' && path === '/api/resume') {
    session?.resume();
    return { status: 200, body: snapshot() };
  }
  if (method === 'POST' && path === '/api/audio/toggle') {
    audioEnabled = enabledSetting(req.body);
    session?.setAudioEnabled(audioEnabled);
    publish();
    return { status: 200, body: snapshot() };
  }
  return { status: 404, body: { error: 'Remote route unavailable.' } };
}

async function handleTransport(req: IncomingMessage, res: ServerResponse, url: URL, loopback: boolean) {
  privateResponse(res);
  const write = req.method === 'PUT' || req.method === 'POST' || req.method === 'DELETE';
  if (!sameOrigin(req) || (!loopback && write) || (write && !localViewer(req))) {
    return respond(res, 403, { error: 'Manage remote transports on localhost.' });
  }
  try {
    if (url.pathname === '/api/transport' && req.method === 'GET') {
      const refreshTailscale = url.searchParams.get('refresh') === '1';
      return respond(res, 200, await remoteTransport.getStatus({ refreshTailscale }));
    }
    if (url.pathname === '/api/transport' && (req.method === 'PUT' || req.method === 'POST')) {
      const body = await readCameraBody(req);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return respond(res, 400, { error: 'Enter remote transport settings.' });
      }
      const status = await remoteTransport.updateConfig(body as TransportConfigPatch);
      return respond(res, 200, status);
    }
    if (url.pathname === '/api/transport/invite' && req.method === 'POST') {
      const body = await readCameraBody(req).catch(() => ({}));
      const ttlMinutes = body && typeof body === 'object' && typeof (body as { ttlMinutes?: unknown }).ttlMinutes === 'number'
        ? (body as { ttlMinutes: number }).ttlMinutes : 15;
      const invite = await remoteTransport.createRelayInvite(ttlMinutes);
      recordAudit({ kind: 'guest_link_created', actor: 'Local viewer', detail: 'relay_invite', cameraId: activeCameraId });
      return respond(res, 201, invite);
    }
    if (url.pathname === '/api/transport/invites' && req.method === 'DELETE') {
      const result = await remoteTransport.revokeAllInvites();
      recordAudit({ kind: 'guest_link_revoked', actor: 'Local viewer', detail: 'relay_invites', cameraId: activeCameraId });
      return respond(res, 200, result);
    }
    return respond(res, 405, { error: 'Method unavailable.' });
  } catch (error) {
    return respond(res, 400, { error: error instanceof Error ? error.message : 'Check the remote transport settings.' });
  }
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  const host = req.headers.host?.toLowerCase();
  const loopbackHost = host === '127.0.0.1:' + port || host === 'localhost:' + port;
  const loopback = loopbackHost && isLoopbackPeer(req.socket.remoteAddress);
  if (!host || (!loopback && (!lanEnabled || !isAllowedLanHost(host, { port, lanHosts: advertisedLanHosts() })))) {
    return respond(res, 403, { error: 'Open the viewer on localhost or use a paired phone.' });
  }
  const origin = 'http://' + host;
  const url = URL.parse(req.url ?? '/', origin);
  if (!url || url.origin !== origin || !req.url?.startsWith('/') || req.url.startsWith('//')) {
    return respond(res, 403, { error: 'Invalid monitor request address.' });
  }
  const claiming = url.pathname === '/api/mobile/claim' && req.method === 'POST';
  const nodeIngress = req.method === 'POST' &&
    (url.pathname === '/api/nodes/claim' || nodePath.exec(url.pathname)?.[2] === '/telemetry');
  const localSpatialAdmin = url.pathname === '/api/mcp' || url.pathname === '/api/nodes/pair/start' ||
    (req.method === 'DELETE' && nodePath.test(url.pathname));
  if (localSpatialAdmin && !loopback) return respond(res, 403, { error: 'Open spatial administration on localhost.' });
  // Protect every route at the entry point, including guest media and static requests.
  if (!loopback && !claiming && !nodeIngress) {
    const authorization = req.headers.authorization;
    const device = /^Bearer [A-Za-z0-9_-]{43}$/i.test(authorization ?? '') ? mobilePairing?.verifyBearer(authorization) : null;
    if (!device) {
      res.setHeader('WWW-Authenticate', 'Bearer');
      return respond(res, 401, { error: 'Pair this phone with the monitor.' });
    }
    pairedRequests.add(req);
    rememberMobileResponse(device.id, res);
  }
  if (url.pathname.startsWith('/api/mobile/')) return handleMobile(req, res, url, loopback);
  if (url.pathname === '/api/transport' || url.pathname.startsWith('/api/transport/')) {
    return handleTransport(req, res, url, loopback);
  }
  if (url.pathname.startsWith('/api/whatsapp/') || /^\/api\/snapshots\/[^/]+\/whatsapp$/.test(url.pathname)) {
    return handleWhatsApp(req, res, url, loopback);
  }
  if (/^\/api\/(?:nodes|packs|automations|mcp)(?:\/|$)/.test(url.pathname)) return handleSpatial(req, res, url);
  if (/^\/api\/clips(?:\/|$)/.test(url.pathname)) return handleClips(req, res, url);
  if (url.pathname.startsWith('/guest/') || url.pathname.startsWith('/api/guest/')) return handleGuest(req, res, url);
  if (url.pathname.startsWith('/api/privacy/')) return handlePrivacy(req, res, url);
  if (url.pathname.startsWith('/api/nursery/') || url.pathname === '/api/guests' || url.pathname.startsWith('/api/guests/')) {
    return handleNursery(req, res, url);
  }
  if (url.pathname === '/api/snapshots' || url.pathname.startsWith('/api/snapshots/')) {
    return handleSnapshots(req, res, url);
  }
  if (url.pathname.startsWith('/api/camera/')) return handleCamera(req, res, url);
  if (url.pathname === liveVideoUrls.webrtc) return proxyLive(req, res, 'webrtc');
  if (url.pathname === liveVideoUrls.mp4) return proxyLive(req, res, 'mp4');
  if (url.pathname === liveVideoUrls.talk) return proxyLive(req, res, 'talk');
  if (url.pathname === '/api/audio/toggle') {
    if (req.method !== 'POST') return respond(res, 405, { error: 'Method unavailable.' });
    if (!localViewer(req)) return respond(res, 403, { error: 'Change cry alerts from the local viewer.' });
    try {
      audioEnabled = enabledSetting(await readCameraBody(req));
      session?.setAudioEnabled(audioEnabled);
      if (!audioEnabled) {
        clearTimeout(soothingTrial?.timer);
        soothingTrial = undefined;
        activeAudio = undefined;
      }
      publish();
      return respond(res, 200, snapshot());
    } catch (error) {
      if (error instanceof ThinginoError) return respond(res, error.status, { error: error.message });
      throw error;
    }
  }
  if (req.method === 'POST' && (url.pathname === '/api/run' || url.pathname === '/api/pause' || url.pathname === '/api/resume' || url.pathname === '/api/stop')) {
    if (!localViewer(req)) {
      return respond(res, 403, { error: 'Control monitoring from the local viewer.' });
    }
    if (url.pathname === '/api/pause') {
      session?.pause();
      cancelSoothing();
      void router?.setSoothingAudio().catch(() => undefined);
      return respond(res, 200, snapshot());
    }
    if (url.pathname === '/api/resume') {
      session?.resume();
      return respond(res, 200, snapshot());
    }
    if (url.pathname === '/api/stop') {
      stopPlayback();
      publish();
      return respond(res, 200, snapshot());
    }
    const mode = url.searchParams.get('mode');
    if (mode === 'test' || (mode === 'model' && baseModelDetector)) {
      const path = mode === 'test' ? fixture : modelClip;
      const labels = mode === 'model' && process.env.EVAL_LABELS_PATH
        ? parseLabels(await readFile(resolve(process.env.EVAL_LABELS_PATH), 'utf8')) : null;
      stopPlayback();
      return respond(res, 201, start(mode, { kind: 'clip', path }, labels));
    }
    return respond(res, 400, { error: 'Select a configured detector.' });
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return respond(res, 405, { error: 'Method unavailable.' });
  switch (url.pathname) {
    case '/api/snapshot':
      if (!sameOrigin(req)) return respond(res, 403, { error: 'Open the monitor viewer.' });
      return respond(res, 200, snapshot());
    case '/api/alerts/history':
      return respond(res, 200, alerts.history());
    case '/api/stream':
      if (!sameOrigin(req)) return respond(res, 403, { error: 'Open the local viewer.' });
      if (req.method === 'HEAD') return res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end();
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
      });
      const initialJson = JSON.stringify(snapshot());
      if (!clients.size) {
        lastPublishedJson = initialJson;
        lastClientPingAt = Date.now();
      }
      res.write('retry: 1000\ndata: ' + initialJson + '\n\n');
      airGap.recordLocal(Buffer.byteLength(initialJson));
      const viewerId = randomUUID();
      const viewerKind: ViewerKind = pairedRequests.has(req) ? 'mobile' : 'local';
      tallyLight.addViewer(viewerId, viewerKind);
      recordAudit({ kind: 'viewer_connected', actor: 'Local viewer', cameraId: activeCameraId });
      clients.add(res);
      res.once('close', () => {
        clients.delete(res);
        tallyLight.removeViewer(viewerId);
        if (!clients.size) lastPublishedJson = '';
      });
      return;
    case '/media/live.jpg': {
      const frame = session?.liveFrame();
      if (!frame) return respond(res, 404, { error: 'Waiting for a fresh frame.' });
      res.writeHead(200, {
        'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store', 'Content-Length': frame.length,
      });
      if (req.method !== 'HEAD') airGap.recordLocal(frame.length);
      return res.end(req.method === 'HEAD' ? undefined : frame);
    }
    case '/media/staged-roll.mp4':
      return sendFile(req, res, fixture);
    case '/media/poster.jpg':
      return sendFile(req, res, poster);
    case '/media/model.mp4':
      return sendFile(req, res, modelClip);
    default: return respond(res, 404, { error: 'Route unavailable.' });
  }
}

function integer(name: string, fallback: number, min: number, max: number) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(name + ' must be an integer from ' + min + ' to ' + max + '.');
  }
  return value;
}

const heartbeat = setInterval(publish, 1_000);
function serve(req: IncomingMessage, res: ServerResponse) {
  void handle(req, res).catch(() => {
    if (res.headersSent) res.destroy();
    else respond(res, 500, { error: 'The monitor could not serve this request.' });
  });
}
const bindAddresses = lanEnabled && !wildcardBind ? [bindHost, '127.0.0.1'] : [bindHost];
const listeners = bindAddresses.map((host) => ({ host, server: createServer(serve) }));
const shutdown = new AbortController();
async function close() {
  if (shutdown.signal.aborted) return;
  shutdown.abort();
  clearInterval(heartbeat);
  unsubscribeSpatialEvents();
  tallyLight.dispose();
  stopPlayback();
  for (const client of clients) client.end();
  for (const client of guestClients.keys()) client.end();
  for (const { server } of listeners) {
    server.close();
    server.closeAllConnections();
  }
  await Promise.allSettled([
    recorderStopped,
    routerStopped,
    homeAssistant?.close(),
    remoteTransport.stop(),
    poseRuntime.dispose(),
  ]);
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => { void close(); });
}
function listening() {
  console.log('Cunea monitor is available at http://127.0.0.1:' + port);
  homeAssistant?.publishSnapshot(snapshot());
  homeAssistant?.connect();
  void remoteTransport.start().catch(() => undefined);
  refreshSoundRecommendation();
  if (startupId) {
    void watchCamera(startupId, {}).catch((error: unknown) => {
      if (startupCamera?.id !== startupId) return;
      startupCamera = {
        id: startupId,
        error: error instanceof ThinginoError ? error.message : 'The camera could not start. Try reconnecting.',
        needsPassword: error instanceof ThinginoError && error.status === 401,
      };
      publish();
    });
  }
}
let pendingListeners = listeners.length;
for (const { host, server } of listeners) {
  server.once('error', () => {
    console.error('The Cunea monitor could not listen on the configured address at port ' + port);
    process.exitCode = 1;
    void close();
  });
  server.listen(port, host, () => {
    if (--pendingListeners === 0 && !shutdown.signal.aborted) listening();
  });
}
