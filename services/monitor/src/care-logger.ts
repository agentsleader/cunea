import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFile, chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

export type CareEventKind = 'feed' | 'diaper' | 'meds' | 'note';
export type NursingSide = 'left' | 'right' | 'both';
export type DiaperKind = 'wet' | 'dirty' | 'both';

export interface ParsedCareEvent {
  id: string;
  kind: CareEventKind;
  summary: string;
  amountOz?: number;
  amountMl?: number;
  durationMinutes?: number;
  side?: NursingSide;
  diaperKind?: DiaperKind;
  medName?: string;
  dose?: string;
  rawText: string;
  recordedBy: string;
  recordedAt: string;
}

export interface ParseCareOptions {
  id?: string;
  recordedBy?: string;
  recordedAt?: string;
}

export interface StructuredCareInput {
  id?: string;
  kind: CareEventKind;
  summary?: string;
  amountOz?: number;
  amountMl?: number;
  durationMinutes?: number;
  side?: NursingSide;
  diaperKind?: DiaperKind;
  medName?: string;
  dose?: string;
  rawText?: string;
  recordedBy?: string;
  recordedAt?: string;
}

export interface CareDossierSummary {
  windowHours: number;
  generatedAt: string;
  totalEntries: number;
  feedCount: number;
  totalOz: number;
  totalMl: number;
  totalNursingMinutes: number;
  diaperCount: number;
  wetDiapers: number;
  dirtyDiapers: number;
  bothDiapers: number;
  medCount: number;
  noteCount: number;
  lastFeedAt: string | null;
  lastDiaperAt: string | null;
  lastMedsAt: string | null;
  lastMedSummary: string | null;
}

export interface CareLogStoreOptions {
  dataDir?: string;
  filePath?: string;
  now?: () => number;
}

export type ExecFileImpl = (
  file: string,
  args: readonly string[],
  options?: { timeout?: number; maxBuffer?: number },
) => Promise<{ stdout: string; stderr?: string }>;

export interface TranscribeAudioOptions {
  modelPath?: string;
  language?: string;
  binary?: string;
  timeoutMs?: number;
  execImpl?: ExecFileImpl;
}

export interface LocalTranscriptionResult {
  transcript: string;
  binary: string;
  audioPath: string;
}

const HOUR_MS = 3_600_000;
const ML_PER_FL_OZ = 29.5735;
const CARE_KINDS = new Set<CareEventKind>(['feed', 'diaper', 'meds', 'note']);
const NURSING_SIDES = new Set<NursingSide>(['left', 'right', 'both']);
const DIAPER_KINDS = new Set<DiaperKind>(['wet', 'dirty', 'both']);

const execFileAsync = promisify(execFile);

const KNOWN_MEDS: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /\btylenol\b/i, label: 'Tylenol' },
  { pattern: /\bacetaminophen\b/i, label: 'Acetaminophen' },
  { pattern: /\bmotrin\b/i, label: 'Motrin' },
  { pattern: /\badvil\b/i, label: 'Advil' },
  { pattern: /\bibuprofen\b/i, label: 'Ibuprofen' },
  { pattern: /\bvit(?:amin)?\.?\s*d3?\b/i, label: 'Vitamin D' },
  { pattern: /\bgas\s+drops?\b/i, label: 'Gas Drops' },
  { pattern: /\bsimethicone\b/i, label: 'Simethicone' },
  { pattern: /\bmylicon\b/i, label: 'Mylicon' },
  { pattern: /\bgripe\s+water\b/i, label: 'Gripe Water' },
  { pattern: /\bsaline(?:\s+(?:drops?|spray))?\b/i, label: 'Saline' },
  { pattern: /\bamoxicillin\b/i, label: 'Amoxicillin' },
  { pattern: /\bprobiotics?\b/i, label: 'Probiotics' },
  { pattern: /\bfamotidine\b/i, label: 'Famotidine' },
  { pattern: /\bpepcid\b/i, label: 'Pepcid' },
  { pattern: /\bzantac\b/i, label: 'Zantac' },
  { pattern: /\bbenadryl\b/i, label: 'Benadryl' },
];

