import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import {
  ASSETS_24,
  MODE_SPECS,
  type AssetPair,
  type TimeframeLabel,
} from './shared/types.ts';
import { executeApprovedAction, resolvePendingApproval, handleAssistantChat, onAssistantConfigChanged } from './server/agents/systemAssistant.ts';
import { isValidCandle, parseCandleQuery, parseConfigPatch } from './server/apiValidation.ts';
import { memoryAgent } from './server/agents/memoryAgent.ts';
import { getEnvConfig, getPublicEnvStatus, loadEnvFromDisk } from './server/config.ts';
import {
  addChartIndicator,
  getSystemConfig,
  initDatabases,
  listAccountSnapshots,
  listActiveTrades,
  listChartIndicators,
  listTradeHistory,
  listWorkerThoughts,
  removeChartIndicator,
  removeChartIndicatorsBySlug,
  updateChartIndicator,
  updateSystemConfig,
} from './server/db.ts';
import { capitalClient, roundPriceToMarketRules } from './server/engine/capitalClient.ts';
import { analyzeSMC } from './server/engine/smcEngine.ts';
import { indicatorManager } from './server/indicators/indicatorManager.ts';
import { readLogTail, writeLog, type LogName } from './server/logger.ts';
import { pluginManager } from './server/plugins/pluginManager.ts';
import { skillManager } from './server/skills/skillManager.ts';
import { tradingWorkers } from './server/workers/tradingWorkers.ts';

