import crypto from 'node:crypto';
import {
  ASSETS_24,
  MODE_SPECS,
  TF_SECONDS,
  type ActiveTrade,
  type AgentStatus,
  type AssetPair,
  type Candle,
  type ClosedTrade,
  type SystemConfig,
  type TimeframeLabel,
  type TradeEntryContext,
  type TradePassport,
  type TradingMode,
  type WorkerId,
  type WorkerRunStatus,
  type WorkerStatuses,
} from '../../shared/types.ts';
import { memoryAgent } from '../agents/memoryAgent.ts';
import {
  closeTradeInDb,
  getSystemConfig,
  listActiveTrades,
  recordAccountSnapshot,
  recordWorkerThought,
  upsertActiveTrade,
} from '../db.ts';
import { writeLog } from '../logger.ts';
import {
  callOpenAIChat,
  callOpenAIJsonContent,
  isEndpointConfigured,
  parseOpenAIJsonContent,
  type OpenAIChatMessage,
  type OpenAIToolDef,
} from '../llm/openaiClient.ts';
import { pluginManager } from '../plugins/pluginManager.ts';
import { skillManager } from '../skills/skillManager.ts';
import {
  capitalClient,
  fromCapitalEpic,
  getMinStopDistancePoints,
  roundPriceToMarketRules,
  type ResolvedMarketRules,
} from '../engine/capitalClient.ts';
import { analyzeCandlePsychology } from '../engine/candlePsychology.ts';
import { evaluateHardRiskGate } from '../engine/riskGate.ts';
import {
  analyzeSMC,
  checkCounterStructure,
  computeCurrencyStrengthMatrix,
  computeInstitutionalLevels,
} from '../engine/smcEngine.ts';
import {
  packCandles,
  packCounterStructure,
  packCurrencyStrength,
  packInstitutionalLevels,
  packTimeframeSmc,
  roundNum,
  WORKER_COMPACT_SCHEMA_LEGEND,
  type PackedPairMarket,
} from './workerPayloadPacker.ts';

export function resolveTradeModeSpec(
  trade: Pick<ActiveTrade, 'timeframe' | 'passport'>,
  fallbackMode: TradingMode = 'intraday'
) {
  const passportMode = trade.passport?.mode;
  if (passportMode && MODE_SPECS[passportMode]) {
    return MODE_SPECS[passportMode];
  }
  if (trade.timeframe === '5m' || trade.timeframe === '1m') return MODE_SPECS.scalping;
  if (trade.timeframe === '4h' || trade.timeframe === '1d') return MODE_SPECS.swing;
  if (trade.timeframe === '15m') return MODE_SPECS.intraday;
  return MODE_SPECS[fallbackMode];
}

type StatusListener = (status: AgentStatus, detail?: string) => void;
type WorkerStatusesListener = (statuses: WorkerStatuses) => void;
type TradeUpdateListener = () => void;

function createWorkerRunStatus(): WorkerRunStatus {
  return { running: false, startedAt: null, completedAt: null, lastResult: null };
}

const MAX_DEEP_ANALYSIS_CANDIDATES = 3;

/**
 * Manager payload keeps SMC events in full but only the most recent candles per timeframe
 * to stay inside the model context budget.
 */
const MANAGER_CANDLE_SLICES = { htf: 8, main: 20, ltf: 12 } as const;

type EntryTradeDecision = {
  pair: AssetPair;
  direction: 'BUY' | 'SELL';
  sl: number;
  tp: number;
  requestedRiskPct?: number;
  entryReasoning?: string;
  smcConfluence?: string[];
  candlePsychologyReason?: string;
  plannedBreakEvenAtR?: number;
  plannedTrailingRule?: string;
  plannedScaleOutAtR?: number;
  invalidationCondition?: string;
};

type EntryAiDecision = {
  thought?: string;
  decision?: 'WAIT' | 'ENTER';
  trade?: EntryTradeDecision;
};

type EntryCandidate = {
  pair: AssetPair;
  directionHint: 'BUY' | 'SELL' | 'EITHER';
  reason: string;
};

type DeepMarket = {
  p: AssetPair;
  directionHint: EntryCandidate['directionHint'];
  selectionReason: string;
  candleCounts: { htf: number; main: number; ltf: number };
  live: [number, number, number, number];
  rules: [number, number, number];
  sent: [number, number] | null;
  lv: ReturnType<typeof packInstitutionalLevels>;
  htf: ReturnType<typeof packTimeframeSmc>;
  main: ReturnType<typeof packTimeframeSmc>;
  ltf: ReturnType<typeof packTimeframeSmc>;
};

type EntryPairBundle = {
  pair: AssetPair;
  htfCandles: Candle[];
  mainCandles: Candle[];
  ltfCandles: Candle[];
  htf: ReturnType<typeof analyzeSMC>;
  main: ReturnType<typeof analyzeSMC>;
  ltf: ReturnType<typeof analyzeSMC>;
  liveTick: NonNullable<ReturnType<typeof capitalClient.getLiveTick>>;
  rules: ResolvedMarketRules;
  levels: ReturnType<typeof computeInstitutionalLevels>;
  sentiment?: { longPct: number; shortPct: number };
  pctChangeMain: number;
  pctChangeLtf: number;
  avgCloseScore: number;
};

export class TradingWorkersEngine {
  private currentStatus: AgentStatus = 'idle';
  private paused = false;
  private workerStatuses: WorkerStatuses = {
    entry_worker: createWorkerRunStatus(),
    manager_worker: createWorkerRunStatus(),
  };
  private statusListeners = new Set<StatusListener>();
  private workerStatusesListeners = new Set<WorkerStatusesListener>();
  private tradeUpdateListeners = new Set<TradeUpdateListener>();
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private lastEntryCandleSlot = '';
  private lastManagerRunAt = 0;
  private isManagerCycleScheduled = false;
  private lastBrokerSyncAt = 0;
  private lastEntryResult: string | null = null;
  private lastManagerResult: string | null = null;
  private lastEntryPhase = 'Starting entry check';
  private isEntryRunning = false;
  private isManagerRunning = false;
  private htfCandleCache = new Map<string, { candles: Awaited<ReturnType<typeof capitalClient.getCandles>>['candles']; fetchedAt: number }>();

  private getApproxValuePerPoint(pair: AssetPair, lotSize = 1): number {
    if (pair === 'XAUUSD' || pair === 'XAGUSD' || pair === 'BTCUSD' || pair === 'ETHUSD' || pair.endsWith('USD')) {
      return lotSize;
    }
    const quoteCcy = pair.slice(3);
    if (quoteCcy === 'JPY') {
      const usdjpy = capitalClient.getLiveTick('USDJPY')?.mid || 150;
      return lotSize / Math.max(usdjpy, 1);
    }
    if (quoteCcy === 'CAD') {
      const usdcad = capitalClient.getLiveTick('USDCAD')?.mid || 1.38;
      return lotSize / Math.max(usdcad, 0.1);
    }
    if (quoteCcy === 'CHF') {
      const usdchf = capitalClient.getLiveTick('USDCHF')?.mid || 0.88;
      return lotSize / Math.max(usdchf, 0.1);
    }
    if (quoteCcy === 'GBP') {
      const gbpusd = capitalClient.getLiveTick('GBPUSD')?.mid || 1.28;
      return lotSize * gbpusd;
    }
    if (quoteCcy === 'AUD') {
      const audusd = capitalClient.getLiveTick('AUDUSD')?.mid || 0.65;
      return lotSize * audusd;
    }
    if (quoteCcy === 'NZD') {
      const nzdusd = capitalClient.getLiveTick('NZDUSD')?.mid || 0.60;
      return lotSize * nzdusd;
    }
    return lotSize;
  }

  private async loadPairBundle(
    cfg: SystemConfig,
    pair: AssetPair,
    sentimentMap: Map<AssetPair, { longPct: number; shortPct: number }>,
    refreshCandles = false
  ): Promise<EntryPairBundle | null> {
    const modeSpec = MODE_SPECS[cfg.mode];
    const htfKey = `${cfg.capitalMode}:${pair}:${modeSpec.htfTf}`;
    const cachedHtf = this.htfCandleCache.get(htfKey);
    const htfCandlesPromise =
      !refreshCandles && cachedHtf && Date.now() - cachedHtf.fetchedAt < 60 * 1000
        ? Promise.resolve({ candles: cachedHtf.candles, source: 'capital_api' as const })
        : capitalClient.getCandles(cfg.capitalMode, pair, modeSpec.htfTf, modeSpec.candleCounts.htf).then((res) => {
            if (res.source === 'capital_api' && res.candles.length > 0) {
              this.htfCandleCache.set(htfKey, { candles: res.candles, fetchedAt: Date.now() });
            }
            return res;
          });

    const htf1hKey = `${cfg.capitalMode}:${pair}:1h`;
    const hourlyPromise =
      modeSpec.htfTf === '1h'
        ? htfCandlesPromise
        : !refreshCandles && this.htfCandleCache.get(htf1hKey) && Date.now() - this.htfCandleCache.get(htf1hKey)!.fetchedAt < 3 * 60 * 1000
          ? Promise.resolve({ candles: this.htfCandleCache.get(htf1hKey)!.candles, source: 'capital_api' as const })
          : capitalClient.getCandles(cfg.capitalMode, pair, '1h', 48).then((res) => {
              if (res.source === 'capital_api' && res.candles.length > 0) {
                this.htfCandleCache.set(htf1hKey, { candles: res.candles, fetchedAt: Date.now() });
              }
              return res;
            });

    const [htfRes, mainRes, ltfRes, hourlyRes, rules] = await Promise.all([
      htfCandlesPromise,
      capitalClient.getCandles(cfg.capitalMode, pair, modeSpec.mainTf, modeSpec.candleCounts.main),
      capitalClient.getCandles(cfg.capitalMode, pair, modeSpec.ltfTf, modeSpec.candleCounts.ltf),
      hourlyPromise,
      capitalClient.getResolvedMarketRules(cfg.capitalMode, pair),
    ]);

    if (
      htfRes.source !== 'capital_api' ||
      mainRes.source !== 'capital_api' ||
      ltfRes.source !== 'capital_api' ||
      mainRes.candles.length === 0 ||
      htfRes.candles.length === 0 ||
      ltfRes.candles.length === 0
    ) {
      return null;
    }

    const liveTick = capitalClient.getLiveTick(pair) || (await capitalClient.fetchLiveTick(cfg.capitalMode, pair));
    if (!liveTick || liveTick.mid <= 0) return null;

    const htf = analyzeSMC(htfRes.candles, modeSpec.htfTf);
    const main = analyzeSMC(mainRes.candles, modeSpec.mainTf);
    const ltf = analyzeSMC(ltfRes.candles, modeSpec.ltfTf);
    const levels = computeInstitutionalLevels(hourlyRes.candles, liveTick.mid);

    const mainCandles = mainRes.candles;
    const ltfCandles = ltfRes.candles;
    const pctChangeMain =
      mainCandles.length >= 10
        ? (mainCandles[mainCandles.length - 1].close - mainCandles[mainCandles.length - 10].open) /
          Math.max(mainCandles[mainCandles.length - 10].open, 1e-9)
        : 0;
    const pctChangeLtf =
      ltfCandles.length >= 5
        ? (ltfCandles[ltfCandles.length - 1].close - ltfCandles[ltfCandles.length - 5].open) /
          Math.max(ltfCandles[ltfCandles.length - 5].open, 1e-9)
        : 0;
    const recentMain = main.enrichedCandles.slice(-5);
    const avgCloseScore =
      recentMain.length > 0
        ? recentMain.reduce((sum, candle) => sum + candle.psychology.closePositionScore, 0) / recentMain.length
        : 50;

    return {
      pair,
      htfCandles: htfRes.candles,
      mainCandles,
      ltfCandles,
      htf,
      main,
      ltf,
      liveTick,
      rules,
      levels,
      sentiment: sentimentMap.get(pair),
      pctChangeMain,
      pctChangeLtf,
      avgCloseScore,
    };
  }

