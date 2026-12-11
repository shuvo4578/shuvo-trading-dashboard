import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AreaSeries, ColorType, createChart, type IChartApi, type Time } from 'lightweight-charts';
import {
  ArrowLeft,
  Menu,
  Pause,
  Play,
  RefreshCw,
  Terminal,
} from 'lucide-react';
import type {
  AccountSnapshot,
  ActiveTrade,
  AgentStatus,
  CapitalMode,
  ClosedTrade,
  SystemConfig,
  WorkerStatuses,
  WorkerThought,
} from '../../shared/types';

interface DashboardViewProps {
  config: SystemConfig;
  workerStatus: AgentStatus;
  workerStatuses: WorkerStatuses;
  tradesRefreshKey?: string;
  onOpenDrawer: () => void;
  onBackToChart: () => void;
  onTogglePause: () => Promise<void>;
  onTriggerScan: () => Promise<void>;
  onSwitchCapitalMode: (mode: CapitalMode) => Promise<void>;
}

interface DashboardPayload {
  account: { balance: number; available: number; currency: string; brokerConnected: boolean; error?: string };
  workerStatuses?: WorkerStatuses;
  metrics: {
    openCount: number;
    closedCount: number;
    realizedPnl: number;
    unrealizedPnl: number;
    totalPnl: number;
    winRate: number;
    maxDrawdownPct: number;
  };
  activeTrades: ActiveTrade[];
  history: ClosedTrade[];
  snapshots: AccountSnapshot[];
  thoughts: WorkerThought[];
}

const TIME_RANGES = ['1h', '24h', '1w', '1m', '1y'] as const;

