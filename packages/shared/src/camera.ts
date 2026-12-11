export type CameraAuthMode = 'password' | 'apiKey';
export type CameraCredentials = { password: string } | { apiKey: string };
export type CameraScheme = 'http' | 'https';
export type CameraStreamScheme = 'rtsp' | 'rtsps';

export interface CameraStreamProfile {
  scheme: CameraStreamScheme;
  port: number;
  path: string;
}

export const DEFAULT_CAMERA_STREAM: CameraStreamProfile = { scheme: 'rtsp', port: 554, path: '/ch0' };

export type DiscoveredCameraKind = 'thingino' | 'rtsp' | 'onvif';

export interface CameraProfile {
  name: string;
  host: string;
  scheme: CameraScheme;
  stream: CameraStreamProfile;
  kind?: DiscoveredCameraKind;
}

export interface CameraDevice extends CameraProfile {
  id: string;
  hasSavedCredentials: boolean;
  hasPairedAdmin?: boolean;
}

export type CameraPairingStatus = {
  paired: boolean;
  buttonSupported: boolean;
  buttonWindowActive: boolean;
  remainingSec: number;
};

export interface CameraWatchCredentials {
  username: string;
  password: string;
  save?: boolean;
}
export type DiscoveredCameraSource = 'mdns' | 'onvif';

export interface DiscoveredCamera extends CameraProfile {
  id: string;
  address: string | null;
  kind: DiscoveredCameraKind;
  sources: DiscoveredCameraSource[];
  product?: string;
  version?: string;
  streamer?: string;
  mac?: string;
  alreadyAdded: boolean;
}

export interface CameraDiscoveryResult {
  cameras: DiscoveredCamera[];
  scanned: { mdns: boolean; onvif: boolean };
  durationMs: number;
}

export interface CameraStatus {
  configured: boolean;
  host: string | null;
  authenticated: boolean;
  authMode: CameraAuthMode | null;
}

export type CameraInterfaceName = 'eth0' | 'wlan0' | 'usb0';

export interface CameraInterfaceSettings {
  enabled: boolean;
  dhcp: boolean;
  ipv6: boolean;
  address: string;
  netmask: string;
  gateway: string;
  broadcast: string;
  mac: string;
}

interface CameraDns {
  primary: string;
  secondary: string;
}

interface CameraNetwatch {
  enabled: boolean;
  target: string;
  fail_count: number;
  interval: number;
}

export interface CameraNetworkConfig {
  hostname: string;
  dns: CameraDns;
  wifi: { ssid: string; bssid: string; password_set: boolean };
  wifi_ap: { enabled: boolean };
  netwatch: CameraNetwatch & { default_target: string };
  interfaces: Record<CameraInterfaceName, CameraInterfaceSettings & { link_up: boolean }>;
}

export interface CameraNetworkPatch {
  hostname?: string;
  dns?: Partial<CameraDns>;
  wifi?: { ssid?: string; bssid?: string; password?: string };
  wifi_ap?: { enabled: boolean };
  netwatch?: Partial<CameraNetwatch>;
  interfaces?: Partial<Record<CameraInterfaceName, Partial<CameraInterfaceSettings>>>;
}

export interface CameraNetworkSaved {
  status: 'ok';
  restart_pending: boolean;
}

export interface CameraNetworkApplied extends CameraNetworkSaved {
  rebooting: boolean;
}

export interface CameraWifiNetwork {
  ssid: string;
  bssid: string;
  signal: number;
  security: 'Open' | 'WPA' | 'WPA2' | 'WEP';
}

export interface CameraDayNightConfig {
  enabled?: boolean;
  initial_mode?: '' | 'day' | 'night';
  force_mode?: '' | 'day' | 'night';
  night_threshold?: number;
  day_threshold?: number;
  controls?: { color?: boolean; ircut?: boolean; ir850?: boolean; ir940?: boolean; white?: boolean };
  schedule?: { enabled?: boolean; start_at?: string; stop_at?: string; outside?: 'keep' | 'day' | 'night' };
}

