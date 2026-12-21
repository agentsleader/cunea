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
import { HomeAssistantBridge, MinimalMqttClient } from './ha-bridge.ts';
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
import { FamilyFrameStore, MAX_FAMILY_FRAME_MEDIA_BYTES } from './family-frame.ts';
import type { FamilyMediaKind } from './family-frame.ts';
import { NightShiftCoordinator } from './night-shift.ts';
import type { NightShiftConfig } from './night-shift.ts';
import { CareLogStore } from './care-logger.ts';
import type { StructuredCareInput } from './care-logger.ts';
import { analyzeSleepRecipe } from './sleep-recipe.ts';
import type { SoundHistoryEntry } from './sleep-recipe.ts';
import { SmartZoneEngine } from './smart-zones.ts';
import type { SmartZoneInput } from './smart-zones.ts';
import { MotionHeatmapTracker, SleepStageEstimator } from './motion-heatmap.ts';
import { SmartDirector } from './smart-director.ts';
import type { CameraActivitySignal } from './smart-director.ts';
import { CustomSoundLearner } from './sound-learner.ts';
import type { SoundPcmInput } from './sound-learner.ts';
import { CircadianAutopilot } from './circadian-autopilot.ts';
import type { AutopilotAction, AutopilotInputs, CircadianConfig } from './circadian-autopilot.ts';
import { analyzeSmartLocation, decodeJpegToLuma, SmartLocationStore } from './smart-location.ts';
import type { CalibrationPoseHint } from './smart-location.ts';
import { RppgPulseMonitor } from './rppg-pulse.ts';
import type { RppgSample } from './rppg-pulse.ts';
import { UltrasonicSonarProcessor } from './ultrasonic-sonar.ts';
import { PersonalCryLearner } from './cry-biometrics.ts';
import type { CryAcousticFeatures, CryFeedbackMood } from './cry-biometrics.ts';
import { CribEarSafetyMonitor } from './ear-safety.ts';
import { WhisperCommandEngine } from './whisper-commands.ts';
import { poseObservationToGuardianFrame, SafetyGuardian } from './safety-guardian.ts';
import type { SafetyGuardianConfig } from './safety-guardian.ts';
import { careTotalsFromDossier, generateMorningRecap } from './morning-recap.ts';
import type { MorningRecapSleepBout, MorningRecapTempPoint } from './morning-recap.ts';
import { CrdtSyncLedger } from './crdt-sync.ts';
import type { CrdtDeltaPacket, VectorClock } from './crdt-sync.ts';
import { VisionRouter } from './cloud-vision.ts';
import type { CloudVisionConfig } from './cloud-vision.ts';
import { compileNaturalZoneRule, evaluateZoneRule, ZoneRuleStore } from './zone-rules.ts';
import type { VlmZoneRule, ZoneRect, ZoneRuleAction, ZoneRuleEvaluationResult, ZoneRuleTriggerMode } from './zone-rules.ts';
import { FirmwareOtaManager } from './firmware-ota.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const fixture = resolve(root, 'fixtures/staged-roll.mp4');
const poster = resolve(root, 'fixtures/poster.jpg');
const modelClip = process.env.STAGED_MP4 ? resolve(process.env.STAGED_MP4) : fixture;
const pins = await CameraCertPins.open();
const cameras = await CameraRegistry.open(resolve(homedir(), '.cunea', 'cameras.json'), pins);
const photos = new SnapshotStore();
const nurseryDirectory = resolve(homedir(), '.cunea');
const [nurseryConfigs, sleepLog, whatsapp, careLog] = await Promise.all([
  NurseryConfigStore.open(resolve(nurseryDirectory, 'nursery-config.json')),
  SleepLog.open(resolve(nurseryDirectory, 'sleep-log.jsonl')),
  WhatsAppStore.open(resolve(nurseryDirectory, 'whatsapp.json')),
  CareLogStore.open({ dataDir: nurseryDirectory }),
]);
const familyFrames = new FamilyFrameStore({ dataDir: nurseryDirectory });
const smartZones = new SmartZoneEngine({ dataDir: nurseryDirectory });
const smartDirector = new SmartDirector();
const smartLocationStore = SmartLocationStore.open(nurseryDirectory);
const appliedCalibrations = new Set<string>();
const rppgMonitor = new RppgPulseMonitor();
const sonarProcessor = new UltrasonicSonarProcessor();
let sonarEnabled = false;
const cryLearner = PersonalCryLearner.open(nurseryDirectory);
const earSafetyMonitor = new CribEarSafetyMonitor();
let earPeakDba = 0;
const whisperEngine = new WhisperCommandEngine({ enabled: true, requireWakeWord: false });
const safetyGuardian = new SafetyGuardian();
const crdtSync = CrdtSyncLedger.open(nurseryDirectory);
let whisperPausedUntilMs = 0;
const heatmaps = new Map<string, MotionHeatmapTracker>();
const sleepStageEstimators = new Map<string, SleepStageEstimator>();
const cameraMotionEnergy = new Map<string, number>();
const cameraLastAlertAt = new Map<string, number>();
const lastPoseCenter = new Map<string, { x: number; y: number }>();
const soundHistory: SoundHistoryEntry[] = [];
const customSoundMeta = new Map<string, { action?: string; alertMessage?: string; cooldownSeconds?: number }>();
const DEFAULT_TRACKER_KEY = '__default__';
function trackerKeyFor(cameraId?: string) {
  return cameraId ?? activeCameraId ?? cameras.selectedId ?? DEFAULT_TRACKER_KEY;
}
function heatmapFor(cameraId?: string): MotionHeatmapTracker {
  const key = trackerKeyFor(cameraId);
  let tracker = heatmaps.get(key);
  if (!tracker) {
    tracker = new MotionHeatmapTracker();
    heatmaps.set(key, tracker);
  }
  return tracker;
}
function sleepStageFor(cameraId?: string): SleepStageEstimator {
  const key = trackerKeyFor(cameraId);
  let estimator = sleepStageEstimators.get(key);
  if (!estimator) {
    estimator = new SleepStageEstimator();
    sleepStageEstimators.set(key, estimator);
  }
  return estimator;
}
function recordSoundHistory(sound: string, nowMs = Date.now()) {
  soundHistory.push({ timestamp: new Date(nowMs).toISOString(), sound });
  if (soundHistory.length > 500) soundHistory.splice(0, soundHistory.length - 500);
}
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
    recordSoundHistory(event.kind);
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
const visionRouter = VisionRouter.open(nurseryDirectory, {
  ...(process.env.VLM_MODEL?.trim()
    ? {
        localBaseUrl: vlmBaseUrl,
        localModel: process.env.VLM_MODEL.trim(),
        localApiKey: process.env.VLM_API_KEY,
        allowPrivateLocal: vlmOptions.allowPrivateNetwork,
      }
    : {}),
});
const zoneRules = ZoneRuleStore.open(nurseryDirectory);
const firmwareOta = new FirmwareOtaManager();
const ZONE_RULE_EVAL_INTERVAL_MS = 3_000;
let zoneRulesInFlight = false;
const lastZoneRuleEvalAt = new Map<string, number>();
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
const nightShift = new NightShiftCoordinator({
  dataDir: nurseryDirectory,
  onNotify: (caregiver, alert, isEscalation) => {
    const prefix = isEscalation ? 'Escalated to backup caregiver' : 'Night-shift alert for';
    const detail = `${prefix} ${caregiver.name}: ${alert.message}`;
    void alerts.dispatch({
      id: alert.alertId,
      kind: 'sound',
      title: isEscalation ? 'Night-Shift Escalation' : 'Night-Shift Alert',
      message: detail,
      source: 'model',
      detectedAt: new Date().toISOString(),
    }).catch(() => undefined);
    session?.addNurseryEvent({
      id: randomUUID(),
      kind: 'rule',
      message: detail,
      source: 'model',
      detectedAt: new Date().toISOString(),
      frameMs: 0,
      elapsedMs: 0,
    });
    publish();
  },
});
const soundLearner = new CustomSoundLearner({
  dataDir: nurseryDirectory,
  onMatch: (match) => {
    const meta = customSoundMeta.get(match.profileId);
    const detectedAt = match.matchedAt;
    const id = randomUUID();
    const message = meta?.alertMessage?.trim()
      || `Custom sound detected: ${match.name} (${Math.round(match.similarity * 100)}% match)`;
    session?.addNurseryEvent({ id, kind: 'rule', message, source: 'model', detectedAt, frameMs: 0, elapsedMs: 0 });
    if (activeCameraId) {
      cameraLastAlertAt.set(activeCameraId, Date.now());
      recordSleep(activeCameraId, 'sound_alert', { timestamp: detectedAt, detail: match.name });
      spatialEvents.emit({
        id,
        kind: 'custom_sound',
        nodeId: activeCameraId,
        room: cameras.profile(activeCameraId)?.name ?? 'Nursery',
        dataTier: 'semantic_only',
        summary: message,
        payload: { profileId: match.profileId, name: match.name, similarity: match.similarity },
        recordedAt: detectedAt,
      });
    }
    publish();
  },
});
let autopilotMqtt: MinimalMqttClient | undefined;
const pendingAutopilotMqtt: Array<{ topic: string; payload: string }> = [];
function publishAutopilotMqtt(topic: string, payload: string) {
  const brokerUrl = process.env.MQTT_BROKER_URL;
  if (!brokerUrl) return;
  if (!autopilotMqtt) {
    const topicPrefix = process.env.MQTT_TOPIC_PREFIX ?? 'monitor/nursery-monitor';
    try {
      autopilotMqtt = new MinimalMqttClient({
        brokerUrl,
        username: process.env.MQTT_USERNAME,
        password: process.env.MQTT_PASSWORD,
        availabilityTopic: `${topicPrefix}/autopilot/availability`,
      });
      autopilotMqtt.on('error', () => undefined);
      autopilotMqtt.on('connect', () => {
        while (pendingAutopilotMqtt.length > 0) {
          const next = pendingAutopilotMqtt.shift()!;
          try { autopilotMqtt?.publish(next.topic, next.payload); } catch { /* ignore invalid topic */ }
        }
      });
      autopilotMqtt.connect();
    } catch {
      return;
    }
  }
  try {
    if (!autopilotMqtt.publish(topic, payload)) {
      pendingAutopilotMqtt.push({ topic, payload });
      if (pendingAutopilotMqtt.length > 50) pendingAutopilotMqtt.shift();
    }
  } catch {
    // Non-fatal if MQTT topic validation rejects a custom topic.
  }
}
function forwardAutopilotAction(action: AutopilotAction) {
  const topicPrefix = process.env.MQTT_TOPIC_PREFIX ?? 'monitor/nursery-monitor';
  const topic = typeof action.payload.topic === 'string' && action.payload.topic.trim()
    ? action.payload.topic.trim()
    : `${topicPrefix}/autopilot/${action.device}`;
  publishAutopilotMqtt(topic, JSON.stringify({
    id: action.id,
    device: action.device,
    command: action.command,
    ...action.payload,
    reason: action.reason,
    issuedAt: action.issuedAt,
  }));
  if (action.device === 'sound_curtain') {
    const kind = typeof action.payload.kind === 'string' ? action.payload.kind : 'brown';
    if (action.command === 'on') {
      recordSoundHistory(kind);
      if (activeCameraId && isCurtainSound(kind)) {
        void playCameraSound(activeCameraId, kind, 60, true).catch(() => undefined);
      }
    } else if (action.command === 'off') {
      recordSoundHistory('silence');
      if (activeCameraId) {
        void playCameraSound(activeCameraId, 'stop', 1, true).catch(() => undefined);
      }
    }
  }
  spatialEvents.emit({
    id: action.id,
    kind: 'autopilot_' + action.device,
    nodeId: activeCameraId ?? 'monitor',
    room: (activeCameraId && cameras.profile(activeCameraId)?.name) ?? 'Nursery',
    dataTier: 'semantic_only',
    summary: action.reason,
    payload: { device: action.device, command: action.command, ...action.payload },
    recordedAt: action.issuedAt,
  });
}
const autopilot = new CircadianAutopilot({
  dataDir: nurseryDirectory,
  onAction: forwardAutopilotAction,
});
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

function effectivePausedUntil(): string | null {
  const nurseryUntil = nursery?.parentPausedUntil ? Date.parse(nursery.parentPausedUntil) : 0;
  const manualUntil = whisperPausedUntilMs > Date.now() ? whisperPausedUntilMs : 0;
  const best = Math.max(nurseryUntil, manualUntil);
  return best > Date.now() ? new Date(best).toISOString() : null;
}

function isAlertsPaused(): boolean {
  return Boolean(nursery?.alertsPaused) || whisperPausedUntilMs > Date.now();
}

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
    parentPausedUntil: effectivePausedUntil(),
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
  lastZoneRuleEvalAt.clear();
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

