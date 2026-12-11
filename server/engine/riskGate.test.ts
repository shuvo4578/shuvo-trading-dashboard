import test from 'node:test';
import assert from 'node:assert/strict';
import type { ActiveTrade, SystemConfig } from '../../shared/types.ts';
import { calculateCurrentExposurePct, evaluateHardRiskGate } from './riskGate.ts';

const baseConfig: SystemConfig = {
  mode: 'intraday',
  capitalMode: 'demo',
  paused: false,
  theme: 'cyan_neon',
  maxConcurrentTrades: 3,
  maxRiskPercent: 5,
  managerRunIntervalMinutes: 5,
  selectedPair: 'EURUSD',
  showSmcOverlay: true,
  showPluginOverlay: true,
};

function makeTrade(id: string, overrides: Partial<ActiveTrade> = {}): ActiveTrade {
  return {
    id,
    dealId: id,
    dealReference: id,
    pair: 'EURUSD',
    direction: 'BUY',
    size: 1,
    entryPrice: 1.1,
    currentPrice: 1.105,
    sl: 1.09,
    tp: 1.13,
    pnl: 5,
    pnlPoints: 0.005,
    rMultiple: 0.5,
    spreadPaid: 0.0001,
    brokerMode: 'demo',
    timeframe: '15m',
    openedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    passport: {
      tradeId: id,
      pair: 'EURUSD',
      direction: 'BUY',
      mode: 'intraday',
      mainTimeframe: '15m',
      htfBias: 'bullish',
      entryReasoning: 'Test',
      smcConfluence: ['OB'],
      candlePsychologyReason: 'Buyer control',
      plannedBreakEvenAtR: 1,
      plannedTrailingRule: 'Trail swings',
      plannedScaleOutAtR: 2,
      invalidationCondition: 'Close below OB',
      initialSL: 1.09,
      initialTP: 1.13,
      createdAt: new Date().toISOString(),
    },
    ...overrides,
  };
}

test('blocks trade when maxConcurrentTrades is reached', () => {
  const trades = [makeTrade('1'), makeTrade('2'), makeTrade('3')];
  const res = evaluateHardRiskGate({
    config: baseConfig,
    activeTrades: trades,
    accountBalance: 10000,
    entryPrice: 1.1,
    stopLoss: 1.095,
  });
  assert.equal(res.allowed, false);
  assert.match(res.reason, /concurrent trades/i);
});

test('blocks trade when total risk exposure limit is exhausted', () => {
  // Risk = |1.10 - 1.09| * 50000 * 1 = 500 = 5% of 10,000
  const trades = [makeTrade('1', { size: 50000, sl: 1.09, entryPrice: 1.1 })];
  const res = evaluateHardRiskGate({
    config: baseConfig,
    activeTrades: trades,
    accountBalance: 10000,
    entryPrice: 1.1,
    stopLoss: 1.095,
  });
  assert.equal(res.allowed, false);
  assert.match(res.reason, /exposure limit/i);
});

test('break-even protected trade counts as 0% remaining risk exposure', () => {
  const protectedBuy = makeTrade('1', { direction: 'BUY', entryPrice: 1.1, sl: 1.101, size: 50000 });
  const protectedSell = makeTrade('2', { direction: 'SELL', entryPrice: 1.1, sl: 1.099, size: 50000 });
  const exposure = calculateCurrentExposurePct([protectedBuy, protectedSell], 10000, 1);
  assert.equal(exposure, 0);
});

test('blocks new entries when an imported broker trade has no stop loss and risk is unknown', () => {
  const unprotected = makeTrade('manual-no-sl', { riskUnknown: true });
  const result = evaluateHardRiskGate({
    config: baseConfig,
    activeTrades: [unprotected],
    accountBalance: 10_000,
    entryPrice: 1.1,
    stopLoss: 1.095,
  });
  assert.equal(result.allowed, false);
  assert.match(result.reason, /risk is unknown/i);
});

test('approves valid trade and sizes position within maxRiskPercent', () => {
  const res = evaluateHardRiskGate({
    config: baseConfig,
    activeTrades: [],
    accountBalance: 10000,
    entryPrice: 2000,
    stopLoss: 1990,
    spreadCost: 0.5,
    requestedRiskPct: 1.5,
    valuePerPoint: 1,
  });
  assert.equal(res.allowed, true);
  assert.ok(res.computedSize > 0);
  assert.ok(res.projectedTotalExposurePct <= baseConfig.maxRiskPercent + 0.05);
});

test('snaps Capital.com FX and Crypto sizes to minSizeIncrement and enforces minDealSize risk', () => {
  const fxRes = evaluateHardRiskGate({
    config: baseConfig,
    activeTrades: [],
    accountBalance: 1000,
    entryPrice: 1.1,
    stopLoss: 1.095,
    requestedRiskPct: 2,
    minDealSize: 100,
    minSizeIncrement: 100,
    valuePerPoint: 1,
  });
  assert.equal(fxRes.allowed, true);
  assert.equal(fxRes.computedSize % 100, 0);
  assert.equal(fxRes.computedSize, 4000);

  const btcRes = evaluateHardRiskGate({
    config: baseConfig,
    activeTrades: [],
    accountBalance: 20,
    entryPrice: 50000,
    stopLoss: 49000,
    requestedRiskPct: 2,
    minDealSize: 0.0001,
    minSizeIncrement: 0.0001,
    valuePerPoint: 1,
  });
  assert.equal(btcRes.allowed, true);
  assert.equal(btcRes.computedSize, 0.0004);

  const blockedSmallBal = evaluateHardRiskGate({
    config: baseConfig,
    activeTrades: [],
    accountBalance: 18.2,
    entryPrice: 1.1,
    stopLoss: 1.08,
    requestedRiskPct: 2,
    minDealSize: 100,
    minSizeIncrement: 100,
    valuePerPoint: 1,
  });
  assert.equal(blockedSmallBal.allowed, false);
  assert.match(blockedSmallBal.reason, /Minimum size/i);
});

test('calculateCurrentExposurePct applies per-pair tradeValuePerPoints across JPY and USD trades', () => {
  // USDJPY: 1000 units, sl dist = 0.30, valuePerPoint = 1/150 => risk = 300 / 150 = $2.00
  const jpyTrade = makeTrade('jpy_1', {
    pair: 'USDJPY',
    direction: 'BUY',
    entryPrice: 150.0,
    sl: 149.7,
    size: 1000,
  });
  // XAUUSD: 0.01 units, sl dist = 5.0, valuePerPoint = 1 => risk = $0.05 -> total = $2.05 on $100 = 2.05%
  const goldTrade = makeTrade('xau_1', {
    pair: 'XAUUSD',
    direction: 'BUY',
    entryPrice: 2650.0,
    sl: 2645.0,
    size: 0.01,
  });

  const exposure = calculateCurrentExposurePct(
    [jpyTrade, goldTrade],
    100,
    1,
    { USDJPY: 1 / 150, XAUUSD: 1 }
  );
  assert.equal(exposure, 2.05);
});