function formatElapsed(timestamp: string | null, now = Date.now()): string {
  if (!timestamp) return 'Idle';
  const elapsedMs = Math.max(0, now - new Date(timestamp).getTime());
  const minutes = Math.floor(elapsedMs / 60_000);
  if (minutes < 1) return 'Done just now';
  if (minutes < 60) return `Done ${minutes} ${minutes === 1 ? 'minute' : 'minutes'} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `Done ${hours} ${hours === 1 ? 'hour' : 'hours'} ago`;
  const days = Math.floor(hours / 24);
  return `Done ${days} ${days === 1 ? 'day' : 'days'} ago`;
}

export const DashboardView: React.FC<DashboardViewProps> = ({
  config,
  workerStatus,
  workerStatuses,
  tradesRefreshKey = '',
  onOpenDrawer,
  onBackToChart,
  onTogglePause,
  onTriggerScan,
  onSwitchCapitalMode,
}) => {
  const [range, setRange] = useState<(typeof TIME_RANGES)[number]>('24h');
  const [data, setData] = useState<DashboardPayload | null>(null);
  const [logName, setLogName] = useState<'entry_worker' | 'manager_worker' | 'system'>('entry_worker');
  const [logLines, setLogLines] = useState<string[]>([]);
  const [clockNow, setClockNow] = useState(Date.now());
  const chartContainerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);

  const loadDashboard = async (signal?: AbortSignal) => {
    const res = await fetch(`/api/dashboard?range=${range}`, { signal });
    if (res.ok) setData(await res.json());
  };

  const loadLogs = async (name: 'entry_worker' | 'manager_worker' | 'system', signal?: AbortSignal) => {
    const res = await fetch(`/api/logs/${name}?lines=40`, { signal });
    if (res.ok) {
      const json = await res.json();
      setLogLines(json.lines || []);
    }
  };

  useEffect(() => {
    let refreshing = false;
    let controller: AbortController | null = null;
    const refresh = async () => {
      if (refreshing) return;
      refreshing = true;
      controller = new AbortController();
      try {
        await loadDashboard(controller.signal);
        await loadLogs(logName, controller.signal);
      } catch (error) {
        if ((error as Error).name !== 'AbortError') {
          console.warn('Dashboard refresh failed:', (error as Error).message);
        }
      } finally {
        refreshing = false;
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 5000);
    return () => {
      window.clearInterval(timer);
      controller?.abort();
    };
  }, [range, config.capitalMode, config.paused, logName]);

  useEffect(() => {
    const timer = window.setInterval(() => setClockNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  // Only rebuild the equity chart when the curve itself changes, not on every live poll.
  const snapshotsKey = useMemo(
    () => (data?.snapshots ?? []).map((s) => `${s.timestamp}:${s.equity}`).join('|'),
    [data?.snapshots],
  );

  useEffect(() => {
    const el = chartContainerRef.current;
    if (!el || !data) return;

    if (chartRef.current) {
      chartRef.current.remove();
      chartRef.current = null;
    }

    const chart = createChart(el, {
      layout: {
        background: { type: ColorType.Solid, color: '#060b14' },
        textColor: '#8ca3bd',
        fontFamily: "'JetBrains Mono', monospace",
      },
      grid: {
        vertLines: { color: 'rgba(148,163,184,0.06)' },
        horzLines: { color: 'rgba(148,163,184,0.06)' },
      },
      width: el.clientWidth,
      height: 220,
    });

    const area = chart.addSeries(AreaSeries, {
      lineColor: '#00f0ff',
      topColor: 'rgba(0, 240, 255, 0.28)',
      bottomColor: 'rgba(0, 240, 255, 0.02)',
      lineWidth: 2,
    });

    const pts = data.snapshots.map((s, idx) => ({
      time: (Math.floor(new Date(s.timestamp).getTime() / 1000) + idx) as Time,
      value: s.equity,
    }));
    if (pts.length > 0) {
      area.setData(pts);
      chart.timeScale().fitContent();
    }

    chartRef.current = chart;
    const ro = new ResizeObserver(() => {
      if (chartContainerRef.current && chartRef.current) {
        chartRef.current.applyOptions({ width: chartContainerRef.current.clientWidth });
      }
    });
    ro.observe(el);

    return () => {
      ro.disconnect();
      chart.remove();
      chartRef.current = null;
    };
  }, [snapshotsKey]);

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
      {/* Top Bar */}
      <header
        className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 border-b shrink-0"
        style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={onOpenDrawer}
            aria-label="Open Navigation Menu"
            className="hud-btn-ghost p-2 rounded-md"
          >
            <Menu className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={onBackToChart}
            className="hud-btn-ghost px-2.5 py-1.5 rounded-md text-xs flex items-center gap-1"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            Chart
          </button>
          <h1 className="font-display font-bold text-base sm:text-lg">Performance Dashboard</h1>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Demo / Live Mode Switcher */}
          <div className="flex items-center p-0.5 rounded-md border" style={{ borderColor: 'var(--border-subtle)' }}>
            {(['demo', 'live'] as CapitalMode[]).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => onSwitchCapitalMode(m)}
                className="px-3 py-1.5 text-xs font-semibold uppercase rounded"
                style={
                  config.capitalMode === m
                    ? { backgroundColor: m === 'live' ? '#ef4444' : 'var(--accent)', color: '#041018' }
                    : { color: 'var(--text-muted)' }
                }
              >
                {m}
              </button>
            ))}
          </div>

          {/* Entry Worker controls; Manager Worker is independent. */}
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onTogglePause}
              className="hud-btn-primary px-3.5 py-1.5 rounded-md text-xs flex items-center gap-1.5"
            >
              {config.paused ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}
              {config.paused ? 'Resume Entry' : 'Pause Entry'}
            </button>
            <button
              type="button"
              onClick={() => void onTriggerScan()}
              className="hud-btn-ghost px-3.5 py-1.5 rounded-md text-xs flex items-center gap-1.5"
              title="Run Entry Worker scan now"
            >
              <Play className="w-3.5 h-3.5" />
              Scan Entry
            </button>
          </div>

          <button
            type="button"
            onClick={() => {
              void loadDashboard();
              void loadLogs(logName);
            }}
            aria-label="Refresh Dashboard"
            className="hud-btn-ghost p-2 rounded-md"
          >
            <RefreshCw className="w-4 h-4" />
          </button>
        </div>
      </header>

      <div className="flex-1 overflow-y-auto p-4 space-y-5 max-w-7xl w-full mx-auto">
        {/* Time Filter Strip */}
        <div className="flex items-center justify-between flex-wrap gap-2">
          <div className="text-xs text-slate-400 font-mono-num">
            System: {workerStatus.toUpperCase()} · Balance:{' '}
            {data?.account.brokerConnected ? `$${data.account.balance.toFixed(2)}` : 'Offline'}{' '}
            ({data?.account.brokerConnected ? `Capital.com ${config.capitalMode.toUpperCase()}` : data?.account.error || 'Broker Offline'})
          </div>
          <div className="flex items-center gap-1 p-1 rounded-md border" style={{ borderColor: 'var(--border-subtle)' }}>
            {TIME_RANGES.map((r) => (
              <button
                key={r}
                type="button"
                onClick={() => setRange(r)}
                className="px-2.5 py-1 text-xs font-mono-num rounded"
                style={
                  range === r
                    ? { backgroundColor: 'var(--accent)', color: 'var(--accent-text)', fontWeight: 600 }
                    : { color: 'var(--text-muted)' }
                }
              >
                {r}
              </button>
            ))}
          </div>
        </div>

        {/* Entry and Manager Worker Status */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          {([
            ['entry_worker', 'Entry Worker'],
            ['manager_worker', 'Manager Worker'],
          ] as const).map(([worker, label]) => {
            const status = workerStatuses[worker];
            const paused = worker === 'entry_worker' && config.paused;
            const isRunning = status.running;
            const managerIdle = worker === 'manager_worker' && !isRunning && (data?.activeTrades.length ?? 0) === 0;
            const statusLabel = paused
              ? 'Paused'
              : isRunning
                ? 'Running'
                : managerIdle
                  ? 'Idle'
                  : formatElapsed(status.completedAt, clockNow);
            const statusColor = paused ? 'var(--warn)' : isRunning ? 'var(--accent)' : 'var(--text-muted)';
            return (
              <div key={worker} className="hud-panel p-4 space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-sm font-display font-bold">{label}</div>
                  <div className="text-xs font-semibold" style={{ color: statusColor }}>{statusLabel}</div>
                </div>
                <div className="text-xs text-slate-400 truncate" title={status.lastResult || undefined}>
                  {worker === 'manager_worker'
                    ? `${status.lastResult || 'Waiting for an open trade.'} · every ${config.managerRunIntervalMinutes} min`
                    : status.lastResult || 'Waiting for the next market scan.'}
                </div>
              </div>
            );
          })}
        </div>

        {/* KPI Cards */}
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
          {[
            { label: 'Open Trades', value: `${data?.metrics.openCount ?? 0} / ${config.maxConcurrentTrades}` },
            { label: 'Closed Trades', value: `${data?.metrics.closedCount ?? 0}` },
            {
              label: 'Net P&L',
              value: `${(data?.metrics.totalPnl ?? 0) >= 0 ? '+' : ''}$${(data?.metrics.totalPnl ?? 0).toFixed(2)}`,
              color: (data?.metrics.totalPnl ?? 0) >= 0 ? 'var(--bull)' : 'var(--bear)',
            },
            { label: 'Win Rate', value: `${data?.metrics.winRate ?? 0}%` },
            { label: 'Max Drawdown', value: `${data?.metrics.maxDrawdownPct ?? 0}%` },
            { label: 'Risk Limit', value: `${config.maxRiskPercent}% Max` },
          ].map((k) => (
            <div key={k.label} className="hud-panel p-3.5">
              <div className="text-xs text-slate-400">{k.label}</div>
              <div
                className="mt-1 text-lg font-mono-num font-bold"
                style={k.color ? { color: k.color } : undefined}
              >
                {k.value}
              </div>
            </div>
          ))}
        </div>

        {/* Active broker positions, including positions imported from outside the bot. */}
        {(data?.activeTrades.length || 0) > 0 && (
          <section className="hud-panel p-4 space-y-2">
            <div className="text-sm font-display font-bold">Open Positions</div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
              {data?.activeTrades.map((trade) => (
                <div key={trade.id} className="rounded border border-white/10 bg-black/25 p-3 text-xs space-y-1">
                  <div className="flex justify-between gap-2">
                    <span className="font-semibold">{trade.pair} {trade.direction} · {trade.size}</span>
                    <span className="text-slate-400">{trade.source === 'broker' ? 'Broker / manual' : 'Bot'}</span>
                  </div>
                  <div className="text-slate-400">
                    Entry {trade.entryPrice} · SL {trade.riskUnknown ? 'Not set (risk unknown)' : trade.sl} · TP {trade.tp}
                  </div>
                  <div className="text-slate-400">P&L ${trade.pnl.toFixed(2)} · Slot {data.activeTrades.indexOf(trade) + 1}/{config.maxConcurrentTrades}</div>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* Equity Curve */}
        <div className="hud-panel p-4">
          <div className="text-sm font-display font-bold mb-2">Account Equity Curve ({range})</div>
          <div className="relative w-full h-[220px]">
            <div ref={chartContainerRef} className="w-full h-[220px]" />
            {data && data.snapshots.length === 0 && (
              <div className="absolute inset-0 z-20 flex items-center justify-center text-xs text-slate-400 pointer-events-none text-center px-4">
                No real account snapshots recorded yet — first snapshot saves automatically on trade execution or close.
              </div>
            )}
          </div>
        </div>

        {/* Worker Thoughts & Logs */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div className="hud-panel p-4 space-y-2.5">
            <div className="text-sm font-display font-bold">Latest Worker Thought Traces</div>
            <div className="space-y-2 max-h-64 overflow-y-auto">
              {(data?.thoughts || []).length === 0 ? (
                <div className="text-xs text-slate-400">No worker thoughts recorded yet. Trigger an Entry Worker scan from this dashboard.</div>
              ) : (
                data?.thoughts.map((t) => (
                  <div key={t.id} className="p-2.5 rounded border border-white/10 bg-black/25 text-xs space-y-1">
                    <div className="flex items-center justify-between font-mono-num text-[11px] text-slate-400">
                      <span>{t.worker} · {t.pair} · {t.action}</span>
                      <span>{new Date(t.createdAt).toLocaleTimeString()}</span>
                    </div>
                    <div className="text-slate-200">{t.thought}</div>
                  </div>
                ))
              )}
            </div>
          </div>

          <div className="hud-panel p-4 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="text-sm font-display font-bold flex items-center gap-1.5">
                <Terminal className="w-4 h-4" style={{ color: 'var(--accent)' }} />
                System & Worker Logs
              </div>
              <div className="flex items-center gap-1">
                {(['entry_worker', 'manager_worker', 'system'] as const).map((ln) => (
                  <button
                    key={ln}
                    type="button"
                    onClick={() => setLogName(ln)}
                    className="px-2 py-1 text-[11px] font-mono-num rounded border"
                    style={
                      logName === ln
                        ? { borderColor: 'var(--accent)', color: 'var(--accent)', backgroundColor: 'var(--accent-soft)' }
                        : { borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }
                    }
                  >
                    {ln}
                  </button>
                ))}
              </div>
            </div>
            <pre className="p-2.5 rounded bg-black/40 border border-white/10 text-[11px] font-mono-num max-h-64 overflow-y-auto whitespace-pre-wrap text-slate-300">
              {logLines.length > 0 ? logLines.join('\n') : 'Log file is empty.'}
            </pre>
          </div>
        </div>

        {/* Trade History Table */}
        <div className="hud-panel p-4 space-y-2.5">
          <div className="text-sm font-display font-bold">Closed Trade History</div>
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead>
                <tr className="border-b border-white/10 text-slate-400">
                  <th className="py-2 pr-3">Pair</th>
                  <th className="py-2 pr-3">Side</th>
                  <th className="py-2 pr-3 text-right">Entry</th>
                  <th className="py-2 pr-3 text-right">Exit</th>
                  <th className="py-2 pr-3 text-right">P&L</th>
                  <th className="py-2 pr-3 text-right">R</th>
                  <th className="py-2">Reason</th>
                </tr>
              </thead>
              <tbody className="font-mono-num">
                {(data?.history || []).length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-4 text-center text-slate-400 font-sans">
                      No closed trades in this time range yet.
                    </td>
                  </tr>
                ) : (
                  data?.history.map((h) => (
                    <tr key={h.id} className="border-b border-white/5 hover:bg-white/5">
                      <td className="py-2 pr-3 font-semibold">{h.pair}</td>
                      <td className="py-2 pr-3" style={{ color: h.direction === 'BUY' ? 'var(--bull)' : 'var(--bear)' }}>
                        {h.direction}
                      </td>
                      <td className="py-2 pr-3 text-right">{h.entryPrice}</td>
                      <td className="py-2 pr-3 text-right">{h.exitPrice}</td>
                      <td className="py-2 pr-3 text-right" style={{ color: h.realizedPnl >= 0 ? 'var(--bull)' : 'var(--bear)' }}>
                        {h.realizedPnl >= 0 ? '+' : ''}${h.realizedPnl.toFixed(2)}
                      </td>
                      <td className="py-2 pr-3 text-right">{h.rMultiple}R</td>
                      <td className="py-2 font-sans text-slate-300">{h.closeReason}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
};
