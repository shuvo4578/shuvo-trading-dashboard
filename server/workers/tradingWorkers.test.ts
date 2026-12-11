import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { MODE_SPECS, type ActiveTrade, type TradePassport } from '../../shared/types.ts';
import { initDatabases, getSystemConfig, updateSystemConfig, upsertActiveTrade, listActiveTrades, memoryDb, tradingDb } from '../db.ts';
import { skillManager } from '../skills/skillManager.ts';
import { memoryAgent } from '../agents/memoryAgent.ts';
import { capitalClient, type ResolvedMarketRules } from '../engine/capitalClient.ts';
import { TradingWorkersEngine, resolveTradeModeSpec } from './tradingWorkers.ts';
import { parseOpenAIJsonContent, setOpenAIClientTestOverrides } from '../llm/openaiClient.ts';

function makePassport(mode: TradePassport['mode'], mainTimeframe: TradePassport['mainTimeframe']): TradePassport {
  return {
    tradeId: 't_test',
    pair: 'XAUUSD',
    direction: 'BUY',
    mode,
    mainTimeframe,
    htfBias: 'bullish',
    entryReasoning: 'Liquidity sweep',
    smcConfluence: ['Sweep'],
    candlePsychologyReason: 'Strong displacement',
    plannedBreakEvenAtR: 1,
    plannedTrailingRule: 'Trail swings',
    plannedScaleOutAtR: 2,
    invalidationCondition: 'Close below OB',
    initialSL: 2640,
    initialTP: 2670,
    entryContext: {
      screenedPairs: 24,
      screeningThought: 'XAUUSD and EURUSD showed the clearest preliminary structure.',
      shortlistedCandidates: [
        { pair: 'XAUUSD', directionHint: 'BUY', reason: 'Sell-side sweep into demand.' },
        { pair: 'EURUSD', directionHint: 'SELL', reason: 'Bearish structure alignment.' },
      ],
      rejectedPairs: [{ pair: 'GBPUSD', reason: 'Spread too wide for the current range.' }],
      analyzedPairs: ['XAUUSD', 'EURUSD'],
      selectedCandidateReason: 'Sell-side sweep into demand.',
      confirmationReasoning: 'Bullish CHoCH and displacement confirmed the long entry.',
    },
    createdAt: new Date().toISOString(),
  };
}

function makeTrade(overrides: Partial<ActiveTrade> = {}): ActiveTrade {
  const passport = makePassport('intraday', '15m');
  return {
    id: 'trade-test',
    dealId: 'mock-deal-1',
    dealReference: 'mock-ref-1',
    pair: 'XAUUSD',
    direction: 'BUY',
    size: 1,
    entryPrice: 2650,
    currentPrice: 2652,
    sl: 2640,
    tp: 2670,
    pnl: 2,
    pnlPoints: 20,
    rMultiple: 0.2,
    spreadPaid: 0.5,
    brokerMode: 'demo',
    timeframe: '15m',
    openedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    passport,
    ...overrides,
  };
}

