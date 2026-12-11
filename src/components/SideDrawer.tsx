import React, { useState } from 'react';
import {
  BarChart3,
  CandlestickChart,
  Check,
  Copy,
  Cpu,
  History,
  MessageSquarePlus,
  Puzzle,
  Settings,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import type { AgentStatus, ChatSession } from '../../shared/types';

export type AppScreen = 'chart' | 'dashboard' | 'skills_plugins' | 'settings' | 'permissions';

interface SideDrawerProps {
  open: boolean;
  activeScreen: AppScreen;
  workerStatus: AgentStatus;
  sessions: ChatSession[];
  activeSessionId: string;
  onClose: () => void;
  onNavigate: (screen: AppScreen) => void;
  onCreateSession: () => Promise<void>;
  onSelectSession: (id: string) => void;
  onDeleteSession: (id: string) => Promise<void>;
}

export const SideDrawer: React.FC<SideDrawerProps> = ({
  open,
  activeScreen,
  workerStatus,
  sessions,
  activeSessionId,
  onClose,
  onNavigate,
  onCreateSession,
  onSelectSession,
  onDeleteSession,
}) => {
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [showSessions, setShowSessions] = useState(false);

  if (!open) return null;

  const copyId = async (id: string) => {
    try {
      await navigator.clipboard.writeText(id);
      setCopiedId(id);
      setTimeout(() => setCopiedId(null), 1500);
    } catch {
      // ignore clipboard errors
    }
  };

  const navItems: Array<{ id: AppScreen; label: string; icon: React.ReactNode }> = [
    { id: 'chart', label: 'Chart', icon: <CandlestickChart className="w-4 h-4" /> },
    { id: 'dashboard', label: 'Dashboard', icon: <BarChart3 className="w-4 h-4" /> },
    { id: 'skills_plugins', label: 'Skills & Plugins', icon: <Puzzle className="w-4 h-4" /> },
    { id: 'settings', label: 'Settings', icon: <Settings className="w-4 h-4" /> },
    { id: 'permissions', label: 'Permissions', icon: <ShieldCheck className="w-4 h-4" /> },
  ];

  return (
    <div className="fixed inset-0 z-50 flex">
      <div
        className="fixed inset-0 bg-black/60 backdrop-blur-xs"
        onClick={onClose}
        aria-hidden="true"
      />

      <aside
        aria-label="Main Navigation Drawer"
        className="relative z-10 w-[290px] max-w-[85vw] h-full flex flex-col border-r"
        style={{
          backgroundColor: 'var(--bg-surface-solid)',
          borderColor: 'var(--border-hud)',
        }}
      >
        {/* Top AI Identity + Active Session + New Chat */}
        <div className="p-4 border-b space-y-3" style={{ borderColor: 'var(--border-subtle)' }}>
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <div
                className="w-9 h-9 rounded-md flex items-center justify-center border"
                style={{
                  backgroundColor: 'var(--accent-soft)',
                  borderColor: 'var(--border-hud)',
                  color: 'var(--accent)',
                }}
              >
                <Cpu className="w-5 h-5" />
              </div>
              <div>
                <div className="font-display font-bold text-sm leading-tight">Arohi Trader</div>
                <div className="text-[11px] font-mono-num text-slate-400">
                  AI: {workerStatus.toUpperCase()}
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close Menu"
              className="p-2 rounded hover:bg-white/10"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded bg-black/30 border border-white/10 text-xs">
            <span className="font-mono-num truncate text-slate-300">{activeSessionId}</span>
            <button
              type="button"
              onClick={() => copyId(activeSessionId)}
              aria-label="Copy Active Session ID"
              className="p-1 rounded hover:bg-white/10 shrink-0"
            >
              {copiedId === activeSessionId ? (
                <Check className="w-3.5 h-3.5 text-emerald-400" />
              ) : (
                <Copy className="w-3.5 h-3.5 text-slate-400" />
              )}
            </button>
          </div>

          <button
            type="button"
            onClick={async () => {
              await onCreateSession();
              onNavigate('chart');
              onClose();
            }}
            className="hud-btn-primary w-full min-h-[42px] rounded-md text-xs flex items-center justify-center gap-2"
          >
            <MessageSquarePlus className="w-4 h-4" />
            New Chat
          </button>
        </div>

        {/* Navigation Links + Session List */}
        <nav className="flex-1 overflow-y-auto p-3 space-y-1">
          <button
            type="button"
            onClick={() => setShowSessions((v) => !v)}
            className="w-full flex items-center justify-between px-3 min-h-[44px] rounded-md text-sm hover:bg-white/5"
            style={showSessions ? { color: 'var(--accent)', backgroundColor: 'var(--accent-soft)' } : undefined}
          >
            <span className="flex items-center gap-2.5">
              <History className="w-4 h-4" />
              Session List ({sessions.length})
            </span>
          </button>

          {showSessions && (
            <div className="pl-2 pr-1 py-1 space-y-1 max-h-56 overflow-y-auto border-b mb-2" style={{ borderColor: 'var(--border-subtle)' }}>
              {sessions.map((s) => (
                <div
                  key={s.id}
                  className="flex items-center justify-between gap-1 px-2 py-1.5 rounded text-xs"
                  style={
                    s.id === activeSessionId
                      ? { backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }
                      : { backgroundColor: 'rgba(255,255,255,0.03)' }
                  }
                >
                  <button
                    type="button"
                    onClick={() => {
                      onSelectSession(s.id);
                      onNavigate('chart');
                      onClose();
                    }}
                    className="flex-1 text-left truncate"
                  >
                    {s.title}
                  </button>
                  <button
                    type="button"
                    aria-label={`Copy ID ${s.id}`}
                    onClick={() => copyId(s.id)}
                    className="p-1 hover:bg-white/10 rounded"
                  >
                    {copiedId === s.id ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                  </button>
                  {sessions.length > 1 && (
                    <button
                      type="button"
                      aria-label={`Delete Session ${s.title}`}
                      onClick={() => onDeleteSession(s.id)}
                      className="p-1 hover:text-red-400 rounded"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}

          {navItems.map((item) => {
            const active = activeScreen === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  onNavigate(item.id);
                  onClose();
                }}
                className="w-full flex items-center gap-2.5 px-3 min-h-[44px] rounded-md text-sm font-medium transition-colors"
                style={
                  active
                    ? { backgroundColor: 'var(--accent-soft)', color: 'var(--accent)', border: '1px solid var(--border-hud)' }
                    : { color: 'var(--text-primary)' }
                }
              >
                {item.icon}
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>
      </aside>
    </div>
  );
};