type CameraSwitchState = { supported: boolean; enabled: boolean };

export interface CameraSnapshot {
  id: string;
  cameraId: string;
  cameraName: string;
  capturedAt: string;
  width: number;
  height: number;
  bytes: number;
  url: string;
}

export interface CameraNurseryState {
  privacy: CameraSwitchState;
  nightlight: CameraSwitchState;
  statusLed: CameraSwitchState;
  image: { supported: boolean; hflip: boolean; vflip: boolean; osdEnabled: boolean };
  /** Zoom in firmware units. 1000 is 1×. */
  zoom: { supported: boolean; factor: number };
  audio: {
    supported: boolean;
    micEnabled: boolean;
    speakerEnabled: boolean;
    micVolume?: number;
    micGain?: number;
    micNoiseSuppression?: number;
    micHighPassFilter?: boolean;
    micAgcEnabled?: boolean;
    speakerVolume?: number;
  };
  recording: CameraSwitchState & { mode?: string };
  timelapse: CameraSwitchState & { interval: number; playbackFps: number; storagePath?: string };
  onCameraMotion: CameraSwitchState;
  /** The streamer can report this as enabled even without a writable TLS setting. */
  rtspTls: CameraSwitchState;
}

export interface CameraQuickControlState
  extends Pick<CameraNurseryState, 'privacy' | 'nightlight' | 'statusLed' | 'zoom'> {
  daynight?: CameraDayNightConfig;
}

export interface CameraTlsPinStatus {
  host: string;
  pinned: boolean;
  sha256?: string;
  firstSeenAt?: string;
}

export type SoothingSoundKind = 'white_noise' | 'shush' | 'lullaby' | 'stop';
export type SoothingSelection = Exclude<SoothingSoundKind, 'stop'> | 'adaptive' | `clip:${string}`;

export interface CribRoi { x: number; y: number; w: number; h: number }

export interface CustomWatchRule {
  id: string;
  text: string;
  enabled: boolean;
  cooldownMinutes: number;
}

export interface CameraNurseryConfig {
  cribRoi: CribRoi | null;
  parentAutoPause: { enabled: boolean; pauseMinutes: number };
  stirringGrace: { enabled: boolean; graceSeconds: number };
  autoSoothe: { enabled: boolean; sound: SoothingSelection; durationSeconds: number };
  gesturesEnabled: boolean;
  breathingEnabled: boolean;
  customRules: CustomWatchRule[];
}

export interface GuestLinkSummary {
  id: string;
  label: string;
  cameraId: string;
  createdAt: string;
  expiresAt: string;
  activeViewers: number;
}

export interface NurseryClimate {
  tempC?: number;
  tempF?: number;
  humidityPct?: number;
  comfort: 'ideal' | 'cool' | 'warm' | 'humid' | 'dry';
  label: string;
  recordedAt: string;
  stale: boolean;
  source?: string;
}

export interface GestureEventSummary {
  id: string;
  gesture: 'open_palm' | 'thumbs_up' | 'peace' | 'shush' | 'wave';
  action: 'toggle_privacy' | 'acknowledge_alert' | 'take_photo' | 'toggle_soothe' | 'toggle_nightlight';
  label: string;
  detectedAt: string;
}

export type GestureCatalog = Record<GestureEventSummary['gesture'], {
  icon: string;
  action: GestureEventSummary['action'];
  label: string;
  description: string;
}>;

export type AuditEventKind =
  | 'viewer_connected' | 'guest_link_created' | 'guest_viewer_connected' | 'guest_link_revoked'
  | 'photo_taken' | 'whatsapp_photo_sent' | 'camera_paired' | 'camera_unpaired' | 'privacy_toggled' | 'gesture_triggered'
  | 'safe_sleep_checked' | 'voice_clip_saved' | 'voice_clip_deleted';

export interface AuditEntry {
  kind: AuditEventKind;
  actor?: string;
  detail?: string;
  cameraId?: string;
  recordedAt: string;
  sequence: number;
  retainedFrom: number;
  previousHash: string | null;
  hash: string;
}