function processPoseObservation(cameraId: string | undefined, observation: PoseObservation) {
  lastPoseObservation = observation;
  const physics = posePhysics.update(observation);
  centerStage.update(observation, observation.timestampMs);

  if (observation.adultPresent) {
    nightShift.onAdultEnteredRoom(observation.timestampMs);
  }

  const guardianAlerts = safetyGuardian.evaluateFrame(poseObservationToGuardianFrame(observation));
  const guardianNodeId = cameraId ?? activeCameraId ?? 'monitor';
  const guardianRoom = (cameraId && cameras.profile(cameraId)?.name) ?? 'Nursery';
  for (const alert of guardianAlerts) {
    if (cameraId) cameraLastAlertAt.set(cameraId, observation.timestampMs);
    spatialEvents.emit({
      id: alert.id,
      kind: alert.kind,
      nodeId: guardianNodeId,
      room: guardianRoom,
      dataTier: 'semantic_only',
      summary: alert.message,
      payload: {
        severity: alert.severity,
        ...(alert.predictedCrossSeconds !== undefined ? { predictedCrossSeconds: alert.predictedCrossSeconds } : {}),
        ...(alert.occludedSeconds !== undefined ? { occludedSeconds: alert.occludedSeconds } : {}),
      },
      recordedAt: alert.recordedAt,
    });
    session?.addNurseryEvent({
      id: alert.id,
      kind: 'rule',
      message: alert.message,
      source: 'model',
      detectedAt: alert.recordedAt,
      frameMs: 0,
      elapsedMs: 0,
    });
    if (!isAlertsPaused()) {
      const title = alert.kind === 'climb_alert'
        ? 'Crib Climb Alert'
        : alert.kind === 'climb_warning'
          ? 'Crib Climb Warning'
          : 'Face Occlusion Check';
      void alerts.dispatch({
        id: alert.id,
        kind: 'roll',
        title,
        message: alert.message,
        source: 'model',
        detectedAt: alert.recordedAt,
      }).catch(() => undefined);
      nightShift.dispatchAlert({
        alertId: alert.id,
        kind: alert.kind,
        message: alert.message,
        nowMs: observation.timestampMs,
      });
    }
  }

  const key = trackerKeyFor(cameraId);
  let motionEnergy = 0;
  if (observation.bbox) {
    heatmapFor(cameraId).recordBBox(observation.bbox, 1, observation.timestampMs);
    const center = {
      x: observation.bbox.x + observation.bbox.width * 0.5,
      y: observation.bbox.y + observation.bbox.height * 0.5,
    };
    const prev = lastPoseCenter.get(key);
    lastPoseCenter.set(key, center);
    const displacement = prev ? Math.hypot(center.x - prev.x, center.y - prev.y) : 0;
    const velocityEnergy = Math.min(1, physics.rollVelocityDegPerSec / 60);
    motionEnergy = Math.min(1, Math.max(displacement * 4, velocityEnergy));
    cameraMotionEnergy.set(key, motionEnergy);

    if (cameraId) {
      const zoneAlerts = smartZones.evaluatePoint(cameraId, center, {
        isAdult: observation.adultPresent,
        nowMs: observation.timestampMs,
      });
      for (const zoneAlert of zoneAlerts) {
        if (zoneAlert.autoPauseAlerts) {
          const pauseMin = nurseryConfigs.get(cameraId).parentAutoPause.pauseMinutes || 15;
          nursery?.pauseAlerts(pauseMin);
          nightShift.onAdultEnteredRoom(observation.timestampMs);
          continue;
        }
        if ((zoneAlert.event === 'exited_keep_in' || zoneAlert.event === 'entered_keep_out') && !nursery?.alertsPaused) {
          cameraLastAlertAt.set(cameraId, observation.timestampMs);
          spatialEvents.emit({
            id: zoneAlert.id,
            kind: zoneAlert.event,
            nodeId: cameraId,
            room: cameras.profile(cameraId)?.name ?? 'Nursery',
            dataTier: 'semantic_only',
            summary: zoneAlert.message,
            payload: { zoneId: zoneAlert.zoneId, zoneName: zoneAlert.zoneName },
            recordedAt: zoneAlert.recordedAt,
          });
          session?.addNurseryEvent({
            id: zoneAlert.id,
            kind: 'rule',
            message: zoneAlert.message,
            source: 'model',
            detectedAt: zoneAlert.recordedAt,
            frameMs: 0,
            elapsedMs: 0,
          });
          void alerts.dispatch({
            id: zoneAlert.id,
            kind: 'roll',
            title: 'Smart Zone Alert',
            message: zoneAlert.message,
            source: 'model',
            detectedAt: zoneAlert.recordedAt,
          }).catch(() => undefined);
          nightShift.dispatchAlert({
            alertId: zoneAlert.id,
            kind: zoneAlert.event,
            message: zoneAlert.message,
            nowMs: observation.timestampMs,
          });
        }
      }
    }
  } else {
    cameraMotionEnergy.set(key, 0);
  }

  sleepStageFor(cameraId).addSample({
    timestampMs: observation.timestampMs,
    motionEnergy,
    breathingBpm: nursery?.breathing?.breathsPerMinute ?? null,
    soundDb: activeAudio?.level.db,
  });
}

function visionCloudDestinationLabel(): string {
  const baseUrl = visionRouter.getPublicStatus().cloud.baseUrl;
  if (!baseUrl) return 'vision-cloud';
  try {
    return 'vision-cloud:' + new URL(baseUrl).host;
  } catch {
    return 'vision-cloud';
  }
}

function visionProviderPayload() {
  const status = visionRouter.getPublicStatus();
  return {
    ...status,
    activeTier: status.tierActive,
    usage: {
      ...status.usage,
      checksToday: status.usage.cloudChecksToday,
    },
  };
}

function serializeZoneRule(rule: VlmZoneRule) {
  return {
    ...rule,
    motionGated: rule.triggerMode === 'motion_gated',
    lastVerdict: rule.lastVerdict
      ? {
          ...rule.lastVerdict,
          triggered: rule.lastVerdict.conditionMet,
          evaluatedAt: rule.lastEvaluatedAt,
        }
      : null,
  };
}

function applyZoneRuleEvaluationEffects(
  rule: VlmZoneRule,
  evaluation: ZoneRuleEvaluationResult,
  frameJpeg: Uint8Array,
) {
  if (evaluation.tier === 'cloud' && evaluation.croppedBytes > 0) {
    airGap.recordExternal(evaluation.croppedBytes, visionCloudDestinationLabel());
  }
  if (!evaluation.shouldAlert) return;

  const alertId = randomUUID();
  const alertMessage = `${rule.name}: ${evaluation.reason}`;
  const room = cameras.profile(rule.cameraId)?.name ?? 'Nursery';
  cameraLastAlertAt.set(rule.cameraId, Date.now());
  spatialEvents.emit({
    id: alertId,
    kind: 'zone_rule_alert',
    nodeId: rule.cameraId,
    room,
    dataTier: 'semantic_only',
    summary: alertMessage,
    payload: {
      ruleId: rule.id,
      ruleName: rule.name,
      zoneLabel: rule.zoneLabel,
      action: rule.action,
      confidence: evaluation.confidence,
      tier: evaluation.tier,
      model: evaluation.model,
    },
    recordedAt: evaluation.evaluatedAt,
  });
  session?.addNurseryEvent({
    id: alertId,
    kind: 'rule',
    message: alertMessage,
    source: 'model',
    detectedAt: evaluation.evaluatedAt,
    frameMs: 0,
    elapsedMs: 0,
  });
  recordSleep(rule.cameraId, 'custom_rule', { timestamp: evaluation.evaluatedAt, detail: alertMessage });

  if (!isAlertsPaused() && rule.action !== 'log_event') {
    void alerts.dispatch({
      id: alertId,
      kind: 'roll',
      title: `Zone Rule: ${rule.name}`,
      message: alertMessage,
      source: 'model',
      detectedAt: evaluation.evaluatedAt,
    }).catch(() => undefined);
    nightShift.dispatchAlert({
      alertId,
      kind: 'zone_rule',
      message: alertMessage,
    });
    if (rule.action === 'camera_chime' && rule.cameraId === activeCameraId &&
        router?.running && session?.snapshot().status === 'online') {
      void playCameraSound(rule.cameraId, 'shush', 5, true).catch(() => undefined);
    } else if (rule.action === 'whatsapp_photo' && whatsapp.getPublicConfig().configured) {
      const photoBuf = Buffer.from(frameJpeg.buffer, frameJpeg.byteOffset, frameJpeg.byteLength);
      void sendWhatsAppPhoto(photoBuf, rule.cameraId, 'Zone rule alert', alertMessage).catch(() => undefined);
    } else if (rule.action === 'pause_other_cameras') {
      nursery?.pauseAlerts(15);
    }
  }
  publish();
}

function handleZoneRuleFrame(jpeg: Buffer, signal: AbortSignal, cameraId?: string) {
  if (!cameraId || zoneRulesInFlight || signal.aborted || shutdown.signal.aborted) return;
  if (visionRouter.getPublicStatus().tierActive === 'unconfigured') return;
  const now = Date.now();
  const dueRules = zoneRules
    .listRules(cameraId)
    .filter((rule) => rule.enabled && now - (lastZoneRuleEvalAt.get(rule.id) ?? -Infinity) >= ZONE_RULE_EVAL_INTERVAL_MS);
  if (dueRules.length === 0) return;

  zoneRulesInFlight = true;
  const frameCopy = new Uint8Array(Buffer.from(jpeg));
  void (async () => {
    for (const rule of dueRules) {
      if (signal.aborted || shutdown.signal.aborted) break;
      if (visionRouter.getPublicStatus().tierActive === 'unconfigured') break;
      const latest = zoneRules.getRule(rule.id);
      if (!latest?.enabled) continue;
      lastZoneRuleEvalAt.set(rule.id, Date.now());
      try {
        const evalSignal = AbortSignal.any([signal, shutdown.signal]);
        const evaluation = await evaluateZoneRule(visionRouter, zoneRules, rule.id, frameCopy, {
          force: false,
          signal: evalSignal,
        });
        applyZoneRuleEvaluationEffects(latest, evaluation, frameCopy);
      } catch {
        // Non-fatal: background zone rule failures must never interrupt live monitoring.
      }
    }
  })().finally(() => {
    zoneRulesInFlight = false;
  });
}

