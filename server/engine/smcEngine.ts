import type {
  AssetPair,
  Candle,
  CounterStructureCheck,
  CurrencyStrengthItem,
  EquilibriumRange,
  FVGZone,
  InstitutionalKeyLevels,
  LiquidityLevel,
  OrderBlockZone,
  SMCAnalysis,
  StructureEvent,
  SwingPoint,
  TimeframeLabel,
} from '../../shared/types.ts';
import { analyzeCandlePsychology, summarizeMicroEnvironment } from './candlePsychology.ts';

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Pure Price Action & Institutional SMC Engine (Zero lagging indicators).
 */
export function analyzeSMC(candles: Candle[], timeframe: TimeframeLabel): SMCAnalysis {
  const enriched = analyzeCandlePsychology(candles);
  const swings = detectSwings(candles, 3);
  const structures = detectStructures(candles, swings);
  const fvgs = detectFVGs(candles);
  const orderBlocks = detectOrderBlocks(candles, structures);
  const liquidity = detectLiquidity(candles, swings);
  const equilibrium = computeEquilibrium(candles, swings);

  let trendBias: 'bullish' | 'bearish' | 'ranging' = 'ranging';
  const lastStruct = structures[structures.length - 1];
  if (lastStruct) {
    trendBias = lastStruct.direction;
  } else if (candles.length >= 10) {
    const first = candles[0].close;
    const last = candles[candles.length - 1].close;
    if (last > first * 1.001) trendBias = 'bullish';
    else if (last < first * 0.999) trendBias = 'bearish';
  }

  const cumulativeDelta5 = round2(
    enriched.slice(-5).reduce((s, c) => s + c.psychology.netDeltaVolumeProxy, 0)
  );
  const cumulativeDelta20 = round2(
    enriched.slice(-20).reduce((s, c) => s + c.psychology.netDeltaVolumeProxy, 0)
  );

  return {
    timeframe,
    candleCount: candles.length,
    trendBias,
    swings: swings.slice(-24),
    structures: structures.slice(-16),
    fvgs: fvgs.slice(-16),
    orderBlocks: orderBlocks.slice(-14),
    liquidity: liquidity.slice(-20),
    equilibrium,
    cumulativeDelta5,
    cumulativeDelta20,
    last10Candles: enriched.slice(-10),
    enrichedCandles: enriched.slice(-25),
    overallPsychologySummary: summarizeMicroEnvironment(enriched),
  };
}

function detectSwings(candles: Candle[], pivot = 3): SwingPoint[] {
  const raw: SwingPoint[] = [];
  if (candles.length < pivot * 2 + 1) return raw;

  for (let i = pivot; i < candles.length - pivot; i++) {
    const cur = candles[i];
    let isHigh = true;
    let isLow = true;
    for (let j = i - pivot; j <= i + pivot; j++) {
      if (j === i) continue;
      if (candles[j].high >= cur.high) isHigh = false;
      if (candles[j].low <= cur.low) isLow = false;
    }
    if (isHigh) {
      raw.push({ time: cur.time, price: cur.high, type: 'high', label: 'SH' });
    }
    if (isLow) {
      raw.push({ time: cur.time, price: cur.low, type: 'low', label: 'SL' });
    }
  }

  let prevHigh: number | null = null;
  let prevLow: number | null = null;
  return raw.map((sp) => {
    if (sp.type === 'high') {
      const label = prevHigh === null ? 'SH' : sp.price > prevHigh ? 'HH' : 'LH';
      prevHigh = sp.price;
      return { ...sp, label };
    }
    const label = prevLow === null ? 'SL' : sp.price > prevLow ? 'HL' : 'LL';
    prevLow = sp.price;
    return { ...sp, label };
  });
}

