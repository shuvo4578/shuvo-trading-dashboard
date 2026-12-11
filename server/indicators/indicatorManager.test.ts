import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  addChartIndicator,
  initDatabases,
  listChartIndicators,
  removeChartIndicator,
  removeChartIndicatorsBySlug,
} from '../db.ts';
import { executeApprovedAction } from '../agents/systemAssistant.ts';
import { skillManager } from '../skills/skillManager.ts';
import { buildSampleCandles, indicatorManager } from './indicatorManager.ts';

initDatabases();

test('built-in starter indicators & pine-style skill are seeded', () => {
  const list = indicatorManager.listIndicators();
  const slugs = list.map((i) => i.slug);
  for (const expected of [
    'ema-ribbon',
    'bollinger-bands',
    'rsi-oscillator',
    'macd-momentum',
    'ema-crossover-strategy',
    'rsi-sweep-strategy',
  ]) {
    assert.ok(slugs.includes(expected), `Missing starter indicator: ${expected}`);
  }
  assert.ok(fs.existsSync(path.resolve(process.cwd(), 'indicators', '.seeded')));

  const skill = skillManager.getSkill('pine-style-indicator-builder');
  assert.ok(skill !== null, 'pine-style-indicator-builder skill should exist');
  assert.ok(skill.frontmatter.applies_to.includes('supervisor'));
});

test('starter strategy evaluation emits series and BUY/SELL signals', async () => {
  const candles = buildSampleCandles(120);
  const tmpActive = addChartIndicator({
    slug: 'ema-crossover-strategy',
    name: 'EMA Crossover Strategy',
    kind: 'strategy',
    pane: 'main',
    params: { fastLength: 5, slowLength: 14 },
  });

  try {
    const results = await indicatorManager.evaluateActiveList([tmpActive], candles);
    assert.equal(results.length, 1);
    assert.equal(results[0].error, undefined);
    assert.equal(results[0].series.length, 2);
    assert.ok(results[0].signals.length > 0, 'Expected BUY/SELL signals on oscillating sample candles');
    assert.ok(results[0].signals.some((s) => s.direction === 'BUY'));
    assert.ok(results[0].signals.some((s) => s.direction === 'SELL'));
  } finally {
    removeChartIndicator(tmpActive.id);
  }
});

test('indicatorManager validates code security and creates, updates, and deletes custom strategies cleanly', async () => {
  const testSlug = `test-unit-strat-${Date.now()}`;

  // Reject unsafe code
  await assert.rejects(
    indicatorManager.createIndicator({
      slug: `${testSlug}-bad`,
      name: 'Bad Indicator',
      kind: 'indicator',
      pane: 'main',
      code: 'export function evaluate() { console.log(process.env); return { series: [] }; }',
    }),
    /security scanner/i
  );

  // Create valid strategy
  const created = await indicatorManager.createIndicator({
    slug: testSlug,
    name: 'Test Unit Strategy',
    description: 'Unit test SMA cross',
    kind: 'strategy',
    pane: 'main',
    defaultParams: { len: 10 },
    code: `export function evaluate(candles, params, ta) {
      const closes = ta.src(candles, 'close');
      const line = ta.sma(closes, Number(params.len || 10));
      return {
        series: [{ id: 'sma', name: 'SMA', seriesType: 'line', color: '#00f0ff', data: candles.map((c, i) => ({ time: c.time, value: line[i] })) }],
        signals: []
      };
    }`,
  });
  assert.equal(created.slug, testSlug);

  // Update strategy with invalid code should roll back cleanly
  await assert.rejects(
    indicatorManager.updateIndicator(testSlug, {
      code: 'export function notEvaluate() {}',
    }),
    /rolled back/i
  );

  // Valid update succeeds
  const updated = await indicatorManager.updateIndicator(testSlug, {
    name: 'Test Unit Strategy v2',
    defaultParams: { len: 15 },
  });
  assert.equal(updated.manifest.name, 'Test Unit Strategy v2');
  assert.equal(updated.manifest.defaultParams.len, 15);

  // Delete removes folder cleanly
  indicatorManager.deleteIndicator(testSlug);
  assert.equal(indicatorManager.getIndicator(testSlug), null);
});

test('System Assistant approval actions create, manage on chart, and delete indicators cleanly', async () => {
  const testSlug = `test-assistant-ind-${Date.now()}`;
  const createRes = await executeApprovedAction({
    id: 'apr_test_1',
    toolName: 'indicator_create',
    title: 'Create test indicator',
    summary: 'test',
    preview: '',
    status: 'pending',
    args: {
      slug: testSlug,
      name: 'Assistant Test RSI',
      kind: 'indicator',
      pane: 'sub',
      addToChart: true,
      code: `export function evaluate(candles, params, ta) {
        const vals = ta.rsi(ta.src(candles, 'close'), 14);
        return { series: [{ id: 'r', name: 'RSI', seriesType: 'line', color: '#c084fc', data: candles.map((c, i) => ({ time: c.time, value: vals[i] })) }], signals: [] };
      }`,
    },
  });

  assert.equal(createRes.status, 'executed');
  const activeBefore = listChartIndicators().filter((c) => c.slug === testSlug);
  assert.equal(activeBefore.length, 1);

  const deleteRes = await executeApprovedAction({
    id: 'apr_test_2',
    toolName: 'indicator_delete',
    title: 'Delete test indicator',
    summary: 'test',
    preview: '',
    status: 'pending',
    args: { slug: testSlug },
  });

  assert.equal(deleteRes.status, 'executed');
  assert.equal(indicatorManager.getIndicator(testSlug), null);
  assert.equal(listChartIndicators().filter((c) => c.slug === testSlug).length, 0);
  removeChartIndicatorsBySlug(testSlug);
});
