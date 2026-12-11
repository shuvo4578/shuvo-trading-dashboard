import React, { useState } from 'react';
import { ArrowLeft, Bell, Download, Lock, Menu, Smartphone, Wifi } from 'lucide-react';
import { useOnlineStatus, usePWAInstall } from '../hooks/usePWAInstall';

interface PermissionsViewProps {
  onOpenDrawer: () => void;
  onBackToChart: () => void;
}

export const PermissionsView: React.FC<PermissionsViewProps> = ({
  onOpenDrawer,
  onBackToChart,
}) => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const isOnline = useOnlineStatus();
  const [notifPerm, setNotifPerm] = useState<string>(
    typeof Notification !== 'undefined' ? Notification.permission : 'unsupported'
  );
  const [wakeActive, setWakeActive] = useState(false);

  const requestNotifications = async () => {
    if (typeof Notification === 'undefined') return;
    const res = await Notification.requestPermission();
    setNotifPerm(res);
  };

  const toggleWakeLock = async () => {
    try {
      const nav = navigator as unknown as { wakeLock?: { request: (type: 'screen') => Promise<{ release: () => Promise<void> }> } };
      if (nav.wakeLock) {
        await nav.wakeLock.request('screen');
        setWakeActive(true);
      }
    } catch {
      setWakeActive(false);
    }
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
      <header
        className="flex items-center gap-2.5 px-4 py-3 border-b shrink-0"
        style={{ backgroundColor: 'var(--bg-surface)', borderColor: 'var(--border-subtle)' }}
      >
        <button type="button" onClick={onOpenDrawer} aria-label="Open Navigation Menu" className="hud-btn-ghost p-2 rounded-md">
          <Menu className="w-4 h-4" />
        </button>
        <button type="button" onClick={onBackToChart} className="hud-btn-ghost px-2.5 py-1.5 rounded-md text-xs flex items-center gap-1">
          <ArrowLeft className="w-3.5 h-3.5" />
          Chart
        </button>
        <h1 className="font-display font-bold text-base sm:text-lg">Permissions & Termux Hosting</h1>
      </header>

      <div className="flex-1 overflow-y-auto p-4 space-y-4 max-w-4xl w-full mx-auto">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="hud-panel p-4 space-y-2.5">
            <div className="flex items-center gap-2 font-display font-bold text-sm">
              <Bell className="w-4 h-4" style={{ color: 'var(--accent)' }} />
              Trade Alert Notifications
            </div>
            <p className="text-xs text-slate-300">Current browser permission: {notifPerm}</p>
            <button type="button" onClick={requestNotifications} className="hud-btn-primary px-3.5 py-2 text-xs rounded">
              Enable Notifications
            </button>
          </div>

          <div className="hud-panel p-4 space-y-2.5">
            <div className="flex items-center gap-2 font-display font-bold text-sm">
              <Lock className="w-4 h-4" style={{ color: 'var(--accent)' }} />
              Screen Wake Lock
            </div>
            <p className="text-xs text-slate-300">
              Status: {wakeActive ? 'Active (Screen stays awake)' : 'Inactive'}
            </p>
            <button type="button" onClick={toggleWakeLock} className="hud-btn-ghost px-3.5 py-2 text-xs rounded">
              Keep Screen Awake
            </button>
          </div>

          <div className="hud-panel p-4 space-y-2.5">
            <div className="flex items-center gap-2 font-display font-bold text-sm">
              <Download className="w-4 h-4" style={{ color: 'var(--accent)' }} />
              Install as PWA App
            </div>
            <p className="text-xs text-slate-300">
              {isInstalled
                ? 'Installed in standalone mode.'
                : isIOS
                ? 'iOS Safari: Tap Share -> Add to Home Screen.'
                : isInstallable
                ? 'Ready to install to home screen.'
                : 'Open in Chrome/Edge mobile to install standalone HUD.'}
            </p>
            {isInstallable && !isInstalled && (
              <button type="button" onClick={install} className="hud-btn-primary px-3.5 py-2 text-xs rounded">
                Install ArohiTrade
              </button>
            )}
          </div>

          <div className="hud-panel p-4 space-y-2.5">
            <div className="flex items-center gap-2 font-display font-bold text-sm">
              <Wifi className="w-4 h-4" style={{ color: 'var(--accent)' }} />
              Network Connectivity
            </div>
            <p className="text-xs text-slate-300">
              {isOnline ? 'Online — Connected to trading server.' : 'Offline — Cached HUD shell active.'}
            </p>
          </div>
        </div>

        {/* Termux Self-Hosting Guide */}
        <section className="hud-panel p-4 space-y-3">
          <div className="flex items-center gap-2 font-display font-bold text-sm">
            <Smartphone className="w-4 h-4" style={{ color: 'var(--accent)' }} />
            Android Termux Self-Hosting Commands (24/7 Server)
          </div>
          <p className="text-xs text-slate-300">
            আপনার মোবাইলের Termux-এ এই সার্ভারটি চালাতে নিচের কমান্ডগুলো অনুসরণ করুন (Node.js ও আপনার ইনস্টল করা numpy/pandas উভয়ই ব্যবহারযোগ্য):
          </p>
          <pre className="p-3 rounded bg-black/50 border border-white/10 text-xs font-mono-num overflow-x-auto text-slate-200 leading-relaxed">
{`pkg update && pkg install -y nodejs git
termux-wake-lock
# Copy project folder & create .env from .env.example
cp .env.example .env
# Edit .env with your 4 OpenAI-compatible endpoints + Capital.com keys
npm install
npm run build
npm start`}
          </pre>
        </section>
      </div>
    </div>
  );
};