  private validateCandidateData(
    bundle: EntryPairBundle,
    modeSpec: (typeof MODE_SPECS)[TradingMode],
    nowSec: number
  ): { ok: true; counts: { htf: number; main: number; ltf: number } } | { ok: false; counts: { htf: number; main: number; ltf: number }; reason: string } {
    const required = modeSpec.candleCounts;
    const counts = {
      htf: bundle.htfCandles.length,
      main: bundle.mainCandles.length,
      ltf: bundle.ltfCandles.length,
    };
    if (counts.htf < required.htf || counts.main < required.main || counts.ltf < required.ltf) {
      return {
        ok: false,
        counts,
        reason: `incomplete candle history (need ${required.htf}/${required.main}/${required.ltf})`,
      };
    }

    const series: Array<[string, Candle[], string]> = [
      ['HTF', bundle.htfCandles.slice(-required.htf), modeSpec.htfTf],
      ['Main', bundle.mainCandles.slice(-required.main), modeSpec.mainTf],
      ['LTF', bundle.ltfCandles.slice(-required.ltf), modeSpec.ltfTf],
    ];
    for (const [label, candles, timeframe] of series) {
      const invalid = candles.some((candle, index) =>
        ![candle.time, candle.open, candle.high, candle.low, candle.close, candle.volume].every(Number.isFinite)
        || candle.time <= 0
        || candle.open <= 0
        || candle.high <= 0
        || candle.low <= 0
        || candle.close <= 0
        || candle.volume < 0
        || candle.high < Math.max(candle.open, candle.close)
        || candle.low > Math.min(candle.open, candle.close)
        || candle.high < candle.low
        || candle.time > nowSec + 60
        || (index > 0 && candle.time <= candles[index - 1].time)
      );
      if (invalid) return { ok: false, counts, reason: `${label} candle data is invalid or out of order` };

      const lastCandleAgeSec = nowSec - candles[candles.length - 1].time;
      const maxAgeSec = TF_SECONDS[timeframe as TimeframeLabel] * 5 + 1800;
      if (lastCandleAgeSec > maxAgeSec) {
        return {
          ok: false,
          counts,
          reason: `${label} candle data is stale (last candle ${Math.round(lastCandleAgeSec / 60)} min old)`,
        };
      }
    }

    return { ok: true, counts };
  }

  private packFullTimeframe(
    smc: ReturnType<typeof analyzeSMC>,
    rawCandles: Candle[],
    nowUnix: number,
    priceDecimals: number
  ) {
    return {
      ...packTimeframeSmc(smc, smc.enrichedCandles.length, nowUnix, priceDecimals),
      c: packCandles(analyzeCandlePsychology(rawCandles), nowUnix, priceDecimals),
    };
  }

  public getStatus(): AgentStatus {
    const cfg = getSystemConfig();
    this.paused = cfg.paused;
    return cfg.paused ? 'paused' : this.currentStatus;
  }

  public getWorkerStatuses(): WorkerStatuses {
    this.paused = getSystemConfig().paused;
    const managerHasWork = listActiveTrades().length > 0;
    return {
      entry_worker: {
        ...this.workerStatuses.entry_worker,
        running: this.isEntryRunning,
        lastResult: this.lastEntryResult || this.workerStatuses.entry_worker.lastResult,
      },
      manager_worker: {
        ...this.workerStatuses.manager_worker,
        running: this.isManagerRunning,
        completedAt: this.workerStatuses.manager_worker.completedAt,
        lastResult: managerHasWork
          ? this.lastManagerResult || 'Open trade waiting for the next management cycle.'
          : this.lastManagerResult || 'No open trades.',

      },
    };
  }

  public onWorkerStatusesChange(cb: WorkerStatusesListener): () => void {
    this.workerStatusesListeners.add(cb);
    return () => this.workerStatusesListeners.delete(cb);
  }

  private setWorkerRunning(worker: WorkerId, running: boolean): void {
    const now = new Date().toISOString();
    if (running && worker === 'entry_worker') {
      this.lastEntryPhase = 'Starting entry check';
      this.lastEntryResult = 'Scanning market data.';
    }
    if (running && worker === 'manager_worker') this.lastManagerResult = 'Checking open trades.';
    this.workerStatuses[worker] = {
      ...this.workerStatuses[worker],
      running,
      startedAt: running ? now : this.workerStatuses[worker].startedAt,
    };
    this.workerStatusesListeners.forEach((cb) => cb(this.getWorkerStatuses()));
  }

  private completeWorkerRun(worker: WorkerId, result: string): void {
    this.workerStatuses[worker] = {
      ...this.workerStatuses[worker],
      running: false,
      completedAt: new Date().toISOString(),
      lastResult: result,
    };
    if (worker === 'entry_worker') this.lastEntryResult = result;
    else this.lastManagerResult = result;
    this.workerStatusesListeners.forEach((cb) => cb(this.getWorkerStatuses()));
  }

  private setStatus(status: AgentStatus, detail?: string): void {
    this.currentStatus = status;
    const effective = this.getStatus();
    const workerStatuses = this.getWorkerStatuses();
    this.workerStatusesListeners.forEach((cb) => cb(workerStatuses));
    this.statusListeners.forEach((cb) => cb(effective, detail));
  }

  public onStatusChange(cb: StatusListener): () => void {
    this.statusListeners.add(cb);
    return () => this.statusListeners.delete(cb);
  }

  public onTradesChanged(cb: TradeUpdateListener): () => void {
    this.tradeUpdateListeners.add(cb);
    return () => this.tradeUpdateListeners.delete(cb);
  }

  private notifyTradesChanged(): void {
    this.tradeUpdateListeners.forEach((cb) => cb());
  }

  public startSchedulers(): void {
    if (this.tickTimer) return;

    // 1. Live tick mark-to-market + candle-close 0th-second scheduler (1s resolution)
    this.tickTimer = setInterval(() => {
      this.onHeartbeatSecond().catch((err) => {
        writeLog('system', 'ERROR', 'Scheduler heartbeat error', { error: (err as Error).message });
      });
    }, 1000);

    writeLog('system', 'INFO', 'Trading Workers scheduler started (candle-open Entry + configurable open-trade Manager interval).');
  }

  public stopSchedulers(): void {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
  }