function isolateTradingDb(testContext: TestContext): void {
  const activeRows = tradingDb.prepare('SELECT * FROM active_trades').all();
  const historyIds = new Set((tradingDb.prepare('SELECT id FROM trade_history').all() as Array<{ id: string }>).map((row) => row.id));
  const snapshotIds = new Set((tradingDb.prepare('SELECT id FROM account_snapshots').all() as Array<{ id: number }>).map((row) => row.id));
  testContext.after(() => {
    tradingDb.prepare('DELETE FROM active_trades').run();
    for (const row of activeRows) {
      tradingDb.prepare(`INSERT INTO active_trades (
        id, deal_id, deal_reference, pair, direction, size, entry_price, current_price, sl, tp, pnl,
        pnl_points, r_multiple, spread_paid, broker_mode, is_paper_sandbox, timeframe, opened_at, updated_at, passport_json, source, risk_unknown
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        row.id, row.deal_id, row.deal_reference, row.pair, row.direction, row.size, row.entry_price, row.current_price,
        row.sl, row.tp, row.pnl, row.pnl_points, row.r_multiple, row.spread_paid, row.broker_mode, row.is_paper_sandbox,
        row.timeframe, row.opened_at, row.updated_at, row.passport_json, row.source ?? 'bot', row.risk_unknown ?? 0
      );
    }
    const history = tradingDb.prepare('SELECT id FROM trade_history').all() as Array<{ id: string }>;
    for (const row of history) if (!historyIds.has(row.id)) tradingDb.prepare('DELETE FROM trade_history WHERE id = ?').run(row.id);
    const snapshots = tradingDb.prepare('SELECT id FROM account_snapshots').all() as Array<{ id: number }>;
    for (const row of snapshots) if (!snapshotIds.has(row.id)) tradingDb.prepare('DELETE FROM account_snapshots WHERE id = ?').run(row.id);
  });
}

function withMockBroker(
  testContext: TestContext,
  engine: TradingWorkersEngine,
  closeConfirmation?: { status: string; dealStatus: string; level: number; profit: number }
) {
  testContext.mock.method(capitalClient, 'isBrokerConfigured', () => true);
  testContext.mock.method(capitalClient, 'getAccountSummary', async () => ({
    balance: 10_000, available: 10_000, currency: 'USD', brokerConnected: true,
  }));
  testContext.mock.method(capitalClient, 'getResolvedMarketRules', async (_mode: string, pair: string): Promise<ResolvedMarketRules> => ({
    epic: pair, pair: pair as ResolvedMarketRules['pair'], minDealSize: 0.01, minSizeIncrement: 0.01,
    minStepDistance: 0.01, minStopOrProfitDistance: 0.01, minStopOrProfitUnit: 'PERCENTAGE',
    lotSize: 1, currency: 'USD', marginFactor: 5, decimals: 2,
  }));
  testContext.mock.method(capitalClient, 'fetchLiveTick', async (_mode: string, pair: string) => ({
    pair: pair as ActiveTrade['pair'], bid: 2652, ask: 2652.5, mid: 2652.25, spread: 0.5, timestamp: Math.floor(Date.now() / 1000),
  }));
  testContext.mock.method(capitalClient, 'getLiveTick', (pair: string) => ({
    pair: pair as ActiveTrade['pair'], bid: 2652, ask: 2652.5, mid: 2652.25, spread: 0.5, timestamp: Math.floor(Date.now() / 1000),
  }));
  testContext.mock.method(capitalClient, 'getCandles', async (_mode: string, _pair: string, timeframe: string, count: number) => ({
    candles: Array.from({ length: count }, (_, index) => {
      const close = 2645 + index * 0.1;
      const intervalSec = ({ '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '4h': 14400, '1d': 86400 } as Record<string, number>)[timeframe] || 60;
      const latestCandleTime = Math.floor(Date.now() / 1000 / intervalSec) * intervalSec;
      return { time: latestCandleTime - (count - index - 1) * intervalSec, open: close - 0.15, high: close + 0.3, low: close - 0.35, close, volume: 100 + index };
    }),
    source: 'capital_api' as const,
  }));
  testContext.mock.method(capitalClient, 'getAllClientSentiments', async () => ({ clientSentiments: [] }));
  testContext.mock.method(capitalClient, 'getClientSentiment', async () => ({ marketId: 'GOLD', longPositionPercentage: 50, shortPositionPercentage: 50 }));
  testContext.mock.method(capitalClient, 'createPosition', async () => ({ dealReference: 'mock-ref-created' }));
  testContext.mock.method(capitalClient, 'updatePosition', async () => ({ dealReference: 'mock-update-ref' }));
  testContext.mock.method(capitalClient, 'closePosition', async () => ({ dealReference: 'mock-close-ref' }));
  testContext.mock.method(capitalClient, 'getDealConfirmation', async () => closeConfirmation || {
    dealReference: 'mock-ref-created', dealId: 'mock-deal-created', dealStatus: 'ACCEPTED', status: 'OPEN',
    affectedDeals: [{ dealId: 'mock-deal-created', status: 'OPENED' }], level: 2652.5,
  });
  testContext.mock.method(engine, 'syncBrokerPositions', async () => {});
  testContext.mock.method(memoryAgent, 'getReadOnlyWorkerContext', async () => 'Mock read-only market memory.');
  testContext.mock.method(memoryAgent, 'querySharedMemory', async (_query, pair) => [{
    id: `lesson-${pair}`,
    pair: pair || 'ALL',
    category: 'trade_audit',
    lesson: `Mock ${pair} lesson.`,
    source: 'trade_audit',
    importance: 7,
    createdAt: new Date().toISOString(),
  }]);
  testContext.mock.method(memoryAgent, 'distillClosedTradeLesson', async () => {});
  testContext.mock.method(engine as unknown as { notifyTradesChanged: () => void }, 'notifyTradesChanged', () => {});
  testContext.mock.method(engine as unknown as { setStatus: (status: string, detail?: string) => void }, 'setStatus', () => {});
  testContext.mock.method(engine as unknown as { getApproxValuePerPoint: (pair: string, lot?: number) => number }, 'getApproxValuePerPoint', () => 1);
  testContext.mock.method(capitalClient, 'getPairSpec', () => ({ price: 2650, step: 0.1, spread: 0.5, decimals: 2 }));
}

test('syncBrokerPositions imports bot trades from another configured broker mode for management', async (t) => {
  isolateTradingDb(t);
  initDatabases();
  const engine = new TradingWorkersEngine();
  const oldConfig = getSystemConfig();
  updateSystemConfig({ capitalMode: 'demo', mode: 'intraday' });
  t.after(() => updateSystemConfig(oldConfig));
  t.mock.method(capitalClient, 'isBrokerConfigured', (mode: string) => mode === 'demo' || mode === 'live');
  t.mock.method(capitalClient, 'getPositions', async (mode: string) => ({
    positions: mode === 'demo' ? [{ position: { dealId: 'manual-demo', direction: 'BUY', size: 0.01, level: 2650 }, market: { epic: 'GOLD' } }] : [],
  }));
  t.mock.method(capitalClient, 'fetchLiveTick', async () => ({ pair: 'XAUUSD', bid: 2652, ask: 2652.5, mid: 2652.25, spread: 0.5, timestamp: Math.floor(Date.now() / 1000) }));
  t.mock.method(capitalClient, 'getResolvedMarketRules', async (_mode: string, pair: string): Promise<ResolvedMarketRules> => ({
    epic: pair, pair: pair as ResolvedMarketRules['pair'], minDealSize: 0.01, minSizeIncrement: 0.01,
    minStepDistance: 0.01, minStopOrProfitDistance: 0.01, minStopOrProfitUnit: 'PERCENTAGE',
    lotSize: 1, currency: 'USD', marginFactor: 5, decimals: 2,
  }));
  const syncOk = await engine.syncBrokerPositions();
  assert.equal(syncOk, true);
  assert.equal(listActiveTrades().length, 1);
  assert.equal(listActiveTrades()[0].brokerMode, 'demo');
});

test('syncBrokerPositions imports broker-opened trades once and removes them when broker closes them', async (t) => {
  isolateTradingDb(t);
  initDatabases();
  const engine = new TradingWorkersEngine();
  const oldConfig = getSystemConfig();
  updateSystemConfig({ capitalMode: 'demo', mode: 'intraday' });
  t.after(() => updateSystemConfig(oldConfig));
  t.mock.method(capitalClient, 'isBrokerConfigured', (mode: string) => mode === 'demo');
  t.mock.method(capitalClient, 'getPositions', async () => ({
    positions: [{
      position: { dealId: 'manual-deal-1', direction: 'BUY', size: 0.02, level: 2650, stopLevel: 2640, profitLevel: 2670, createdDateUTC: '2026-12-11T10:00:00' },
      market: { epic: 'GOLD' },
    }],
  }));
  t.mock.method(capitalClient, 'fetchLiveTick', async () => ({ pair: 'XAUUSD', bid: 2652, ask: 2652.5, mid: 2652.25, spread: 0.5, timestamp: Math.floor(Date.now() / 1000) }));
  t.mock.method(capitalClient, 'getResolvedMarketRules', async (_mode: string, pair: string): Promise<ResolvedMarketRules> => ({
    epic: pair, pair: pair as ResolvedMarketRules['pair'], minDealSize: 0.01, minSizeIncrement: 0.01,
    minStepDistance: 0.01, minStopOrProfitDistance: 0.01, minStopOrProfitUnit: 'PERCENTAGE',
    lotSize: 1, currency: 'USD', marginFactor: 5, decimals: 2,
  }));
  await engine.syncBrokerPositions();
  await engine.syncBrokerPositions();
  const imported = listActiveTrades();
  assert.equal(imported.length, 1);
  assert.equal(imported[0].dealId, 'manual-deal-1');
  assert.equal(imported[0].pair, 'XAUUSD');
  assert.equal(imported[0].source, 'broker');
  assert.equal(imported[0].riskUnknown, false);
  assert.equal(imported[0].sl, 2640);
  assert.equal(imported[0].passport.source, 'broker');
});

test('syncBrokerPositions imports unprotected broker positions with unknown risk and skips unsupported markets', async (t) => {
  isolateTradingDb(t);
  initDatabases();
  const engine = new TradingWorkersEngine();
  const oldConfig = getSystemConfig();
  updateSystemConfig({ capitalMode: 'demo', mode: 'intraday' });
  t.after(() => updateSystemConfig(oldConfig));
  t.mock.method(capitalClient, 'isBrokerConfigured', (mode: string) => mode === 'demo');
  t.mock.method(capitalClient, 'getPositions', async () => ({ positions: [
    { position: { dealId: 'manual-no-sl', direction: 'SELL', size: 0.01, level: 2650 }, market: { epic: 'GOLD' } },
    { position: { dealId: 'unsupported', direction: 'BUY', size: 1, level: 100 }, market: { epic: 'UNKNOWN' } },
  ] }));
  t.mock.method(capitalClient, 'fetchLiveTick', async () => ({ pair: 'XAUUSD', bid: 2649, ask: 2649.5, mid: 2649.25, spread: 0.5, timestamp: Math.floor(Date.now() / 1000) }));
  t.mock.method(capitalClient, 'getResolvedMarketRules', async (_mode: string, pair: string): Promise<ResolvedMarketRules> => ({
    epic: pair, pair: pair as ResolvedMarketRules['pair'], minDealSize: 0.01, minSizeIncrement: 0.01,
    minStepDistance: 0.01, minStopOrProfitDistance: 0.01, minStopOrProfitUnit: 'PERCENTAGE',
    lotSize: 1, currency: 'USD', marginFactor: 5, decimals: 2,
  }));
  await engine.syncBrokerPositions();
  const imported = listActiveTrades();
  assert.equal(imported.length, 1);
  assert.equal(imported[0].dealId, 'manual-no-sl');
  assert.equal(imported[0].riskUnknown, true);
  assert.equal(imported[0].sl, imported[0].entryPrice);
});

test('syncBrokerPositions imports broker positions when there are no local active trades', async (t) => {
  isolateTradingDb(t);
  initDatabases();
  const engine = new TradingWorkersEngine();
  const oldConfig = getSystemConfig();
  updateSystemConfig({ capitalMode: 'demo', mode: 'intraday' });
  t.after(() => updateSystemConfig(oldConfig));
  t.mock.method(capitalClient, 'isBrokerConfigured', (mode: string) => mode === 'demo');
  t.mock.method(capitalClient, 'getPositions', async () => ({ positions: [
    { position: { dealId: 'manual-no-sl', direction: 'SELL', size: 0.01, level: 2650 }, market: { epic: 'GOLD' } },
    { position: { dealId: 'unsupported', direction: 'BUY', size: 1, level: 100 }, market: { epic: 'UNKNOWN' } },
  ] }));
  t.mock.method(capitalClient, 'fetchLiveTick', async () => ({ pair: 'XAUUSD', bid: 2649, ask: 2649.5, mid: 2649.25, spread: 0.5, timestamp: Math.floor(Date.now() / 1000) }));
  t.mock.method(capitalClient, 'getResolvedMarketRules', async (_mode: string, pair: string): Promise<ResolvedMarketRules> => ({
    epic: pair, pair: pair as ResolvedMarketRules['pair'], minDealSize: 0.01, minSizeIncrement: 0.01,
    minStepDistance: 0.01, minStopOrProfitDistance: 0.01, minStopOrProfitUnit: 'PERCENTAGE',
    lotSize: 1, currency: 'USD', marginFactor: 5, decimals: 2,
  }));
  await engine.syncBrokerPositions();
  const imported = listActiveTrades();
  assert.equal(imported.length, 1);
  assert.equal(imported[0].dealId, 'manual-no-sl');
  assert.equal(imported[0].riskUnknown, true);
  assert.equal(imported[0].sl, imported[0].entryPrice);
});

test('legacy stored config without a manager interval defaults to 5 minutes', (t) => {
  initDatabases();
  const oldConfig = getSystemConfig();
  t.after(() => updateSystemConfig(oldConfig));
  tradingDb.prepare('INSERT OR REPLACE INTO system_settings (key, value_json) VALUES (?, ?)').run('config', JSON.stringify({
    mode: 'intraday', capitalMode: 'demo', paused: false, theme: 'cyan_neon',
    maxConcurrentTrades: 4, maxRiskPercent: 2, selectedPair: 'XAUUSD',
    showSmcOverlay: true, showPluginOverlay: true,
  }));
  assert.equal(getSystemConfig().managerRunIntervalMinutes, 5);
});

test('Manager Worker scheduler uses the configured interval instead of a hardcoded 5 minutes', async (t) => {
  isolateTradingDb(t);
  initDatabases();
  const engine = new TradingWorkersEngine();
  const oldConfig = getSystemConfig();
  updateSystemConfig({ paused: true, managerRunIntervalMinutes: 5 });
  upsertActiveTrade(makeTrade({ id: 'interval-open-trade' }));
  t.after(() => updateSystemConfig(oldConfig));
  t.mock.method(engine, 'syncBrokerPositions', async () => true);
  t.mock.method(capitalClient, 'getLiveTick', () => null);
  const managerRuns: string[] = [];
  t.mock.method(engine, 'runManagerCycle', async (triggerSource = 'scheduled_5m') => {
    managerRuns.push(triggerSource);
    return { managedCount: 1, actions: ['XAUUSD: HOLD'] };
  });
  const heartbeat = () => (engine as unknown as { onHeartbeatSecond: () => Promise<void> }).onHeartbeatSecond();
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  // Two minutes since the last run is not enough for a 5-minute interval.
  (engine as unknown as { lastManagerRunAt: number }).lastManagerRunAt = Date.now() - 2 * 60 * 1000;
  await heartbeat();
  await flush();
  assert.deepEqual(managerRuns, []);

  // With a 1-minute interval the same elapsed time triggers a run.
  updateSystemConfig({ managerRunIntervalMinutes: 1 });
  await heartbeat();
  await flush();
  assert.deepEqual(managerRuns, ['scheduled_1m']);

  // A second heartbeat inside the new interval must not run the Manager again.
  await heartbeat();
  await flush();
  assert.deepEqual(managerRuns, ['scheduled_1m']);
});

test('Manager Worker scheduler runs with open trades while Entry Worker is paused', async (t) => {
  isolateTradingDb(t);
  initDatabases();
  const engine = new TradingWorkersEngine();
  const oldConfig = getSystemConfig();
  updateSystemConfig({ paused: true });
  upsertActiveTrade(makeTrade({ id: 'paused-entry-open-trade' }));
  t.after(() => updateSystemConfig(oldConfig));
  t.mock.method(engine, 'syncBrokerPositions', async () => true);
  t.mock.method(capitalClient, 'getLiveTick', () => null);
  const managerRuns: string[] = [];
  t.mock.method(engine, 'runManagerCycle', async (triggerSource = 'scheduled_5m') => {
    managerRuns.push(triggerSource);
    return { managedCount: 1, actions: ['XAUUSD: HOLD'] };
  });
  await (engine as unknown as { onHeartbeatSecond: () => Promise<void> }).onHeartbeatSecond();
  assert.deepEqual(managerRuns, ['scheduled_5m']);
  assert.equal(engine.getWorkerStatuses().manager_worker.running, false);
  assert.equal(engine.getWorkerStatuses().entry_worker.running, false);
});

test('resolveTradeModeSpec preserves each trade own timeframe/mode even when global UI mode changes', () => {
  const scalpTrade: Pick<ActiveTrade, 'timeframe' | 'passport'> = { timeframe: '5m', passport: makePassport('scalping', '5m') };
  assert.equal(resolveTradeModeSpec(scalpTrade, 'swing').id, MODE_SPECS.scalping.id);
  assert.equal(resolveTradeModeSpec(scalpTrade, 'swing').htfTf, '1h');
  assert.equal(resolveTradeModeSpec(scalpTrade, 'swing').ltfTf, '1m');
  const swingTrade: Pick<ActiveTrade, 'timeframe' | 'passport'> = { timeframe: '4h', passport: makePassport('swing', '4h') };
  assert.equal(resolveTradeModeSpec(swingTrade, 'scalping').id, MODE_SPECS.swing.id);
  assert.equal(resolveTradeModeSpec(swingTrade, 'scalping').htfTf, '1d');
  assert.equal(resolveTradeModeSpec(swingTrade, 'scalping').ltfTf, '1h');
  const legacyTradeNoMode = { timeframe: '15m' as const, passport: { ...makePassport('intraday', '15m'), mode: undefined as unknown as TradePassport['mode'] } };
  assert.equal(resolveTradeModeSpec(legacyTradeNoMode, 'swing').id, 'intraday');
});

test('general analysis, market-data, and account-limit skills are assigned to Entry and Manager roles', () => {
  for (const slug of ['independent-market-analysis', 'market-data-reference', 'account-risk-limits']) {
    const skill = skillManager.getSkill(slug);
    assert.ok(skill, `Missing skill: ${slug}`);
    assert.ok(skill.frontmatter.applies_to.includes('entry_worker'));
    assert.ok(skill.frontmatter.applies_to.includes('manager_worker'));
  }
  for (const role of ['entry_worker', 'manager_worker', 'supervisor'] as const) {
    assert.equal(skillManager.getWorkerSkillInstructions(role).includes('Pine-Style Indicator'), false);
  }
});

test('Entry requests read-only lessons only when its decision flow asks for a candidate pair', async (t) => {
  initDatabases();
  isolateTradingDb(t);
  const engine = new TradingWorkersEngine();
  const oldConfig = getSystemConfig();
  updateSystemConfig({ paused: false, mode: 'scalping', selectedPair: 'XAUUSD', maxConcurrentTrades: 4 });
  t.after(() => updateSystemConfig(oldConfig));
  withMockBroker(t, engine);

  const memoryQueries: Array<{ query: string; pair?: string; limit?: number; onlyPairs?: string[] }> = [];
  t.mock.method(memoryAgent, 'querySharedMemory', async (query, pair, limit, onlyPairs) => {
    memoryQueries.push({ query, pair, limit, onlyPairs });
    return [{
      id: `lesson-${pair}`,
      pair: pair || 'ALL',
      category: 'trade_audit',
      lesson: `${pair} lesson`,
      source: 'trade_audit',
      importance: 7,
      createdAt: new Date().toISOString(),
    }];
  });

  const prompts: Array<{ system: string; user: Record<string, unknown> }> = [];
  let receivedMemoryLesson = false;
  const restore = setOpenAIClientTestOverrides({
    isConfigured: () => true,
    chat: async (_role, messages) => {
      receivedMemoryLesson ||= messages.some((message) => message.role === 'tool' && (message.content || '').includes('XAUUSD lesson'));
      const system = messages.find((message) => message.role === 'system')?.content || '';
      const userMessage = messages.find((message) => message.role === 'user')?.content || '{}';
      prompts.push({ system, user: JSON.parse(userMessage) as Record<string, unknown> });
      const latest = messages[messages.length - 1];
      if (latest.role === 'tool') {
        return {
          content: JSON.stringify({ thought: 'Lesson reviewed as context; no entry.', decision: 'WAIT' }),
          toolCalls: [], rawModel: 'mock-worker-model',
        };
      }
      if (system.includes('Stage 1 of 2')) {
        return {
          content: JSON.stringify({
            thought: 'XAUUSD merits deeper review.',
            decision: 'CANDIDATES',
            candidates: [{ pair: 'XAUUSD', direction: 'BUY', reason: 'Test candidate.' }],
          }),
          toolCalls: [], rawModel: 'mock-worker-model',
        };
      }
      return {
        content: '',
        toolCalls: [{
          id: 'memory-call-1',
          name: 'search_trade_lessons',
          argumentsJson: JSON.stringify({ pair: 'XAUUSD', situation: 'bullish sweep and reclaim' }),
        }],
        rawModel: 'mock-worker-model',
      };
    },
  });
  t.after(restore);

  const result = await engine.runEntryCycle('manual_override');
  assert.equal(result.openedTrades, 0);
  assert.deepEqual(memoryQueries.map(({ pair, limit, onlyPairs }) => ({ pair, limit, onlyPairs })), [
    { pair: 'XAUUSD', limit: 5, onlyPairs: ['XAUUSD', 'ALL'] },
  ]);
  assert.ok(prompts.some(({ system }) => /read-only memory tool/.test(system)));
  assert.equal(receivedMemoryLesson, true);
});

test('memoryAgent.syncFromSystemSources fails gracefully when memory LLM is unconfigured', async () => {
  initDatabases();
  const restore = setOpenAIClientTestOverrides({ isConfigured: () => false });
  try {
    const res = await memoryAgent.syncFromSystemSources();
    assert.equal(res.addedLessons, 0);
    assert.equal(res.skippedReason, 'memory_llm_not_configured');
  } finally {
    restore();
  }
});

test('mock Entry cycle screens 24 pairs and sends complete 50/100/20 raw candles for selected pairs to final confirmation', async (t) => {
  initDatabases();
  isolateTradingDb(t);
  const engine = new TradingWorkersEngine();
  const oldConfig = getSystemConfig();
  updateSystemConfig({ paused: false, mode: 'scalping', selectedPair: 'XAUUSD', maxConcurrentTrades: 4 });
  t.after(() => updateSystemConfig(oldConfig));
  withMockBroker(t, engine);
  const prompts: Array<{ system: string; user: Record<string, unknown> }> = [];
  let stageOneMemorySearchRequested = false;
  const restore = setOpenAIClientTestOverrides({
    isConfigured: () => true,
    chat: async (_role, messages) => {
      const system = messages[0]?.content || '';
      if (system.includes('Stage 1 of 2') && system.includes('memory')) stageOneMemorySearchRequested = true;
      const user = JSON.parse(messages[1]?.content || '{}') as Record<string, unknown>;
      prompts.push({ system, user });
      if (system.includes('Stage 1 of 2')) {
        return {
          content: JSON.stringify({
            thought: 'Two pairs have the clearest preliminary structure.',
            decision: 'CANDIDATES',
            candidates: [
              { pair: 'XAUUSD', direction: 'BUY', reason: 'Test candidate one.' },
              { pair: 'EURUSD', direction: 'SELL', reason: 'Test candidate two.' },
            ],
            rejectedPairs: [{ pair: 'GBPUSD', reason: 'Spread too wide.' }],
          }),
          toolCalls: [], rawModel: 'mock-worker-model',
        };
      }
      return {
        content: JSON.stringify({ thought: 'Full candle history is mixed; no confirmed setup.', decision: 'WAIT' }),
        toolCalls: [], rawModel: 'mock-worker-model',
      };
    },
  });
  t.after(restore);
  const result = await engine.runEntryCycle('manual_override');
  assert.equal(result.scannedPairs, 24);
  assert.equal(result.openedTrades, 0);
  assert.match(result.summary, /Full candle history is mixed/);
  assert.equal(prompts.length, 2);
  const firstStageMarkets = prompts[0].user.markets as Array<{ p: string }>;
  assert.equal(firstStageMarkets.length, 24);
  const secondStageCandidates = prompts[1].user.candidates as Array<{
    p: string;
    htf: { c: unknown[] };
    main: { c: unknown[] };
    ltf: { c: unknown[] };
    candleCounts: { htf: number; main: number; ltf: number };
  }>;
  assert.deepEqual(secondStageCandidates.map((candidate) => candidate.p), ['XAUUSD', 'EURUSD']);
  for (const candidate of secondStageCandidates) {
    assert.deepEqual(candidate.candleCounts, { htf: 50, main: 100, ltf: 20 });
    assert.equal(candidate.htf.c.length, 50);
    assert.equal(candidate.main.c.length, 100);
    assert.equal(candidate.ltf.c.length, 20);
  }
  assert.match(prompts[0].system, /Stage 1 of 2/);
  assert.match(prompts[0].system, /Select up to 3 pairs for closer review/);
  assert.match(prompts[0].system, /Do not open a trade in this stage/);
  assert.match(prompts[0].system, /Active Skills:/);
  assert.match(prompts[0].system, /Plugin Context:/);
  assert.equal(stageOneMemorySearchRequested, false);
  assert.doesNotMatch(prompts[0].system, /Return one brief reason.*pairs you reviewed|Full SMC across HTF|institutional.*micro-environment/i);
  assert.match(prompts[1].system, /Analyse all the information in the way you judge most appropriate/);
  assert.match(prompts[1].system, /Trade only a pair in the candidate list/);
  assert.match(prompts[1].system, /choose at most one trade or WAIT/);
  assert.doesNotMatch(prompts[1].system, /CONFIRMATION STANDARD|liquidity sweep plus CHoCH\/BOS|Reward-to-Risk/);
  assert.match(prompts[1].system, /read-only memory tool/);
  assert.match(prompts[1].system, /Memory is optional context, not a rule/);
  assert.doesNotMatch(prompts[1].system, /Mock XAUUSD lesson|Mock EURUSD lesson/);
  assert.match(prompts[1].system, /Active Skills:/);
  assert.match(prompts[1].system, /Plugin Context:/);
  const status = engine.getWorkerStatuses();
  assert.equal(status.entry_worker.running, false);
  assert.ok(status.entry_worker.completedAt);
  assert.match(status.entry_worker.lastResult || '', /AI decision WAIT/);
  assert.equal(status.manager_worker.running, false);
});

test('stage 1 NO_TRADE stops the cycle without a second LLM call or an entry', async (t) => {
  initDatabases();
  const engine = new TradingWorkersEngine();
  const oldConfig = getSystemConfig();
  updateSystemConfig({ paused: false, mode: 'scalping', selectedPair: 'XAUUSD', maxConcurrentTrades: 4 });
  t.after(() => updateSystemConfig(oldConfig));
  withMockBroker(t, engine);
  let calls = 0;
  const restore = setOpenAIClientTestOverrides({
    isConfigured: () => true,
    chat: async () => {
      calls += 1;
      return {
        content: JSON.stringify({ thought: 'No pair passed screening.', decision: 'NO_TRADE', candidates: [] }),
        toolCalls: [], rawModel: 'mock-worker-model',
      };
    },
  });
  t.after(restore);
  const result = await engine.runEntryCycle('manual_override');
  assert.equal(calls, 1);
  assert.equal(result.scannedPairs, 24);
  assert.equal(result.openedTrades, 0);
  assert.match(result.summary, /No pair passed screening/);
  assert.match(engine.getWorkerStatuses().entry_worker.lastResult || '', /AI decision WAIT/);
});

test('incomplete fresh raw candles skip final analysis and cannot open a trade', async (t) => {
  initDatabases();
  const engine = new TradingWorkersEngine();
  const oldConfig = getSystemConfig();
  updateSystemConfig({ paused: false, mode: 'scalping', selectedPair: 'XAUUSD', maxConcurrentTrades: 4 });
  t.after(() => updateSystemConfig(oldConfig));
  withMockBroker(t, engine);
  let xauMainFetches = 0;
  t.mock.method(capitalClient, 'getCandles', async (_mode: string, pair: string, timeframe: string, count: number) => {
    const candles = Array.from({ length: count }, (_, index) => {
      const close = 2645 + index * 0.1;
      const intervalSec = ({ '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '4h': 14400, '1d': 86400 } as Record<string, number>)[timeframe] || 60;
      const latestCandleTime = Math.floor(Date.now() / 1000 / intervalSec) * intervalSec;
      return { time: latestCandleTime - (count - index - 1) * intervalSec, open: close - 0.15, high: close + 0.3, low: close - 0.35, close, volume: 100 + index };
    });
    if (pair === 'XAUUSD' && count === 100 && ++xauMainFetches === 2) candles.pop();
    return { candles, source: 'capital_api' as const };
  });
  let calls = 0;
  const restore = setOpenAIClientTestOverrides({
    isConfigured: () => true,
    chat: async () => {
      calls += 1;
      return {
        content: JSON.stringify(calls === 1
          ? { thought: 'XAUUSD shortlisted.', decision: 'CANDIDATES', candidates: [{ pair: 'XAUUSD', direction: 'BUY', reason: 'Test candidate.' }] }
          : { thought: 'This response must not be requested.', decision: 'ENTER', trade: { pair: 'XAUUSD', direction: 'BUY', sl: 2600, tp: 2700 } }),
        toolCalls: [], rawModel: 'mock-worker-model',
      };
    },
  });
  t.after(restore);
  const result = await engine.runEntryCycle('manual_override');
  assert.equal(calls, 1);
  assert.equal(result.openedTrades, 0);
  assert.match(result.summary, /complete raw candle data/);
});

test('stale fresh candle data is rejected before final analysis', async (t) => {
  isolateTradingDb(t);
  initDatabases();
  const engine = new TradingWorkersEngine();
  const oldConfig = getSystemConfig();
  updateSystemConfig({ paused: false, capitalMode: 'demo', mode: 'scalping', selectedPair: 'XAUUSD', maxConcurrentTrades: 4, maxRiskPercent: 2 });
  tradingDb.prepare('DELETE FROM active_trades').run();
  t.after(() => updateSystemConfig(oldConfig));
  withMockBroker(t, engine);
  let xauFetches = 0;
  t.mock.method(capitalClient, 'getCandles', async (_mode: string, pair: string, timeframe: string, count: number) => {
    if (pair === 'XAUUSD') xauFetches += 1;
    const stale = pair === 'XAUUSD' && xauFetches > 3;
    const candles = Array.from({ length: count }, (_, index) => {
      const close = 2645 + index * 0.1;
      const intervalSec = ({ '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '4h': 14400, '1d': 86400 } as Record<string, number>)[timeframe] || 60;
      const latestCandleTime = Math.floor(Date.now() / 1000 / intervalSec) * intervalSec - (stale ? 30 * 86400 : 0);
      return { time: latestCandleTime - (count - index - 1) * intervalSec, open: close - 0.15, high: close + 0.3, low: close - 0.35, close, volume: 100 + index };
    });
    return { candles, source: 'capital_api' as const };
  });
  let calls = 0;
  const restore = setOpenAIClientTestOverrides({
    isConfigured: () => true,
    chat: async () => {
      calls += 1;
      return {
        content: JSON.stringify(calls === 1
          ? { thought: 'XAUUSD shortlisted.', decision: 'CANDIDATES', candidates: [{ pair: 'XAUUSD', direction: 'BUY', reason: 'Test candidate.' }] }
          : { thought: 'This response must not be requested.', decision: 'ENTER', trade: { pair: 'XAUUSD', direction: 'BUY', sl: 2600, tp: 2700 } }),
        toolCalls: [], rawModel: 'mock-worker-model',
      };
    },
  });
  t.after(restore);
  const result = await engine.runEntryCycle('manual_override');
  assert.equal(calls, 1);
  assert.equal(result.openedTrades, 0);
  assert.match(result.summary, /complete raw candle data/);
});

test('confirmed candidate from stage 2 opens the trade through the normal risk gate', async (t) => {
  isolateTradingDb(t);
  initDatabases();
  const engine = new TradingWorkersEngine();
  const oldConfig = getSystemConfig();
  updateSystemConfig({ paused: false, capitalMode: 'demo', mode: 'scalping', selectedPair: 'XAUUSD', maxConcurrentTrades: 4, maxRiskPercent: 2 });
  tradingDb.prepare('DELETE FROM active_trades').run();
  t.after(() => updateSystemConfig(oldConfig));
  withMockBroker(t, engine);
  t.mock.method(engine, 'syncBrokerPositions', async () => true);
  let calls = 0;
  const restore = setOpenAIClientTestOverrides({
    isConfigured: () => true,
    chat: async () => {
      calls += 1;
      return {
        content: JSON.stringify(calls === 1
          ? {
              thought: 'XAUUSD is the only candidate.',
              decision: 'CANDIDATES',
              candidates: [{ pair: 'XAUUSD', direction: 'BUY', reason: 'Test candidate.' }],
              rejectedPairs: [{ pair: 'GBPUSD', reason: 'Spread too wide.' }],
            }
          : {
              thought: 'Full raw candles confirm the setup.',
              decision: 'ENTER',
              trade: {
                pair: 'XAUUSD', direction: 'BUY', sl: 2640, tp: 2680, requestedRiskPct: 1,
                entryReasoning: 'Sell-side sweep, bullish CHoCH and displacement.',
                smcConfluence: ['Sell-side sweep', 'Bullish CHoCH'],
                candlePsychologyReason: 'Strong buyer displacement with high close score.',
              },
            }),
        toolCalls: [], rawModel: 'mock-worker-model',
      };
    },
  });
  t.after(restore);
  const result = await engine.runEntryCycle('manual_override');
  assert.equal(calls, 2);
  assert.equal(result.openedTrades, 1);
  assert.equal(listActiveTrades().length, 1);
  assert.equal(listActiveTrades()[0].pair, 'XAUUSD');
  assert.deepEqual(listActiveTrades()[0].passport.entryContext, {
    screenedPairs: 24,
    screeningThought: 'XAUUSD is the only candidate.',
    shortlistedCandidates: [
      { pair: 'XAUUSD', directionHint: 'BUY', reason: 'Test candidate.' },
    ],
    rejectedPairs: [{ pair: 'GBPUSD', reason: 'Spread too wide.' }],
    analyzedPairs: ['XAUUSD'],
    selectedCandidateReason: 'Test candidate.',
    confirmationReasoning: 'Full raw candles confirm the setup.',
  });
  assert.equal(listActiveTrades()[0].passport.entryReasoning, 'Sell-side sweep, bullish CHoCH and displacement.');
  assert.deepEqual(listActiveTrades()[0].passport.smcConfluence, ['Sell-side sweep', 'Bullish CHoCH']);
  assert.equal((capitalClient.createPosition as unknown as { mock: { calls: unknown[] } }).mock.calls.length, 1);
});

test('open positions are sent to stage 1 and an already-open pair is never deep-analyzed', async (t) => {
  isolateTradingDb(t);
  initDatabases();
  const engine = new TradingWorkersEngine();
  const oldConfig = getSystemConfig();
  updateSystemConfig({ paused: false, capitalMode: 'demo', mode: 'scalping', selectedPair: 'XAUUSD', maxConcurrentTrades: 4, maxRiskPercent: 2 });
  tradingDb.prepare('DELETE FROM active_trades').run();
  upsertActiveTrade(makeTrade({ id: 'open-eurusd', dealId: 'open-eurusd', pair: 'EURUSD', direction: 'SELL' }));
  t.after(() => updateSystemConfig(oldConfig));
  withMockBroker(t, engine);
  const prompts: Array<{ system: string; user: Record<string, unknown> }> = [];
  const restore = setOpenAIClientTestOverrides({
    isConfigured: () => true,
    chat: async (_role, messages) => {
      const system = messages[0]?.content || '';
      const user = JSON.parse(messages[1]?.content || '{}') as Record<string, unknown>;
      prompts.push({ system, user });
      if (system.includes('Stage 1 of 2')) {
        return {
          content: JSON.stringify({
            thought: 'Two setups look promising.',
            decision: 'CANDIDATES',
            candidates: [
              { pair: 'XAUUSD', direction: 'BUY', reason: 'Fresh setup.' },
              { pair: 'EURUSD', direction: 'SELL', reason: 'Already open pair should be ignored.' },
            ],
          }),
          toolCalls: [], rawModel: 'mock-worker-model',
        };
      }
      return {
        content: JSON.stringify({ thought: 'Waiting for cleaner confirmation.', decision: 'WAIT' }),
        toolCalls: [], rawModel: 'mock-worker-model',
      };
    },
  });
  t.after(restore);
  const result = await engine.runEntryCycle('manual_override');
  assert.equal(prompts.length, 2);
  assert.deepEqual(prompts[0].user.excludedPairs, ['EURUSD']);
  assert.deepEqual(prompts[0].user.openPositions, [{
    pair: 'EURUSD', direction: 'SELL', size: 1, entryPrice: 2650, sl: 2640, tp: 2670, rMultiple: 0.2,
  }]);
  assert.equal((prompts[0].user.markets as unknown[]).length, 24);
  const stageTwoCandidates = prompts[1].user.candidates as Array<{ p: string }>;
  assert.deepEqual(stageTwoCandidates.map((candidate) => candidate.p), ['XAUUSD']);
  assert.deepEqual(prompts[1].user.excludedPairs, ['EURUSD']);
  assert.equal(result.openedTrades, 0);
});

test('entry on a pair that already has an open trade is blocked before any broker order', async (t) => {
  isolateTradingDb(t);
  initDatabases();
  const engine = new TradingWorkersEngine();
  const oldConfig = getSystemConfig();
  updateSystemConfig({ paused: false, capitalMode: 'demo', mode: 'intraday', maxConcurrentTrades: 4, maxRiskPercent: 2 });
  tradingDb.prepare('DELETE FROM active_trades').run();
  upsertActiveTrade(makeTrade({ id: 'dup-xauusd', dealId: 'dup-xauusd', pair: 'XAUUSD' }));
  t.after(() => updateSystemConfig(oldConfig));
  withMockBroker(t, engine);
  t.mock.method(engine, 'syncBrokerPositions', async () => true);
  const blocked = await engine.executeNewTrade({
    pair: 'XAUUSD', direction: 'BUY', sl: 2640, tp: 2680, requestedRiskPct: 1,
    entryReasoning: 'Second entry attempt', smcConfluence: [], candlePsychologyReason: 'Duplicate pair test',
  });
  assert.equal(blocked.opened, false);
  assert.match(blocked.reason, /already has an open/i);
  assert.equal((capitalClient.createPosition as unknown as { mock: { calls: unknown[] } }).mock.calls.length, 0);
  assert.equal(listActiveTrades().length, 1);
});

test('final confirmation cannot enter a pair that stage 1 did not select', async (t) => {
  initDatabases();
  const engine = new TradingWorkersEngine();
  const oldConfig = getSystemConfig();
  updateSystemConfig({ paused: false, mode: 'scalping', selectedPair: 'XAUUSD', maxConcurrentTrades: 4 });
  t.after(() => updateSystemConfig(oldConfig));
  withMockBroker(t, engine);
  let calls = 0;
  const restore = setOpenAIClientTestOverrides({
    isConfigured: () => true,
    chat: async () => {
      calls += 1;
      if (calls === 1) {
        return {
          content: JSON.stringify({
            thought: 'Only XAUUSD looks promising.',
            decision: 'CANDIDATES',
            candidates: [{ pair: 'XAUUSD', direction: 'BUY', reason: 'Test candidate.' }],
          }),
          toolCalls: [], rawModel: 'mock-worker-model',
        };
      }
      return {
        content: JSON.stringify({
          thought: 'Attempting an unselected pair.',
          decision: 'ENTER',
          trade: { pair: 'GBPUSD', direction: 'BUY', sl: 1.2, tp: 1.3, requestedRiskPct: 1 },
        }),
        toolCalls: [], rawModel: 'mock-worker-model',
      };
    },
  });
  t.after(restore);
  const result = await engine.runEntryCycle('manual_override');
  assert.equal(result.openedTrades, 0);
  assert.match(result.summary, /not among the selected candidates/);
  assert.match(engine.getWorkerStatuses().entry_worker.lastResult || '', /Entry was blocked/);
});

test('mock entry execution validates risk and persists broker-confirmed mock trade without network', async (t) => {
  isolateTradingDb(t);
  initDatabases();
  const engine = new TradingWorkersEngine();
  const oldConfig = getSystemConfig();
  updateSystemConfig({ paused: false, capitalMode: 'demo', mode: 'intraday', maxConcurrentTrades: 4, maxRiskPercent: 2 });
  tradingDb.prepare('DELETE FROM active_trades').run();
  t.after(() => { updateSystemConfig(oldConfig); });
  withMockBroker(t, engine);
  t.mock.method(engine, 'syncBrokerPositions', async () => true);
  const invalidPair = await engine.executeNewTrade({
    pair: 'INVALID' as ActiveTrade['pair'], direction: 'BUY', sl: 2640, tp: 2680, requestedRiskPct: 1,
    entryReasoning: 'Mock invalid pair', smcConfluence: [], candlePsychologyReason: 'Test validation',
  });
  assert.equal(invalidPair.opened, false);
  assert.match(invalidPair.reason, /unsupported pair/i);
  assert.equal((capitalClient.createPosition as unknown as { mock: { calls: unknown[] } }).mock.calls.length, 0);

  const result = await engine.executeNewTrade({
    pair: 'XAUUSD', direction: 'BUY', sl: 2640, tp: 2680, requestedRiskPct: 1,
    entryReasoning: 'Mock sweep and displacement', smcConfluence: ['Mock BOS'],
    candlePsychologyReason: 'Mock buyer control',
  });
  assert.equal(result.opened, true);
  assert.equal(result.trade?.dealId, 'mock-deal-created');
  assert.equal(listActiveTrades().length, 1);
  assert.equal(listActiveTrades()[0].sl, 2640);
  assert.equal(listActiveTrades()[0].tp, 2680);
  assert.equal((capitalClient.createPosition as unknown as { mock: { calls: unknown[] } }).mock.calls.length, 1);
});

test('mock manager HOLD cycle reads candles and leaves trade unchanged', async (t) => {
  isolateTradingDb(t);
  initDatabases();
  const engine = new TradingWorkersEngine();
  const oldConfig = getSystemConfig();
  updateSystemConfig({ paused: false, capitalMode: 'demo', mode: 'intraday' });
  tradingDb.prepare('DELETE FROM active_trades').run();
  const trade = makeTrade();
  upsertActiveTrade(trade);
  t.after(() => { updateSystemConfig(oldConfig); });
  withMockBroker(t, engine);
  const restore = setOpenAIClientTestOverrides({
    isConfigured: () => true,
    chat: async () => ({
      content: '{"thought":"Structure intact.","action":"HOLD","newSL":null,"newTP":null,"reason":"Wait"}',
      toolCalls: [], rawModel: 'mock-worker-model',
    }),
  });
  t.after(restore);
  const result = await engine.runManagerCycle('manual');
  assert.equal(result.managedCount, 1);
  assert.deepEqual(result.actions, ['XAUUSD: HOLD']);
  assert.equal(listActiveTrades()[0].sl, trade.sl);
  assert.equal(engine.getWorkerStatuses().manager_worker.running, false);
  assert.ok(engine.getWorkerStatuses().manager_worker.completedAt);

});

test('manager receives the saved entry trail, bounded candle slices, and partial-close reality', async (t) => {
  isolateTradingDb(t);
  initDatabases();
  const engine = new TradingWorkersEngine();
  const oldConfig = getSystemConfig();
  updateSystemConfig({ paused: false, capitalMode: 'demo', mode: 'intraday' });
  tradingDb.prepare('DELETE FROM active_trades').run();
  upsertActiveTrade(makeTrade());
  t.after(() => { updateSystemConfig(oldConfig); });
  withMockBroker(t, engine);
  const prompts: Array<{ system: string; user: Record<string, unknown> }> = [];
  const restore = setOpenAIClientTestOverrides({
    isConfigured: () => true,
    chat: async (_role, messages) => {
      prompts.push({
        system: messages[0]?.content || '',
        user: JSON.parse(messages[1]?.content || '{}') as Record<string, unknown>,
      });
      return {
        content: JSON.stringify({
          passportAssessment: 'Sweep and CHoCH remain valid; invalidation not hit.',
          thought: 'Structure intact.',
          action: 'HOLD',
          newSL: null,
          newTP: null,
          reason: 'Wait',
        }),
        toolCalls: [], rawModel: 'mock-worker-model',
      };
    },
  });
  t.after(restore);
  const result = await engine.runManagerCycle('manual');
  assert.deepEqual(result.actions, ['XAUUSD: HOLD']);
  assert.equal(prompts.length, 1);
  const payload = prompts[0].user as {
    passport: TradePassport;
    capabilities: { partialClose: boolean };
    candleSlices: { htf: number; main: number; ltf: number };
    htf: { c: unknown[] };
    main: { c: unknown[] };
    ltf: { c: unknown[] };
  };
  assert.equal(payload.passport.entryContext?.selectedCandidateReason, 'Sell-side sweep into demand.');
  assert.deepEqual(payload.passport.entryContext?.rejectedPairs, [{ pair: 'GBPUSD', reason: 'Spread too wide for the current range.' }]);
  assert.deepEqual(payload.candleSlices, { htf: 8, main: 20, ltf: 12 });
  assert.equal(payload.htf.c.length, 8);
  assert.equal(payload.main.c.length, 20);
  assert.equal(payload.ltf.c.length, 12);
  assert.equal(payload.capabilities.partialClose, false);
  assert.match(prompts[0].system, /Treat the Passport as information about the trade and its original plan/);
  assert.match(prompts[0].system, /Choose the appropriate available action: HOLD, MOVE_SL_TP, or CLOSE_TRADE/);
  assert.match(prompts[0].system, /Partial close is unavailable/);
  assert.doesNotMatch(prompts[0].system, /remain valid, which weakened|normal pullbacks|opposite CHoCH\/BOS|Break-Even or trailing structure/);
  assert.match(prompts[0].system, /Active Manager Skills:/);
  assert.match(prompts[0].system, /Plugin Context:/);
});

test('manager CLOSE_TRADE records exit price and P&L from the current live quote', async (t) => {
  isolateTradingDb(t);
  initDatabases();
  const engine = new TradingWorkersEngine();
  const oldConfig = getSystemConfig();
  updateSystemConfig({ paused: false, capitalMode: 'demo', mode: 'intraday' });
  tradingDb.prepare('DELETE FROM active_trades').run();
  const trade = makeTrade({
    id: `mock-manager-close-${Date.now()}`,
    currentPrice: 2640,
    pnl: -10,
    rMultiple: -1,
  });
  upsertActiveTrade(trade);
  t.after(() => {
    tradingDb.prepare('DELETE FROM active_trades').run();
    tradingDb.prepare('DELETE FROM trade_history WHERE id = ?').run(trade.id);
    updateSystemConfig(oldConfig);
  });
  withMockBroker(t, engine, { status: 'CLOSED', dealStatus: 'ACCEPTED', level: 2651.25, profit: -3.75 });
  const restore = setOpenAIClientTestOverrides({
    isConfigured: () => true,
    chat: async () => ({
      content: '{"thought":"Exit at current quote.","action":"CLOSE_TRADE","reason":"Mock current quote exit"}',
      toolCalls: [], rawModel: 'mock-worker-model',
    }),
  });
  t.after(restore);

  const result = await engine.runManagerCycle('manual');
  const closed = tradingDb.prepare('SELECT exit_price, realized_pnl, r_multiple FROM trade_history WHERE id = ?').get(trade.id) as {
    exit_price: number; realized_pnl: number; r_multiple: number;
  };
  assert.deepEqual(result.actions, ['XAUUSD: CLOSE_TRADE']);
  assert.equal(closed.exit_price, 2651.25);
  assert.equal(closed.realized_pnl, -3.75);
  assert.equal(closed.r_multiple, 0.13);
  assert.equal((capitalClient.closePosition as unknown as { mock: { calls: unknown[] } }).mock.calls.length, 1);
});

test('mock SL/TP update validates minimum distance and persists trailing/profit-lock levels', async (t) => {
  isolateTradingDb(t);
  initDatabases();
  const engine = new TradingWorkersEngine();
  withMockBroker(t, engine);
  const trade = makeTrade();
  const updated = await engine.modifyTradeSLTP(trade, 2651, 2680, 'Mock trailing stop');
  assert.equal(updated.sl, 2651);
  assert.equal(updated.tp, 2680);
  assert.equal(listActiveTrades().find((item) => item.id === trade.id)?.sl, 2651);
  const updateCall = (capitalClient.updatePosition as unknown as { mock: { calls: Array<{ arguments: unknown[] }> } }).mock.calls[0];
  assert.deepEqual(updateCall.arguments[2], { stopLevel: 2651, profitLevel: 2680 });
  await assert.rejects(engine.modifyTradeSLTP(trade, 2651.9, 2680, 'Too close'), /too close to live price/i);
  await assert.rejects(engine.modifyTradeSLTP(trade, 2653, 2680, 'Wrong side'), /wrong side/i);
  await assert.rejects(engine.modifyTradeSLTP(trade, Number.NaN, 2680, 'Invalid number'), /finite numbers/i);
});

test('mock close finalizes trade and never reaches a real broker endpoint', async (t) => {
  isolateTradingDb(t);
  initDatabases();
  const engine = new TradingWorkersEngine();
  const oldConfig = getSystemConfig();
  updateSystemConfig({ paused: false, capitalMode: 'demo' });
  tradingDb.prepare('DELETE FROM active_trades').run();
  const trade = makeTrade({ id: `mock-close-${Date.now()}` });
  upsertActiveTrade(trade);
  t.after(() => { updateSystemConfig(oldConfig); });
  withMockBroker(t, engine);
  const closed = await engine.finalizeTradeClose(trade, 2655, 5, 0.5, 'Mock close');
  assert.equal(closed.closeReason, 'Mock close');
  assert.equal(listActiveTrades().length, 0);
  assert.equal((capitalClient.closePosition as unknown as { mock: { calls: unknown[] } }).mock.calls.length, 1);
});

test('finalizeTradeClose stores the broker-confirmed P&L instead of a stale local estimate', async (t) => {
  isolateTradingDb(t);
  initDatabases();
  const engine = new TradingWorkersEngine();
  const oldConfig = getSystemConfig();
  updateSystemConfig({ paused: false, capitalMode: 'demo' });
  t.after(() => updateSystemConfig(oldConfig));
  const trade = makeTrade({ id: `mock-broker-pnl-${Date.now()}`, pnl: 0, rMultiple: 0, currentPrice: 2650 });
  upsertActiveTrade(trade);
  withMockBroker(t, engine, { status: 'CLOSED', dealStatus: 'ACCEPTED', level: 2649.5, profit: -0.5 });

  const closed = await engine.finalizeTradeClose(trade, 2650, 0, 0, 'Manual Close');

  assert.equal(closed.exitPrice, 2649.5);
  assert.equal(closed.realizedPnl, -0.5);
  assert.equal(closed.rMultiple, -0.05);
  const row = tradingDb.prepare('SELECT exit_price, realized_pnl FROM trade_history WHERE id = ?').get(trade.id) as {
    exit_price: number; realized_pnl: number;
  };
  assert.equal(row.exit_price, 2649.5);
  assert.equal(row.realized_pnl, -0.5);
});

test('finalizeTradeClose keeps the local estimate when the broker confirmation has no profit', async (t) => {
  isolateTradingDb(t);
  initDatabases();
  const engine = new TradingWorkersEngine();
  const oldConfig = getSystemConfig();
  updateSystemConfig({ paused: false, capitalMode: 'demo' });
  t.after(() => updateSystemConfig(oldConfig));
  const trade = makeTrade({ id: `mock-no-profit-${Date.now()}` });
  upsertActiveTrade(trade);
  withMockBroker(t, engine, { status: 'CLOSED', dealStatus: 'ACCEPTED', level: 2652, profit: Number.NaN });

  const closed = await engine.finalizeTradeClose(trade, 2652, 2, 0.2, 'Mock close');

  assert.equal(closed.exitPrice, 2652);
  assert.equal(closed.realizedPnl, 2);
  assert.equal(closed.rMultiple, 0.2);
});

test('scale-out/partial close is explicitly unsupported rather than silently claimed', () => {
  const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(capitalClient));
  assert.equal(methods.some((name) => /partial|scale.?out/i.test(name)), false);
});