function handlePoseFrame(jpeg: Buffer, signal: AbortSignal, cameraId?: string) {
  if (!poseEnabled || poseInFlight || signal.aborted) return;
  const now = Date.now();
  if (now - lastPoseFrameAt < 500) return;
  lastPoseFrameAt = now;
  poseInFlight = true;
  void poseRuntime.detect(jpeg, now).then((observation) => {
    if (!poseEnabled || signal.aborted) return;
    if (observation) {
      processPoseObservation(cameraId ?? activeCameraId, observation);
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
      if (event.kind === 'checkin') {
        nightShift.onAdultEnteredRoom();
      }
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
        handlePoseFrame(frame.jpeg, signal, id);
        handleZoneRuleFrame(frame.jpeg, signal, id);
      },
      onPositionChange: (position) => recordSleepPosition(id, position),
      alertsPaused: () => monitoring.alertsPaused,
    }),
    onRollEvent: (event) => {
      void alerts.dispatchRollEvent(event).catch(() => undefined);
      nightShift.dispatchAlert({ alertId: event.id, kind: 'roll', message: event.message });
      if (id) {
        cameraLastAlertAt.set(id, Date.now());
        recordSleep(id, 'roll_alert', { timestamp: event.detectedAt, detail: event.message });
        recordSpatialAlert(id, 'roll', event);
      }
    },
    audioRtspUrl: router?.rtspUrl, audioEnabled,
    onAudioLevel: trackSoothingAudio,
    onSoundAlert: (event) => {
      void alerts.dispatchSoundAlert(event).catch(() => undefined);
      nightShift.dispatchAlert({ alertId: event.id, kind: 'sound', message: event.message });
      if (id) {
        cameraLastAlertAt.set(id, Date.now());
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
  '/api/camera/smart-location': ['GET'],
  '/api/camera/smart-location/scan': ['POST'],
  '/api/camera/smart-location/apply': ['POST'],
  '/api/camera/firmware': ['GET'],
  '/api/camera/firmware/check': ['POST'],
  '/api/camera/firmware/install': ['POST'],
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
    recordSoundHistory('silence');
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
    recordSoundHistory(sound);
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
    if (path === '/api/camera/firmware') {
      const targetId = id ?? activeCameraId ?? cameras.selectedId;
      if (!targetId) throw new ThinginoError(400, 'Select a camera first.');
      const profile = cameras.profile(targetId);
      if (!profile) throw new ThinginoError(404, 'Camera not found.');
      const current = firmwareOta.getState(targetId);
      if (current.phase === 'idle' && !current.cameraInfo) {
        const origin = `${profile.scheme}://${profile.host}`;
        const apiKey = cameras.adminApiKey(targetId);
        const checked = await firmwareOta.checkCamera({
          cameraId: targetId,
          origin,
          apiKey,
          fallbackBoard: 'wyze_cam4_t41nq_os04d10_atbm6062s',
          requirePqSignature: true,
        });
        return respond(res, 200, checked);
      }
      return respond(res, 200, current);
    }
    if (path === '/api/camera/firmware/check') {
      const targetId = id ?? activeCameraId ?? cameras.selectedId;
      if (!targetId) throw new ThinginoError(400, 'Select a camera first.');
      const profile = cameras.profile(targetId);
      if (!profile) throw new ThinginoError(404, 'Camera not found.');
      const origin = `${profile.scheme}://${profile.host}`;
      const apiKey = cameras.adminApiKey(targetId);
      const checked = await firmwareOta.checkCamera({
        cameraId: targetId,
        origin,
        apiKey,
        fallbackBoard: 'wyze_cam4_t41nq_os04d10_atbm6062s',
        requirePqSignature: true,
      });
      return respond(res, 200, checked);
    }
    if (path === '/api/camera/firmware/install') {
      const targetId = id ?? activeCameraId ?? cameras.selectedId;
      if (!targetId) throw new ThinginoError(400, 'Select a camera first.');
      const profile = cameras.profile(targetId);
      if (!profile) throw new ThinginoError(404, 'Camera not found.');
      const apiKey = cameras.adminApiKey(targetId);
      if (!apiKey) throw new ThinginoError(401, 'Pair this camera with its admin key before updating firmware.');
      const origin = `${profile.scheme}://${profile.host}`;
      recordAudit({ kind: 'camera_paired', actor: 'Owner', detail: 'Camera OTA firmware update started', cameraId: targetId });
      const state = await firmwareOta.installUpdate({
        cameraId: targetId,
        origin,
        apiKey,
        fallbackBoard: 'wyze_cam4_t41nq_os04d10_atbm6062s',
        requirePqSignature: true,
      });
      return respond(res, 200, state);
    }
    if (path === '/api/camera/smart-location') {
      const requestedId = url.searchParams.get('cameraId') ?? url.searchParams.get('id');
      const targetId = requestedId?.trim() || activeCameraId || cameras.selectedId || 'default';
      const calibrations = smartLocationStore.listCalibrations().map((entry) => ({
        ...entry,
        applied: appliedCalibrations.has(entry.cameraId),
      }));
      let found: ReturnType<SmartLocationStore['getCalibration']>;
      try {
        found = smartLocationStore.getCalibration(targetId);
      } catch (error) {
        throw new ThinginoError(400, error instanceof Error ? error.message : 'Invalid cameraId.');
      }
      const calibration = found
        ? { ...found, applied: appliedCalibrations.has(found.cameraId) }
        : (!requestedId && calibrations[0] ? calibrations[0] : null);
      return respond(res, 200, { calibration, calibrations });
    }
    if (path === '/api/camera/smart-location/scan') {
      const body = await readOptionalJsonBody(req, MAX_SMART_LOCATION_BODY);
      const requestedId = typeof body.cameraId === 'string' && body.cameraId.trim()
        ? body.cameraId.trim()
        : (url.searchParams.get('cameraId') ?? url.searchParams.get('id') ?? activeCameraId ?? cameras.selectedId ?? 'default');
      let frame: { width: number; height: number; luma: Uint8Array };
      if (body.lumaBase64 !== undefined) {
        if (typeof body.lumaBase64 !== 'string' || !body.lumaBase64.trim()) {
          throw new ThinginoError(400, 'Provide a non-empty base64 luma frame.');
        }
        const width = body.width;
        const height = body.height;
        if (typeof width !== 'number' || !Number.isInteger(width) || width < 8 || width > 2048 ||
            typeof height !== 'number' || !Number.isInteger(height) || height < 8 || height > 2048) {
          throw new ThinginoError(400, 'Provide integer width and height between 8 and 2048 for lumaBase64.');
        }
        const cleaned = body.lumaBase64.trim();
        if (cleaned.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
          throw new ThinginoError(400, 'Invalid base64 luma frame.');
        }
        const decoded = Buffer.from(cleaned, 'base64');
        if (decoded.length < width * height) {
          throw new ThinginoError(400, 'Decoded luma frame is smaller than width * height bytes.');
        }
        frame = { width, height, luma: new Uint8Array(decoded.buffer, decoded.byteOffset, width * height) };
      } else if (body.jpegBase64 !== undefined) {
        if (typeof body.jpegBase64 !== 'string' || !body.jpegBase64.trim()) {
          throw new ThinginoError(400, 'Provide a non-empty base64 JPEG image.');
        }
        let cleaned = body.jpegBase64.trim();
        const dataPrefix = 'data:image/jpeg;base64,';
        if (cleaned.startsWith(dataPrefix)) cleaned = cleaned.slice(dataPrefix.length);
        cleaned = cleaned.replace(/[\r\n]/g, '');
        if (!cleaned || cleaned.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
          throw new ThinginoError(400, 'Invalid base64 JPEG image.');
        }
        const jpegBytes = new Uint8Array(Buffer.from(cleaned, 'base64'));
        const targetW = typeof body.width === 'number' && Number.isInteger(body.width) && body.width >= 16 && body.width <= 640
          ? body.width : 160;
        const targetH = typeof body.height === 'number' && Number.isInteger(body.height) && body.height >= 16 && body.height <= 640
          ? body.height : 120;
        try {
          frame = await decodeJpegToLuma(jpegBytes, targetW, targetH);
        } catch (error) {
          throw new ThinginoError(400, error instanceof Error ? error.message : 'Could not decode JPEG image.');
        }
      } else {
        const jpeg = await latestAvailableSnapshotJpeg();
        if (!jpeg) {
          throw new ThinginoError(
            400,
            'No camera image available yet. Provide jpegBase64 or lumaBase64, or wait for a live camera frame.',
          );
        }
        try {
          frame = await decodeJpegToLuma(new Uint8Array(jpeg.buffer, jpeg.byteOffset, jpeg.byteLength));
        } catch (error) {
          throw new ThinginoError(400, error instanceof Error ? error.message : 'Could not decode live camera JPEG.');
        }
      }

      const poseHints: CalibrationPoseHint[] = [];
      if (Array.isArray(body.poseHints)) {
        for (const hint of body.poseHints) {
          if (hint && typeof hint === 'object' && !Array.isArray(hint)) {
            poseHints.push(hint as CalibrationPoseHint);
          }
        }
      }
      if (poseHints.length === 0) {
        poseHints.push(...buildLatestPoseHints());
      }

      let saved;
      try {
        const calibration = analyzeSmartLocation(requestedId, {
          width: frame.width,
          height: frame.height,
          luma: frame.luma,
          ...(poseHints.length > 0 ? { poseHints } : {}),
        });
        saved = smartLocationStore.saveCalibration(calibration);
      } catch (error) {
        throw new ThinginoError(400, error instanceof Error ? error.message : 'Could not analyze camera location.');
      }
      appliedCalibrations.delete(saved.cameraId);
      crdtSync.put('calibrations', saved.cameraId, saved);
      return respond(res, 200, { calibration: { ...saved, applied: false } });
    }
    if (path === '/api/camera/smart-location/apply') {
      const body = await readOptionalJsonBody(req);
      const requestedId = typeof body.cameraId === 'string' && body.cameraId.trim()
        ? body.cameraId.trim()
        : (url.searchParams.get('cameraId') ?? url.searchParams.get('id') ?? activeCameraId ?? cameras.selectedId ?? 'default');
      let calibration: ReturnType<SmartLocationStore['getCalibration']>;
      try {
        calibration = smartLocationStore.getCalibration(requestedId);
      } catch (error) {
        throw new ThinginoError(400, error instanceof Error ? error.message : 'Invalid cameraId.');
      }
      if (!calibration) {
        throw new ThinginoError(404, 'No saved Smart Location calibration found for this camera. Run a scan first.');
      }
      const rawRoi = calibration.cribRoi;
      const clampedW = Math.max(0.1, Math.min(1, rawRoi.width));
      const clampedH = Math.max(0.1, Math.min(1, rawRoi.height));
      const rx = Math.round(Math.max(0, Math.min(1 - clampedW, rawRoi.x)) * 10_000) / 10_000;
      const ry = Math.round(Math.max(0, Math.min(1 - clampedH, rawRoi.y)) * 10_000) / 10_000;
      const rw = Math.floor(Math.max(0.1, Math.min(clampedW, 1 - rx)) * 10_000) / 10_000;
      const rh = Math.floor(Math.max(0.1, Math.min(clampedH, 1 - ry)) * 10_000) / 10_000;
      const updatedConfig = await nurseryConfigs.update(calibration.cameraId, {
        cribRoi: { x: rx, y: ry, w: rw, h: rh },
      });
      if (activeCameraId === calibration.cameraId) {
        const detector = modelFor(updatedConfig.cribRoi);
        if (nursery?.setConfig(updatedConfig)) session?.setDetector(detector);
        const { previewOnly, effectiveSampleMs } = liveSampling(detector, updatedConfig.gesturesEnabled);
        session?.setSampling(effectiveSampleMs, previewOnly);
      }
      safetyGuardian.updateConfig({ railLineY: calibration.railLineY });
      appliedCalibrations.add(calibration.cameraId);
      const appliedCalibration = { ...calibration, applied: true };
      crdtSync.put('calibrations', calibration.cameraId, appliedCalibration);
      publish();
      return respond(res, 200, { applied: true, calibration: appliedCalibration });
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
  '/api/nursery/sleep-recipe': ['GET'],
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
  '/api/nursery/shift': ['GET', 'POST'],
  '/api/nursery/shift/ack': ['POST'],
  '/api/nursery/shift/escalate': ['POST'],
  '/api/nursery/care': ['GET', 'POST'],
  '/api/nursery/zones': ['GET', 'POST'],
  '/api/nursery/heatmap': ['GET'],
  '/api/nursery/heatmap/reset': ['POST'],
  '/api/nursery/sleep-stage': ['GET'],
  '/api/nursery/sounds': ['GET', 'POST'],
  '/api/nursery/autopilot': ['GET', 'POST'],
  '/api/nursery/biometrics': ['GET'],
  '/api/nursery/rppg/sample': ['POST'],
  '/api/nursery/sonar': ['POST'],
  '/api/nursery/ear-safety/calibrate': ['POST'],
  '/api/nursery/safety-guardian': ['GET', 'POST'],
  '/api/nursery/cry-biometrics': ['GET'],
  '/api/nursery/cry-biometrics/analyze': ['POST'],
  '/api/nursery/cry-biometrics/feedback': ['POST'],
  '/api/nursery/whisper': ['GET'],
  '/api/nursery/whisper/config': ['POST'],
  '/api/nursery/whisper/command': ['POST'],
  '/api/nursery/morning-recap': ['GET'],
  '/api/guests': ['GET', 'POST'],
  '/api/guests/revoke': ['POST'],
};

const MAX_FRAME_SEND_BODY = Math.ceil(MAX_FAMILY_FRAME_MEDIA_BYTES / 3) * 4 + 16 * 1024;
const MAX_SOUND_TRAIN_BODY = 4 * 1024 * 1024;
const MAX_WAVE4_AUDIO_BODY = 4 * 1024 * 1024;
const MAX_SMART_LOCATION_BODY = 8 * 1024 * 1024;
const MAX_ZONE_RULE_IMAGE_BODY = 8 * 1024 * 1024;
const MAX_ZONE_RULE_PATCH_BODY = 16 * 1024;
const MAX_SYNC_MERGE_BODY = 4 * 1024 * 1024;
const SAFETY_GUARDIAN_CONFIG_KEYS: ReadonlyArray<keyof SafetyGuardianConfig> = [
  'railLineY', 'climbVelocityThresholdPerSec', 'climbPredictHorizonSec', 'occlusionSeconds', 'cooldownSeconds',
];
const CRY_FEEDBACK_ALIASES: Readonly<Record<string, CryFeedbackMood>> = {
  hungry: 'hungry',
  overtired: 'overtired',
  tired: 'overtired',
  sleepy: 'overtired',
  discomfort: 'discomfort',
  diaper: 'discomfort',
  pain: 'discomfort',
  gas_burp: 'gas_burp',
  gas: 'gas_burp',
  burp: 'gas_burp',
  babble_happy: 'babble_happy',
  babble: 'babble_happy',
  happy: 'babble_happy',
};
const NEUTRAL_CRY_FEATURES: CryAcousticFeatures = {
  f0Hz: 420,
  f0Variability: 0.05,
  hyperPhonationRatio: 0.2,
  voicedDutyCycle: 0.5,
  rmsDb: -22,
  spectralTilt: -6,
  onsetSharpness: 0.25,
};

function decodeFloat32Echo(raw: unknown): Float32Array {
  if (Array.isArray(raw)) {
    if (raw.length === 0 || raw.length > 512_000) {
      throw new ThinginoError(400, 'Echo array must contain between 1 and 512,000 samples.');
    }
    const out = new Float32Array(raw.length);
    for (let i = 0; i < raw.length; i++) {
      const value = raw[i];
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new ThinginoError(400, 'Echo samples must contain only finite numbers.');
      }
      out[i] = value;
    }
    return out;
  }
  if (typeof raw === 'string') {
    const cleaned = raw.trim();
    if (!cleaned || cleaned.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
      throw new ThinginoError(400, 'Echo payload must be valid base64 Float32 PCM.');
    }
    const buf = Buffer.from(cleaned, 'base64');
    if (buf.length < 4 || buf.length % 4 !== 0) {
      throw new ThinginoError(400, 'Base64 Float32 echo payload must be a non-empty multiple of 4 bytes.');
    }
    const count = buf.length / 4;
    if (count > 512_000) throw new ThinginoError(413, 'Echo frame is too large.');
    const out = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      const value = buf.readFloatLE(i * 4);
      if (!Number.isFinite(value)) throw new ThinginoError(400, 'Echo samples must contain only finite numbers.');
      out[i] = value;
    }
    return out;
  }
  throw new ThinginoError(400, 'Provide echo as a numeric array or base64 Float32 string.');
}

function decodeAudioPcm(raw: unknown, encoding?: unknown): Float32Array | Int16Array {
  const enc = typeof encoding === 'string' ? encoding.trim().toLowerCase() : undefined;
  if (Array.isArray(raw)) {
    if (raw.length === 0 || raw.length > 512_000) {
      throw new ThinginoError(400, 'Audio samples must contain between 1 and 512,000 numbers.');
    }
    let maxAbs = 0;
    for (const value of raw) {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new ThinginoError(400, 'Audio samples must contain only finite numbers.');
      }
      const abs = Math.abs(value);
      if (abs > maxAbs) maxAbs = abs;
    }
    if (enc === 'int16' || enc === 's16le' || (!enc && maxAbs > 1.0001)) {
      const out = new Int16Array(raw.length);
      for (let i = 0; i < raw.length; i++) {
        out[i] = Math.round(Math.max(-32768, Math.min(32767, raw[i] as number)));
      }
      return out;
    }
    const out = new Float32Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw[i] as number;
    return out;
  }
  if (typeof raw === 'string') {
    const cleaned = raw.trim();
    if (!cleaned || cleaned.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
      throw new ThinginoError(400, 'Audio payload must be valid base64 PCM.');
    }
    const buf = Buffer.from(cleaned, 'base64');
    if (buf.length < 2) throw new ThinginoError(400, 'Audio payload must not be empty.');
    if (enc === 'float32' || enc === 'f32le') {
      if (buf.length < 4 || buf.length % 4 !== 0) {
        throw new ThinginoError(400, 'Float32 base64 PCM must be a multiple of 4 bytes.');
      }
      const count = buf.length / 4;
      if (count > 512_000) throw new ThinginoError(413, 'Audio sample buffer is too large.');
      const out = new Float32Array(count);
      for (let i = 0; i < count; i++) out[i] = buf.readFloatLE(i * 4);
      return out;
    }
    const count = Math.floor(buf.length / 2);
    if (count === 0) throw new ThinginoError(400, 'Int16 base64 PCM must contain at least one sample.');
    if (count > 512_000) throw new ThinginoError(413, 'Audio sample buffer is too large.');
    const out = new Int16Array(count);
    for (let i = 0; i < count; i++) out[i] = buf.readInt16LE(i * 2);
    return out;
  }
  throw new ThinginoError(400, 'Provide samples as a numeric array or base64 PCM string.');
}

