export const ASSETS_24 = [
  'AUDCAD', 'AUDJPY', 'AUDUSD', 'BTCUSD', 'ETHUSD', 'EURAUD',
  'EURCAD', 'EURCHF', 'EURGBP', 'EURJPY', 'EURNZD', 'EURUSD',
  'GBPAUD', 'GBPCAD', 'GBPCHF', 'GBPJPY', 'GBPNZD', 'GBPUSD',
  'NZDUSD', 'USDCAD', 'USDCHF', 'USDJPY', 'XAGUSD', 'XAUUSD',
] as const;

export type AssetPair = (typeof ASSETS_24)[number];

export type TradingMode = 'scalping' | 'intraday' | 'swing';
export type CapitalMode = 'demo' | 'live';
export type ThemeId = 'cyan_neon' | 'emerald_matrix' | 'violet_nebula' | 'solar_crimson';
export type AgentStatus = 'idle' | 'scanning' | 'thinking' | 'trading' | 'paused';
export type WorkerId = 'entry_worker' | 'manager_worker';
export interface WorkerRunStatus {
  running: boolean;
  startedAt: string | null;
  completedAt: string | null;
  lastResult: string | null;
}
export type WorkerStatuses = Record<WorkerId, WorkerRunStatus>;
export type TimeframeLabel = '1m' | '5m' | '15m' | '1h' | '4h' | '1d';

export interface ModeSpec {
  id: TradingMode;
  label: string;
  mainTf: TimeframeLabel;
  htfTf: TimeframeLabel;
  ltfTf: TimeframeLabel;
  mainCapRes: string;
  htfCapRes: string;
  ltfCapRes: string;
  intervalMs: number;
  candleCounts: {
    htf: 50;
    main: 100;
    ltf: 20;
  };
}

export const TF_SECONDS: Record<TimeframeLabel, number> = {
  '1m': 60,
  '5m': 300,
  '15m': 900,
  '1h': 3600,
  '4h': 14400,
  '1d': 86400,
};

export const MODE_SPECS: Record<TradingMode, ModeSpec> = {
  scalping: {
    id: 'scalping',
    label: 'Scalping',
    mainTf: '5m',
    htfTf: '1h',
    ltfTf: '1m',
    mainCapRes: 'MINUTE_5',
    htfCapRes: 'HOUR',
    ltfCapRes: 'MINUTE',
    intervalMs: 5 * 60 * 1000,
    candleCounts: { htf: 50, main: 100, ltf: 20 },
  },
  intraday: {
    id: 'intraday',
    label: 'Intraday',
    mainTf: '15m',
    htfTf: '4h',
    ltfTf: '5m',
    mainCapRes: 'MINUTE_15',
    htfCapRes: 'HOUR_4',
    ltfCapRes: 'MINUTE_5',
    intervalMs: 15 * 60 * 1000,
    candleCounts: { htf: 50, main: 100, ltf: 20 },
  },
  swing: {
    id: 'swing',
    label: 'Swing',
    mainTf: '4h',
    htfTf: '1d',
    ltfTf: '1h',
    mainCapRes: 'HOUR_4',
    htfCapRes: 'DAY',
    ltfCapRes: 'HOUR',
    intervalMs: 4 * 60 * 60 * 1000,
    candleCounts: { htf: 50, main: 100, ltf: 20 },
  },
};

