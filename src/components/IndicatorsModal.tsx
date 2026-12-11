import React, { useEffect, useMemo, useState } from 'react';
import {
  Check,
  Code2,
  Eye,
  EyeOff,
  LineChart,
  Pencil,
  Plus,
  Search,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import type {
  ActiveChartIndicator,
  IndicatorInfo,
  IndicatorKind,
  IndicatorPane,
} from '../../shared/types';

interface IndicatorsModalProps {
  open: boolean;
  activeIndicators: ActiveChartIndicator[];
  initialEditActiveId?: string | null;
  onClose: () => void;
  onActiveChanged: (next: ActiveChartIndicator[]) => void;
}

const DEFAULT_PINE_TEMPLATE = `export function evaluate(candles, params, ta) {
  const closes = ta.src(candles, 'close');
  const len = Number(params.length ?? 20);
  const emaLine = ta.ema(closes, len);
  const buy = ta.crossover(closes, emaLine);
  const sell = ta.crossunder(closes, emaLine);

  const signals = [];
  for (let i = 0; i < candles.length; i++) {
    if (buy[i]) {
      signals.push({
        time: candles[i].time,
        direction: 'BUY',
        price: candles[i].close,
        label: 'BUY',
        reason: 'Price crossed above EMA ' + len,
      });
    } else if (sell[i]) {
      signals.push({
        time: candles[i].time,
        direction: 'SELL',
        price: candles[i].close,
        label: 'SELL',
        reason: 'Price crossed below EMA ' + len,
      });
    }
  }

  return {
    series: [
      {
        id: 'custom_ema',
        name: 'EMA(' + len + ')',
        seriesType: 'line',
        color: String(params.color || '#00f0ff'),
        lineWidth: 2,
        data: candles.map((c, i) => ({ time: c.time, value: emaLine[i] })),
      },
    ],
    signals,
  };
}
`;

type ModalPanelMode = 'browse' | 'edit_library' | 'edit_active' | 'create_new';

export const IndicatorsModal: React.FC<IndicatorsModalProps> = ({
  open,
  activeIndicators,
  initialEditActiveId,
  onClose,
  onActiveChanged,
}) => {
  const [library, setLibrary] = useState<IndicatorInfo[]>([]);
  const [loading, setLoading] = useState(false);
  const [filterKind, setFilterKind] = useState<'all' | IndicatorKind>('all');
  const [search, setSearch] = useState('');
  const [panelMode, setPanelMode] = useState<ModalPanelMode>('browse');
  const [notice, setNotice] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [busySlug, setBusySlug] = useState<string | null>(null);
  const [confirmDeleteSlug, setConfirmDeleteSlug] = useState<string | null>(null);

  // Edit library form state
  const [editingLib, setEditingLib] = useState<{
    slug: string;
    name: string;
    description: string;
    kind: IndicatorKind;
    pane: IndicatorPane;
    color: string;
    defaultParamsJson: string;
    code: string;
  } | null>(null);

  // Edit active chart instance parameters
  const [editingActive, setEditingActive] = useState<{
    active: ActiveChartIndicator;
    info: IndicatorInfo | null;
    params: Record<string, number | string | boolean>;
  } | null>(null);

  // Create new custom indicator / strategy state
  const [createForm, setCreateForm] = useState<{
    slug: string;
    name: string;
    description: string;
    kind: IndicatorKind;
    pane: IndicatorPane;
    color: string;
    defaultParamsJson: string;
    code: string;
    addToChart: boolean;
  }>({
    slug: '',
    name: '',
    description: '',
    kind: 'strategy',
    pane: 'main',
    color: '#00f0ff',
    defaultParamsJson: '{\n  "length": 20,\n  "color": "#00f0ff"\n}',
    code: DEFAULT_PINE_TEMPLATE,
    addToChart: true,
  });

  const refreshLibrary = async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/indicators');
      const data = await res.json();
      const lib = (data.library || []) as IndicatorInfo[];
      setLibrary(lib);
      if (Array.isArray(data.active)) {
        onActiveChanged(data.active);
      }
      return lib;
    } catch (err) {
      setNotice({ type: 'err', text: (err as Error).message });
      return [];
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    setNotice(null);
    setConfirmDeleteSlug(null);
    void refreshLibrary().then((lib) => {
      if (initialEditActiveId) {
        const foundActive = activeIndicators.find((a) => a.id === initialEditActiveId);
        if (foundActive) {
          const info = lib.find((i) => i.slug === foundActive.slug) || null;
          setEditingActive({
            active: foundActive,
            info,
            params: { ...(info?.manifest.defaultParams || {}), ...foundActive.params },
          });
          setPanelMode('edit_active');
          return;
        }
      }
      setPanelMode('browse');
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialEditActiveId]);

  const filteredLibrary = useMemo(() => {
    const q = search.trim().toLowerCase();
    return library.filter((item) => {
      if (filterKind !== 'all' && item.manifest.kind !== filterKind) return false;
      if (!q) return true;
      return (
        item.manifest.name.toLowerCase().includes(q) ||
        item.slug.toLowerCase().includes(q) ||
        item.manifest.description.toLowerCase().includes(q) ||
        (item.manifest.tags || []).some((t) => t.toLowerCase().includes(q))
      );
    });
  }, [library, filterKind, search]);

  if (!open) return null;

  const handleAddToChart = async (item: IndicatorInfo) => {
    setBusySlug(item.slug);
    setNotice(null);
    try {
      const res = await fetch('/api/indicators/active', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug: item.slug }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to add indicator');
      onActiveChanged(json.active || []);
      setNotice({ type: 'ok', text: `Added "${item.manifest.name}" to chart.` });
    } catch (err) {
      setNotice({ type: 'err', text: (err as Error).message });
    } finally {
      setBusySlug(null);
    }
  };

  const handleRemoveFromChartById = async (activeId: string, label?: string) => {
    setNotice(null);
    try {
      const res = await fetch(`/api/indicators/active/${activeId}`, { method: 'DELETE' });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to remove');
      onActiveChanged(json.active || []);
      if (editingActive?.active.id === activeId) {
        setEditingActive(null);
        setPanelMode('browse');
      }
      if (label) {
        setNotice({ type: 'ok', text: `Removed "${label}" from chart (file stays saved in library).` });
      }
    } catch (err) {
      setNotice({ type: 'err', text: (err as Error).message });
    }
  };

  const handleRemoveAllForSlug = async (slug: string, name: string) => {
    const matches = activeIndicators.filter((a) => a.slug === slug);
    for (const m of matches) {
      await fetch(`/api/indicators/active/${m.id}`, { method: 'DELETE' });
    }
    await refreshLibrary();
    setNotice({ type: 'ok', text: `Removed "${name}" from chart (kept in saved library).` });
  };

  const handleToggleActive = async (item: ActiveChartIndicator) => {
    const res = await fetch(`/api/indicators/active/${item.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: !item.enabled }),
    });
    const json = await res.json();
    if (res.ok && Array.isArray(json.active)) {
      onActiveChanged(json.active);
    }
  };

  const handleSaveActiveParams = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingActive) return;
    setNotice(null);
    const res = await fetch(`/api/indicators/active/${editingActive.active.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ params: editingActive.params }),
    });
    const json = await res.json();
    if (!res.ok) {
      setNotice({ type: 'err', text: json.error || 'Failed updating parameters' });
      return;
    }
    onActiveChanged(json.active || []);
    setNotice({ type: 'ok', text: `Updated "${editingActive.active.name}" parameters on chart.` });
    setPanelMode('browse');
    setEditingActive(null);
  };

  const openLibraryEditor = (item: IndicatorInfo) => {
    setEditingLib({
      slug: item.slug,
      name: item.manifest.name,
      description: item.manifest.description,
      kind: item.manifest.kind,
      pane: item.manifest.pane,
      color: item.manifest.color,
      defaultParamsJson: JSON.stringify(item.manifest.defaultParams || {}, null, 2),
      code: item.code,
    });
    setPanelMode('edit_library');
    setNotice(null);
  };

  const handleSaveLibraryEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingLib) return;
    setNotice(null);
    let parsedParams: Record<string, number | string | boolean> = {};
    try {
      parsedParams = JSON.parse(editingLib.defaultParamsJson || '{}');
    } catch {
      setNotice({ type: 'err', text: 'Default Params must be valid JSON.' });
      return;
    }

    const res = await fetch(`/api/indicators/library/${editingLib.slug}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: editingLib.name,
        description: editingLib.description,
        kind: editingLib.kind,
        pane: editingLib.pane,
        color: editingLib.color,
        defaultParams: parsedParams,
        code: editingLib.code,
      }),
    });
    const json = await res.json();
    if (!res.ok) {
      setNotice({ type: 'err', text: json.error || 'Failed to update indicator file' });
      return;
    }
    await refreshLibrary();
    setPanelMode('browse');
    setEditingLib(null);
    setNotice({ type: 'ok', text: `Saved changes to "${editingLib.name}" (${editingLib.slug}).` });
  };

  const handleCreateIndicator = async (e: React.FormEvent) => {
    e.preventDefault();
    setNotice(null);
    const cleanSlug =
      createForm.slug.trim().toLowerCase() ||
      createForm.name
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '');

    if (!cleanSlug || !createForm.name.trim()) {
      setNotice({ type: 'err', text: 'Provide both Name and Slug.' });
      return;
    }

    let parsedParams: Record<string, number | string | boolean> = {};
    try {
      parsedParams = JSON.parse(createForm.defaultParamsJson || '{}');
    } catch {
      setNotice({ type: 'err', text: 'Default Params must be valid JSON.' });
      return;
    }

    const schema = Object.entries(parsedParams).map(([key, val]) => ({
      key,
      label: key,
      type:
        typeof val === 'boolean'
          ? ('boolean' as const)
          : typeof val === 'string' && val.startsWith('#')
            ? ('color' as const)
            : typeof val === 'string'
              ? ('string' as const)
              : ('number' as const),
      default: val,
    }));

    const res = await fetch('/api/indicators/library', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        slug: cleanSlug,
        name: createForm.name.trim(),
        description: createForm.description.trim(),
        kind: createForm.kind,
        pane: createForm.pane,
        color: createForm.color,
        paramsSchema: schema,
        defaultParams: parsedParams,
        code: createForm.code,
      }),
    });
    const json = await res.json();
    if (!res.ok) {
      setNotice({ type: 'err', text: json.error || 'Creation failed' });
      return;
    }

    if (createForm.addToChart) {
      await fetch('/api/indicators/active', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug: cleanSlug }),
      });
    }

    await refreshLibrary();
    setPanelMode('browse');
    setCreateForm((prev) => ({ ...prev, slug: '', name: '', description: '' }));
    setNotice({
      type: 'ok',
      text: `Created "${json.indicator.manifest.name}" in indicators/${cleanSlug}/${createForm.addToChart ? ' and added to chart' : ''}.`,
    });
  };

  const handleDeleteFromLibrary = async (item: IndicatorInfo) => {
    setNotice(null);
    const res = await fetch(`/api/indicators/library/${item.slug}`, { method: 'DELETE' });
    const json = await res.json();
    if (!res.ok) {
      setNotice({ type: 'err', text: json.error || 'Delete failed' });
      return;
    }
    setConfirmDeleteSlug(null);
    if (editingLib?.slug === item.slug) {
      setEditingLib(null);
      setPanelMode('browse');
    }
    onActiveChanged(json.active || []);
    await refreshLibrary();
    setNotice({ type: 'ok', text: `Deleted "${item.manifest.name}" permanently from library.` });
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-3 sm:p-5"
      role="dialog"
      aria-modal="true"
      aria-label="Indicators and Strategies Library"
    >
      <div
        className="hud-panel w-full max-w-4xl max-h-[90dvh] flex flex-col overflow-hidden"
        data-testid="indicators-modal"
      >
        {/* Modal Header */}
        <div
          className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b shrink-0"
          style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-surface)' }}
        >
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <LineChart className="w-4 h-4 shrink-0" style={{ color: 'var(--accent)' }} />
              <h2 className="font-display font-bold text-base truncate">
                Indicators &amp; Strategies Library
              </h2>
            </div>
            <p className="text-[11px] font-mono-num text-slate-400 mt-0.5 truncate">
              Saved in indicators/ · Language: JavaScript ESM (.mjs) + Pine-style TA API
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => {
                setPanelMode(panelMode === 'create_new' ? 'browse' : 'create_new');
                setNotice(null);
              }}
              className="hud-btn-primary px-3 py-1.5 rounded text-xs font-medium flex items-center gap-1.5"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>{panelMode === 'create_new' ? 'Back to Library' : 'New Indicator / Strategy'}</span>
            </button>

            <button
              type="button"
              aria-label="Close Indicators Library"
              onClick={onClose}
              className="p-1.5 rounded hover:bg-white/10"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Status Notice */}
        {notice && (
          <div
            className={`px-4 py-2 text-xs border-b shrink-0 flex items-center justify-between gap-2 ${
              notice.type === 'err'
                ? 'bg-red-500/15 border-red-500/30 text-red-300'
                : 'bg-emerald-500/15 border-emerald-500/30 text-emerald-300'
            }`}
          >
            <span>{notice.text}</span>
            <button type="button" aria-label="Dismiss notice" onClick={() => setNotice(null)}>
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Active On Chart Strip */}
        {activeIndicators.length > 0 && panelMode === 'browse' && (
          <div
            className="px-4 py-2.5 border-b shrink-0"
            style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-elevated)' }}
          >
            <div className="text-[11px] font-mono-num text-slate-400 mb-1.5">
              Active on Chart ({activeIndicators.length})
            </div>
            <div className="flex flex-wrap gap-1.5">
              {activeIndicators.map((act) => (
                <div
                  key={act.id}
                  className="flex items-center gap-1.5 px-2 py-1 rounded border text-xs"
                  style={{
                    borderColor: 'var(--border-subtle)',
                    backgroundColor: 'var(--bg-surface)',
                    opacity: act.enabled ? 1 : 0.55,
                  }}
                >
                  <span className="w-2 h-2 rounded-full shrink-0" style={{ backgroundColor: act.color }} />
                  <span className="font-medium">{act.name}</span>
                  <span className="text-[10px] font-mono-num text-slate-400">
                    {act.pane === 'sub' ? 'Sub' : 'Main'}
                  </span>
                  <button
                    type="button"
                    aria-label={act.enabled ? `Hide ${act.name}` : `Show ${act.name}`}
                    onClick={() => handleToggleActive(act)}
                    className="p-0.5 text-slate-400 hover:text-white"
                    title={act.enabled ? 'Hide on chart' : 'Show on chart'}
                  >
                    {act.enabled ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
                  </button>
                  <button
                    type="button"
                    aria-label={`Configure ${act.name}`}
                    onClick={() => {
                      const info = library.find((i) => i.slug === act.slug) || null;
                      setEditingActive({
                        active: act,
                        info,
                        params: { ...(info?.manifest.defaultParams || {}), ...act.params },
                      });
                      setPanelMode('edit_active');
                    }}
                    className="p-0.5 text-slate-400 hover:text-cyan-300"
                    title="Edit Parameters"
                  >
                    <SlidersHorizontal className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    aria-label={`Remove ${act.name} from chart`}
                    onClick={() => handleRemoveFromChartById(act.id, act.name)}
                    className="p-0.5 text-slate-400 hover:text-red-400"
                    title="Remove from chart"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Main Body */}
        <div className="flex-1 min-h-0 overflow-y-auto p-4">
          {panelMode === 'browse' && (
            <div className="space-y-3">
              {/* Filter Tabs + Search */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div
                  className="flex items-center p-0.5 rounded border"
                  style={{ borderColor: 'var(--border-subtle)', backgroundColor: 'var(--bg-surface)' }}
                >
                  {(['all', 'indicator', 'strategy'] as const).map((k) => (
                    <button
                      key={k}
                      type="button"
                      onClick={() => setFilterKind(k)}
                      className="px-3 py-1 text-xs rounded capitalize transition-colors"
                      style={
                        filterKind === k
                          ? { backgroundColor: 'var(--accent)', color: 'var(--accent-text)', fontWeight: 600 }
                          : { color: 'var(--text-muted)' }
                      }
                    >
                      {k === 'all' ? 'All Saved' : k === 'indicator' ? 'Indicators' : 'Strategies'}
                    </button>
                  ))}
                </div>

                <div className="relative flex-1 min-w-[200px] max-w-xs">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Search saved indicators..."
                    aria-label="Search indicators and strategies"
                    className="w-full pl-8 pr-3 py-1.5 text-xs rounded border bg-black/30 focus:outline-none"
                    style={{ borderColor: 'var(--border-subtle)' }}
                  />
                </div>
              </div>

              {loading && library.length === 0 ? (
                <div className="text-xs text-slate-400 py-8 text-center">Loading saved indicators library...</div>
              ) : filteredLibrary.length === 0 ? (
                <div className="text-xs text-slate-400 py-8 text-center border rounded-lg border-dashed border-slate-700/70">
                  No saved indicators or strategies matched. Click &ldquo;New Indicator / Strategy&rdquo; or ask System Assistant to build one.
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  {filteredLibrary.map((item) => {
                    const activeMatches = activeIndicators.filter((a) => a.slug === item.slug);
                    const isOnChart = activeMatches.length > 0;
                    const confirmingDelete = confirmDeleteSlug === item.slug;

                    return (
                      <div
                        key={item.slug}
                        data-testid={`library-item-${item.slug}`}
                        className="rounded-lg border p-3 flex flex-col justify-between gap-2.5"
                        style={{
                          borderColor: isOnChart ? 'var(--accent)' : 'var(--border-subtle)',
                          backgroundColor: 'var(--bg-surface)',
                        }}
                      >
                        <div className="space-y-1">
                          <div className="flex items-start justify-between gap-2">
                            <div className="flex items-center gap-2 min-w-0">
                              <span
                                className="w-2.5 h-2.5 rounded-full shrink-0"
                                style={{ backgroundColor: item.manifest.color }}
                              />
                              <h3 className="font-semibold text-sm truncate">{item.manifest.name}</h3>
                            </div>
                            <div className="flex items-center gap-1 shrink-0 text-[10px] font-mono-num">
                              <span
                                className="px-1.5 py-0.5 rounded border"
                                style={{
                                  borderColor:
                                    item.manifest.kind === 'strategy'
                                      ? 'rgba(16, 185, 129, 0.4)'
                                      : 'rgba(56, 189, 248, 0.35)',
                                  color: item.manifest.kind === 'strategy' ? '#34d399' : '#38bdf8',
                                }}
                              >
                                {item.manifest.kind === 'strategy' ? 'STRATEGY' : 'INDICATOR'}
                              </span>
                              <span className="px-1.5 py-0.5 rounded bg-white/5 text-slate-300">
                                {item.manifest.pane === 'sub' ? 'Sub-Pane' : 'Main'}
                              </span>
                            </div>
                          </div>

                          <p className="text-xs text-slate-400 line-clamp-2">{item.manifest.description}</p>
                          <div className="text-[10px] font-mono-num text-slate-500">
                            {item.filePath} · {item.manifest.author}
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-1.5 pt-1 border-t border-white/5">
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              disabled={busySlug === item.slug}
                              onClick={() => handleAddToChart(item)}
                              aria-label={`Add ${item.manifest.name} to chart`}
                              className="hud-btn-primary px-2.5 py-1 rounded text-xs font-medium flex items-center gap-1 disabled:opacity-50"
                            >
                              <Plus className="w-3 h-3" />
                              <span>{isOnChart ? `Add Again (${activeMatches.length})` : 'Add to Chart'}</span>
                            </button>

                            {isOnChart && (
                              <button
                                type="button"
                                onClick={() => handleRemoveAllForSlug(item.slug, item.manifest.name)}
                                aria-label={`Remove ${item.manifest.name} from chart`}
                                className="px-2 py-1 rounded text-xs border border-amber-500/40 text-amber-300 hover:bg-amber-500/15"
                              >
                                Remove from Chart
                              </button>
                            )}
                          </div>

                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => openLibraryEditor(item)}
                              aria-label={`Edit ${item.manifest.name}`}
                              className="hud-btn-ghost px-2 py-1 rounded text-xs flex items-center gap-1"
                              title="Edit code & defaults"
                            >
                              <Pencil className="w-3 h-3" />
                              <span>Edit</span>
                            </button>

                            {confirmingDelete ? (
                              <div className="flex items-center gap-1">
                                <button
                                  type="button"
                                  onClick={() => handleDeleteFromLibrary(item)}
                                  aria-label={`Confirm delete ${item.manifest.name}`}
                                  className="px-2 py-1 rounded text-xs bg-red-600 text-white hover:bg-red-500 font-medium"
                                >
                                  Confirm
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeleteSlug(null)}
                                  aria-label={`Cancel delete ${item.manifest.name}`}
                                  className="px-1.5 py-1 rounded text-xs text-slate-400 hover:text-white"
                                >
                                  Cancel
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteSlug(item.slug)}
                                aria-label={`Delete ${item.manifest.name} from library`}
                                className="px-2 py-1 rounded text-xs border border-red-500/30 text-red-400 hover:bg-red-500/15 flex items-center gap-1"
                                title="Delete permanently from library"
                              >
                                <Trash2 className="w-3 h-3" />
                                <span>Delete</span>
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Edit Active Chart Parameters */}
          {panelMode === 'edit_active' && editingActive && (
            <form onSubmit={handleSaveActiveParams} className="space-y-4 max-w-xl">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="font-semibold text-sm">Configure on Chart: {editingActive.active.name}</h3>
                  <p className="text-xs text-slate-400">
                    Adjust live chart inputs, or switch to source editor to update the saved `.mjs` file.
                  </p>
                </div>
                {editingActive.info && (
                  <button
                    type="button"
                    onClick={() => openLibraryEditor(editingActive.info!)}
                    className="hud-btn-ghost px-2.5 py-1 rounded text-xs flex items-center gap-1"
                  >
                    <Code2 className="w-3.5 h-3.5" />
                    <span>Edit File Code</span>
                  </button>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {Object.entries(editingActive.params).map(([key, val]) => {
                  const schemaItem = editingActive.info?.manifest.paramsSchema.find((s) => s.key === key);
                  const isColor = schemaItem?.type === 'color' || (typeof val === 'string' && val.startsWith('#'));
                  const isBool = typeof val === 'boolean';
                  return (
                    <label key={key} className="block space-y-1 text-xs">
                      <span className="text-slate-300 font-medium">{schemaItem?.label || key}</span>
                      {isBool ? (
                        <div className="pt-1">
                          <input
                            type="checkbox"
                            checked={Boolean(val)}
                            onChange={(e) =>
                              setEditingActive({
                                ...editingActive,
                                params: { ...editingActive.params, [key]: e.target.checked },
                              })
                            }
                          />
                        </div>
                      ) : isColor ? (
                        <input
                          type="color"
                          value={String(val)}
                          onChange={(e) =>
                            setEditingActive({
                              ...editingActive,
                              params: { ...editingActive.params, [key]: e.target.value },
                            })
                          }
                          className="w-full h-9 rounded border bg-black/30 p-1 cursor-pointer"
                          style={{ borderColor: 'var(--border-subtle)' }}
                        />
                      ) : typeof val === 'number' ? (
                        <input
                          type="number"
                          step={schemaItem?.step || 1}
                          min={schemaItem?.min}
                          max={schemaItem?.max}
                          value={val}
                          onChange={(e) =>
                            setEditingActive({
                              ...editingActive,
                              params: { ...editingActive.params, [key]: Number(e.target.value) },
                            })
                          }
                          className="w-full px-2.5 py-1.5 rounded border bg-black/30 font-mono-num"
                          style={{ borderColor: 'var(--border-subtle)' }}
                        />
                      ) : (
                        <input
                          type="text"
                          value={String(val)}
                          onChange={(e) =>
                            setEditingActive({
                              ...editingActive,
                              params: { ...editingActive.params, [key]: e.target.value },
                            })
                          }
                          className="w-full px-2.5 py-1.5 rounded border bg-black/30"
                          style={{ borderColor: 'var(--border-subtle)' }}
                        />
                      )}
                    </label>
                  );
                })}
              </div>

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => {
                    setPanelMode('browse');
                    setEditingActive(null);
                  }}
                  className="hud-btn-ghost px-3 py-1.5 rounded text-xs"
                >
                  Back
                </button>
                <button type="submit" className="hud-btn-primary px-4 py-1.5 rounded text-xs font-medium flex items-center gap-1">
                  <Check className="w-3.5 h-3.5" />
                  <span>Apply to Chart</span>
                </button>
              </div>
            </form>
          )}

          {/* Edit Saved Library File (.yaml + .mjs) */}
          {panelMode === 'edit_library' && editingLib && (
            <form onSubmit={handleSaveLibraryEdit} className="space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="font-semibold text-sm">
                  Update Saved File: <span className="font-mono-num text-cyan-300">indicators/{editingLib.slug}/index.mjs</span>
                </h3>
                <button
                  type="button"
                  onClick={() => {
                    setPanelMode('browse');
                    setEditingLib(null);
                  }}
                  className="hud-btn-ghost px-2.5 py-1 rounded text-xs"
                >
                  Cancel
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-4 gap-2.5 text-xs">
                <label className="sm:col-span-2 space-y-1">
                  <span className="text-slate-300">Display Name</span>
                  <input
                    type="text"
                    required
                    value={editingLib.name}
                    onChange={(e) => setEditingLib({ ...editingLib, name: e.target.value })}
                    className="w-full px-2.5 py-1.5 rounded border bg-black/30"
                    style={{ borderColor: 'var(--border-subtle)' }}
                  />
                </label>

                <label className="space-y-1">
                  <span className="text-slate-300">Kind</span>
                  <select
                    value={editingLib.kind}
                    onChange={(e) => setEditingLib({ ...editingLib, kind: e.target.value as IndicatorKind })}
                    className="w-full px-2.5 py-1.5 rounded border bg-slate-950"
                    style={{ borderColor: 'var(--border-subtle)' }}
                  >
                    <option value="indicator">Indicator</option>
                    <option value="strategy">Strategy (BUY/SELL Signals)</option>
                  </select>
                </label>

                <label className="space-y-1">
                  <span className="text-slate-300">Pane</span>
                  <select
                    value={editingLib.pane}
                    onChange={(e) => setEditingLib({ ...editingLib, pane: e.target.value as IndicatorPane })}
                    className="w-full px-2.5 py-1.5 rounded border bg-slate-950"
                    style={{ borderColor: 'var(--border-subtle)' }}
                  >
                    <option value="main">Main Chart Overlay</option>
                    <option value="sub">Separate Sub-Pane</option>
                  </select>
                </label>
              </div>

              <label className="block space-y-1 text-xs">
                <span className="text-slate-300">Description</span>
                <input
                  type="text"
                  value={editingLib.description}
                  onChange={(e) => setEditingLib({ ...editingLib, description: e.target.value })}
                  className="w-full px-2.5 py-1.5 rounded border bg-black/30"
                  style={{ borderColor: 'var(--border-subtle)' }}
                />
              </label>

              <label className="block space-y-1 text-xs">
                <span className="text-slate-300">Default Params (JSON)</span>
                <textarea
                  rows={3}
                  value={editingLib.defaultParamsJson}
                  onChange={(e) => setEditingLib({ ...editingLib, defaultParamsJson: e.target.value })}
                  className="w-full px-2.5 py-1.5 rounded border bg-black/40 font-mono-num text-[11px]"
                  style={{ borderColor: 'var(--border-subtle)' }}
                />
              </label>

              <label className="block space-y-1 text-xs">
                <span className="text-slate-300">JavaScript ESM (.mjs) + Pine-style TA Code</span>
                <textarea
                  rows={11}
                  required
                  value={editingLib.code}
                  onChange={(e) => setEditingLib({ ...editingLib, code: e.target.value })}
                  className="w-full px-2.5 py-2 rounded border bg-black/50 font-mono-num text-[11px] leading-relaxed"
                  style={{ borderColor: 'var(--border-subtle)' }}
                />
              </label>

              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setPanelMode('browse');
                    setEditingLib(null);
                  }}
                  className="hud-btn-ghost px-3 py-1.5 rounded text-xs"
                >
                  Back
                </button>
                <button type="submit" className="hud-btn-primary px-4 py-1.5 rounded text-xs font-medium">
                  Save &amp; Validate
                </button>
              </div>
            </form>
          )}

          {/* Create New Custom Indicator or Strategy */}
          {panelMode === 'create_new' && (
            <form onSubmit={handleCreateIndicator} className="space-y-3">
              <div className="flex items-center gap-2 text-xs text-cyan-300 bg-cyan-500/10 border border-cyan-500/25 px-3 py-2 rounded">
                <Sparkles className="w-4 h-4 shrink-0" />
                <span>
                  Written in <strong>JavaScript ESM (.mjs)</strong> using Pine-style helpers:
                  <code className="ml-1">ta.ema, ta.sma, ta.rsi, ta.macd, ta.bb, ta.atr, ta.crossover, ta.crossunder</code>
                </span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5 text-xs">
                <label className="space-y-1">
                  <span className="text-slate-300">Name *</span>
                  <input
                    type="text"
                    required
                    placeholder="e.g. Super EMA Signal"
                    value={createForm.name}
                    onChange={(e) => setCreateForm({ ...createForm, name: e.target.value })}
                    className="w-full px-2.5 py-1.5 rounded border bg-black/30"
                    style={{ borderColor: 'var(--border-subtle)' }}
                  />
                </label>

                <label className="space-y-1">
                  <span className="text-slate-300">Folder Slug</span>
                  <input
                    type="text"
                    placeholder="super-ema-signal"
                    value={createForm.slug}
                    onChange={(e) => setCreateForm({ ...createForm, slug: e.target.value })}
                    className="w-full px-2.5 py-1.5 rounded border bg-black/30 font-mono-num"
                    style={{ borderColor: 'var(--border-subtle)' }}
                  />
                </label>

                <label className="space-y-1">
                  <span className="text-slate-300">Kind</span>
                  <select
                    value={createForm.kind}
                    onChange={(e) => setCreateForm({ ...createForm, kind: e.target.value as IndicatorKind })}
                    className="w-full px-2.5 py-1.5 rounded border bg-slate-950"
                    style={{ borderColor: 'var(--border-subtle)' }}
                  >
                    <option value="strategy">Strategy (BUY/SELL Signals)</option>
                    <option value="indicator">Indicator</option>
                  </select>
                </label>

                <label className="space-y-1">
                  <span className="text-slate-300">Pane</span>
                  <select
                    value={createForm.pane}
                    onChange={(e) => setCreateForm({ ...createForm, pane: e.target.value as IndicatorPane })}
                    className="w-full px-2.5 py-1.5 rounded border bg-slate-950"
                    style={{ borderColor: 'var(--border-subtle)' }}
                  >
                    <option value="main">Main Chart Overlay</option>
                    <option value="sub">Separate Sub-Pane</option>
                  </select>
                </label>
              </div>

              <label className="block space-y-1 text-xs">
                <span className="text-slate-300">Description</span>
                <input
                  type="text"
                  placeholder="Describes what this indicator or BUY/SELL strategy detects"
                  value={createForm.description}
                  onChange={(e) => setCreateForm({ ...createForm, description: e.target.value })}
                  className="w-full px-2.5 py-1.5 rounded border bg-black/30"
                  style={{ borderColor: 'var(--border-subtle)' }}
                />
              </label>

              <label className="block space-y-1 text-xs">
                <span className="text-slate-300">Default Params (JSON)</span>
                <textarea
                  rows={3}
                  value={createForm.defaultParamsJson}
                  onChange={(e) => setCreateForm({ ...createForm, defaultParamsJson: e.target.value })}
                  className="w-full px-2.5 py-1.5 rounded border bg-black/40 font-mono-num text-[11px]"
                  style={{ borderColor: 'var(--border-subtle)' }}
                />
              </label>

              <label className="block space-y-1 text-xs">
                <span className="text-slate-300">Code (`evaluate(candles, params, ta)`)</span>
                <textarea
                  rows={11}
                  required
                  value={createForm.code}
                  onChange={(e) => setCreateForm({ ...createForm, code: e.target.value })}
                  className="w-full px-2.5 py-2 rounded border bg-black/50 font-mono-num text-[11px] leading-relaxed"
                  style={{ borderColor: 'var(--border-subtle)' }}
                />
              </label>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={createForm.addToChart}
                    onChange={(e) => setCreateForm({ ...createForm, addToChart: e.target.checked })}
                  />
                  <span>Add immediately to chart after validation</span>
                </label>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setPanelMode('browse')}
                    className="hud-btn-ghost px-3 py-1.5 rounded text-xs"
                  >
                    Cancel
                  </button>
                  <button type="submit" className="hud-btn-primary px-4 py-1.5 rounded text-xs font-medium">
                    Validate &amp; Save
                  </button>
                </div>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  );
};