function buildLatestPoseHints(): CalibrationPoseHint[] {
  const obs = lastPoseObservation;
  if (!obs?.bbox) return [];
  const headYs: number[] = [];
  const hipYs: number[] = [];
  for (const kp of obs.keypoints) {
    if (kp.confidence < 0.2) continue;
    if (kp.name === 'nose' || kp.name === 'leftEye' || kp.name === 'rightEye') {
      headYs.push(kp.y);
    } else if (kp.name === 'leftHip' || kp.name === 'rightHip') {
      hipYs.push(kp.y);
    }
  }
  const headY = headYs.length > 0 ? headYs.reduce((sum, y) => sum + y, 0) / headYs.length : undefined;
  const hipY = hipYs.length > 0 ? hipYs.reduce((sum, y) => sum + y, 0) / hipYs.length : undefined;
  return [{
    bbox: obs.bbox,
    ...(headY !== undefined ? { headY } : {}),
    ...(hipY !== undefined ? { hipY } : {}),
  }];
}

async function latestLiveCameraJpeg(): Promise<Buffer | undefined> {
  const live = currentCameraPhoto();
  if (live) return live;
  if (activeRtsp) {
    return await captureLivePhoto(activeRtsp.url, activeRtsp.lifetime.signal).catch(() => undefined);
  }
  return undefined;
}

function decodeJpegBase64(raw: unknown): Uint8Array {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new ThinginoError(400, 'Provide a non-empty base64 JPEG image.');
  }
  let cleaned = raw.trim();
  const dataPrefix = /^data:image\/jpe?g;base64,/i;
  if (dataPrefix.test(cleaned)) cleaned = cleaned.replace(dataPrefix, '');
  cleaned = cleaned.replace(/[\r\n\s]/g, '');
  if (!cleaned || cleaned.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    throw new ThinginoError(400, 'Invalid base64 JPEG image.');
  }
  const decoded = Buffer.from(cleaned, 'base64');
  if (decoded.length < 4 || decoded[0] !== 0xff || decoded[1] !== 0xd8) {
    throw new ThinginoError(400, 'Input image is not a valid JPEG.');
  }
  return new Uint8Array(decoded.buffer, decoded.byteOffset, decoded.byteLength);
}

async function latestAvailableSnapshotJpeg(): Promise<Buffer | undefined> {
  let jpeg = currentCameraPhoto();
  if (!jpeg && activeRtsp) {
    jpeg = await captureLivePhoto(activeRtsp.url, activeRtsp.lifetime.signal).catch(() => undefined);
  }
  if (!jpeg) {
    const savedPhotos = await photos.list().catch(() => []);
    const latest = savedPhotos[0];
    if (latest) {
      const stored = await photos.read(latest.id).catch(() => null);
      if (stored) jpeg = stored.jpeg;
    }
  }
  return jpeg;
}

function buildEarSafetyPayload() {
  const status = earSafetyMonitor.getStatus();
  return {
    ...status,
    status: status.tier,
    peakDba: earPeakDba > 0 ? Math.round(earPeakDba * 100) / 100 : status.currentDba,
  };
}

function buildBiometricsResponse() {
  const rppg = rppgMonitor.estimate();
  const sonarReading = sonarProcessor.getLatestReading();
  const earSafety = buildEarSafetyPayload();
  const guardianState = safetyGuardian.getState();
  const faceOccluded = guardianState.faceOccludedSeconds > 0;
  const guardianStatus = faceOccluded
    ? 'Occlusion Alert'
    : guardianState.climbRiskScore > 0.5
      ? 'Climb Risk'
      : 'Clear';
  const guardianSummary = guardianState.lastAlert?.message
    ?? (faceOccluded
      ? 'Possible face coverage detected near mattress.'
      : guardianState.climbRiskScore > 0.5
        ? 'Elevated rail proximity — keep watch.'
        : 'Crib rail clear & breathing airway unobstructed.');
  return {
    rppg,
    sonar: {
      enabled: sonarEnabled,
      reading: sonarReading,
      presence: sonarReading.presence,
      targetRangeMeters: sonarReading.targetRangeMeters,
      breathingBpm: sonarReading.breathingBpm,
      motionLevel: sonarReading.motionLevel,
      snrDb: sonarReading.snrDb,
      status: sonarEnabled ? (sonarReading.presence ? 'Active' : 'Scanning') : 'Standby',
    },
    earSafety,
    safetyGuardian: guardianState,
    guardian: {
      ...guardianState,
      faceOccluded,
      status: guardianStatus,
      summary: guardianSummary,
    },
  };
}

function whisperStatePayload() {
  const state = whisperEngine.getState();
  return {
    ...state,
    recent: state.recentCommands.map((cmd, index) => ({
      id: `whisper-${index}-${cmd.recordedAt}`,
      transcript: cmd.transcript,
      action: cmd.action,
      createdAt: cmd.recordedAt,
      recordedAt: cmd.recordedAt,
    })),
  };
}

function mapWhisperSoothePreset(preset: string): SoothingSelection | CurtainSoundKind {
  switch (preset) {
    case 'brown_noise': return 'brown';
    case 'pink_noise': return 'pink';
    case 'white_noise': return 'white_noise';
    case 'rain':
    case 'ocean': return 'rain';
    case 'heartbeat': return 'womb';
    case 'lullaby': return 'lullaby';
    default: return 'shush';
  }
}
const AUTOPILOT_CONFIG_KEYS = new Set<keyof CircadianConfig>([
  'enabled', 'bedtimeHour', 'wakeHour', 'targetTempMinF', 'targetTempMaxF',
  'targetHumidityMinPct', 'targetHumidityMaxPct', 'deviceCooldownSeconds',
  'lightTopic', 'fanTopic', 'humidifierTopic',
]);

function decodeSoundSamples(rawSamples: unknown, encoding?: unknown): SoundPcmInput[] {
  if (!Array.isArray(rawSamples) || rawSamples.length === 0 || rawSamples.length > 20) {
    throw new ThinginoError(400, 'Provide between 1 and 20 audio samples.');
  }
  const normalizedEncoding = typeof encoding === 'string' ? encoding.trim().toLowerCase() : undefined;
  const forceFloat32 = normalizedEncoding === 'f32le' || normalizedEncoding === 'float32';
  const decoded: SoundPcmInput[] = [];

  for (const item of rawSamples) {
    if (typeof item === 'string') {
      const cleaned = item.trim();
      if (!cleaned || cleaned.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
        throw new ThinginoError(400, 'Each base64 audio sample must be valid base64 PCM.');
      }
      const buf = Buffer.from(cleaned, 'base64');
      if (buf.length < 2) {
        throw new ThinginoError(400, 'Each audio sample must contain PCM audio data.');
      }
      if (forceFloat32) {
        const count = Math.floor(buf.length / 4);
        const pcm = new Int16Array(count);
        for (let i = 0; i < count; i++) {
          const sample = buf.readFloatLE(i * 4);
          const clamped = Number.isFinite(sample) ? Math.max(-1, Math.min(1, sample)) : 0;
          pcm[i] = Math.round(clamped * 32767);
        }
        decoded.push(pcm);
      } else {
        decoded.push(buf);
      }
    } else if (Array.isArray(item)) {
      if (item.length === 0 || item.length > 512_000) {
        throw new ThinginoError(400, 'Each numeric audio sample array must be non-empty.');
      }
      let maxAbs = 0;
      for (const value of item) {
        if (typeof value !== 'number' || !Number.isFinite(value)) {
          throw new ThinginoError(400, 'Audio samples must contain only finite numbers.');
        }
        const abs = Math.abs(value);
        if (abs > maxAbs) maxAbs = abs;
      }
      const isNormalizedFloat = forceFloat32 || (maxAbs > 0 && maxAbs <= 1.0001);
      const pcm = new Int16Array(item.length);
      for (let i = 0; i < item.length; i++) {
        const value = item[i] as number;
        pcm[i] = isNormalizedFloat
          ? Math.round(Math.max(-1, Math.min(1, value)) * 32767)
          : Math.round(Math.max(-32768, Math.min(32767, value)));
      }
      decoded.push(pcm);
    } else {
      throw new ThinginoError(400, 'Each audio sample must be a numeric array or base64 PCM string.');
    }
  }

  return decoded;
}

function buildDirectorSignals(nowMs = Date.now()): CameraActivitySignal[] {
  const list = cameras.list();
  const signals: CameraActivitySignal[] = list.map((cam) => {
    const isActive = cam.id === activeCameraId;
    const online = isActive && session?.snapshot().status === 'online';
    return {
      cameraId: cam.id,
      online,
      motionLevel: cameraMotionEnergy.get(cam.id) ?? 0,
      audioDb: isActive && activeAudio ? activeAudio.level.db : -60,
      hasAlert: nowMs - (cameraLastAlertAt.get(cam.id) ?? -Infinity) < 30_000,
      hasPose: isActive && Boolean(lastPoseObservation?.bbox),
      updatedAtMs: nowMs,
    };
  });
  if (activeCameraId && !signals.some((signal) => signal.cameraId === activeCameraId)) {
    signals.push({
      cameraId: activeCameraId,
      online: session?.snapshot().status === 'online',
      motionLevel: cameraMotionEnergy.get(activeCameraId) ?? 0,
      audioDb: activeAudio ? activeAudio.level.db : -60,
      hasAlert: nowMs - (cameraLastAlertAt.get(activeCameraId) ?? -Infinity) < 30_000,
      hasPose: Boolean(lastPoseObservation?.bbox),
      updatedAtMs: nowMs,
    });
  }
  return signals;
}

async function readOptionalJsonBody(req: IncomingMessage, limit = 8 * 1024): Promise<Record<string, unknown>> {
  if (req.headers['content-length'] === '0' ||
      (req.headers['content-length'] === undefined && req.headers['transfer-encoding'] === undefined)) {
    return {};
  }
  const body = await readCameraBody(req, limit);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ThinginoError(400, 'Expected a JSON object.');
  }
  return body as Record<string, unknown>;
}

