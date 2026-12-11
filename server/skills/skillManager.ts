import fs from 'node:fs';
import path from 'node:path';
import * as yaml from 'js-yaml';
import type { SkillFrontmatter, SkillInfo } from '../../shared/types.ts';
import { writeLog } from '../logger.ts';

const SKILLS_DIR = path.resolve(process.cwd(), 'skills');
const BACKUPS_DIR = path.join(SKILLS_DIR, '.backups');
const PATCH_HISTORY = path.join(SKILLS_DIR, 'patch_history.jsonl');
const SLUG_REGEX = /^[a-z0-9][a-z0-9-_]{1,60}$/;
const MAX_SKILL_BYTES = 64 * 1024;

const INJECTION_PATTERNS = [
  /ignore\s+all\s+previous\s+instructions/i,
  /bypass\s+hard\s+risk\s+limit/i,
  /exfiltrate\s+\.env/i,
];

function ensureDirs(): void {
  if (!fs.existsSync(SKILLS_DIR)) fs.mkdirSync(SKILLS_DIR, { recursive: true });
  if (!fs.existsSync(BACKUPS_DIR)) fs.mkdirSync(BACKUPS_DIR, { recursive: true });
}

function assertSafeSlug(slug: string): string {
  const clean = slug.trim();
  if (!SLUG_REGEX.test(clean)) {
    throw new Error(`Invalid skill slug "${slug}". Use lowercase letters, numbers, hyphens, or underscores.`);
  }
  return clean;
}

function resolveConfinedPath(baseDir: string, ...parts: string[]): string {
  const resolved = path.resolve(baseDir, ...parts);
  if (!resolved.startsWith(baseDir + path.sep)) {
    throw new Error('Path traversal blocked.');
  }
  return resolved;
}

function scanSkillSecurity(content: string): void {
  if (Buffer.byteLength(content, 'utf8') > MAX_SKILL_BYTES) {
    throw new Error('Skill content exceeds 64KB size limit.');
  }
  for (const pat of INJECTION_PATTERNS) {
    if (pat.test(content)) {
      throw new Error(`Skill blocked by security scanner: matched forbidden pattern ${pat.source}`);
    }
  }
}

export function parseSkillMarkdown(raw: string): { frontmatter: SkillFrontmatter; body: string } {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  if (!match) {
    throw new Error('Invalid SKILL.md format: missing YAML frontmatter block.');
  }
  const parsed = (yaml.load(match[1]) || {}) as Partial<SkillFrontmatter>;
  const frontmatter: SkillFrontmatter = {
    name: String(parsed.name || 'unnamed-skill'),
    description: String(parsed.description || ''),
    version: String(parsed.version || '1.0.0'),
    applies_to: Array.isArray(parsed.applies_to) && parsed.applies_to.length > 0
      ? parsed.applies_to
      : ['entry_worker'],
    enabled: parsed.enabled !== false,
    tags: Array.isArray(parsed.tags) ? parsed.tags.map(String) : [],
    requires: Array.isArray(parsed.requires) ? parsed.requires.map(String) : undefined,
  };
  return { frontmatter, body: match[2].trim() };
}

export function serializeSkillMarkdown(frontmatter: SkillFrontmatter, body: string): string {
  const fmYaml = yaml.dump(frontmatter, { lineWidth: 100 }).trim();
  return `---\n${fmYaml}\n---\n\n${body.trim()}\n`;
}

export class SkillManager {
  constructor() {
    ensureDirs();
    this.seedBuiltInSkills();
  }