function detectStructures(candles: Candle[], swings: SwingPoint[]): StructureEvent[] {
  const events: StructureEvent[] = [];
  let lastSwingHigh: SwingPoint | null = null;
  let lastSwingLow: SwingPoint | null = null;
  let currentTrend: 'bullish' | 'bearish' | null = null;

  const swingMap = new Map<number, SwingPoint[]>();
  for (const s of swings) {
    const arr = swingMap.get(s.time) || [];
    arr.push(s);
    swingMap.set(s.time, arr);
  }

  for (const c of candles) {
    const atTime = swingMap.get(c.time);
    if (atTime) {
      for (const s of atTime) {
        if (s.type === 'high') lastSwingHigh = s;
        else lastSwingLow = s;
      }
    }

    if (lastSwingHigh && c.close > lastSwingHigh.price) {
      const type: 'BOS' | 'CHoCH' = currentTrend === 'bearish' ? 'CHoCH' : 'BOS';
      events.push({ time: c.time, price: lastSwingHigh.price, type, direction: 'bullish' });
      currentTrend = 'bullish';
      lastSwingHigh = null;
    }
    if (lastSwingLow && c.close < lastSwingLow.price) {
      const type: 'BOS' | 'CHoCH' = currentTrend === 'bullish' ? 'CHoCH' : 'BOS';
      events.push({ time: c.time, price: lastSwingLow.price, type, direction: 'bearish' });
      currentTrend = 'bearish';
      lastSwingLow = null;
    }
  }

  return events;
}

function detectFVGs(candles: Candle[]): FVGZone[] {
  const zones: FVGZone[] = [];
  for (let i = 2; i < candles.length; i++) {
    const c1 = candles[i - 2];
    const c3 = candles[i];

    // Bullish 3-candle FVG: c3.low > c1.high
    if (c3.low > c1.high) {
      const bottom = c1.high;
      const top = c3.low;
      const mitigated = candles.slice(i + 1).some((later) => later.low <= bottom);
      zones.push({
        id: `fvg_bull_${c3.time}`,
        direction: 'bullish',
        startTime: candles[i - 1].time,
        top,
        bottom,
        mitigated,
      });
    }

    // Bearish 3-candle FVG: c3.high < c1.low
    if (c3.high < c1.low) {
      const top = c1.low;
      const bottom = c3.high;
      const mitigated = candles.slice(i + 1).some((later) => later.high >= top);
      zones.push({
        id: `fvg_bear_${c3.time}`,
        direction: 'bearish',
        startTime: candles[i - 1].time,
        top,
        bottom,
        mitigated,
      });
    }
  }
  return zones.filter((z) => !z.mitigated);
}

function detectOrderBlocks(candles: Candle[], structures: StructureEvent[]): OrderBlockZone[] {
  const obs: OrderBlockZone[] = [];
  const timeToIdx = new Map<number, number>();
  candles.forEach((c, idx) => timeToIdx.set(c.time, idx));

  for (const ev of structures) {
    const idx = timeToIdx.get(ev.time);
    if (idx === undefined || idx < 2) continue;

    if (ev.direction === 'bullish') {
      for (let j = idx - 1; j >= Math.max(0, idx - 8); j--) {
        const cand = candles[j];
        if (cand.close < cand.open) {
          const brokenLater = candles.slice(idx + 1).some((l) => l.close < cand.low);
          const mitigated = candles.slice(idx + 1).some((l) => l.low <= cand.high && l.close >= cand.low);
          obs.push({
            id: `ob_bull_${cand.time}`,
            direction: brokenLater ? 'bearish' : 'bullish',
            kind: brokenLater ? 'Breaker' : mitigated ? 'Mitigation' : 'OB',
            time: cand.time,
            top: cand.high,
            bottom: cand.low,
            mitigated: brokenLater ? false : mitigated,
          });
          break;
        }
      }
    } else {
      for (let j = idx - 1; j >= Math.max(0, idx - 8); j--) {
        const cand = candles[j];
        if (cand.close > cand.open) {
          const brokenLater = candles.slice(idx + 1).some((l) => l.close > cand.high);
          const mitigated = candles.slice(idx + 1).some((l) => l.high >= cand.low && l.close <= cand.high);
          obs.push({
            id: `ob_bear_${cand.time}`,
            direction: brokenLater ? 'bullish' : 'bearish',
            kind: brokenLater ? 'Breaker' : mitigated ? 'Mitigation' : 'OB',
            time: cand.time,
            top: cand.high,
            bottom: cand.low,
            mitigated: brokenLater ? false : mitigated,
          });
          break;
        }
      }
    }
  }
  return obs.filter((o) => !o.mitigated);
}

