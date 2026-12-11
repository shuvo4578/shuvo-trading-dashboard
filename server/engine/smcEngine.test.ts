import test from 'node:test';
import assert from 'node:assert/strict';
import type { Candle } from '../../shared/types.ts';
import {
  analyzeSMC,
  checkCounterStructure,
  computeCurrencyStrengthMatrix,
  computeInstitutionalLevels,
} from './smcEngine.ts';

function makeBullishImpulseWithFVG(): Candle[] {
  const prices = [
    [100, 101, 99, 100.5],
    [100.5, 102, 100, 101.5],
    [101.5, 103, 101, 102.5],
    [102.5, 104, 102, 103.8], // swing high area
    [103.8, 103.9, 101.8, 102.0],
    [102.0, 102.4, 100.5, 100.8], // pullback
    [100.8, 101.0, 99.6, 100.2], // swing low (OB bearish candle before impulse)
    [100.2, 103.0, 100.1, 102.8], // impulse leg 1
    [102.8, 106.5, 102.7, 106.0], // big displacement -> BOS + FVG (c3.low 103.2 > c1.high 101.0)
    [106.0, 107.2, 103.5, 107.0],
    [107.0, 108.0, 106.2, 107.8],
    [107.8, 108.5, 107.0, 108.2],
  ];
  return prices.map((p, idx) => ({
    time: 1000 + idx * 300,
    open: p[0],
    high: p[1],
    low: p[2],
    close: p[3],
    volume: 150 + idx * 10,
  }));
}

test('analyzeSMC identifies bullish trendBias, swings, structures, and FVGs', () => {
  const candles = makeBullishImpulseWithFVG();
  const smc = analyzeSMC(candles, '15m');
  assert.equal(smc.timeframe, '15m');
  assert.equal(smc.candleCount, candles.length);
  assert.equal(smc.trendBias, 'bullish');
  assert.ok(smc.fvgs.length >= 1, 'Expected at least 1 unmitigated FVG');
  assert.equal(smc.fvgs[0].direction, 'bullish');
  assert.ok(smc.equilibrium.swingHigh > smc.equilibrium.swingLow);
  assert.ok(smc.cumulativeDelta5 > 0);
  assert.equal(smc.enrichedCandles.length, candles.length);
});

test('checkCounterStructure detects bearish counter CHoCH against BUY trade', () => {
  const up = makeBullishImpulseWithFVG();
  const lastTime = up[up.length - 1].time;
  const reversal: Candle[] = [
    ...up,
    // Higher Low at 105.5 surrounded by higher lows (idx 11 low=107.0, idx 12 low=105.5, idx 13 low=106.2, idx 14 low=106.8)
    { time: lastTime + 300, open: 108.2, high: 108.4, low: 105.5, close: 106.8, volume: 220 },
    { time: lastTime + 600, open: 106.8, high: 108.8, low: 106.2, close: 108.5, volume: 210 },
    { time: lastTime + 900, open: 108.5, high: 109.5, low: 106.8, close: 108.9, volume: 190 },
    { time: lastTime + 1200, open: 108.9, high: 109.0, low: 106.4, close: 106.6, volume: 200 },
    { time: lastTime + 1500, open: 106.6, high: 106.8, low: 104.2, close: 104.5, volume: 320 },
  ];

  const check = checkCounterStructure(reversal, 'BUY');
  assert.equal(check.last5Candles.length, 5);
  assert.ok(check.hasOppositeCHoCH || check.hasOppositeBOS, 'Expected opposite structure break in last 5 candles');
});

test('computeInstitutionalLevels calculates PDH, PDL, Asian, London and sweep flags', () => {
  const day1 = Date.UTC(2026, 5, 1, 0, 0, 0) / 1000;
  const day2 = Date.UTC(2026, 5, 2, 0, 0, 0) / 1000;
  const candles: Candle[] = [
    { time: day1 + 3600 * 10, open: 100, high: 105, low: 98, close: 103, volume: 100 },
    { time: day2 + 3600 * 1, open: 103, high: 104, low: 101, close: 102, volume: 90 }, // Asian
    { time: day2 + 3600 * 5, open: 102, high: 103, low: 101.5, close: 102.5, volume: 80 }, // Midnight open
    { time: day2 + 3600 * 8, open: 102.5, high: 106, low: 102, close: 104, volume: 180 }, // London swept PDH 105 & AsianHigh 104
  ];
  const levels = computeInstitutionalLevels(candles, 103.5);
  assert.equal(levels.pdh, 105);
  assert.equal(levels.pdl, 98);
  assert.equal(levels.asianHigh, 104);
  assert.equal(levels.londonHigh, 106);
  assert.equal(levels.midnightOpen, 102);
  assert.equal(levels.sweptPDH, true);
  assert.equal(levels.sweptAsianHigh, true);
});

test('computeCurrencyStrengthMatrix ranks strong and weak currencies accurately', () => {
  const matrix = computeCurrencyStrengthMatrix([
    { pair: 'EURUSD', pctChangeMain: 0.01, pctChangeLtf: 0.005, avgCloseScore: 75 },
    { pair: 'GBPUSD', pctChangeMain: 0.008, pctChangeLtf: 0.004, avgCloseScore: 70 },
    { pair: 'USDJPY', pctChangeMain: -0.009, pctChangeLtf: -0.004, avgCloseScore: 25 },
  ]);
  const jpy = matrix.find((c) => c.currency === 'JPY');
  const usd = matrix.find((c) => c.currency === 'USD');
  assert.ok(jpy && usd);
  assert.ok(jpy.score > usd.score);
});