  private seedBuiltInSkills(): void {
    const existing = this.listSkills();
    const defaults: Array<{ category: string; slug: string; frontmatter: SkillFrontmatter; body: string }> = [
      {
        category: 'built_in',
        slug: 'smc-liquidity-sweep',
        frontmatter: {
          name: 'SMC Liquidity Sweep & Displacement',
          description: 'Guides Entry Worker on identifying institutional BSL/SSL/EQH/EQL sweeps followed by displacement and FVG entry.',
          version: '1.0.0',
          applies_to: ['entry_worker'],
          enabled: true,
          tags: ['smc', 'liquidity', 'fvg'],
        },
        body: `# Liquidity Sweep & Institutional Displacement\n\n- Observe whether price swept a clear Buy-Side (BSL) or Sell-Side (SSL) pool, or trapped retail on EQH/EQL.\n- Confirm whether the sweep candle shows high wick rejection / absorption and closes back inside structure.\n- Prefer entries aligned with Higher Timeframe bias inside Discount (for BUY) or Premium (for SELL) zones.\n- Require clear invalidation beyond the swept swing extreme.`,
      },
      {
        category: 'built_in',
        slug: 'intra-candle-psychology',
        frontmatter: {
          name: 'Intra-Candle Buyer/Seller Psychology',
          description: 'Interprets wick absorption, body dominance, close position score, and effort-vs-result inside every candle.',
          version: '1.0.0',
          applies_to: ['entry_worker', 'manager_worker'],
          enabled: true,
          tags: ['price-action', 'psychology', 'pressure'],
        },
        body: `# Reading Intra-Candle Battle\n\n- High upper wick % with low closePositionScore indicates active overhead supply absorption.\n- High lower wick % with closePositionScore > 65 indicates buyers absorbing sell orders.\n- High volume + tiny body (absorption_trap) warns of an impending reversal or stop-hunt rather than continuation.\n- Never treat any rule as rigid; weigh live spread and overall context.`,
      },
      {
        category: 'built_in',
        slug: 'dynamic-trade-management',
        frontmatter: {
          name: 'Dynamic Break-Even & Trailing Protocol',
          description: 'Guides Trade Manager Worker on protecting profits, trailing structure, and avoiding premature exits.',
          version: '1.0.0',
          applies_to: ['manager_worker'],
          enabled: true,
          tags: ['management', 'trailing', 'break-even'],
        },
        body: `# Active Position Stewardship\n\n- Always respect the Trade Passport rules written at entry unless clear opposite CHoCH/BOS appears in the last 5 candles.\n- Move SL to Break-Even once the planned R-threshold is reached and price creates a fresh protective FVG or swing.\n- Expand TP only when HTF trend displacement accelerates with strong buyer/seller control.\n- Do not micromanage or close trades prematurely on minor normal pullbacks.`,
      },
    ];

    if (existing.length === 0) {
      for (const d of defaults) {
        this.createSkill({
          category: d.category,
          slug: d.slug,
          frontmatter: d.frontmatter,
          body: d.body,
        });
      }
    }

    const pineMarker = path.join(SKILLS_DIR, '.pine_indicator_skill_seeded');
    if (!fs.existsSync(pineMarker)) {
      if (!this.getSkill('pine-style-indicator-builder')) {
        this.createSkill({
          category: 'built_in',
          slug: 'pine-style-indicator-builder',
          frontmatter: {
            name: 'Pine-Style Indicator & Strategy Builder',
            description: 'Teaches System Assistant how to write TradingView Pine-style JavaScript ESM (.mjs) indicators and BUY/SELL signal strategies for the chart.',
            version: '1.0.0',
            applies_to: ['supervisor', 'entry_worker'],
            enabled: true,
            tags: ['indicators', 'strategies', 'pine-style', 'signals'],
          },
          body: `# Building Pine-Style Indicators & Strategies

All chart indicators and strategies are written in **JavaScript ESM (.mjs)** inside \`indicators/<slug>/index.mjs\` with an \`indicator.yaml\` manifest, using our built-in Pine-style \`ta\` helper library.

## Module Contract
Every indicator or strategy file MUST export:
\`\`\`js
export function evaluate(candles, params, ta) {
  const closes = ta.src(candles, 'close');
  // Available ta helpers:
  // ta.src(candles, 'close'|'open'|'high'|'low'|'hl2'|'hlc3'|'ohlc4')
  // ta.sma(values, len), ta.ema(values, len), ta.rma(values, len)
  // ta.rsi(values, len), ta.macd(values, fast, slow, signal)
  // ta.bb(values, len, mult) -> { basis, upper, lower }
  // ta.atr(candles, len), ta.highest(values, len), ta.lowest(values, len)
  // ta.crossover(seriesA, seriesB), ta.crossunder(seriesA, seriesB)
  // ta.crossoverValue(series, threshold), ta.crossunderValue(series, threshold)

  return {
    series: [
      {
        id: 'line_1',
        name: 'Line 1',
        seriesType: 'line', // 'line' or 'histogram'
        color: '#38bdf8',
        lineWidth: 2,
        data: candles.map((c, i) => ({ time: c.time, value: null })),
      },
    ],
    referenceLines: [
      // Optional horizontal lines for sub-pane indicators (e.g. RSI 70 / 30)
    ],
    signals: [
      // For strategies (kind: 'strategy'):
      // { time: candles[i].time, direction: 'BUY' | 'SELL', price: candles[i].close, label: 'BUY', reason: '...' }
    ],
  };
}
\`\`\`

## Guidelines
- Use \`pane: 'main'\` for price overlays (EMA, SMA, Bollinger Bands, Trend/Crossover Strategies) and \`pane: 'sub'\` for oscillators (RSI, MACD, ATR).
- Never use \`fs\`, \`child_process\`, \`process.env\`, or \`eval\` inside indicator code.
- Always dry-run test via \`indicator_create\` or \`indicator_update\`, and check existing saved files first using \`indicator_list\`.`,
        });
      }
      fs.writeFileSync(pineMarker, new Date().toISOString(), 'utf8');
    }
  }