function detectLiquidity(candles: Candle[], swings: SwingPoint[]): LiquidityLevel[] {
  const levels: LiquidityLevel[] = [];
  if (candles.length === 0) return levels;

  const highs = swings.filter((s) => s.type === 'high');
  const lows = swings.filter((s) => s.type === 'low');

  for (let i = 0; i < highs.length; i++) {
    const h = highs[i];
    const eq = highs.slice(0, i).find((other) => Math.abs(other.price - h.price) / h.price < 0.0008);
    const sweptBar = candles.find((c) => c.time > h.time && c.high > h.price && c.close < h.price);
    levels.push({
      id: `liq_h_${h.time}`,
      kind: eq ? 'EQH' : i === highs.length - 1 ? 'BSL' : 'IDM',
      price: h.price,
      time: h.time,
      swept: Boolean(sweptBar),
      sweptAt: sweptBar?.time,
    });
  }

  for (let i = 0; i < lows.length; i++) {
    const l = lows[i];
    const eq = lows.slice(0, i).find((other) => Math.abs(other.price - l.price) / l.price < 0.0008);
    const sweptBar = candles.find((c) => c.time > l.time && c.low < l.price && c.close > l.price);
    levels.push({
      id: `liq_l_${l.time}`,
      kind: eq ? 'EQL' : i === lows.length - 1 ? 'SSL' : 'IDM',
      price: l.price,
      time: l.time,
      swept: Boolean(sweptBar),
      sweptAt: sweptBar?.time,
    });
  }

  return levels;
}

function computeEquilibrium(candles: Candle[], swings: SwingPoint[]): EquilibriumRange {
  if (candles.length === 0) {
    return {
      swingHigh: 0,
      swingLow: 0,
      equilibrium50: 0,
      oteLow62: 0,
      oteHigh79: 0,
      currentZone: 'equilibrium',
      inOTE: false,
    };
  }
  const recentHighs = swings.filter((s) => s.type === 'high').slice(-4);
  const recentLows = swings.filter((s) => s.type === 'low').slice(-4);
  const swingHigh =
    recentHighs.length > 0
      ? Math.max(...recentHighs.map((h) => h.price))
      : Math.max(...candles.slice(-30).map((c) => c.high));
  const swingLow =
    recentLows.length > 0
      ? Math.min(...recentLows.map((l) => l.price))
      : Math.min(...candles.slice(-30).map((c) => c.low));

  const span = Math.max(swingHigh - swingLow, 1e-9);
  const equilibrium50 = swingLow + span * 0.5;
  const oteLow62 = swingLow + span * 0.62;
  const oteHigh79 = swingLow + span * 0.79;
  const lastPrice = candles[candles.length - 1].close;

  const relPos = (lastPrice - swingLow) / span;
  const currentZone: 'premium' | 'discount' | 'equilibrium' =
    relPos > 0.53 ? 'premium' : relPos < 0.47 ? 'discount' : 'equilibrium';
  const inOTE =
    (relPos >= 0.62 && relPos <= 0.79) || (relPos >= 0.21 && relPos <= 0.38);

  return {
    swingHigh,
    swingLow,
    equilibrium50,
    oteLow62,
    oteHigh79,
    currentZone,
    inOTE,
  };
}

/**
 * Checks last 5 candles for counter-structure (opposite CHoCH/BOS) and opposing pressure
 * specifically for the Trade Manager Worker.
 */
