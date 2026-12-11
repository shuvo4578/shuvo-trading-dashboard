import test from 'node:test';
import assert from 'node:assert/strict';
import { isValidCandle, parseCandleQuery, parseConfigPatch } from './apiValidation.ts';

test('candle query accepts valid timeframe and clamps count bounds', () => {
  assert.deepEqual(parseCandleQuery({ timeframe: '5m', count: '2001' }), { timeframe: '5m', count: 1000, before: undefined });
  assert.deepEqual(parseCandleQuery({ timeframe: '1h', count: '-3' }), { timeframe: '1h', count: 20, before: undefined });
});

test('candle query rejects unknown timeframe, non-integer count, and invalid pagination timestamp', () => {
  assert.match(parseCandleQuery({ timeframe: 'bogus', count: '100' }).error || '', /Unsupported timeframe/);
  assert.match(parseCandleQuery({ timeframe: '5m', count: 'abc' }).error || '', /whole number/);
  assert.match(parseCandleQuery({ timeframe: '5m', count: '2.5' }).error || '', /whole number/);
  assert.match(parseCandleQuery({ timeframe: '5m', count: '100', before: 'NaN' }).error || '', /positive timestamp/);
});

test('config patch accepts freely typed trade limits and manager interval', () => {
  const parsed = parseConfigPatch({ maxConcurrentTrades: 7, maxRiskPercent: 1.5, managerRunIntervalMinutes: 12 });
  assert.equal(parsed.error, undefined);
  assert.equal(parsed.patch.maxConcurrentTrades, 7);
  assert.equal(parsed.patch.maxRiskPercent, 1.5);
  assert.equal(parsed.patch.managerRunIntervalMinutes, 12);
});

test('config patch rejects out-of-range numeric values with a clear error', () => {
  assert.match(parseConfigPatch({ maxConcurrentTrades: 0 }).error || '', /maxConcurrentTrades/);
  assert.match(parseConfigPatch({ maxConcurrentTrades: 4.5 }).error || '', /maxConcurrentTrades/);
  assert.match(parseConfigPatch({ maxRiskPercent: 40 }).error || '', /maxRiskPercent/);
  assert.match(parseConfigPatch({ managerRunIntervalMinutes: 0 }).error || '', /managerRunIntervalMinutes/);
  assert.match(parseConfigPatch({ managerRunIntervalMinutes: 'abc' }).error || '', /managerRunIntervalMinutes/);
  assert.match(parseConfigPatch([]).error || '', /JSON object/);
});

test('config patch only applies known enum values', () => {
  const parsed = parseConfigPatch({ mode: 'swing', capitalMode: 'live', theme: 'emerald_matrix', selectedPair: 'EURJPY' });
  assert.deepEqual(parsed.patch, { mode: 'swing', capitalMode: 'live', theme: 'emerald_matrix', selectedPair: 'EURJPY' });
  const ignored = parseConfigPatch({ mode: 'gambling', capitalMode: 'paper', theme: 'nope', selectedPair: 'DOGEUSD' });
  assert.deepEqual(ignored.patch, {});
});

test('candle validator requires finite OHLCV values and consistent high/low', () => {
  assert.equal(isValidCandle({ time: 100, open: 10, high: 12, low: 9, close: 11, volume: 3 }), true);
  assert.equal(isValidCandle({ time: 100, open: 10, high: 9, low: 8, close: 11, volume: 3 }), false);
  assert.equal(isValidCandle({ time: 100, open: 10, high: 12, low: 9, close: Infinity, volume: 3 }), false);
  assert.equal(isValidCandle({ time: 100, open: 10, high: 12, low: 9, close: 11, volume: -1 }), false);
});