const SPOKEN_NUMBERS: Record<string, string> = {
  half: '0.5',
  one: '1',
  two: '2',
  three: '3',
  four: '4',
  five: '5',
  six: '6',
  seven: '7',
  eight: '8',
  nine: '9',
  ten: '10',
  eleven: '11',
  twelve: '12',
  fifteen: '15',
  twenty: '20',
  thirty: '30',
};

const SPOKEN_UNIT_PATTERN = new RegExp(
  `\\b(${Object.keys(SPOKEN_NUMBERS).join('|')})(?:\\s+and\\s+a\\s+half)?\\s+(oz|ounces?|fl\\.?\\s*oz|ml|milliliters?|min(?:ute)?s?|drops?|tsp|teaspoons?|mg|sprays?)\\b`,
  'gi',
);

function normalizeSpokenQuantities(text: string): string {
  return text.replace(SPOKEN_UNIT_PATTERN, (full, word: string, unit: string) => {
    const base = Number(SPOKEN_NUMBERS[word.toLowerCase()]);
    if (!Number.isFinite(base)) return full;
    const hasHalf = /\band\s+a\s+half\b/i.test(full);
    const total = hasHalf ? base + 0.5 : base;
    return `${total} ${unit}`;
  });
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function formatNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : String(roundTo(value, 2));
}

function extractDose(normalized: string): string | undefined {
  const match = normalized.match(
    /\b(\d+(?:\.\d+)?)\s*(ml|milliliters?|drops?|tsp|teaspoons?|mg|mcg|iu|sprays?|puffs?)\b/i,
  );
  if (!match) return undefined;
  const qty = Number(match[1]);
  if (!Number.isFinite(qty) || qty <= 0) return undefined;
  const rawUnit = match[2].toLowerCase();
  let unit = rawUnit;
  if (rawUnit === 'milliliter' || rawUnit === 'milliliters') unit = 'ml';
  else if (rawUnit === 'teaspoon' || rawUnit === 'teaspoons') unit = 'tsp';
  else if (rawUnit === 'drop' && qty !== 1) unit = 'drops';
  else if (rawUnit === 'drops' && qty === 1) unit = 'drop';
  else if (rawUnit === 'spray' && qty !== 1) unit = 'sprays';
  else if (rawUnit === 'puff' && qty !== 1) unit = 'puffs';
  return `${formatNumber(qty)} ${unit}`;
}

function extractGenericMedName(text: string): string | undefined {
  const patterns = [
    /\b(?:gave|give|administered|took|dose(?:\s+of)?|meds?|medicine|medication)\s+(?:\d+(?:\.\d+)?\s*(?:ml|milliliters?|drops?|tsp|teaspoons?|mg|mcg|iu|sprays?)\s+(?:of\s+)?)?([a-z][a-z0-9-]*(?:\s+[a-z][a-z0-9-]*)?)/i,
    /\b([a-z][a-z0-9-]*)\s+\d+(?:\.\d+)?\s*(?:drops?|tsp|teaspoons?|mg|mcg|iu|sprays?)\b/i,
  ];
  const stopWords = new Set(['a', 'an', 'the', 'her', 'him', 'baby', 'some', 'of', 'at', 'for', 'and', 'to', 'with']);
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (!match?.[1]) continue;
    const cleaned = match[1]
      .trim()
      .split(/\s+/)
      .filter((token) => !stopWords.has(token.toLowerCase()))
      .join(' ');
    if (cleaned.length >= 2) {
      return cleaned.replace(/\b\w/g, (ch) => ch.toUpperCase());
    }
  }
  return undefined;
}