  private async onHeartbeatSecond(): Promise<void> {
    const cfg = getSystemConfig();

    // Keep broker positions and their P&L current regardless of Entry Worker pause state.
    await this.refreshOpenTradesPnL();

    const openTrades = listActiveTrades();
    const managerIntervalMinutes = Math.max(1, cfg.managerRunIntervalMinutes || 5);
    const managerIntervalMs = managerIntervalMinutes * 60 * 1000;
    if (
      openTrades.length > 0
      && !this.isManagerRunning
      && !this.isManagerCycleScheduled
      && Date.now() - this.lastManagerRunAt >= managerIntervalMs
    ) {
      this.isManagerCycleScheduled = true;
      void this.runManagerCycle(`scheduled_${managerIntervalMinutes}m`)
        .then((result) => {
          if (result.managedCount > 0) this.lastManagerRunAt = Date.now();
        })
        .catch((error) => {
          writeLog('system', 'ERROR', 'Scheduled Manager Worker cycle failed', { error: (error as Error).message });
        })
        .finally(() => {
          this.isManagerCycleScheduled = false;
        });
    }

    if (cfg.paused) {
      this.setStatus('paused');
      return;
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const modeSpec = MODE_SPECS[cfg.mode];
    const tfSec = Math.floor(modeSpec.intervalMs / 1000);
    const currentSlot = `${cfg.mode}_${Math.floor(nowSec / tfSec)}`;
    const secIntoCandle = nowSec % tfSec;

    // Trigger Entry Worker at 0th-2nd second of new candle open
    if (secIntoCandle <= 2 && this.lastEntryCandleSlot !== currentSlot && !this.isEntryRunning) {
      this.lastEntryCandleSlot = currentSlot;
      void this.runEntryCycle('scheduled_candle_open');
    }

  }

  public async syncBrokerPositions(): Promise<boolean> {
    const cfg = getSystemConfig();
    const modes = (['demo', 'live'] as const).filter((mode) => capitalClient.isBrokerConfigured(mode));
    if (modes.length === 0) return false;

    try {
      const results = await Promise.all(modes.map(async (mode) => ({ mode, result: await capitalClient.getPositions(mode) })));
      const localTrades = listActiveTrades();
      const positionsByMode = new Map<string, Map<string, Record<string, unknown>>>();
      for (const { mode, result } of results) {
        if (!Array.isArray(result.positions)) throw new Error(`Invalid ${mode} positions response.`);
        const positions = new Map<string, Record<string, unknown>>();
        for (const item of result.positions) {
          const nestedPosition = (item.position as Record<string, unknown> | undefined) || item;
          const dealId = String(nestedPosition.dealId || '');
          if (dealId) positions.set(dealId, { ...item, ...nestedPosition });
        }
        positionsByMode.set(mode, positions);
      }

      let changed = false;
      for (const mode of modes) {
        const brokerPositions = positionsByMode.get(mode)!;
        for (const [dealId, position] of brokerPositions) {
          if (localTrades.some((trade) => trade.brokerMode === mode && trade.dealId === dealId)) continue;
          const market = (position.market as Record<string, unknown> | undefined)
            || (position.marketData as Record<string, unknown> | undefined)
            || {};
          const epic = String(position.epic || market.epic || '');
          const pair = fromCapitalEpic(epic);
          if (!ASSETS_24.includes(pair)) {
            writeLog('system', 'WARN', `Skipping unsupported broker position ${dealId} (${epic}).`);
            continue;
          }
          const direction = String(position.direction || '').toUpperCase();
          const size = Number(position.size ?? position.dealSize);
          const entryPrice = Number(position.level ?? position.openLevel);
          if ((direction !== 'BUY' && direction !== 'SELL') || !Number.isFinite(size) || size <= 0 || !Number.isFinite(entryPrice) || entryPrice <= 0) {
            writeLog('system', 'WARN', `Skipping incomplete broker position ${dealId}.`);
            continue;
          }

          const sl = Number(position.stopLevel) || entryPrice;
          const tp = Number(position.profitLevel ?? position.limitLevel) || entryPrice;
          const riskUnknown = !Number(position.stopLevel);
          const tick = (await capitalClient.fetchLiveTick(mode, pair)) || capitalClient.getLiveTick(pair);
          const currentPrice = tick ? (direction === 'BUY' ? tick.bid : tick.ask) : entryPrice;
          const created = String(position.createdDateUTC || position.createdDate || new Date().toISOString());
          const createdMillis = Date.parse(created.endsWith('Z') ? created : `${created}Z`);
          const openedAt = Number.isFinite(createdMillis) ? new Date(createdMillis).toISOString() : new Date().toISOString();
          const id = `br_${mode}_${dealId.replace(/[^a-zA-Z0-9_-]/g, '').slice(-24)}`;
          const passport: TradePassport = {
            tradeId: id,
            pair,
            direction: direction as 'BUY' | 'SELL',
            mode: cfg.mode,
            mainTimeframe: MODE_SPECS[cfg.mode].mainTf,
            htfBias: direction === 'BUY' ? 'bullish' : 'bearish',
            entryReasoning: 'Imported from broker open positions; entry was not initiated by this bot.',
            smcConfluence: ['Broker position sync'],
            candlePsychologyReason: 'Position detected from Capital.com.',
            plannedBreakEvenAtR: 1.2,
            plannedTrailingRule: 'Trail behind protected structural swing',
            plannedScaleOutAtR: 2,
            invalidationCondition: riskUnknown ? 'Broker position has no stop loss; review and manage cautiously.' : 'Close beyond broker stop loss',
            initialSL: sl,
            initialTP: tp,
            source: 'broker',
            riskUnknown,
            createdAt: openedAt,
          };
          upsertActiveTrade({
            id,
            dealId,
            dealReference: String(position.dealReference || ''),
            pair,
            direction: direction as 'BUY' | 'SELL',
            size,
            entryPrice,
            currentPrice,
            sl,
            tp,
            pnl: Number(position.profit ?? position.pnl ?? 0),
            pnlPoints: 0,
            rMultiple: 0,
            spreadPaid: tick?.spread || 0,
            brokerMode: mode,
            source: 'broker',
            riskUnknown,
            timeframe: MODE_SPECS[cfg.mode].mainTf,
            openedAt,
            updatedAt: new Date().toISOString(),
            passport,
          });
          changed = true;
        }
      }

      for (const trade of localTrades) {
        if (!positionsByMode.has(trade.brokerMode)) continue;
        const brokerPosition = positionsByMode.get(trade.brokerMode)?.get(trade.dealId);
        if (brokerPosition) {
          const nextSl = Number(brokerPosition.stopLevel) || trade.entryPrice;
          const nextTp = Number(brokerPosition.profitLevel ?? brokerPosition.limitLevel) || trade.entryPrice;
          const riskUnknown = !Number(brokerPosition.stopLevel);
          if (trade.sl !== nextSl || trade.tp !== nextTp || Boolean(trade.riskUnknown) !== riskUnknown) {
            upsertActiveTrade({
              ...trade,
              sl: nextSl,
              tp: nextTp,
              riskUnknown,
              passport: trade.source === 'broker'
                ? { ...trade.passport, initialSL: nextSl, initialTP: nextTp, riskUnknown }
                : { ...trade.passport, riskUnknown },
              updatedAt: new Date().toISOString(),
            });
            changed = true;
          }
          continue;
        }
        const tick = (await capitalClient.fetchLiveTick(trade.brokerMode, trade.pair)) || capitalClient.getLiveTick(trade.pair);
        const exitPrice = tick ? (trade.direction === 'BUY' ? tick.bid : tick.ask) : trade.currentPrice;
        const diff = trade.direction === 'BUY' ? exitPrice - trade.entryPrice : trade.entryPrice - exitPrice;
        const riskDist = Math.max(Math.abs(trade.entryPrice - trade.passport.initialSL), 1e-9);
        const rules = await capitalClient.getResolvedMarketRules(trade.brokerMode, trade.pair);
        const valuePerPoint = this.getApproxValuePerPoint(trade.pair, rules.lotSize);
        const finalPnl = Number((diff * trade.size * valuePerPoint).toFixed(2));
        const finalR = trade.riskUnknown ? 0 : Number((diff / riskDist).toFixed(2));
        await this.finalizeTradeClose(trade, exitPrice, finalPnl, finalR, 'Closed on Capital.com Broker', true);
        changed = true;
      }
      if (changed) this.notifyTradesChanged();
      return true;
    } catch (error) {
      writeLog('system', 'WARN', 'Broker position sync failed; keeping current local positions.', { error: (error as Error).message });
      return false;
    }
  }

  /** Local estimate used before the broker close confirmation arrives. */
  public async estimateTradePnl(trade: ActiveTrade, exitPrice: number): Promise<{ pnl: number; rMultiple: number }> {
    const rules = await capitalClient.getResolvedMarketRules(trade.brokerMode, trade.pair);
    const valuePerPoint = this.getApproxValuePerPoint(trade.pair, rules.lotSize);
    const priceDiff = trade.direction === 'BUY' ? exitPrice - trade.entryPrice : trade.entryPrice - exitPrice;
    const riskDistance = Math.max(Math.abs(trade.entryPrice - trade.passport.initialSL), 1e-9);
    return {
      pnl: Number((priceDiff * trade.size * valuePerPoint).toFixed(2)),
      rMultiple: trade.riskUnknown ? 0 : Number((priceDiff / riskDistance).toFixed(2)),
    };
  }

  public async refreshOpenTradesPnL(): Promise<void> {
    if (Date.now() - this.lastBrokerSyncAt >= 15000) {
      this.lastBrokerSyncAt = Date.now();
      await this.syncBrokerPositions();
    }

    const currentTrades = listActiveTrades();
    if (currentTrades.length === 0) return;

    let changed = false;
    for (const t of currentTrades) {
      const tick = capitalClient.getLiveTick(t.pair);
      if (!tick || tick.mid <= 0) continue;
      const livePrice = t.direction === 'BUY' ? tick.bid : tick.ask;
      const diff = t.direction === 'BUY' ? livePrice - t.entryPrice : t.entryPrice - livePrice;
      const riskDist = Math.max(Math.abs(t.entryPrice - t.passport.initialSL), 1e-9);
      const spec = capitalClient.getPairSpec(t.pair);
      const rules = await capitalClient.getResolvedMarketRules(t.brokerMode, t.pair);
      const vpp = this.getApproxValuePerPoint(t.pair, rules.lotSize);
      const points = Number((diff / Math.max(spec.step * 0.1, 1e-6)).toFixed(1));
      const pnl = Number((diff * t.size * vpp).toFixed(2));
      const rMultiple = t.riskUnknown ? 0 : Number((diff / riskDist).toFixed(2));

      if (Math.abs(t.currentPrice - livePrice) > 1e-9 || Math.abs(t.pnl - pnl) > 0.01) {
        upsertActiveTrade({
          ...t,
          currentPrice: livePrice,
          pnl,
          pnlPoints: points,
          rMultiple,
          updatedAt: new Date().toISOString(),
        });
        changed = true;
      }
    }

    if (changed) this.notifyTradesChanged();
  }

  /**
   * Entry Worker: Runs at 0th second of new candle open across the 24 pairs.
   * Fetches HTF(50) + Main(100) + LTF(20), intra-candle psychology, SMC, Read-Only shared memory,
   * active SKILL.md, and plugin hooks.
   */
  public async runEntryCycle(triggerSource = 'manual'): Promise<{
    scannedPairs: number;
    openedTrades: number;
    summary: string;
  }> {
    if (this.isEntryRunning) {
      return { scannedPairs: 0, openedTrades: 0, summary: 'Entry Worker already scanning.' };
    }

    const cfg = getSystemConfig();
    if (cfg.paused && triggerSource !== 'manual_override') {
      return { scannedPairs: 0, openedTrades: 0, summary: 'Entry Worker is paused.' };
    }

    this.isEntryRunning = true;
    this.setWorkerRunning('entry_worker', true);
    this.setStatus('scanning', `Scanning 24 pairs (${cfg.mode})`);
    writeLog('entry_worker', 'INFO', `Entry Worker cycle started (${triggerSource})`, { mode: cfg.mode });

    let openedTrades = 0;
    let scannedPairs = 0;
    let runResult = 'Entry cycle did not complete.';
    let currentPhase = 'Checking broker and account';
    const modeSpec = MODE_SPECS[cfg.mode];

    try {
      this.lastEntryPhase = currentPhase;
      const account = await capitalClient.getAccountSummary(cfg.capitalMode);
      if (!capitalClient.isBrokerConfigured(cfg.capitalMode) || !account.brokerConnected) {
        const msg = account.error || `Capital.com ${cfg.capitalMode} broker is not connected; skipping Entry Worker scan (no fake data fallback).`;
        runResult = msg;
        writeLog('entry_worker', 'WARN', msg);
        return { scannedPairs: 0, openedTrades: 0, summary: msg };
      }

      currentPhase = 'Preparing market data and account checks';
      const activeTrades = listActiveTrades();
      const openPairs = new Set(activeTrades.map((trade) => trade.pair));

      if (activeTrades.length >= cfg.maxConcurrentTrades) {
        const msg = `Max concurrent trades (${activeTrades.length}/${cfg.maxConcurrentTrades}) open; sleeping until slot opens.`;
        runResult = msg;
        writeLog('entry_worker', 'INFO', msg);
        recordWorkerThought({
          id: `th_${crypto.randomBytes(5).toString('hex')}`,
          worker: 'entry_worker',
          pair: 'ALL',
          mode: cfg.mode,
          action: 'SKIP_LIMIT',
          thought: msg,
          createdAt: new Date().toISOString(),
        });
        return { scannedPairs: 0, openedTrades: 0, summary: msg };
      }

      await pluginManager.invokeHook('on_candle_close', {
        mode: cfg.mode,
        timeframe: modeSpec.mainTf,
        triggerSource,
      });

      const workerSkills = skillManager.getWorkerSkillInstructions('entry_worker');
      const pluginContextExtras = await pluginManager.invokeHook('transform_context', {
        worker: 'entry_worker',
        mode: cfg.mode,
      });

      currentPhase = 'Fetching and analyzing market candles';
      this.lastEntryPhase = currentPhase;
      const pairsToAnalyze: AssetPair[] = [
        cfg.selectedPair,
        ...ASSETS_24.filter((p) => p !== cfg.selectedPair),
      ];

      const openPositionSummary = activeTrades.map((trade) => ({
        pair: trade.pair,
        direction: trade.direction,
        size: trade.size,
        entryPrice: trade.entryPrice,
        sl: trade.sl,
        tp: trade.tp,
        rMultiple: trade.rMultiple,
      }));
      if (openPositionSummary.length > 0) {
        writeLog('entry_worker', 'INFO', 'Open positions excluded from new entries', { openPositions: openPositionSummary });
      }

      // Fetch Capital.com ClientSentiment across all 24 pairs in 1 API call
      const sentimentMap = new Map<AssetPair, { longPct: number; shortPct: number }>();
      try {
        const sentRes = await capitalClient.getAllClientSentiments(cfg.capitalMode, pairsToAnalyze);
        for (const s of sentRes.clientSentiments || []) {
          sentimentMap.set(fromCapitalEpic(s.marketId), {
            longPct: s.longPositionPercentage,
            shortPct: s.shortPositionPercentage,
          });
        }
      } catch (err) {
        writeLog('entry_worker', 'WARN', 'ClientSentiment batch fetch failed', { error: (err as Error).message });
      }

      const workerLlmReady = isEndpointConfigured('workers');
      const pairBundles: EntryPairBundle[] = [];

      for (const pair of pairsToAnalyze) {
        try {
          const bundle = await this.loadPairBundle(cfg, pair, sentimentMap);
          if (bundle) pairBundles.push(bundle);
        } catch (error) {
          writeLog('entry_worker', 'WARN', `Initial market data fetch failed for ${pair}`, {
            error: (error as Error).message,
          });
        }
      }
      const pairAnalyses = pairBundles;
      if (pairBundles.length === 0) {
        const msg = 'No live Capital.com candle bundles available across 24 pairs; Entry Worker aborted safely.';
        runResult = msg;
        writeLog('entry_worker', 'WARN', msg);
        return { scannedPairs: 0, openedTrades: 0, summary: msg };
      }

      scannedPairs = pairBundles.length;

      if (!workerLlmReady) {
        const note = `Scanned all ${pairBundles.length} pairs (${modeSpec.htfTf}:50, ${modeSpec.mainTf}:100, ${modeSpec.ltfTf}:20) with full intra-candle buy/sell delta, SMC, PDH/PDL/Session sweeps, currency strength, minDealSize & sentiment. Configure WORKERS_API_* in .env for autonomous AI entry decisions.`;
        runResult = note;
        writeLog('entry_worker', 'INFO', note);
        recordWorkerThought({
          id: `th_${crypto.randomBytes(5).toString('hex')}`,
          worker: 'entry_worker',
          pair: cfg.selectedPair,
          mode: cfg.mode,
          action: 'SCANNED_NO_LLM',
          thought: note,
          createdAt: new Date().toISOString(),
        });
        return { scannedPairs: pairBundles.length, openedTrades: 0, summary: note };
      }

      this.setStatus('thinking', `Analyzing all ${pairBundles.length} pairs (Full Institutional SMC + Micro-Delta)`);
      currentPhase = 'Analyzing market with Workers AI';
      this.lastEntryPhase = currentPhase;

      const currencyStrengthMatrix = computeCurrencyStrengthMatrix(
        pairBundles.map((b) => ({
          pair: b.pair,
          pctChangeMain: b.pctChangeMain,
          pctChangeLtf: b.pctChangeLtf,
          avgCloseScore: b.avgCloseScore,
        }))
      );

      const nowUnix = Math.floor(Date.now() / 1000);
      const compactPayload: PackedPairMarket[] = pairAnalyses.map((bundle) => {
        const spec = capitalClient.getPairSpec(bundle.pair);
        const priceDecimals = spec.decimals <= 3 ? spec.decimals + 1 : spec.decimals;
        const recentRanges = bundle.main.enrichedCandles.slice(-10).map((candle) => candle.psychology.totalRange);
        const avgCandleRange = recentRanges.length > 0
          ? recentRanges.reduce((sum, range) => sum + range, 0) / recentRanges.length
          : 1;
        const spreadToRangePct = roundNum((bundle.liveTick.spread / Math.max(avgCandleRange, 1e-9)) * 100, 2);
        return {
          p: bundle.pair,
          live: [
            roundNum(bundle.liveTick.bid, priceDecimals),
            roundNum(bundle.liveTick.ask, priceDecimals),
            roundNum(bundle.liveTick.spread, priceDecimals),
            spreadToRangePct,
          ],
          rules: [
            bundle.rules.minDealSize,
            bundle.rules.minSizeIncrement,
            roundNum(this.getApproxValuePerPoint(bundle.pair, bundle.rules.lotSize), 4),
          ],
          sent: bundle.sentiment
            ? [roundNum(bundle.sentiment.longPct, 1), roundNum(bundle.sentiment.shortPct, 1)]
            : null,
          lv: packInstitutionalLevels(bundle.levels, priceDecimals),
          htf: packTimeframeSmc(bundle.htf, 5, nowUnix, priceDecimals),
          main: packTimeframeSmc(bundle.main, 15, nowUnix, priceDecimals),
          ltf: packTimeframeSmc(bundle.ltf, 10, nowUnix, priceDecimals),
        };
      });

      const selection = await callOpenAIJsonContent<{
        thought?: string;
        decision?: 'CANDIDATES' | 'NO_TRADE' | 'WAIT' | 'ENTER';
        candidates?: Array<{ pair?: string; direction?: string; reason?: string }>;
        rejectedPairs?: Array<{ pair?: string; reason?: string }>;
      }>(
        'workers',
        [
          {
            role: 'system',
            content: `You are an experienced professional trader responsible for this account.
You receive the market and account information in the user message. Analyse all the information in the way you judge most appropriate. Check your conclusion carefully against the available evidence.
This is Stage 1 of 2. Select up to ${MAX_DEEP_ANALYSIS_CANDIDATES} pairs for closer review and briefly explain your choices. Do not open a trade in this stage. Do not shortlist a pair that already has an open position. If no pair merits closer review, return NO_TRADE. Include up to 8 concise reasons for pairs you reviewed but did not shortlist.
Active Skills:\n${workerSkills}\n\nPlugin Context:\n${JSON.stringify(pluginContextExtras)}

Respond ONLY in valid JSON:
{
  "thought": "brief assessment and main uncertainty",
  "decision": "CANDIDATES" | "NO_TRADE",
  "candidates": [
    { "pair": "XAUUSD", "direction": "BUY" | "SELL" | "EITHER", "reason": "why this pair looks promising" }
  ],
  "rejectedPairs": [
    { "pair": "EURUSD", "reason": "brief reason this scanned pair was not shortlisted" }
  ]
}`
          },
          {
            role: 'user',
            content: JSON.stringify({
              nowUnix,
              accountBalance: roundNum(account.balance, 2),
              availableMargin: roundNum(account.available, 2),
              openTradesCount: activeTrades.length,
              openPositions: openPositionSummary,
              excludedPairs: [...openPairs],
              hardLimits: {
                maxConcurrentTrades: cfg.maxConcurrentTrades,
                maxRiskPercent: cfg.maxRiskPercent,
              },
              currencyStrengthMatrix: packCurrencyStrength(currencyStrengthMatrix),
              markets: compactPayload,
            }),
          },
        ],
        { jsonMode: true, temperature: 0.2, maxTokens: 4096 }
      );

      const candidates: EntryCandidate[] = [];
      const seenCandidates = new Set<AssetPair>();
      const ignoredOpenPairs: AssetPair[] = [];
      const proposedCandidates = selection.decision === 'CANDIDATES' ? selection.candidates || [] : [];
      for (const rawCandidate of proposedCandidates) {
        const pair = String(rawCandidate.pair || '').toUpperCase() as AssetPair;
        if (!ASSETS_24.includes(pair) || seenCandidates.has(pair)) continue;
        seenCandidates.add(pair);
        if (openPairs.has(pair)) {
          ignoredOpenPairs.push(pair);
          continue;
        }
        if (candidates.length >= MAX_DEEP_ANALYSIS_CANDIDATES) continue;
        candidates.push({
          pair,
          directionHint: rawCandidate.direction === 'BUY' || rawCandidate.direction === 'SELL'
            ? rawCandidate.direction
            : 'EITHER',
          reason: String(rawCandidate.reason || '').slice(0, 800),
        });
      }
      if (ignoredOpenPairs.length > 0) {
        writeLog('entry_worker', 'WARN', 'Stage 1 shortlisted pairs that already have open trades; removed before deep analysis', {
          pairs: ignoredOpenPairs,
        });
      }

      if (candidates.length === 0) {
        const thought = ignoredOpenPairs.length > 0
          ? `${selection.thought || ''} Skipped ${ignoredOpenPairs.join(', ')} because an open position already exists; no other pair met the screening standard.`.trim()
          : selection.thought || 'No pair met the first-stage screening standard.';
        recordWorkerThought({
          id: `th_${crypto.randomBytes(5).toString('hex')}`,
          worker: 'entry_worker',
          pair: cfg.selectedPair,
          mode: cfg.mode,
          action: 'WAIT',
          thought,
          createdAt: new Date().toISOString(),
        });
        runResult = `Scanned ${scannedPairs} pairs; selected 0 candidates; AI decision WAIT; opened 0 trade(s). ${thought}`.trim();
        writeLog('entry_worker', 'DECISION', thought, { decision: 'WAIT', openedTrades: 0, candidates: [] });
        return { scannedPairs, openedTrades: 0, summary: thought };
      }

      const candidateNames = candidates.map((candidate) => candidate.pair);
      writeLog('entry_worker', 'INFO', `Stage 1 selected ${candidates.length} pair(s) for deep analysis`, {
        candidates: candidates.map((candidate) => ({
          pair: candidate.pair,
          directionHint: candidate.directionHint,
          reason: candidate.reason,
        })),
      });
      recordWorkerThought({
        id: `th_${crypto.randomBytes(5).toString('hex')}`,
        worker: 'entry_worker',
        pair: 'ALL',
        mode: cfg.mode,
        action: 'CANDIDATE_SELECTION',
        thought: `Selected for deep analysis: ${candidates.map((candidate) => `${candidate.pair} (${candidate.directionHint})`).join(', ')}. ${selection.thought || ''}`.trim(),
        createdAt: new Date().toISOString(),
      });

      this.setStatus('thinking', `Deep-analyzing ${candidates.length} selected pair(s)`);
      currentPhase = 'Deep-analyzing selected pairs with full raw candles';
      this.lastEntryPhase = currentPhase;

      const deepMarkets: DeepMarket[] = [];
      for (const candidate of candidates) {
        let fetchedBundle: EntryPairBundle | null = null;
        try {
          fetchedBundle = await this.loadPairBundle(cfg, candidate.pair, sentimentMap, true);
        } catch (error) {
          writeLog('entry_worker', 'WARN', `Fresh data fetch failed for candidate ${candidate.pair}; skipped.`, {
            error: (error as Error).message,
          });
        }
        if (!fetchedBundle) {
          writeLog('entry_worker', 'WARN', `Candidate ${candidate.pair} had no live data for deep analysis; skipped.`);
          continue;
        }

        const validation = this.validateCandidateData(fetchedBundle, modeSpec, nowUnix);
        if ('reason' in validation) {
          writeLog('entry_worker', 'WARN', `Candidate ${candidate.pair} skipped: ${validation.reason}`, {
            counts: validation.counts,
            required: modeSpec.candleCounts,
          });
          continue;
        }

        const bundle: EntryPairBundle = {
          ...fetchedBundle,
          htfCandles: fetchedBundle.htfCandles.slice(-modeSpec.candleCounts.htf),
          mainCandles: fetchedBundle.mainCandles.slice(-modeSpec.candleCounts.main),
          ltfCandles: fetchedBundle.ltfCandles.slice(-modeSpec.candleCounts.ltf),
        };
        bundle.htf = analyzeSMC(bundle.htfCandles, modeSpec.htfTf);
        bundle.main = analyzeSMC(bundle.mainCandles, modeSpec.mainTf);
        bundle.ltf = analyzeSMC(bundle.ltfCandles, modeSpec.ltfTf);

        const spec = capitalClient.getPairSpec(bundle.pair);
        const priceDecimals = spec.decimals <= 3 ? spec.decimals + 1 : spec.decimals;
        const recentRanges = bundle.main.enrichedCandles.slice(-10).map((candle) => candle.psychology.totalRange);
        const avgCandleRange = recentRanges.length > 0
          ? recentRanges.reduce((sum, range) => sum + range, 0) / recentRanges.length
          : 1;
        const spreadToRangePct = roundNum((bundle.liveTick.spread / Math.max(avgCandleRange, 1e-9)) * 100, 2);

        deepMarkets.push({
          p: bundle.pair,
          directionHint: candidate.directionHint,
          selectionReason: candidate.reason,
          candleCounts: {
            htf: bundle.htfCandles.length,
            main: bundle.mainCandles.length,
            ltf: bundle.ltfCandles.length,
          },
          live: [
            roundNum(bundle.liveTick.bid, priceDecimals),
            roundNum(bundle.liveTick.ask, priceDecimals),
            roundNum(bundle.liveTick.spread, priceDecimals),
            spreadToRangePct,
          ],
          rules: [
            bundle.rules.minDealSize,
            bundle.rules.minSizeIncrement,
            roundNum(this.getApproxValuePerPoint(bundle.pair, bundle.rules.lotSize), 4),
          ],
          sent: bundle.sentiment
            ? [roundNum(bundle.sentiment.longPct, 1), roundNum(bundle.sentiment.shortPct, 1)]
            : null,
          lv: packInstitutionalLevels(bundle.levels, priceDecimals),
          htf: this.packFullTimeframe(bundle.htf, bundle.htfCandles, nowUnix, priceDecimals),
          main: this.packFullTimeframe(bundle.main, bundle.mainCandles, nowUnix, priceDecimals),
          ltf: this.packFullTimeframe(bundle.ltf, bundle.ltfCandles, nowUnix, priceDecimals),
        });
      }

      if (deepMarkets.length === 0) {
        const msg = 'Selected pairs did not have complete raw candle data; no deep analysis and no trade were performed.';
        recordWorkerThought({
          id: `th_${crypto.randomBytes(5).toString('hex')}`,
          worker: 'entry_worker',
          pair: cfg.selectedPair,
          mode: cfg.mode,
          action: 'SKIP_DATA',
          thought: msg,
          createdAt: new Date().toISOString(),
        });
        runResult = `Scanned ${scannedPairs} pairs; selected ${candidateNames.join(', ')}; AI decision WAIT; opened 0 trade(s). ${msg}`;
        writeLog('entry_worker', 'WARN', msg, { candidates: candidateNames });
        return { scannedPairs, openedTrades: 0, summary: msg };
      }

      const entryMessages: OpenAIChatMessage[] = [
        {
          role: 'system',
          content: `You are an experienced professional trader responsible for deciding whether to open a trade.
You receive the shortlisted candidates and their supplied market and account information. Analyse all the information in the way you judge most appropriate. Check your conclusion carefully against the available evidence before deciding.
Trade only a pair in the candidate list, never a pair that already has an open position, and choose at most one trade or WAIT.
Active Skills:\n${workerSkills}\n\nPlugin Context:\n${JSON.stringify(pluginContextExtras)}
If a previous trade lesson could help with a candidate, request it using the read-only memory tool. Give the exact candidate pair and a short description of the relevant situation. Memory is optional context, not a rule; if no lesson is relevant or the tool returns an error, continue your market analysis without it.

Respond ONLY in valid JSON:
{
  "thought": "brief assessment, reason for your decision, and main uncertainty",
  "decision": "WAIT" | "ENTER",
  "trade": {
    "pair": "one of the candidate pairs",
    "direction": "BUY" | "SELL",
    "sl": number,
    "tp": number,
    "requestedRiskPct": number,
    "entryReasoning": "why entering",
    "smcConfluence": ["relevant supporting evidence, if applicable"],
    "candlePsychologyReason": "relevant candle evidence, if applicable",
    "plannedBreakEvenAtR": number,
    "plannedTrailingRule": "your plan, if any",
    "plannedScaleOutAtR": number,
    "invalidationCondition": "what would change your assessment"
  }
}`
        },
        {
          role: 'user',
          content: JSON.stringify({
            nowUnix,
            stage: 'deep_confirmation',
            accountBalance: roundNum(account.balance, 2),
            availableMargin: roundNum(account.available, 2),
            openTradesCount: activeTrades.length,
            openPositions: openPositionSummary,
            excludedPairs: [...openPairs],
            hardLimits: {
              maxConcurrentTrades: cfg.maxConcurrentTrades,
              maxRiskPercent: cfg.maxRiskPercent,
            },
            currencyStrengthMatrix: packCurrencyStrength(currencyStrengthMatrix),
            selectionThought: selection.thought || '',
            candidates: deepMarkets,
          }),
        },
      ];
      const entryMemoryTool: OpenAIToolDef = {
        type: 'function',
        function: {
          name: 'search_trade_lessons',
          description: 'Search up to 5 read-only prior trade lessons for one shortlisted candidate pair and its current market situation. Memory may return no relevant lessons.',
          parameters: {
            type: 'object',
            properties: {
              pair: { type: 'string', enum: deepMarkets.map((market) => market.p) },
              situation: { type: 'string', description: 'Brief market context relevant to the lesson search.' },
            },
            required: ['pair', 'situation'],
            additionalProperties: false,
          },
        },
      };
      let parsed: EntryAiDecision | null = null;
      let jsonRetryUsed = false;
      const searchedLessonPairs = new Set<string>();
      for (let step = 0; step < 5; step++) {
        const response = await callOpenAIChat('workers', entryMessages, {
          tools: [entryMemoryTool],
          temperature: 0.2,
          maxTokens: 4096,
        });
        if (response.toolCalls.length === 0) {
          try {
            parsed = parseOpenAIJsonContent<EntryAiDecision>(response.content);
            break;
          } catch (error) {
            if (jsonRetryUsed) throw error;
            jsonRetryUsed = true;
            entryMessages.push({
              role: 'assistant',
              content: response.content,
            });
            entryMessages.push({
              role: 'user',
              content: 'Your previous reply was not valid JSON. Reply with only the required complete JSON decision object.',
            });
            continue;
          }
        }

        entryMessages.push({
          role: 'assistant',
          content: response.content || null,
          tool_calls: response.toolCalls.map((toolCall) => ({
            id: toolCall.id,
            type: 'function',
            function: { name: toolCall.name, arguments: toolCall.argumentsJson },
          })),
        });
        for (const toolCall of response.toolCalls) {
          let toolResult: unknown;
          if (toolCall.name !== 'search_trade_lessons') {
            toolResult = { error: 'Unsupported read-only memory tool.' };
          } else {
            try {
              const args = parseOpenAIJsonContent<{ pair?: string; situation?: string }>(toolCall.argumentsJson);
              const pair = String(args.pair || '').toUpperCase();
              const situation = String(args.situation || '').trim().slice(0, 800);
              if (!deepMarkets.some((market) => market.p === pair) || !situation) {
                toolResult = { error: 'Search requires a shortlisted candidate pair and a non-empty situation.' };
              } else if (searchedLessonPairs.has(pair)) {
                toolResult = { error: 'Lessons were already searched for this candidate in this decision cycle.' };
              } else {
                searchedLessonPairs.add(pair);
                const lessons = await memoryAgent.querySharedMemory(
                  situation,
                  pair,
                  5,
                  [pair, 'ALL']
                );
                  toolResult = {
                  pair,
                  lessons: lessons.map((lesson) => ({
                    pair: lesson.pair,
                    category: lesson.category,
                    lesson: lesson.lesson,
                    importance: lesson.importance,
                  })),
                };
              }
            } catch (error) {
              toolResult = { error: `Memory search unavailable: ${(error as Error).message}` };
            }
          }
          entryMessages.push({
            role: 'tool',
            tool_call_id: toolCall.id,
            name: toolCall.name,
            content: JSON.stringify(toolResult).slice(0, 5000),
          });
        }
      }
      if (!parsed) throw new Error('Entry Worker did not return a final decision after memory lookup.');
      const allowedPairs = new Set(deepMarkets.map((market) => market.p));
      const suggestedPair = parsed.trade?.pair;
      const selectedTrade = parsed.decision === 'ENTER'
        && parsed.trade
        && suggestedPair
        && allowedPairs.has(suggestedPair)
        && (parsed.trade.direction === 'BUY' || parsed.trade.direction === 'SELL')
        && Number.isFinite(parsed.trade.sl)
        && Number.isFinite(parsed.trade.tp)
        ? parsed.trade
        : null;
      const pairIsAllowed = Boolean(selectedTrade);
      const blockedPair = parsed.decision === 'ENTER' && parsed.trade && !pairIsAllowed ? suggestedPair : null;
      const finalDecision: 'WAIT' | 'ENTER' = selectedTrade ? 'ENTER' : 'WAIT';

      if (blockedPair) {
        writeLog('entry_worker', 'WARN', `Entry blocked: ${blockedPair} was not among the selected candidates.`, {
          candidates: [...allowedPairs],
        });
      }

      const decisionThought = blockedPair
        ? `${parsed.thought || ''} Entry was blocked because ${blockedPair} was not among the selected candidates.`.trim()
        : parsed.thought || 'Analysis complete.';

      const shortlistedPairs = new Set(candidates.map((candidate) => candidate.pair));
      const rejectedPairs = (selection.rejectedPairs || [])
        .map((item) => ({
          pair: String(item.pair || '').toUpperCase() as AssetPair,
          reason: String(item.reason || '').slice(0, 300),
        }))
        .filter((item, index, all) =>
          Boolean(item.reason)
          && ASSETS_24.includes(item.pair)
          && !shortlistedPairs.has(item.pair)
          && all.findIndex((other) => other.pair === item.pair) === index
        )
        .slice(0, 8);
      const entryContext: TradeEntryContext = {
        screenedPairs: scannedPairs,
        screeningThought: (selection.thought || '').slice(0, 1200),
        shortlistedCandidates: candidates.map((candidate) => ({
          pair: candidate.pair,
          directionHint: candidate.directionHint,
          reason: candidate.reason,
        })),
        rejectedPairs,
        analyzedPairs: deepMarkets.map((market) => market.p),
        confirmationReasoning: decisionThought.slice(0, 1600),
        selectedCandidateReason: selectedTrade
          ? candidates.find((candidate) => candidate.pair === selectedTrade.pair)?.reason || ''
          : '',
      };

      recordWorkerThought({
        id: `th_${crypto.randomBytes(5).toString('hex')}`,
        worker: 'entry_worker',
        pair: pairIsAllowed && suggestedPair ? suggestedPair : deepMarkets[0].p,
        mode: cfg.mode,
        action: finalDecision,
        thought: decisionThought,
        createdAt: new Date().toISOString(),
      });

      if (selectedTrade) {
        currentPhase = `Checking risk and preparing ${selectedTrade.direction} ${selectedTrade.pair} entry`;
        this.lastEntryPhase = currentPhase;
        await pluginManager.invokeHook('before_entry_decision', selectedTrade as unknown as Record<string, unknown>);
        const execResult = await this.executeNewTrade({
          pair: selectedTrade.pair,
          direction: selectedTrade.direction,
          sl: selectedTrade.sl,
          tp: selectedTrade.tp,
          requestedRiskPct: selectedTrade.requestedRiskPct,
          entryReasoning: selectedTrade.entryReasoning || decisionThought || 'Autonomous SMC + Psychology Entry',
          smcConfluence: selectedTrade.smcConfluence || ['SMC Structure'],
          candlePsychologyReason: selectedTrade.candlePsychologyReason || 'Buyer/Seller displacement',
          entryContext,
          plannedBreakEvenAtR: selectedTrade.plannedBreakEvenAtR ?? 1.2,
          plannedTrailingRule: selectedTrade.plannedTrailingRule || 'Trail behind swing structure',
          plannedScaleOutAtR: selectedTrade.plannedScaleOutAtR ?? 2.0,
          invalidationCondition: selectedTrade.invalidationCondition || 'Close beyond SL swing',
        });

        if (execResult.opened) {
          openedTrades = 1;
        }
        await pluginManager.invokeHook('after_entry_decision', {
          ...selectedTrade,
          opened: execResult.opened,
          reason: execResult.reason,
        });
      }

      const candidateList = deepMarkets.map((market) => market.p).join(', ');
      runResult = `Scanned ${scannedPairs} pairs; selected ${candidateList}; AI decision ${finalDecision}; opened ${openedTrades} trade(s). ${decisionThought}`.trim();
      writeLog('entry_worker', 'DECISION', decisionThought, {
        decision: finalDecision,
        openedTrades,
        candidates: [...allowedPairs],
      });

      return {
        scannedPairs,
        openedTrades,
        summary: decisionThought,
      };
    } catch (err) {
      const msg = (err as Error).message;
      runResult = `Entry cycle error: ${msg}`;
      writeLog('entry_worker', 'ERROR', 'Entry cycle error', { error: msg, scannedPairs });
      return { scannedPairs, openedTrades: 0, summary: msg };
    } finally {
      this.isEntryRunning = false;
      this.lastEntryResult = `${this.lastEntryPhase}: ${runResult}`;
      this.completeWorkerRun('entry_worker', this.lastEntryResult || runResult);
      this.setStatus(getSystemConfig().paused ? 'paused' : 'idle');
    }
  }

  public async executeNewTrade(input: {
    pair: AssetPair;
    direction: 'BUY' | 'SELL';
    sl: number;
    tp: number;
    requestedRiskPct?: number;
    entryReasoning: string;
    smcConfluence: string[];
    candlePsychologyReason: string;
    entryContext?: TradeEntryContext;
    plannedBreakEvenAtR?: number;
    plannedTrailingRule?: string;
    plannedScaleOutAtR?: number;
    invalidationCondition?: string;
  }): Promise<{ opened: boolean; reason: string; trade?: ActiveTrade }> {
    const cfg = getSystemConfig();
    if (!ASSETS_24.includes(input.pair) || !['BUY', 'SELL'].includes(input.direction)) {
      return { opened: false, reason: 'Trade request contains an unsupported pair or direction.' };
    }
    if (!Number.isFinite(input.sl) || !Number.isFinite(input.tp)) {
      return { opened: false, reason: 'Trade request SL/TP must be finite numbers.' };
    }
    if (input.requestedRiskPct !== undefined && (!Number.isFinite(input.requestedRiskPct) || input.requestedRiskPct <= 0)) {
      return { opened: false, reason: 'Requested risk percentage must be a positive finite number.' };
    }
    if (!capitalClient.isBrokerConfigured(cfg.capitalMode)) {
      return { opened: false, reason: `Capital.com ${cfg.capitalMode} credentials are not configured in .env.` };
    }

    const syncOk = await this.syncBrokerPositions();
    if (!syncOk) return { opened: false, reason: 'Broker positions could not be synchronized; entry is blocked until sync succeeds.' };
    const account = await capitalClient.getAccountSummary(cfg.capitalMode);
    if (!account.brokerConnected || account.balance <= 0) {
      return { opened: false, reason: account.error || 'Capital.com account is unreachable or balance is 0.' };
    }

    const activeTrades = listActiveTrades();
    const existingPairTrade = activeTrades.find((trade) => trade.pair === input.pair);
    if (existingPairTrade) {
      const msg = `Entry blocked: ${input.pair} already has an open ${existingPairTrade.direction} position (${existingPairTrade.size}); manage or close it before opening another.`;
      writeLog('entry_worker', 'WARN', msg, { existingTradeId: existingPairTrade.id });
      return { opened: false, reason: msg };
    }
    const configuredModes = (['demo', 'live'] as const).filter((mode) => capitalClient.isBrokerConfigured(mode));
    if (configuredModes.length > 1 && activeTrades.some((trade) => trade.brokerMode !== cfg.capitalMode)) {
      return { opened: false, reason: 'Open trades exist in another configured broker account; multi-account risk aggregation is unavailable, so entry is blocked.' };
    }
    const rules = await capitalClient.getResolvedMarketRules(cfg.capitalMode, input.pair);
    const tick = await capitalClient.fetchLiveTick(cfg.capitalMode, input.pair);
    if (!tick || tick.mid <= 0) {
      return { opened: false, reason: `Live Capital.com quote unavailable for ${input.pair}.` };
    }

    const entryQuotePrice = input.direction === 'BUY' ? tick.ask : tick.bid;
    const roundedSL = roundPriceToMarketRules(input.sl, rules.decimals, rules.minStepDistance);
    const roundedTP = roundPriceToMarketRules(input.tp, rules.decimals, rules.minStepDistance);

    if (input.direction === 'BUY' && (roundedSL >= entryQuotePrice || roundedTP <= entryQuotePrice)) {
      return { opened: false, reason: `Invalid BUY SL/TP relative to ask ${entryQuotePrice} (SL=${roundedSL}, TP=${roundedTP}).` };
    }
    if (input.direction === 'SELL' && (roundedSL <= entryQuotePrice || roundedTP >= entryQuotePrice)) {
      return { opened: false, reason: `Invalid SELL SL/TP relative to bid ${entryQuotePrice} (SL=${roundedSL}, TP=${roundedTP}).` };
    }

    const minStopDist = getMinStopDistancePoints(entryQuotePrice, rules);
    if (Math.abs(entryQuotePrice - roundedSL) < minStopDist || Math.abs(roundedTP - entryQuotePrice) < minStopDist) {
      return {
        opened: false,
        reason: `SL/TP too close to market for Capital.com minStopOrProfitDistance (${minStopDist.toFixed(rules.decimals)}).`,
      };
    }

    const valuePerPoint = this.getApproxValuePerPoint(input.pair, rules.lotSize);
    const tradeValuePerPoints: Partial<Record<AssetPair, number>> = {};
    for (const openTrade of activeTrades) {
      if (!tradeValuePerPoints[openTrade.pair]) {
        const openRules = await capitalClient.getResolvedMarketRules(openTrade.brokerMode, openTrade.pair);
        tradeValuePerPoints[openTrade.pair] = this.getApproxValuePerPoint(openTrade.pair, openRules.lotSize);
      }
    }

    const gate = evaluateHardRiskGate({
      config: cfg,
      activeTrades,
      accountBalance: account.balance,
      entryPrice: entryQuotePrice,
      stopLoss: roundedSL,
      requestedRiskPct: input.requestedRiskPct,
      spreadCost: tick.spread,
      minDealSize: rules.minDealSize,
      minSizeIncrement: rules.minSizeIncrement,
      valuePerPoint,
      tradeValuePerPoints,
    });

    if (!gate.allowed) {
      writeLog('entry_worker', 'WARN', `Hard Risk Gate blocked ${input.pair} ${input.direction}: ${gate.reason}`);
      return { opened: false, reason: gate.reason };
    }

    const estMarginRequired = entryQuotePrice * gate.computedSize * valuePerPoint * (rules.marginFactor / 100);
    if (account.available > 0 && estMarginRequired > account.available * 0.98) {
      const marginMsg = `Insufficient available Capital.com margin (~$${estMarginRequired.toFixed(2)} needed, $${account.available.toFixed(2)} available).`;
      writeLog('entry_worker', 'WARN', marginMsg);
      return { opened: false, reason: marginMsg };
    }

    this.setStatus('trading', `Executing ${input.direction} ${input.pair}`);
    const modeSpec = MODE_SPECS[cfg.mode];
    const tradeId = `tr_${crypto.randomBytes(6).toString('hex')}`;
    let dealId = '';
    let dealReference = '';
    let fillPrice = entryQuotePrice;

    try {
      const orderRes = await capitalClient.createPosition(cfg.capitalMode, {
        epic: input.pair,
        direction: input.direction,
        size: gate.computedSize,
        stopLevel: roundedSL,
        profitLevel: roundedTP,
      });
      dealReference = orderRes.dealReference;
      const confirm = await capitalClient.getDealConfirmation(cfg.capitalMode, dealReference);
      if (confirm.dealStatus && confirm.dealStatus !== 'ACCEPTED') {
        const rejectReason = `Broker rejected ${input.pair} order: ${confirm.reason || confirm.dealStatus}`;
        writeLog('system', 'WARN', rejectReason, confirm);
        return { opened: false, reason: rejectReason };
      }
      dealId = confirm.affectedDeals?.[0]?.dealId || confirm.dealId || dealReference;
      if (typeof confirm.level === 'number' && confirm.level > 0) {
        fillPrice = roundPriceToMarketRules(confirm.level, rules.decimals, rules.minStepDistance);
      }
    } catch (err) {
      writeLog('system', 'ERROR', `Capital.com createPosition failed for ${input.pair}`, {
        error: (err as Error).message,
      });
      return { opened: false, reason: (err as Error).message };
    }

    const passport: TradePassport = {
      tradeId,
      pair: input.pair,
      direction: input.direction,
      mode: cfg.mode,
      mainTimeframe: modeSpec.mainTf,
      htfBias: input.direction === 'BUY' ? 'bullish' : 'bearish',
      entryReasoning: input.entryReasoning,
      smcConfluence: input.smcConfluence,
      candlePsychologyReason: input.candlePsychologyReason,
      plannedBreakEvenAtR: input.plannedBreakEvenAtR ?? 1.2,
      plannedTrailingRule: input.plannedTrailingRule || 'Trail behind protected structural swing',
      plannedScaleOutAtR: input.plannedScaleOutAtR ?? 2.0,
      invalidationCondition: input.invalidationCondition || 'Close beyond SL',
      initialSL: roundedSL,
      initialTP: roundedTP,
      ...(input.entryContext ? { entryContext: input.entryContext } : {}),
      createdAt: new Date().toISOString(),
    };

    const nowIso = new Date().toISOString();
    const trade: ActiveTrade = {
      id: tradeId,
      dealId,
      dealReference,
      pair: input.pair,
      direction: input.direction,
      size: gate.computedSize,
      entryPrice: fillPrice,
      currentPrice: fillPrice,
      sl: roundedSL,
      tp: roundedTP,
      pnl: 0,
      pnlPoints: 0,
      rMultiple: 0,
      spreadPaid: tick.spread,
      brokerMode: cfg.capitalMode,
      timeframe: modeSpec.mainTf,
      openedAt: nowIso,
      updatedAt: nowIso,
      passport,
    };

    upsertActiveTrade(trade);
    recordAccountSnapshot({
      timestamp: nowIso,
      balance: account.balance,
      equity: account.balance,
      marginUsed: Number(estMarginRequired.toFixed(2)),
      openTradesCount: activeTrades.length + 1,
      exposurePct: gate.projectedTotalExposurePct,
      brokerMode: cfg.capitalMode,
    });

    await pluginManager.invokeHook('on_trade_open', trade as unknown as Record<string, unknown>);
    writeLog('entry_worker', 'DECISION', `Opened ${trade.direction} ${trade.pair} (${trade.size} lots) @ ${fillPrice}`, {
      sl: trade.sl,
      tp: trade.tp,
      dealId,
    });

    this.notifyTradesChanged();
    return { opened: true, reason: 'Trade executed', trade };
  }

  /**
   * Trade Manager Worker:
   * ONLY runs when active trades exist (100% idle otherwise). Every 5 minutes.
   * Reads Trade Passport, Live P&L (points/$ and R), last 5 candles counter-structure, & shared memory.
   */
  public async runManagerCycle(triggerSource = 'scheduled_5m'): Promise<{ managedCount: number; actions: string[] }> {
    await this.syncBrokerPositions();
    const activeTrades = listActiveTrades();
    if (activeTrades.length === 0) {
      this.lastManagerResult = 'No open trades; Manager Worker is idle.';
      this.workerStatuses.manager_worker = { ...this.workerStatuses.manager_worker, running: false, lastResult: this.lastManagerResult };
      this.workerStatusesListeners.forEach((cb) => cb(this.getWorkerStatuses()));
      return { managedCount: 0, actions: ['No open trades; Manager Worker stays asleep.'] };
    }

    if (this.isManagerRunning) {
      return { managedCount: 0, actions: ['Manager Worker already running.'] };
    }
    this.lastManagerResult = 'Checking open trades.';

    this.isManagerRunning = true;
    this.setWorkerRunning('manager_worker', true);
    const cfg = getSystemConfig();
    this.setStatus('thinking', `Managing ${activeTrades.length} open trade(s)`);
    const actions: string[] = [];
    let runResult = 'Manager cycle did not complete.';

    try {
      await pluginManager.invokeHook('on_manager_tick', {
        openCount: activeTrades.length,
        triggerSource,
      });

      const managerSkills = skillManager.getWorkerSkillInstructions('manager_worker');
      const pluginContextExtras = await pluginManager.invokeHook('transform_context', {
        worker: 'manager_worker',
        mode: cfg.mode,
      });
      const workerLlmReady = isEndpointConfigured('workers');

      for (const trade of activeTrades) {
        const tradeModeSpec = resolveTradeModeSpec(trade, cfg.mode);
        const [htfRes, mainRes, ltfRes, hourlyRes, sentRes] = await Promise.all([
          capitalClient.getCandles(trade.brokerMode, trade.pair, tradeModeSpec.htfTf, tradeModeSpec.candleCounts.htf),
          capitalClient.getCandles(trade.brokerMode, trade.pair, trade.timeframe, 100),
          capitalClient.getCandles(trade.brokerMode, trade.pair, tradeModeSpec.ltfTf, tradeModeSpec.candleCounts.ltf),
          capitalClient.getCandles(trade.brokerMode, trade.pair, '1h', 48),
          capitalClient.isBrokerConfigured(trade.brokerMode)
            ? capitalClient.getClientSentiment(trade.brokerMode, trade.pair).catch(() => null)
            : Promise.resolve(null),
        ]);

        if (mainRes.source !== 'capital_api' || mainRes.candles.length === 0) {
          writeLog('manager_worker', 'WARN', `Skipping manager decision on ${trade.pair}: real broker candles unavailable.`);
          actions.push(`${trade.pair}: SKIP_NO_DATA`);
          continue;
        }

        const liveTick =
          (await capitalClient.fetchLiveTick(trade.brokerMode, trade.pair)) ||
          capitalClient.getLiveTick(trade.pair) || {
            pair: trade.pair,
            bid: trade.currentPrice,
            ask: trade.currentPrice,
            mid: trade.currentPrice,
            spread: trade.spreadPaid,
            timestamp: Math.floor(Date.now() / 1000),
          };
        const htfCandles = htfRes.candles.length > 0 ? htfRes.candles : mainRes.candles;
        const ltfCandles = ltfRes.candles.length > 0 ? ltfRes.candles : mainRes.candles.slice(-20);
        const hourlyCandles = hourlyRes.candles.length > 0 ? hourlyRes.candles : htfCandles;

        const htf = analyzeSMC(htfCandles, tradeModeSpec.htfTf);
        const main = analyzeSMC(mainRes.candles, trade.timeframe);
        const ltf = analyzeSMC(ltfCandles, tradeModeSpec.ltfTf);
        const institutionalLevels = computeInstitutionalLevels(hourlyCandles, liveTick.mid);
        const counterCheck = checkCounterStructure(mainRes.candles, trade.direction);
        const sharedLessons = await memoryAgent.getReadOnlyWorkerContext(
          trade.pair,
          `trade_management ${trade.direction} R=${trade.rMultiple} ${counterCheck.summary}`
        );

        let actionTaken = 'HOLD';
        let thoughtText = `Checked ${trade.pair} (${trade.timeframe}) @ ${trade.rMultiple}R (HTF=${htf.trendBias}, LTF=${ltf.trendBias}, delta5=${main.cumulativeDelta5}). ${counterCheck.summary}`;

        let usedLlm = false;
        if (workerLlmReady) {
          try {
            const nowUnix = Math.floor(Date.now() / 1000);
            const spec = capitalClient.getPairSpec(trade.pair);
            const priceDecimals = spec.decimals <= 3 ? spec.decimals + 1 : spec.decimals;

            const parsed = await callOpenAIJsonContent<{
              thought?: string;
              passportAssessment?: string;
              action?: string;
              newSL?: number | null;
              newTP?: number | null;
              reason?: string;
            }>(
              'workers',
              [
                {
                  role: 'system',
                  content: `You are an experienced professional trader responsible for managing the open position described in the user message.
You receive its Trade Passport and current market and position information. Treat the Passport as information about the trade and its original plan; make your own assessment of the current evidence. Analyse the information in the way you judge most appropriate, and check your conclusion carefully before deciding.
Choose the appropriate available action: HOLD, MOVE_SL_TP, or CLOSE_TRADE. Partial close is unavailable. Explain your decision and the main uncertainty.
Shared Read-Only Memory:\n${sharedLessons}\n\nActive Manager Skills:\n${managerSkills}\n\nPlugin Context:\n${JSON.stringify(pluginContextExtras)}

Reply ONLY in JSON:
{
  "passportAssessment": "your assessment of the Passport as past trade context",
  "thought": "your decision reasoning and main uncertainty",
  "action": "HOLD" | "MOVE_SL_TP" | "CLOSE_TRADE",
  "newSL": number | null,
  "newTP": number | null,
  "reason": "..."
}`,
                },
                {
                  role: 'user',
                  content: JSON.stringify({
                    nowUnix,
                    passport: trade.passport,
                    liveState: {
                      entryPrice: roundNum(trade.entryPrice, priceDecimals),
                      currentPrice: roundNum(trade.currentPrice, priceDecimals),
                      bid: roundNum(liveTick.bid, priceDecimals),
                      ask: roundNum(liveTick.ask, priceDecimals),
                      spread: roundNum(liveTick.spread, priceDecimals),
                      sl: roundNum(trade.sl, priceDecimals),
                      tp: roundNum(trade.tp, priceDecimals),
                      pnl: roundNum(trade.pnl, 2),
                      pnlPoints: trade.pnlPoints,
                      rMultiple: trade.rMultiple,
                    },
                    sentiment: sentRes ? [roundNum(sentRes.longPositionPercentage, 1), roundNum(sentRes.shortPositionPercentage, 1)] : null,
                    capabilities: { partialClose: false, slTpMove: true, fullClose: true },
                    candleSlices: MANAGER_CANDLE_SLICES,
                    lv: packInstitutionalLevels(institutionalLevels, priceDecimals),
                    counterLast5: packCounterStructure(counterCheck, nowUnix, priceDecimals),
                    htf: packTimeframeSmc(htf, MANAGER_CANDLE_SLICES.htf, nowUnix, priceDecimals),
                    main: packTimeframeSmc(main, MANAGER_CANDLE_SLICES.main, nowUnix, priceDecimals),
                    ltf: packTimeframeSmc(ltf, MANAGER_CANDLE_SLICES.ltf, nowUnix, priceDecimals),
                  }),
                },
              ],
              { jsonMode: true, temperature: 0.15, maxTokens: 2048 }
            );
            const validActions = ['HOLD', 'MOVE_SL_TP', 'CLOSE_TRADE'];
            if (!parsed || !validActions.includes(parsed.action || '')) {
              throw new Error(`Manager returned unsupported action: ${String(parsed?.action)}`);
            }
            const assessment = String(parsed.passportAssessment || '').slice(0, 600);
            thoughtText = [assessment ? `Passport check: ${assessment}` : '', parsed.thought || '']
              .filter(Boolean)
              .join(' ')
              .trim() || thoughtText;
            actionTaken = parsed.action as 'HOLD' | 'MOVE_SL_TP' | 'CLOSE_TRADE';
            usedLlm = true;

            if (actionTaken === 'MOVE_SL_TP') {
              const newSL = parsed.newSL ?? trade.sl;
              const newTP = parsed.newTP ?? trade.tp;
              if (!Number.isFinite(newSL) || !Number.isFinite(newTP)) {
                throw new Error('Manager returned non-finite SL/TP values.');
              }
              if (newSL !== trade.sl || newTP !== trade.tp) {
                await this.modifyTradeSLTP(
                  trade,
                  newSL,
                  newTP,
                  parsed.reason || 'AI Dynamic Management'
                );
              }
            } else if (actionTaken === 'CLOSE_TRADE') {
              const exitPrice = trade.direction === 'BUY' ? liveTick.bid : liveTick.ask;
              const estimate = await this.estimateTradePnl(trade, exitPrice);
              await this.finalizeTradeClose(
                trade,
                exitPrice,
                estimate.pnl,
                estimate.rMultiple,
                parsed.reason || 'AI Manager Exit'
              );
            }
          } catch (llmErr) {
            writeLog('manager_worker', 'WARN', `Manager LLM fallback to deterministic Trade Passport on ${trade.pair}`, {
              error: (llmErr as Error).message,
            });
          }
        }

        if (!usedLlm) {
          // Deterministic passport-respecting protection when LLM is unavailable or errors
          let activeTradeRef = trade;
          const riskDist = Math.abs(trade.entryPrice - trade.passport.initialSL);
          if (trade.rMultiple >= trade.passport.plannedBreakEvenAtR) {
            const beLevel =
              trade.direction === 'BUY'
                ? trade.entryPrice + trade.spreadPaid
                : trade.entryPrice - trade.spreadPaid;
            const needsBE =
              (trade.direction === 'BUY' && trade.sl < beLevel) ||
              (trade.direction === 'SELL' && trade.sl > beLevel);
            if (needsBE) {
              activeTradeRef = await this.modifyTradeSLTP(activeTradeRef, beLevel, activeTradeRef.tp, 'Passport Break-Even Triggered');
              actionTaken = 'MOVE_BE';
              thoughtText = `Moved SL to Break-Even (${activeTradeRef.sl}) at +${trade.rMultiple}R per Trade Passport.`;
            }
          }
          if (counterCheck.hasOppositeCHoCH && trade.rMultiple > 0.3 && riskDist > 0) {
            const lockSL =
              trade.direction === 'BUY'
                ? trade.entryPrice + riskDist * Math.max(0.25, trade.rMultiple * 0.5)
                : trade.entryPrice - riskDist * Math.max(0.25, trade.rMultiple * 0.5);
            const improvesStop =
              (trade.direction === 'BUY' && lockSL > activeTradeRef.sl && lockSL < liveTick.bid) ||
              (trade.direction === 'SELL' && lockSL < activeTradeRef.sl && lockSL > liveTick.ask);
            if (improvesStop) {
              activeTradeRef = await this.modifyTradeSLTP(activeTradeRef, lockSL, activeTradeRef.tp, 'Counter CHoCH Profit Lock');
              actionTaken = 'LOCK_PROFIT';
              thoughtText = `Counter CHoCH detected in last 5 candles; locked profit SL=${activeTradeRef.sl}.`;
            }
          }
        }

        recordWorkerThought({
          id: `th_${crypto.randomBytes(5).toString('hex')}`,
          worker: 'manager_worker',
          pair: trade.pair,
          mode: tradeModeSpec.id,
          action: actionTaken,
          thought: thoughtText,
          createdAt: new Date().toISOString(),
        });
        writeLog('manager_worker', 'DECISION', `[${trade.pair}] ${actionTaken}: ${thoughtText}`);
        actions.push(`${trade.pair}: ${actionTaken}`);
      }

      runResult = `${activeTrades.length} trade(s) checked. ${actions.join('; ') || 'No management action required.'}`;
      return { managedCount: activeTrades.length, actions };
    } catch (err) {
      runResult = `Manager cycle error: ${(err as Error).message}`;
      writeLog('manager_worker', 'ERROR', 'Manager Worker cycle error', { error: (err as Error).message });
      return { managedCount: activeTrades.length, actions };
    } finally {
      this.isManagerRunning = false;
      this.lastManagerRunAt = Date.now();
      this.completeWorkerRun('manager_worker', runResult);
      this.setStatus(getSystemConfig().paused ? 'paused' : 'idle');
    }
  }

  public async modifyTradeSLTP(trade: ActiveTrade, newSL: number, newTP: number, reason: string): Promise<ActiveTrade> {
    if (!Number.isFinite(newSL) || !Number.isFinite(newTP)) {
      throw new Error('Modified SL/TP must be finite numbers.');
    }
    await pluginManager.invokeHook('before_trade_modify', { tradeId: trade.id, newSL, newTP, reason });
    const rules = await capitalClient.getResolvedMarketRules(trade.brokerMode, trade.pair);
    const roundedSL = roundPriceToMarketRules(newSL, rules.decimals, rules.minStepDistance);
    const roundedTP = roundPriceToMarketRules(newTP, rules.decimals, rules.minStepDistance);
    const tick = capitalClient.getLiveTick(trade.pair);
    const refPrice = tick ? (trade.direction === 'BUY' ? tick.bid : tick.ask) : trade.currentPrice;
    const minDist = getMinStopDistancePoints(refPrice, rules);

    const correctSide = trade.direction === 'BUY'
      ? roundedSL < refPrice && roundedTP > refPrice
      : roundedSL > refPrice && roundedTP < refPrice;
    if (!correctSide) {
      throw new Error(`Modified SL/TP are on the wrong side of ${trade.direction} live price (${refPrice}).`);
    }
    if (
      Math.abs(refPrice - roundedSL) < minDist ||
      Math.abs(roundedTP - refPrice) < minDist
    ) {
      throw new Error(`Modified SL/TP too close to live price (${refPrice}) for Capital.com minStopOrProfitDistance (${minDist}).`);
    }

    await capitalClient.updatePosition(trade.brokerMode, trade.dealId, {
      stopLevel: roundedSL,
      profitLevel: roundedTP,
    });

    const updated: ActiveTrade = {
      ...trade,
      sl: roundedSL,
      tp: roundedTP,
      updatedAt: new Date().toISOString(),
    };
    upsertActiveTrade(updated);
    await pluginManager.invokeHook('after_trade_modify', { tradeId: trade.id, newSL: roundedSL, newTP: roundedTP, reason });
    writeLog('manager_worker', 'INFO', `Updated SL/TP on ${trade.pair} (${reason})`, { newSL: roundedSL, newTP: roundedTP });
    this.notifyTradesChanged();
    return updated;
  }

  /**
   * Capital.com returns the executed close level and the realized profit in the deal
   * confirmation. That is the only authoritative source; local tick estimates drift from
   * the actual fill (spread, slippage, timing) and previously recorded a wrong P&L.
   */
  private async readBrokerCloseResult(
    trade: ActiveTrade,
    estimatedExitPrice: number,
    estimatedPnl: number,
    estimatedR: number
  ): Promise<{ exitPrice: number; realizedPnl: number; rMultiple: number; brokerConfirmed: boolean }> {
    const estimate = { exitPrice: estimatedExitPrice, realizedPnl: estimatedPnl, rMultiple: estimatedR, brokerConfirmed: false };
    let dealReference = '';
    try {
      const closeResult = await capitalClient.closePosition(trade.brokerMode, trade.dealId);
      dealReference = String(closeResult?.dealReference || '');
    } catch (err) {
      writeLog('manager_worker', 'ERROR', `Broker close failed for ${trade.pair}`, { error: (err as Error).message });
      throw err;
    }
    if (!dealReference) return estimate;

    try {
      const confirmation = await capitalClient.getDealConfirmation(trade.brokerMode, dealReference);
      const closedStatus = String(confirmation?.status || '').toUpperCase() === 'CLOSED'
        || String(confirmation?.dealStatus || '').toUpperCase() === 'CLOSED'
        || (confirmation?.affectedDeals || []).some((deal) => String(deal?.status).toUpperCase() === 'CLOSED');
      if (!closedStatus) {
        writeLog('manager_worker', 'WARN', `Broker close confirmation for ${trade.pair} was not CLOSED; keeping estimated P&L.`);
        return estimate;
      }
      const brokerLevel = confirmation.level;
      const brokerProfit = confirmation.profit;
      const exitPrice = typeof brokerLevel === 'number' && Number.isFinite(brokerLevel) && brokerLevel > 0
        ? brokerLevel
        : estimatedExitPrice;
      if (typeof brokerProfit !== 'number' || !Number.isFinite(brokerProfit)) {
        writeLog('manager_worker', 'WARN', `Broker close confirmation for ${trade.pair} had no profit value; keeping estimated P&L.`);
        return { ...estimate, exitPrice, brokerConfirmed: false };
      }
      const realizedPnl = Number(brokerProfit.toFixed(2));
      const riskDistance = Math.max(Math.abs(trade.entryPrice - trade.passport.initialSL), 1e-9);
      const priceDiff = trade.direction === 'BUY' ? exitPrice - trade.entryPrice : trade.entryPrice - exitPrice;
      const rMultiple = trade.riskUnknown ? 0 : Number((priceDiff / riskDistance).toFixed(2));
      return { exitPrice, realizedPnl, rMultiple, brokerConfirmed: true };
    } catch (err) {
      writeLog('manager_worker', 'WARN', `Broker close confirmation unreadable for ${trade.pair}; keeping estimated P&L.`, {
        error: (err as Error).message,
      });
      return estimate;
    }
  }

  public async finalizeTradeClose(
    trade: ActiveTrade,
    estimatedExitPrice: number,
    estimatedPnl: number,
    estimatedR: number,
    closeReason: string,
    skipBrokerClose = false
  ): Promise<ClosedTrade> {
    let exitPrice = estimatedExitPrice;
    let realizedPnl = estimatedPnl;
    let rMultiple = estimatedR;

    if (!skipBrokerClose) {
      const brokerResult = await this.readBrokerCloseResult(trade, estimatedExitPrice, estimatedPnl, estimatedR);
      exitPrice = brokerResult.exitPrice;
      realizedPnl = brokerResult.realizedPnl;
      rMultiple = brokerResult.rMultiple;
      if (!brokerResult.brokerConfirmed) {
        writeLog('manager_worker', 'WARN', `Closed ${trade.pair} using estimated P&L; broker confirmation was unavailable.`);
      }
    }

    const closed = closeTradeInDb(trade, exitPrice, realizedPnl, rMultiple, closeReason);
    const acc = await capitalClient.getAccountSummary(trade.brokerMode);
    recordAccountSnapshot({
      timestamp: closed.closedAt,
      balance: acc.balance,
      equity: acc.balance,
      marginUsed: 0,
      openTradesCount: listActiveTrades().length,
      exposurePct: 0,
      brokerMode: trade.brokerMode,
    });

    await pluginManager.invokeHook('on_trade_close', closed as unknown as Record<string, unknown>);
    writeLog('manager_worker', 'DECISION', `Closed ${trade.pair} ${trade.direction} (${closeReason}) PnL=${realizedPnl} (${rMultiple}R)`);

    // Distill closed trade into shared memory (read by both Assistant & Workers)
    void memoryAgent.distillClosedTradeLesson(
      `Pair: ${closed.pair}, Dir: ${closed.direction}, PnL: ${closed.realizedPnl}, R: ${closed.rMultiple}, Reason: ${closeReason}, EntryReason: ${trade.passport.entryReasoning}`,
      closed.pair
    );

    this.notifyTradesChanged();
    return closed;
  }
}

export const tradingWorkers = new TradingWorkersEngine();