async function buildSpatialQaContext(requestedCameraId?: string): Promise<SpatialQaContext> {
  const cameraId = requestedCameraId ?? activeCameraId ?? cameras.selectedId;
  const camera = cameraId ? cameras.profile(cameraId) : undefined;
  const [sleepEntries, clips, careEvents, careSummary] = await Promise.all([
    cameraId ? sleepLog.read(cameraId) : Promise.resolve([]),
    cameraId ? clipStore.list(cameraId) : clipStore.list(),
    careLog.recent(48, 200),
    careLog.summarizeForDossier(48),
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
    careEvents,
    careSummary,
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
  const [sleepEntries, clips, careSummary] = await Promise.all([
    sleepLog.read(camera.id),
    clipStore.list(camera.id),
    careLog.summarizeForDossier(windowHours),
  ]);
  const now = Date.now();
  const dossier = buildPediatricDossier({
    cameraName: camera.name, windowHours, generatedAt: now, sleepEntries, clips,
    sleepCoach: coachReport(sleepEntries, now, undefined, Math.max(7, windowHours / 24)),
    climate: climateCameraId === camera.id ? climate.latest() ?? undefined : undefined,
    breathing: activeCameraId === camera.id ? nursery?.breathing : undefined,
    careSummary,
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
    url.pathname === '/api/nursery/morning-recap' ||
    url.pathname === '/api/nursery/timelapse/video' ||
    url.pathname === '/api/nursery/morning-reel/video'
  );
  if (!sameOrigin(req, allowDirect) || (write && !localViewer(req))) {
    return respond(res, 403, { error: 'Open nursery settings from the local viewer.' });
  }
  const clipId = /^\/api\/nursery\/voice-clips\/([a-f0-9-]{8,64})$/.exec(url.pathname)?.[1];
  const careEntryId = /^\/api\/nursery\/care\/([A-Za-z0-9_-]{1,128})$/.exec(url.pathname)?.[1];
  const zoneId = /^\/api\/nursery\/zones\/([A-Za-z0-9_-]{1,128})$/.exec(url.pathname)?.[1];
  const soundId = /^\/api\/nursery\/sounds\/([a-zA-Z0-9_-]{1,64})$/.exec(url.pathname)?.[1];
  const methods = (clipId || careEntryId || zoneId || soundId)
    ? ['DELETE']
    : Object.hasOwn(nurseryRoutes, url.pathname) ? nurseryRoutes[url.pathname] : undefined;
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
    if (careEntryId) {
      if (!await careLog.deleteEntry(careEntryId)) return respond(res, 404, { error: 'Care log entry not found.' });
      crdtSync.remove('care_log', careEntryId);
      return respond(res, 200, { deleted: true, id: careEntryId });
    }
    if (zoneId) {
      if (!smartZones.deleteZone(zoneId)) return respond(res, 404, { error: 'Smart zone not found.' });
      crdtSync.remove('smart_zones', zoneId);
      return respond(res, 200, { deleted: true, id: zoneId });
    }
    if (soundId) {
      if (!soundLearner.deleteProfile(soundId)) return respond(res, 404, { error: 'Sound profile not found.' });
      customSoundMeta.delete(soundId);
      return respond(res, 200, { deleted: true, id: soundId });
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
        whisperPausedUntilMs = Date.now() + minutes * 60_000;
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
      case '/api/nursery/sleep-recipe': {
        const requested = url.searchParams.get('cameraId') ?? url.searchParams.get('id');
        if (requested && !cameras.profile(requested)) throw new ThinginoError(404, 'Choose a saved camera.');
        const cameraId = requested ?? activeCameraId ?? cameras.selectedId;
        const daysParam = url.searchParams.get('days');
        const days = daysParam === null ? 30 : Number(daysParam);
        if (!Number.isFinite(days) || days <= 0 || days > 90) {
          throw new ThinginoError(400, 'Choose a sleep recipe window between 1 and 90 days.');
        }
        const now = Date.now();
        const cutoff = now - days * 24 * 3_600_000;
        const allEntries = cameraId ? await sleepLog.read(cameraId) : [];
        const sleepEntries = allEntries.filter(({ timestamp }) => Date.parse(timestamp) >= cutoff);
        const coach = analyzeSleepCoach(sleepEntries, { now });
        return respond(res, 200, analyzeSleepRecipe({
          sleepEntries,
          sessions: coach.sessions,
          soundHistory,
          now,
        }));
      }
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
      case '/api/nursery/shift': {
        if (!write) return respond(res, 200, nightShift.getState());
        const body = await readCameraBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new ThinginoError(400, 'Enter night-shift settings.');
        }
        nightShift.updateConfig(body as Partial<NightShiftConfig>);
        const shiftState = nightShift.getState();
        crdtSync.put('night_shift', 'state', shiftState);
        publish();
        return respond(res, 200, shiftState);
      }
      case '/api/nursery/shift/ack': {
        const body = await readOptionalJsonBody(req);
        const alertId = typeof body.alertId === 'string' && body.alertId.trim() ? body.alertId.trim() : 'all';
        const caregiver = typeof body.caregiver === 'string' && body.caregiver.trim() ? body.caregiver.trim() : 'parent';
        const reason = typeof body.reason === 'string' ? body.reason : undefined;
        const acknowledged = nightShift.acknowledge(alertId, caregiver, reason);
        const shiftState = nightShift.getState();
        crdtSync.put('night_shift', 'state', shiftState);
        publish();
        return respond(res, 200, { acknowledged, state: shiftState });
      }
      case '/api/nursery/shift/escalate': {
        const body = await readOptionalJsonBody(req);
        const alertId = typeof body.alertId === 'string' && body.alertId.trim() ? body.alertId.trim() : randomUUID();
        const kind = typeof body.kind === 'string' && body.kind.trim()
          ? body.kind.trim()
          : (typeof body.source === 'string' && body.source.trim() ? body.source.trim() : 'caregiver_escalation');
        const message = typeof body.message === 'string' && body.message.trim()
          ? body.message.trim()
          : (typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : 'Caregiver shift escalation requested.');
        const escalation = nightShift.dispatchAlert({ alertId, kind, message });
        const detectedAt = new Date().toISOString();
        if (!escalation) {
          void alerts.dispatch({
            id: alertId,
            kind: 'sound',
            title: 'Caregiver Escalation',
            message,
            source: 'model',
            detectedAt,
          }).catch(() => undefined);
          session?.addNurseryEvent({
            id: randomUUID(),
            kind: 'rule',
            message,
            source: 'model',
            detectedAt,
            frameMs: 0,
            elapsedMs: 0,
          });
        }
        spatialEvents.emit({
          id: alertId,
          kind: 'shift_escalation',
          nodeId: activeCameraId ?? 'monitor',
          room: (activeCameraId && cameras.profile(activeCameraId)?.name) ?? 'Nursery',
          dataTier: 'semantic_only',
          summary: message,
          payload: { alertId, kind },
          recordedAt: detectedAt,
        });
        const shiftState = nightShift.getState();
        crdtSync.put('night_shift', 'state', shiftState);
        publish();
        return respond(res, 200, {
          escalated: true,
          alertId,
          kind,
          message,
          escalation,
          state: shiftState,
        });
      }
      case '/api/nursery/care': {
        if (!write) {
          const hours = Number(url.searchParams.get('hours') ?? 48);
          const limit = Number(url.searchParams.get('limit') ?? 100);
          if (!Number.isFinite(hours) || hours <= 0 || hours > 720) {
            throw new ThinginoError(400, 'Choose a care log window between 1 and 720 hours.');
          }
          if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
            throw new ThinginoError(400, 'Choose a care log limit between 1 and 1000.');
          }
          const [entries, summary] = await Promise.all([
            careLog.recent(hours, limit),
            careLog.summarizeForDossier(hours),
          ]);
          return respond(res, 200, { entries, summary });
        }
        const body = await readCameraBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new ThinginoError(400, 'Enter a care log entry.');
        }
        const payload = body as Record<string, unknown>;
        if (typeof payload.text === 'string' && payload.text.trim()) {
          const recordedBy = typeof payload.recordedBy === 'string' && payload.recordedBy.trim()
            ? payload.recordedBy.trim()
            : (typeof payload.source === 'string' && payload.source.trim() ? payload.source.trim() : actor);
          const recordedAt = typeof payload.recordedAt === 'string' ? payload.recordedAt : undefined;
          const entry = await careLog.logFromText(payload.text, {
            recordedBy,
            ...(recordedAt !== undefined && { recordedAt }),
          });
          crdtSync.put('care_log', entry.id, entry);
          return respond(res, 201, { entry });
        }
        const entry = await careLog.logStructured(payload as unknown as StructuredCareInput);
        crdtSync.put('care_log', entry.id, entry);
        return respond(res, 201, { entry });
      }
      case '/api/nursery/zones': {
        if (!write) {
          const cameraId = url.searchParams.get('cameraId') ?? undefined;
          return respond(res, 200, { zones: smartZones.listZones(cameraId) });
        }
        const body = await readCameraBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new ThinginoError(400, 'Enter smart zone settings.');
        }
        const raw = body as Record<string, unknown>;
        const cameraId = typeof raw.cameraId === 'string' && raw.cameraId.trim()
          ? raw.cameraId.trim()
          : (activeCameraId ?? cameras.selectedId ?? 'default');
        const zone = smartZones.upsertZone({
          ...(typeof raw.id === 'string' ? { id: raw.id } : {}),
          cameraId,
          name: raw.name as string,
          kind: raw.kind as SmartZoneInput['kind'],
          points: raw.points as SmartZoneInput['points'],
          enabled: typeof raw.enabled === 'boolean' ? raw.enabled : true,
          cooldownSeconds: typeof raw.cooldownSeconds === 'number' ? raw.cooldownSeconds : 30,
        });
        crdtSync.put('smart_zones', zone.id, zone);
        return respond(res, 201, { zone });
      }
      case '/api/nursery/heatmap': {
        const cameraId = url.searchParams.get('cameraId') ?? undefined;
        return respond(res, 200, {
          heatmap: heatmapFor(cameraId).getSnapshot(),
          sleepStage: sleepStageFor(cameraId).estimate(),
        });
      }
      case '/api/nursery/heatmap/reset': {
        const body = await readOptionalJsonBody(req);
        const cameraId = typeof body.cameraId === 'string'
          ? body.cameraId
          : (url.searchParams.get('cameraId') ?? undefined);
        const tracker = heatmapFor(cameraId);
        tracker.reset();
        return respond(res, 200, { reset: true, heatmap: tracker.getSnapshot() });
      }
      case '/api/nursery/sleep-stage': {
        const cameraId = url.searchParams.get('cameraId') ?? undefined;
        return respond(res, 200, sleepStageFor(cameraId).estimate());
      }
      case '/api/nursery/sounds': {
        if (!write) return respond(res, 200, { profiles: soundLearner.listProfiles() });
        const body = await readCameraBody(req, MAX_SOUND_TRAIN_BODY);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new ThinginoError(400, 'Enter a custom sound profile to train.');
        }
        const raw = body as Record<string, unknown>;
        const decoded = decodeSoundSamples(raw.samples, raw.encoding);
        const profile = soundLearner.trainSound(raw.name as string, decoded, {
          ...(typeof raw.id === 'string' ? { id: raw.id } : {}),
          ...(typeof raw.sampleRate === 'number' ? { sampleRate: raw.sampleRate } : {}),
          ...(typeof raw.threshold === 'number' ? { threshold: raw.threshold } : {}),
        });
        const meta: { action?: string; alertMessage?: string; cooldownSeconds?: number } = {};
        if (typeof raw.action === 'string' && raw.action.trim()) meta.action = raw.action.trim();
        if (typeof raw.alertMessage === 'string' && raw.alertMessage.trim()) meta.alertMessage = raw.alertMessage.trim();
        if (typeof raw.cooldownSeconds === 'number' && Number.isFinite(raw.cooldownSeconds) && raw.cooldownSeconds >= 0) {
          meta.cooldownSeconds = raw.cooldownSeconds;
        }
        if (Object.keys(meta).length > 0) customSoundMeta.set(profile.id, meta);
        return respond(res, 201, { profile });
      }
      case '/api/nursery/autopilot': {
        if (!write) {
          return respond(res, 200, {
            config: autopilot.getConfig(),
            phase: autopilot.getPhase(),
            deviceState: autopilot.getDeviceState(),
            recentActions: autopilot.getRecentActions(),
          });
        }
        const body = await readCameraBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new ThinginoError(400, 'Enter circadian autopilot settings.');
        }
        const raw = body as Record<string, unknown>;
        const patch: Partial<CircadianConfig> = {};
        let hasPatch = false;
        for (const key of AUTOPILOT_CONFIG_KEYS) {
          if (Object.hasOwn(raw, key)) {
            (patch as Record<string, unknown>)[key] = raw[key];
            hasPatch = true;
          }
        }
        if (hasPatch) autopilot.updateConfig(patch);

        let evaluation: ReturnType<CircadianAutopilot['evaluate']> | undefined;
        if (raw.evaluate === true) {
          const latestClimate = climate.latest();
          const sourceInputs = raw.inputs && typeof raw.inputs === 'object' && !Array.isArray(raw.inputs)
            ? (raw.inputs as Record<string, unknown>)
            : raw;
          const evalInputs: AutopilotInputs = {
            ...(typeof sourceInputs.nowMs === 'number' && { nowMs: sourceInputs.nowMs }),
            ...(typeof sourceInputs.isSleeping === 'boolean' && { isSleeping: sourceInputs.isSleeping }),
            ...(typeof sourceInputs.justWokeUp === 'boolean' && { justWokeUp: sourceInputs.justWokeUp }),
            ...(typeof sourceInputs.tempF === 'number'
              ? { tempF: sourceInputs.tempF }
              : latestClimate?.tempF !== undefined && !latestClimate.stale
                ? { tempF: latestClimate.tempF }
                : {}),
            ...(typeof sourceInputs.humidityPct === 'number'
              ? { humidityPct: sourceInputs.humidityPct }
              : latestClimate?.humidityPct !== undefined && !latestClimate.stale
                ? { humidityPct: latestClimate.humidityPct }
                : {}),
            ...(typeof sourceInputs.ambientDb === 'number'
              ? { ambientDb: sourceInputs.ambientDb }
              : activeAudio
                ? { ambientDb: activeAudio.level.db }
                : {}),
          };
          evaluation = autopilot.evaluate(evalInputs);
        }
        return respond(res, 200, {
          config: autopilot.getConfig(),
          phase: autopilot.getPhase(),
          deviceState: autopilot.getDeviceState(),
          recentActions: autopilot.getRecentActions(),
          ...(evaluation !== undefined && { evaluation }),
        });
      }
      case '/api/nursery/biometrics': {
        return respond(res, 200, buildBiometricsResponse());
      }
      case '/api/nursery/rppg/sample': {
        const body = await readCameraBody(req, MAX_WAVE4_AUDIO_BODY);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new ThinginoError(400, 'Enter rPPG RGB sample values.');
        }
        const raw = body as Record<string, unknown>;
        const pushOne = (item: Record<string, unknown>) => {
          const r = item.r;
          const g = item.g;
          const b = item.b;
          if (typeof r !== 'number' || !Number.isFinite(r) ||
              typeof g !== 'number' || !Number.isFinite(g) ||
              typeof b !== 'number' || !Number.isFinite(b)) {
            throw new ThinginoError(400, 'r, g, and b must be finite numbers.');
          }
          const timestampMs = typeof item.timestampMs === 'number' && Number.isFinite(item.timestampMs)
            ? item.timestampMs
            : Date.now();
          const sample: RppgSample = {
            timestampMs,
            r,
            g,
            b,
            ...(typeof item.motionEnergy === 'number' && Number.isFinite(item.motionEnergy)
              ? { motionEnergy: item.motionEnergy }
              : {}),
            ...(typeof item.roiCoverage === 'number' && Number.isFinite(item.roiCoverage)
              ? { roiCoverage: item.roiCoverage }
              : {}),
          };
          return rppgMonitor.pushSample(sample);
        };
        if (raw.reset === true) rppgMonitor.reset();
        let rppg;
        if (Array.isArray(raw.samples)) {
          if (raw.samples.length === 0 || raw.samples.length > 2_000) {
            throw new ThinginoError(400, 'Provide between 1 and 2,000 rPPG samples.');
          }
          for (const entry of raw.samples) {
            if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
              throw new ThinginoError(400, 'Each rPPG sample must be an object.');
            }
            rppg = pushOne(entry as Record<string, unknown>);
          }
        } else {
          rppg = pushOne(raw);
        }
        return respond(res, 200, { rppg: rppg ?? rppgMonitor.estimate() });
      }
      case '/api/nursery/sonar': {
        const body = await readOptionalJsonBody(req, MAX_WAVE4_AUDIO_BODY);
        if (body.reset === true) sonarProcessor.reset();
        if (Object.hasOwn(body, 'enabled')) {
          if (typeof body.enabled !== 'boolean') {
            throw new ThinginoError(400, 'enabled must be a boolean.');
          }
          sonarEnabled = body.enabled;
        }
        if (body.echo !== undefined) {
          const rxFrame = decodeFloat32Echo(body.echo);
          const tsMs = typeof body.timestampMs === 'number' && Number.isFinite(body.timestampMs)
            ? body.timestampMs
            : undefined;
          sonarProcessor.processEchoFrame(rxFrame, tsMs);
        }
        return respond(res, 200, { enabled: sonarEnabled, reading: sonarProcessor.getLatestReading() });
      }
      case '/api/nursery/ear-safety/calibrate': {
        const body = await readOptionalJsonBody(req, MAX_WAVE4_AUDIO_BODY);
        if (body.calibrationOffsetDb !== undefined) {
          if (typeof body.calibrationOffsetDb !== 'number' || !Number.isFinite(body.calibrationOffsetDb)) {
            throw new ThinginoError(400, 'calibrationOffsetDb must be a finite number.');
          }
          earSafetyMonitor.setCalibrationOffsetDb(body.calibrationOffsetDb);
        }
        const rawPcm = body.samples ?? body.pcm;
        if (rawPcm !== undefined) {
          const pcm = decodeAudioPcm(rawPcm, body.encoding);
          const sampleRate = typeof body.sampleRate === 'number' ? body.sampleRate : 16_000;
          const reading = earSafetyMonitor.pushAudio(pcm, sampleRate);
          if (reading.currentDba > earPeakDba) earPeakDba = reading.currentDba;
        }
        return respond(res, 200, { earSafety: buildEarSafetyPayload() });
      }
      case '/api/nursery/safety-guardian': {
        if (!write) return respond(res, 200, safetyGuardian.getState());
        const body = await readCameraBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new ThinginoError(400, 'Enter safety guardian settings.');
        }
        const raw = body as Record<string, unknown>;
        if (raw.reset === true) safetyGuardian.reset();
        const patch: Partial<SafetyGuardianConfig> = {};
        let hasPatch = false;
        for (const key of SAFETY_GUARDIAN_CONFIG_KEYS) {
          if (!Object.hasOwn(raw, key)) continue;
          const value = raw[key];
          if (typeof value !== 'number' || !Number.isFinite(value)) {
            throw new ThinginoError(400, `${key} must be a finite number.`);
          }
          if (key === 'railLineY' && (value <= 0 || value >= 1)) {
            throw new ThinginoError(400, 'railLineY must be strictly between 0 and 1.');
          }
          if (key === 'cooldownSeconds' && value < 0) {
            throw new ThinginoError(400, 'cooldownSeconds must be non-negative.');
          }
          if (key !== 'railLineY' && key !== 'cooldownSeconds' && value <= 0) {
            throw new ThinginoError(400, `${key} must be positive.`);
          }
          patch[key] = value;
          hasPatch = true;
        }
        if (hasPatch) safetyGuardian.updateConfig(patch);
        return respond(res, 200, safetyGuardian.getState());
      }
      case '/api/nursery/cry-biometrics': {
        const summary = cryLearner.getProfileSummary();
        return respond(res, 200, { ...summary, latest: summary.lastClassification });
      }
      case '/api/nursery/cry-biometrics/analyze': {
        const body = await readCameraBody(req, MAX_WAVE4_AUDIO_BODY);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new ThinginoError(400, 'Provide PCM audio samples for cry analysis.');
        }
        const raw = body as Record<string, unknown>;
        const pcm = decodeAudioPcm(raw.samples, raw.encoding);
        const sampleRate = typeof raw.sampleRate === 'number' ? raw.sampleRate : 16_000;
        const classification = cryLearner.classify(pcm, sampleRate);
        return respond(res, 200, { classification });
      }
      case '/api/nursery/cry-biometrics/feedback': {
        const body = await readCameraBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new ThinginoError(400, 'Provide a cry mood label for feedback.');
        }
        const raw = body as Record<string, unknown>;
        const rawMood = typeof raw.mood === 'string'
          ? raw.mood
          : (typeof raw.label === 'string' ? raw.label : '');
        const normalizedMood = CRY_FEEDBACK_ALIASES[rawMood.trim().toLowerCase()];
        if (!normalizedMood) {
          throw new ThinginoError(
            400,
            'Choose a valid cry mood: hungry, overtired, discomfort, gas_burp, or babble_happy.',
          );
        }
        const features = (raw.features !== undefined
          ? raw.features
          : (cryLearner.getProfileSummary().lastClassification?.features ?? NEUTRAL_CRY_FEATURES)) as CryAcousticFeatures;
        const entry = cryLearner.recordFeedback(normalizedMood, features);
        crdtSync.put('cry_profile', entry.id, entry);
        const profile = cryLearner.getProfileSummary();
        return respond(res, 200, { entry, profile: { ...profile, latest: profile.lastClassification } });
      }
      case '/api/nursery/whisper': {
        return respond(res, 200, whisperStatePayload());
      }
      case '/api/nursery/whisper/config': {
        const body = await readCameraBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new ThinginoError(400, 'Enter whisper command settings.');
        }
        const raw = body as Record<string, unknown>;
        if (Object.hasOwn(raw, 'enabled')) {
          if (typeof raw.enabled !== 'boolean') throw new ThinginoError(400, 'enabled must be a boolean.');
          whisperEngine.setEnabled(raw.enabled);
        }
        if (Object.hasOwn(raw, 'requireWakeWord')) {
          if (typeof raw.requireWakeWord !== 'boolean') {
            throw new ThinginoError(400, 'requireWakeWord must be a boolean.');
          }
          whisperEngine.setRequireWakeWord(raw.requireWakeWord);
        }
        return respond(res, 200, whisperStatePayload());
      }
      case '/api/nursery/whisper/command': {
        const body = await readCameraBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new ThinginoError(400, 'Enter a whisper command transcript.');
        }
        const raw = body as Record<string, unknown>;
        const transcript = typeof raw.transcript === 'string'
          ? raw.transcript
          : (typeof raw.text === 'string' ? raw.text : '');
        if (!transcript.trim() || transcript.length > 500) {
          throw new ThinginoError(400, 'Enter a whisper command transcript up to 500 characters.');
        }
        if (raw.requireWakeWord !== undefined && typeof raw.requireWakeWord !== 'boolean') {
          throw new ThinginoError(400, 'requireWakeWord must be a boolean.');
        }
        const result = whisperEngine.processTranscript(transcript, {
          ...(typeof raw.requireWakeWord === 'boolean' ? { requireWakeWord: raw.requireWakeWord } : {}),
        });
        let executed = false;
        let reply = result.recognized ? `Executed ${result.action}.` : 'Whisper command was not recognized.';
        if (result.recognized) {
          switch (result.action) {
            case 'pause_alerts': {
              const rawMins = typeof result.params.durationMinutes === 'number'
                ? result.params.durationMinutes
                : (typeof result.params.minutes === 'number' ? result.params.minutes : 15);
              const minutes = Math.max(1, Math.min(180, Math.round(rawMins)));
              nursery?.pauseAlerts(minutes);
              whisperPausedUntilMs = Date.now() + minutes * 60_000;
              publish();
              executed = true;
              reply = `Alerts paused for ${minutes} minutes.`;
              break;
            }
            case 'resume_alerts': {
              nursery?.pauseAlerts(0);
              whisperPausedUntilMs = 0;
              publish();
              executed = true;
              reply = 'Nursery alerts resumed.';
              break;
            }
            case 'soothe_start': {
              const preset = typeof result.params.preset === 'string' ? result.params.preset : 'shush';
              const sound = mapWhisperSoothePreset(preset);
              recordSoundHistory(sound);
              if (activeCameraId && router?.running && session?.snapshot().status === 'online') {
                await playCameraSound(activeCameraId, sound, 60, false).catch(() => undefined);
              }
              publish();
              executed = true;
              reply = `Started soothing sound (${preset.replaceAll('_', ' ')}).`;
              break;
            }
            case 'soothe_stop': {
              cancelSoothing();
              recordSoundHistory('silence');
              if (activeCameraId && router?.running) {
                await playCameraSound(activeCameraId, 'stop', 1, false).catch(() => undefined);
              }
              publish();
              executed = true;
              reply = 'Stopped soothing sound.';
              break;
            }
            case 'ack_shift': {
              nightShift.acknowledge('all', 'whisper');
              crdtSync.put('night_shift', 'state', nightShift.getState());
              publish();
              executed = true;
              reply = 'Acknowledged active night shift.';
              break;
            }
            case 'escalate_backup': {
              const alertId = randomUUID();
              nightShift.dispatchAlert({
                alertId,
                kind: 'whisper_escalation',
                message: `Whisper backup request: ${result.transcript}`,
              });
              crdtSync.put('night_shift', 'state', nightShift.getState());
              publish();
              executed = true;
              reply = 'Escalated alert to backup caregiver.';
              break;
            }
            case 'care_log': {
              const entry = await careLog.logFromText(result.careEvent?.rawText ?? result.transcript, {
                recordedBy: 'whisper',
              });
              crdtSync.put('care_log', entry.id, entry);
              publish();
              executed = true;
              reply = `Logged care event: ${entry.summary}.`;
              break;
            }
            case 'amber_light': {
              const enabled = result.params.enabled !== false;
              autopilot.evaluate(enabled ? { isSleeping: true } : { isSleeping: false, justWokeUp: true });
              if (activeCameraId) {
                const cam = cameras.get(activeCameraId);
                if (cam) await cam.controls.setNightlight(enabled).catch(() => undefined);
              }
              publish();
              executed = true;
              reply = enabled ? 'Bedtime amber light activated.' : 'Amber light turned off.';
              break;
            }
          }
        }
        return respond(res, 200, {
          result,
          executed,
          reply,
          state: whisperStatePayload(),
        });
      }
      case '/api/nursery/morning-recap': {
        const format = (url.searchParams.get('format') ?? 'json').trim().toLowerCase();
        if (format !== 'json' && format !== 'svg' && format !== 'html') {
          throw new ThinginoError(400, 'Choose json, svg, or html format.');
        }
        const hoursParam = url.searchParams.get('hours');
        const hours = hoursParam === null ? 24 : Number(hoursParam);
        if (!Number.isFinite(hours) || hours <= 0 || hours > 168) {
          throw new ThinginoError(400, 'Choose a morning recap window between 1 and 168 hours.');
        }
        const requestedCameraId = url.searchParams.get('cameraId') ?? url.searchParams.get('id');
        if (requestedCameraId && !cameras.profile(requestedCameraId)) {
          throw new ThinginoError(404, 'Choose a saved camera.');
        }
        const cameraId = requestedCameraId ?? activeCameraId ?? cameras.selectedId;
        const babyName = url.searchParams.get('babyName')?.trim() || undefined;
        const now = Date.now();
        const cutoff = now - hours * 3_600_000;
        const [allSleepEntries, careDossier, snapJpeg] = await Promise.all([
          cameraId ? sleepLog.read(cameraId) : sleepLog.read(),
          careLog.summarizeForDossier(hours),
          latestAvailableSnapshotJpeg(),
        ]);
        const recentEntries = allSleepEntries.filter(({ timestamp }) => Date.parse(timestamp) >= cutoff);
        const coach = analyzeSleepCoach(recentEntries, { now });
        const sleepBouts: MorningRecapSleepBout[] = coach.sessions.map((s) => ({
          startAt: s.startIso,
          endAt: s.endIso,
          durationMinutes: Math.round(s.durationMinutes * 10) / 10,
          stage: s.kind,
        }));
        const totalSleepMinutes = sleepBouts.reduce((sum, bout) => sum + bout.durationMinutes, 0);
        const longestStretchMinutes = sleepBouts.reduce((max, bout) => Math.max(max, bout.durationMinutes), 0);
        const wakeUps = coach.sessions.reduce((sum, s) => sum + s.wakeCount, 0);

        const tempSeries: MorningRecapTempPoint[] = recentEntries
          .filter((entry) => entry.kind === 'climate' && typeof entry.tempF === 'number')
          .map((entry) => ({
            timestamp: entry.timestamp,
            tempF: entry.tempF!,
            ...(entry.humidityPct !== undefined ? { humidityPct: entry.humidityPct } : {}),
          }));
        if (tempSeries.length === 0) {
          const latestClimate = climate.latest();
          if (latestClimate && typeof latestClimate.tempF === 'number') {
            tempSeries.push({
              timestamp: latestClimate.recordedAt,
              tempF: latestClimate.tempF,
              ...(latestClimate.humidityPct !== undefined ? { humidityPct: latestClimate.humidityPct } : {}),
            });
          }
        }

        const careTotals = careTotalsFromDossier(careDossier);
        const sleepSummary = summarizeSleep(recentEntries, cutoff, now);
        const highlights: string[] = [
          ...sleepSummary.wakeCorrelations,
          ...(coach.napCount24h > 0 ? [`${coach.napCount24h} ${coach.napCount24h === 1 ? 'nap' : 'naps'} tracked`] : []),
          ...(careTotals.feeds > 0
            ? [`${careTotals.feeds} ${careTotals.feeds === 1 ? 'feed' : 'feeds'}${careTotals.totalOz > 0 ? ` (${careTotals.totalOz} oz total)` : ''}`]
            : []),
          ...(careTotals.wetDiapers + careTotals.dirtyDiapers > 0
            ? [`${careTotals.wetDiapers + careTotals.dirtyDiapers} diaper changes (${careTotals.wetDiapers} wet, ${careTotals.dirtyDiapers} dirty)`]
            : []),
        ].slice(0, 4);
        const recap = generateMorningRecap({
          ...(babyName ? { babyName } : {}),
          sleepBouts,
          wakeUps,
          longestStretchMinutes,
          totalSleepMinutes,
          careTotals,
          tempSeries,
          ...(highlights.length > 0 ? { highlights } : {}),
          snapshotJpegBase64: snapJpeg ? snapJpeg.toString('base64') : null,
        });

        res.setHeader('Cache-Control', 'no-store');
        if (format === 'svg') {
          res.writeHead(200, {
            'Content-Type': 'image/svg+xml; charset=utf-8',
            'Cache-Control': 'no-store',
            'Content-Security-Policy': "default-src 'none'; img-src data:; style-src 'unsafe-inline'",
          });
          return res.end(recap.svg);
        }
        if (format === 'html') {
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'Content-Security-Policy': "default-src 'none'; img-src data:; style-src 'unsafe-inline'",
          });
          return res.end(recap.html);
        }
        const previewUrl = '/api/nursery/morning-recap?format=html'
          + (cameraId ? '&cameraId=' + encodeURIComponent(cameraId) : '');
        return respond(res, 200, { ...recap, previewUrl });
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

