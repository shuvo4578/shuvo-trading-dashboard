import React, { useEffect, useRef, useState } from 'react';
import { readApiJson } from '../utils/apiResponse.ts';
import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  HistogramSeries,
  LineSeries,
  LineStyle,
  createChart,
  createSeriesMarkers,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type SeriesMarker,
  type SeriesType,
  type Time,
} from 'lightweight-charts';
import {
  Activity,
  ChevronDown,
  Eye,
  EyeOff,
  Layers,
  LineChart,
  Menu,
  ShieldAlert,
  SlidersHorizontal,
  TrendingDown,
  TrendingUp,
  X,
} from 'lucide-react';
import {
  ASSETS_24,
  MODE_SPECS,
  TF_SECONDS,
  getPairPriceFormat,
  type ActiveChartIndicator,
  type ActiveTrade,
  type AssetPair,
  type Candle,
  type ChartOverlayItem,
  type EvaluatedIndicatorResult,
  type LiveTick,
  type SMCAnalysis,
  type SystemConfig,
  type TimeframeLabel,
  type TradingMode,
} from '../../shared/types';
import { IndicatorsModal } from './IndicatorsModal';

interface TradingChartProps {
  config: SystemConfig;
  activeTrades: ActiveTrade[];
  activeIndicators: ActiveChartIndicator[];
  liveTick: LiveTick | null;
  onOpenDrawer: () => void;
  onSelectPair: (pair: AssetPair) => void;
  onSelectMode: (mode: TradingMode) => void;
  onToggleSmc: () => void;
  onTogglePluginOverlay: () => void;
  onIndicatorsChanged: (next: ActiveChartIndicator[]) => void;
  onQuickTrade: (dir: 'BUY' | 'SELL') => Promise<void>;
  onCloseTrade: (id: string) => Promise<void>;
}

const ALL_TFS: TimeframeLabel[] = ['1m', '5m', '15m', '1h', '4h', '1d'];