async function bootstrap() {
  initDatabases();
  await pluginManager.discoverAndLoadAll();

  const app = express();
  app.use(express.json({ limit: '2mb' }));

  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (request, socket, head) => {
    const pathname = new URL(request.url || '/', 'http://localhost').pathname;
    if (pathname === '/ws') {
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request);
      });
    }
  });

  function broadcastWs(event: string, data: unknown) {
    const payload = JSON.stringify({ event, data });
    wss.clients.forEach((client) => {
      if (client.readyState === WebSocket.OPEN) {
        client.send(payload);
      }
    });
  }

  capitalClient.onTick((tick) => {
    broadcastWs('tick', tick);
  });

  tradingWorkers.onStatusChange((status, detail) => {
    broadcastWs('worker_status', { status, detail });
  });

  tradingWorkers.onWorkerStatusesChange((workerStatuses) => {
    broadcastWs('worker_runs', workerStatuses);
  });

  tradingWorkers.onTradesChanged(() => {
    broadcastWs('trades_updated', {
      activeTrades: listActiveTrades(),
    });
  });

  onAssistantConfigChanged((updatedCfg) => {
    broadcastWs('config_updated', updatedCfg);
    broadcastWs('worker_status', { status: tradingWorkers.getStatus() });
  });

  wss.on('connection', (ws) => {
    const cfg = getSystemConfig();
    ws.send(
      JSON.stringify({
        event: 'init',
        data: {
          config: cfg,
          workerStatus: tradingWorkers.getStatus(),
          workerStatuses: tradingWorkers.getWorkerStatuses(),
          activeTrades: listActiveTrades(),
          activeIndicators: listChartIndicators(),
          tick: capitalClient.getLiveTick(cfg.selectedPair),
        },
      })
    );
  });

  // Start background workers, continuous Memory Agent sync, & Capital.com WS if configured
  tradingWorkers.startSchedulers();
  setTimeout(() => {
    memoryAgent.syncFromSystemSources().catch(() => {});
  }, 15_000).unref();
  setInterval(() => {
    memoryAgent.syncFromSystemSources().catch(() => {});
  }, 180_000).unref();

  const initialCfg = getSystemConfig();
  if (capitalClient.isBrokerConfigured(initialCfg.capitalMode)) {
    capitalClient.startStreaming(initialCfg.capitalMode, [...ASSETS_24]).catch((err) => {
      writeLog('system', 'WARN', 'Initial Capital.com WS stream connect skipped', { error: (err as Error).message });
    });
  }

  // ===== REST API ROUTES =====

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, workerStatus: tradingWorkers.getStatus(), env: getPublicEnvStatus() });
  });

  app.get('/api/state', async (_req, res) => {
    const cfg = getSystemConfig();
    const account = await capitalClient.getAccountSummary(cfg.capitalMode);
    res.json({
      config: cfg,
      workerStatus: tradingWorkers.getStatus(),
      workerStatuses: tradingWorkers.getWorkerStatuses(),
      envStatus: getPublicEnvStatus(),
      account,
      activeTrades: listActiveTrades(),
      pairs: ASSETS_24,
      modes: MODE_SPECS,
    });
  });

  app.patch('/api/config', async (req, res) => {
    const { patch, error } = parseConfigPatch(req.body);
    if (error) {
      res.status(400).json({ error });
      return;
    }

    const updated = updateSystemConfig(patch);
    if (patch.capitalMode && capitalClient.isBrokerConfigured(updated.capitalMode)) {
      capitalClient.startStreaming(updated.capitalMode, [...ASSETS_24]).catch((err) => {
        writeLog('system', 'WARN', 'Capital.com WS reconnect skipped on mode switch', { error: (err as Error).message });
      });
    }
    broadcastWs('config_updated', updated);
    broadcastWs('worker_status', { status: tradingWorkers.getStatus() });
    res.json({ config: updated, workerStatus: tradingWorkers.getStatus() });
  });

  app.post('/api/env/reload', (_req, res) => {
    loadEnvFromDisk();
    const cfg = getSystemConfig();
    if (capitalClient.isBrokerConfigured(cfg.capitalMode)) {
      capitalClient.startStreaming(cfg.capitalMode, [...ASSETS_24]).catch((err) => {
        writeLog('system', 'WARN', 'Capital.com WS connect skipped on env reload', { error: (err as Error).message });
      });
    }
    res.json({ envStatus: getPublicEnvStatus() });
  });

  app.get('/api/candles', async (req, res) => {
    try {
      const cfg = getSystemConfig();
      const pair = (String(req.query.pair || cfg.selectedPair) as AssetPair);
      const safePair = ASSETS_24.includes(pair) ? pair : cfg.selectedPair;
      const modeSpec = MODE_SPECS[cfg.mode];
      const parsedQuery = parseCandleQuery({
        timeframe: req.query.tf || modeSpec.mainTf,
        count: req.query.count,
        before: req.query.before,
      });
      if (parsedQuery.error || !parsedQuery.timeframe || parsedQuery.count === undefined) {
        res.status(400).json({ error: parsedQuery.error || 'Invalid candle query.' });
        return;
      }
      const tf = parsedQuery.timeframe;
      const count = parsedQuery.count;
      const beforeSec = parsedQuery.before;

      const { candles, source, error } = await capitalClient.getCandles(cfg.capitalMode, safePair, tf, count, beforeSec);
      if (beforeSec) {
        res.json({
          pair: safePair,
          timeframe: tf,
          source,
          error,
          candles,
          hasMore: candles.length > 0,
        });
        return;
      }

      const smc = analyzeSMC(candles, tf);
      const lastClose = candles[candles.length - 1]?.close || 0;
      const pluginOverlays = await pluginManager.getChartOverlays(safePair, lastClose);
      const tick = capitalClient.getLiveTick(safePair);

      res.json({
        pair: safePair,
        timeframe: tf,
        source,
        error,
        candles,
        hasMore: candles.length > 0,
        smc,
        pluginOverlays,
        tick,
      });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // ===== Trades & Execution =====
  app.get('/api/trades/active', (_req, res) => {
    res.json({ trades: listActiveTrades() });
  });

  app.post('/api/trades/open', async (req, res) => {
    try {
      const { pair, direction, sl, tp, entryReasoning } = req.body as {
        pair: AssetPair;
        direction: 'BUY' | 'SELL';
        sl?: number;
        tp?: number;
        entryReasoning?: string;
      };
      const cfg = getSystemConfig();
      const safePair = ASSETS_24.includes(pair) ? pair : cfg.selectedPair;
      const tick = capitalClient.getLiveTick(safePair) || (await capitalClient.fetchLiveTick(cfg.capitalMode, safePair));
      if (!tick) {
        res.status(400).json({
          error: `Live Capital.com quote for ${safePair} is unavailable. Check broker credentials or connection.`,
        });
        return;
      }

      const rules = await capitalClient.getResolvedMarketRules(cfg.capitalMode, safePair);
      const spec = capitalClient.getPairSpec(safePair);
      const entry = direction === 'BUY' ? tick.ask : tick.bid;
      const defaultSL = direction === 'BUY' ? entry - spec.step * 2.5 : entry + spec.step * 2.5;
      const defaultTP = direction === 'BUY' ? entry + spec.step * 5 : entry - spec.step * 5;

      const result = await tradingWorkers.executeNewTrade({
        pair: safePair,
        direction,
        sl: roundPriceToMarketRules(sl ?? defaultSL, rules.decimals, rules.minStepDistance),
        tp: roundPriceToMarketRules(tp ?? defaultTP, rules.decimals, rules.minStepDistance),
        entryReasoning: entryReasoning || 'Quick execution from Chart terminal',
        smcConfluence: ['Manual/Test Chart Trigger'],
        candlePsychologyReason: 'Live bid/ask execution',
      });

      if (!result.opened) {
        res.status(400).json({ error: result.reason });
        return;
      }
      res.json({ trade: result.trade });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.put('/api/trades/:id', async (req, res) => {
    try {
      const trade = listActiveTrades().find((t) => t.id === req.params.id);
      if (!trade) {
        res.status(404).json({ error: 'Active trade not found' });
        return;
      }
      const { sl, tp, reason } = req.body as { sl?: number; tp?: number; reason?: string };
      const updated = await tradingWorkers.modifyTradeSLTP(
        trade,
        sl ?? trade.sl,
        tp ?? trade.tp,
        reason || 'Chart adjustment'
      );
      res.json({ trade: updated });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.delete('/api/trades/:id', async (req, res) => {
    try {
      const trade = listActiveTrades().find((t) => t.id === req.params.id);
      if (!trade) {
        res.status(404).json({ error: 'Active trade not found' });
        return;
      }
      // The broker close confirmation supplies the authoritative fill and P&L; this is only a fallback estimate.
      const tick = capitalClient.getLiveTick(trade.pair)
        || (await capitalClient.fetchLiveTick(trade.brokerMode, trade.pair));
      const exitPrice = tick ? (trade.direction === 'BUY' ? tick.bid : tick.ask) : trade.currentPrice;
      const estimate = await tradingWorkers.estimateTradePnl(trade, exitPrice);
      const closed = await tradingWorkers.finalizeTradeClose(
        trade,
        exitPrice,
        estimate.pnl,
        estimate.rMultiple,
        'Manual Close'
      );
      res.json({ closed });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // ===== Workers Trigger & Thoughts & Logs =====
  app.post('/api/workers/trigger-entry', async (_req, res) => {
    const out = await tradingWorkers.runEntryCycle('manual_override');
    res.json(out);
  });

  app.post('/api/workers/trigger-manager', async (_req, res) => {
    const out = await tradingWorkers.runManagerCycle('manual');
    res.json(out);
  });

  async function buildDashboardPayload(range = '24h') {
    const now = Date.now();
    const rangeMap: Record<string, number> = {
      '1h': 3600 * 1000,
      '24h': 24 * 3600 * 1000,
      '1w': 7 * 24 * 3600 * 1000,
      '1m': 30 * 24 * 3600 * 1000,
      '1y': 365 * 24 * 3600 * 1000,
    };
    const cutoff = new Date(now - (rangeMap[range] ?? rangeMap['24h'])).toISOString();
    const cfg = getSystemConfig();
    const account = await capitalClient.getAccountSummary(cfg.capitalMode);
    const activeTrades = listActiveTrades();
    const history = listTradeHistory(200);
    const filteredHistory = history.filter((trade) => trade.closedAt >= cutoff);
    const snapshots = listAccountSnapshots(cutoff);
    const wins = filteredHistory.filter((trade) => trade.realizedPnl > 0).length;
    const totalClosed = filteredHistory.length;
    const realizedPnl = filteredHistory.reduce((sum, trade) => sum + trade.realizedPnl, 0);
    const unrealizedPnl = activeTrades.reduce((sum, trade) => sum + trade.pnl, 0);
    const winRate = totalClosed > 0 ? Math.round((wins / totalClosed) * 1000) / 10 : 0;

    let peak = 0;
    let maxDrawdown = 0;
    for (const snapshot of snapshots) {
      if (snapshot.equity > peak) peak = snapshot.equity;
      const drawdown = peak > 0 ? ((peak - snapshot.equity) / peak) * 100 : 0;
      if (drawdown > maxDrawdown) maxDrawdown = drawdown;
    }

    return {
      range,
      config: cfg,
      workerStatus: tradingWorkers.getStatus(),
      workerStatuses: tradingWorkers.getWorkerStatuses(),
      account,
      metrics: {
        openCount: activeTrades.length,
        closedCount: totalClosed,
        realizedPnl: Number(realizedPnl.toFixed(2)),
        unrealizedPnl: Number(unrealizedPnl.toFixed(2)),
        totalPnl: Number((realizedPnl + unrealizedPnl).toFixed(2)),
        winRate,
        maxDrawdownPct: Number(maxDrawdown.toFixed(2)),
      },
      activeTrades,
      history: filteredHistory.slice(0, 50),
      snapshots,
      thoughts: listWorkerThoughts(20),
    };
  }

  app.get('/api/dashboard', async (req, res) => {
    const range = String(req.query.range || '24h');
    res.json(await buildDashboardPayload(range));
  });

  app.get('/api/logs/:name', (req, res) => {
    const name = req.params.name as LogName;
    if (!['entry_worker', 'manager_worker', 'system'].includes(name)) {
      res.status(400).json({ error: 'Invalid log name' });
      return;
    }
    res.json({ name, lines: readLogTail(name, Number(req.query.lines || 80)) });
  });

  // ===== Hermes Skills & Plugins =====
  app.get('/api/skills', (_req, res) => {
    res.json({ skills: skillManager.listSkills() });
  });

  app.post('/api/skills', (req, res) => {
    try {
      const { slug, category, name, description, applies_to, body, tags } = req.body;
      const skill = skillManager.createSkill({
        slug,
        category: category || 'custom',
        frontmatter: {
          name,
          description,
          version: '1.0.0',
          applies_to: applies_to || ['entry_worker'],
          enabled: true,
          tags: tags || [],
        },
        body,
      });
      res.json({ skill });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/skills/:slug/patch', (req, res) => {
    try {
      const { old_string, new_string } = req.body as { old_string: string; new_string: string };
      const skill = skillManager.patchSkill(req.params.slug, old_string, new_string);
      res.json({ skill });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.patch('/api/skills/:slug/toggle', (req, res) => {
    try {
      const { enabled } = req.body as { enabled: boolean };
      const skill = skillManager.setSkillEnabled(req.params.slug, Boolean(enabled));
      res.json({ skill });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.delete('/api/skills/:slug', (req, res) => {
    try {
      skillManager.deleteSkill(req.params.slug);
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.get('/api/plugins', (_req, res) => {
    res.json({ plugins: pluginManager.listPlugins() });
  });

  app.get('/api/plugins/:slug/source', (req, res) => {
    try {
      res.json(pluginManager.getPluginSource(req.params.slug));
    } catch (err) {
      res.status(404).json({ error: (err as Error).message });
    }
  });

  app.post('/api/plugins', async (req, res) => {
    try {
      const { slug, name, description, provides_hooks, provides_tools, permissions, code } = req.body;
      pluginManager.createPlugin({
        slug,
        manifest: {
          name,
          version: '1.0.0',
          description,
          author: 'User / Builder',
          kind: 'hybrid',
          entry: 'index.mjs',
          enabled: true,
          provides_hooks: provides_hooks || [],
          provides_tools: provides_tools || [],
          permissions: permissions || ['read_market'],
        },
        code,
      });
      const loaded = await pluginManager.loadPlugin(slug);
      res.json({ plugin: loaded });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.patch('/api/plugins/:slug/toggle', async (req, res) => {
    try {
      const { enabled } = req.body as { enabled: boolean };
      const plugin = await pluginManager.setPluginEnabled(req.params.slug, Boolean(enabled));
      res.json({ plugin });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.delete('/api/plugins/:slug', async (req, res) => {
    try {
      await pluginManager.deletePlugin(req.params.slug);
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  // ===== TradingView-Style Indicators & Strategies Library =====
  app.get('/api/indicators', (_req, res) => {
    res.json({
      library: indicatorManager.listIndicators(),
      active: listChartIndicators(),
    });
  });

  app.post('/api/indicators/library', async (req, res) => {
    try {
      const { slug, name, description, kind, pane, color, paramsSchema, defaultParams, code } = req.body;
      const created = await indicatorManager.createIndicator({
        slug,
        name,
        description,
        kind,
        pane,
        color,
        paramsSchema,
        defaultParams,
        code,
      });
      broadcastWs('indicators_updated', { active: listChartIndicators() });
      res.json({ indicator: created });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.patch('/api/indicators/library/:slug', async (req, res) => {
    try {
      const updated = await indicatorManager.updateIndicator(req.params.slug, req.body || {});
      broadcastWs('indicators_updated', { active: listChartIndicators() });
      res.json({ indicator: updated });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.delete('/api/indicators/library/:slug', (req, res) => {
    try {
      const slug = req.params.slug;
      removeChartIndicatorsBySlug(slug);
      indicatorManager.deleteIndicator(slug);
      const active = listChartIndicators();
      broadcastWs('indicators_updated', { active });
      res.json({ ok: true, active });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/indicators/active', (req, res) => {
    try {
      const { slug, params, color } = req.body as {
        slug: string;
        params?: Record<string, number | string | boolean>;
        color?: string;
      };
      const info = indicatorManager.getIndicator(slug);
      if (!info) {
        res.status(404).json({ error: `Indicator "${slug}" not found in library.` });
        return;
      }
      const added = addChartIndicator({
        slug: info.slug,
        name: info.manifest.name,
        kind: info.manifest.kind,
        pane: info.manifest.pane,
        params: { ...info.manifest.defaultParams, ...(params || {}) },
        color: color || info.manifest.color,
      });
      const active = listChartIndicators();
      broadcastWs('indicators_updated', { active });
      res.json({ item: added, active });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.patch('/api/indicators/active/:id', (req, res) => {
    try {
      const updated = updateChartIndicator(req.params.id, req.body || {});
      if (!updated) {
        res.status(404).json({ error: 'Active chart indicator not found.' });
        return;
      }
      const active = listChartIndicators();
      broadcastWs('indicators_updated', { active });
      res.json({ item: updated, active });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.delete('/api/indicators/active/:id', (req, res) => {
    try {
      const removed = removeChartIndicator(req.params.id);
      if (!removed) {
        res.status(404).json({ error: 'Active chart indicator not found.' });
        return;
      }
      const active = listChartIndicators();
      broadcastWs('indicators_updated', { active });
      res.json({ ok: true, active });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post('/api/indicators/evaluate', async (req, res) => {
    try {
      const body = req.body as {
        candles?: Array<{ time: number; open: number; high: number; low: number; close: number; volume: number }>;
        pair?: AssetPair;
        tf?: TimeframeLabel;
      };
      if (body.candles !== undefined && !Array.isArray(body.candles)) {
        res.status(400).json({ error: 'candles must be an array.' });
        return;
      }
      let candles = body.candles ?? [];
      if (candles.length > 2000) {
        res.status(400).json({ error: 'candles cannot contain more than 2000 items.' });
        return;
      }
      if (!candles.every(isValidCandle)) {
        res.status(400).json({ error: 'candles contain an invalid OHLCV item.' });
        return;
      }
      const active = listChartIndicators();
      if (candles.length === 0) {
        const cfg = getSystemConfig();
        const safePair = body.pair && ASSETS_24.includes(body.pair) ? body.pair : cfg.selectedPair;
        const safeTf = body.tf || MODE_SPECS[cfg.mode].mainTf;
        const fetched = await capitalClient.getCandles(cfg.capitalMode, safePair, safeTf, 300);
        candles = fetched.candles;
      }
      const results = await indicatorManager.evaluateActiveList(active, candles);
      res.json({ active, results });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // ===== Shared Memory & Chat Sessions =====
  app.get('/api/memory/lessons', (_req, res) => {
    res.json({ lessons: memoryAgent.listLessons(50) });
  });

  app.post('/api/memory/lessons', async (req, res) => {
    const { pair, category, lesson, importance } = req.body;
    const item = await memoryAgent.addLesson({
      pair: pair || 'ALL',
      category: category || 'user_rule',
      lesson,
      source: 'user',
      importance: importance ?? 8,
    });
    res.json({ lesson: item });
  });

  app.get('/api/chat/sessions', (_req, res) => {
    let sessions = memoryAgent.listSessions();
    if (sessions.length === 0) {
      const first = memoryAgent.createSession('Session 01');
      sessions = [first];
    }
    res.json({ sessions });
  });

  app.post('/api/chat/sessions', (req, res) => {
    const { title } = req.body as { title?: string };
    const session = memoryAgent.createSession(title || `Session ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`);
    res.json({ session });
  });

  app.delete('/api/chat/sessions/:id', (req, res) => {
    memoryAgent.deleteSession(req.params.id);
    res.json({ ok: true });
  });

  app.get('/api/chat/sessions/:id/messages', (req, res) => {
    res.json({ messages: memoryAgent.getMessages(req.params.id) });
  });

  app.post('/api/chat/sessions/:id/messages', async (req, res) => {
    try {
      const { content } = req.body as { content: string };
      if (!content || !content.trim()) {
        res.status(400).json({ error: 'Empty message' });
        return;
      }
      const reply = await handleAssistantChat(req.params.id, content.trim());
      res.json({ message: reply });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  app.post('/api/chat/approve', async (req, res) => {
    try {
      const { sessionId, approval, decision } = req.body as {
        sessionId: string;
        approval: {
          id: string;
          toolName: string;
          title: string;
          summary: string;
          preview: string;
          args: Record<string, unknown>;
          status: 'pending';
        };
        decision: 'approve' | 'reject';
      };

      if (decision !== 'approve' && decision !== 'reject') {
        res.status(400).json({ error: 'Invalid approval decision' });
        return;
      }
      if (!sessionId || !approval?.id) {
        res.status(400).json({ error: 'Missing session or approval ID' });
        return;
      }
      const storedApproval = resolvePendingApproval(sessionId, approval);
      if (!storedApproval || storedApproval.status !== 'pending') {
        res.status(409).json({ error: 'Approval is not pending for this session' });
        return;
      }

      if (decision === 'reject') {
        const rejected = { ...storedApproval, status: 'rejected' as const, resultMessage: 'Rejected by user.' };
        memoryAgent.updateMessageApproval(approval.id, rejected);
        memoryAgent.appendMessage({
          sessionId,
          role: 'assistant',
          content: `অনুরোধ (${approval.title}) বাতিল করা হয়েছে। কোনো পরিবর্তন করা হয়নি।`,
        });
        res.json({ approval: rejected });
        return;
      }

      const executed = await executeApprovedAction(storedApproval);
      if (executed.status === 'executed' && storedApproval.toolName.startsWith('indicator_')) {
        broadcastWs('indicators_updated', { active: listChartIndicators() });
      }
      memoryAgent.appendMessage({
        sessionId,
        role: 'assistant',
        content:
          executed.status === 'executed'
            ? `অনুমোদিত কাজ সম্পন্ন হয়েছে: ${executed.resultMessage}`
            : `কাজটি ব্যর্থ হয়েছে: ${executed.resultMessage}`,
      });
      res.json({ approval: executed });
    } catch (err) {
      res.status(500).json({ error: (err as Error).message });
    }
  });

  // ===== Vite / Static Middleware =====
  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        allowedHosts: true,
        ws: { server, path: '/vite-hmr' },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const port = getEnvConfig().port || 3000;
  server.listen(port, '0.0.0.0', () => {
    writeLog('system', 'INFO', `Arohi Autonomous Trading Server running on http://0.0.0.0:${port}`);
    console.log(`Arohi Autonomous Trading Server running on http://0.0.0.0:${port}`);
  });
}

bootstrap().catch((err) => {
  console.error('Fatal server bootstrap error:', err);
  process.exit(1);
});