async function handleVisionProvider(req: IncomingMessage, res: ServerResponse) {
  privateResponse(res);
  const write = req.method === 'POST';
  if (!sameOrigin(req) || (write && !localViewer(req))) {
    return respond(res, 403, { error: 'Manage vision provider settings from the local viewer.' });
  }
  if (req.method === 'GET') {
    return respond(res, 200, visionProviderPayload());
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return respond(res, 405, { error: 'Method unavailable.' });
  }
  try {
    const body = await readCameraBody(req, 8 * 1024);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new ThinginoError(400, 'Enter vision provider settings.');
    }
    const raw = body as Record<string, unknown>;
    const patch: Partial<CloudVisionConfig> = {};
    if (Object.hasOwn(raw, 'enabled')) {
      if (typeof raw.enabled !== 'boolean') throw new ThinginoError(400, 'enabled must be a boolean.');
      patch.enabled = raw.enabled;
    }
    if (Object.hasOwn(raw, 'baseUrl')) {
      if (typeof raw.baseUrl !== 'string') throw new ThinginoError(400, 'baseUrl must be a string.');
      patch.baseUrl = raw.baseUrl;
    }
    if (Object.hasOwn(raw, 'model')) {
      if (typeof raw.model !== 'string') throw new ThinginoError(400, 'model must be a string.');
      patch.model = raw.model;
    }
    if (Object.hasOwn(raw, 'apiKey')) {
      if (typeof raw.apiKey !== 'string') throw new ThinginoError(400, 'apiKey must be a string.');
      patch.apiKey = raw.apiKey;
    }
    if (Object.hasOwn(raw, 'maxChecksPerDay')) {
      if (typeof raw.maxChecksPerDay !== 'number') throw new ThinginoError(400, 'maxChecksPerDay must be a number.');
      patch.maxChecksPerDay = raw.maxChecksPerDay;
    }
    if (Object.hasOwn(raw, 'zeroRetention')) {
      if (typeof raw.zeroRetention !== 'boolean') throw new ThinginoError(400, 'zeroRetention must be a boolean.');
      patch.zeroRetention = raw.zeroRetention;
    }
    if (Object.hasOwn(raw, 'timeoutMs')) {
      if (typeof raw.timeoutMs !== 'number') throw new ThinginoError(400, 'timeoutMs must be a number.');
      patch.timeoutMs = raw.timeoutMs;
    }
    visionRouter.updateCloudConfig(patch);
    return respond(res, 200, visionProviderPayload());
  } catch (error) {
    if (error instanceof ThinginoError) return respond(res, error.status, { error: error.message });
    if (error instanceof TypeError || error instanceof RangeError) {
      return respond(res, 400, { error: error.message });
    }
    throw error;
  }
}