export function checkCounterStructure(
  candlesWindow: Candle[],
  tradeDirection: 'BUY' | 'SELL'
): CounterStructureCheck {
  const last5 = candlesWindow.slice(-5);
  const enriched = analyzeCandlePsychology(candlesWindow);
  const last5Enriched = enriched.slice(-5);
  const swings = detectSwings(candlesWindow, 2);
  const structures = detectStructures(candlesWindow, swings);

  const recentStructTimes = new Set(last5.map((c) => c.time));
  const oppositeDir = tradeDirection === 'BUY' ? 'bearish' : 'bullish';
  const recentOppositeStructs = structures.filter(
    (s) => s.direction === oppositeDir && recentStructTimes.has(s.time)
  );

  const hasOppositeCHoCH = recentOppositeStructs.some((s) => s.type === 'CHoCH');
  const hasOppositeBOS = recentOppositeStructs.some((s) => s.type === 'BOS');

  const opposingPressures = last5Enriched.map((c) =>
    tradeDirection === 'BUY' ? c.psychology.upperWickPct : c.psychology.lowerWickPct
  );
  const counterPressurePct =
    opposingPressures.length > 0
      ? Math.round((opposingPressures.reduce((a, b) => a + b, 0) / opposingPressures.length) * 100) / 100
      : 0;

  const exhaustionDetected = last5Enriched.some((c) =>
    tradeDirection === 'BUY'
      ? c.psychology.psychologyTag === 'exhaustion_top' || c.psychology.psychologyTag === 'bull_trap'
      : c.psychology.psychologyTag === 'exhaustion_bottom' || c.psychology.psychologyTag === 'bear_trap'
  );

  const summary = hasOppositeCHoCH
    ? `Counter CHoCH detected against ${tradeDirection} in last 5 candles (counter pressure ${counterPressurePct}%).`
    : hasOppositeBOS
    ? `Counter BOS detected against ${tradeDirection} in last 5 candles.`
    : exhaustionDetected
    ? `Exhaustion/trap wick pressure (${counterPressurePct}%) against ${tradeDirection}, no structure break yet.`
    : `Structure remains supportive for ${tradeDirection} (counter wick pressure ${counterPressurePct}%).`;

  return {
    hasOppositeBOS,
    hasOppositeCHoCH,
    counterPressurePct,
    exhaustionDetected,
    summary,
    last5Candles: last5Enriched,
  };
}

/**
 * Computes institutional session & daily liquidity benchmarks:
 * Previous Day High/Low (PDH/PDL), Today Open, NY Midnight Open (05:00 UTC),
 * Asian Session High/Low (00-05 UTC), London Session High/Low (07-11 UTC),
 * Current Day High/Low, and sweep status against live price.
 */