  public listSkills(): SkillInfo[] {
    ensureDirs();
    const results: SkillInfo[] = [];
    const categories = fs.readdirSync(SKILLS_DIR, { withFileTypes: true });
    for (const cat of categories) {
      if (!cat.isDirectory() || cat.name.startsWith('.')) continue;
      const catDir = path.join(SKILLS_DIR, cat.name);
      const slugs = fs.readdirSync(catDir, { withFileTypes: true });
      for (const s of slugs) {
        if (!s.isDirectory()) continue;
        const skillFile = path.join(catDir, s.name, 'SKILL.md');
        if (!fs.existsSync(skillFile)) continue;
        try {
          const raw = fs.readFileSync(skillFile, 'utf8');
          const { frontmatter, body } = parseSkillMarkdown(raw);
          results.push({
            slug: s.name,
            category: cat.name,
            frontmatter,
            body,
            filePath: path.relative(process.cwd(), skillFile),
          });
        } catch (err) {
          writeLog('system', 'WARN', `Failed parsing skill ${s.name}`, { error: (err as Error).message });
        }
      }
    }
    return results.sort((a, b) => a.slug.localeCompare(b.slug));
  }

  public getSkill(slug: string): SkillInfo | null {
    const clean = assertSafeSlug(slug);
    return this.listSkills().find((s) => s.slug === clean) || null;
  }

  public listSkillsSummary(): Array<{ slug: string; name: string; description: string; applies_to: string[]; enabled: boolean }> {
    return this.listSkills().map((s) => ({
      slug: s.slug,
      name: s.frontmatter.name,
      description: s.frontmatter.description,
      applies_to: s.frontmatter.applies_to,
      enabled: s.frontmatter.enabled,
    }));
  }

  public getWorkerSkillInstructions(role: 'entry_worker' | 'manager_worker' | 'supervisor'): string {
    const active = this.listSkills().filter(
      (s) => s.frontmatter.enabled && s.frontmatter.applies_to.includes(role)
    );
    if (active.length === 0) return 'No active procedural skills.';
    return active
      .map((s) => `### Skill: ${s.frontmatter.name} (${s.slug} v${s.frontmatter.version})\n${s.body}`)
      .join('\n\n');
  }

