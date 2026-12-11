import React, { useEffect, useState } from 'react';
import {
  ArrowLeft,
  Brain,
  Code2,
  Menu,
  Plus,
  Puzzle,
  Sparkles,
  Trash2,
  Wrench,
} from 'lucide-react';
import type { MemoryLesson, PluginInfo, SkillInfo } from '../../shared/types';

interface SkillsPluginsViewProps {
  onOpenDrawer: () => void;
  onBackToChart: () => void;
}

export const SkillsPluginsView: React.FC<SkillsPluginsViewProps> = ({
  onOpenDrawer,
  onBackToChart,
}) => {
  const [tab, setTab] = useState<'skills' | 'plugins' | 'memory'>('skills');
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [plugins, setPlugins] = useState<PluginInfo[]>([]);
  const [lessons, setLessons] = useState<MemoryLesson[]>([]);
  const [selectedSkill, setSelectedSkill] = useState<SkillInfo | null>(null);
  const [patchOld, setPatchOld] = useState('');
  const [patchNew, setPatchNew] = useState('');
  const [showSkillBuilder, setShowSkillBuilder] = useState(false);
  const [showPluginBuilder, setShowPluginBuilder] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  // Skill Builder form
  const [newSkill, setNewSkill] = useState({
    slug: '',
    name: '',
    description: '',
    applies_to: 'entry_worker',
    body: '# Skill Instructions\n\n- Describe procedural guidance here.',
  });

  // Plugin Builder form
  const [newPlugin, setNewPlugin] = useState({
    slug: '',
    name: '',
    description: '',
    code: `export function register(ctx) {\n  ctx.register_hook('on_candle_close', async (payload) => {\n    ctx.log('Candle closed', payload);\n  });\n}\n`,
  });

  // Shared Memory form
  const [newLesson, setNewLesson] = useState({ pair: 'ALL', category: 'user_guidance', lesson: '' });

  const loadAll = async () => {
    const [sRes, pRes, mRes] = await Promise.all([
      fetch('/api/skills').then((r) => r.json()),
      fetch('/api/plugins').then((r) => r.json()),
      fetch('/api/memory/lessons').then((r) => r.json()),
    ]);
    setSkills(sRes.skills || []);
    setPlugins(pRes.plugins || []);
    setLessons(mRes.lessons || []);
  };

  useEffect(() => {
    void loadAll();
  }, []);

  const toggleSkill = async (slug: string, enabled: boolean) => {
    await fetch(`/api/skills/${slug}/toggle`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    });
    await loadAll();
  };

  const applyPatch = async () => {
    if (!selectedSkill || !patchOld) return;
    const res = await fetch(`/api/skills/${selectedSkill.slug}/patch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ old_string: patchOld, new_string: patchNew }),
    });
    const json = await res.json();
    if (!res.ok) {
      setNotice(json.error);
      return;
    }
    setNotice(`Patched ${selectedSkill.slug} successfully.`);
    setSelectedSkill(json.skill);
    setPatchOld('');
    setPatchNew('');
    await loadAll();
  };

  const createSkill = async (e: React.FormEvent) => {
    e.preventDefault();
    const res = await fetch('/api/skills', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...newSkill,
        applies_to: [newSkill.applies_to],
      }),
    });
    const json = await res.json();
    if (!res.ok) {
      setNotice(json.error);
      return;
    }
    setShowSkillBuilder(false);
    setNotice(`Skill "${json.skill.slug}" built.`);
    await loadAll();
  };

  const deleteSkill = async (slug: string) => {
    await fetch(`/api/skills/${slug}`, { method: 'DELETE' });
    if (selectedSkill?.slug === slug) setSelectedSkill(null);
    await loadAll();
  };

  const togglePlugin = async (slug: string, enabled: boolean) => {
    await fetch(`/api/plugins/${slug}/toggle`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    });
    await loadAll();
  };

  const createPlugin = async (e: React.FormEvent) => {
    e.preventDefault();
    const res = await fetch('/api/plugins', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...newPlugin,
        provides_hooks: ['on_candle_close'],
        permissions: ['read_market'],
      }),
    });
    const json = await res.json();
    if (!res.ok) {
      setNotice(json.error);
      return;
    }
    setShowPluginBuilder(false);
    setNotice(`Plugin "${json.plugin.slug}" built and loaded.`);
    await loadAll();
  };

  const deletePlugin = async (slug: string) => {
    await fetch(`/api/plugins/${slug}`, { method: 'DELETE' });
    await loadAll();
  };

  const addMemoryLesson = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newLesson.lesson.trim()) return;
    await fetch('/api/memory/lessons', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(newLesson),
    });
    setNewLesson({ pair: 'ALL', category: 'user_guidance', lesson: '' });
    await loadAll();
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
      <header
        className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 border-b shrink-0"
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
          <h1 className="font-display font-bold text-base sm:text-lg">Hermes Skills, Plugins & Shared Memory</h1>
        </div>

        <div className="flex items-center gap-1 p-1 rounded-md border" style={{ borderColor: 'var(--border-subtle)' }}>
          {[
            { id: 'skills', label: `Skills (${skills.length})`, icon: <Sparkles className="w-3.5 h-3.5" /> },
            { id: 'plugins', label: `Plugins (${plugins.length})`, icon: <Puzzle className="w-3.5 h-3.5" /> },
            { id: 'memory', label: `Shared Memory (${lessons.length})`, icon: <Brain className="w-3.5 h-3.5" /> },
          ].map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id as 'skills' | 'plugins' | 'memory')}
              className="px-3 py-1.5 text-xs rounded flex items-center gap-1.5 whitespace-nowrap"
              style={
                tab === t.id
                  ? { backgroundColor: 'var(--accent)', color: 'var(--accent-text)', fontWeight: 600 }
                  : { color: 'var(--text-muted)' }
              }
            >
              {t.icon}
              {t.label}
            </button>
          ))}
        </div>
      </header>

      <div className="flex-1 overflow-y-auto p-4 space-y-4 max-w-6xl w-full mx-auto">
        {notice && (
          <div className="hud-panel px-4 py-2.5 text-xs flex items-center justify-between">
            <span>{notice}</span>
            <button type="button" onClick={() => setNotice(null)} className="text-slate-400 hover:text-white">
              Dismiss
            </button>
          </div>
        )}

        {tab === 'skills' && (
          <div className="space-y-4">
            <div className="flex justify-between items-center">
              <p className="text-xs text-slate-400">
                Hermes SKILL.md procedural memory · Workers read enabled skills matching their role.
              </p>
              <button
                type="button"
                onClick={() => setShowSkillBuilder((v) => !v)}
                className="hud-btn-primary px-3.5 py-2 text-xs rounded flex items-center gap-1.5"
              >
                <Plus className="w-3.5 h-3.5" />
                Skill Builder
              </button>
            </div>

            {showSkillBuilder && (
              <form onSubmit={createSkill} className="hud-panel p-4 space-y-3">
                <div className="text-sm font-display font-bold">New SKILL.md Builder</div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs">
                  <input
                    required
                    placeholder="slug (e.g. ny-killzone-rules)"
                    value={newSkill.slug}
                    onChange={(e) => setNewSkill({ ...newSkill, slug: e.target.value })}
                    className="bg-black/40 border border-white/15 rounded px-3 py-2"
                  />
                  <input
                    required
                    placeholder="Display Name"
                    value={newSkill.name}
                    onChange={(e) => setNewSkill({ ...newSkill, name: e.target.value })}
                    className="bg-black/40 border border-white/15 rounded px-3 py-2"
                  />
                  <select
                    value={newSkill.applies_to}
                    onChange={(e) => setNewSkill({ ...newSkill, applies_to: e.target.value })}
                    className="bg-black/40 border border-white/15 rounded px-3 py-2"
                  >
                    <option value="entry_worker">entry_worker</option>
                    <option value="manager_worker">manager_worker</option>
                    <option value="supervisor">supervisor</option>
                  </select>
                </div>
                <input
                  required
                  placeholder="Short description for progressive disclosure"
                  value={newSkill.description}
                  onChange={(e) => setNewSkill({ ...newSkill, description: e.target.value })}
                  className="w-full bg-black/40 border border-white/15 rounded px-3 py-2 text-xs"
                />
                <textarea
                  rows={5}
                  value={newSkill.body}
                  onChange={(e) => setNewSkill({ ...newSkill, body: e.target.value })}
                  className="w-full bg-black/40 border border-white/15 rounded px-3 py-2 text-xs font-mono-num"
                />
                <div className="flex justify-end gap-2">
                  <button type="button" onClick={() => setShowSkillBuilder(false)} className="hud-btn-ghost px-3 py-1.5 text-xs rounded">
                    Cancel
                  </button>
                  <button type="submit" className="hud-btn-primary px-4 py-1.5 text-xs rounded">
                    Create SKILL.md
                  </button>
                </div>
              </form>
            )}

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {skills.map((s) => (
                <div key={s.slug} className="hud-panel p-4 space-y-2.5">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="font-display font-bold text-sm">{s.frontmatter.name}</div>
                      <div className="text-[11px] font-mono-num text-slate-400">
                        {s.slug} · v{s.frontmatter.version} · {s.frontmatter.applies_to.join(', ')}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => toggleSkill(s.slug, !s.frontmatter.enabled)}
                        className="px-2.5 py-1 text-xs rounded border"
                        style={
                          s.frontmatter.enabled
                            ? { borderColor: 'var(--bull)', color: 'var(--bull)' }
                            : { borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }
                        }
                      >
                        {s.frontmatter.enabled ? 'Enabled' : 'Disabled'}
                      </button>
                      <button
                        type="button"
                        aria-label={`Inspect or patch ${s.slug}`}
                        onClick={() => setSelectedSkill(s)}
                        className="hud-btn-ghost p-1.5 rounded"
                      >
                        <Wrench className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        aria-label={`Delete skill ${s.slug}`}
                        onClick={() => deleteSkill(s.slug)}
                        className="hud-btn-ghost p-1.5 rounded hover:text-red-400"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                  <p className="text-xs text-slate-300">{s.frontmatter.description}</p>
                </div>
              ))}
            </div>

            {selectedSkill && (
              <div className="hud-panel p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <div className="font-display font-bold text-sm">
                    Inspect & Atomic PATCH: {selectedSkill.slug}/SKILL.md
                  </div>
                  <button type="button" onClick={() => setSelectedSkill(null)} className="text-xs text-slate-400">
                    Close
                  </button>
                </div>
                <pre className="p-3 rounded bg-black/40 border border-white/10 text-xs font-mono-num whitespace-pre-wrap max-h-48 overflow-y-auto">
                  {selectedSkill.body}
                </pre>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
                  <textarea
                    rows={3}
                    placeholder="old_string (exact snippet to replace)"
                    value={patchOld}
                    onChange={(e) => setPatchOld(e.target.value)}
                    className="bg-black/40 border border-white/15 rounded p-2 font-mono-num"
                  />
                  <textarea
                    rows={3}
                    placeholder="new_string (replacement)"
                    value={patchNew}
                    onChange={(e) => setPatchNew(e.target.value)}
                    className="bg-black/40 border border-white/15 rounded p-2 font-mono-num"
                  />
                </div>
                <button type="button" onClick={applyPatch} className="hud-btn-primary px-4 py-1.5 text-xs rounded">
                  Apply Atomic PATCH (with Backup)
                </button>
              </div>
            )}
          </div>
        )}

        {tab === 'plugins' && (
          <div className="space-y-4">
            <div className="flex justify-between items-center">
              <p className="text-xs text-slate-400">
                Hermes plugin.yaml + PluginContext (register_tool, register_hook, chart_overlay) with 2s timeout isolation.
              </p>
              <button
                type="button"
                onClick={() => setShowPluginBuilder((v) => !v)}
                className="hud-btn-primary px-3.5 py-2 text-xs rounded flex items-center gap-1.5"
              >
                <Code2 className="w-3.5 h-3.5" />
                Plugin Builder
              </button>
            </div>

            {showPluginBuilder && (
              <form onSubmit={createPlugin} className="hud-panel p-4 space-y-3">
                <div className="text-sm font-display font-bold">New Plugin Builder (plugin.yaml + register(ctx))</div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
                  <input
                    required
                    placeholder="slug (e.g. spread-guard)"
                    value={newPlugin.slug}
                    onChange={(e) => setNewPlugin({ ...newPlugin, slug: e.target.value })}
                    className="bg-black/40 border border-white/15 rounded px-3 py-2"
                  />
                  <input
                    required
                    placeholder="Plugin Name"
                    value={newPlugin.name}
                    onChange={(e) => setNewPlugin({ ...newPlugin, name: e.target.value })}
                    className="bg-black/40 border border-white/15 rounded px-3 py-2"
                  />
                </div>
                <input
                  required
                  placeholder="Description"
                  value={newPlugin.description}
                  onChange={(e) => setNewPlugin({ ...newPlugin, description: e.target.value })}
                  className="w-full bg-black/40 border border-white/15 rounded px-3 py-2 text-xs"
                />
                <textarea
                  rows={6}
                  value={newPlugin.code}
                  onChange={(e) => setNewPlugin({ ...newPlugin, code: e.target.value })}
                  className="w-full bg-black/40 border border-white/15 rounded px-3 py-2 text-xs font-mono-num"
                />
                <div className="flex justify-end gap-2">
                  <button type="button" onClick={() => setShowPluginBuilder(false)} className="hud-btn-ghost px-3 py-1.5 text-xs rounded">
                    Cancel
                  </button>
                  <button type="submit" className="hud-btn-primary px-4 py-1.5 text-xs rounded">
                    Build & Hot-Load Plugin
                  </button>
                </div>
              </form>
            )}

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {plugins.map((p) => (
                <div key={p.slug} className="hud-panel p-4 space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="font-display font-bold text-sm">{p.manifest.name}</div>
                      <div className="text-[11px] font-mono-num text-slate-400">
                        {p.slug} · v{p.manifest.version} · {p.loaded ? 'Loaded' : 'Unloaded'}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => togglePlugin(p.slug, !p.manifest.enabled)}
                        className="px-2.5 py-1 text-xs rounded border"
                        style={
                          p.manifest.enabled
                            ? { borderColor: 'var(--bull)', color: 'var(--bull)' }
                            : { borderColor: 'var(--border-subtle)', color: 'var(--text-muted)' }
                        }
                      >
                        {p.manifest.enabled ? 'Enabled' : 'Disabled'}
                      </button>
                      <button
                        type="button"
                        aria-label={`Delete plugin ${p.slug}`}
                        onClick={() => deletePlugin(p.slug)}
                        className="hud-btn-ghost p-1.5 rounded hover:text-red-400"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                  <p className="text-xs text-slate-300">{p.manifest.description}</p>
                  <div className="text-[11px] font-mono-num text-slate-400">
                    Hooks: {p.registeredHooks.join(', ') || 'None'} · Tools: {p.registeredTools.join(', ') || 'None'}
                  </div>
                  {p.error && <div className="text-xs text-red-400">{p.error}</div>}
                </div>
              ))}
            </div>
          </div>
        )}

        {tab === 'memory' && (
          <div className="space-y-4">
            <p className="text-xs text-slate-400">
              Unified Shared Memory (memory.db): System Assistant & Trading Workers both read from this same brain.
            </p>
            <form onSubmit={addMemoryLesson} className="hud-panel p-4 flex flex-col sm:flex-row gap-2 text-xs">
              <input
                placeholder="Pair (ALL or XAUUSD)"
                value={newLesson.pair}
                onChange={(e) => setNewLesson({ ...newLesson, pair: e.target.value })}
                className="sm:w-28 bg-black/40 border border-white/15 rounded px-3 py-2 font-mono-num"
              />
              <input
                required
                placeholder="Add shared lesson or rule for both System Assistant and Workers..."
                value={newLesson.lesson}
                onChange={(e) => setNewLesson({ ...newLesson, lesson: e.target.value })}
                className="flex-1 bg-black/40 border border-white/15 rounded px-3 py-2"
              />
              <button type="submit" className="hud-btn-primary px-4 py-2 rounded">
                Save to Shared Memory
              </button>
            </form>

            <div className="space-y-2">
              {lessons.map((l) => (
                <div key={l.id} className="hud-panel p-3.5 space-y-1">
                  <div className="flex items-center justify-between text-[11px] font-mono-num text-slate-400">
                    <span>{l.pair} · {l.category} · source={l.source}</span>
                    <span>imp {l.importance}/10</span>
                  </div>
                  <div className="text-xs text-slate-200">{l.lesson}</div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
