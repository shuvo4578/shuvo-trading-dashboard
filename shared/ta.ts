import type { Candle } from './types.ts';

export type SeriesInput = Array<number | null | undefined>;

export function src(
  candles: Candle[],
  field: 'open' | 'high' | 'low' | 'close' | 'volume' | 'hl2' | 'hlc3' | 'ohlc4' = 'close'
): number[] {
  return candles.map((c) => {
    switch (field) {
      case 'open':
        return c.open;
      case 'high':
        return c.high;
      case 'low':
        return c.low;
      case 'volume':
        return c.volume;
      case 'hl2':
        return (c.high + c.low) / 2;
      case 'hlc3':
        return (c.high + c.low + c.close) / 3;
      case 'ohlc4':
        return (c.open + c.high + c.low + c.close) / 4;
      case 'close':
      default:
        return c.close;
    }
  });
}

export function sma(values: SeriesInput, length: number): Array<number | null> {
  const len = Math.max(1, Math.floor(length));
  const out: Array<number | null> = new Array(values.length).fill(null);
  let sum = 0;
  let validCount = 0;
  const windowVals: Array<number | null> = [];

  for (let i = 0; i < values.length; i++) {
    const raw = values[i];
    const v = typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
    windowVals.push(v);
    if (v !== null) {
      sum += v;
      validCount++;
    }
    if (windowVals.length > len) {
      const dropped = windowVals.shift() ?? null;
      if (dropped !== null) {
        sum -= dropped;
        validCount--;
      }
    }
    if (windowVals.length === len && validCount === len) {
      out[i] = sum / len;
    }
  }
  return out;
}

export function ema(values: SeriesInput, length: number): Array<number | null> {
  const len = Math.max(1, Math.floor(length));
  const k = 2 / (len + 1);
  const out: Array<number | null> = new Array(values.length).fill(null);

  let seedSum = 0;
  let seedCount = 0;
  let prevEma: number | null = null;

  for (let i = 0; i < values.length; i++) {
    const raw = values[i];
    const v = typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
    if (v === null) {
      if (prevEma === null) {
        seedSum = 0;
        seedCount = 0;
      }
      continue;
    }

    if (prevEma === null) {
      seedSum += v;
      seedCount++;
      if (seedCount === len) {
        prevEma = seedSum / len;
        out[i] = prevEma;
      }
    } else {
      prevEma = v * k + prevEma * (1 - k);
      out[i] = prevEma;
    }
  }
  return out;
}

export function rma(values: SeriesInput, length: number): Array<number | null> {
  const len = Math.max(1, Math.floor(length));
  const alpha = 1 / len;
  const out: Array<number | null> = new Array(values.length).fill(null);

  let seedSum = 0;
  let seedCount = 0;
  let prev: number | null = null;

  for (let i = 0; i < values.length; i++) {
    const raw = values[i];
    const v = typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
    if (v === null) {
      if (prev === null) {
        seedSum = 0;
        seedCount = 0;
      }
      continue;
    }
    if (prev === null) {
      seedSum += v;
      seedCount++;
      if (seedCount === len) {
        prev = seedSum / len;
        out[i] = prev;
      }
    } else {
      prev = alpha * v + (1 - alpha) * prev;
      out[i] = prev;
    }
  }
  return out;
}

export function rsi(values: SeriesInput, length = 14): Array<number | null> {
  const len = Math.max(1, Math.floor(length));
  const gains: Array<number | null> = new Array(values.length).fill(null);
  const losses: Array<number | null> = new Array(values.length).fill(null);

  for (let i = 1; i < values.length; i++) {
    const cur = values[i];
    const prev = values[i - 1];
    if (typeof cur === 'number' && Number.isFinite(cur) && typeof prev === 'number' && Number.isFinite(prev)) {
      const diff = cur - prev;
      gains[i] = diff > 0 ? diff : 0;
      losses[i] = diff < 0 ? -diff : 0;
    }
  }

  const avgGain = rma(gains, len);
  const avgLoss = rma(losses, len);
  const out: Array<number | null> = new Array(values.length).fill(null);

  for (let i = 0; i < values.length; i++) {
    const g = avgGain[i];
    const l = avgLoss[i];
    if (g === null || l === null) continue;
    if (l === 0) {
      out[i] = g === 0 ? 50 : 100;
    } else {
      const rs = g / l;
      out[i] = 100 - 100 / (1 + rs);
    }
  }
  return out;
}

export function macd(
  values: SeriesInput,
  fastLength = 12,
  slowLength = 26,
  signalLength = 9
): {
  macdLine: Array<number | null>;
  signalLine: Array<number | null>;
  histogram: Array<number | null>;
} {
  const fastEma = ema(values, fastLength);
  const slowEma = ema(values, slowLength);
  const macdLine = values.map((_, i) => {
    const f = fastEma[i];
    const s = slowEma[i];
    return f !== null && s !== null ? f - s : null;
  });
  const signalLine = ema(macdLine, signalLength);
  const histogram = macdLine.map((m, i) => {
    const s = signalLine[i];
    return m !== null && s !== null ? m - s : null;
  });
  return { macdLine, signalLine, histogram };
}

