import React, { useEffect, useState } from 'react';
import { ArrowLeft, CheckCircle2, Menu, Palette, RefreshCw, Save, Shield, XCircle } from 'lucide-react';
import {
  type EnvStatus,
  type SystemConfig,
  type ThemeId,
} from '../../shared/types';

interface SettingsViewProps {
  config: SystemConfig;
  envStatus: EnvStatus | null;
  onOpenDrawer: () => void;
  onBackToChart: () => void;
  onUpdateConfig: (patch: Partial<SystemConfig>) => Promise<void>;
  onReloadEnv: () => Promise<void>;
}

const THEMES: Array<{ id: ThemeId; name: string; swatch: string }> = [
  { id: 'cyan_neon', name: 'Cyan Neon', swatch: '#00f0ff' },
  { id: 'emerald_matrix', name: 'Emerald Matrix', swatch: '#10f5a0' },
  { id: 'violet_nebula', name: 'Violet Nebula', swatch: '#e879f9' },
  { id: 'solar_crimson', name: 'Solar Gold / Crimson', swatch: '#f59e0b' },
];

export const SettingsView: React.FC<SettingsViewProps> = ({
  config,
  envStatus,
  onOpenDrawer,
  onBackToChart,
  onUpdateConfig,
  onReloadEnv,
}) => {
  const [maxTradesDraft, setMaxTradesDraft] = useState(String(config.maxConcurrentTrades));
  const [maxRiskDraft, setMaxRiskDraft] = useState(String(config.maxRiskPercent));
  const [managerIntervalDraft, setManagerIntervalDraft] = useState(String(config.managerRunIntervalMinutes));
  const [savingLimits, setSavingLimits] = useState(false);
  const [limitsMessage, setLimitsMessage] = useState<{ ok: boolean; text: string } | null>(null);

  // Keep drafts aligned with server-confirmed values (e.g. after another client updates settings).
  useEffect(() => {
    setMaxTradesDraft(String(config.maxConcurrentTrades));
    setMaxRiskDraft(String(config.maxRiskPercent));
    setManagerIntervalDraft(String(config.managerRunIntervalMinutes));
  }, [config.maxConcurrentTrades, config.maxRiskPercent, config.managerRunIntervalMinutes]);

  const saveLimits = async () => {
    const maxTrades = Number(maxTradesDraft);
    const maxRisk = Number(maxRiskDraft);
    const managerInterval = Number(managerIntervalDraft);

    if (!Number.isInteger(maxTrades) || maxTrades < 1 || maxTrades > 20) {
      setLimitsMessage({ ok: false, text: 'Max concurrent trades must be a whole number between 1 and 20.' });
      return;
    }
    if (!Number.isFinite(maxRisk) || maxRisk < 0.5 || maxRisk > 25) {
      setLimitsMessage({ ok: false, text: 'Max risk percent must be between 0.5 and 25.' });
      return;
    }
    if (!Number.isInteger(managerInterval) || managerInterval < 1 || managerInterval > 1440) {
      setLimitsMessage({ ok: false, text: 'Manager interval must be a whole number of minutes between 1 and 1440.' });
      return;
    }

    setSavingLimits(true);
    setLimitsMessage(null);
    try {
      await onUpdateConfig({
        maxConcurrentTrades: maxTrades,
        maxRiskPercent: maxRisk,
        managerRunIntervalMinutes: managerInterval,
      });
      setLimitsMessage({ ok: true, text: 'Saved. Workers use the new limits on their next run.' });
    } catch (err) {
      setLimitsMessage({ ok: false, text: (err as Error).message || 'Could not save settings.' });
    } finally {
      setSavingLimits(false);
    }
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
      <header
        className="flex items-center justify-between gap-3 px-4 py-3 border-b shrink-0"
        style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
      >
        <div className="flex items-center gap-2.5">
          <button type="button" onClick={onOpenDrawer} aria-label="Open Navigation Menu" className="hud-btn-ghost p-2 rounded-md">
            <Menu className="w-4 h-4" />
          </button>
          <button type="button" onClick={onBackToChart} className="hud-btn-ghost px-2.5 py-1.5 rounded-md text-xs flex items-center gap-1">
            <ArrowLeft className="w-3.5 h-3.5" />
            Chart
          </button>
          <h1 className="font-display font-bold text-base sm:text-lg">Operational Settings</h1>
        </div>
        <button type="button" onClick={onReloadEnv} className="hud-btn-ghost px-3 py-1.5 rounded-md text-xs flex items-center gap-1.5">
          <RefreshCw className="w-3.5 h-3.5" />
          Reload .env
        </button>
      </header>

      <div className="flex-1 overflow-y-auto p-4 space-y-5 max-w-4xl w-full mx-auto">
        {/* Strict Hard Limits: free numeric input + explicit save */}
        <section className="hud-panel p-4 space-y-3">
          <div className="flex items-center gap-2 font-display font-bold text-sm">
            <Shield className="w-4 h-4" style={{ color: 'var(--accent)' }} />
            Risk Limits & Manager Schedule
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 text-xs">
            <label className="space-y-1.5 block">
              <span className="text-slate-300 block">Max Concurrent Trades</span>
              <input
                type="number"
                min={1}
                max={20}
                step={1}
                inputMode="numeric"
                value={maxTradesDraft}
                onChange={(e) => setMaxTradesDraft(e.target.value)}
                className="w-full bg-black/40 border border-white/15 rounded px-3 py-2 font-mono-num"
              />
            </label>

            <label className="space-y-1.5 block">
              <span className="text-slate-300 block">Max % Balance Risk / Exposure</span>
              <input
                type="number"
                min={0.5}
                max={25}
                step={0.1}
                inputMode="decimal"
                value={maxRiskDraft}
                onChange={(e) => setMaxRiskDraft(e.target.value)}
                className="w-full bg-black/40 border border-white/15 rounded px-3 py-2 font-mono-num"
              />
            </label>

            <label className="space-y-1.5 block">
              <span className="text-slate-300 block">Manager Run Interval (Minutes)</span>
              <input
                type="number"
                min={1}
                max={1440}
                step={1}
                inputMode="numeric"
                value={managerIntervalDraft}
                onChange={(e) => setManagerIntervalDraft(e.target.value)}
                className="w-full bg-black/40 border border-white/15 rounded px-3 py-2 font-mono-num"
              />
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void saveLimits()}
              disabled={savingLimits}
              className="hud-btn-primary px-3.5 py-1.5 rounded-md text-xs flex items-center gap-1.5 disabled:opacity-60"
            >
              <Save className="w-3.5 h-3.5" />
              {savingLimits ? 'Saving…' : 'Save Settings'}
            </button>
            {limitsMessage && (
              <span className="text-[11px]" style={{ color: limitsMessage.ok ? 'var(--bull)' : 'var(--bear)' }}>
                {limitsMessage.text}
              </span>
            )}
          </div>
          <p className="text-[11px] text-slate-400">
            Trading mode is switched from the Chart screen; the AI workers follow that selection.
          </p>
        </section>

        {/* Arohi Theme Selector */}
        <section className="hud-panel p-4 space-y-3">
          <div className="flex items-center gap-2 font-display font-bold text-sm">
            <Palette className="w-4 h-4" style={{ color: 'var(--accent)' }} />
            Arohi HUD Theme Palette
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {THEMES.map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => onUpdateConfig({ theme: t.id })}
                className="p-3 rounded-md border text-left flex items-center gap-2.5 text-xs"
                style={
                  config.theme === t.id
                    ? { borderColor: t.swatch, backgroundColor: 'rgba(255,255,255,0.06)' }
                    : { borderColor: 'var(--border-subtle)' }
                }
              >
                <span className="w-4 h-4 rounded-sm shrink-0" style={{ backgroundColor: t.swatch }} />
                <span className="font-medium">{t.name}</span>
              </button>
            ))}
          </div>
        </section>

        {/* Read-Only .env Credential Health (NO credential inputs in UI) */}
        <section className="hud-panel p-4 space-y-3">
          <div className="font-display font-bold text-sm">.env Configuration Status (Server-Side Only)</div>
          <p className="text-xs text-slate-400">
            সব API ক্রেডেনশিয়াল ও OpenAI-কম্প্যাটিবল এন্ডপয়েন্ট শুধুমাত্র সার্ভারের .env ফাইলে থাকে। এখানে শুধু সংযোগের অবস্থা দেখানো হচ্ছে।
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
            {[
              { label: 'System Assistant LLM', ok: envStatus?.assistant.configured, model: envStatus?.assistant.model },
              { label: 'Trading Workers LLM (Shared)', ok: envStatus?.workers.configured, model: envStatus?.workers.model },
              { label: 'Memory Agent LLM', ok: envStatus?.memory.configured, model: envStatus?.memory.model },
              { label: 'Memory Embedding Model', ok: envStatus?.embedding.configured, model: envStatus?.embedding.model },
              { label: 'Capital.com Demo Account', ok: envStatus?.capitalDemoConfigured, model: envStatus?.capitalDemoConfigured ? 'Configured in .env' : 'Not set in .env' },
              { label: 'Capital.com Live Account', ok: envStatus?.capitalLiveConfigured, model: envStatus?.capitalLiveConfigured ? 'Configured in .env' : 'Not set in .env' },
            ].map((item) => (
              <div key={item.label} className="p-3 rounded border border-white/10 bg-black/25 flex items-center justify-between gap-2">
                <div>
                  <div className="font-semibold">{item.label}</div>
                  <div className="text-[11px] font-mono-num text-slate-400">{item.model || '—'}</div>
                </div>
                {item.ok ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                ) : (
                  <XCircle className="w-4 h-4 text-amber-400 shrink-0" />
                )}
              </div>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
};
