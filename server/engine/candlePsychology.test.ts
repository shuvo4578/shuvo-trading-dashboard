import test from 'node:test';
import assert from 'node:assert/strict';
import type { Candle } from '../../shared/types.ts';
import { analyzeCandlePsychology, summarizeMicroEnvironment } from './candlePsychology.ts';

test('detects strong buyer control candle and positive closePositionScore', () => {
  const candles: Candle[] = [
    { time: 100, open: 1.1, high: 1.105, low: 1.099, close: 1.104, volume: 100 },
    { time: 200, open: 1.104, high: 1.12, low: 1.103, close: 1.119, volume: 220 },
  ];
  const res = analyzeCandlePsychology(candles);
  assert.equal(res.length, 2);
  const last = res[1].psychology;
  assert.equal(last.direction, 'bullish');
  assert.equal(last.psychologyTag, 'buyer_control');
  assert.ok(last.closePositionScore >= 90);
  assert.ok(last.bodyDominancePct >= 80);
  assert.equal(last.aggressionStreak, 2);
  assert.ok(last.estimatedBuyVolumePct >= 80);
  assert.equal(Math.round(last.estimatedBuyVolumePct + last.estimatedSellVolumePct), 100);
  assert.ok(last.netDeltaVolumeProxy > 0);
});

test('detects bull_trap when sweeping previous high and closing back below with big upper wick', () => {
  const candles: Candle[] = [
    { time: 100, open: 100, high: 105, low: 99, close: 104, volume: 100 },
    { time: 200, open: 104, high: 112, low: 102, close: 103, volume: 250 },
  ];
  const res = analyzeCandlePsychology(candles);
  const trap = res[1].psychology;
  assert.equal(trap.psychologyTag, 'bull_trap');
  assert.ok(trap.upperWickPct >= 40);
  assert.equal(trap.effortVsResult, 'absorption_trap');
});

test('detects bear_trap when sweeping previous low and reclaiming with big lower wick', () => {
  const candles: Candle[] = [
    { time: 100, open: 105, high: 106, low: 100, close: 101, volume: 100 },
    { time: 200, open: 101, high: 103, low: 92, close: 102, volume: 260 },
  ];
  const res = analyzeCandlePsychology(candles);
  const trap = res[1].psychology;
  assert.equal(trap.psychologyTag, 'bear_trap');
  assert.ok(trap.lowerWickPct >= 40);
});

test('summarizeMicroEnvironment produces readable synthesis', () => {
  const candles: Candle[] = Array.from({ length: 6 }, (_, i) => ({
    time: (i + 1) * 60,
    open: 100 + i,
    high: 101.2 + i,
    low: 99.8 + i,
    close: 101.1 + i,
    volume: 120,
  }));
  const enriched = analyzeCandlePsychology(candles);
  const summary = summarizeMicroEnvironment(enriched);
  assert.ok(summary.includes('Buyers dominating'));
});
