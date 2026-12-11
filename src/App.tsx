import { useEffect, useState } from 'react';
import type {
  ActiveChartIndicator,
  ActiveTrade,
  AgentStatus,
  AssetPair,
  CapitalMode,
  ChatMessage,
  ChatSession,
  EnvStatus,
  LiveTick,
  PendingApproval,
  SystemConfig,
  TradingMode,
  WorkerStatuses,
} from '../shared/types';
import { CoPilotDrawer } from './components/CoPilotDrawer';
import { DashboardView } from './components/DashboardView';
import { PermissionsView } from './components/PermissionsView';
import { SettingsView } from './components/SettingsView';
import { SideDrawer, type AppScreen } from './components/SideDrawer';
import { SkillsPluginsView } from './components/SkillsPluginsView';
import { TradingChart } from './components/TradingChart';
import { useOnlineStatus } from './hooks/usePWAInstall';

export default function App() {
  const isOnline = useOnlineStatus();
  const [screen, setScreen] = useState<AppScreen>('chart');
  const [drawerOpen, setDrawerOpen] = useState(false);

  const [config, setConfig] = useState<SystemConfig>({
    mode: 'intraday',
    capitalMode: 'demo',
    paused: false,
    theme: 'cyan_neon',
    maxConcurrentTrades: 4,
    maxRiskPercent: 2,
    managerRunIntervalMinutes: 5,
    selectedPair: 'XAUUSD',
    showSmcOverlay: true,
    showPluginOverlay: true,
  });

  const [workerStatus, setWorkerStatus] = useState<AgentStatus>('idle');
  const [workerStatuses, setWorkerStatuses] = useState<WorkerStatuses>({
    entry_worker: { running: false, startedAt: null, completedAt: null, lastResult: null },
    manager_worker: { running: false, startedAt: null, completedAt: null, lastResult: null },
  });
  const [envStatus, setEnvStatus] = useState<EnvStatus | null>(null);
  const [activeTrades, setActiveTrades] = useState<ActiveTrade[]>([]);
  const [activeIndicators, setActiveIndicators] = useState<ActiveChartIndicator[]>([]);
  const [liveTick, setLiveTick] = useState<LiveTick | null>(null);
  const [sessions, setSessions] = useState<ChatSession[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string>('');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [sendingChat, setSendingChat] = useState(false);

  // Apply Arohi theme to <html>
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', config.theme);
  }, [config.theme]);

  // Initial state & sessions load
  useEffect(() => {
    fetch('/api/state')
      .then((r) => r.json())
      .then((data) => {
        if (data.config) setConfig(data.config);
        if (data.workerStatus) setWorkerStatus(data.workerStatus);
        if (data.workerStatuses) setWorkerStatuses(data.workerStatuses);
        if (data.envStatus) setEnvStatus(data.envStatus);
        if (data.activeTrades) setActiveTrades(data.activeTrades);
      })
      .catch(() => {});

    fetch('/api/chat/sessions')
      .then((r) => r.json())
      .then((data) => {
        const list = (data.sessions || []) as ChatSession[];
        setSessions(list);
        if (list.length > 0) {
          setActiveSessionId(list[0].id);
        }
      })
      .catch(() => {});

    fetch('/api/indicators')
      .then((r) => r.json())
      .then((data) => {
        if (Array.isArray(data.active)) {
          setActiveIndicators(data.active);
        }
      })
      .catch(() => {});
  }, []);

  // Load messages when active session changes
  useEffect(() => {
    if (!activeSessionId) return;
    fetch(`/api/chat/sessions/${activeSessionId}/messages`)
      .then((r) => r.json())
      .then((data) => setMessages(data.messages || []))
      .catch(() => {});
  }, [activeSessionId]);

  // Live WebSocket stream (/ws)
  useEffect(() => {
    let ws: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(`${proto}//${window.location.host}/ws`);
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data) as { event: string; data: unknown };
          if (msg.event === 'init') {
            const init = msg.data as {
              config: SystemConfig;
              workerStatus: AgentStatus;
              workerStatuses?: WorkerStatuses;
              activeTrades: ActiveTrade[];
              activeIndicators?: ActiveChartIndicator[];
              tick: LiveTick;
            };
            if (init.config) setConfig(init.config);
            if (init.workerStatus) setWorkerStatus(init.workerStatus);
            if (init.workerStatuses) setWorkerStatuses(init.workerStatuses);
            if (init.activeTrades) setActiveTrades(init.activeTrades);
            if (Array.isArray(init.activeIndicators)) setActiveIndicators(init.activeIndicators);
            if (init.tick) setLiveTick(init.tick);
          } else if (msg.event === 'tick') {
            setLiveTick(msg.data as LiveTick);
          } else if (msg.event === 'worker_status') {
            const st = msg.data as { status: AgentStatus };
            setWorkerStatus(st.status);
          } else if (msg.event === 'worker_runs') {
            setWorkerStatuses(msg.data as WorkerStatuses);
          } else if (msg.event === 'trades_updated') {
            const tr = msg.data as { activeTrades: ActiveTrade[] };
            setActiveTrades(tr.activeTrades || []);
          } else if (msg.event === 'indicators_updated') {
            const ind = msg.data as { active?: ActiveChartIndicator[] };
            if (Array.isArray(ind.active)) setActiveIndicators(ind.active);
          } else if (msg.event === 'config_updated') {
            setConfig(msg.data as SystemConfig);
          }
        } catch {
          // ignore malformed frames
        }
      };
      ws.onclose = () => {
        reconnectTimer = setTimeout(connect, 2500);
      };
    };

    connect();
    return () => {
      if (reconnectTimer) clearTimeout(reconnectTimer);
      ws?.close();
    };
  }, []);

  const updateConfig = async (patch: Partial<SystemConfig>) => {
    const res = await fetch('/api/config', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || 'Could not save configuration.');
    setConfig(json.config);
    setWorkerStatus(json.workerStatus);
  };

  const handleQuickTrade = async (direction: 'BUY' | 'SELL') => {
    await fetch('/api/trades/open', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pair: config.selectedPair, direction }),
    });
    const res = await fetch('/api/trades/active');
    if (res.ok) {
      const data = await res.json();
      setActiveTrades(data.trades || []);
    }
  };

  const handleCloseTrade = async (id: string) => {
    await fetch(`/api/trades/${id}`, { method: 'DELETE' });
    const res = await fetch('/api/trades/active');
    if (res.ok) {
      const data = await res.json();
      setActiveTrades(data.trades || []);
    }
  };

  const handleTriggerScan = async () => {
    await fetch('/api/workers/trigger-entry', { method: 'POST' });
  };

  const handleCreateSession = async () => {
    const res = await fetch('/api/chat/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    if (res.ok) {
      const { session } = (await res.json()) as { session: ChatSession };
      setSessions((prev) => [session, ...prev]);
      setActiveSessionId(session.id);
      setMessages([]);
    }
  };

  const handleDeleteSession = async (id: string) => {
    await fetch(`/api/chat/sessions/${id}`, { method: 'DELETE' });
    const next = sessions.filter((s) => s.id !== id);
    setSessions(next);
    if (activeSessionId === id && next.length > 0) {
      setActiveSessionId(next[0].id);
    }
  };

  const handleSendMessage = async (text: string) => {
    let sid = activeSessionId;
    if (!sid) {
      const res = await fetch('/api/chat/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: text.slice(0, 32) }),
      });
      const { session } = (await res.json()) as { session: ChatSession };
      setSessions((prev) => [session, ...prev]);
      sid = session.id;
      setActiveSessionId(sid);
    }

    const optimisticUser: ChatMessage = {
      id: `temp_${Date.now()}`,
      sessionId: sid,
      role: 'user',
      content: text,
      createdAt: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, optimisticUser]);
    setSendingChat(true);

    try {
      const res = await fetch(`/api/chat/sessions/${sid}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: text }),
      });
      if (res.ok) {
        const refreshed = await fetch(`/api/chat/sessions/${sid}/messages`).then((r) => r.json());
        setMessages(refreshed.messages || []);
      }
    } finally {
      setSendingChat(false);
    }
  };

  const handleResolveApproval = async (approval: PendingApproval, decision: 'approve' | 'reject') => {
    await fetch('/api/chat/approve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: activeSessionId, approval, decision }),
    });
    const refreshed = await fetch(`/api/chat/sessions/${activeSessionId}/messages`).then((r) => r.json());
    setMessages(refreshed.messages || []);
  };

  const handleReloadEnv = async () => {
    const res = await fetch('/api/env/reload', { method: 'POST' });
    if (res.ok) {
      const json = await res.json();
      setEnvStatus(json.envStatus);
    }
  };

  return (
    <div className="h-dvh w-full flex flex-col overflow-hidden select-none sm:select-text">
      {!isOnline && (
        <div className="bg-amber-500 text-slate-950 text-xs font-semibold px-3 py-1 text-center shrink-0">
          Offline Mode — Cached HUD active
        </div>
      )}

      <main className="flex-1 min-h-0 flex flex-col overflow-hidden">
        {screen === 'chart' && (
          <TradingChart
            config={config}
            activeTrades={activeTrades}
            activeIndicators={activeIndicators}
            liveTick={liveTick}
            onOpenDrawer={() => setDrawerOpen(true)}
            onSelectPair={(selectedPair: AssetPair) => updateConfig({ selectedPair })}
            onSelectMode={(mode: TradingMode) => updateConfig({ mode })}
            onToggleSmc={() => updateConfig({ showSmcOverlay: !config.showSmcOverlay })}
            onTogglePluginOverlay={() => updateConfig({ showPluginOverlay: !config.showPluginOverlay })}
            onIndicatorsChanged={setActiveIndicators}
            onQuickTrade={handleQuickTrade}
            onCloseTrade={handleCloseTrade}
          />
        )}

        {screen === 'dashboard' && (
          <DashboardView
            config={config}
            workerStatus={workerStatus}
            workerStatuses={workerStatuses}
            tradesRefreshKey={`${activeTrades.length}:${activeTrades.map((t) => `${t.id}@${t.updatedAt}`).join(',')}`}
            onOpenDrawer={() => setDrawerOpen(true)}
            onBackToChart={() => setScreen('chart')}
            onTogglePause={() => updateConfig({ paused: !config.paused })}
            onTriggerScan={handleTriggerScan}
            onSwitchCapitalMode={(capitalMode: CapitalMode) => updateConfig({ capitalMode })}
          />
        )}

        {screen === 'skills_plugins' && (
          <SkillsPluginsView
            onOpenDrawer={() => setDrawerOpen(true)}
            onBackToChart={() => setScreen('chart')}
          />
        )}

        {screen === 'settings' && (
          <SettingsView
            config={config}
            envStatus={envStatus}
            onOpenDrawer={() => setDrawerOpen(true)}
            onBackToChart={() => setScreen('chart')}
            onUpdateConfig={updateConfig}
            onReloadEnv={handleReloadEnv}
          />
        )}

        {screen === 'permissions' && (
          <PermissionsView
            onOpenDrawer={() => setDrawerOpen(true)}
            onBackToChart={() => setScreen('chart')}
          />
        )}
      </main>

      {/* Compact Click-to-Toggle Bottom Co-Pilot Inbox */}
      {screen === 'chart' && (
        <CoPilotDrawer
          sessions={sessions}
          activeSessionId={activeSessionId}
          messages={messages}
          sending={sendingChat}
          onSelectSession={setActiveSessionId}
          onCreateSession={handleCreateSession}
          onSendMessage={handleSendMessage}
          onResolveApproval={handleResolveApproval}
        />
      )}

      <SideDrawer
        open={drawerOpen}
        activeScreen={screen}
        workerStatus={workerStatus}
        sessions={sessions}
        activeSessionId={activeSessionId}
        onClose={() => setDrawerOpen(false)}
        onNavigate={setScreen}
        onCreateSession={handleCreateSession}
        onSelectSession={setActiveSessionId}
        onDeleteSession={handleDeleteSession}
      />
    </div>
  );
}
