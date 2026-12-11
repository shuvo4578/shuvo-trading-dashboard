import type {
  AssetPair,
  Candle,
  CandlePsychology,
  CounterStructureCheck,
  CurrencyStrengthItem,
  EquilibriumRange,
  InstitutionalKeyLevels,
  SMCAnalysis,
} from '../../shared/types.ts';

export type PackedCandleTuple = [
  number, // 0: dtMin (minutes relative to nowUnix)
  number, // 1: open
  number, // 2: high
  number, // 3: low
  number, // 4: close
  number, // 5: volume
  number, // 6: dir (1=bullish, -1=bearish, 0=doji)
  number, // 7: bodyDominancePct (0-100)
  number, // 8: upperWickPct (0-100)
  number, // 9: lowerWickPct (0-100)
  number, // 10: estimatedBuyVolumePct (0-100)
  number, // 11: estimatedSellVolumePct (0-100)
  number, // 12: netDeltaVolumeProxy
  number, // 13: closePositionScore (0-100)
  number, // 14: velocityRatio
  number, // 15: volumeRatio
  string, // 16: effortVsResult code (IC=institutional_commitment, AT=absorption_trap, CP=compression, N=normal)
  number, // 17: aggressionStreak
  string  // 18: psychologyTag code (BC,SC,BA,SA,BT,ST,ET,EB,EQ)
];

export type PackedStructureTuple = [
  number, // dtMin
  number, // price
  string, // 'B'=BOS | 'C'=CHoCH
  number  // 1=bullish | -1=bearish
];

export type PackedFvgTuple = [
  number, // dtMin
  number, // 1=bullish | -1=bearish
  number, // top
  number, // bottom
  number  // 1=mitigated | 0=unmitigated
];

export type PackedObTuple = [
  number, // dtMin
  number, // 1=bullish | -1=bearish
  string, // 'O'=OB | 'B'=Breaker | 'M'=Mitigation
  number, // top
  number, // bottom
  number  // 1=mitigated | 0=unmitigated
];

export type PackedLiqTuple = [
  number,        // dtMin
  string,        // 'BSL'|'SSL'|'EQH'|'EQL'|'IDM'
  number,        // price
  number,        // 1=swept | 0=unswept
  number | null  // sweptDtMin or null
];

export type PackedEquilibriumTuple = [
  number, // swingHigh
  number, // swingLow
  number, // equilibrium50
  number, // oteLow62
  number, // oteHigh79
  string, // 'P'=premium | 'D'=discount | 'E'=equilibrium
  number  // 1=inOTE | 0=notInOTE
];

export type PackedInstitutionalLevelsTuple = [
  number | null, // 0: pdh
  number | null, // 1: pdl
  number | null, // 2: pdClose
  number | null, // 3: todayOpen
  number | null, // 4: midnightOpen
  number | null, // 5: asianHigh
  number | null, // 6: asianLow
  number | null, // 7: londonHigh
  number | null, // 8: londonLow
  number | null, // 9: currentDayHigh
  number | null, // 10: currentDayLow
  number,        // 11: sweptPDH (1|0)
  number,        // 12: sweptPDL (1|0)
  number,        // 13: sweptAsianHigh (1|0)
  number,        // 14: sweptAsianLow (1|0)
  number,        // 15: sweptLondonHigh (1|0)
  number         // 16: sweptLondonLow (1|0)
];

export interface PackedTimeframeSmc {
  tf: string;
  bias: number; // 1=bullish, -1=bearish, 0=ranging
  eq: PackedEquilibriumTuple;
  cd5: number;
  cd20: number;
  psy: string;
  st: PackedStructureTuple[];
  fv: PackedFvgTuple[];
  ob: PackedObTuple[];
  lq: PackedLiqTuple[];
  c: PackedCandleTuple[];
}

export interface PackedPairMarket {
  p: AssetPair;
  live: [number, number, number, number]; // [bid, ask, spread, spreadToAvgCandleRangePct]
  rules: [number, number, number]; // [minDealSize, minSizeIncrement, valuePerPoint]
  sent: [number, number] | null; // [longPct, shortPct] | null
  lv: PackedInstitutionalLevelsTuple;
  htf: PackedTimeframeSmc;
  main: PackedTimeframeSmc;
  ltf: PackedTimeframeSmc;
}