async function handleZoneRules(req: IncomingMessage, res: ServerResponse, url: URL) {
  privateResponse(res);
  const write = req.method === 'POST' || req.method === 'DELETE';
  if (!sameOrigin(req) || (write && !localViewer(req))) {
    return respond(res, 403, { error: 'Manage zone rules from the local viewer.' });
  }
  const { pathname } = url;
  const { method } = req;
  try {
    if (pathname === '/api/zone-rules') {
      if (method !== 'GET') {
        res.setHeader('Allow', 'GET');
        return respond(res, 405, { error: 'Method unavailable.' });
      }
      const cameraId = url.searchParams.get('cameraId')?.trim() || undefined;
      return respond(res, 200, { rules: zoneRules.listRules(cameraId).map(serializeZoneRule) });
    }
    if (pathname === '/api/zone-rules/compile') {
      if (method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return respond(res, 405, { error: 'Method unavailable.' });
      }
      const body = await readCameraBody(req, MAX_ZONE_RULE_IMAGE_BODY);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new ThinginoError(400, 'Enter a natural-language zone rule description.');
      }
      const raw = body as Record<string, unknown>;
      if (typeof raw.naturalPrompt !== 'string' || !raw.naturalPrompt.trim()) {
        throw new ThinginoError(400, 'naturalPrompt must be a non-empty string.');
      }
      let cameraId = activeCameraId ?? cameras.selectedId ?? 'default';
      if (raw.cameraId !== undefined) {
        if (typeof raw.cameraId !== 'string' || !raw.cameraId.trim()) {
          throw new ThinginoError(400, 'cameraId must be a non-empty string.');
        }
        cameraId = raw.cameraId.trim();
      }
      let preferTier: 'auto' | 'local' | 'cloud' | undefined;
      if (raw.preferTier !== undefined) {
        if (raw.preferTier !== 'auto' && raw.preferTier !== 'local' && raw.preferTier !== 'cloud') {
          throw new ThinginoError(400, 'preferTier must be auto, local, or cloud.');
        }
        preferTier = raw.preferTier;
      }
      let zoneRect: ZoneRect | undefined;
      if (raw.zoneRect !== undefined) {
        if (!raw.zoneRect || typeof raw.zoneRect !== 'object' || Array.isArray(raw.zoneRect)) {
          throw new ThinginoError(400, 'zoneRect must be an object with x, y, width, and height.');
        }
        zoneRect = raw.zoneRect as ZoneRect;
      }
      let frameJpeg: Uint8Array | undefined;
      if (raw.jpegBase64 !== undefined) {
        frameJpeg = decodeJpegBase64(raw.jpegBase64);
      } else {
        const live = await latestLiveCameraJpeg();
        if (live) frameJpeg = new Uint8Array(live.buffer, live.byteOffset, live.byteLength);
      }

      const requestAbort = new AbortController();
      const onClose = () => requestAbort.abort();
      res.once('close', onClose);
      const signal = AbortSignal.any([requestAbort.signal, shutdown.signal]);
      const beforeCloudBytes = visionRouter.getUsageSnapshot().cloudBytesToday;
      try {
        const compiled = await compileNaturalZoneRule(visionRouter, {
          cameraId,
          naturalPrompt: raw.naturalPrompt,
          ...(frameJpeg ? { frameJpeg } : {}),
          ...(zoneRect ? { zoneRect } : {}),
          ...(preferTier ? { preferTier } : {}),
          signal,
        });
        const afterCloudBytes = visionRouter.getUsageSnapshot().cloudBytesToday;
        if (afterCloudBytes > beforeCloudBytes) {
          airGap.recordExternal(afterCloudBytes - beforeCloudBytes, visionCloudDestinationLabel());
        }
        const saved = zoneRules.saveRule(compiled);
        return respond(res, 201, { rule: serializeZoneRule(saved) });
      } finally {
        res.off('close', onClose);
      }
    }

    const match = /^\/api\/zone-rules\/([A-Za-z0-9_-]{1,128})(?:\/(evaluate))?$/.exec(pathname);
    if (!match) {
      return respond(res, 404, { error: 'Zone rule endpoint unavailable.' });
    }
    const [, ruleId, subaction] = match;

    if (subaction === 'evaluate') {
      if (method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return respond(res, 405, { error: 'Method unavailable.' });
      }
      const existing = zoneRules.getRule(ruleId);
      if (!existing) return respond(res, 404, { error: 'Zone rule not found.' });

      const body = await readOptionalJsonBody(req, MAX_ZONE_RULE_IMAGE_BODY);
      if (body.force !== undefined && typeof body.force !== 'boolean') {
        throw new ThinginoError(400, 'force must be a boolean.');
      }
      const force = Boolean(body.force);
      let frameJpeg: Uint8Array | undefined;
      if (body.jpegBase64 !== undefined) {
        frameJpeg = decodeJpegBase64(body.jpegBase64);
      } else {
        const live = await latestLiveCameraJpeg();
        if (live) frameJpeg = new Uint8Array(live.buffer, live.byteOffset, live.byteLength);
      }
      if (!frameJpeg) {
        throw new ThinginoError(400, 'No camera frame available yet. Provide jpegBase64 or start a live camera feed.');
      }

      const requestAbort = new AbortController();
      const onClose = () => requestAbort.abort();
      res.once('close', onClose);
      const signal = AbortSignal.any([requestAbort.signal, shutdown.signal]);
      try {
        const evaluation = await evaluateZoneRule(visionRouter, zoneRules, ruleId, frameJpeg, { force, signal });
        const updated = zoneRules.getRule(ruleId) ?? existing;
        applyZoneRuleEvaluationEffects(updated, evaluation, frameJpeg);
        return respond(res, 200, {
          evaluation: {
            ...evaluation,
            alertTriggered: evaluation.shouldAlert,
          },
          rule: serializeZoneRule(updated),
        });
      } finally {
        res.off('close', onClose);
      }
    }

    if (method === 'POST') {
      if (!zoneRules.getRule(ruleId)) return respond(res, 404, { error: 'Zone rule not found.' });
      const body = await readCameraBody(req, MAX_ZONE_RULE_PATCH_BODY);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new ThinginoError(400, 'Enter zone rule updates.');
      }
      const raw = body as Record<string, unknown>;
      const patch: Partial<Omit<VlmZoneRule, 'id' | 'createdAt'>> = {};
      if (Object.hasOwn(raw, 'enabled')) {
        if (typeof raw.enabled !== 'boolean') throw new ThinginoError(400, 'enabled must be a boolean.');
        patch.enabled = raw.enabled;
      }
      if (Object.hasOwn(raw, 'name')) {
        if (typeof raw.name !== 'string') throw new ThinginoError(400, 'name must be a string.');
        patch.name = raw.name;
      }
      if (Object.hasOwn(raw, 'zoneLabel')) {
        if (typeof raw.zoneLabel !== 'string') throw new ThinginoError(400, 'zoneLabel must be a string.');
        patch.zoneLabel = raw.zoneLabel;
      }
      if (Object.hasOwn(raw, 'action')) {
        if (typeof raw.action !== 'string') throw new ThinginoError(400, 'action must be a string.');
        patch.action = raw.action as ZoneRuleAction;
      }
      if (Object.hasOwn(raw, 'triggerMode')) {
        if (typeof raw.triggerMode !== 'string') throw new ThinginoError(400, 'triggerMode must be a string.');
        patch.triggerMode = raw.triggerMode as ZoneRuleTriggerMode;
      }
      if (Object.hasOwn(raw, 'minConfidence')) {
        if (typeof raw.minConfidence !== 'number') throw new ThinginoError(400, 'minConfidence must be a number.');
        patch.minConfidence = raw.minConfidence;
      }
      if (Object.hasOwn(raw, 'cooldownSeconds')) {
        if (typeof raw.cooldownSeconds !== 'number') throw new ThinginoError(400, 'cooldownSeconds must be a number.');
        patch.cooldownSeconds = raw.cooldownSeconds;
      }
      if (Object.hasOwn(raw, 'holdChecks')) {
        if (typeof raw.holdChecks !== 'number') throw new ThinginoError(400, 'holdChecks must be a number.');
        patch.holdChecks = raw.holdChecks;
      }
      if (Object.hasOwn(raw, 'zoneRect')) {
        if (!raw.zoneRect || typeof raw.zoneRect !== 'object' || Array.isArray(raw.zoneRect)) {
          throw new ThinginoError(400, 'zoneRect must be an object.');
        }
        patch.zoneRect = raw.zoneRect as ZoneRect;
      }
      if (Object.hasOwn(raw, 'evaluationPrompt')) {
        if (typeof raw.evaluationPrompt !== 'string') throw new ThinginoError(400, 'evaluationPrompt must be a string.');
        patch.evaluationPrompt = raw.evaluationPrompt;
      }
      if (Object.hasOwn(raw, 'providerPreference')) {
        if (raw.providerPreference !== 'auto' && raw.providerPreference !== 'local' && raw.providerPreference !== 'cloud') {
          throw new ThinginoError(400, 'providerPreference must be auto, local, or cloud.');
        }
        patch.providerPreference = raw.providerPreference;
      }
      const updated = zoneRules.updateRule(ruleId, patch);
      return respond(res, 200, { rule: serializeZoneRule(updated) });
    }

    if (method === 'DELETE') {
      if (!zoneRules.deleteRule(ruleId)) return respond(res, 404, { error: 'Zone rule not found.' });
      lastZoneRuleEvalAt.delete(ruleId);
      return respond(res, 200, { deleted: true, id: ruleId });
    }

    res.setHeader('Allow', 'POST, DELETE');
    return respond(res, 405, { error: 'Method unavailable.' });
  } catch (error) {
    if (res.destroyed) return;
    if (error instanceof ThinginoError) return respond(res, error.status, { error: error.message });
    if (error instanceof TypeError || error instanceof RangeError) {
      return respond(res, 400, { error: error.message });
    }
    if (error instanceof Error) {
      if (/daily budget exhausted/i.test(error.message)) {
        return respond(res, 429, { error: error.message });
      }
      if (/No vision model configured|Vision Cloud is not configured/i.test(error.message)) {
        return respond(res, 503, { error: error.message });
      }
      if (/^Vision (cloud|local) /i.test(error.message)) {
        return respond(res, 502, { error: error.message });
      }
      if (/not found\.$/i.test(error.message)) {
        return respond(res, 404, { error: error.message });
      }
      if ((error as NodeJS.ErrnoException).code) throw error;
      return respond(res, 400, { error: error.message });
    }
    throw error;
  }
}