function extractSide(normalized: string): NursingSide | undefined {
  if (
    /\b(?:both\s+sides?|both\s+breasts?|left\s+(?:and|&|\+)\s+right|right\s+(?:and|&|\+)\s+left)\b/i.test(normalized)
  ) {
    return 'both';
  }
  const hasLeft = /\b(?:left\s+(?:side|breast|boob)|on\s+(?:the\s+)?left)\b/i.test(normalized);
  const hasRight = /\b(?:right\s+(?:side|breast|boob)|on\s+(?:the\s+)?right)\b/i.test(normalized);
  if (hasLeft && hasRight) return 'both';
  if (hasLeft) return 'left';
  if (hasRight) return 'right';
  // Shorter 3 AM shorthand like "nursed left 15 min" or "fed right 10m".
  if (/\b(?:nurs(?:ed|ing)|breastf(?:ed|eeding)|fed|feed|latch(?:ed)?)\b/i.test(normalized)) {
    const shortLeft = /\bleft\b/i.test(normalized);
    const shortRight = /\bright\b/i.test(normalized);
    if (shortLeft && shortRight) return 'both';
    if (shortLeft) return 'left';
    if (shortRight) return 'right';
  }
  return undefined;
}

function extractDurationMinutes(normalized: string): number | undefined {
  const minMatch = normalized.match(/\b(\d+(?:\.\d+)?)\s*(?:min(?:ute)?s?|mins?)\b/i)
    ?? normalized.match(/\b(\d+(?:\.\d+)?)\s*m\b(?!\s*(?:l|g|cg))/i);
  if (!minMatch) return undefined;
  const minutes = Number(minMatch[1]);
  if (!Number.isFinite(minutes) || minutes <= 0) return undefined;
  return roundTo(minutes, 2);
}

function extractAmountOz(normalized: string): number | undefined {
  const match = normalized.match(/\b(\d+(?:\.\d+)?)\s*(?:fl\.?\s*)?(?:oz|ounces?)\b/i);
  if (!match) return undefined;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return undefined;
  return roundTo(value, 2);
}

function extractAmountMl(normalized: string): number | undefined {
  const match = normalized.match(/\b(\d+(?:\.\d+)?)\s*(?:ml|milliliters?)\b/i);
  if (!match) return undefined;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return undefined;
  return roundTo(value, 2);
}

function buildEventSummary(event: Pick<
  ParsedCareEvent,
  'kind' | 'amountOz' | 'amountMl' | 'durationMinutes' | 'side' | 'diaperKind' | 'medName' | 'dose' | 'rawText'
>): string {
  if (event.kind === 'feed') {
    const parts: string[] = [];
    if (event.amountOz !== undefined) parts.push(`${formatNumber(event.amountOz)} oz`);
    if (event.amountMl !== undefined) parts.push(`${formatNumber(event.amountMl)} ml`);
    if (event.durationMinutes !== undefined) parts.push(`${formatNumber(event.durationMinutes)} min`);
    const sideLabel = event.side === 'both' ? 'both sides' : event.side ? `${event.side} side` : undefined;
    if (sideLabel) parts.push(sideLabel);
    return parts.length > 0 ? `Feed: ${parts.join(', ')}` : `Feed: ${event.rawText || 'logged'}`;
  }
  if (event.kind === 'diaper') {
    if (event.diaperKind === 'both') return 'Diaper: both (wet + dirty)';
    if (event.diaperKind) return `Diaper: ${event.diaperKind}`;
    return 'Diaper change';
  }
  if (event.kind === 'meds') {
    const parts = [event.medName ?? 'Medication'];
    if (event.dose) parts.push(event.dose);
    return `Meds: ${parts.join(' ')}`;
  }
  return event.rawText.replace(/\s+/g, ' ').trim() || 'Care note';
}

