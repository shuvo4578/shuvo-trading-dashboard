import type { ActiveTrade, AssetPair, SystemConfig } from '../../shared/types.ts';

export interface RiskGateInput {
  config: SystemConfig;
  activeTrades: ActiveTrade[];
  accountBalance: number;
  entryPrice: number;
  stopLoss: number;
  requestedRiskPct?: number;
  spreadCost?: number;
  minDealSize?: number;
  minSizeIncrement?: number;
  valuePerPoint?: number;
  tradeValuePerPoints?: Partial<Record<AssetPair, number>>;
}

export interface RiskGateResult {
  allowed: boolean;
  reason: string;
  computedSize: number;
  projectedTotalExposurePct: number;
  tradeRiskPct: number;
}

/**
 * Unbreakable Hard Risk Gate enforcing ONLY the 2 strict hard limits:
 * 1. Max Concurrent Trades Limit
 * 2. Max % Balance Risk / Exposure Limit
 */
export function evaluateHardRiskGate(input: RiskGateInput): RiskGateResult {
  const {
    config,
    activeTrades,
    accountBalance,
    entryPrice,
    stopLoss,
    requestedRiskPct,
    spreadCost = 0,
    minDealSize = 0.01,
    minSizeIncrement = 0.01,
    valuePerPoint = 1,
    tradeValuePerPoints,
  } = input;

  if (accountBalance <= 0) {
    return {
      allowed: false,
      reason: 'Account balance must be positive.',
      computedSize: 0,
      projectedTotalExposurePct: 100,
      tradeRiskPct: 0,
    };
  }

  const unknownRiskTrade = activeTrades.find((trade) => trade.riskUnknown || trade.passport.riskUnknown);
  if (unknownRiskTrade) {
    return {
      allowed: false,
      reason: `Risk is unknown for broker trade ${unknownRiskTrade.pair}; review its stop loss before opening another trade.`,
      computedSize: 0,
      projectedTotalExposurePct: calculateCurrentExposurePct(activeTrades, accountBalance, valuePerPoint, tradeValuePerPoints),
      tradeRiskPct: 0,
    };
  }

  if (activeTrades.length >= config.maxConcurrentTrades) {
    return {
      allowed: false,
      reason: `Hard limit reached: ${activeTrades.length}/${config.maxConcurrentTrades} concurrent trades already open.`,
      computedSize: 0,
      projectedTotalExposurePct: calculateCurrentExposurePct(activeTrades, accountBalance, valuePerPoint, tradeValuePerPoints),
      tradeRiskPct: 0,
    };
  }

  const currentExposurePct = calculateCurrentExposurePct(activeTrades, accountBalance, valuePerPoint, tradeValuePerPoints);
  const remainingRiskPct = Math.max(0, config.maxRiskPercent - currentExposurePct);

  if (remainingRiskPct <= 0.05) {
    return {
      allowed: false,
      reason: `Hard exposure limit reached: ${currentExposurePct.toFixed(2)}% used of ${config.maxRiskPercent}% max.`,
      computedSize: 0,
      projectedTotalExposurePct: currentExposurePct,
      tradeRiskPct: 0,
    };
  }

  const stopDistance = Math.abs(entryPrice - stopLoss);
  if (stopDistance <= 0) {
    return {
      allowed: false,
      reason: 'Stop Loss must differ from Entry Price.',
      computedSize: 0,
      projectedTotalExposurePct: currentExposurePct,
      tradeRiskPct: 0,
    };
  }

  const targetTradeRiskPct = Math.min(
    remainingRiskPct,
    requestedRiskPct && requestedRiskPct > 0 ? requestedRiskPct : config.maxRiskPercent / Math.max(config.maxConcurrentTrades, 1)
  );

  const riskBudgetCash = accountBalance * (targetTradeRiskPct / 100);
  const effectiveStopWithSpread = stopDistance + Math.max(0, spreadCost);
  const rawSize = riskBudgetCash / (effectiveStopWithSpread * valuePerPoint);

  const step = Math.max(minSizeIncrement, 1e-8);
  const snappedSize = Number((Math.floor(rawSize / step + 1e-9) * step).toFixed(8));
  const computedSize = Math.max(minDealSize, snappedSize);
  const actualRiskCash = computedSize * effectiveStopWithSpread * valuePerPoint;
  const actualTradeRiskPct = (actualRiskCash / accountBalance) * 100;
  const projectedTotalExposurePct = currentExposurePct + actualTradeRiskPct;

  if (projectedTotalExposurePct > config.maxRiskPercent + 0.05) {
    return {
      allowed: false,
      reason: `Minimum size (${computedSize}) risk ${actualTradeRiskPct.toFixed(2)}% pushes total exposure (${projectedTotalExposurePct.toFixed(2)}%) above hard cap ${config.maxRiskPercent}%.`,
      computedSize: 0,
      projectedTotalExposurePct,
      tradeRiskPct: actualTradeRiskPct,
    };
  }

  return {
    allowed: true,
    reason: 'Approved within both hard limits.',
    computedSize,
    projectedTotalExposurePct: Number(projectedTotalExposurePct.toFixed(2)),
    tradeRiskPct: Number(actualTradeRiskPct.toFixed(2)),
  };
}

export function calculateCurrentExposurePct(
  activeTrades: ActiveTrade[],
  accountBalance: number,
  defaultValuePerPoint = 1,
  tradeValuePerPoints?: Partial<Record<AssetPair, number>>
): number {
  if (accountBalance <= 0) return 0;
  const totalRiskCash = activeTrades.reduce((sum, t) => {
    const isProtected =
      (t.direction === 'BUY' && t.sl >= t.entryPrice) ||
      (t.direction === 'SELL' && t.sl <= t.entryPrice);
    if (isProtected) return sum;
    const dist = Math.abs(t.entryPrice - t.sl);
    const tradeVpp = tradeValuePerPoints?.[t.pair] ?? defaultValuePerPoint;
    return sum + dist * t.size * tradeVpp;
  }, 0);
  return Number(((totalRiskCash / accountBalance) * 100).toFixed(2));
}
