import {
  ASSETS_24,
  MODE_SPECS,
  type AssetPair,
  type CapitalMode,
  type SystemConfig,
  type ThemeId,
  type TimeframeLabel,
  type TradingMode,
} from '../shared/types.ts';

const THEME_IDS: ThemeId[] = ['cyan_neon', 'emerald_matrix', 'violet_nebula', 'solar_crimson'];

export const TIMEFRAME_LABELS: TimeframeLabel[] = ['1m', '5m', '15m', '1h', '4h', '1d'];

export function parseCandleQuery(input: { timeframe: unknown; count: unknown; before?: unknown }): {
  timeframe?: TimeframeLabel;
  count?: number;
  before?: number;
  error?: string;
} {
  const timeframe = String(input.timeframe ?? '');
  if (!TIMEFRAME_LABELS.includes(timeframe as TimeframeLabel)) return { error: `Unsupported timeframe: ${timeframe}` };

  const count = input.count === undefined ? 100 : Number(input.count);
  if (!Number.isFinite(count) || !Number.isInteger(count)) return { error: 'count must be a whole number.' };

  let before: number | undefined;
  if (input.before !== undefined) {
    const rawBefore = Number(input.before);
    if (!Number.isFinite(rawBefore) || rawBefore <= 0) return { error: 'before must be a positive timestamp in seconds.' };
    before = Math.floor(rawBefore);
  }

  return { timeframe: timeframe as TimeframeLabel, count: Math.min(1000, Math.max(20, count)), before };
}

/**
 * Validates a PATCH /api/config body. Numeric fields are rejected with a clear
 * error instead of being silently clamped, so the UI can show the real reason.
 */
export function parseConfigPatch(body: unknown): { patch: Partial<SystemConfig>; error?: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { patch: {}, error: 'Config patch must be a JSON object.' };
  }
  const raw = body as Record<string, unknown>;
  const patch: Partial<SystemConfig> = {};

  if (typeof raw.mode === 'string' && raw.mode in MODE_SPECS) {
    patch.mode = raw.mode as TradingMode;
  }
  if (raw.capitalMode === 'demo' || raw.capitalMode === 'live') {
    patch.capitalMode = raw.capitalMode as CapitalMode;
  }
  if (typeof raw.paused === 'boolean') patch.paused = raw.paused;
  if (typeof raw.theme === 'string' && THEME_IDS.includes(raw.theme as ThemeId)) {
    patch.theme = raw.theme as ThemeId;
  }
  if (raw.maxConcurrentTrades !== undefined) {
    const value = Number(raw.maxConcurrentTrades);
    if (!Number.isInteger(value) || value < 1 || value > 20) {
      return { patch, error: 'maxConcurrentTrades must be a whole number between 1 and 20.' };
    }
    patch.maxConcurrentTrades = value;
  }
  if (raw.maxRiskPercent !== undefined) {
    const value = Number(raw.maxRiskPercent);
    if (!Number.isFinite(value) || value < 0.5 || value > 25) {
      return { patch, error: 'maxRiskPercent must be between 0.5 and 25.' };
    }
    patch.maxRiskPercent = value;
  }
  if (raw.managerRunIntervalMinutes !== undefined) {
    const value = Number(raw.managerRunIntervalMinutes);
    if (!Number.isInteger(value) || value < 1 || value > 1440) {
      return { patch, error: 'managerRunIntervalMinutes must be a whole number between 1 and 1440.' };
    }
    patch.managerRunIntervalMinutes = value;
  }
  if (typeof raw.selectedPair === 'string' && ASSETS_24.includes(raw.selectedPair as AssetPair)) {
    patch.selectedPair = raw.selectedPair as AssetPair;
  }
  if (typeof raw.showSmcOverlay === 'boolean') patch.showSmcOverlay = raw.showSmcOverlay;
  if (typeof raw.showPluginOverlay === 'boolean') patch.showPluginOverlay = raw.showPluginOverlay;

  return { patch };
}

export function isValidCandle(value: unknown): value is { time: number; open: number; high: number; low: number; close: number; volume: number } {
  if (!value || typeof value !== 'object') return false;
  const candle = value as Record<string, unknown>;
  const values = ['time', 'open', 'high', 'low', 'close', 'volume'].map((key) => candle[key]);
  if (!values.every((item) => typeof item === 'number' && Number.isFinite(item))) return false;
  const [time, open, high, low, close, volume] = values as number[];
  return Number.isInteger(time) && time > 0 && open > 0 && high > 0 && low > 0 && close > 0 && volume >= 0
    && high >= Math.max(open, close, low) && low <= Math.min(open, close, high);
}
