import test from 'node:test';
import assert from 'node:assert/strict';
import { ta } from './ta.ts';
import type { Candle } from './types.ts';

test('ta.sma and ta.ema compute expected values', () => {
  const vals = [1, 2, 3, 4, 5, 6];
  const sma3 = ta.sma(vals, 3);
  assert.deepEqual(sma3, [null, null, 2, 3, 4, 5]);

  const ema3 = ta.ema(vals, 3);
  assert.equal(ema3[0], null);
  assert.equal(ema3[1], null);
  assert.equal(ema3[2], 2);
  // k = 2/(3+1) = 0.5 -> 4*0.5 + 2*0.5 = 3
  assert.equal(ema3[3], 3);
  assert.equal(ema3[4], 4);
});

test('ta.rsi stays bounded in [0, 100] and reflects uptrend/downtrend', () => {
  const up = Array.from({ length: 30 }, (_, i) => 100 + i * 2);
  const rsiUp = ta.rsi(up, 14);
  const lastUp = rsiUp[rsiUp.length - 1];
  assert.ok(lastUp !== null && lastUp > 95);

  const down = Array.from({ length: 30 }, (_, i) => 200 - i * 2);
  const rsiDown = ta.rsi(down, 14);
  const lastDown = rsiDown[rsiDown.length - 1];
  assert.ok(lastDown !== null && lastDown < 5);
});

test('ta.macd and ta.bb produce matching lengths and ordered bands', () => {
  const vals = Array.from({ length: 50 }, (_, i) => 100 + Math.sin(i * 0.4) * 5);
  const m = ta.macd(vals, 12, 26, 9);
  assert.equal(m.macdLine.length, 50);
  assert.equal(m.signalLine.length, 50);
  assert.equal(m.histogram.length, 50);
  assert.ok(typeof m.histogram[49] === 'number');

  const bands = ta.bb(vals, 20, 2);
  assert.ok(bands.upper[30]! > bands.basis[30]!);
  assert.ok(bands.basis[30]! > bands.lower[30]!);
});

test('ta.atr computes volatility on candles and highest/lowest track extremes', () => {
  const candles: Candle[] = Array.from({ length: 20 }, (_, i) => ({
    time: 1000 + i * 60,
    open: 10 + i,
    high: 12 + i,
    low: 9 + i,
    close: 11 + i,
    volume: 100,
  }));
  const atrVals = ta.atr(candles, 5);
  assert.ok(atrVals[19] !== null && atrVals[19]! >= 2.5);

  assert.deepEqual(ta.highest([1, 5, 3, 2, 8], 3), [null, null, 5, 5, 8]);
  assert.deepEqual(ta.lowest([4, 2, 3, 1, 8], 3), [null, null, 2, 1, 1]);
});

test('ta.crossover, ta.crossunder, and threshold crosses detect exact bars', () => {
  const fast = [1, 2, 4, 3, 1];
  const slow = [2, 2, 3, 3, 2];
  assert.deepEqual(ta.crossover(fast, slow), [false, false, true, false, false]);
  assert.deepEqual(ta.crossunder(fast, slow), [false, false, false, false, true]);

  const osc = [25, 30, 34, 72, 68];
  assert.deepEqual(ta.crossoverValue(osc, 30), [false, false, true, false, false]);
  assert.deepEqual(ta.crossunderValue(osc, 70), [false, false, false, false, true]);
});
