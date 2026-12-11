import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as yaml from 'js-yaml';
import type { ChartOverlayItem, PluginInfo, PluginManifest } from '../../shared/types.ts';
import { writeLog } from '../logger.ts';
import { skillManager } from '../skills/skillManager.ts';

const PLUGINS_DIR = path.resolve(process.cwd(), 'plugins');
const SLUG_REGEX = /^[a-z0-9][a-z0-9-_]{1,60}$/;
const HOOK_TIMEOUT_MS = 2000;

export const TRADING_HOOKS = [
  'on_startup',
  'on_shutdown',
  'on_candle_close',
  'before_entry_decision',
  'after_entry_decision',
  'on_trade_open',
  'on_manager_tick',
  'before_trade_modify',
  'after_trade_modify',
  'on_trade_close',
  'on_memory_write',
  'on_supervisor_command',
  'transform_context',
  'chart_overlay',
] as const;

export type TradingHookName = (typeof TRADING_HOOKS)[number];

export interface RegisteredPluginTool {
  pluginSlug: string;
  schema: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
  handler: (params: Record<string, unknown>) => Promise<unknown> | unknown;
}

export interface PluginContext {
  pluginSlug: string;
  manifest: PluginManifest;
  register_tool: (
    schema: RegisteredPluginTool['schema'],
    handler: RegisteredPluginTool['handler']
  ) => void;
  register_hook: (
    hookName: TradingHookName | string,
    handler: (payload: Record<string, unknown>) => Promise<unknown> | unknown
  ) => void;
  register_skill: (slug: string, name: string, description: string, body: string) => void;
  registerTool?: (
    schema: RegisteredPluginTool['schema'],
    handler: RegisteredPluginTool['handler']
  ) => void;
  registerHook?: (
    hookName: TradingHookName | string,
    handler: (payload: Record<string, unknown>) => Promise<unknown> | unknown
  ) => void;
  registerSkill?: (slug: string, name: string, description: string, body: string) => void;
  readData: (filename: string) => string | null;
  writeData: (filename: string, content: string) => void;
  log: (msg: string, meta?: unknown) => void;
}

interface LoadedPluginState {
  slug: string;
  manifest: PluginManifest;
  loaded: boolean;
  error?: string;
  tools: RegisteredPluginTool[];
  hooks: Map<string, Array<(payload: Record<string, unknown>) => Promise<unknown> | unknown>>;
}

function assertSafeSlug(slug: string): string {
  const clean = slug.trim();
  if (!SLUG_REGEX.test(clean)) {
    throw new Error(`Invalid plugin slug "${slug}"`);
  }
  return clean;
}