export function parseCareTranscript(text: string, options: ParseCareOptions = {}): ParsedCareEvent {
  const rawText = text.trim();
  const normalized = normalizeSpokenQuantities(rawText);
  const id = options.id?.trim() || randomUUID();
  const recordedBy = options.recordedBy?.trim() || 'parent';
  const recordedAt = options.recordedAt && Number.isFinite(Date.parse(options.recordedAt))
    ? new Date(Date.parse(options.recordedAt)).toISOString()
    : new Date().toISOString();

  // 1. Check for medications first so "2.5 ml Tylenol" is never confused with a bottle feed.
  const matchedMed = KNOWN_MEDS.find(({ pattern }) => pattern.test(normalized));
  const hasMedKeyword = /\b(?:meds?|medicine|medication|dose|dosed|drops?|syringe|antibiotic|prescribed)\b/i.test(normalized);
  const dose = extractDose(normalized);
  const isFeedCue = /\b(?:feed|fed|bottle|formula|breast\s*milk|breastmilk|milk|nurs(?:ed|ing)|breastf(?:ed|eeding)|pumped|oz|ounces?)\b/i.test(normalized);

  if (matchedMed || (hasMedKeyword && !isFeedCue)) {
    const medName = matchedMed?.label ?? extractGenericMedName(normalized) ?? 'Medication';
    const event: ParsedCareEvent = {
      id,
      kind: 'meds',
      summary: '',
      medName,
      ...(dose !== undefined ? { dose } : {}),
      rawText,
      recordedBy,
      recordedAt,
    };
    event.summary = buildEventSummary(event);
    return event;
  }

  // 2. Check for diaper events.
  const hasDiaperWord = /\b(?:diaper|nappy)\b/i.test(normalized);
  const hasWetCue = /\b(?:wet|pee|peed|pee-pee|urine)\b/i.test(normalized);
  const hasDirtyCue = /\b(?:dirty|poop|pooped|poopy|poopie|stool|bm|bowel\s+movement|blowout|soiled)\b/i.test(normalized);
  const hasMixedCue = /\b(?:both|mixed)\b/i.test(normalized) && (hasDiaperWord || hasWetCue || hasDirtyCue);

  if (hasDiaperWord || hasWetCue || hasDirtyCue) {
    let diaperKind: DiaperKind | undefined;
    if ((hasWetCue && hasDirtyCue) || hasMixedCue) {
      diaperKind = 'both';
    } else if (hasDirtyCue) {
      diaperKind = 'dirty';
    } else if (hasWetCue) {
      diaperKind = 'wet';
    }
    const event: ParsedCareEvent = {
      id,
      kind: 'diaper',
      summary: '',
      ...(diaperKind !== undefined ? { diaperKind } : {}),
      rawText,
      recordedBy,
      recordedAt,
    };
    event.summary = buildEventSummary(event);
    return event;
  }

  // 3. Check for bottle or nursing feeds.
  const amountOz = extractAmountOz(normalized);
  const amountMl = extractAmountMl(normalized);
  const side = extractSide(normalized);
  const durationMinutes = extractDurationMinutes(normalized);

  if (isFeedCue || amountOz !== undefined || amountMl !== undefined || side !== undefined) {
    const event: ParsedCareEvent = {
      id,
      kind: 'feed',
      summary: '',
      ...(amountOz !== undefined ? { amountOz } : {}),
      ...(amountMl !== undefined ? { amountMl } : {}),
      ...(durationMinutes !== undefined ? { durationMinutes } : {}),
      ...(side !== undefined ? { side } : {}),
      rawText,
      recordedBy,
      recordedAt,
    };
    event.summary = buildEventSummary(event);
    return event;
  }

  // 4. Clean fallback for any general 3 AM note.
  const event: ParsedCareEvent = {
    id,
    kind: 'note',
    summary: '',
    rawText,
    recordedBy,
    recordedAt,
  };
  event.summary = buildEventSummary(event);
  return event;
}

function isOptionalPositiveNumber(value: unknown): value is number | undefined {
  return value === undefined || (typeof value === 'number' && Number.isFinite(value) && value >= 0);
}