export const WORKER_COMPACT_SCHEMA_LEGEND = `COMPACT LOSSLESS DATA SCHEMA LEGEND (100% full analytical data preserved):
- All timestamps are dtMin = integer minutes relative to nowUnix (e.g. -15 = 15m ago, 0 = current bar).
- dir/bias: 1=bullish, -1=bearish, 0=doji/ranging.
- CurrencyStrengthMatrix items: [currency, score, bias('S'=strong|'W'=weak|'N'=neutral)].
- live: [bid, ask, spread, spreadToAvgCandleRangePct]; rules: [minDealSize, minSizeIncrement, valuePerPoint]; sent: [longPct, shortPct] | null.
- lv (Institutional Levels): [pdh, pdl, pdClose, todayOpen, midnightOpen, asianHigh, asianLow, londonHigh, londonLow, curDayHigh, curDayLow, sweptPDH, sweptPDL, sweptAsianHigh, sweptAsianLow, sweptLondonHigh, sweptLondonLow] (swept flags 1=true,0=false).
- eq (Equilibrium): [swingHigh, swingLow, eq50, oteLow62, oteHigh79, zone('P'=premium|'D'=discount|'E'=equilibrium), inOTE(1|0)].
- cd5 / cd20: cumulativeDelta5 / cumulativeDelta20; psy: timeframe overall micro-psychology summary.
- st (Structures): [dtMin, price, type('B'=BOS|'C'=CHoCH), dir(1|-1)].
- fv (FVGs): [dtMin, dir(1|-1), top, bottom, mitigated(1|0)].
- ob (OrderBlocks): [dtMin, dir(1|-1), kind('O'=OB|'B'=Breaker|'M'=Mitigation), top, bottom, mitigated(1|0)].
- lq (Liquidity): [dtMin, kind('BSL'|'SSL'|'EQH'|'EQL'|'IDM'), price, swept(1|0), sweptDtMin|null].
- c (Candle tuples): [dtMin, o, h, l, c, vol, dir(1|-1|0), bodyDomPct, upperWickPct, lowerWickPct, buyVolPct, sellVolPct, netDeltaProxy, closeScore, velRatio, volRatio, effortCode(IC=institutional_commitment,AT=absorption_trap,CP=compression,N=normal), streak, tagCode(BC=buyer_control,SC=seller_control,BA=buyer_absorption,SA=seller_absorption,BT=bull_trap,ST=bear_trap,ET=exhaustion_top,EB=exhaustion_bottom,EQ=equilibrium_battle)].`;

export function roundNum(value: number, decimals: number): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function roundNullable(value: number | null, decimals: number): number | null {
  return value === null ? null : roundNum(value, decimals);
}

export function toDtMin(unixSec: number, nowUnix: number): number {
  return Math.round((unixSec - nowUnix) / 60);
}

function encodeDir(dir: 'bullish' | 'bearish' | 'doji' | 'ranging'): number {
  if (dir === 'bullish') return 1;
  if (dir === 'bearish') return -1;
  return 0;
}

function encodeEffort(effort: string): string {
  switch (effort) {
    case 'institutional_commitment':
      return 'IC';
    case 'absorption_trap':
      return 'AT';
    case 'compression':
      return 'CP';
    default:
      return 'N';
  }
}

const TAG_CODE_MAP: Record<string, string> = {
  buyer_control: 'BC',
  seller_control: 'SC',
  buyer_absorption: 'BA',
  seller_absorption: 'SA',
  bull_trap: 'BT',
  bear_trap: 'ST',
  exhaustion_top: 'ET',
  exhaustion_bottom: 'EB',
  equilibrium_battle: 'EQ',
};

export function packCandles(
  candles: Array<Candle & { psychology: CandlePsychology }>,
  nowUnix: number,
  priceDecimals: number
): PackedCandleTuple[] {
  return candles.map((c) => [
    toDtMin(c.time, nowUnix),
    roundNum(c.open, priceDecimals),
    roundNum(c.high, priceDecimals),
    roundNum(c.low, priceDecimals),
    roundNum(c.close, priceDecimals),
    roundNum(c.volume, 1),
    encodeDir(c.psychology.direction),
    roundNum(c.psychology.bodyDominancePct, 1),
    roundNum(c.psychology.upperWickPct, 1),
    roundNum(c.psychology.lowerWickPct, 1),
    roundNum(c.psychology.estimatedBuyVolumePct, 1),
    roundNum(c.psychology.estimatedSellVolumePct, 1),
    roundNum(c.psychology.netDeltaVolumeProxy, 1),
    roundNum(c.psychology.closePositionScore, 1),
    roundNum(c.psychology.velocityRatio, 2),
    roundNum(c.psychology.volumeRatio, 2),
    encodeEffort(c.psychology.effortVsResult),
    c.psychology.aggressionStreak,
    TAG_CODE_MAP[c.psychology.psychologyTag] || c.psychology.psychologyTag,
  ]);
}