function resolveConfined(base: string, ...parts: string[]): string {
  const resolved = path.resolve(base, ...parts);
  if (!resolved.startsWith(base + path.sep)) {
    throw new Error('Path traversal blocked inside plugins directory.');
  }
  return resolved;
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Plugin timeout (${ms}ms) in ${label}`)), ms);
    promise
      .then((val) => {
        clearTimeout(timer);
        resolve(val);
      })
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });
}

export class PluginManager {
  private loaded = new Map<string, LoadedPluginState>();

  constructor() {
    if (!fs.existsSync(PLUGINS_DIR)) {
      fs.mkdirSync(PLUGINS_DIR, { recursive: true });
    }
    this.seedBuiltInPlugins();
  }

  private seedBuiltInPlugins(): void {
    const entries = fs.readdirSync(PLUGINS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory());
    if (entries.length > 0) return;

    // 1. Session Killzone Chart Overlay & Context Plugin
    this.createPlugin({
      slug: 'session-killzone-overlay',
      manifest: {
        name: 'Session Killzones & Chart Overlay',
        version: '1.0.0',
        description: 'Detects London/NY institutional killzones and provides chart_overlay annotations plus transform_context session notes.',
        author: 'Arohi System',
        kind: 'hybrid',
        entry: 'index.mjs',
        enabled: true,
        provides_hooks: ['transform_context', 'chart_overlay'],
        provides_tools: ['get_current_killzone'],
        permissions: ['read_market', 'chart_overlay'],
      },
      code: `export function register(ctx) {
  function getKillzoneInfo() {
    const hourUtc = new Date().getUTCHours();
    if (hourUtc >= 7 && hourUtc < 10) return { session: 'London Open Killzone', liquidity: 'high', biasNote: 'Watch London open Judas swing & BSL/SSL sweep.' };
    if (hourUtc >= 12 && hourUtc < 16) return { session: 'New York Killzone', liquidity: 'peak', biasNote: 'Peak NY/London overlap displacement window.' };
    if (hourUtc >= 0 && hourUtc < 4) return { session: 'Asian Range', liquidity: 'accumulation', biasNote: 'Range highs/lows often act as liquidity pools for London.' };
    return { session: 'Off-Killzone Transition', liquidity: 'moderate', biasNote: 'Require stronger HTF confirmation due to lower volume.' };
  }

  ctx.register_tool(
    {
      name: 'get_current_killzone',
      description: 'Returns the current UTC institutional trading session killzone and liquidity context.',
      parameters: { type: 'object', properties: {} },
    },
    async () => getKillzoneInfo()
  );

  ctx.register_hook('transform_context', async () => {
    return { killzone: getKillzoneInfo() };
  });

  ctx.register_hook('chart_overlay', async (payload) => {
    const mid = Number(payload.lastClose || 0);
    if (!mid) return [];
    const kz = getKillzoneInfo();
    return [
      {
        id: 'kz_overlay_' + payload.pair,
        plugin: ctx.pluginSlug,
        pair: payload.pair,
        kind: 'zone_label',
        price: mid,
        label: kz.session,
        color: '#38BDF8',
      },
    ];
  });
}
`,
    });

    // 2. Trade Audit Notifier Plugin
    this.createPlugin({
      slug: 'risk-audit-notifier',
      manifest: {
        name: 'Trade Lifecycle Audit Logger',
        version: '1.0.0',
        description: 'Records structured open/close audit events in private plugin data/ storage.',
        author: 'Arohi System',
        kind: 'observer',
        entry: 'index.mjs',
        enabled: true,
        provides_hooks: ['on_trade_open', 'on_trade_close'],
        provides_tools: ['get_plugin_audit_count'],
        permissions: ['notify'],
      },
      code: `export function register(ctx) {
  ctx.register_tool(
    {
      name: 'get_plugin_audit_count',
      description: 'Returns count of trade open/close audit events logged by this plugin.',
      parameters: { type: 'object', properties: {} },
    },
    async () => {
      const raw = ctx.readData('events.jsonl') || '';
      const lines = raw.split('\\n').filter(Boolean);
      return { eventCount: lines.length, latest: lines.slice(-3) };
    }
  );

  ctx.register_hook('on_trade_open', async (payload) => {
    const prev = ctx.readData('events.jsonl') || '';
    ctx.writeData('events.jsonl', prev + JSON.stringify({ event: 'open', pair: payload.pair, ts: new Date().toISOString() }) + '\\n');
  });

  ctx.register_hook('on_trade_close', async (payload) => {
    const prev = ctx.readData('events.jsonl') || '';
    ctx.writeData('events.jsonl', prev + JSON.stringify({ event: 'close', pair: payload.pair, pnl: payload.realizedPnl, ts: new Date().toISOString() }) + '\\n');
  });
}
`,
    });
  }

  public async discoverAndLoadAll(): Promise<void> {
    if (!fs.existsSync(PLUGINS_DIR)) return;
    const dirs = fs.readdirSync(PLUGINS_DIR, { withFileTypes: true });
    for (const d of dirs) {
      if (!d.isDirectory() || d.name.startsWith('.')) continue;
      await this.loadPlugin(d.name);
    }
    await this.invokeHook('on_startup', {});
  }

  public async loadPlugin(slug: string): Promise<PluginInfo> {
    const clean = assertSafeSlug(slug);
    const pluginDir = resolveConfined(PLUGINS_DIR, clean);
    const manifestPath = resolveConfined(pluginDir, 'plugin.yaml');
    if (!fs.existsSync(manifestPath)) {
      throw new Error(`Missing plugin.yaml for "${clean}"`);
    }

    const rawYaml = fs.readFileSync(manifestPath, 'utf8');
    const parsed = (yaml.load(rawYaml) || {}) as Partial<PluginManifest>;
    const manifest: PluginManifest = {
      name: String(parsed.name || clean),
      version: String(parsed.version || '1.0.0'),
      description: String(parsed.description || ''),
      author: String(parsed.author || 'User'),
      kind: parsed.kind || 'hybrid',
      entry: String(parsed.entry || 'index.mjs'),
      enabled: parsed.enabled !== false,
      provides_hooks: Array.isArray(parsed.provides_hooks) ? parsed.provides_hooks.map(String) : [],
      provides_tools: Array.isArray(parsed.provides_tools) ? parsed.provides_tools.map(String) : [],
      permissions: Array.isArray(parsed.permissions) ? parsed.permissions : [],
      requires_env: Array.isArray(parsed.requires_env) ? parsed.requires_env.map(String) : undefined,
    };

    const state: LoadedPluginState = {
      slug: clean,
      manifest,
      loaded: false,
      tools: [],
      hooks: new Map(),
    };

    if (!manifest.enabled) {
      this.loaded.set(clean, state);
      return this.toPluginInfo(state);
    }

    const entryPath = resolveConfined(pluginDir, manifest.entry);
    if (!fs.existsSync(entryPath)) {
      state.error = `Entry file not found: ${manifest.entry}`;
      this.loaded.set(clean, state);
      return this.toPluginInfo(state);
    }

    const dataDir = resolveConfined(pluginDir, 'data');
    if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });

    const registerToolFn: PluginContext['register_tool'] = (schema, handler) => {
      state.tools.push({ pluginSlug: clean, schema, handler });
    };
    const registerHookFn: PluginContext['register_hook'] = (hookName, handler) => {
      const arr = state.hooks.get(hookName) || [];
      arr.push(handler);
      state.hooks.set(hookName, arr);
    };
    const registerSkillFn: PluginContext['register_skill'] = (skillSlug, name, description, body) => {
      if (!skillManager.getSkill(skillSlug)) {
        skillManager.createSkill({
          category: 'plugin_bundled',
          slug: skillSlug,
          frontmatter: {
            name,
            description,
            version: manifest.version,
            applies_to: ['entry_worker', 'supervisor'],
            enabled: true,
            tags: ['plugin', clean],
          },
          body,
        });
      }
    };

    const ctx: PluginContext = {
      pluginSlug: clean,
      manifest,
      register_tool: registerToolFn,
      register_hook: registerHookFn,
      register_skill: registerSkillFn,
      registerTool: registerToolFn,
      registerHook: registerHookFn,
      registerSkill: registerSkillFn,
      readData: (filename: string) => {
        const safeFile = resolveConfined(dataDir, path.basename(filename));
        if (!fs.existsSync(safeFile)) return null;
        return fs.readFileSync(safeFile, 'utf8');
      },
      writeData: (filename: string, content: string) => {
        const safeFile = resolveConfined(dataDir, path.basename(filename));
        fs.writeFileSync(safeFile, content, 'utf8');
      },
      log: (msg: string, meta?: unknown) => {
        writeLog('system', 'INFO', `[Plugin:${clean}] ${msg}`, meta);
      },
    };

    try {
      const modUrl = `${pathToFileURL(entryPath).href}?t=${Date.now()}`;
      const mod = (await import(modUrl)) as { register?: (ctx: PluginContext) => Promise<void> | void };
      if (typeof mod.register !== 'function') {
        throw new Error(`Plugin "${clean}" entry must export function register(ctx)`);
      }
      await withTimeout(Promise.resolve(mod.register(ctx)), HOOK_TIMEOUT_MS, `${clean}:register`);
      state.loaded = true;
    } catch (err) {
      state.error = (err as Error).message;
      writeLog('system', 'ERROR', `Failed to load plugin ${clean}`, { error: state.error });
    }

    this.loaded.set(clean, state);
    return this.toPluginInfo(state);
  }

  public async unloadPlugin(slug: string): Promise<void> {
    const clean = assertSafeSlug(slug);
    const existing = this.loaded.get(clean);
    if (existing?.loaded) {
      const shutdownHandlers = existing.hooks.get('on_shutdown') || [];
      for (const h of shutdownHandlers) {
        try {
          await withTimeout(Promise.resolve(h({})), HOOK_TIMEOUT_MS, `${clean}:on_shutdown`);
        } catch {
          // ignore
        }
      }
    }
    this.loaded.delete(clean);
  }

  public createPlugin(input: { slug: string; manifest: PluginManifest; code: string }): PluginInfo {
    const clean = assertSafeSlug(input.slug);
    const pluginDir = resolveConfined(PLUGINS_DIR, clean);
    if (fs.existsSync(pluginDir)) {
      throw new Error(`Plugin "${clean}" already exists.`);
    }
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.mkdirSync(resolveConfined(pluginDir, 'data'), { recursive: true });

    const manifestPath = resolveConfined(pluginDir, 'plugin.yaml');
    const entryPath = resolveConfined(pluginDir, input.manifest.entry || 'index.mjs');
    fs.writeFileSync(manifestPath, yaml.dump(input.manifest, { lineWidth: 100 }), 'utf8');
    fs.writeFileSync(entryPath, input.code, 'utf8');

    return {
      slug: clean,
      manifest: input.manifest,
      loaded: false,
      registeredTools: [],
      registeredHooks: [],
    };
  }

  public async setPluginEnabled(slug: string, enabled: boolean): Promise<PluginInfo> {
    const clean = assertSafeSlug(slug);
    const pluginDir = resolveConfined(PLUGINS_DIR, clean);
    const manifestPath = resolveConfined(pluginDir, 'plugin.yaml');
    if (!fs.existsSync(manifestPath)) throw new Error(`Plugin "${clean}" not found.`);
    const parsed = yaml.load(fs.readFileSync(manifestPath, 'utf8')) as PluginManifest;
    parsed.enabled = enabled;
    fs.writeFileSync(manifestPath, yaml.dump(parsed, { lineWidth: 100 }), 'utf8');
    await this.unloadPlugin(clean);
    return this.loadPlugin(clean);
  }

  public async deletePlugin(slug: string): Promise<void> {
    const clean = assertSafeSlug(slug);
    await this.unloadPlugin(clean);
    const pluginDir = resolveConfined(PLUGINS_DIR, clean);
    fs.rmSync(pluginDir, { recursive: true, force: true });
  }

  public listPlugins(): PluginInfo[] {
    if (!fs.existsSync(PLUGINS_DIR)) return [];
    const dirs = fs.readdirSync(PLUGINS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith('.'));
    return dirs.map((d) => {
      const state = this.loaded.get(d.name);
      if (state) return this.toPluginInfo(state);
      const manifestPath = path.join(PLUGINS_DIR, d.name, 'plugin.yaml');
      const manifest = fs.existsSync(manifestPath)
        ? (yaml.load(fs.readFileSync(manifestPath, 'utf8')) as PluginManifest)
        : ({
            name: d.name,
            version: '1.0.0',
            description: 'Unloaded plugin',
            author: 'User',
            kind: 'hybrid',
            entry: 'index.mjs',
            enabled: false,
            provides_hooks: [],
            provides_tools: [],
            permissions: [],
          } as PluginManifest);
      return {
        slug: d.name,
        manifest,
        loaded: false,
        registeredTools: [],
        registeredHooks: [],
      };
    });
  }

  public getPluginSource(slug: string): { manifestYaml: string; entryCode: string } {
    const clean = assertSafeSlug(slug);
    const pluginDir = resolveConfined(PLUGINS_DIR, clean);
    const manifestPath = resolveConfined(pluginDir, 'plugin.yaml');
    const manifestYaml = fs.readFileSync(manifestPath, 'utf8');
    const parsed = yaml.load(manifestYaml) as PluginManifest;
    const entryPath = resolveConfined(pluginDir, parsed.entry || 'index.mjs');
    const entryCode = fs.existsSync(entryPath) ? fs.readFileSync(entryPath, 'utf8') : '';
    return { manifestYaml, entryCode };
  }

  public getAllRegisteredTools(): RegisteredPluginTool[] {
    const tools: RegisteredPluginTool[] = [];
    for (const p of this.loaded.values()) {
      if (p.loaded && p.manifest.enabled) {
        tools.push(...p.tools);
      }
    }
    return tools;
  }

  public async invokeTool(name: string, params: Record<string, unknown>): Promise<unknown> {
    const tool = this.getAllRegisteredTools().find((t) => t.schema.name === name);
    if (!tool) throw new Error(`Plugin tool "${name}" is not registered.`);
    return withTimeout(Promise.resolve(tool.handler(params)), HOOK_TIMEOUT_MS, `tool:${name}`);
  }

  public async invokeHook(hookName: TradingHookName | string, payload: Record<string, unknown>): Promise<unknown[]> {
    const results: unknown[] = [];
    for (const state of this.loaded.values()) {
      if (!state.loaded || !state.manifest.enabled) continue;
      const handlers = state.hooks.get(hookName) || [];
      for (const handler of handlers) {
        try {
          const out = await withTimeout(
            Promise.resolve(handler(payload)),
            HOOK_TIMEOUT_MS,
            `${state.slug}:${hookName}`
          );
          if (out !== undefined) results.push(out);
        } catch (err) {
          writeLog('system', 'ERROR', `Plugin hook error (${state.slug}:${hookName})`, {
            error: (err as Error).message,
          });
        }
      }
    }
    return results;
  }

  public async getChartOverlays(pair: string, lastClose: number): Promise<ChartOverlayItem[]> {
    const raw = await this.invokeHook('chart_overlay', { pair, lastClose });
    const items: ChartOverlayItem[] = [];
    for (const entry of raw) {
      if (Array.isArray(entry)) {
        for (const item of entry) {
          if (item && typeof item === 'object' && 'price' in item) {
            items.push(item as ChartOverlayItem);
          }
        }
      }
    }
    return items;
  }

  private toPluginInfo(state: LoadedPluginState): PluginInfo {
    return {
      slug: state.slug,
      manifest: state.manifest,
      loaded: state.loaded,
      error: state.error,
      registeredTools: state.tools.map((t) => t.schema.name),
      registeredHooks: Array.from(state.hooks.keys()),
    };
  }
}

export const pluginManager = new PluginManager();