function readStoredCareEvent(value: unknown): ParsedCareEvent | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.id !== 'string' || !raw.id.trim() ||
    typeof raw.kind !== 'string' || !CARE_KINDS.has(raw.kind as CareEventKind) ||
    typeof raw.summary !== 'string' ||
    typeof raw.rawText !== 'string' ||
    typeof raw.recordedBy !== 'string' || !raw.recordedBy.trim() ||
    typeof raw.recordedAt !== 'string' || !Number.isFinite(Date.parse(raw.recordedAt)) ||
    !isOptionalPositiveNumber(raw.amountOz) ||
    !isOptionalPositiveNumber(raw.amountMl) ||
    !isOptionalPositiveNumber(raw.durationMinutes) ||
    (raw.side !== undefined && (typeof raw.side !== 'string' || !NURSING_SIDES.has(raw.side as NursingSide))) ||
    (raw.diaperKind !== undefined && (typeof raw.diaperKind !== 'string' || !DIAPER_KINDS.has(raw.diaperKind as DiaperKind))) ||
    (raw.medName !== undefined && typeof raw.medName !== 'string') ||
    (raw.dose !== undefined && typeof raw.dose !== 'string')
  ) {
    return undefined;
  }

  return {
    id: raw.id,
    kind: raw.kind as CareEventKind,
    summary: raw.summary,
    ...(raw.amountOz !== undefined ? { amountOz: raw.amountOz } : {}),
    ...(raw.amountMl !== undefined ? { amountMl: raw.amountMl } : {}),
    ...(raw.durationMinutes !== undefined ? { durationMinutes: raw.durationMinutes } : {}),
    ...(raw.side !== undefined ? { side: raw.side as NursingSide } : {}),
    ...(raw.diaperKind !== undefined ? { diaperKind: raw.diaperKind as DiaperKind } : {}),
    ...(raw.medName !== undefined ? { medName: raw.medName } : {}),
    ...(raw.dose !== undefined ? { dose: raw.dose } : {}),
    rawText: raw.rawText,
    recordedBy: raw.recordedBy,
    recordedAt: raw.recordedAt,
  };
}

export class CareLogStore {
  readonly #path: string;
  readonly #now: () => number;
  #pending = Promise.resolve();

  constructor(options: CareLogStoreOptions = {}) {
    const dataDir = options.dataDir ?? join(homedir(), '.cunea');
    this.#path = options.filePath ?? join(dataDir, 'care-log.jsonl');
    this.#now = options.now ?? Date.now;
  }

  static async open(options: CareLogStoreOptions = {}): Promise<CareLogStore> {
    const store = new CareLogStore(options);
    await store.#ensureDirectory();
    return store;
  }

  get filePath(): string {
    return this.#path;
  }

  async logFromText(text: string, opts: ParseCareOptions = {}): Promise<ParsedCareEvent> {
    const event = parseCareTranscript(text, {
      ...opts,
      recordedAt: opts.recordedAt ?? new Date(this.#now()).toISOString(),
    });
    return this.#appendValidated(event);
  }

  async logStructured(entry: StructuredCareInput): Promise<ParsedCareEvent> {
    if (!CARE_KINDS.has(entry.kind)) {
      throw new Error(`Unsupported care event kind: ${String(entry.kind)}`);
    }
    const rawText = entry.rawText?.trim() ?? entry.summary?.trim() ?? '';
    const recordedAt = entry.recordedAt && Number.isFinite(Date.parse(entry.recordedAt))
      ? new Date(Date.parse(entry.recordedAt)).toISOString()
      : new Date(this.#now()).toISOString();
    const candidate: ParsedCareEvent = {
      id: entry.id?.trim() || randomUUID(),
      kind: entry.kind,
      summary: entry.summary?.trim() || '',
      ...(entry.amountOz !== undefined ? { amountOz: entry.amountOz } : {}),
      ...(entry.amountMl !== undefined ? { amountMl: entry.amountMl } : {}),
      ...(entry.durationMinutes !== undefined ? { durationMinutes: entry.durationMinutes } : {}),
      ...(entry.side !== undefined ? { side: entry.side } : {}),
      ...(entry.diaperKind !== undefined ? { diaperKind: entry.diaperKind } : {}),
      ...(entry.medName !== undefined ? { medName: entry.medName } : {}),
      ...(entry.dose !== undefined ? { dose: entry.dose } : {}),
      rawText,
      recordedBy: entry.recordedBy?.trim() || 'parent',
      recordedAt,
    };
    if (!candidate.summary) {
      candidate.summary = buildEventSummary(candidate);
    }
    const validated = readStoredCareEvent(candidate);
    if (!validated) {
      throw new Error('Invalid structured care log entry.');
    }
    return this.#appendValidated(validated);
  }

  async recent(hours = 24, limit = 100): Promise<ParsedCareEvent[]> {
    const safeHours = Number.isFinite(hours) && hours > 0 ? hours : 24;
    const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 100;
    return this.#serialize(async () => {
      const entries = await this.#readAll();
      const cutoff = this.#now() - safeHours * HOUR_MS;
      return entries
        .filter((entry) => Date.parse(entry.recordedAt) >= cutoff)
        .sort((a, b) => Date.parse(b.recordedAt) - Date.parse(a.recordedAt))
        .slice(0, safeLimit);
    });
  }

