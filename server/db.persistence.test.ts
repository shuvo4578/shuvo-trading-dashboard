import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { closeTradeInDb, initDatabases, tradingDb, upsertActiveTrade, listActiveTrades } from './db.ts';
import { memoryAgent } from './agents/memoryAgent.ts';
import { memoryDb } from './db.ts';
import type { ActiveTrade, TradePassport } from '../shared/types.ts';
import { setOpenAIClientTestOverrides } from './llm/openaiClient.ts';

initDatabases();

function makeTrade(id: string): ActiveTrade {
  const passport: TradePassport = {
    tradeId: id, pair: 'XAUUSD', direction: 'BUY', mode: 'intraday', mainTimeframe: '15m',
    htfBias: 'bullish', entryReasoning: 'test', smcConfluence: [], candlePsychologyReason: 'test',
    plannedBreakEvenAtR: 1, plannedTrailingRule: 'test', plannedScaleOutAtR: 2,
    invalidationCondition: 'test', initialSL: 90, initialTP: 110, createdAt: new Date().toISOString(),
  };
  return {
    id, dealId: `deal-${id}`, dealReference: `ref-${id}`, pair: 'XAUUSD', direction: 'BUY', size: 1,
    entryPrice: 100, currentPrice: 101, sl: 90, tp: 110, pnl: 1, pnlPoints: 1, rMultiple: 0.1,
    spreadPaid: 0, brokerMode: 'demo', timeframe: '15m', openedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(), passport,
  };
}

test('failed trade close leaves the active trade intact', () => {
  const id = `persistence-close-${crypto.randomUUID()}`;
  const trade = makeTrade(id);
  upsertActiveTrade(trade);
  tradingDb.prepare(`INSERT INTO trade_history (
    id, deal_id, pair, direction, size, entry_price, exit_price, initial_sl, initial_tp, realized_pnl,
    r_multiple, close_reason, broker_mode, is_paper_sandbox, timeframe, opened_at, closed_at, passport_json
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id, `existing-${id}`, 'XAUUSD', 'BUY', 1, 100, 100, 90, 110, 0, 0, 'existing', 'demo', 0,
    '15m', trade.openedAt, new Date().toISOString(), JSON.stringify(trade.passport),
  );

  try {
    assert.throws(() => closeTradeInDb(trade, 101, 1, 0.1, 'test'));
    assert.ok(listActiveTrades().some((item) => item.id === id));
    assert.equal(tradingDb.prepare('SELECT deal_id FROM trade_history WHERE id = ?').get(id)?.deal_id, `existing-${id}`);
  } finally {
    tradingDb.prepare('DELETE FROM active_trades WHERE id = ?').run(id);
    tradingDb.prepare('DELETE FROM trade_history WHERE id = ?').run(id);
  }
});

test('failed lesson write leaves no partial lesson row', async () => {
  const marker = `persistence-lesson-${crypto.randomUUID()}`;
  const restore = setOpenAIClientTestOverrides({ isConfigured: (role) => role === 'embedding' });
  try {
    memoryDb.exec(`CREATE TRIGGER persistence_test_lesson_failure BEFORE INSERT ON lessons_learned
      WHEN NEW.lesson = '${marker}' BEGIN SELECT RAISE(ABORT, 'test lesson failure'); END`);
    await assert.rejects(memoryAgent.addLesson({
      pair: 'XAUUSD', category: 'test', lesson: marker, source: 'user',
    }), /test lesson failure/);
    assert.equal(memoryDb.prepare('SELECT COUNT(*) AS count FROM lessons_learned WHERE lesson = ?').get(marker)?.count, 0);
  } finally {
    memoryDb.exec('DROP TRIGGER persistence_test_lesson_failure');
    restore();
  }
});
