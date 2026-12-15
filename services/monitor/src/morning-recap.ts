import { randomUUID } from 'node:crypto';
import type { CareDossierSummary } from './care-logger.ts';

export interface MorningRecapSleepBout {
  startAt: string;
  endAt: string;
  durationMinutes: number;
  stage?: string;
}

export interface MorningRecapTempPoint {
  timestamp: string;
  tempF: number;
  humidityPct?: number;
}

export interface MorningRecapCareTotals {
  feeds: number;
  totalOz: number;
  wetDiapers: number;
  dirtyDiapers: number;
  meds: number;
}

export interface MorningRecapInput {
  dateLabel?: string;
  babyName?: string;
  sleepBouts: MorningRecapSleepBout[];
  wakeUps: number;
  longestStretchMinutes: number;
  totalSleepMinutes: number;
  careTotals?: MorningRecapCareTotals;
  tempSeries?: MorningRecapTempPoint[];
  highlights?: string[];
  snapshotJpegBase64?: string | null;
  generatedAt?: string;
}

export interface MorningRecapStats {
  totalSleepHours: number;
  longestStretchHours: number;
  wakeUps: number;
  feeds: number;
  totalOz: number;
  diapers: number;
  avgTempF: number | null;
  avgHumidityPct: number | null;
}

export interface MorningRecapCard {
  id: string;
  dateLabel: string;
  headline: string;
  stats: MorningRecapStats;
  highlights: string[];
  svg: string;
  html: string;
  generatedAt: string;
}

const CARD_WIDTH = 1200;
const CARD_HEIGHT = 630;
const MAX_BASE64_LENGTH = 5 * 1024 * 1024;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