  async deleteEntry(id: string): Promise<boolean> {
    if (!id.trim()) return false;
    return this.#serialize(async () => {
      const entries = await this.#readAll();
      const remaining = entries.filter((entry) => entry.id !== id);
      if (remaining.length === entries.length) return false;
      await this.#rewriteAtomically(remaining);
      return true;
    });
  }

  async summarizeForDossier(hours = 48): Promise<CareDossierSummary> {
    const safeHours = Number.isFinite(hours) && hours > 0 ? hours : 48;
    const now = this.#now();
    const entries = await this.recent(safeHours, Number.MAX_SAFE_INTEGER);

    let feedCount = 0;
    let ozTotal = 0;
    let mlTotal = 0;
    let totalNursingMinutes = 0;
    let diaperCount = 0;
    let wetDiapers = 0;
    let dirtyDiapers = 0;
    let bothDiapers = 0;
    let medCount = 0;
    let noteCount = 0;
    let lastFeedAt: string | null = null;
    let lastDiaperAt: string | null = null;
    let lastMedsAt: string | null = null;
    let lastMedSummary: string | null = null;

    // `entries` is sorted newest-first, so the first seen entry of each kind is the latest.
    for (const entry of entries) {
      if (entry.kind === 'feed') {
        feedCount++;
        lastFeedAt ??= entry.recordedAt;
        if (entry.amountOz !== undefined && entry.amountMl !== undefined) {
          ozTotal += entry.amountOz;
          mlTotal += entry.amountMl;
        } else if (entry.amountOz !== undefined) {
          ozTotal += entry.amountOz;
          mlTotal += entry.amountOz * ML_PER_FL_OZ;
        } else if (entry.amountMl !== undefined) {
          mlTotal += entry.amountMl;
          ozTotal += entry.amountMl / ML_PER_FL_OZ;
        }
        if (entry.durationMinutes !== undefined) {
          totalNursingMinutes += entry.durationMinutes;
        }
      } else if (entry.kind === 'diaper') {
        diaperCount++;
        lastDiaperAt ??= entry.recordedAt;
        if (entry.diaperKind === 'wet') {
          wetDiapers++;
        } else if (entry.diaperKind === 'dirty') {
          dirtyDiapers++;
        } else if (entry.diaperKind === 'both') {
          bothDiapers++;
          wetDiapers++;
          dirtyDiapers++;
        }
      } else if (entry.kind === 'meds') {
        medCount++;
        if (lastMedsAt === null) {
          lastMedsAt = entry.recordedAt;
          lastMedSummary = entry.summary;
        }
      } else {
        noteCount++;
      }
    }

    return {
      windowHours: safeHours,
      generatedAt: new Date(now).toISOString(),
      totalEntries: entries.length,
      feedCount,
      totalOz: roundTo(ozTotal, 2),
      totalMl: roundTo(mlTotal, 1),
      totalNursingMinutes: roundTo(totalNursingMinutes, 1),
      diaperCount,
      wetDiapers,
      dirtyDiapers,
      bothDiapers,
      medCount,
      noteCount,
      lastFeedAt,
      lastDiaperAt,
      lastMedsAt,
      lastMedSummary,
    };
  }

  #appendValidated(event: ParsedCareEvent): Promise<ParsedCareEvent> {
    return this.#serialize(async () => {
      await this.#ensureDirectory();
      await appendFile(this.#path, JSON.stringify(event) + '\n', { mode: 0o600 });
      await chmod(this.#path, 0o600);
      return { ...event };
    });
  }

  async #ensureDirectory(): Promise<void> {
    const directory = dirname(this.#path);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await chmod(directory, 0o700);
  }

  async #readAll(): Promise<ParsedCareEvent[]> {
    await this.#ensureDirectory();
    let contents: string;
    try {
      await chmod(this.#path, 0o600);
      contents = await readFile(this.#path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const result: ParsedCareEvent[] = [];
    for (const line of contents.split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed = readStoredCareEvent(JSON.parse(line));
        if (parsed) result.push(parsed);
      } catch {
        // Ignore malformed JSONL lines gracefully.
      }
    }
    return result;
  }

  async #rewriteAtomically(entries: readonly ParsedCareEvent[]): Promise<void> {
    await this.#ensureDirectory();
    const temporary = `${this.#path}.${randomUUID()}.tmp`;
    try {
      const payload = entries.map((entry) => JSON.stringify(entry) + '\n').join('');
      await writeFile(temporary, payload, { mode: 0o600, flag: 'wx' });
      await chmod(temporary, 0o600);
      await rename(temporary, this.#path);
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }

  #serialize<T>(run: () => Promise<T>): Promise<T> {
    const operation = this.#pending.then(run);
    this.#pending = operation.then(() => undefined, () => undefined);
    return operation;
  }
}

