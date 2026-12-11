import { exec } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  ChatMessage,
  IndicatorKind,
  IndicatorPane,
  IndicatorParamSchema,
  PendingApproval,
  SystemConfig,
  TradingMode,
} from '../../shared/types.ts';
import { getPublicEnvStatus, loadEnvFromDisk } from '../config.ts';
import {
  addChartIndicator,
  getSystemConfig,
  listActiveTrades,
  listChartIndicators,
  listTradeHistory,
  listWorkerThoughts,
  memoryDb,
  removeChartIndicator,
  removeChartIndicatorsBySlug,
  tradingDb,
  updateChartIndicator,
  updateSystemConfig,
} from '../db.ts';
import { capitalClient } from '../engine/capitalClient.ts';
import { indicatorManager } from '../indicators/indicatorManager.ts';
import { readLogTail, writeLog, type LogName } from '../logger.ts';
import { callOpenAIChat, isEndpointConfigured, type OpenAIChatMessage, type OpenAIToolDef } from '../llm/openaiClient.ts';
import { pluginManager } from '../plugins/pluginManager.ts';
import { skillManager } from '../skills/skillManager.ts';
import { tradingWorkers } from '../workers/tradingWorkers.ts';
import { memoryAgent } from './memoryAgent.ts';

type ConfigChangeListener = (config: SystemConfig) => void;
const configChangeListeners = new Set<ConfigChangeListener>();

export function onAssistantConfigChanged(cb: ConfigChangeListener): () => void {
  configChangeListeners.add(cb);
  return () => {
    configChangeListeners.delete(cb);
  };
}

const execAsync = promisify(exec);
const ROOT_DIR = process.cwd();

function resolveSafeProjectPath(relPath: string): string {
  const resolved = path.resolve(ROOT_DIR, relPath);
  if (resolved !== ROOT_DIR && !resolved.startsWith(ROOT_DIR + path.sep)) {
    throw new Error('Path traversal outside project root is blocked.');
  }
  return resolved;
}

const APPROVAL_REQUIRED_TOOLS = new Set([
  'skill_create',
  'skill_patch',
  'skill_delete',
  'plugin_create',
  'plugin_delete',
  'indicator_create',
  'indicator_update',
  'indicator_manage',
  'indicator_delete',
  'edit_file',
  'write_file',
  'update_env_var',
  'run_termux_shell',
]);

