export type ViewerKind = 'local' | 'mobile' | 'guest';

export interface ViewerCounts {
  local: number;
  mobile: number;
  guest: number;
  total: number;
}

export interface TallyLightControllerOptions {
  setLed: (enabled: boolean) => void | Promise<void>;
  enabled?: boolean;
  offDebounceMs?: number;
  onError?: (error: unknown) => void;
}

export interface AirGapTrackerOptions {
  tallyLight?: TallyLightController;
  startedAt?: Date | string;
  maxDestinations?: number;
  auditChainValid?: boolean | (() => boolean);
}

export interface PrivacyPosture {
  airGapped: boolean;
  externalCloudBytes: number;
  localBytes: number;
  externalDestinations: string[];
  activeViewers: ViewerCounts;
  guestCount: number;
  auditChainValid: boolean | null;
  tallyLightEnabled: boolean;
  tallyLightLit: boolean;
  startedAt: string;
}

const VALID_VIEWER_KINDS = new Set<ViewerKind>(['local', 'mobile', 'guest']);
const DEFAULT_OFF_DEBOUNCE_MS = 1500;
const DEFAULT_MAX_DESTINATIONS = 64;

function sanitizeDestination(label: string): string {
  if (typeof label !== 'string') return 'external';
  const cleaned = label
    .normalize('NFKC')
    .replace(/[\p{Cc}\p{Cs}]+/gu, ' ')
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^/\s@]+@/giu, '')
    .trim()
    .slice(0, 96);
  return cleaned || 'external';
}

function validateByteCount(bytes: number): number {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) {
    throw new RangeError('Transfer byte count must be a finite non-negative number.');
  }
  return Math.trunc(bytes);
}

export class TallyLightController {
  readonly #setLed: (enabled: boolean) => void | Promise<void>;
  readonly #offDebounceMs: number;
  readonly #onError?: (error: unknown) => void;
  readonly #viewers = new Map<string, ViewerKind>();
  #enabled: boolean;
  #lit = false;
  #offTimer?: ReturnType<typeof setTimeout>;

  constructor({
    setLed,
    enabled = true,
    offDebounceMs = DEFAULT_OFF_DEBOUNCE_MS,
    onError,
  }: TallyLightControllerOptions) {
    if (typeof setLed !== 'function') {
      throw new TypeError('TallyLightController requires a setLed callback.');
    }
    if (!Number.isFinite(offDebounceMs) || offDebounceMs < 0) {
      throw new RangeError('offDebounceMs must be a non-negative finite number.');
    }
    this.#setLed = setLed;
    this.#enabled = Boolean(enabled);
    this.#offDebounceMs = offDebounceMs;
    this.#onError = onError;
  }

  get enabled(): boolean {
    return this.#enabled;
  }

  get lit(): boolean {
    return this.#lit;
  }

  setEnabled(enabled: boolean): void {
    const next = Boolean(enabled);
    if (next === this.#enabled) return;
    this.#enabled = next;
    this.#clearOffTimer();

    if (!this.#enabled) {
      if (this.#lit) {
        this.#lit = false;
        this.#invokeLed(false);
      }
      return;
    }

    if (this.#viewers.size > 0 && !this.#lit) {
      this.#lit = true;
      this.#invokeLed(true);
    }
  }

  addViewer(id: string, kind: ViewerKind): ViewerCounts {
    if (typeof id !== 'string' || !id.trim()) {
      throw new TypeError('Viewer ID must be a non-empty string.');
    }
    if (!VALID_VIEWER_KINDS.has(kind)) {
      throw new TypeError(`Invalid viewer kind: ${String(kind)}`);
    }

    this.#viewers.set(id, kind);
    this.#clearOffTimer();

    if (this.#enabled && !this.#lit) {
      this.#lit = true;
      this.#invokeLed(true);
    }
    return this.viewerCounts();
  }

  removeViewer(id: string): ViewerCounts {
    const existed = this.#viewers.delete(id);
    if (existed && this.#viewers.size === 0 && this.#lit) {
      this.#scheduleOff();
    }
    return this.viewerCounts();
  }

  viewerCounts(): ViewerCounts {
    let local = 0;
    let mobile = 0;
    let guest = 0;
    for (const kind of this.#viewers.values()) {
      if (kind === 'local') local++;
      else if (kind === 'mobile') mobile++;
      else guest++;
    }
    return { local, mobile, guest, total: local + mobile + guest };
  }

  dispose(): void {
    this.#clearOffTimer();
  }

  #scheduleOff(): void {
    this.#clearOffTimer();
    if (this.#offDebounceMs === 0) {
      if (this.#viewers.size === 0 && this.#lit) {
        this.#lit = false;
        this.#invokeLed(false);
      }
      return;
    }
    this.#offTimer = setTimeout(() => {
      this.#offTimer = undefined;
      if (this.#viewers.size === 0 && this.#lit) {
        this.#lit = false;
        this.#invokeLed(false);
      }
    }, this.#offDebounceMs);
    this.#offTimer.unref?.();
  }

  #clearOffTimer(): void {
    if (this.#offTimer !== undefined) {
      clearTimeout(this.#offTimer);
      this.#offTimer = undefined;
    }
  }

  #invokeLed(state: boolean): void {
    try {
      const result = this.#setLed(state);
      if (result && typeof (result as Promise<void>).catch === 'function') {
        void (result as Promise<void>).catch((error) => {
          this.#onError?.(error);
        });
      }
    } catch (error) {
      this.#onError?.(error);
    }
  }
}