export function stdev(values: SeriesInput, length = 20): Array<number | null> {
  const len = Math.max(1, Math.floor(length));
  const means = sma(values, len);
  const out: Array<number | null> = new Array(values.length).fill(null);

  for (let i = len - 1; i < values.length; i++) {
    const mean = means[i];
    if (mean === null) continue;
    let sqSum = 0;
    let valid = true;
    for (let j = i - len + 1; j <= i; j++) {
      const raw = values[j];
      if (typeof raw !== 'number' || !Number.isFinite(raw)) {
        valid = false;
        break;
      }
      const d = raw - mean;
      sqSum += d * d;
    }
    if (valid) {
      out[i] = Math.sqrt(sqSum / len);
    }
  }
  return out;
}

export function bollingerBands(
  values: SeriesInput,
  length = 20,
  mult = 2
): {
  basis: Array<number | null>;
  upper: Array<number | null>;
  lower: Array<number | null>;
} {
  const basis = sma(values, length);
  const dev = stdev(values, length);
  const upper = basis.map((b, i) => (b !== null && dev[i] !== null ? b + mult * dev[i]! : null));
  const lower = basis.map((b, i) => (b !== null && dev[i] !== null ? b - mult * dev[i]! : null));
  return { basis, upper, lower };
}

export function tr(candles: Candle[]): number[] {
  return candles.map((c, i) => {
    if (i === 0) return c.high - c.low;
    const prevClose = candles[i - 1].close;
    return Math.max(c.high - c.low, Math.abs(c.high - prevClose), Math.abs(c.low - prevClose));
  });
}

export function atr(candles: Candle[], length = 14): Array<number | null> {
  return rma(tr(candles), length);
}

export function highest(values: SeriesInput, length: number): Array<number | null> {
  const len = Math.max(1, Math.floor(length));
  const out: Array<number | null> = new Array(values.length).fill(null);
  for (let i = len - 1; i < values.length; i++) {
    let maxVal = -Infinity;
    let valid = true;
    for (let j = i - len + 1; j <= i; j++) {
      const v = values[j];
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        valid = false;
        break;
      }
      if (v > maxVal) maxVal = v;
    }
    if (valid) out[i] = maxVal;
  }
  return out;
}

export function lowest(values: SeriesInput, length: number): Array<number | null> {
  const len = Math.max(1, Math.floor(length));
  const out: Array<number | null> = new Array(values.length).fill(null);
  for (let i = len - 1; i < values.length; i++) {
    let minVal = Infinity;
    let valid = true;
    for (let j = i - len + 1; j <= i; j++) {
      const v = values[j];
      if (typeof v !== 'number' || !Number.isFinite(v)) {
        valid = false;
        break;
      }
      if (v < minVal) minVal = v;
    }
    if (valid) out[i] = minVal;
  }
  return out;
}

export function crossover(a: SeriesInput, b: SeriesInput): boolean[] {
  const len = Math.min(a.length, b.length);
  const out = new Array<boolean>(len).fill(false);
  for (let i = 1; i < len; i++) {
    const aPrev = a[i - 1];
    const bPrev = b[i - 1];
    const aCur = a[i];
    const bCur = b[i];
    if (
      typeof aPrev === 'number' &&
      typeof bPrev === 'number' &&
      typeof aCur === 'number' &&
      typeof bCur === 'number'
    ) {
      out[i] = aPrev <= bPrev && aCur > bCur;
    }
  }
  return out;
}

export function crossunder(a: SeriesInput, b: SeriesInput): boolean[] {
  const len = Math.min(a.length, b.length);
  const out = new Array<boolean>(len).fill(false);
  for (let i = 1; i < len; i++) {
    const aPrev = a[i - 1];
    const bPrev = b[i - 1];
    const aCur = a[i];
    const bCur = b[i];
    if (
      typeof aPrev === 'number' &&
      typeof bPrev === 'number' &&
      typeof aCur === 'number' &&
      typeof bCur === 'number'
    ) {
      out[i] = aPrev >= bPrev && aCur < bCur;
    }
  }
  return out;
}

export function crossoverValue(a: SeriesInput, threshold: number): boolean[] {
  const out = new Array<boolean>(a.length).fill(false);
  for (let i = 1; i < a.length; i++) {
    const prev = a[i - 1];
    const cur = a[i];
    if (typeof prev === 'number' && typeof cur === 'number') {
      out[i] = prev <= threshold && cur > threshold;
    }
  }
  return out;
}

export function crossunderValue(a: SeriesInput, threshold: number): boolean[] {
  const out = new Array<boolean>(a.length).fill(false);
  for (let i = 1; i < a.length; i++) {
    const prev = a[i - 1];
    const cur = a[i];
    if (typeof prev === 'number' && typeof cur === 'number') {
      out[i] = prev >= threshold && cur < threshold;
    }
  }
  return out;
}

export const ta = {
  src,
  sma,
  ema,
  rma,
  rsi,
  macd,
  stdev,
  bollingerBands,
  bb: bollingerBands,
  tr,
  atr,
  highest,
  lowest,
  crossover,
  crossunder,
  crossoverValue,
  crossunderValue,
};