const BASE_TOOLS: OpenAIToolDef[] = [
  {
    type: 'function',
    function: {
      name: 'get_system_status',
      description: 'Reads live system config, active trades, worker thoughts, and .env configuration health.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_db_table',
      description: 'Query rows from trading.db or memory.db tables (SELECT only for inspection).',
      parameters: {
        type: 'object',
        properties: {
          db: { type: 'string', enum: ['trading', 'memory'] },
          table: { type: 'string' },
          limit: { type: 'number' },
        },
        required: ['db', 'table'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_log',
      description: 'Tail lines from entry_worker, manager_worker, or system logs.',
      parameters: {
        type: 'object',
        properties: {
          logName: { type: 'string', enum: ['entry_worker', 'manager_worker', 'system'] },
          lines: { type: 'number' },
        },
        required: ['logName'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_worker_thoughts',
      description: 'Inspect what Entry Worker and Manager Worker were thinking and deciding recently.',
      parameters: { type: 'object', properties: { limit: { type: 'number' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List files inside a project directory.',
      parameters: { type: 'object', properties: { dir: { type: 'string' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read contents of a project file (never exposes secret values from .env directly).',
      parameters: {
        type: 'object',
        properties: { filePath: { type: 'string' } },
        required: ['filePath'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'add_shared_memory_lesson',
      description: 'Write a new trading lesson or user instruction into shared memory.db so BOTH System Assistant and Trading Workers learn from it.',
      parameters: {
        type: 'object',
        properties: {
          pair: { type: 'string' },
          category: { type: 'string' },
          lesson: { type: 'string' },
          importance: { type: 'number' },
        },
        required: ['pair', 'category', 'lesson'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'query_shared_memory',
      description: 'Search unified shared memory.db lessons.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' }, pair: { type: 'string' } },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'control_workers',
      description: 'Pause, resume, switch mode (scalping/intraday/swing), or trigger worker scan.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['pause', 'resume', 'trigger_entry', 'trigger_manager', 'set_mode'] },
          mode: { type: 'string', enum: ['scalping', 'intraday', 'swing'] },
        },
        required: ['action'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_skills_and_plugins',
      description: 'List all Hermes SKILL.md skills and plugin.yaml plugins.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'indicator_list',
      description: 'List all saved Pine-style JS ESM indicators & strategies in indicators/ library AND currently active ones on the chart.',
      parameters: { type: 'object', properties: {} },
    },
  },
  // === Approval-Gated Mutation & Evolution Tools ===
  {
    type: 'function',
    function: {
      name: 'skill_create',
      description: 'Skill Builder: Create a new SKILL.md file for workers or supervisor (requires user approval).',
      parameters: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          category: { type: 'string' },
          name: { type: 'string' },
          description: { type: 'string' },
          applies_to: { type: 'array', items: { type: 'string' } },
          body: { type: 'string' },
        },
        required: ['slug', 'name', 'description', 'applies_to', 'body'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'skill_patch',
      description: 'Skill Builder: Targeted PATCH (old_string -> new_string) on an existing SKILL.md (requires user approval).',
      parameters: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          old_string: { type: 'string' },
          new_string: { type: 'string' },
        },
        required: ['slug', 'old_string', 'new_string'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'skill_delete',
      description: 'Delete a skill (requires user approval).',
      parameters: {
        type: 'object',
        properties: { slug: { type: 'string' } },
        required: ['slug'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'plugin_create',
      description: 'Plugin Builder: Create a new Hermes-style plugin with plugin.yaml and index.mjs exporting register(ctx) using ctx.register_tool(schema, fn) and ctx.register_hook(hookName, fn) (requires user approval).',
      parameters: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          name: { type: 'string' },
          description: { type: 'string' },
          provides_hooks: { type: 'array', items: { type: 'string' } },
          provides_tools: { type: 'array', items: { type: 'string' } },
          permissions: { type: 'array', items: { type: 'string' } },
          code: { type: 'string' },
        },
        required: ['slug', 'name', 'description', 'code'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'plugin_delete',
      description: 'Delete a plugin (requires user approval).',
      parameters: {
        type: 'object',
        properties: { slug: { type: 'string' } },
        required: ['slug'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'indicator_create',
      description: 'Create and dry-run validate a new Pine-style JavaScript ESM (.mjs) indicator or BUY/SELL signal strategy in indicators/ (requires user approval).',
      parameters: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          name: { type: 'string' },
          description: { type: 'string' },
          kind: { type: 'string', enum: ['indicator', 'strategy'] },
          pane: { type: 'string', enum: ['main', 'sub'] },
          color: { type: 'string' },
          defaultParams: { type: 'object' },
          code: { type: 'string', description: 'ESM module exporting function evaluate(candles, params, ta)' },
          addToChart: { type: 'boolean', description: 'If true, automatically adds the new indicator/strategy onto the live chart.' },
        },
        required: ['slug', 'name', 'kind', 'pane', 'code'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'indicator_update',
      description: 'Update code or default parameters/metadata of any existing saved indicator or strategy (including built-ins) with dry-run check & backup (requires user approval).',
      parameters: {
        type: 'object',
        properties: {
          slug: { type: 'string' },
          name: { type: 'string' },
          description: { type: 'string' },
          pane: { type: 'string', enum: ['main', 'sub'] },
          color: { type: 'string' },
          defaultParams: { type: 'object' },
          code: { type: 'string' },
        },
        required: ['slug'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'indicator_manage',
      description: 'Add a saved indicator/strategy to the chart, remove it from the chart, toggle visibility, or change its active chart parameters (requires user approval).',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['add_to_chart', 'remove_from_chart', 'toggle_chart', 'update_chart_params'] },
          slug: { type: 'string' },
          activeId: { type: 'string' },
          enabled: { type: 'boolean' },
          params: { type: 'object' },
        },
        required: ['action'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'indicator_delete',
      description: 'Permanently delete an indicator or strategy from the indicators/ library and remove it from the chart (requires user approval).',
      parameters: {
        type: 'object',
        properties: { slug: { type: 'string' } },
        required: ['slug'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: 'Patch an existing project source or prompt file (old_string -> new_string) (requires user approval).',
      parameters: {
        type: 'object',
        properties: {
          filePath: { type: 'string' },
          old_string: { type: 'string' },
          new_string: { type: 'string' },
        },
        required: ['filePath', 'old_string', 'new_string'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create a new project file or overwrite an existing non-.env file with full content (requires user approval).',
      parameters: {
        type: 'object',
        properties: {
          filePath: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['filePath', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'update_env_var',
      description: 'Update or add a key=value entry in .env and reload runtime config (requires user approval).',
      parameters: {
        type: 'object',
        properties: {
          key: { type: 'string' },
          value: { type: 'string' },
        },
        required: ['key', 'value'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_termux_shell',
      description: 'Execute a shell command in the host environment / Termux (requires user approval and ALLOW_TERMUX_SHELL=true).',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string' },
        },
        required: ['command'],
      },
    },
  },
];

async function executeReadOrControlTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  switch (name) {
    case 'get_system_status': {
      const cfg = getSystemConfig();
      const brokerAccount = await capitalClient.getAccountSummary(cfg.capitalMode).catch((err) => ({
        balance: 0,
        available: 0,
        currency: 'USD',
        brokerConnected: false,
        error: (err as Error).message,
      }));
      const recentErrors = [
        ...readLogTail('system', 30),
        ...readLogTail('entry_worker', 20),
        ...readLogTail('manager_worker', 20),
      ]
        .filter((line) => line.includes('[ERROR]') || line.includes('[WARN]'))
        .slice(-15);
      return {
        config: cfg,
        workerStatus: tradingWorkers.getStatus(),
        brokerAccount,
        activeTrades: listActiveTrades(),
        recentHistoryCount: listTradeHistory(20).length,
        latestThoughts: listWorkerThoughts(5),
        recentErrors,
        memoryLessonsCount: memoryAgent.listLessons(100).length,
        envStatus: getPublicEnvStatus(),
      };
    }
    case 'read_db_table': {
      const db = args.db === 'memory' ? memoryDb : tradingDb;
      const table = String(args.table || '').replace(/[^a-zA-Z0-9_]/g, '');
      const allowedTables = new Set([
        'active_trades', 'trade_history', 'account_snapshots', 'worker_thoughts', 'system_settings', 'chart_indicators',
        'chat_sessions', 'chat_messages', 'lessons_learned',
      ]);
      if (!allowedTables.has(table)) {
        throw new Error(`Table "${table}" is not in allowed read list.`);
      }
      const limit = Math.min(Number(args.limit || 20), 100);
      return db.prepare(`SELECT * FROM ${table} LIMIT ?`).all(limit);
    }
    case 'read_log': {
      const logName = String(args.logName || 'system') as LogName;
      return readLogTail(logName, Number(args.lines || 40));
    }
    case 'read_worker_thoughts':
      return listWorkerThoughts(Number(args.limit || 15));
    case 'list_files': {
      const target = resolveSafeProjectPath(String(args.dir || '.'));
      return fs.readdirSync(target, { withFileTypes: true }).map((d) => ({
        name: d.name,
        type: d.isDirectory() ? 'dir' : 'file',
      }));
    }
    case 'read_file': {
      const fp = String(args.filePath || '');
      if (path.basename(fp).startsWith('.env') && path.basename(fp) !== '.env.example') {
        return { notice: '.env secrets are masked; use get_system_status for env health.' };
      }
      const target = resolveSafeProjectPath(fp);
      const stat = fs.statSync(target);
      if (stat.isDirectory()) {
        throw new Error(`"${fp}" is a directory; use list_files instead.`);
      }
      return fs.readFileSync(target, 'utf8').slice(0, 16000);
    }
    case 'add_shared_memory_lesson':
      return memoryAgent.addLesson({
        pair: String(args.pair || 'ALL'),
        category: String(args.category || 'user_guidance'),
        lesson: String(args.lesson || ''),
        source: 'assistant',
        importance: Number(args.importance || 8),
      });
    case 'query_shared_memory':
      return memoryAgent.querySharedMemory(String(args.query || ''), args.pair ? String(args.pair) : undefined, 8);
    case 'control_workers': {
      const action = String(args.action);
      if (action === 'pause') {
        const updated = updateSystemConfig({ paused: true });
        for (const cb of configChangeListeners) cb(updated);
        return updated;
      }
      if (action === 'resume') {
        const updated = updateSystemConfig({ paused: false });
        for (const cb of configChangeListeners) cb(updated);
        return updated;
      }
      if (action === 'set_mode' && args.mode) {
        const updated = updateSystemConfig({ mode: args.mode as TradingMode });
        for (const cb of configChangeListeners) cb(updated);
        return updated;
      }
      if (action === 'trigger_entry') return tradingWorkers.runEntryCycle('assistant_command');
      if (action === 'trigger_manager') return tradingWorkers.runManagerCycle('assistant_command');
      return { error: 'Unknown control action' };
    }
    case 'list_skills_and_plugins':
      return {
        skills: skillManager.listSkillsSummary(),
        plugins: pluginManager.listPlugins(),
      };
    case 'indicator_list':
      return {
        library: indicatorManager.listIndicators().map((ind) => ({
          slug: ind.slug,
          name: ind.manifest.name,
          kind: ind.manifest.kind,
          pane: ind.manifest.pane,
          description: ind.manifest.description,
          defaultParams: ind.manifest.defaultParams,
        })),
        activeOnChart: listChartIndicators(),
      };
    default: {
      // Check dynamically registered plugin tools
      const pluginTools = pluginManager.getAllRegisteredTools();
      if (pluginTools.some((t) => t.schema.name === name)) {
        return pluginManager.invokeTool(name, args);
      }
      throw new Error(`Unknown tool "${name}"`);
    }
  }
}

export function getPendingApproval(sessionId: string, approvalId: string): PendingApproval | undefined {
  const approval = memoryAgent
    .getMessages(sessionId)
    .find((message) => message.pendingApproval?.id === approvalId)?.pendingApproval;
  return approval?.status === 'pending' ? approval : undefined;
}

export function resolvePendingApproval(sessionId: string, submitted: Pick<PendingApproval, 'id'>): PendingApproval | undefined {
  return getPendingApproval(sessionId, submitted.id);
}

export async function executeApprovedAction(approval: PendingApproval): Promise<PendingApproval> {
  const { toolName, args } = approval;
  try {
    let resultMessage = '';
    switch (toolName) {
      case 'skill_create': {
        const created = skillManager.createSkill({
          slug: String(args.slug),
          category: String(args.category || 'custom'),
          frontmatter: {
            name: String(args.name),
            description: String(args.description),
            version: '1.0.0',
            applies_to: (Array.isArray(args.applies_to) ? args.applies_to : ['entry_worker']) as Array<'entry_worker' | 'manager_worker' | 'supervisor'>,
            enabled: true,
            tags: ['assistant-built'],
          },
          body: String(args.body),
        });
        resultMessage = `Skill "${created.slug}" created.`;
        break;
      }
      case 'skill_patch': {
        const patched = skillManager.patchSkill(
          String(args.slug),
          String(args.old_string),
          String(args.new_string)
        );
        resultMessage = `Skill "${patched.slug}" patched with backup.`;
        break;
      }
      case 'skill_delete': {
        skillManager.deleteSkill(String(args.slug));
        resultMessage = `Skill "${String(args.slug)}" deleted.`;
        break;
      }
      case 'plugin_create': {
        pluginManager.createPlugin({
          slug: String(args.slug),
          manifest: {
            name: String(args.name),
            version: '1.0.0',
            description: String(args.description),
            author: 'System Assistant',
            kind: 'hybrid',
            entry: 'index.mjs',
            enabled: true,
            provides_hooks: Array.isArray(args.provides_hooks) ? args.provides_hooks.map(String) : [],
            provides_tools: Array.isArray(args.provides_tools) ? args.provides_tools.map(String) : [],
            permissions: (Array.isArray(args.permissions) ? args.permissions : ['read_market']) as Array<'read_memory' | 'read_market' | 'notify' | 'network' | 'chart_overlay'>,
          },
          code: String(args.code),
        });
        const loaded = await pluginManager.loadPlugin(String(args.slug));
        resultMessage = loaded.loaded
          ? `Plugin "${loaded.slug}" built and hot-loaded.`
          : `Plugin "${loaded.slug}" created with load note: ${loaded.error || 'disabled'}`;
        break;
      }
      case 'plugin_delete': {
        await pluginManager.deletePlugin(String(args.slug));
        resultMessage = `Plugin "${String(args.slug)}" removed.`;
        break;
      }
      case 'indicator_create': {
        const created = await indicatorManager.createIndicator({
          slug: String(args.slug),
          name: String(args.name),
          description: args.description ? String(args.description) : '',
          kind: args.kind === 'strategy' ? 'strategy' : 'indicator',
          pane: args.pane === 'sub' ? 'sub' : 'main',
          color: args.color ? String(args.color) : '#00f0ff',
          paramsSchema: Array.isArray(args.paramsSchema) ? (args.paramsSchema as IndicatorParamSchema[]) : [],
          defaultParams: (args.defaultParams && typeof args.defaultParams === 'object'
            ? args.defaultParams
            : {}) as Record<string, number | string | boolean>,
          code: String(args.code),
        });
        if (args.addToChart !== false) {
          addChartIndicator({
            slug: created.slug,
            name: created.manifest.name,
            kind: created.manifest.kind,
            pane: created.manifest.pane,
            params: created.manifest.defaultParams,
            color: created.manifest.color,
          });
        }
        resultMessage = `Indicator/Strategy "${created.manifest.name}" (${created.slug}) created${args.addToChart !== false ? ' & added to chart' : ''}.`;
        break;
      }
      case 'indicator_update': {
        const updated = await indicatorManager.updateIndicator(String(args.slug), {
          name: args.name ? String(args.name) : undefined,
          description: args.description !== undefined ? String(args.description) : undefined,
          pane: args.pane === 'sub' || args.pane === 'main' ? (args.pane as IndicatorPane) : undefined,
          color: args.color ? String(args.color) : undefined,
          defaultParams:
            args.defaultParams && typeof args.defaultParams === 'object'
              ? (args.defaultParams as Record<string, number | string | boolean>)
              : undefined,
          code: args.code !== undefined ? String(args.code) : undefined,
        });
        resultMessage = `Indicator "${updated.manifest.name}" (${updated.slug}) updated and validated.`;
        break;
      }
      case 'indicator_manage': {
        const action = String(args.action || '');
        if (action === 'add_to_chart') {
          const info = indicatorManager.getIndicator(String(args.slug || ''));
          if (!info) throw new Error(`Indicator "${String(args.slug)}" not found in library.`);
          const added = addChartIndicator({
            slug: info.slug,
            name: info.manifest.name,
            kind: info.manifest.kind as IndicatorKind,
            pane: info.manifest.pane as IndicatorPane,
            params: {
              ...info.manifest.defaultParams,
              ...((args.params && typeof args.params === 'object' ? args.params : {}) as Record<string, number | string | boolean>),
            },
            color: info.manifest.color,
          });
          resultMessage = `Added "${added.name}" to chart.`;
        } else if (action === 'remove_from_chart') {
          if (args.activeId) {
            removeChartIndicator(String(args.activeId));
            resultMessage = `Removed indicator instance ${String(args.activeId)} from chart.`;
          } else if (args.slug) {
            const cnt = removeChartIndicatorsBySlug(String(args.slug));
            resultMessage = `Removed ${cnt} instance(s) of "${String(args.slug)}" from chart.`;
          } else {
            throw new Error('Provide activeId or slug to remove from chart.');
          }
        } else if (action === 'toggle_chart') {
          const updated = updateChartIndicator(String(args.activeId || ''), { enabled: Boolean(args.enabled) });
          if (!updated) throw new Error('Active chart indicator not found.');
          resultMessage = `"${updated.name}" is now ${updated.enabled ? 'visible' : 'hidden'} on chart.`;
        } else if (action === 'update_chart_params') {
          const updated = updateChartIndicator(String(args.activeId || ''), {
            params: (args.params || {}) as Record<string, number | string | boolean>,
          });
          if (!updated) throw new Error('Active chart indicator not found.');
          resultMessage = `Updated parameters for "${updated.name}".`;
        } else {
          throw new Error(`Unsupported indicator_manage action: ${action}`);
        }
        break;
      }
      case 'indicator_delete': {
        const slug = String(args.slug);
        removeChartIndicatorsBySlug(slug);
        indicatorManager.deleteIndicator(slug);
        resultMessage = `Deleted "${slug}" from indicators library and removed from chart.`;
        break;
      }
      case 'edit_file': {
        const fp = resolveSafeProjectPath(String(args.filePath));
        if (path.basename(fp).startsWith('.env') && path.basename(fp) !== '.env.example') {
          throw new Error('Use update_env_var to safely modify .env files.');
        }
        const raw = fs.readFileSync(fp, 'utf8');
        const oldStr = String(args.old_string);
        if (!raw.includes(oldStr)) throw new Error('old_string not found in target file.');
        fs.writeFileSync(`${fp}.bak`, raw, 'utf8');
        fs.writeFileSync(fp, raw.replace(oldStr, String(args.new_string)), 'utf8');
        resultMessage = `Patched ${String(args.filePath)} (backup saved).`;
        break;
      }
      case 'write_file': {
        const fp = resolveSafeProjectPath(String(args.filePath));
        if (path.basename(fp).startsWith('.env') && path.basename(fp) !== '.env.example') {
          throw new Error('Use update_env_var to safely modify .env files.');
        }
        fs.mkdirSync(path.dirname(fp), { recursive: true });
        if (fs.existsSync(fp)) {
          fs.copyFileSync(fp, `${fp}.bak`);
        }
        fs.writeFileSync(fp, String(args.content ?? ''), 'utf8');
        resultMessage = `Saved ${String(args.filePath)}.`;
        break;
      }
      case 'update_env_var': {
        const key = String(args.key || '').replace(/[^A-Z0-9_]/g, '');
        if (!key) throw new Error('Invalid .env key');
        const envPath = path.resolve(ROOT_DIR, '.env');
        const existing = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
        const lines = existing.split(/\r?\n/);
        const val = String(args.value ?? '');
        let replaced = false;
        const nextLines = lines.map((line) => {
          if (line.startsWith(`${key}=`)) {
            replaced = true;
            return `${key}=${JSON.stringify(val)}`;
          }
          return line;
        });
        if (!replaced) nextLines.push(`${key}=${JSON.stringify(val)}`);
        fs.writeFileSync(envPath, nextLines.filter((l, i, arr) => i < arr.length - 1 || l !== '').join('\n') + '\n', 'utf8');
        loadEnvFromDisk();
        resultMessage = `.env variable ${key} updated and reloaded.`;
        break;
      }
      case 'run_termux_shell': {
        if (process.env.ALLOW_TERMUX_SHELL !== 'true') {
          throw new Error('ALLOW_TERMUX_SHELL is not set to "true" in .env.');
        }
        const cmd = String(args.command || '');
        const { stdout, stderr } = await execAsync(cmd, { cwd: ROOT_DIR, timeout: 15000 });
        resultMessage = (stdout || stderr || 'Command executed with empty output.').slice(0, 2000);
        break;
      }
      default:
        throw new Error(`Unsupported approval tool: ${toolName}`);
    }

    const next: PendingApproval = { ...approval, status: 'executed', resultMessage };
    memoryAgent.updateMessageApproval(approval.id, next);
    writeLog('system', 'INFO', `Executed approved action ${toolName}`, { resultMessage });
    return next;
  } catch (err) {
    const next: PendingApproval = {
      ...approval,
      status: 'failed',
      resultMessage: (err as Error).message,
    };
    memoryAgent.updateMessageApproval(approval.id, next);
    return next;
  }
}

function buildApprovalPreview(toolName: string, args: Record<string, unknown>): { title: string; summary: string; preview: string } {
  switch (toolName) {
    case 'skill_create':
      return {
        title: `Create Skill: ${String(args.slug)}`,
        summary: String(args.description || ''),
        preview: String(args.body || '').slice(0, 600),
      };
    case 'skill_patch':
      return {
        title: `Patch Skill: ${String(args.slug)}`,
        summary: 'Targeted old_string -> new_string update',
        preview: `- ${String(args.old_string)}\n+ ${String(args.new_string)}`,
      };
    case 'plugin_create':
      return {
        title: `Build Plugin: ${String(args.slug)}`,
        summary: String(args.description || ''),
        preview: String(args.code || '').slice(0, 700),
      };
    case 'indicator_create':
      return {
        title: `Build ${args.kind === 'strategy' ? 'Strategy' : 'Indicator'}: ${String(args.name || args.slug)}`,
        summary: `${String(args.pane || 'main')} pane · ${String(args.description || 'Pine-style JS ESM module')}`,
        preview: String(args.code || '').slice(0, 700),
      };
    case 'indicator_update':
      return {
        title: `Update Indicator: ${String(args.slug)}`,
        summary: String(args.description || 'Update manifest or .mjs evaluation logic'),
        preview: args.code ? String(args.code).slice(0, 700) : JSON.stringify(args.defaultParams || {}, null, 2),
      };
    case 'indicator_manage':
      return {
        title: `Chart Indicator Action: ${String(args.action)}`,
        summary: `Target: ${String(args.slug || args.activeId || '')}`,
        preview: JSON.stringify(args, null, 2).slice(0, 600),
      };
    case 'indicator_delete':
      return {
        title: `Delete Indicator: ${String(args.slug)}`,
        summary: 'Permanently delete from indicators/ library and remove from chart',
        preview: `indicators/${String(args.slug)}/`,
      };
    case 'update_env_var':
      return {
        title: `Update .env: ${String(args.key)}`,
        summary: 'Modify .env variable and reload server configuration',
        preview: `${String(args.key)} = [REDACTED LENGTH ${String(args.value || '').length}]`,
      };
    case 'write_file':
      return {
        title: `Write File: ${String(args.filePath)}`,
        summary: 'Create or update project file (with .bak backup if existing)',
        preview: String(args.content || '').slice(0, 600),
      };
    case 'run_termux_shell':
      return {
        title: 'Run Shell Command',
        summary: 'Execute command on server / Termux host',
        preview: String(args.command || ''),
      };
    default:
      return {
        title: `Action: ${toolName}`,
        summary: 'System modification requires your approval',
        preview: JSON.stringify(args, null, 2).slice(0, 600),
      };
  }
}

export async function handleAssistantChat(sessionId: string, userMessage: string): Promise<ChatMessage> {
  memoryAgent.appendMessage({ sessionId, role: 'user', content: userMessage });

  const history = memoryAgent.getMessages(sessionId);
  if (history.length === 1) {
    memoryAgent.updateSessionTitle(sessionId, userMessage.slice(0, 42));
  }

  await pluginManager.invokeHook('on_supervisor_command', { sessionId, userMessage });

  // Direct local command fallback if ASSISTANT_API_* is not yet set in .env
  if (!isEndpointConfigured('assistant')) {
    const status = getPublicEnvStatus();
    const open = listActiveTrades();
    const thoughts = listWorkerThoughts(3);
    const reply = [
      ``.trim(),
      `**System Assistant রেডি**, তবে লাইভ কথোপকথনের জন্য `.trim() +
        '`.env` ফাইলে এখনো **Assistant OpenAI-compatible endpoint** (`ASSISTANT_API_BASE_URL`, `ASSISTANT_API_KEY`, `ASSISTANT_MODEL`) সেট করা হয়নি।\n\n' +
        `বর্তমান সিস্টেম অবস্থা:\n` +
        `• ওপেন ট্রেড: ${open.length}টি (${getSystemConfig().capitalMode.toUpperCase()} মোড)\n` +
        `• ট্রেডিং মোড: ${getSystemConfig().mode} · ওয়ার্কার: ${tradingWorkers.getStatus()}\n` +
        `• শেয়ার্ড মেমোরি লেসন: ${memoryAgent.listLessons(50).length}টি\n` +
        `• .env স্ট্যাটাস: Assistant=${status.assistant.configured ? 'Ready' : 'Missing'}, Workers=${status.workers.configured ? 'Ready' : 'Missing'}, Memory=${status.memory.configured ? 'Ready' : 'Missing'}, Embedding=${status.embedding.configured ? 'Ready' : 'Missing'}, Capital.com=${status.capitalDemoConfigured || status.capitalLiveConfigured ? 'Ready' : 'Offline (Missing credentials)'}\n` +
        (thoughts.length > 0 ? `\nসর্বশেষ ওয়ার্কার চিন্তা: [${thoughts[0].worker}] ${thoughts[0].thought}` : '') +
        `\n\nআপনি `.trim() +
        '`.env` ক্রেডেনশিয়াল দিলে আমি সাথে সাথেই পূর্ণ AI সুপারভাইজার, স্কিল/প্লাগইন বিল্ডার ও লগ অডিট সহ কাজ শুরু করব।',
    ].join('');

    return memoryAgent.appendMessage({
      sessionId,
      role: 'assistant',
      content: reply,
      toolTrace: ['local_status_check'],
    });
  }

  const supervisorSkills = skillManager.getWorkerSkillInstructions('supervisor');
  const sharedMemoryHits = await memoryAgent.querySharedMemory(userMessage, undefined, 5);
  const pluginTools: OpenAIToolDef[] = pluginManager.getAllRegisteredTools().map((t) => ({
    type: 'function',
    function: t.schema,
  }));

  const allTools = [...BASE_TOOLS, ...pluginTools];

  const messages: OpenAIChatMessage[] = [
    {
      role: 'system',
      content: `You are the Master System Assistant Agent (Executive Engineer & Supervisor) of the Arohi Autonomous Trading Server.
- Communicate in simple, clear Bengali (unless the user explicitly writes in English) with plain explanations.
- You have FULL access to inspect trading.db (including chart_indicators), memory.db, entry_worker.log, manager_worker.log, system.log, worker thought traces, recent errors/warnings, broker account status, Skills (SKILL.md), Plugins (plugin.yaml), Indicators & Strategies library (indicators/), files, .env, and Termux shell.
- When auditing the system or diagnosing worker issues, proactively inspect get_system_status (which includes recentErrors & latestThoughts), read_log, and read_worker_thoughts, and report real facts honestly.
- IMPORTANT ARCHITECTURE RULE: Entry & Manager Workers trade STRICTLY using Pure Price Action + SMC + liquidity + candle psychology (no chart indicators), with only 2 hard limits (maxConcurrentTrades and maxRiskPercent). Custom Pine-style indicators & strategies (indicators/ and chart_indicators) are EXCLUSIVELY for the user's chart visualization and your supervisor control—never add chart indicators to worker prompts.
- You share the SAME unified memory.db with the Entry & Manager Workers: anything you save via add_shared_memory_lesson is immediately seen by the Workers.
- CRITICAL RULE: Before any mutation (creating/patching/deleting skills, plugins, or indicators/strategies, adding/removing chart indicators, editing code, updating .env, or running shell commands), call the corresponding tool—it will automatically present an Approve/Reject card to the user.

Active Supervisor Skills:\n${supervisorSkills}
Relevant Shared Memory:\n${sharedMemoryHits.map((l) => `- [${l.pair}] ${l.lesson}`).join('\n') || 'None'}`,
    },
    ...history.slice(-14).map((m) => ({
      role: (m.role === 'system' ? 'assistant' : m.role) as 'user' | 'assistant',
      content: m.content,
    })),
  ];

  const toolTrace: string[] = [];
  let pendingApproval: PendingApproval | undefined;

  try {
    for (let step = 0; step < 8; step++) {
      const res = await callOpenAIChat('assistant', messages, { tools: allTools, temperature: 0.25 });

      if (res.toolCalls.length === 0) {
        return memoryAgent.appendMessage({
          sessionId,
          role: 'assistant',
          content: res.content || 'সম্পন্ন হয়েছে।',
          toolTrace: toolTrace.length > 0 ? toolTrace : undefined,
          pendingApproval,
        });
      }

      messages.push({
        role: 'assistant',
        content: res.content || null,
        tool_calls: res.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: tc.argumentsJson },
        })),
      });

      for (const tc of res.toolCalls) {
        toolTrace.push(tc.name);
        let args: Record<string, unknown> = {};
        try {
          args = JSON.parse(tc.argumentsJson || '{}') as Record<string, unknown>;
        } catch {
          args = {};
        }

        if (APPROVAL_REQUIRED_TOOLS.has(tc.name)) {
          if (pendingApproval) {
            messages.push({
              role: 'tool',
              tool_call_id: tc.id,
              name: tc.name,
              content: JSON.stringify({
                status: 'DEFERRED_PENDING_APPROVAL',
                message: 'Another action is already awaiting approval. Do not execute or request approval for this action until the current approval is resolved.',
              }),
            });
            continue;
          }

          const meta = buildApprovalPreview(tc.name, args);
          pendingApproval = {
            id: `apr_${crypto.randomBytes(5).toString('hex')}`,
            toolName: tc.name,
            title: meta.title,
            summary: meta.summary,
            preview: meta.preview,
            args,
            status: 'pending',
          };

          messages.push({
            role: 'tool',
            tool_call_id: tc.id,
            name: tc.name,
            content: JSON.stringify({
              status: 'PENDING_USER_APPROVAL',
              message: 'Explain this proposed change clearly to the user and wait for them to click Approve.',
            }),
          });
        } else {
          try {
            const output = await executeReadOrControlTool(tc.name, args);
            messages.push({
              role: 'tool',
              tool_call_id: tc.id,
              name: tc.name,
              content: JSON.stringify(output).slice(0, 8000),
            });
          } catch (err) {
            messages.push({
              role: 'tool',
              tool_call_id: tc.id,
              name: tc.name,
              content: JSON.stringify({ error: (err as Error).message }),
            });
          }
        }
      }
    }

    const finalRes = await callOpenAIChat('assistant', messages, { temperature: 0.25 });
    return memoryAgent.appendMessage({
      sessionId,
      role: 'assistant',
      content: finalRes.content || 'অনুরোধটি প্রসেস করা হয়েছে।',
      toolTrace,
      pendingApproval,
    });
  } catch (err) {
    return memoryAgent.appendMessage({
      sessionId,
      role: 'assistant',
      content: `সিস্টেম অ্যাসিস্ট্যান্ট কল করতে সমস্যা হয়েছে: ${(err as Error).message}`,
      toolTrace: toolTrace.length > 0 ? toolTrace : undefined,
    });
  }
}
