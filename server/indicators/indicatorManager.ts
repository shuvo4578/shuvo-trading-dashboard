import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as yaml from 'js-yaml';
import { ta } from '../../shared/ta.ts';
import type {
  ActiveChartIndicator,
  Candle,
  EvaluatedIndicatorResult,
  IndicatorInfo,
  IndicatorKind,
  IndicatorManifest,
  IndicatorPane,
  IndicatorParamSchema,
  IndicatorSeriesOutput,
  IndicatorSignal,
} from '../../shared/types.ts';
import { writeLog } from '../logger.ts';

const INDICATORS_DIR = path.resolve(process.cwd(), 'indicators');
const BACKUPS_DIR = path.join(INDICATORS_DIR, '.backups');
const SEEDED_MARKER = path.join(INDICATORS_DIR, '.seeded');
const SLUG_REGEX = /^[a-z0-9][a-z0-9-_]{1,60}$/;
const EVAL_TIMEOUT_MS = 2000;
const MAX_CODE_BYTES = 64 * 1024;

const FORBIDDEN_CODE_PATTERNS = [
  /child_process/i,
  /\bnode:fs\b|\brequire\s*\(\s*['"]fs['"]\)/i,
  /process\.env/i,
  /process\.exit/i,
  /\beval\s*\(/,
  /new\s+Function\s*\(/,
];

function ensureDirs(): void {
  if (!fs.existsSync(INDICATORS_DIR)) fs.mkdirSync(INDICATORS_DIR, { recursive: true });
  if (!fs.existsSync(BACKUPS_DIR)) fs.mkdirSync(BACKUPS_DIR, { recursive: true });
}

function assertSafeSlug(slug: string): string {
  const clean = slug.trim().toLowerCase();
  if (!SLUG_REGEX.test(clean)) {
    throw new Error(`Invalid indicator slug "${slug}". Use lowercase letters, numbers, hyphens, or underscores.`);
  }
  return clean;
}

function resolveConfined(base: string, ...parts: string[]): string {
  const resolved = path.resolve(base, ...parts);
  if (!resolved.startsWith(base + path.sep)) {
    throw new Error('Path traversal blocked inside indicators directory.');
  }
  return resolved;
}

function scanCodeSecurity(code: string): void {
  if (Buffer.byteLength(code, 'utf8') > MAX_CODE_BYTES) {
    throw new Error('Indicator code exceeds 64KB size limit.');
  }
  for (const pat of FORBIDDEN_CODE_PATTERNS) {
    if (pat.test(code)) {
      throw new Error(`Indicator blocked by security scanner: forbidden pattern ${pat.source}`);
    }
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Indicator timeout (${ms}ms) in ${label}`)), ms);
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

export function buildSampleCandles(count = 80): Candle[] {
  const baseSec = 1765000000;
  const candles: Candle[] = [];
  let price = 100;
  for (let i = 0; i < count; i++) {
    const wave = Math.sin(i * 0.25) * 2.2 + Math.cos(i * 0.11) * 1.4;
    const open = price;
    const close = Number((100 + wave + (i % 7 === 0 ? 1.1 : -0.3)).toFixed(4));
    const high = Number((Math.max(open, close) + 0.85).toFixed(4));
    const low = Number((Math.min(open, close) - 0.8).toFixed(4));
    candles.push({
      time: baseSec + i * 900,
      open,
      high,
      low,
      close,
      volume: 1000 + (i % 5) * 150,
    });
    price = close;
  }
  return candles;
}

function normalizeManifest(raw: Partial<IndicatorManifest>, fallbackSlug: string): IndicatorManifest {
  const schema: IndicatorParamSchema[] = Array.isArray(raw.paramsSchema)
    ? raw.paramsSchema.map((p) => ({
        key: String(p.key || 'param'),
        label: String(p.label || p.key || 'Param'),
        type: p.type === 'boolean' || p.type === 'string' || p.type === 'color' ? p.type : 'number',
        default: p.default ?? 14,
        min: typeof p.min === 'number' ? p.min : undefined,
        max: typeof p.max === 'number' ? p.max : undefined,
        step: typeof p.step === 'number' ? p.step : undefined,
      }))
    : [];

  const defaultParams: Record<string, number | string | boolean> = { ...(raw.defaultParams || {}) };
  for (const item of schema) {
    if (defaultParams[item.key] === undefined) {
      defaultParams[item.key] = item.default;
    }
  }

  return {
    name: String(raw.name || fallbackSlug),
    version: String(raw.version || '1.0.0'),
    description: String(raw.description || ''),
    author: String(raw.author || 'Arohi User'),
    kind: raw.kind === 'strategy' ? 'strategy' : 'indicator',
    pane: raw.pane === 'sub' ? 'sub' : 'main',
    language: 'js-esm-pine',
    entry: String(raw.entry || 'index.mjs'),
    color: String(raw.color || '#00f0ff'),
    paramsSchema: schema,
    defaultParams,
    tags: Array.isArray(raw.tags) ? raw.tags.map(String) : [],
  };
}

interface RawEvalOutput {
  series?: Array<{
    id?: string;
    name?: string;
    seriesType?: 'line' | 'histogram';
    color?: string;
    lineWidth?: 1 | 2 | 3 | 4;
    lineStyle?: 'solid' | 'dashed' | 'dotted';
    data?: Array<{ time: number; value: number | null | undefined; color?: string }>;
  }>;
  signals?: Array<{
    time: number;
    direction: 'BUY' | 'SELL';
    price?: number;
    label?: string;
    reason?: string;
  }>;
  referenceLines?: Array<{ price: number; color: string; label: string; style?: 'dashed' | 'dotted' }>;
}

const STARTER_INDICATORS: Array<{ slug: string; manifest: IndicatorManifest; code: string }> = [
  {
    slug: 'ema-ribbon',
    manifest: {
      name: 'EMA Ribbon (20 / 50)',
      version: '1.0.0',
      description: 'Dual exponential moving average trend ribbon overlaid directly on price.',
      author: 'Arohi Built-in',
      kind: 'indicator',
      pane: 'main',
      language: 'js-esm-pine',
      entry: 'index.mjs',
      color: '#38bdf8',
      paramsSchema: [
        { key: 'fastLength', label: 'Fast EMA Length', type: 'number', default: 20, min: 2, max: 200, step: 1 },
        { key: 'slowLength', label: 'Slow EMA Length', type: 'number', default: 50, min: 3, max: 400, step: 1 },
        { key: 'fastColor', label: 'Fast Line Color', type: 'color', default: '#38bdf8' },
        { key: 'slowColor', label: 'Slow Line Color', type: 'color', default: '#f59e0b' },
      ],
      defaultParams: { fastLength: 20, slowLength: 50, fastColor: '#38bdf8', slowColor: '#f59e0b' },
      tags: ['trend', 'ema', 'overlay'],
    },
    code: `export function evaluate(candles, params, ta) {
  const closes = ta.src(candles, 'close');
  const fastLen = Number(params.fastLength ?? 20);
  const slowLen = Number(params.slowLength ?? 50);
  const fast = ta.ema(closes, fastLen);
  const slow = ta.ema(closes, slowLen);

  return {
    series: [
      {
        id: 'ema_fast',
        name: 'EMA ' + fastLen,
        seriesType: 'line',
        color: String(params.fastColor || '#38bdf8'),
        lineWidth: 2,
        data: candles.map((c, i) => ({ time: c.time, value: fast[i] })),
      },
      {
        id: 'ema_slow',
        name: 'EMA ' + slowLen,
        seriesType: 'line',
        color: String(params.slowColor || '#f59e0b'),
        lineWidth: 2,
        data: candles.map((c, i) => ({ time: c.time, value: slow[i] })),
      },
    ],
    signals: [],
  };
}
`,
  },
  {
    slug: 'bollinger-bands',
    manifest: {
      name: 'Bollinger Bands (20, 2)',
      version: '1.0.0',
      description: 'Volatility envelope with SMA basis and upper/lower standard deviation bands.',
      author: 'Arohi Built-in',
      kind: 'indicator',
      pane: 'main',
      language: 'js-esm-pine',
      entry: 'index.mjs',
      color: '#a855f7',
      paramsSchema: [
        { key: 'length', label: 'Length', type: 'number', default: 20, min: 5, max: 200, step: 1 },
        { key: 'mult', label: 'StdDev Multiplier', type: 'number', default: 2, min: 0.5, max: 5, step: 0.1 },
        { key: 'color', label: 'Band Color', type: 'color', default: '#a855f7' },
      ],
      defaultParams: { length: 20, mult: 2, color: '#a855f7' },
      tags: ['volatility', 'bands'],
    },
    code: `export function evaluate(candles, params, ta) {
  const closes = ta.src(candles, 'close');
  const length = Number(params.length ?? 20);
  const mult = Number(params.mult ?? 2);
  const bandColor = String(params.color || '#a855f7');
  const { basis, upper, lower } = ta.bb(closes, length, mult);

  return {
    series: [
      {
        id: 'bb_upper',
        name: 'BB Upper',
        seriesType: 'line',
        color: bandColor,
        lineWidth: 1,
        data: candles.map((c, i) => ({ time: c.time, value: upper[i] })),
      },
      {
        id: 'bb_basis',
        name: 'BB Basis',
        seriesType: 'line',
        color: '#94a3b8',
        lineWidth: 1,
        lineStyle: 'dashed',
        data: candles.map((c, i) => ({ time: c.time, value: basis[i] })),
      },
      {
        id: 'bb_lower',
        name: 'BB Lower',
        seriesType: 'line',
        color: bandColor,
        lineWidth: 1,
        data: candles.map((c, i) => ({ time: c.time, value: lower[i] })),
      },
    ],
    signals: [],
  };
}
`,
  },
  {
    slug: 'rsi-oscillator',
    manifest: {
      name: 'RSI Oscillator (14)',
      version: '1.0.0',
      description: 'Relative Strength Index rendered in a separate sub-pane with 70/30 levels.',
      author: 'Arohi Built-in',
      kind: 'indicator',
      pane: 'sub',
      language: 'js-esm-pine',
      entry: 'index.mjs',
      color: '#c084fc',
      paramsSchema: [
        { key: 'length', label: 'RSI Length', type: 'number', default: 14, min: 2, max: 100, step: 1 },
        { key: 'overbought', label: 'Overbought', type: 'number', default: 70, min: 50, max: 95, step: 1 },
        { key: 'oversold', label: 'Oversold', type: 'number', default: 30, min: 5, max: 50, step: 1 },
        { key: 'color', label: 'Line Color', type: 'color', default: '#c084fc' },
      ],
      defaultParams: { length: 14, overbought: 70, oversold: 30, color: '#c084fc' },
      tags: ['momentum', 'rsi', 'oscillator'],
    },
    code: `export function evaluate(candles, params, ta) {
  const closes = ta.src(candles, 'close');
  const length = Number(params.length ?? 14);
  const ob = Number(params.overbought ?? 70);
  const os = Number(params.oversold ?? 30);
  const values = ta.rsi(closes, length);

  return {
    series: [
      {
        id: 'rsi_line',
        name: 'RSI(' + length + ')',
        seriesType: 'line',
        color: String(params.color || '#c084fc'),
        lineWidth: 2,
        data: candles.map((c, i) => ({ time: c.time, value: values[i] })),
      },
    ],
    referenceLines: [
      { price: ob, color: 'rgba(239, 68, 68, 0.55)', label: 'OB ' + ob, style: 'dashed' },
      { price: os, color: 'rgba(16, 185, 129, 0.55)', label: 'OS ' + os, style: 'dashed' },
    ],
    signals: [],
  };
}
`,
  },
  {
    slug: 'macd-momentum',
    manifest: {
      name: 'MACD (12, 26, 9)',
      version: '1.0.0',
      description: 'Moving Average Convergence Divergence with signal line and color-coded histogram in a sub-pane.',
      author: 'Arohi Built-in',
      kind: 'indicator',
      pane: 'sub',
      language: 'js-esm-pine',
      entry: 'index.mjs',
      color: '#00f0ff',
      paramsSchema: [
        { key: 'fastLength', label: 'Fast Length', type: 'number', default: 12, min: 2, max: 100, step: 1 },
        { key: 'slowLength', label: 'Slow Length', type: 'number', default: 26, min: 5, max: 200, step: 1 },
        { key: 'signalLength', label: 'Signal Length', type: 'number', default: 9, min: 2, max: 100, step: 1 },
      ],
      defaultParams: { fastLength: 12, slowLength: 26, signalLength: 9 },
      tags: ['momentum', 'macd', 'histogram'],
    },
    code: `export function evaluate(candles, params, ta) {
  const closes = ta.src(candles, 'close');
  const fast = Number(params.fastLength ?? 12);
  const slow = Number(params.slowLength ?? 26);
  const sig = Number(params.signalLength ?? 9);
  const { macdLine, signalLine, histogram } = ta.macd(closes, fast, slow, sig);

  return {
    series: [
      {
        id: 'macd_hist',
        name: 'Histogram',
        seriesType: 'histogram',
        color: '#10b981',
        data: candles.map((c, i) => ({
          time: c.time,
          value: histogram[i],
          color: (histogram[i] ?? 0) >= 0 ? 'rgba(16, 185, 129, 0.65)' : 'rgba(239, 68, 68, 0.65)',
        })),
      },
      {
        id: 'macd_line',
        name: 'MACD',
        seriesType: 'line',
        color: '#00f0ff',
        lineWidth: 2,
        data: candles.map((c, i) => ({ time: c.time, value: macdLine[i] })),
      },
      {
        id: 'macd_signal',
        name: 'Signal',
        seriesType: 'line',
        color: '#f59e0b',
        lineWidth: 1,
        data: candles.map((c, i) => ({ time: c.time, value: signalLine[i] })),
      },
    ],
    referenceLines: [{ price: 0, color: 'rgba(148, 163, 184, 0.4)', label: '0', style: 'dotted' }],
    signals: [],
  };
}
`,
  },
  {
    slug: 'ema-crossover-strategy',
    manifest: {
      name: 'EMA Crossover Strategy',
      version: '1.0.0',
      description: 'Plots fast/slow EMAs and marks BUY/SELL signals on the chart when EMAs cross.',
      author: 'Arohi Built-in',
      kind: 'strategy',
      pane: 'main',
      language: 'js-esm-pine',
      entry: 'index.mjs',
      color: '#10b981',
      paramsSchema: [
        { key: 'fastLength', label: 'Fast EMA', type: 'number', default: 9, min: 2, max: 100, step: 1 },
        { key: 'slowLength', label: 'Slow EMA', type: 'number', default: 21, min: 3, max: 300, step: 1 },
      ],
      defaultParams: { fastLength: 9, slowLength: 21 },
      tags: ['strategy', 'ema', 'signals'],
    },
    code: `export function evaluate(candles, params, ta) {
  const closes = ta.src(candles, 'close');
  const fastLen = Number(params.fastLength ?? 9);
  const slowLen = Number(params.slowLength ?? 21);
  const fast = ta.ema(closes, fastLen);
  const slow = ta.ema(closes, slowLen);
  const longCond = ta.crossover(fast, slow);
  const shortCond = ta.crossunder(fast, slow);

  const signals = [];
  for (let i = 0; i < candles.length; i++) {
    if (longCond[i]) {
      signals.push({
        time: candles[i].time,
        direction: 'BUY',
        price: candles[i].close,
        label: 'EMA BUY',
        reason: 'EMA ' + fastLen + ' crossed above EMA ' + slowLen,
      });
    } else if (shortCond[i]) {
      signals.push({
        time: candles[i].time,
        direction: 'SELL',
        price: candles[i].close,
        label: 'EMA SELL',
        reason: 'EMA ' + fastLen + ' crossed below EMA ' + slowLen,
      });
    }
  }

  return {
    series: [
      {
        id: 'strat_fast',
        name: 'Fast EMA ' + fastLen,
        seriesType: 'line',
        color: '#22d3ee',
        lineWidth: 2,
        data: candles.map((c, i) => ({ time: c.time, value: fast[i] })),
      },
      {
        id: 'strat_slow',
        name: 'Slow EMA ' + slowLen,
        seriesType: 'line',
        color: '#f43f5e',
        lineWidth: 2,
        data: candles.map((c, i) => ({ time: c.time, value: slow[i] })),
      },
    ],
    signals,
  };
}
`,
  },
  {
    slug: 'rsi-sweep-strategy',
    manifest: {
      name: 'RSI Reversal Strategy',
      version: '1.0.0',
      description: 'Sub-pane RSI with BUY signals when reclaiming above oversold and SELL signals when rejecting below overbought.',
      author: 'Arohi Built-in',
      kind: 'strategy',
      pane: 'sub',
      language: 'js-esm-pine',
      entry: 'index.mjs',
      color: '#2dd4bf',
      paramsSchema: [
        { key: 'length', label: 'RSI Length', type: 'number', default: 14, min: 2, max: 100, step: 1 },
        { key: 'overbought', label: 'Overbought', type: 'number', default: 70, min: 55, max: 95, step: 1 },
        { key: 'oversold', label: 'Oversold', type: 'number', default: 30, min: 5, max: 45, step: 1 },
      ],
      defaultParams: { length: 14, overbought: 70, oversold: 30 },
      tags: ['strategy', 'rsi', 'reversal'],
    },
    code: `export function evaluate(candles, params, ta) {
  const closes = ta.src(candles, 'close');
  const length = Number(params.length ?? 14);
  const ob = Number(params.overbought ?? 70);
  const os = Number(params.oversold ?? 30);
  const rsiVals = ta.rsi(closes, length);
  const buyCross = ta.crossoverValue(rsiVals, os);
  const sellCross = ta.crossunderValue(rsiVals, ob);

  const signals = [];
  for (let i = 0; i < candles.length; i++) {
    if (buyCross[i]) {
      signals.push({
        time: candles[i].time,
        direction: 'BUY',
        price: candles[i].close,
        label: 'RSI BUY',
        reason: 'RSI reclaimed above ' + os,
      });
    } else if (sellCross[i]) {
      signals.push({
        time: candles[i].time,
        direction: 'SELL',
        price: candles[i].close,
        label: 'RSI SELL',
        reason: 'RSI rejected below ' + ob,
      });
    }
  }

  return {
    series: [
      {
        id: 'rsi_strat',
        name: 'RSI(' + length + ')',
        seriesType: 'line',
        color: '#2dd4bf',
        lineWidth: 2,
        data: candles.map((c, i) => ({ time: c.time, value: rsiVals[i] })),
      },
    ],
    referenceLines: [
      { price: ob, color: 'rgba(239, 68, 68, 0.55)', label: 'OB ' + ob, style: 'dashed' },
      { price: os, color: 'rgba(16, 185, 129, 0.55)', label: 'OS ' + os, style: 'dashed' },
    ],
    signals,
  };
}
`,
  },
];

export class IndicatorManager {
  constructor() {
    ensureDirs();
    this.seedBuiltInOnce();
  }

  private seedBuiltInOnce(): void {
    if (fs.existsSync(SEEDED_MARKER)) return;
    const existingDirs = fs
      .readdirSync(INDICATORS_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.'));

    if (existingDirs.length === 0) {
      for (const item of STARTER_INDICATORS) {
        this.writeFilesSync(item.slug, item.manifest, item.code, false);
      }
    }
    fs.writeFileSync(SEEDED_MARKER, new Date().toISOString(), 'utf8');
  }

  private writeFilesSync(slug: string, manifest: IndicatorManifest, code: string, overwrite: boolean): IndicatorInfo {
    const clean = assertSafeSlug(slug);
    const dir = resolveConfined(INDICATORS_DIR, clean);
    if (!overwrite && fs.existsSync(dir)) {
      throw new Error(`Indicator "${clean}" already exists.`);
    }
    fs.mkdirSync(dir, { recursive: true });
    const manifestPath = resolveConfined(dir, 'indicator.yaml');
    const entryPath = resolveConfined(dir, manifest.entry || 'index.mjs');

    const yamlText = yaml.dump(manifest, { lineWidth: 100 });
    fs.writeFileSync(manifestPath, yamlText, 'utf8');
    fs.writeFileSync(entryPath, code, 'utf8');
    return this.getIndicator(clean)!;
  }

  private backupExisting(slug: string): void {
    const clean = assertSafeSlug(slug);
    const dir = resolveConfined(INDICATORS_DIR, clean);
    if (!fs.existsSync(dir)) return;
    const stamp = Date.now();
    const manifestPath = path.join(dir, 'indicator.yaml');
    if (fs.existsSync(manifestPath)) {
      fs.copyFileSync(manifestPath, path.join(BACKUPS_DIR, `${clean}_${stamp}.yaml`));
    }
    const entryPath = path.join(dir, 'index.mjs');
    if (fs.existsSync(entryPath)) {
      fs.copyFileSync(entryPath, path.join(BACKUPS_DIR, `${clean}_${stamp}.mjs`));
    }
  }

  public listIndicators(): IndicatorInfo[] {
    ensureDirs();
    const dirs = fs
      .readdirSync(INDICATORS_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.'));

    const items: IndicatorInfo[] = [];
    for (const d of dirs) {
      const info = this.readIndicatorDir(d.name);
      if (info) items.push(info);
    }
    return items.sort((a, b) => a.manifest.name.localeCompare(b.manifest.name));
  }

  private readIndicatorDir(slug: string): IndicatorInfo | null {
    try {
      const clean = assertSafeSlug(slug);
      const dir = resolveConfined(INDICATORS_DIR, clean);
      const manifestPath = resolveConfined(dir, 'indicator.yaml');
      if (!fs.existsSync(manifestPath)) return null;
      const rawYaml = fs.readFileSync(manifestPath, 'utf8');
      const parsed = (yaml.load(rawYaml) || {}) as Partial<IndicatorManifest>;
      const manifest = normalizeManifest(parsed, clean);
      const entryPath = resolveConfined(dir, manifest.entry || 'index.mjs');
      if (!fs.existsSync(entryPath)) return null;
      const code = fs.readFileSync(entryPath, 'utf8');
      const stat = fs.statSync(entryPath);
      return {
        slug: clean,
        manifest,
        code,
        filePath: path.relative(process.cwd(), entryPath),
        updatedAt: stat.mtime.toISOString(),
      };
    } catch (err) {
      writeLog('system', 'WARN', `Failed reading indicator ${slug}`, { error: (err as Error).message });
      return null;
    }
  }

  public getIndicator(slug: string): IndicatorInfo | null {
    const clean = assertSafeSlug(slug);
    return this.readIndicatorDir(clean);
  }

  public async dryRunValidate(
    entryPath: string,
    manifest: IndicatorManifest,
    paramsOverride?: Record<string, number | string | boolean>
  ): Promise<void> {
    const sample = buildSampleCandles(80);
    const mergedParams = { ...manifest.defaultParams, ...(paramsOverride || {}) };
    await this.executeModuleFile(entryPath, 'dry-run', manifest, sample, mergedParams);
  }

  public async createIndicator(input: {
    slug: string;
    name: string;
    description?: string;
    kind?: IndicatorKind;
    pane?: IndicatorPane;
    color?: string;
    author?: string;
    paramsSchema?: IndicatorParamSchema[];
    defaultParams?: Record<string, number | string | boolean>;
    tags?: string[];
    code: string;
  }): Promise<IndicatorInfo> {
    ensureDirs();
    const slug = assertSafeSlug(input.slug);
    if (this.getIndicator(slug)) {
      throw new Error(`Indicator "${slug}" already exists.`);
    }
    scanCodeSecurity(input.code);

    const manifest = normalizeManifest(
      {
        name: input.name,
        version: '1.0.0',
        description: input.description || '',
        author: input.author || 'System Assistant / User',
        kind: input.kind || 'indicator',
        pane: input.pane || 'main',
        language: 'js-esm-pine',
        entry: 'index.mjs',
        color: input.color || '#00f0ff',
        paramsSchema: input.paramsSchema || [],
        defaultParams: input.defaultParams || {},
        tags: input.tags || [],
      },
      slug
    );

    const created = this.writeFilesSync(slug, manifest, input.code, false);
    const entryPath = resolveConfined(INDICATORS_DIR, slug, manifest.entry);
    try {
      await this.dryRunValidate(entryPath, manifest);
      return created;
    } catch (err) {
      fs.rmSync(resolveConfined(INDICATORS_DIR, slug), { recursive: true, force: true });
      throw new Error(`Indicator validation failed: ${(err as Error).message}`);
    }
  }

  public async updateIndicator(
    slug: string,
    patch: {
      name?: string;
      description?: string;
      kind?: IndicatorKind;
      pane?: IndicatorPane;
      color?: string;
      paramsSchema?: IndicatorParamSchema[];
      defaultParams?: Record<string, number | string | boolean>;
      code?: string;
    }
  ): Promise<IndicatorInfo> {
    const existing = this.getIndicator(slug);
    if (!existing) {
      throw new Error(`Indicator "${slug}" not found.`);
    }
    const nextCode = patch.code !== undefined ? patch.code : existing.code;
    scanCodeSecurity(nextCode);

    const nextManifest = normalizeManifest(
      {
        ...existing.manifest,
        name: patch.name ?? existing.manifest.name,
        description: patch.description ?? existing.manifest.description,
        kind: patch.kind ?? existing.manifest.kind,
        pane: patch.pane ?? existing.manifest.pane,
        color: patch.color ?? existing.manifest.color,
        paramsSchema: patch.paramsSchema ?? existing.manifest.paramsSchema,
        defaultParams: patch.defaultParams
          ? { ...existing.manifest.defaultParams, ...patch.defaultParams }
          : existing.manifest.defaultParams,
      },
      existing.slug
    );

    this.backupExisting(existing.slug);
    try {
      const updated = this.writeFilesSync(existing.slug, nextManifest, nextCode, true);
      const entryPath = resolveConfined(INDICATORS_DIR, existing.slug, nextManifest.entry);
      await this.dryRunValidate(entryPath, nextManifest);
      return updated;
    } catch (err) {
      // Rollback to previous version on broken edit
      this.writeFilesSync(existing.slug, existing.manifest, existing.code, true);
      throw new Error(`Indicator update failed validation (rolled back): ${(err as Error).message}`);
    }
  }

  public deleteIndicator(slug: string): void {
    const clean = assertSafeSlug(slug);
    const dir = resolveConfined(INDICATORS_DIR, clean);
    if (!fs.existsSync(dir)) {
      throw new Error(`Indicator "${clean}" not found.`);
    }
    this.backupExisting(clean);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  private async executeModuleFile(
    entryPath: string,
    activeId: string,
    manifest: IndicatorManifest,
    candles: Candle[],
    params: Record<string, number | string | boolean>
  ): Promise<EvaluatedIndicatorResult> {
    const modUrl = `${pathToFileURL(entryPath).href}?t=${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const mod = (await import(modUrl)) as {
      evaluate?: (
        candles: Candle[],
        params: Record<string, number | string | boolean>,
        taLib: typeof ta
      ) => Promise<RawEvalOutput> | RawEvalOutput;
    };

    if (typeof mod.evaluate !== 'function') {
      throw new Error(`Indicator "${manifest.name}" must export function evaluate(candles, params, ta)`);
    }

    const rawOut = await withTimeout(
      Promise.resolve(mod.evaluate(candles, params, ta)),
      EVAL_TIMEOUT_MS,
      manifest.name
    );

    const series: IndicatorSeriesOutput[] = Array.isArray(rawOut?.series)
      ? rawOut.series.map((s, idx) => ({
          id: String(s.id || `series_${idx}`),
          name: String(s.name || `${manifest.name} #${idx + 1}`),
          seriesType: s.seriesType === 'histogram' ? 'histogram' : 'line',
          color: String(s.color || manifest.color || '#00f0ff'),
          lineWidth: s.lineWidth || 2,
          lineStyle: s.lineStyle || 'solid',
          data: (Array.isArray(s.data) ? s.data : [])
            .filter((pt) => pt && typeof pt.time === 'number' && typeof pt.value === 'number' && Number.isFinite(pt.value))
            .map((pt) => ({
              time: pt.time,
              value: Number(pt.value),
              color: pt.color,
            })),
        }))
      : [];

    const signals: IndicatorSignal[] = Array.isArray(rawOut?.signals)
      ? rawOut.signals
          .filter((sg) => sg && typeof sg.time === 'number' && (sg.direction === 'BUY' || sg.direction === 'SELL'))
          .map((sg) => ({
            time: sg.time,
            direction: sg.direction,
            price: typeof sg.price === 'number' ? sg.price : undefined,
            label: String(sg.label || sg.direction),
            reason: sg.reason ? String(sg.reason) : undefined,
          }))
      : [];

    const buySignals = signals.filter((s) => s.direction === 'BUY').length;
    const sellSignals = signals.filter((s) => s.direction === 'SELL').length;

    return {
      activeId,
      slug: manifest.name,
      name: manifest.name,
      kind: manifest.kind,
      pane: manifest.pane,
      enabled: true,
      series,
      signals,
      referenceLines: Array.isArray(rawOut?.referenceLines) ? rawOut.referenceLines : undefined,
      stats: {
        buySignals,
        sellSignals,
        lastSignal: signals.length > 0 ? signals[signals.length - 1] : null,
      },
    };
  }

  public async evaluateActiveList(
    activeItems: ActiveChartIndicator[],
    candles: Candle[]
  ): Promise<EvaluatedIndicatorResult[]> {
    const results: EvaluatedIndicatorResult[] = [];
    for (const item of activeItems) {
      if (!item.enabled) continue;
      const info = this.getIndicator(item.slug);
      if (!info) {
        results.push({
          activeId: item.id,
          slug: item.slug,
          name: item.name,
          kind: item.kind,
          pane: item.pane,
          enabled: item.enabled,
          series: [],
          signals: [],
          error: `Indicator "${item.slug}" missing from library.`,
        });
        continue;
      }

      const entryPath = resolveConfined(INDICATORS_DIR, info.slug, info.manifest.entry);
      const mergedParams = { ...info.manifest.defaultParams, ...item.params };
      try {
        const res = await this.executeModuleFile(entryPath, item.id, info.manifest, candles, mergedParams);
        res.slug = info.slug;
        res.name = item.name || info.manifest.name;
        res.pane = item.pane || info.manifest.pane;
        res.kind = item.kind || info.manifest.kind;
        results.push(res);
      } catch (err) {
        results.push({
          activeId: item.id,
          slug: info.slug,
          name: item.name || info.manifest.name,
          kind: item.kind,
          pane: item.pane,
          enabled: item.enabled,
          series: [],
          signals: [],
          error: (err as Error).message,
        });
      }
    }
    return results;
  }
}

export const indicatorManager = new IndicatorManager();