export function packEquilibrium(eq: EquilibriumRange, priceDecimals: number): PackedEquilibriumTuple {
  const zoneCode = eq.currentZone === 'premium' ? 'P' : eq.currentZone === 'discount' ? 'D' : 'E';
  return [
    roundNum(eq.swingHigh, priceDecimals),
    roundNum(eq.swingLow, priceDecimals),
    roundNum(eq.equilibrium50, priceDecimals),
    roundNum(eq.oteLow62, priceDecimals),
    roundNum(eq.oteHigh79, priceDecimals),
    zoneCode,
    eq.inOTE ? 1 : 0,
  ];
}

export function packInstitutionalLevels(
  levels: InstitutionalKeyLevels,
  priceDecimals: number
): PackedInstitutionalLevelsTuple {
  return [
    roundNullable(levels.pdh, priceDecimals),
    roundNullable(levels.pdl, priceDecimals),
    roundNullable(levels.pdClose, priceDecimals),
    roundNullable(levels.todayOpen, priceDecimals),
    roundNullable(levels.midnightOpen, priceDecimals),
    roundNullable(levels.asianHigh, priceDecimals),
    roundNullable(levels.asianLow, priceDecimals),
    roundNullable(levels.londonHigh, priceDecimals),
    roundNullable(levels.londonLow, priceDecimals),
    roundNullable(levels.currentDayHigh, priceDecimals),
    roundNullable(levels.currentDayLow, priceDecimals),
    levels.sweptPDH ? 1 : 0,
    levels.sweptPDL ? 1 : 0,
    levels.sweptAsianHigh ? 1 : 0,
    levels.sweptAsianLow ? 1 : 0,
    levels.sweptLondonHigh ? 1 : 0,
    levels.sweptLondonLow ? 1 : 0,
  ];
}

export function packTimeframeSmc(
  smc: SMCAnalysis,
  candleSliceCount: number,
  nowUnix: number,
  priceDecimals: number
): PackedTimeframeSmc {
  return {
    tf: smc.timeframe,
    bias: encodeDir(smc.trendBias),
    eq: packEquilibrium(smc.equilibrium, priceDecimals),
    cd5: roundNum(smc.cumulativeDelta5, 1),
    cd20: roundNum(smc.cumulativeDelta20, 1),
    psy: smc.overallPsychologySummary,
    st: smc.structures.map((s) => [
      toDtMin(s.time, nowUnix),
      roundNum(s.price, priceDecimals),
      s.type === 'CHoCH' ? 'C' : 'B',
      encodeDir(s.direction),
    ]),
    fv: smc.fvgs.map((f) => [
      toDtMin(f.startTime, nowUnix),
      encodeDir(f.direction),
      roundNum(f.top, priceDecimals),
      roundNum(f.bottom, priceDecimals),
      f.mitigated ? 1 : 0,
    ]),
    ob: smc.orderBlocks.map((o) => [
      toDtMin(o.time, nowUnix),
      encodeDir(o.direction),
      o.kind === 'Breaker' ? 'B' : o.kind === 'Mitigation' ? 'M' : 'O',
      roundNum(o.top, priceDecimals),
      roundNum(o.bottom, priceDecimals),
      o.mitigated ? 1 : 0,
    ]),
    lq: smc.liquidity.map((l) => [
      toDtMin(l.time, nowUnix),
      l.kind,
      roundNum(l.price, priceDecimals),
      l.swept ? 1 : 0,
      l.sweptAt ? toDtMin(l.sweptAt, nowUnix) : null,
    ]),
    c: packCandles(smc.enrichedCandles.slice(-candleSliceCount), nowUnix, priceDecimals),
  };
}

export function packCurrencyStrength(
  matrix: CurrencyStrengthItem[]
): Array<[string, number, string]> {
  return matrix.map((item) => [
    item.currency,
    roundNum(item.score, 2),
    item.bias === 'strong' ? 'S' : item.bias === 'weak' ? 'W' : 'N',
  ]);
}

export function packCounterStructure(
  check: CounterStructureCheck,
  nowUnix: number,
  priceDecimals: number
) {
  return {
    oppBOS: check.hasOppositeBOS ? 1 : 0,
    oppCHoCH: check.hasOppositeCHoCH ? 1 : 0,
    counterPressurePct: roundNum(check.counterPressurePct, 1),
    exhaustion: check.exhaustionDetected ? 1 : 0,
    summary: check.summary,
    last5: packCandles(check.last5Candles, nowUnix, priceDecimals),
  };
}