export class AirGapTracker {
  readonly #tallyLight?: TallyLightController;
  readonly #maxDestinations: number;
  readonly #destinations = new Set<string>();
  #auditChainValid: boolean | (() => boolean) | null;
  #localBytes = 0;
  #externalCloudBytes = 0;
  #manualViewers: ViewerCounts = { local: 0, mobile: 0, guest: 0, total: 0 };
  #startedAt: string;

  constructor(options: AirGapTrackerOptions = {}) {
    this.#tallyLight = options.tallyLight;
    this.#maxDestinations = options.maxDestinations ?? DEFAULT_MAX_DESTINATIONS;
    if (!Number.isInteger(this.#maxDestinations) || this.#maxDestinations < 1) {
      throw new RangeError('maxDestinations must be a positive integer.');
    }
    this.#auditChainValid = options.auditChainValid ?? null;
    const started = options.startedAt instanceof Date
      ? options.startedAt
      : typeof options.startedAt === 'string'
        ? new Date(options.startedAt)
        : new Date();
    this.#startedAt = Number.isFinite(started.getTime()) ? started.toISOString() : new Date().toISOString();
  }

  recordLocal(bytes: number): void {
    const safeBytes = validateByteCount(bytes);
    this.#localBytes += safeBytes;
  }

  recordExternal(bytes: number, targetLabel: string): void {
    const safeBytes = validateByteCount(bytes);
    if (safeBytes === 0) return;
    this.#externalCloudBytes += safeBytes;
    const destination = sanitizeDestination(targetLabel);
    if (this.#destinations.size < this.#maxDestinations) {
      this.#destinations.add(destination);
    }
  }

  setActiveViewers(counts: Partial<Pick<ViewerCounts, 'local' | 'mobile' | 'guest'>>): void {
    const local = Math.max(0, Math.trunc(counts.local ?? this.#manualViewers.local));
    const mobile = Math.max(0, Math.trunc(counts.mobile ?? this.#manualViewers.mobile));
    const guest = Math.max(0, Math.trunc(counts.guest ?? this.#manualViewers.guest));
    this.#manualViewers = { local, mobile, guest, total: local + mobile + guest };
  }

  setAuditChainStatus(valid: boolean): void {
    this.#auditChainValid = Boolean(valid);
  }

  getPosture(): PrivacyPosture {
    const activeViewers = this.#tallyLight ? this.#tallyLight.viewerCounts() : { ...this.#manualViewers };
    const auditChainValid =
      typeof this.#auditChainValid === 'function' ? Boolean(this.#auditChainValid()) : this.#auditChainValid;
    const externalDestinations = [...this.#destinations];

    return {
      airGapped: this.#externalCloudBytes === 0 && externalDestinations.length === 0,
      externalCloudBytes: this.#externalCloudBytes,
      localBytes: this.#localBytes,
      externalDestinations,
      activeViewers,
      guestCount: activeViewers.guest,
      auditChainValid,
      tallyLightEnabled: this.#tallyLight ? this.#tallyLight.enabled : false,
      tallyLightLit: this.#tallyLight ? this.#tallyLight.lit : false,
      startedAt: this.#startedAt,
    };
  }
}