export function computeInstitutionalLevels(candles: Candle[], livePrice: number): InstitutionalKeyLevels {
  const empty: InstitutionalKeyLevels = {
    pdh: null,
    pdl: null,
    pdClose: null,
    todayOpen: null,
    midnightOpen: null,
    asianHigh: null,
    asianLow: null,
    londonHigh: null,
    londonLow: null,
    currentDayHigh: null,
    currentDayLow: null,
    sweptPDH: false,
    sweptPDL: false,
    sweptAsianHigh: false,
    sweptAsianLow: false,
    sweptLondonHigh: false,
    sweptLondonLow: false,
  };
  if (candles.length === 0) return empty;

  const byDay = new Map<string, Candle[]>();
  for (const c of candles) {
    const dayKey = new Date(c.time * 1000).toISOString().slice(0, 10);
    const arr = byDay.get(dayKey) || [];
    arr.push(c);
    byDay.set(dayKey, arr);
  }

  const days = Array.from(byDay.keys()).sort();
  const todayKey = days[days.length - 1];
  const prevDayKey = days.length >= 2 ? days[days.length - 2] : null;
  const todayCandles = byDay.get(todayKey) || [];
  const prevCandles = prevDayKey ? byDay.get(prevDayKey) || [] : [];

  const pdh = prevCandles.length > 0 ? Math.max(...prevCandles.map((c) => c.high)) : null;
  const pdl = prevCandles.length > 0 ? Math.min(...prevCandles.map((c) => c.low)) : null;
  const pdClose = prevCandles.length > 0 ? prevCandles[prevCandles.length - 1].close : null;

  const todayOpen = todayCandles.length > 0 ? todayCandles[0].open : null;
  const currentDayHigh = todayCandles.length > 0 ? Math.max(...todayCandles.map((c) => c.high)) : null;
  const currentDayLow = todayCandles.length > 0 ? Math.min(...todayCandles.map((c) => c.low)) : null;

  const midnightCandle = todayCandles.find((c) => new Date(c.time * 1000).getUTCHours() === 5);
  const midnightOpen = midnightCandle ? midnightCandle.open : todayOpen;

  const asianCandles = todayCandles.filter((c) => {
    const h = new Date(c.time * 1000).getUTCHours();
    return h >= 0 && h < 5;
  });
  const asianHigh = asianCandles.length > 0 ? Math.max(...asianCandles.map((c) => c.high)) : null;
  const asianLow = asianCandles.length > 0 ? Math.min(...asianCandles.map((c) => c.low)) : null;

  const londonCandles = todayCandles.filter((c) => {
    const h = new Date(c.time * 1000).getUTCHours();
    return h >= 7 && h < 11;
  });
  const londonHigh = londonCandles.length > 0 ? Math.max(...londonCandles.map((c) => c.high)) : null;
  const londonLow = londonCandles.length > 0 ? Math.min(...londonCandles.map((c) => c.low)) : null;

  const lastAsianTime = asianCandles.length > 0 ? asianCandles[asianCandles.length - 1].time : 0;
  const postAsianCandles = todayCandles.filter((c) => c.time > lastAsianTime);
  const postAsianHigh = postAsianCandles.length > 0 ? Math.max(...postAsianCandles.map((c) => c.high)) : currentDayHigh;
  const postAsianLow = postAsianCandles.length > 0 ? Math.min(...postAsianCandles.map((c) => c.low)) : currentDayLow;

  const lastLondonTime = londonCandles.length > 0 ? londonCandles[londonCandles.length - 1].time : 0;
  const postLondonCandles = todayCandles.filter((c) => c.time > lastLondonTime);
  const postLondonHigh = postLondonCandles.length > 0 ? Math.max(...postLondonCandles.map((c) => c.high)) : currentDayHigh;
  const postLondonLow = postLondonCandles.length > 0 ? Math.min(...postLondonCandles.map((c) => c.low)) : currentDayLow;

  return {
    pdh,
    pdl,
    pdClose,
    todayOpen,
    midnightOpen,
    asianHigh,
    asianLow,
    londonHigh,
    londonLow,
    currentDayHigh,
    currentDayLow,
    sweptPDH: Boolean(pdh !== null && currentDayHigh !== null && currentDayHigh > pdh && livePrice < pdh),
    sweptPDL: Boolean(pdl !== null && currentDayLow !== null && currentDayLow < pdl && livePrice > pdl),
    sweptAsianHigh: Boolean(asianHigh !== null && postAsianHigh !== null && postAsianHigh > asianHigh && livePrice < asianHigh),
    sweptAsianLow: Boolean(asianLow !== null && postAsianLow !== null && postAsianLow < asianLow && livePrice > asianLow),
    sweptLondonHigh: Boolean(londonHigh !== null && postLondonHigh !== null && postLondonHigh > londonHigh && livePrice < londonHigh),
    sweptLondonLow: Boolean(londonLow !== null && postLondonLow !== null && postLondonLow < londonLow && livePrice > londonLow),
  };
}

/**
 * Computes institutional Cross-Currency Strength Matrix across all 24 pairs.
 */
export function computeCurrencyStrengthMatrix(
  pairMetrics: Array<{ pair: AssetPair; pctChangeMain: number; pctChangeLtf: number; avgCloseScore: number }>
): CurrencyStrengthItem[] {
  const scores = new Map<string, { total: number; count: number }>();

  const addScore = (ccy: string, val: number) => {
    const prev = scores.get(ccy) || { total: 0, count: 0 };
    scores.set(ccy, { total: prev.total + val, count: prev.count + 1 });
  };

  for (const m of pairMetrics) {
    const base = m.pair.slice(0, 3);
    const quote = m.pair.slice(3, 6);
    const score = m.pctChangeMain * 100 * 0.6 + m.pctChangeLtf * 100 * 0.4 + (m.avgCloseScore - 50) * 0.015;
    addScore(base, score);
    addScore(quote, -score);
  }

  return Array.from(scores.entries())
    .map(([currency, agg]) => {
      const avg = round2(agg.total / Math.max(agg.count, 1));
      const bias: CurrencyStrengthItem['bias'] = avg > 0.15 ? 'strong' : avg < -0.15 ? 'weak' : 'neutral';
      return { currency, score: avg, bias };
    })
    .sort((a, b) => b.score - a.score);
}