export async function transcribeLocalAudio(
  audioPath: string,
  options: TranscribeAudioOptions = {},
): Promise<LocalTranscriptionResult> {
  if (typeof audioPath !== 'string' || !audioPath.trim() || /\p{Cc}/u.test(audioPath)) {
    throw new Error('Provide a valid audio file path for local transcription.');
  }

  const binary = options.binary?.trim() || 'whisper-cli';
  const args: string[] = ['-f', audioPath, '-nt'];
  if (options.modelPath?.trim()) {
    args.push('-m', options.modelPath.trim());
  }
  if (options.language?.trim()) {
    args.push('-l', options.language.trim());
  }

  const execImpl: ExecFileImpl = options.execImpl ?? (async (file, cmdArgs, execOpts) => {
    const result = await execFileAsync(file, [...cmdArgs], {
      timeout: execOpts?.timeout,
      maxBuffer: execOpts?.maxBuffer,
      encoding: 'utf8',
    });
    return { stdout: result.stdout, stderr: result.stderr };
  });

  try {
    const { stdout } = await execImpl(binary, args, {
      timeout: options.timeoutMs ?? 60_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    const transcript = stdout
      .replace(/\[\d{2}:\d{2}:\d{2}(?:\.\d+)?\s*-->\s*\d{2}:\d{2}:\d{2}(?:\.\d+)?\]\s*/g, '')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .join(' ')
      .trim();

    return { transcript, binary, audioPath };
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') {
      throw new Error(
        `Offline transcription binary "${binary}" is not installed or not on PATH. Install whisper.cpp to transcribe locally.`,
        { cause: error },
      );
    }
    throw new Error(
      `Local audio transcription failed via "${binary}": ${err.message || String(error)}`,
      { cause: error },
    );
  }
}