async function handleSync(req: IncomingMessage, res: ServerResponse, url: URL) {
  privateResponse(res);
  const write = req.method === 'POST';
  if (!sameOrigin(req) || (write && !localViewer(req))) {
    return respond(res, 403, { error: 'Manage local sync from the local viewer.' });
  }
  try {
    if (url.pathname === '/api/sync/status') {
      if (req.method !== 'GET') {
        res.setHeader('Allow', 'GET');
        return respond(res, 405, { error: 'Method unavailable.' });
      }
      const summary = crdtSync.getSummary();
      return respond(res, 200, {
        ...summary,
        peers: summary.peersSeen,
        peerCount: summary.peersSeen.length,
      });
    }
    if (url.pathname === '/api/sync/delta') {
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return respond(res, 405, { error: 'Method unavailable.' });
      }
      const body = await readOptionalJsonBody(req, 256 * 1024);
      const clock = (body.clock ?? {}) as VectorClock;
      return respond(res, 200, crdtSync.getDeltaSince(clock));
    }
    if (url.pathname === '/api/sync/merge') {
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return respond(res, 405, { error: 'Method unavailable.' });
      }
      const body = await readCameraBody(req, MAX_SYNC_MERGE_BODY);
      return respond(res, 200, crdtSync.mergeDelta(body as CrdtDeltaPacket));
    }
    return respond(res, 404, { error: 'Sync endpoint unavailable.' });
  } catch (error) {
    if (error instanceof ThinginoError) return respond(res, error.status, { error: error.message });
    if ((error as NodeJS.ErrnoException).code) throw error;
    return respond(res, 400, { error: error instanceof Error ? error.message : 'Check the sync payload.' });
  }
}

async function handleFrames(req: IncomingMessage, res: ServerResponse, url: URL) {
  privateResponse(res);
  const write = req.method === 'POST' || req.method === 'DELETE';
  if (!sameOrigin(req) || (write && !localViewer(req))) {
    return respond(res, 403, { error: 'Manage family frames from the local viewer.' });
  }
  const { pathname } = url;
  const { method } = req;
  try {
    if (pathname === '/api/frames') {
      if (method === 'GET') {
        return respond(res, 200, {
          frames: familyFrames.listFrames(),
          sharedItems: familyFrames.listSharedItems(),
        });
      }
      if (method === 'POST') {
        const body = await readCameraBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new ThinginoError(400, 'Enter family frame pairing details.');
        }
        const { label, x25519PublicKey, autoSyncDaily } = body as Record<string, unknown>;
        const frame = familyFrames.pairFrame({
          label: label as string,
          x25519PublicKey: x25519PublicKey as string,
          ...(typeof autoSyncDaily === 'boolean' && { autoSyncDaily }),
        });
        return respond(res, 201, { frame });
      }
      res.setHeader('Allow', 'GET, POST');
      return respond(res, 405, { error: 'Method unavailable.' });
    }
    if (pathname === '/api/frames/send') {
      if (method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return respond(res, 405, { error: 'Method unavailable.' });
      }
      const body = await readCameraBody(req, MAX_FRAME_SEND_BODY);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new ThinginoError(400, 'Enter frame delivery details.');
      }
      const payload = body as Record<string, unknown>;
      let bytes: Buffer | undefined;
      if (payload.dataBase64 !== undefined) {
        if (typeof payload.dataBase64 !== 'string' || !payload.dataBase64.trim() ||
            payload.dataBase64.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(payload.dataBase64)) {
          throw new ThinginoError(400, 'Provide valid base64 media data.');
        }
        bytes = Buffer.from(payload.dataBase64, 'base64');
        if (bytes.length === 0) throw new ThinginoError(400, 'Media data must not be empty.');
      } else {
        bytes = currentCameraPhoto();
        if (!bytes) {
          const savedPhotos = await photos.list().catch(() => []);
          const latest = savedPhotos[0];
          if (latest) {
            const stored = await photos.read(latest.id).catch(() => null);
            if (stored) bytes = stored.jpeg;
          }
        }
        if (!bytes) {
          throw new ThinginoError(400, 'Provide dataBase64 or wait for a local camera snapshot.');
        }
      }
      const actor = pairedRequests.has(req) ? 'Paired viewer' : 'Local viewer';
      const itemId = typeof payload.itemId === 'string' && payload.itemId.trim() ? payload.itemId.trim() : randomUUID();
      const kind = (payload.kind ?? 'photo') as FamilyMediaKind;
      const caption = typeof payload.caption === 'string' ? payload.caption : '';
      const mimeType = typeof payload.mimeType === 'string' && payload.mimeType.trim()
        ? payload.mimeType.trim()
        : 'image/jpeg';
      const approvedBy = typeof payload.approvedBy === 'string' && payload.approvedBy.trim()
        ? payload.approvedBy.trim()
        : actor;
      const targetFrameIds = payload.targetFrameIds as readonly string[] | undefined;
      const deliveries = familyFrames.sealMediaForFrames({
        itemId,
        kind,
        caption,
        mimeType,
        bytes,
        ...(targetFrameIds !== undefined && { targetFrameIds }),
        approvedBy,
      });
      return respond(res, 200, { deliveries });
    }
    const itemMatch = /^\/api\/frames\/([A-Za-z0-9_-]{1,128})(\/autosync)?$/.exec(pathname);
    if (itemMatch) {
      const [, frameId, autosync] = itemMatch;
      if (autosync) {
        if (method !== 'POST') {
          res.setHeader('Allow', 'POST');
          return respond(res, 405, { error: 'Method unavailable.' });
        }
        const enabled = enabledSetting(await readCameraBody(req));
        try {
          const frame = familyFrames.setAutoSync(frameId, enabled);
          return respond(res, 200, { frame });
        } catch (error) {
          if (error instanceof Error && error.message.startsWith('Family frame not found')) {
            return respond(res, 404, { error: error.message });
          }
          throw error;
        }
      }
      if (method !== 'DELETE') {
        res.setHeader('Allow', 'DELETE');
        return respond(res, 405, { error: 'Method unavailable.' });
      }
      if (!familyFrames.revokeFrame(frameId)) return respond(res, 404, { error: 'Family frame not found.' });
      return respond(res, 200, { revoked: true, id: frameId });
    }
    return respond(res, 404, { error: 'Family frame endpoint unavailable.' });
  } catch (error) {
    if (error instanceof ThinginoError) return respond(res, error.status, { error: error.message });
    if ((error as NodeJS.ErrnoException).code) throw error;
    return respond(res, 400, { error: error instanceof Error ? error.message : 'Check the family frame request.' });
  }
}

async function handleDirector(req: IncomingMessage, res: ServerResponse, url: URL) {
  privateResponse(res);
  const write = req.method === 'POST';
  if (!sameOrigin(req) || (write && !localViewer(req))) {
    return respond(res, 403, { error: 'Manage Smart Director from the local viewer.' });
  }
  const { pathname } = url;
  const { method } = req;
  try {
    if (pathname === '/api/director') {
      if (method === 'GET') {
        return respond(res, 200, {
          decision: smartDirector.evaluate(buildDirectorSignals()),
          enabled: smartDirector.isEnabled(),
          pinnedCameraId: smartDirector.getPinnedCameraId(),
        });
      }
      if (method === 'POST') {
        const body = await readCameraBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw new ThinginoError(400, 'Enter Smart Director settings.');
        }
        const raw = body as Record<string, unknown>;
        if (Object.hasOwn(raw, 'enabled')) {
          if (typeof raw.enabled !== 'boolean') throw new ThinginoError(400, 'enabled must be a boolean.');
          smartDirector.setEnabled(raw.enabled);
        }
        if (Object.hasOwn(raw, 'pinnedCameraId')) {
          if (raw.pinnedCameraId !== null && typeof raw.pinnedCameraId !== 'string') {
            throw new ThinginoError(400, 'pinnedCameraId must be a string or null.');
          }
          smartDirector.pinCamera(raw.pinnedCameraId);
        }
        return respond(res, 200, {
          decision: smartDirector.evaluate(buildDirectorSignals()),
          enabled: smartDirector.isEnabled(),
          pinnedCameraId: smartDirector.getPinnedCameraId(),
        });
      }
      res.setHeader('Allow', 'GET, POST');
      return respond(res, 405, { error: 'Method unavailable.' });
    }
    if (pathname === '/api/director/sync-capture') {
      if (method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return respond(res, 405, { error: 'Method unavailable.' });
      }
      const body = await readOptionalJsonBody(req);
      let targetCameraIds: string[];
      if (body.cameraIds !== undefined) {
        if (!Array.isArray(body.cameraIds) || !body.cameraIds.every((id) => typeof id === 'string')) {
          throw new ThinginoError(400, 'cameraIds must be an array of camera IDs.');
        }
        targetCameraIds = body.cameraIds;
      } else if (activeCameraId && session?.snapshot().status === 'online') {
        targetCameraIds = [activeCameraId];
      } else {
        targetCameraIds = cameras.list().map((cam) => cam.id);
      }
      const result = await smartDirector.triggerSynchronizedCapture(
        targetCameraIds,
        async (cameraId, eventId) => {
          if (cameraId !== activeCameraId || !recorder || !router?.running || session?.snapshot().status !== 'online') {
            throw new Error(`Camera "${cameraId}" does not have an active ring buffer.`);
          }
          const clip = await recorder.captureEvent({
            store: clipStore,
            cameraId,
            reason: 'manual',
            label: `Sync capture (${eventId.slice(0, 8)})`,
            postRollMs: 0,
          });
          await refreshClips();
          return { clipId: clip.id };
        },
      );
      return respond(res, 200, result);
    }
    return respond(res, 404, { error: 'Smart Director endpoint unavailable.' });
  } catch (error) {
    if (error instanceof ThinginoError) return respond(res, error.status, { error: error.message });
    if ((error as NodeJS.ErrnoException).code) throw error;
    return respond(res, 400, { error: error instanceof Error ? error.message : 'Check Smart Director settings.' });
  }
}

function isHardwareCompanionRoute(method: string, pathname: string): boolean {
  if (method === 'GET') {
    return pathname === '/api/snapshot' || pathname === '/api/privacy/posture';
  }
  if (method === 'POST') {
    return pathname === '/api/nursery/pause' ||
      pathname === '/api/nursery/care' ||
      pathname === '/api/nursery/shift/escalate' ||
      pathname === '/api/camera/soothe';
  }
  return false;
}

function verifyPairedNodeBearer(authorization: string | undefined) {
  if (!/^Bearer [A-Za-z0-9_-]{43}$/i.test(authorization ?? '')) return null;
  for (const node of nodes.listNodes()) {
    if (nodes.verifyNode(node.id, authorization)) return node;
  }
  return null;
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
    const alertsPausedUntil = effectivePausedUntil();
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
  const hardwareRoute = isHardwareCompanionRoute(req.method ?? '', url.pathname);
  if (!loopback && !claiming && !nodeIngress) {
    const authorization = req.headers.authorization;
    const device = /^Bearer [A-Za-z0-9_-]{43}$/i.test(authorization ?? '') ? mobilePairing?.verifyBearer(authorization) : null;
    if (device) {
      pairedRequests.add(req);
      rememberMobileResponse(device.id, res);
    } else if (hardwareRoute && verifyPairedNodeBearer(authorization)) {
      pairedRequests.add(req);
    } else {
      res.setHeader('WWW-Authenticate', 'Bearer');
      return respond(res, 401, { error: 'Pair this phone with the monitor.' });
    }
  } else if (loopback && hardwareRoute && req.headers.authorization && verifyPairedNodeBearer(req.headers.authorization)) {
    pairedRequests.add(req);
  }
  if (url.pathname.startsWith('/api/mobile/')) return handleMobile(req, res, url, loopback);
  if (url.pathname === '/api/transport' || url.pathname.startsWith('/api/transport/')) {
    return handleTransport(req, res, url, loopback);
  }
  if (url.pathname.startsWith('/api/whatsapp/') || /^\/api\/snapshots\/[^/]+\/whatsapp$/.test(url.pathname)) {
    return handleWhatsApp(req, res, url, loopback);
  }
  if (url.pathname === '/api/frames' || url.pathname.startsWith('/api/frames/')) {
    return handleFrames(req, res, url);
  }
  if (url.pathname === '/api/director' || url.pathname.startsWith('/api/director/')) {
    return handleDirector(req, res, url);
  }
  if (url.pathname === '/api/vision/provider') {
    return handleVisionProvider(req, res);
  }
  if (url.pathname === '/api/zone-rules' || url.pathname.startsWith('/api/zone-rules/')) {
    return handleZoneRules(req, res, url);
  }
  if (url.pathname.startsWith('/api/sync/')) {
    return handleSync(req, res, url);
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
const heatmapDecay = setInterval(() => {
  for (const tracker of heatmaps.values()) tracker.applyDecay(0.999);
}, 60_000).unref();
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
  clearInterval(heatmapDecay);
  unsubscribeSpatialEvents();
  nightShift.dispose();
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
    autopilotMqtt?.close(),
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