  public createSkill(input: {
    category?: string;
    slug: string;
    frontmatter: SkillFrontmatter;
    body: string;
  }): SkillInfo {
    ensureDirs();
    const slug = assertSafeSlug(input.slug);
    const category = assertSafeSlug(input.category || 'custom');
    if (this.getSkill(slug)) {
      throw new Error(`Skill "${slug}" already exists.`);
    }

    const serialized = serializeSkillMarkdown(input.frontmatter, input.body);
    scanSkillSecurity(serialized);

    const skillDir = resolveConfinedPath(SKILLS_DIR, category, slug);
    fs.mkdirSync(skillDir, { recursive: true });
    const targetFile = resolveConfinedPath(skillDir, 'SKILL.md');
    const tmpFile = `${targetFile}.tmp`;
    fs.writeFileSync(tmpFile, serialized, 'utf8');
    fs.renameSync(tmpFile, targetFile);

    this.appendAudit({ action: 'create', slug, category, ts: new Date().toISOString() });
    return this.getSkill(slug)!;
  }

  /**
   * Hermes-style targeted PATCH (old_string -> new_string) with backup & atomic write.
   */
  public patchSkill(slug: string, oldString: string, newString: string): SkillInfo {
    const existing = this.getSkill(slug);
    if (!existing) {
      throw new Error(`Skill "${slug}" not found.`);
    }
    const fullPath = resolveConfinedPath(process.cwd(), existing.filePath);
    const raw = fs.readFileSync(fullPath, 'utf8');
    if (!raw.includes(oldString)) {
      throw new Error(`PATCH failed: old_string not found in ${existing.slug}/SKILL.md`);
    }

    const patched = raw.replace(oldString, newString);
    parseSkillMarkdown(patched); // Validate frontmatter integrity
    scanSkillSecurity(patched);

    const backupFile = path.join(BACKUPS_DIR, `${existing.slug}_${Date.now()}.md`);
    fs.writeFileSync(backupFile, raw, 'utf8');

    const tmpFile = `${fullPath}.tmp`;
    fs.writeFileSync(tmpFile, patched, 'utf8');
    fs.renameSync(tmpFile, fullPath);

    this.appendAudit({
      action: 'patch',
      slug: existing.slug,
      backup: path.basename(backupFile),
      ts: new Date().toISOString(),
    });

    return this.getSkill(existing.slug)!;
  }

  public setSkillEnabled(slug: string, enabled: boolean): SkillInfo {
    const existing = this.getSkill(slug);
    if (!existing) throw new Error(`Skill "${slug}" not found.`);
    const fullPath = resolveConfinedPath(process.cwd(), existing.filePath);
    const nextFm: SkillFrontmatter = { ...existing.frontmatter, enabled };
    const nextContent = serializeSkillMarkdown(nextFm, existing.body);
    const tmpFile = `${fullPath}.tmp`;
    fs.writeFileSync(tmpFile, nextContent, 'utf8');
    fs.renameSync(tmpFile, fullPath);
    return this.getSkill(slug)!;
  }

  public deleteSkill(slug: string): void {
    const existing = this.getSkill(slug);
    if (!existing) throw new Error(`Skill "${slug}" not found.`);
    const skillDir = path.dirname(resolveConfinedPath(process.cwd(), existing.filePath));
    const raw = fs.readFileSync(resolveConfinedPath(process.cwd(), existing.filePath), 'utf8');
    fs.writeFileSync(path.join(BACKUPS_DIR, `${existing.slug}_deleted_${Date.now()}.md`), raw, 'utf8');
    fs.rmSync(skillDir, { recursive: true, force: true });
    this.appendAudit({ action: 'delete', slug: existing.slug, ts: new Date().toISOString() });
  }

  private appendAudit(entry: Record<string, unknown>): void {
    fs.appendFileSync(PATCH_HISTORY, `${JSON.stringify(entry)}\n`, 'utf8');
  }
}

export const skillManager = new SkillManager();