const SHORT_MONTHS = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec',
];

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function finiteNonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function escapeXml(raw: string): string {
  return raw
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function truncateText(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function sanitizeJpegBase64(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  let candidate = raw.trim();
  if (!candidate) return null;
  const dataPrefix = 'data:image/jpeg;base64,';
  if (candidate.startsWith(dataPrefix)) {
    candidate = candidate.slice(dataPrefix.length);
  }
  candidate = candidate.replace(/[\r\n]/g, '');
  if (
    candidate.length === 0 ||
    candidate.length > MAX_BASE64_LENGTH ||
    candidate.length % 4 !== 0 ||
    !BASE64_PATTERN.test(candidate)
  ) {
    return null;
  }
  return candidate;
}

function formatUtcDateLabel(isoTimestamp: string): string {
  const date = new Date(isoTimestamp);
  const month = SHORT_MONTHS[date.getUTCMonth()] ?? 'Day';
  const day = date.getUTCDate();
  const year = date.getUTCFullYear();
  return `${month} ${day}, ${year}`;
}

function formatUtcClock(ms: number): string {
  const date = new Date(ms);
  const hours = String(date.getUTCHours()).padStart(2, '0');
  const minutes = String(date.getUTCMinutes()).padStart(2, '0');
  return `${hours}:${minutes}`;
}

function boutFillColor(stage?: string): string {
  const normalized = stage?.trim().toLowerCase() ?? '';
  if (normalized.includes('deep')) return '#6366F1';
  if (normalized.includes('rem') || normalized.includes('active')) return '#38BDF8';
  if (normalized.includes('light')) return '#818CF8';
  return '#7C8CF8';
}

function buildHeadline(stats: MorningRecapStats): string {
  if (stats.totalSleepHours > 0 && stats.longestStretchHours > 0) {
    return `${stats.totalSleepHours.toFixed(1)}h total sleep · ${stats.longestStretchHours.toFixed(1)}h longest stretch`;
  }
  if (stats.totalSleepHours > 0) {
    const wakeLabel = stats.wakeUps === 1 ? '1 wake-up' : `${stats.wakeUps} wake-ups`;
    return `${stats.totalSleepHours.toFixed(1)}h total sleep · ${wakeLabel}`;
  }
  return 'Quiet night logged';
}

/**
 * Converts a CareDossierSummary from the care logger into MorningRecapCareTotals.
 */
export function careTotalsFromDossier(summary: CareDossierSummary): MorningRecapCareTotals {
  return {
    feeds: summary.feedCount,
    totalOz: summary.totalOz,
    wetDiapers: summary.wetDiapers,
    dirtyDiapers: summary.dirtyDiapers,
    meds: summary.medCount,
  };
}

interface NormalizedBout {
  startMs: number;
  endMs: number;
  durationMinutes: number;
  stage?: string;
}

interface NormalizedTempPoint {
  ms: number;
  tempF: number;
  humidityPct?: number;
}

function normalizeBouts(bouts: readonly MorningRecapSleepBout[]): NormalizedBout[] {
  const result: NormalizedBout[] = [];
  for (const bout of bouts) {
    const startMs = Date.parse(bout.startAt);
    const parsedEndMs = Date.parse(bout.endAt);
    const durationMinutes = finiteNonNegative(bout.durationMinutes);
    if (!Number.isFinite(startMs)) continue;
    const endMs =
      Number.isFinite(parsedEndMs) && parsedEndMs > startMs
        ? parsedEndMs
        : startMs + Math.max(1, durationMinutes) * 60_000;
    result.push({
      startMs,
      endMs,
      durationMinutes: durationMinutes > 0 ? durationMinutes : (endMs - startMs) / 60_000,
      ...(bout.stage ? { stage: bout.stage } : {}),
    });
  }
  result.sort((a, b) => a.startMs - b.startMs);
  return result;
}

function normalizeTempSeries(
  series: readonly MorningRecapTempPoint[] | undefined,
): NormalizedTempPoint[] {
  if (!series || series.length === 0) return [];
  const result: NormalizedTempPoint[] = [];
  for (const point of series) {
    const ms = Date.parse(point.timestamp);
    if (!Number.isFinite(ms) || !Number.isFinite(point.tempF)) continue;
    const humidityPct =
      typeof point.humidityPct === 'number' && Number.isFinite(point.humidityPct)
        ? point.humidityPct
        : undefined;
    result.push({
      ms,
      tempF: point.tempF,
      ...(humidityPct !== undefined ? { humidityPct } : {}),
    });
  }
  result.sort((a, b) => a.ms - b.ms);
  return result;
}

function renderSleepTimeline(bouts: readonly NormalizedBout[]): string {
  const panelX = 40;
  const panelY = 252;
  const panelW = 1120;
  const panelH = 138;
  const barX = 64;
  const barY = 304;
  const barW = 1072;
  const barH = 34;

  if (bouts.length === 0) {
    return [
      `<g aria-label="Sleep timeline">`,
      `  <rect x="${panelX}" y="${panelY}" width="${panelW}" height="${panelH}" rx="16" fill="#131D36" stroke="#26355C" stroke-width="1"/>`,
      `  <text x="${barX}" y="${panelY + 30}" fill="#94A3B8" font-size="12" font-weight="700" letter-spacing="1.4">SLEEP TIMELINE</text>`,
      `  <rect x="${barX}" y="${barY}" width="${barW}" height="${barH}" rx="10" fill="#0D1426" stroke="#1E2B4B" stroke-width="1"/>`,
      `  <text x="${barX + barW / 2}" y="${barY + 22}" text-anchor="middle" fill="#64748B" font-size="13">No sleep bouts recorded in this window</text>`,
      `</g>`,
    ].join('\n');
  }

  const windowStart = bouts[0].startMs;
  const windowEnd = Math.max(...bouts.map((b) => b.endMs), windowStart + 60_000);
  const spanMs = Math.max(60_000, windowEnd - windowStart);

  const rects: string[] = [];
  for (const bout of bouts) {
    const startFrac = (bout.startMs - windowStart) / spanMs;
    const endFrac = (bout.endMs - windowStart) / spanMs;
    const x = roundTo(barX + startFrac * barW, 1);
    const width = roundTo(Math.max(8, (endFrac - startFrac) * barW), 1);
    const fill = boutFillColor(bout.stage);
    const titleLabel = escapeXml(
      `${bout.stage ? `${bout.stage} · ` : ''}${roundTo(bout.durationMinutes, 0)}m`,
    );
    rects.push(
      `  <rect x="${x}" y="${barY + 3}" width="${Math.min(width, barX + barW - x)}" height="${barH - 6}" rx="7" fill="${fill}"><title>${titleLabel}</title></rect>`,
    );
    if (width >= 76) {
      const hoursLabel =
        bout.durationMinutes >= 60
          ? `${roundTo(bout.durationMinutes / 60, 1)}h`
          : `${Math.round(bout.durationMinutes)}m`;
      rects.push(
        `  <text x="${roundTo(x + width / 2, 1)}" y="${barY + 21}" text-anchor="middle" fill="#0B1020" font-size="11" font-weight="700">${escapeXml(hoursLabel)}</text>`,
      );
    }
  }

  const ticks: string[] = [];
  const tickCount = 5;
  for (let i = 0; i < tickCount; i++) {
    const frac = i / (tickCount - 1);
    const tickMs = windowStart + frac * spanMs;
    const tx = roundTo(barX + frac * barW, 1);
    const anchor = i === 0 ? 'start' : i === tickCount - 1 ? 'end' : 'middle';
    ticks.push(
      `  <text x="${tx}" y="${barY + barH + 24}" text-anchor="${anchor}" fill="#94A3B8" font-size="12">${escapeXml(formatUtcClock(tickMs))}</text>`,
    );
  }

  const rangeSummary = escapeXml(`${formatUtcClock(windowStart)} – ${formatUtcClock(windowEnd)} UTC`);

  return [
    `<g aria-label="Sleep timeline">`,
    `  <rect x="${panelX}" y="${panelY}" width="${panelW}" height="${panelH}" rx="16" fill="#131D36" stroke="#26355C" stroke-width="1"/>`,
    `  <text x="${barX}" y="${panelY + 30}" fill="#94A3B8" font-size="12" font-weight="700" letter-spacing="1.4">SLEEP TIMELINE</text>`,
    `  <text x="${barX + barW}" y="${panelY + 30}" text-anchor="end" fill="#CBD5E1" font-size="12">${rangeSummary}</text>`,
    `  <rect x="${barX}" y="${barY}" width="${barW}" height="${barH}" rx="10" fill="#0D1426" stroke="#1E2B4B" stroke-width="1"/>`,
    ...rects,
    ...ticks,
    `</g>`,
  ].join('\n');
}

function renderTempChart(points: readonly NormalizedTempPoint[]): string {
  const panelX = 40;
  const panelY = 410;
  const panelW = 560;
  const panelH = 184;
  const plotX = 82;
  const plotY = 462;
  const plotW = 492;
  const plotH = 96;

  if (points.length === 0) {
    return [
      `<g aria-label="Room temperature trend">`,
      `  <rect x="${panelX}" y="${panelY}" width="${panelW}" height="${panelH}" rx="16" fill="#131D36" stroke="#26355C" stroke-width="1"/>`,
      `  <text x="${panelX + 24}" y="${panelY + 30}" fill="#94A3B8" font-size="12" font-weight="700" letter-spacing="1.4">NURSERY CLIMATE</text>`,
      `  <text x="${panelX + panelW / 2}" y="${panelY + 104}" text-anchor="middle" fill="#64748B" font-size="13">No temperature telemetry logged overnight</text>`,
      `</g>`,
    ].join('\n');
  }

  if (points.length === 1) {
    const single = points[0];
    const singleText = escapeXml(
      `${single.tempF.toFixed(1)}°F${single.humidityPct !== undefined ? ` · ${Math.round(single.humidityPct)}% RH` : ''}`,
    );
    return [
      `<g aria-label="Room temperature trend">`,
      `  <rect x="${panelX}" y="${panelY}" width="${panelW}" height="${panelH}" rx="16" fill="#131D36" stroke="#26355C" stroke-width="1"/>`,
      `  <text x="${panelX + 24}" y="${panelY + 30}" fill="#94A3B8" font-size="12" font-weight="700" letter-spacing="1.4">NURSERY CLIMATE</text>`,
      `  <text x="${panelX + panelW / 2}" y="${panelY + 104}" text-anchor="middle" fill="#FBBF24" font-size="22" font-weight="700">${singleText}</text>`,
      `</g>`,
    ].join('\n');
  }

  const minMs = points[0].ms;
  const maxMs = Math.max(points[points.length - 1].ms, minMs + 1);
  const temps = points.map((p) => p.tempF);
  const rawMinTemp = Math.min(...temps);
  const rawMaxTemp = Math.max(...temps);
  const pad = Math.max(1.5, (rawMaxTemp - rawMinTemp) * 0.25);
  const minTemp = rawMinTemp - pad;
  const maxTemp = rawMaxTemp + pad;
  const tempSpan = Math.max(1, maxTemp - minTemp);

  const coords = points.map((pt, idx) => {
    const xFrac = maxMs > minMs ? (pt.ms - minMs) / (maxMs - minMs) : idx / (points.length - 1);
    const yFrac = (pt.tempF - minTemp) / tempSpan;
    const x = roundTo(plotX + xFrac * plotW, 1);
    const y = roundTo(plotY + plotH - yFrac * plotH, 1);
    return { x, y, pt };
  });

  const polylinePoints = coords.map((c) => `${c.x},${c.y}`).join(' ');
  const areaPoints = `${plotX},${plotY + plotH} ${polylinePoints} ${coords[coords.length - 1].x},${plotY + plotH}`;
  const rangeLabel = escapeXml(`${rawMinTemp.toFixed(1)}°F – ${rawMaxTemp.toFixed(1)}°F`);
  const highLabel = escapeXml(`${maxTemp.toFixed(0)}°`);
  const lowLabel = escapeXml(`${minTemp.toFixed(0)}°`);
  const first = coords[0];
  const last = coords[coords.length - 1];

  return [
    `<g aria-label="Room temperature trend">`,
    `  <rect x="${panelX}" y="${panelY}" width="${panelW}" height="${panelH}" rx="16" fill="#131D36" stroke="#26355C" stroke-width="1"/>`,
    `  <text x="${panelX + 24}" y="${panelY + 30}" fill="#94A3B8" font-size="12" font-weight="700" letter-spacing="1.4">NURSERY CLIMATE</text>`,
    `  <text x="${panelX + panelW - 24}" y="${panelY + 30}" text-anchor="end" fill="#FDE68A" font-size="12" font-weight="600">${rangeLabel}</text>`,
    `  <line x1="${plotX}" y1="${plotY}" x2="${plotX + plotW}" y2="${plotY}" stroke="#1E2B4B" stroke-dasharray="3 4"/>`,
    `  <line x1="${plotX}" y1="${plotY + plotH / 2}" x2="${plotX + plotW}" y2="${plotY + plotH / 2}" stroke="#1E2B4B" stroke-dasharray="3 4"/>`,
    `  <line x1="${plotX}" y1="${plotY + plotH}" x2="${plotX + plotW}" y2="${plotY + plotH}" stroke="#26355C"/>`,
    `  <text x="${plotX - 8}" y="${plotY + 4}" text-anchor="end" fill="#64748B" font-size="11">${highLabel}</text>`,
    `  <text x="${plotX - 8}" y="${plotY + plotH + 4}" text-anchor="end" fill="#64748B" font-size="11">${lowLabel}</text>`,
    `  <polygon points="${areaPoints}" fill="url(#temp-fill)"/>`,
    `  <polyline points="${polylinePoints}" fill="none" stroke="#FBBF24" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>`,
    `  <circle cx="${first.x}" cy="${first.y}" r="4" fill="#FBBF24"/>`,
    `  <circle cx="${last.x}" cy="${last.y}" r="4" fill="#FDE68A" stroke="#FBBF24" stroke-width="2"/>`,
    `  <text x="${plotX}" y="${panelY + panelH - 12}" fill="#94A3B8" font-size="11">${escapeXml(formatUtcClock(minMs))}</text>`,
    `  <text x="${plotX + plotW}" y="${panelY + panelH - 12}" text-anchor="end" fill="#94A3B8" font-size="11">${escapeXml(formatUtcClock(maxMs))}</text>`,
    `</g>`,
  ].join('\n');
}

function renderHighlights(highlights: readonly string[], medsCount: number): string {
  const panelX = 620;
  const panelY = 410;
  const panelW = 540;
  const panelH = 184;
  const visible = highlights.slice(0, 4);

  const items = visible.map((item, idx) => {
    const rowY = panelY + 66 + idx * 28;
    return [
      `  <circle cx="${panelX + 30}" cy="${rowY - 4}" r="3.5" fill="#34D399"/>`,
      `  <text x="${panelX + 44}" y="${rowY}" fill="#E2E8F0" font-size="14">${escapeXml(truncateText(item, 58))}</text>`,
    ].join('\n');
  });

  const medsBadge =
    medsCount > 0
      ? `  <text x="${panelX + panelW - 24}" y="${panelY + 30}" text-anchor="end" fill="#38BDF8" font-size="12" font-weight="600">${escapeXml(`${medsCount} med${medsCount === 1 ? '' : 's'} logged`)}</text>`
      : '';

  return [
    `<g aria-label="Night highlights">`,
    `  <rect x="${panelX}" y="${panelY}" width="${panelW}" height="${panelH}" rx="16" fill="#131D36" stroke="#26355C" stroke-width="1"/>`,
    `  <text x="${panelX + 24}" y="${panelY + 30}" fill="#94A3B8" font-size="12" font-weight="700" letter-spacing="1.4">HIGHLIGHTS</text>`,
    medsBadge,
    ...items,
    `</g>`,
  ]
    .filter(Boolean)
    .join('\n');
}

function renderStatPills(
  stats: MorningRecapStats,
  boutCount: number,
  wetDiapers: number,
  dirtyDiapers: number,
): string {
  const pills = [
    {
      label: 'TOTAL SLEEP',
      value: `${stats.totalSleepHours.toFixed(1)}h`,
      sub: `${stats.wakeUps} ${stats.wakeUps === 1 ? 'wake-up' : 'wake-ups'}`,
      accent: '#818CF8',
    },
    {
      label: 'LONGEST STRETCH',
      value: `${stats.longestStretchHours.toFixed(1)}h`,
      sub: `${boutCount} ${boutCount === 1 ? 'bout' : 'bouts'}`,
      accent: '#6366F1',
    },
    {
      label: 'FEEDS',
      value: String(stats.feeds),
      sub: stats.totalOz > 0 ? `${stats.totalOz} oz total` : 'overnight',
      accent: '#34D399',
    },
    {
      label: 'DIAPERS',
      value: String(stats.diapers),
      sub: `${wetDiapers}W · ${dirtyDiapers}D`,
      accent: '#38BDF8',
    },
    {
      label: 'ROOM TEMP',
      value: stats.avgTempF !== null ? `${stats.avgTempF.toFixed(1)}°F` : '—',
      sub:
        stats.avgHumidityPct !== null
          ? `${Math.round(stats.avgHumidityPct)}% humidity`
          : 'no sensor',
      accent: '#FBBF24',
    },
  ];

  const startX = 40;
  const y = 146;
  const pillW = 212;
  const pillH = 86;
  const gap = 15;

  return pills
    .map((pill, idx) => {
      const x = startX + idx * (pillW + gap);
      return [
        `<g aria-label="${escapeXml(pill.label)}">`,
        `  <rect x="${x}" y="${y}" width="${pillW}" height="${pillH}" rx="14" fill="#131D36" stroke="#26355C" stroke-width="1"/>`,
        `  <rect x="${x}" y="${y + 16}" width="4" height="${pillH - 32}" rx="2" fill="${pill.accent}"/>`,
        `  <text x="${x + 18}" y="${y + 26}" fill="#94A3B8" font-size="11" font-weight="700" letter-spacing="1.1">${escapeXml(pill.label)}</text>`,
        `  <text x="${x + 18}" y="${y + 55}" fill="#F8FAFC" font-size="25" font-weight="700">${escapeXml(pill.value)}</text>`,
        `  <text x="${x + 18}" y="${y + 74}" fill="#94A3B8" font-size="12">${escapeXml(pill.sub)}</text>`,
        `</g>`,
      ].join('\n');
    })
    .join('\n');
}

function buildStandaloneHtml(title: string, dateLabel: string, svg: string): string {
  const safeTitle = escapeXml(title);
  const safeDate = escapeXml(dateLabel);
  return [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '  <meta charset="utf-8" />',
    '  <meta name="viewport" content="width=device-width, initial-scale=1" />',
    `  <title>${safeTitle} — ${safeDate}</title>`,
    '  <style>',
    '    :root { color-scheme: dark; }',
    '    * { box-sizing: border-box; }',
    '    body {',
    '      margin: 0;',
    '      min-height: 100vh;',
    '      display: flex;',
    '      align-items: center;',
    '      justify-content: center;',
    '      padding: 24px;',
    '      background: #070B14;',
    '      color: #F8FAFC;',
    '      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;',
    '    }',
    '    main {',
    '      width: 100%;',
    '      max-width: 1200px;',
    '      border-radius: 20px;',
    '      overflow: hidden;',
    '      box-shadow: 0 24px 64px rgba(0, 0, 0, 0.55);',
    '    }',
    '    svg { display: block; width: 100%; height: auto; }',
    '    @media print {',
    '      body { background: #0B1020; padding: 0; }',
    '      main { box-shadow: none; border-radius: 0; max-width: none; }',
    '    }',
    '  </style>',
    '</head>',
    '<body>',
    '  <main>',
    svg,
    '  </main>',
    '</body>',
    '</html>',
  ].join('\n');
}

/**
 * Generates an offline, self-contained 1200x630 Morning Recap SVG Story Card
 * and standalone printable/shareable HTML wrapper with strict XML/HTML escaping.
 */
export function generateMorningRecap(input: MorningRecapInput): MorningRecapCard {
  const generatedAt =
    input.generatedAt && Number.isFinite(Date.parse(input.generatedAt))
      ? new Date(Date.parse(input.generatedAt)).toISOString()
      : new Date().toISOString();

  const dateLabel = input.dateLabel?.trim() || formatUtcDateLabel(generatedAt);
  const babyName = input.babyName?.trim() || '';

  const normalizedBouts = normalizeBouts(input.sleepBouts ?? []);
  const normalizedTemp = normalizeTempSeries(input.tempSeries);

  const totalSleepHours = roundTo(finiteNonNegative(input.totalSleepMinutes) / 60, 1);
  const longestStretchHours = roundTo(finiteNonNegative(input.longestStretchMinutes) / 60, 1);
  const wakeUps = Math.round(finiteNonNegative(input.wakeUps));

  const feeds = Math.round(finiteNonNegative(input.careTotals?.feeds));
  const totalOz = roundTo(finiteNonNegative(input.careTotals?.totalOz), 1);
  const wetDiapers = Math.round(finiteNonNegative(input.careTotals?.wetDiapers));
  const dirtyDiapers = Math.round(finiteNonNegative(input.careTotals?.dirtyDiapers));
  const diapers = wetDiapers + dirtyDiapers;
  const meds = Math.round(finiteNonNegative(input.careTotals?.meds));

  const avgTempF =
    normalizedTemp.length > 0
      ? roundTo(
          normalizedTemp.reduce((sum, pt) => sum + pt.tempF, 0) / normalizedTemp.length,
          1,
        )
      : null;

  const humidityValues = normalizedTemp
    .map((pt) => pt.humidityPct)
    .filter((value): value is number => value !== undefined);
  const avgHumidityPct =
    humidityValues.length > 0
      ? roundTo(
          humidityValues.reduce((sum, value) => sum + value, 0) / humidityValues.length,
          1,
        )
      : null;

  const stats: MorningRecapStats = {
    totalSleepHours,
    longestStretchHours,
    wakeUps,
    feeds,
    totalOz,
    diapers,
    avgTempF,
    avgHumidityPct,
  };

  const headline = buildHeadline(stats);

  const suppliedHighlights = (input.highlights ?? [])
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  const highlights: string[] =
    suppliedHighlights.length > 0
      ? suppliedHighlights
      : [
          totalSleepHours > 0
            ? `${wakeUps === 0 ? 'Slept through without wake-ups' : `${wakeUps} overnight ${wakeUps === 1 ? 'wake-up' : 'wake-ups'} recorded`}`
            : 'Calm monitoring session with no alerts',
          ...(avgTempF !== null ? [`Average nursery temperature ${avgTempF.toFixed(1)}°F`] : []),
          ...(feeds > 0
            ? [`${feeds} overnight ${feeds === 1 ? 'feed' : 'feeds'}${totalOz > 0 ? ` (${totalOz} oz)` : ''}`]
            : []),
        ];

  const safeSnapshot = sanitizeJpegBase64(input.snapshotJpegBase64);
  const cardTitle = babyName ? `${babyName} · Morning Recap` : 'Morning Recap';

  const snapshotBlock = safeSnapshot
    ? [
        `<g aria-label="Nursery snapshot">`,
        `  <rect x="960" y="34" width="200" height="96" rx="14" fill="#0D1426" stroke="#334572" stroke-width="1.5"/>`,
        `  <image href="data:image/jpeg;base64,${safeSnapshot}" x="962" y="36" width="196" height="92" preserveAspectRatio="xMidYMid slice" clip-path="url(#snapshot-clip)"/>`,
        `</g>`,
      ].join('\n')
    : '';

  const titleMaxChars = safeSnapshot ? 42 : 56;
  const headlineMaxChars = safeSnapshot ? 58 : 78;

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${CARD_WIDTH} ${CARD_HEIGHT}" width="${CARD_WIDTH}" height="${CARD_HEIGHT}" role="img" aria-label="${escapeXml(cardTitle)}">`,
    `  <title>${escapeXml(cardTitle)}</title>`,
    `  <defs>`,
    `    <linearGradient id="night-bg" x1="0" y1="0" x2="1" y2="1">`,
    `      <stop offset="0%" stop-color="#0B1020"/>`,
    `      <stop offset="55%" stop-color="#111A33"/>`,
    `      <stop offset="100%" stop-color="#0C1326"/>`,
    `    </linearGradient>`,
    `    <radialGradient id="moon-glow" cx="0.15" cy="0.08" r="0.55">`,
    `      <stop offset="0%" stop-color="#3B4F9A" stop-opacity="0.32"/>`,
    `      <stop offset="100%" stop-color="#0B1020" stop-opacity="0"/>`,
    `    </radialGradient>`,
    `    <linearGradient id="temp-fill" x1="0" y1="0" x2="0" y2="1">`,
    `      <stop offset="0%" stop-color="#FBBF24" stop-opacity="0.28"/>`,
    `      <stop offset="100%" stop-color="#FBBF24" stop-opacity="0"/>`,
    `    </linearGradient>`,
    `    <clipPath id="snapshot-clip">`,
    `      <rect x="962" y="36" width="196" height="92" rx="12"/>`,
    `    </clipPath>`,
    `  </defs>`,
    `  <g font-family="-apple-system, BlinkMacSystemFont, Segoe UI, Roboto, Helvetica, Arial, sans-serif">`,
    `    <rect x="0" y="0" width="${CARD_WIDTH}" height="${CARD_HEIGHT}" rx="20" fill="url(#night-bg)"/>`,
    `    <rect x="0" y="0" width="${CARD_WIDTH}" height="${CARD_HEIGHT}" rx="20" fill="url(#moon-glow)"/>`,
    `    <rect x="1" y="1" width="${CARD_WIDTH - 2}" height="${CARD_HEIGHT - 2}" rx="19" fill="none" stroke="#25355D" stroke-width="2"/>`,
    `    <text x="40" y="54" fill="#818CF8" font-size="12" font-weight="700" letter-spacing="1.8">MORNING RECAP · ${escapeXml(dateLabel.toUpperCase())}</text>`,
    `    <text x="40" y="92" fill="#F8FAFC" font-size="34" font-weight="700">${escapeXml(truncateText(cardTitle, titleMaxChars))}</text>`,
    `    <text x="40" y="122" fill="#CBD5E1" font-size="18" font-weight="500">${escapeXml(truncateText(headline, headlineMaxChars))}</text>`,
    snapshotBlock,
    renderStatPills(stats, normalizedBouts.length, wetDiapers, dirtyDiapers),
    renderSleepTimeline(normalizedBouts),
    renderTempChart(normalizedTemp),
    renderHighlights(highlights, meds),
    `  </g>`,
    `</svg>`,
  ]
    .filter(Boolean)
    .join('\n');

  const html = buildStandaloneHtml(cardTitle, dateLabel, svg);

  return {
    id: randomUUID(),
    dateLabel,
    headline,
    stats,
    highlights,
    svg,
    html,
    generatedAt,
  };
}