export const TradingChart: React.FC<TradingChartProps> = ({
  config,
  activeTrades,
  activeIndicators,
  liveTick,
  onOpenDrawer,
  onSelectPair,
  onSelectMode,
  onToggleSmc,
  onTogglePluginOverlay,
  onIndicatorsChanged,
  onQuickTrade,
  onCloseTrade,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const markersApiRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const priceLinesRef = useRef<IPriceLine[]>([]);
  const indicatorSeriesRefs = useRef<ISeriesApi<SeriesType>[]>([]);
  const indicatorPriceLinesRef = useRef<Array<{ series: ISeriesApi<SeriesType>; line: IPriceLine }>>([]);

  const [tf, setTf] = useState<TimeframeLabel>(MODE_SPECS[config.mode].mainTf);
  const [candles, setCandles] = useState<Candle[]>([]);
  const [smc, setSmc] = useState<SMCAnalysis | null>(null);
  const [pluginOverlays, setPluginOverlays] = useState<ChartOverlayItem[]>([]);
  const [evaluatedIndicators, setEvaluatedIndicators] = useState<EvaluatedIndicatorResult[]>([]);
  const [indicatorsModalOpen, setIndicatorsModalOpen] = useState(false);
  const [editActiveIndicatorId, setEditActiveIndicatorId] = useState<string | null>(null);
  const [feedSource, setFeedSource] = useState<'capital_api' | 'unavailable'>('unavailable');
  const [feedError, setFeedError] = useState<string | null>(null);
  const [selectedPassport, setSelectedPassport] = useState<ActiveTrade | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [busyAction, setBusyAction] = useState(false);

  const pairTfKeyRef = useRef<string>(`${config.selectedPair}:${tf}:${config.capitalMode}`);
  const candlesRef = useRef<Candle[]>([]);
  const hasMoreHistoryRef = useRef<boolean>(true);
  const loadingMoreRef = useRef<boolean>(false);
  const pendingFitRef = useRef<boolean>(true);
  const prependShiftRef = useRef<number>(0);
  const skipNextSetDataRef = useRef<boolean>(false);

  useEffect(() => {
    candlesRef.current = candles;
  }, [candles]);

  // Sync chart timeframe when user switches mode
  useEffect(() => {
    setTf(MODE_SPECS[config.mode].mainTf);
  }, [config.mode]);

  // Fetch initial 300 candles + SMC + plugin overlays when pair, timeframe, or capitalMode changes
  useEffect(() => {
    let cancelled = false;
    const reqKey = `${config.selectedPair}:${tf}:${config.capitalMode}`;
    pairTfKeyRef.current = reqKey;
    hasMoreHistoryRef.current = true;
    loadingMoreRef.current = false;
    pendingFitRef.current = true;
    prependShiftRef.current = 0;
    setLoadingMore(false);
    setLoading(true);

    fetch(`/api/candles?pair=${config.selectedPair}&tf=${tf}&count=300`)
      .then((r) => readApiJson<{ candles?: Candle[]; smc?: unknown; pluginOverlays?: ChartOverlayItem[]; source?: string; error?: string; hasMore?: boolean }>(r))
      .then((data) => {
        if (cancelled || pairTfKeyRef.current !== reqKey) return;
        const incoming = (data.candles || []) as Candle[];
        candlesRef.current = incoming;
        setCandles(incoming);
        setSmc((data.smc as SMCAnalysis | null) || null);
        setPluginOverlays(data.pluginOverlays || []);
        setFeedSource(data.source === 'capital_api' ? 'capital_api' : 'unavailable');
        setFeedError(data.error ? String(data.error) : null);
        hasMoreHistoryRef.current = data.hasMore !== false && incoming.length > 0;
        setLoading(false);
      })
      .catch((err) => {
        if (!cancelled) {
          setFeedSource('unavailable');
          setFeedError(err instanceof Error ? err.message : 'Failed to reach market data server');
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [config.selectedPair, tf, config.capitalMode]);

  // Initialize TradingView Lightweight Charts v5 once
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const chart = createChart(el, {
      layout: {
        background: { type: ColorType.Solid, color: '#060b14' },
        textColor: '#8ca3bd',
        fontFamily: "'JetBrains Mono', monospace",
      },
      grid: {
        vertLines: { color: 'rgba(148, 163, 184, 0.06)' },
        horzLines: { color: 'rgba(148, 163, 184, 0.06)' },
      },
      crosshair: {
        mode: CrosshairMode.Normal,
      },
      rightPriceScale: {
        borderColor: 'rgba(148, 163, 184, 0.16)',
      },
      timeScale: {
        borderColor: 'rgba(148, 163, 184, 0.16)',
        timeVisible: true,
        secondsVisible: false,
      },
      width: el.clientWidth,
      height: el.clientHeight,
    });

    const series = chart.addSeries(CandlestickSeries, {
      upColor: '#10b981',
      downColor: '#ef4444',
      borderVisible: false,
      wickUpColor: '#10b981',
      wickDownColor: '#ef4444',
      priceFormat: {
        type: 'price',
        ...getPairPriceFormat(config.selectedPair),
      },
    });

    const markersApi = createSeriesMarkers(series, []);

    chartRef.current = chart;
    seriesRef.current = series;
    markersApiRef.current = markersApi;

    const handleLogicalRangeChange = (range: { from: number; to: number } | null) => {
      if (!range || range.from > 15) return;
      if (loadingMoreRef.current || !hasMoreHistoryRef.current) return;
      const current = candlesRef.current;
      if (current.length === 0) return;

      const oldestTime = current[0].time;
      const reqKey = pairTfKeyRef.current;
      const [reqPair, reqTf] = reqKey.split(':');
      if (!reqPair || !reqTf) return;

      loadingMoreRef.current = true;
      setLoadingMore(true);

      fetch(`/api/candles?pair=${encodeURIComponent(reqPair)}&tf=${encodeURIComponent(reqTf)}&count=300&before=${oldestTime}`)
        .then((r) => readApiJson<{ candles?: Candle[] }>(r))
        .then((data) => {
          if (pairTfKeyRef.current !== reqKey) return;
          const older = ((data.candles || []) as Candle[]).filter((c) => c.time < oldestTime);
          if (older.length === 0) {
            hasMoreHistoryRef.current = false;
            return;
          }
          const byTime = new Map<number, Candle>();
          for (const c of older) byTime.set(c.time, c);
          for (const c of candlesRef.current) byTime.set(c.time, c);
          const merged = Array.from(byTime.values()).sort((a, b) => a.time - b.time);
          const addedCount = merged.length - candlesRef.current.length;
          if (addedCount <= 0) {
            hasMoreHistoryRef.current = false;
            return;
          }
          pendingFitRef.current = false;
          prependShiftRef.current = addedCount;
          candlesRef.current = merged;
          setCandles(merged);
        })
        .catch(() => {
          // ignore transient network failure; user can scroll again
        })
        .finally(() => {
          loadingMoreRef.current = false;
          setLoadingMore(false);
        });
    };

    chart.timeScale().subscribeVisibleLogicalRangeChange(handleLogicalRangeChange);

    const ro = new ResizeObserver(() => {
      if (!containerRef.current || !chartRef.current) return;
      chartRef.current.applyOptions({
        width: containerRef.current.clientWidth,
        height: containerRef.current.clientHeight,
      });
    });
    ro.observe(el);

    return () => {
      chart.timeScale().unsubscribeVisibleLogicalRangeChange(handleLogicalRangeChange);
      ro.disconnect();
      chart.remove();
      chartRef.current = null;
      seriesRef.current = null;
      markersApiRef.current = null;
    };
  }, []);

  // Update CandlestickSeries priceFormat whenever pair changes (fixes 5/3/2 decimal scales)
  useEffect(() => {
    const series = seriesRef.current;
    if (!series) return;
    series.applyOptions({
      priceFormat: {
        type: 'price',
        ...getPairPriceFormat(config.selectedPair),
      },
    });
  }, [config.selectedPair]);

  // Update candle series data
  useEffect(() => {
    const series = seriesRef.current;
    const chart = chartRef.current;
    if (!series || !chart) return;

    if (skipNextSetDataRef.current) {
      skipNextSetDataRef.current = false;
      return;
    }

    if (candles.length === 0) {
      series.setData([]);
      return;
    }

    const prevRange = chart.timeScale().getVisibleLogicalRange();
    const formatted = candles.map((c) => ({
      time: c.time as Time,
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
    }));
    series.setData(formatted);

    if (pendingFitRef.current) {
      pendingFitRef.current = false;
      if (formatted.length > 100) {
        chart.timeScale().setVisibleLogicalRange({
          from: formatted.length - 95,
          to: formatted.length + 4,
        });
      } else {
        chart.timeScale().fitContent();
      }
    } else if (prependShiftRef.current > 0 && prevRange) {
      const shift = prependShiftRef.current;
      prependShiftRef.current = 0;
      chart.timeScale().setVisibleLogicalRange({
        from: prevRange.from + shift,
        to: prevRange.to + shift,
      });
    }
  }, [candles]);

  // Live tick update on the rightmost candle with automatic bar rollover across timeframe boundaries
  useEffect(() => {
    const series = seriesRef.current;
    const current = candlesRef.current;
    if (!series || !liveTick || liveTick.pair !== config.selectedPair || current.length === 0) return;

    const tfSec = TF_SECONDS[tf] || 900;
    const barTime = Math.floor(liveTick.timestamp / tfSec) * tfSec;
    const last = current[current.length - 1];
    if (barTime < last.time) return;

    if (barTime === last.time) {
      const updatedBar: Candle = {
        ...last,
        high: Math.max(last.high, liveTick.mid),
        low: Math.min(last.low, liveTick.mid),
        close: liveTick.mid,
      };
      current[current.length - 1] = updatedBar;
      series.update({
        time: updatedBar.time as Time,
        open: updatedBar.open,
        high: updatedBar.high,
        low: updatedBar.low,
        close: updatedBar.close,
      });
    } else {
      const newBar: Candle = {
        time: barTime,
        open: liveTick.mid,
        high: liveTick.mid,
        low: liveTick.mid,
        close: liveTick.mid,
        volume: 1,
      };
      const next = [...current, newBar];
      candlesRef.current = next;
      skipNextSetDataRef.current = true;
      series.update({
        time: newBar.time as Time,
        open: newBar.open,
        high: newBar.high,
        low: newBar.low,
        close: newBar.close,
      });
      setCandles(next);
    }
  }, [liveTick, config.selectedPair, tf]);

  // Render MT5/TradingView-style Entry, SL, TP Price Lines + Markers + Optional SMC/Plugin overlays
  useEffect(() => {
    const series = seriesRef.current;
    const markersApi = markersApiRef.current;
    if (!series || !markersApi) return;

    // Clear previous price lines
    for (const pl of priceLinesRef.current) {
      try {
        series.removePriceLine(pl);
      } catch {
        // ignore
      }
    }
    priceLinesRef.current = [];

    const pairTrades = activeTrades.filter((t) => t.pair === config.selectedPair);
    const markers: SeriesMarker<Time>[] = [];

    for (const trade of pairTrades) {
      const pnlSign = trade.pnl >= 0 ? '+' : '';
      const entryColor = trade.direction === 'BUY' ? '#00f0ff' : '#f59e0b';

      priceLinesRef.current.push(
        series.createPriceLine({
          price: trade.entryPrice,
          color: entryColor,
          lineWidth: 2,
          lineStyle: LineStyle.Solid,
          axisLabelVisible: true,
          title: `${trade.direction} ${trade.size} · ${pnlSign}$${trade.pnl.toFixed(2)} (${pnlSign}${trade.rMultiple}R)`,
        })
      );

      priceLinesRef.current.push(
        series.createPriceLine({
          price: trade.sl,
          color: '#ef4444',
          lineWidth: 1,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: true,
          title: `SL ${trade.sl}`,
        })
      );

      priceLinesRef.current.push(
        series.createPriceLine({
          price: trade.tp,
          color: '#10b981',
          lineWidth: 1,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: true,
          title: `TP ${trade.tp}`,
        })
      );

      // Find nearest candle timestamp for entry arrow marker
      const openSec = Math.floor(new Date(trade.openedAt).getTime() / 1000);
      const targetBar =
        candles.reduce<Candle | null>((best, cur) => {
          if (!best) return cur;
          return Math.abs(cur.time - openSec) < Math.abs(best.time - openSec) ? cur : best;
        }, null) || candles[candles.length - 1];

      if (targetBar) {
        markers.push({
          time: targetBar.time as Time,
          position: trade.direction === 'BUY' ? 'belowBar' : 'aboveBar',
          color: entryColor,
          shape: trade.direction === 'BUY' ? 'arrowUp' : 'arrowDown',
          text: trade.direction,
        });
      }
    }

    // Optional SMC Markers & Zones
    if (config.showSmcOverlay && smc) {
      for (const st of smc.structures.slice(-5)) {
        markers.push({
          time: st.time as Time,
          position: st.direction === 'bullish' ? 'aboveBar' : 'belowBar',
          color: st.type === 'CHoCH' ? '#f59e0b' : '#38bdf8',
          shape: 'circle',
          text: `${st.type}`,
        });
      }

      if (smc.equilibrium.equilibrium50 > 0) {
        priceLinesRef.current.push(
          series.createPriceLine({
            price: smc.equilibrium.equilibrium50,
            color: 'rgba(148, 163, 184, 0.45)',
            lineWidth: 1,
            lineStyle: LineStyle.Dotted,
            axisLabelVisible: false,
            title: '50% EQ',
          })
        );
      }

      for (const ob of smc.orderBlocks.slice(-2)) {
        priceLinesRef.current.push(
          series.createPriceLine({
            price: ob.direction === 'bullish' ? ob.top : ob.bottom,
            color: ob.direction === 'bullish' ? 'rgba(16, 185, 129, 0.55)' : 'rgba(239, 68, 68, 0.55)',
            lineWidth: 1,
            lineStyle: LineStyle.SparseDotted,
            axisLabelVisible: false,
            title: `${ob.direction === 'bullish' ? 'Bull' : 'Bear'} ${ob.kind}`,
          })
        );
      }
    }

    // Optional Plugin Overlays
    if (config.showPluginOverlay && pluginOverlays.length > 0) {
      for (const ov of pluginOverlays) {
        priceLinesRef.current.push(
          series.createPriceLine({
            price: ov.price,
            color: ov.color || '#38bdf8',
            lineWidth: 1,
            lineStyle: LineStyle.Dotted,
            axisLabelVisible: false,
            title: ov.label,
          })
        );
      }
    }

    // Strategy BUY / SELL Signal Markers
    for (const ind of evaluatedIndicators) {
      if (!ind.enabled || ind.error || !Array.isArray(ind.signals)) continue;
      for (const sig of ind.signals.slice(-40)) {
        markers.push({
          time: sig.time as Time,
          position: sig.direction === 'BUY' ? 'belowBar' : 'aboveBar',
          color: sig.direction === 'BUY' ? '#10b981' : '#ef4444',
          shape: sig.direction === 'BUY' ? 'arrowUp' : 'arrowDown',
          text: sig.label || sig.direction,
        });
      }
    }

    markers.sort((a, b) => Number(a.time) - Number(b.time));
    markersApi.setMarkers(markers);
  }, [activeTrades, candles, config.selectedPair, config.showSmcOverlay, config.showPluginOverlay, smc, pluginOverlays, evaluatedIndicators]);

  // Evaluate active chart indicators & strategies on server whenever candles or activeIndicators change
  useEffect(() => {
    if (candles.length === 0) return;
    const enabledCount = activeIndicators.filter((a) => a.enabled).length;
    if (enabledCount === 0) {
      setEvaluatedIndicators([]);
      return;
    }

    let cancelled = false;
    fetch('/api/indicators/evaluate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ candles, pair: config.selectedPair, tf }),
    })
      .then((r) => readApiJson<{ results?: EvaluatedIndicatorResult[] }>(r))
      .then((data) => {
        if (cancelled) return;
        setEvaluatedIndicators((data.results || []) as EvaluatedIndicatorResult[]);
      })
      .catch(() => {
        // keep prior render on transient error
      });

    return () => {
      cancelled = true;
    };
  }, [candles, activeIndicators, config.selectedPair, tf]);

  // Render active indicators & sub-panes dynamically in Lightweight Charts v5
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;

    // Clean up previous indicator price lines & series
    for (const item of indicatorPriceLinesRef.current) {
      try {
        item.series.removePriceLine(item.line);
      } catch {
        // ignore
      }
    }
    indicatorPriceLinesRef.current = [];

    for (const ser of indicatorSeriesRefs.current) {
      try {
        chart.removeSeries(ser);
      } catch {
        // ignore
      }
    }
    indicatorSeriesRefs.current = [];

    // Collapse any unused extra panes back to pane 0
    while (chart.panes().length > 1) {
      try {
        chart.removePane(chart.panes().length - 1);
      } catch {
        break;
      }
    }

    const mainPane = chart.panes()[0];
    if (mainPane) {
      mainPane.setStretchFactor(1);
    }

    for (const res of evaluatedIndicators) {
      if (!res.enabled || res.error || res.series.length === 0) continue;

      const targetPane = res.pane === 'sub' ? chart.addPane() : mainPane;
      if (!targetPane) continue;
      if (res.pane === 'sub') {
        targetPane.setStretchFactor(0.3);
      }

      let firstSeriesInPane: ISeriesApi<SeriesType> | null = null;

      for (const ser of res.series) {
        if (ser.data.length === 0) continue;
        if (ser.seriesType === 'histogram') {
          const s = targetPane.addSeries(HistogramSeries, {
            color: ser.color,
            priceLineVisible: false,
            lastValueVisible: true,
          });
          s.setData(
            ser.data.map((pt) => ({
              time: pt.time as Time,
              value: pt.value,
              color: pt.color || ser.color,
            }))
          );
          indicatorSeriesRefs.current.push(s);
          if (!firstSeriesInPane) firstSeriesInPane = s;
        } else {
          const lineStyle =
            ser.lineStyle === 'dashed'
              ? LineStyle.Dashed
              : ser.lineStyle === 'dotted'
                ? LineStyle.Dotted
                : LineStyle.Solid;
          const s = targetPane.addSeries(LineSeries, {
            color: ser.color,
            lineWidth: ser.lineWidth || 2,
            lineStyle,
            priceLineVisible: false,
            lastValueVisible: true,
            ...(res.pane === 'main'
              ? {
                  priceFormat: {
                    type: 'price',
                    ...getPairPriceFormat(config.selectedPair),
                  },
                }
              : {}),
          });
          s.setData(
            ser.data.map((pt) => ({
              time: pt.time as Time,
              value: pt.value,
            }))
          );
          indicatorSeriesRefs.current.push(s);
          if (!firstSeriesInPane) firstSeriesInPane = s;
        }
      }

      if (res.referenceLines && firstSeriesInPane) {
        for (const rl of res.referenceLines) {
          const line = firstSeriesInPane.createPriceLine({
            price: rl.price,
            color: rl.color,
            lineWidth: 1,
            lineStyle: rl.style === 'dotted' ? LineStyle.Dotted : LineStyle.Dashed,
            axisLabelVisible: true,
            title: rl.label,
          });
          indicatorPriceLinesRef.current.push({ series: firstSeriesInPane, line });
        }
      }
    }
  }, [evaluatedIndicators, config.selectedPair]);

  const pairActiveTrades = activeTrades.filter((t) => t.pair === config.selectedPair);
  const currentTick = liveTick?.pair === config.selectedPair ? liveTick : null;

  const handleQuick = async (dir: 'BUY' | 'SELL') => {
    setBusyAction(true);
    try {
      await onQuickTrade(dir);
    } finally {
      setBusyAction(false);
    }
  };

  return (
    <div className="relative flex flex-col flex-1 min-h-0 w-full overflow-hidden">
      {/* Minimal Responsive Chart Toolbar (1 row on md+, clean 2-row wrap on mobile) */}
      <header
        className="flex flex-wrap md:flex-nowrap items-center justify-between gap-2 px-3 py-2 border-b shrink-0"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--border-subtle)',
        }}
      >
        {/* Left: Menu + Pair Selector + Live Bid/Ask */}
        <div className="flex items-center gap-2 min-w-0 order-1">
          <button
            type="button"
            onClick={onOpenDrawer}
            aria-label="Open Navigation Menu"
            className="hud-btn-ghost flex items-center justify-center min-w-[40px] min-h-[40px] rounded-md shrink-0"
          >
            <Menu className="w-5 h-5" />
          </button>

          <div className="relative flex items-center shrink-0">
            <select
              aria-label="Select Trading Pair"
              value={config.selectedPair}
              onChange={(e) => onSelectPair(e.target.value as AssetPair)}
              className="appearance-none bg-transparent border rounded-md pl-2.5 pr-7 py-1.5 text-sm font-display font-bold tracking-tight cursor-pointer focus:outline-none"
              style={{
                borderColor: 'var(--border-hud)',
                color: 'var(--text-primary)',
                backgroundColor: 'var(--bg-elevated)',
              }}
            >
              {ASSETS_24.map((pair) => (
                <option key={pair} value={pair} className="bg-slate-950 text-slate-100">
                  {pair}
                </option>
              ))}
            </select>
            <ChevronDown className="w-3.5 h-3.5 pointer-events-none absolute right-2 opacity-70" />
          </div>

          {currentTick && (
            <div className="hidden sm:flex items-center gap-2 text-xs font-mono-num whitespace-nowrap">
              <span style={{ color: 'var(--text-primary)' }}>
                {currentTick.mid.toFixed(getPairPriceFormat(config.selectedPair).precision)}
              </span>
              <span style={{ color: 'var(--text-muted)' }}>·</span>
              <span style={{ color: 'var(--text-muted)' }}>Spd {currentTick.spread}</span>
            </div>
          )}
        </div>

        {/* Center: Mode & Timeframe Controls (dedicated full-width row on mobile so zero buttons clip) */}
        <div className="order-3 md:order-2 w-full md:w-auto flex items-center justify-between md:justify-center gap-1.5 overflow-x-auto no-scrollbar">
          <div className="flex items-center p-0.5 rounded-md border shrink-0" style={{ borderColor: 'var(--border-subtle)' }}>
            {(['scalping', 'intraday', 'swing'] as TradingMode[]).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => onSelectMode(m)}
                className="px-2 md:px-2.5 py-1 text-[11px] md:text-xs font-medium rounded whitespace-nowrap shrink-0 transition-colors"
                style={
                  config.mode === m
                    ? { backgroundColor: 'var(--accent)', color: 'var(--accent-text)' }
                    : { color: 'var(--text-muted)' }
                }
              >
                {MODE_SPECS[m].label}
              </button>
            ))}
          </div>

          <div className="flex items-center p-0.5 rounded-md border shrink-0" style={{ borderColor: 'var(--border-subtle)' }}>
            {ALL_TFS.map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setTf(t)}
                className="px-1.5 md:px-2 py-1 text-[11px] md:text-xs font-mono-num rounded whitespace-nowrap shrink-0 transition-colors"
                style={
                  tf === t
                    ? { backgroundColor: 'var(--accent-soft)', color: 'var(--accent)', fontWeight: 600 }
                    : { color: 'var(--text-muted)' }
                }
              >
                {t}
              </button>
            ))}
          </div>
        </div>

        {/* Right: Indicators + Overlays + Live AI Status */}
        <div className="flex items-center gap-1.5 shrink-0 order-2 md:order-3">
          <button
            type="button"
            onClick={() => {
              setEditActiveIndicatorId(null);
              setIndicatorsModalOpen(true);
            }}
            title="Open Indicators & Strategies Library"
            aria-label="Open Indicators and Strategies"
            data-testid="open-indicators-btn"
            className="hud-btn-ghost px-2.5 min-h-[36px] rounded-md text-xs flex items-center gap-1 whitespace-nowrap shrink-0"
            style={activeIndicators.length > 0 ? { borderColor: 'var(--accent)', color: 'var(--accent)' } : undefined}
          >
            <LineChart className="w-3.5 h-3.5" />
            <span>Indicators</span>
            {activeIndicators.length > 0 && (
              <span
                className="px-1 rounded text-[10px] font-mono-num font-bold"
                style={{ backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }}
              >
                {activeIndicators.length}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={onToggleSmc}
            title="Toggle SMC Price Action Overlays"
            aria-label="Toggle SMC Overlays"
            className="hud-btn-ghost px-2.5 min-h-[36px] rounded-md text-xs flex items-center gap-1 whitespace-nowrap shrink-0"
            style={config.showSmcOverlay ? { borderColor: 'var(--accent)', color: 'var(--accent)' } : undefined}
          >
            <Layers className="w-3.5 h-3.5" />
            <span className="hidden sm:inline">SMC</span>
          </button>

          <button
            type="button"
            onClick={onTogglePluginOverlay}
            title="Toggle Plugin Chart Overlays"
            aria-label="Toggle Plugin Overlays"
            className="hud-btn-ghost px-2.5 min-h-[36px] rounded-md text-xs hidden sm:flex items-center gap-1 whitespace-nowrap shrink-0"
            style={config.showPluginOverlay ? { borderColor: 'var(--accent)', color: 'var(--accent)' } : undefined}
          >
            <Eye className="w-3.5 h-3.5" />
            <span>Plugins</span>
          </button>

        </div>
      </header>

      {/* Main TradingView Chart Canvas */}
      <div className="relative flex-1 min-h-0 w-full">
        <div ref={containerRef} data-testid="tradingview-chart-canvas" className="w-full h-full" />

        {loading && (
          <div className="absolute inset-0 z-20 flex items-center justify-center bg-black/30 pointer-events-none text-xs font-mono-num">
            Loading {config.selectedPair} ({tf})...
          </div>
        )}
        {!loading && candles.length === 0 && (
          <div className="absolute inset-0 z-20 flex items-center justify-center pointer-events-none p-4">
            <div className="hud-panel px-4 py-3 text-xs text-center max-w-md space-y-1">
              <div className="font-semibold text-amber-300">Capital.com Live Candles Unavailable</div>
              <div className="text-slate-400">
                {feedError || `No live candles available for ${config.selectedPair} (${config.capitalMode.toUpperCase()}). Check .env credentials or broker connection.`}
              </div>
            </div>
          </div>
        )}
        {!loading && loadingMore && (
          <div className="absolute top-2.5 right-16 z-10 px-2 py-1 rounded text-[11px] font-mono-num bg-black/60 border border-slate-700/60 pointer-events-none">
            Loading history...
          </div>
        )}

        {/* Top-Left Floating Live Trades Strip (MT5/TradingView style) */}
        <div className="absolute top-2.5 left-2.5 z-10 flex flex-col gap-1.5 max-w-[calc(100%-78px)] sm:max-w-md pointer-events-auto">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={busyAction}
              onClick={() => handleQuick('BUY')}
              className="px-2.5 py-1 text-xs font-mono-num font-semibold rounded border flex items-center gap-1 transition-opacity disabled:opacity-50"
              style={{
                backgroundColor: 'rgba(16, 185, 129, 0.16)',
                borderColor: 'rgba(16, 185, 129, 0.45)',
                color: '#34d399',
              }}
            >
              <TrendingUp className="w-3.5 h-3.5" />
              BUY
            </button>
            <button
              type="button"
              disabled={busyAction}
              onClick={() => handleQuick('SELL')}
              className="px-2.5 py-1 text-xs font-mono-num font-semibold rounded border flex items-center gap-1 transition-opacity disabled:opacity-50"
              style={{
                backgroundColor: 'rgba(239, 68, 68, 0.16)',
                borderColor: 'rgba(239, 68, 68, 0.45)',
                color: '#f87171',
              }}
            >
              <TrendingDown className="w-3.5 h-3.5" />
              SELL
            </button>
            <span
              className="text-[11px] font-mono-num px-1.5 py-0.5 rounded bg-black/45"
              style={{ color: feedSource === 'capital_api' ? '#94a3b8' : '#fbbf24' }}
            >
              {feedSource === 'capital_api' ? 'Capital.com Live' : 'Broker Offline'} · {config.capitalMode.toUpperCase()}
            </span>
          </div>

          {/* Open Trades on this Pair (and count of other open trades) */}
          {activeTrades.length > 0 && (
            <div className="flex flex-col gap-1">
              {(pairActiveTrades.length > 0 ? pairActiveTrades : activeTrades.slice(0, 2)).map((trade) => {
                const pos = trade.pnl >= 0;
                return (
                  <div
                    key={trade.id}
                    data-testid="active-trade-card"
                    className="hud-panel px-2.5 py-1.5 flex items-center justify-between gap-2 text-xs"
                  >
                    <button
                      type="button"
                      onClick={() => setSelectedPassport(trade)}
                      className="flex items-center gap-2 text-left hover:underline min-w-0 truncate"
                    >
                      <span
                        className="font-mono-num font-bold shrink-0"
                        style={{ color: trade.direction === 'BUY' ? 'var(--bull)' : 'var(--bear)' }}
                      >
                        {trade.direction}
                      </span>
                      <span className="font-semibold shrink-0">{trade.pair}{trade.source === 'broker' ? ' · MANUAL' : ''}</span>
                      <span className="font-mono-num text-slate-400 shrink-0">{trade.size}</span>
                      <span
                        className="font-mono-num font-semibold truncate"
                        style={{ color: pos ? 'var(--bull)' : 'var(--bear)' }}
                      >
                        {pos ? '+' : ''}${trade.pnl.toFixed(2)} ({pos ? '+' : ''}{trade.rMultiple}R)
                      </span>
                    </button>
                    <button
                      type="button"
                      aria-label={`Close ${trade.pair} trade`}
                      onClick={() => onCloseTrade(trade.id)}
                      className="text-slate-400 hover:text-red-400 p-1 shrink-0"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
          {/* Active Indicators & Strategies Legend Strip */}
          {activeIndicators.length > 0 && (
            <div data-testid="active-indicator-legend" className="flex flex-wrap items-center gap-1">
              {activeIndicators.map((ind) => {
                const evalRes = evaluatedIndicators.find((r) => r.activeId === ind.id);
                const buyCnt = evalRes?.stats?.buySignals || 0;
                const sellCnt = evalRes?.stats?.sellSignals || 0;
                return (
                  <div
                    key={ind.id}
                    className="flex items-center gap-1 px-2 py-0.5 rounded border text-[11px] backdrop-blur-sm"
                    style={{
                      backgroundColor: 'rgba(10, 17, 30, 0.8)',
                      borderColor: 'var(--border-subtle)',
                      opacity: ind.enabled ? 1 : 0.55,
                    }}
                  >
                    <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: ind.color }} />
                    <span className="font-medium truncate max-w-[140px]">{ind.name}</span>
                    {ind.kind === 'strategy' && (buyCnt > 0 || sellCnt > 0) && (
                      <span className="text-[10px] font-mono-num text-emerald-300">
                        {buyCnt}B/{sellCnt}S
                      </span>
                    )}
                    <button
                      type="button"
                      aria-label={ind.enabled ? `Hide ${ind.name}` : `Show ${ind.name}`}
                      onClick={async () => {
                        const res = await fetch(`/api/indicators/active/${ind.id}`, {
                          method: 'PATCH',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ enabled: !ind.enabled }),
                        });
                        const data = await res.json();
                        if (res.ok && Array.isArray(data.active)) onIndicatorsChanged(data.active);
                      }}
                      className="text-slate-400 hover:text-white p-0.5"
                      title={ind.enabled ? 'Hide' : 'Show'}
                    >
                      {ind.enabled ? <Eye className="w-3 h-3" /> : <EyeOff className="w-3 h-3" />}
                    </button>
                    <button
                      type="button"
                      aria-label={`Settings for ${ind.name}`}
                      onClick={() => {
                        setEditActiveIndicatorId(ind.id);
                        setIndicatorsModalOpen(true);
                      }}
                      className="text-slate-400 hover:text-cyan-300 p-0.5"
                      title="Edit parameters or code"
                    >
                      <SlidersHorizontal className="w-3 h-3" />
                    </button>
                    <button
                      type="button"
                      aria-label={`Remove ${ind.name} from chart`}
                      onClick={async () => {
                        const res = await fetch(`/api/indicators/active/${ind.id}`, { method: 'DELETE' });
                        const data = await res.json();
                        if (res.ok && Array.isArray(data.active)) onIndicatorsChanged(data.active);
                      }}
                      className="text-slate-400 hover:text-red-400 p-0.5"
                      title="Remove from chart"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Dedicated Slim Non-Overlapping Candle Psychology Strip (above Co-Pilot Bar) */}
      {smc && (
        <div
          className="hidden md:flex items-center justify-between gap-3 px-3 py-1 border-t text-[11px] font-mono-num shrink-0"
          style={{
            backgroundColor: 'var(--bg-surface)',
            borderColor: 'var(--border-subtle)',
            color: 'var(--text-muted)',
          }}
        >
          <span className="truncate">
            <strong style={{ color: 'var(--accent)' }}>{smc.trendBias.toUpperCase()}</strong>
            {' · '}
            <span>{smc.equilibrium.currentZone.toUpperCase()}</span>
            {' · '}
            <span className="text-slate-300">{smc.overallPsychologySummary}</span>
          </span>
          <span className="shrink-0 text-slate-400">
            FVG {smc.fvgs.length} · OB {smc.orderBlocks.length} · Liq {smc.liquidity.length}
          </span>
        </div>
      )}

      {/* Trade Passport Modal when clicking an open trade on chart */}
      {selectedPassport && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="hud-panel w-full max-w-lg p-5 space-y-3">
            <div className="flex items-center justify-between border-b pb-2.5" style={{ borderColor: 'var(--border-subtle)' }}>
              <div className="flex items-center gap-2">
                <ShieldAlert className="w-4 h-4" style={{ color: 'var(--accent)' }} />
                <h3 className="font-display font-bold text-base">
                  Trade Passport · {selectedPassport.pair} ({selectedPassport.direction})
                </h3>
              </div>
              <button
                type="button"
                aria-label="Close Trade Passport"
                onClick={() => setSelectedPassport(null)}
                className="p-1.5 rounded hover:bg-white/10"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-3 gap-2 text-xs font-mono-num">
              <div>
                <div className="text-slate-400">Entry</div>
                <div>{selectedPassport.entryPrice}</div>
              </div>
              <div>
                <div className="text-slate-400">SL / TP</div>
                <div>{selectedPassport.sl} / {selectedPassport.tp}</div>
              </div>
              <div>
                <div className="text-slate-400">Live P&L</div>
                <div style={{ color: selectedPassport.pnl >= 0 ? 'var(--bull)' : 'var(--bear)' }}>
                  ${selectedPassport.pnl.toFixed(2)} ({selectedPassport.rMultiple}R)
                </div>
              </div>
            </div>

            <div className="space-y-1.5 text-xs">
              <div>
                <span className="text-slate-400">Entry Reasoning: </span>
                <span>{selectedPassport.passport.entryReasoning}</span>
              </div>
              <div>
                <span className="text-slate-400">Candle Psychology: </span>
                <span>{selectedPassport.passport.candlePsychologyReason}</span>
              </div>
              <div>
                <span className="text-slate-400">Management Plan: </span>
                <span>
                  BE @ +{selectedPassport.passport.plannedBreakEvenAtR}R · {selectedPassport.passport.plannedTrailingRule}
                </span>
              </div>
              <div>
                <span className="text-slate-400">Invalidation: </span>
                <span>{selectedPassport.passport.invalidationCondition}</span>
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={async () => {
                  await onCloseTrade(selectedPassport.id);
                  setSelectedPassport(null);
                }}
                className="px-3 py-1.5 text-xs rounded border border-red-500/40 text-red-400 hover:bg-red-500/15"
              >
                Close Trade
              </button>
              <button
                type="button"
                onClick={() => setSelectedPassport(null)}
                className="hud-btn-primary px-4 py-1.5 text-xs rounded"
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Indicators & Strategies Library Modal */}
      <IndicatorsModal
        open={indicatorsModalOpen}
        activeIndicators={activeIndicators}
        initialEditActiveId={editActiveIndicatorId}
        onClose={() => {
          setIndicatorsModalOpen(false);
          setEditActiveIndicatorId(null);
        }}
        onActiveChanged={onIndicatorsChanged}
      />
    </div>
  );
};