export interface Candle {
  time: number; // Unix seconds
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export type PsychologyTag =
  | 'buyer_control'
  | 'seller_control'
  | 'buyer_absorption'
  | 'seller_absorption'
  | 'bull_trap'
  | 'bear_trap'
  | 'exhaustion_top'
  | 'exhaustion_bottom'
  | 'equilibrium_battle';

export type EffortResultTag =
  | 'institutional_commitment'
  | 'absorption_trap'
  | 'compression'
  | 'normal';

export interface CandlePsychology {
  time: number;
  direction: 'bullish' | 'bearish' | 'doji';
  totalRange: number;
  bodySize: number;
  bodyDominancePct: number;
  upperWickPct: number; // Selling pressure / supply rejection
  lowerWickPct: number; // Buying pressure / demand absorption
  closePositionScore: number; // 0 (closed at low / sellers won) -> 100 (closed at high / buyers won)
  velocityRatio: number; // current range vs 20-candle avg range
  volumeRatio: number; // current volume vs 20-candle avg volume
  effortVsResult: EffortResultTag;
  aggressionStreak: number; // +N consecutive bullish, -N consecutive bearish
  estimatedBuyVolumePct: number; // 0-100 intra-candle buying dominance %
  estimatedSellVolumePct: number; // 0-100 intra-candle selling dominance %
  netDeltaVolumeProxy: number; // positive = net buyer volume proxy, negative = net seller volume proxy
  psychologyTag: PsychologyTag;
  narrative: string;
}

export interface SwingPoint {
  time: number;
  price: number;
  type: 'high' | 'low';
  label: 'HH' | 'HL' | 'LH' | 'LL' | 'SH' | 'SL';
}

export interface StructureEvent {
  time: number;
  price: number;
  type: 'BOS' | 'CHoCH';
  direction: 'bullish' | 'bearish';
}

export interface FVGZone {
  id: string;
  direction: 'bullish' | 'bearish';
  startTime: number;
  top: number;
  bottom: number;
  mitigated: boolean;
}

export interface OrderBlockZone {
  id: string;
  direction: 'bullish' | 'bearish';
  kind: 'OB' | 'Breaker' | 'Mitigation';
  time: number;
  top: number;
  bottom: number;
  mitigated: boolean;
}

export interface LiquidityLevel {
  id: string;
  kind: 'BSL' | 'SSL' | 'EQH' | 'EQL' | 'IDM';
  price: number;
  time: number;
  swept: boolean;
  sweptAt?: number;
}

export interface EquilibriumRange {
  swingHigh: number;
  swingLow: number;
  equilibrium50: number;
  oteLow62: number;
  oteHigh79: number;
  currentZone: 'premium' | 'discount' | 'equilibrium';
  inOTE: boolean;
}

export interface InstitutionalKeyLevels {
  pdh: number | null;
  pdl: number | null;
  pdClose: number | null;
  todayOpen: number | null;
  midnightOpen: number | null;
  asianHigh: number | null;
  asianLow: number | null;
  londonHigh: number | null;
  londonLow: number | null;
  currentDayHigh: number | null;
  currentDayLow: number | null;
  sweptPDH: boolean;
  sweptPDL: boolean;
  sweptAsianHigh: boolean;
  sweptAsianLow: boolean;
  sweptLondonHigh: boolean;
  sweptLondonLow: boolean;
}

export interface CurrencyStrengthItem {
  currency: string;
  score: number;
  bias: 'strong' | 'weak' | 'neutral';
}

export interface SMCAnalysis {
  timeframe: TimeframeLabel;
  candleCount: number;
  trendBias: 'bullish' | 'bearish' | 'ranging';
  swings: SwingPoint[];
  structures: StructureEvent[];
  fvgs: FVGZone[];
  orderBlocks: OrderBlockZone[];
  liquidity: LiquidityLevel[];
  equilibrium: EquilibriumRange;
  cumulativeDelta5: number;
  cumulativeDelta20: number;
  last10Candles: Array<Candle & { psychology: CandlePsychology }>;
  enrichedCandles: Array<Candle & { psychology: CandlePsychology }>;
  overallPsychologySummary: string;
}

export interface CounterStructureCheck {
  hasOppositeBOS: boolean;
  hasOppositeCHoCH: boolean;
  counterPressurePct: number;
  exhaustionDetected: boolean;
  summary: string;
  last5Candles: Array<Candle & { psychology: CandlePsychology }>;
}

export interface TradeEntryContext {
  screenedPairs: number;
  screeningThought: string;
  shortlistedCandidates: Array<{
    pair: AssetPair;
    directionHint: 'BUY' | 'SELL' | 'EITHER';
    reason: string;
  }>;
  rejectedPairs: Array<{
    pair: AssetPair;
    reason: string;
  }>;
  analyzedPairs: AssetPair[];
  selectedCandidateReason: string;
  confirmationReasoning: string;
}

export interface TradePassport {
  tradeId: string;
  pair: AssetPair;
  direction: 'BUY' | 'SELL';
  mode: TradingMode;
  mainTimeframe: TimeframeLabel;
  htfBias: 'bullish' | 'bearish' | 'ranging';
  entryReasoning: string;
  smcConfluence: string[];
  candlePsychologyReason: string;
  plannedBreakEvenAtR: number;
  plannedTrailingRule: string;
  plannedScaleOutAtR: number;
  invalidationCondition: string;
  initialSL: number;
  initialTP: number;
  /** Why this trade was chosen: stage-1 screening trail and stage-2 confirmation reasoning. Absent for broker-imported trades. */
  entryContext?: TradeEntryContext;
  source?: 'bot' | 'broker';
  riskUnknown?: boolean;
  createdAt: string;
}

export interface ActiveTrade {
  id: string;
  dealId: string;
  dealReference: string;
  pair: AssetPair;
  direction: 'BUY' | 'SELL';
  size: number;
  entryPrice: number;
  currentPrice: number;
  sl: number;
  tp: number;
  pnl: number;
  pnlPoints: number;
  rMultiple: number;
  spreadPaid: number;
  brokerMode: CapitalMode;
  source?: 'bot' | 'broker';
  riskUnknown?: boolean;
  timeframe: TimeframeLabel;
  openedAt: string;
  updatedAt: string;
  passport: TradePassport;
}

export interface ClosedTrade {
  id: string;
  dealId: string;
  pair: AssetPair;
  direction: 'BUY' | 'SELL';
  size: number;
  entryPrice: number;
  exitPrice: number;
  initialSL: number;
  initialTP: number;
  realizedPnl: number;
  rMultiple: number;
  closeReason: string;
  brokerMode: CapitalMode;
  timeframe: TimeframeLabel;
  openedAt: string;
  closedAt: string;
  passportJson: string;
}

export interface AccountSnapshot {
  id: number;
  timestamp: string;
  balance: number;
  equity: number;
  marginUsed: number;
  openTradesCount: number;
  exposurePct: number;
  brokerMode: CapitalMode;
}

export interface WorkerThought {
  id: string;
  worker: 'entry_worker' | 'manager_worker';
  pair: string;
  mode: TradingMode;
  action: string;
  thought: string;
  createdAt: string;
}

export interface SystemConfig {
  mode: TradingMode;
  capitalMode: CapitalMode;
  paused: boolean;
  theme: ThemeId;
  maxConcurrentTrades: number;
  maxRiskPercent: number;
  managerRunIntervalMinutes: number;
  selectedPair: AssetPair;
  showSmcOverlay: boolean;
  showPluginOverlay: boolean;
}

export interface EndpointStatus {
  configured: boolean;
  baseUrlSet: boolean;
  apiKeySet: boolean;
  model: string;
}

export interface EnvStatus {
  assistant: EndpointStatus;
  workers: EndpointStatus;
  memory: EndpointStatus;
  embedding: EndpointStatus;
  capitalDemoConfigured: boolean;
  capitalLiveConfigured: boolean;
  allowTermuxShell: boolean;
  isTermuxEnv: boolean;
}

export interface SkillFrontmatter {
  name: string;
  description: string;
  version: string;
  applies_to: Array<'entry_worker' | 'manager_worker' | 'supervisor'>;
  enabled: boolean;
  tags: string[];
  requires?: string[];
}

export interface SkillInfo {
  slug: string;
  category: string;
  frontmatter: SkillFrontmatter;
  body: string;
  filePath: string;
}

export interface PluginManifest {
  name: string;
  version: string;
  description: string;
  author: string;
  kind: 'tool' | 'overlay' | 'observer' | 'hybrid';
  entry: string;
  enabled: boolean;
  provides_hooks: string[];
  provides_tools: string[];
  permissions: Array<'read_memory' | 'read_market' | 'notify' | 'network' | 'chart_overlay'>;
  requires_env?: string[];
}

export interface PluginInfo {
  slug: string;
  manifest: PluginManifest;
  loaded: boolean;
  error?: string;
  registeredTools: string[];
  registeredHooks: string[];
}

export interface ChartOverlayItem {
  id: string;
  plugin: string;
  pair: string;
  kind: 'price_line' | 'marker' | 'zone_label';
  price: number;
  time?: number;
  label: string;
  color: string;
}

export interface PendingApproval {
  id: string;
  toolName: string;
  title: string;
  summary: string;
  preview: string;
  args: Record<string, unknown>;
  status: 'pending' | 'approved' | 'rejected' | 'executed' | 'failed';
  resultMessage?: string;
}

export interface ChatMessage {
  id: string;
  sessionId: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  toolTrace?: string[];
  pendingApproval?: PendingApproval;
  createdAt: string;
}

export interface ChatSession {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryLesson {
  id: string;
  pair: string;
  category: string;
  lesson: string;
  source: 'assistant' | 'trade_audit' | 'user';
  importance: number;
  createdAt: string;
}

export interface LiveTick {
  pair: AssetPair;
  bid: number;
  ask: number;
  mid: number;
  spread: number;
  timestamp: number;
}

export const PAIR_DECIMALS: Record<AssetPair, number> = {
  AUDCAD: 5,
  AUDJPY: 3,
  AUDUSD: 5,
  BTCUSD: 2,
  ETHUSD: 2,
  EURAUD: 5,
  EURCAD: 5,
  EURCHF: 5,
  EURGBP: 5,
  EURJPY: 3,
  EURNZD: 5,
  EURUSD: 5,
  GBPAUD: 5,
  GBPCAD: 5,
  GBPCHF: 5,
  GBPJPY: 3,
  GBPNZD: 5,
  GBPUSD: 5,
  NZDUSD: 5,
  USDCAD: 5,
  USDCHF: 5,
  USDJPY: 3,
  XAGUSD: 3,
  XAUUSD: 2,
};

export function getPairPriceFormat(pair: AssetPair): { precision: number; minMove: number } {
  const precision = PAIR_DECIMALS[pair] ?? 5;
  const minMove = Number((10 ** -precision).toFixed(precision));
  return { precision, minMove };
}

export type IndicatorKind = 'indicator' | 'strategy';
export type IndicatorPane = 'main' | 'sub';

export interface IndicatorParamSchema {
  key: string;
  label: string;
  type: 'number' | 'string' | 'boolean' | 'color';
  default: number | string | boolean;
  min?: number;
  max?: number;
  step?: number;
}

export interface IndicatorManifest {
  name: string;
  version: string;
  description: string;
  author: string;
  kind: IndicatorKind;
  pane: IndicatorPane;
  language: 'js-esm-pine';
  entry: string;
  color: string;
  paramsSchema: IndicatorParamSchema[];
  defaultParams: Record<string, number | string | boolean>;
  tags?: string[];
}

export interface IndicatorInfo {
  slug: string;
  manifest: IndicatorManifest;
  code: string;
  filePath: string;
  updatedAt: string;
}

export interface ActiveChartIndicator {
  id: string;
  slug: string;
  name: string;
  kind: IndicatorKind;
  pane: IndicatorPane;
  enabled: boolean;
  params: Record<string, number | string | boolean>;
  color: string;
  createdAt: string;
  updatedAt: string;
}

export interface IndicatorSeriesPoint {
  time: number;
  value: number;
  color?: string;
}

export interface IndicatorSeriesOutput {
  id: string;
  name: string;
  seriesType: 'line' | 'histogram';
  color: string;
  lineWidth?: 1 | 2 | 3 | 4;
  lineStyle?: 'solid' | 'dashed' | 'dotted';
  data: IndicatorSeriesPoint[];
}

export interface IndicatorSignal {
  time: number;
  direction: 'BUY' | 'SELL';
  price?: number;
  label: string;
  reason?: string;
}

export interface EvaluatedIndicatorResult {
  activeId: string;
  slug: string;
  name: string;
  kind: IndicatorKind;
  pane: IndicatorPane;
  enabled: boolean;
  series: IndicatorSeriesOutput[];
  signals: IndicatorSignal[];
  referenceLines?: Array<{ price: number; color: string; label: string; style?: 'dashed' | 'dotted' }>;
  stats?: {
    buySignals: number;
    sellSignals: number;
    lastSignal?: IndicatorSignal | null;
  };
  error?: string;
}
