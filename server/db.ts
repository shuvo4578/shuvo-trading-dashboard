import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import type {
  AccountSnapshot,
  ActiveChartIndicator,
  ActiveTrade,
  ClosedTrade,
  IndicatorKind,
  IndicatorPane,
  SystemConfig,
  TradePassport,
  WorkerThought,
} from '../shared/types.ts';
import { getEnvConfig } from './config.ts';

const DEFAULT_DATA_DIR = process.env.NODE_TEST_CONTEXT
  ? path.resolve(process.cwd(), '.test-runtime', 'data')
  : path.resolve(process.cwd(), 'data');
const DATA_DIR = path.resolve(process.env.TRADER_DATA_DIR || DEFAULT_DATA_DIR);
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

export const tradingDb = new DatabaseSync(path.join(DATA_DIR, 'trading.db'));
export const memoryDb = new DatabaseSync(path.join(DATA_DIR, 'memory.db'));

export function initDatabases(): void {
  tradingDb.exec('PRAGMA journal_mode = WAL;');
  tradingDb.exec('PRAGMA foreign_keys = ON;');

  tradingDb.exec(`
    CREATE TABLE IF NOT EXISTS active_trades (
      id TEXT PRIMARY KEY,
      deal_id TEXT NOT NULL,
      deal_reference TEXT NOT NULL,
      pair TEXT NOT NULL,
      direction TEXT NOT NULL,
      size REAL NOT NULL,
      entry_price REAL NOT NULL,
      current_price REAL NOT NULL,
      sl REAL NOT NULL,
      tp REAL NOT NULL,
      pnl REAL NOT NULL DEFAULT 0,
      pnl_points REAL NOT NULL DEFAULT 0,
      r_multiple REAL NOT NULL DEFAULT 0,
      spread_paid REAL NOT NULL DEFAULT 0,
      broker_mode TEXT NOT NULL,
      is_paper_sandbox INTEGER NOT NULL DEFAULT 1,
      timeframe TEXT NOT NULL,
      opened_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      passport_json TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'bot',
      risk_unknown INTEGER NOT NULL DEFAULT 0,
      UNIQUE (broker_mode, deal_id)
    );

    CREATE TABLE IF NOT EXISTS trade_history (
      id TEXT PRIMARY KEY,
      deal_id TEXT NOT NULL,
      pair TEXT NOT NULL,
      direction TEXT NOT NULL,
      size REAL NOT NULL,
      entry_price REAL NOT NULL,
      exit_price REAL NOT NULL,
      initial_sl REAL NOT NULL,
      initial_tp REAL NOT NULL,
      realized_pnl REAL NOT NULL,
      r_multiple REAL NOT NULL,
      close_reason TEXT NOT NULL,
      broker_mode TEXT NOT NULL,
      is_paper_sandbox INTEGER NOT NULL DEFAULT 1,
      timeframe TEXT NOT NULL,
      opened_at TEXT NOT NULL,
      closed_at TEXT NOT NULL,
      passport_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS account_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT NOT NULL,
      balance REAL NOT NULL,
      equity REAL NOT NULL,
      margin_used REAL NOT NULL,
      open_trades_count INTEGER NOT NULL,
      exposure_pct REAL NOT NULL,
      broker_mode TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS worker_thoughts (
      id TEXT PRIMARY KEY,
      worker TEXT NOT NULL,
      pair TEXT NOT NULL,
      mode TEXT NOT NULL,
      action TEXT NOT NULL,
      thought TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS system_settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS chart_indicators (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL,
      name TEXT NOT NULL,
      kind TEXT NOT NULL,
      pane TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      params_json TEXT NOT NULL DEFAULT '{}',
      color TEXT NOT NULL DEFAULT '#00f0ff',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  const activeTradeColumns = tradingDb.prepare('PRAGMA table_info(active_trades)').all() as Array<{ name: string }>;
  if (!activeTradeColumns.some((column) => column.name === 'source')) {
    tradingDb.exec("ALTER TABLE active_trades ADD COLUMN source TEXT NOT NULL DEFAULT 'bot'");
  }
  if (!activeTradeColumns.some((column) => column.name === 'risk_unknown')) {
    tradingDb.exec('ALTER TABLE active_trades ADD COLUMN risk_unknown INTEGER NOT NULL DEFAULT 0');
  }

  memoryDb.exec('PRAGMA journal_mode = WAL;');
  memoryDb.exec('PRAGMA foreign_keys = ON;');

  memoryDb.exec(`
    CREATE TABLE IF NOT EXISTS chat_sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS chat_messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      tool_trace_json TEXT,
      pending_approval_json TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (session_id) REFERENCES chat_sessions(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS lessons_learned (
      id TEXT PRIMARY KEY,
      pair TEXT NOT NULL,
      category TEXT NOT NULL,
      lesson TEXT NOT NULL,
      source TEXT NOT NULL,
      importance INTEGER NOT NULL DEFAULT 5,
      embedding_json TEXT,
      created_at TEXT NOT NULL
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS lessons_fts USING fts5(
      id UNINDEXED,
      pair,
      category,
      lesson
    );
  `);

  seedDefaultsIfEmpty();
}

function seedDefaultsIfEmpty(): void {
  const existingCfg = tradingDb.prepare('SELECT value_json FROM system_settings WHERE key = ?').get('config') as { value_json: string } | undefined;
  if (!existingCfg) {
    const envCfg = getEnvConfig();
    const defaultConfig: SystemConfig = {
      mode: 'intraday',
      capitalMode: envCfg.capitalMode,
      paused: false,
      theme: 'cyan_neon',
      maxConcurrentTrades: 4,
      maxRiskPercent: 2,
      managerRunIntervalMinutes: 5,
      selectedPair: 'XAUUSD',
      showSmcOverlay: true,
      showPluginOverlay: true,
    };
    tradingDb.prepare('INSERT INTO system_settings (key, value_json) VALUES (?, ?)').run('config', JSON.stringify(defaultConfig));
  }

  // Remove any legacy seeded dummy $10,000 snapshots if present
  tradingDb.prepare(`
    DELETE FROM account_snapshots
    WHERE balance IN (9880, 9955, 10080, 10145, 10095, 10210, 10340, 10290, 10425, 10510, 10480, 10620)
      AND equity = balance
      AND margin_used = 0
      AND open_trades_count = 0
      AND exposure_pct = 0
  `).run();

}

export function getSystemConfig(): SystemConfig {
  const row = tradingDb.prepare('SELECT value_json FROM system_settings WHERE key = ?').get('config') as { value_json: string } | undefined;
  if (!row) {
    throw new Error('System config missing from trading.db');
  }
  const stored = JSON.parse(row.value_json) as Partial<SystemConfig>;
  return {
    mode: stored.mode ?? 'intraday',
    capitalMode: stored.capitalMode ?? 'demo',
    paused: stored.paused ?? false,
    theme: stored.theme ?? 'cyan_neon',
    maxConcurrentTrades: stored.maxConcurrentTrades ?? 4,
    maxRiskPercent: stored.maxRiskPercent ?? 2,
    managerRunIntervalMinutes: stored.managerRunIntervalMinutes ?? 5,
    selectedPair: stored.selectedPair ?? 'XAUUSD',
    showSmcOverlay: stored.showSmcOverlay ?? true,
    showPluginOverlay: stored.showPluginOverlay ?? true,
  };
}

export function updateSystemConfig(patch: Partial<SystemConfig>): SystemConfig {
  const current = getSystemConfig();
  const next: SystemConfig = { ...current, ...patch };
  tradingDb.prepare('INSERT OR REPLACE INTO system_settings (key, value_json) VALUES (?, ?)').run('config', JSON.stringify(next));
  return next;
}

export function getSettingJson<T>(key: string, fallback: T): T {
  const row = tradingDb.prepare('SELECT value_json FROM system_settings WHERE key = ?').get(key) as { value_json: string } | undefined;
  if (!row) return fallback;
  try {
    return JSON.parse(row.value_json) as T;
  } catch {
    return fallback;
  }
}

export function setSettingJson<T>(key: string, value: T): void {
  tradingDb.prepare('INSERT OR REPLACE INTO system_settings (key, value_json) VALUES (?, ?)').run(key, JSON.stringify(value));
}

export function listActiveTrades(): ActiveTrade[] {
  const rows = tradingDb.prepare('SELECT * FROM active_trades ORDER BY opened_at DESC').all() as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    id: String(r.id),
    dealId: String(r.deal_id),
    dealReference: String(r.deal_reference),
    pair: String(r.pair) as ActiveTrade['pair'],
    direction: String(r.direction) as 'BUY' | 'SELL',
    size: Number(r.size),
    entryPrice: Number(r.entry_price),
    currentPrice: Number(r.current_price),
    sl: Number(r.sl),
    tp: Number(r.tp),
    pnl: Number(r.pnl),
    pnlPoints: Number(r.pnl_points),
    rMultiple: Number(r.r_multiple),
    spreadPaid: Number(r.spread_paid),
    brokerMode: String(r.broker_mode) as ActiveTrade['brokerMode'],
    timeframe: String(r.timeframe) as ActiveTrade['timeframe'],
    openedAt: String(r.opened_at),
    updatedAt: String(r.updated_at),
    source: String(r.source || 'bot') as ActiveTrade['source'],
    riskUnknown: Boolean(r.risk_unknown),
    passport: JSON.parse(String(r.passport_json)) as TradePassport,
  }));
}

export function upsertActiveTrade(trade: ActiveTrade): void {
  tradingDb.prepare(`
    INSERT OR REPLACE INTO active_trades (
      id, deal_id, deal_reference, pair, direction, size, entry_price, current_price,
      sl, tp, pnl, pnl_points, r_multiple, spread_paid, broker_mode, is_paper_sandbox,
      timeframe, opened_at, updated_at, passport_json, source, risk_unknown
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    trade.id,
    trade.dealId,
    trade.dealReference,
    trade.pair,
    trade.direction,
    trade.size,
    trade.entryPrice,
    trade.currentPrice,
    trade.sl,
    trade.tp,
    trade.pnl,
    trade.pnlPoints,
    trade.rMultiple,
    trade.spreadPaid,
    trade.brokerMode,
    0,
    trade.timeframe,
    trade.openedAt,
    trade.updatedAt,
    JSON.stringify(trade.passport),
    trade.source || trade.passport.source || 'bot',
    trade.riskUnknown || trade.passport.riskUnknown ? 1 : 0
  );
}

export function closeTradeInDb(trade: ActiveTrade, exitPrice: number, realizedPnl: number, rMultiple: number, closeReason: string): ClosedTrade {
  const closedAt = new Date().toISOString();
  const closed: ClosedTrade = {
    id: trade.id,
    dealId: trade.dealId,
    pair: trade.pair,
    direction: trade.direction,
    size: trade.size,
    entryPrice: trade.entryPrice,
    exitPrice,
    initialSL: trade.passport.initialSL,
    initialTP: trade.passport.initialTP,
    realizedPnl,
    rMultiple,
    closeReason,
    brokerMode: trade.brokerMode,
    timeframe: trade.timeframe,
    openedAt: trade.openedAt,
    closedAt,
    passportJson: JSON.stringify(trade.passport),
  };

  tradingDb.exec('BEGIN');
  try {
    tradingDb.prepare(`
      INSERT INTO trade_history (
        id, deal_id, pair, direction, size, entry_price, exit_price, initial_sl, initial_tp,
        realized_pnl, r_multiple, close_reason, broker_mode, is_paper_sandbox,
        timeframe, opened_at, closed_at, passport_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      closed.id,
      closed.dealId,
      closed.pair,
      closed.direction,
      closed.size,
      closed.entryPrice,
      closed.exitPrice,
      closed.initialSL,
      closed.initialTP,
      closed.realizedPnl,
      closed.rMultiple,
      closed.closeReason,
      closed.brokerMode,
      0,
      closed.timeframe,
      closed.openedAt,
      closed.closedAt,
      closed.passportJson
    );

    tradingDb.prepare('DELETE FROM active_trades WHERE id = ?').run(trade.id);
    tradingDb.exec('COMMIT');
  } catch (error) {
    tradingDb.exec('ROLLBACK');
    throw error;
  }
  return closed;
}

export function listTradeHistory(limit = 100): ClosedTrade[] {
  const rows = tradingDb.prepare('SELECT * FROM trade_history ORDER BY closed_at DESC LIMIT ?').all(limit) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    id: String(r.id),
    dealId: String(r.deal_id),
    pair: String(r.pair) as ClosedTrade['pair'],
    direction: String(r.direction) as 'BUY' | 'SELL',
    size: Number(r.size),
    entryPrice: Number(r.entry_price),
    exitPrice: Number(r.exit_price),
    initialSL: Number(r.initial_sl),
    initialTP: Number(r.initial_tp),
    realizedPnl: Number(r.realized_pnl),
    rMultiple: Number(r.r_multiple),
    closeReason: String(r.close_reason),
    brokerMode: String(r.broker_mode) as ClosedTrade['brokerMode'],
    timeframe: String(r.timeframe) as ClosedTrade['timeframe'],
    openedAt: String(r.opened_at),
    closedAt: String(r.closed_at),
    passportJson: String(r.passport_json),
  }));
}

export function recordAccountSnapshot(snap: Omit<AccountSnapshot, 'id'>): void {
  tradingDb.prepare(`
    INSERT INTO account_snapshots (timestamp, balance, equity, margin_used, open_trades_count, exposure_pct, broker_mode)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(snap.timestamp, snap.balance, snap.equity, snap.marginUsed, snap.openTradesCount, snap.exposurePct, snap.brokerMode);
}

export function listAccountSnapshots(sinceIso?: string): AccountSnapshot[] {
  const rows = sinceIso
    ? (tradingDb.prepare('SELECT * FROM account_snapshots WHERE timestamp >= ? ORDER BY timestamp ASC').all(sinceIso) as Array<Record<string, unknown>>)
    : (tradingDb.prepare('SELECT * FROM account_snapshots ORDER BY timestamp ASC LIMIT 500').all() as Array<Record<string, unknown>>);

  return rows.map((r) => ({
    id: Number(r.id),
    timestamp: String(r.timestamp),
    balance: Number(r.balance),
    equity: Number(r.equity),
    marginUsed: Number(r.margin_used),
    openTradesCount: Number(r.open_trades_count),
    exposurePct: Number(r.exposure_pct),
    brokerMode: String(r.broker_mode) as AccountSnapshot['brokerMode'],
  }));
}

export function recordWorkerThought(thought: WorkerThought): void {
  tradingDb.prepare(`
    INSERT INTO worker_thoughts (id, worker, pair, mode, action, thought, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(thought.id, thought.worker, thought.pair, thought.mode, thought.action, thought.thought, thought.createdAt);
}

export function listWorkerThoughts(limit = 50): WorkerThought[] {
  const rows = tradingDb.prepare('SELECT * FROM worker_thoughts ORDER BY created_at DESC LIMIT ?').all(limit) as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    id: String(r.id),
    worker: String(r.worker) as WorkerThought['worker'],
    pair: String(r.pair),
    mode: String(r.mode) as WorkerThought['mode'],
    action: String(r.action),
    thought: String(r.thought),
    createdAt: String(r.created_at),
  }));
}

export function listChartIndicators(): ActiveChartIndicator[] {
  const rows = tradingDb
    .prepare('SELECT * FROM chart_indicators ORDER BY created_at ASC')
    .all() as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    id: String(r.id),
    slug: String(r.slug),
    name: String(r.name),
    kind: (String(r.kind) === 'strategy' ? 'strategy' : 'indicator') as IndicatorKind,
    pane: (String(r.pane) === 'sub' ? 'sub' : 'main') as IndicatorPane,
    enabled: Boolean(r.enabled),
    params: JSON.parse(String(r.params_json || '{}')) as Record<string, number | string | boolean>,
    color: String(r.color || '#00f0ff'),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  }));
}

export function addChartIndicator(input: {
  slug: string;
  name: string;
  kind: IndicatorKind;
  pane: IndicatorPane;
  params?: Record<string, number | string | boolean>;
  color?: string;
  enabled?: boolean;
}): ActiveChartIndicator {
  const now = new Date().toISOString();
  const item: ActiveChartIndicator = {
    id: `cind_${crypto.randomBytes(5).toString('hex')}`,
    slug: input.slug,
    name: input.name,
    kind: input.kind,
    pane: input.pane,
    enabled: input.enabled !== false,
    params: input.params || {},
    color: input.color || '#00f0ff',
    createdAt: now,
    updatedAt: now,
  };
  tradingDb
    .prepare(
      `INSERT INTO chart_indicators (id, slug, name, kind, pane, enabled, params_json, color, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      item.id,
      item.slug,
      item.name,
      item.kind,
      item.pane,
      item.enabled ? 1 : 0,
      JSON.stringify(item.params),
      item.color,
      item.createdAt,
      item.updatedAt
    );
  return item;
}

export function updateChartIndicator(
  id: string,
  patch: Partial<{
    name: string;
    enabled: boolean;
    params: Record<string, number | string | boolean>;
    color: string;
  }>
): ActiveChartIndicator | null {
  const existing = listChartIndicators().find((c) => c.id === id);
  if (!existing) return null;
  const next: ActiveChartIndicator = {
    ...existing,
    name: patch.name ?? existing.name,
    enabled: patch.enabled ?? existing.enabled,
    params: patch.params ? { ...existing.params, ...patch.params } : existing.params,
    color: patch.color ?? existing.color,
    updatedAt: new Date().toISOString(),
  };
  tradingDb
    .prepare(
      `UPDATE chart_indicators
       SET name = ?, enabled = ?, params_json = ?, color = ?, updated_at = ?
       WHERE id = ?`
    )
    .run(next.name, next.enabled ? 1 : 0, JSON.stringify(next.params), next.color, next.updatedAt, next.id);
  return next;
}

export function removeChartIndicator(id: string): boolean {
  const res = tradingDb.prepare('DELETE FROM chart_indicators WHERE id = ?').run(id);
  return Number(res.changes || 0) > 0;
}

export function removeChartIndicatorsBySlug(slug: string): number {
  const res = tradingDb.prepare('DELETE FROM chart_indicators WHERE slug = ?').run(slug);
  return Number(res.changes || 0);
}

