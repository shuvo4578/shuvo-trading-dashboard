import test from 'node:test';
import assert from 'node:assert/strict';
import { getPairPriceFormat } from '../../shared/types.ts';
import {
  CapitalClient,
  formatCapitalUtc,
  getMinStopDistancePoints,
  parseCapitalUtcSec,
  roundPriceToMarketRules,
  type ResolvedMarketRules,
} from './capitalClient.ts';

test('getPairPriceFormat returns 5 decimals for FX, 3 for JPY/Silver, 2 for Gold/Crypto', () => {
  assert.deepEqual(getPairPriceFormat('GBPNZD'), { precision: 5, minMove: 0.00001 });
  assert.deepEqual(getPairPriceFormat('EURUSD'), { precision: 5, minMove: 0.00001 });
  assert.deepEqual(getPairPriceFormat('USDJPY'), { precision: 3, minMove: 0.001 });
  assert.deepEqual(getPairPriceFormat('XAGUSD'), { precision: 3, minMove: 0.001 });
  assert.deepEqual(getPairPriceFormat('XAUUSD'), { precision: 2, minMove: 0.01 });
  assert.deepEqual(getPairPriceFormat('BTCUSD'), { precision: 2, minMove: 0.01 });
});

test('formatCapitalUtc and parseCapitalUtcSec round-trip UTC timestamps cleanly', () => {
  const ts = 1796890500; // 2026-12-10T08:15:00Z
  const iso = formatCapitalUtc(ts);
  assert.equal(iso.length, 19);
  assert.equal(iso.includes('T'), true);
  assert.equal(parseCapitalUtcSec(iso), ts);
  assert.equal(parseCapitalUtcSec(`${iso}Z`), ts);
});

test('roundPriceToMarketRules snaps prices to Capital.com minStepDistance (e.g. BTCUSD 0.05)', () => {
  assert.equal(roundPriceToMarketRules(94250.13, 2, 0.05), 94250.15);
  assert.equal(roundPriceToMarketRules(94250.12, 2, 0.05), 94250.1);
  assert.equal(roundPriceToMarketRules(1.081234, 5, 0.00001), 1.08123);
  assert.equal(roundPriceToMarketRules(150.6238, 3, 0.001), 150.624);
});

test('getMinStopDistancePoints computes percentage and points thresholds accurately', () => {
  const pctRule: ResolvedMarketRules = {
    epic: 'GOLD',
    pair: 'XAUUSD',
    minDealSize: 0.01,
    minSizeIncrement: 0.01,
    minStepDistance: 0.01,
    minStopOrProfitDistance: 0.01,
    minStopOrProfitUnit: 'PERCENTAGE',
    lotSize: 1,
    currency: 'USD',
    marginFactor: 5,
    decimals: 2,
  };
  assert.ok(Math.abs(getMinStopDistancePoints(2650, pctRule) - 0.265) < 1e-6);

  const ptsRule: ResolvedMarketRules = {
    ...pctRule,
    minStepDistance: 0.05,
    minStopOrProfitDistance: 2.5,
    minStopOrProfitUnit: 'POINTS',
  };
  assert.equal(getMinStopDistancePoints(94000, ptsRule), 2.5);
});

test('throttle preserves FIFO ordering and spaces burst beyond 8 requests across >1s', async () => {
  const client = new CapitalClient();
  const order: number[] = [];
  const start = Date.now();
  await Promise.all(
    Array.from({ length: 10 }, (_, idx) =>
      client.throttle(false).then(() => {
        order.push(idx);
      })
    )
  );
  const elapsed = Date.now() - start;
  assert.deepEqual(order, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.ok(elapsed >= 1000, `Expected >1000ms FIFO spacing for 10 calls, got ${elapsed}ms`);
});

test('Capital.com endpoint wrappers map actions to the expected method and path', async (t) => {
  const client = new CapitalClient();
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  t.mock.method(client as unknown as { request: (...args: unknown[]) => Promise<unknown> }, 'request', async (...args: unknown[]) => {
    const [, method, path, body] = args;
    calls.push({ method: String(method), path: String(path), body });
    if (path === '/api/v1/session') return { accountId: 'demo-account' };
    return { dealReference: 'mock-reference', dealStatus: 'ACCEPTED', affectedDeals: [{ dealId: 'mock-deal', status: 'OPENED' }] };
  });

  await client.getServerTime('demo');
  await client.ping('demo');
  await client.getEncryptionKey('demo');
  await client.createSession('demo');
  await client.getSession('demo');
  await client.switchAccount('demo', 'demo-account');
  await client.logoutSession('demo');
  await client.getAccounts('demo');
  await client.getAccountPreferences('demo');
  await client.updateAccountPreferences('demo', { hedgingMode: true });
  await client.topUpDemoAccount(1);
  await client.getActivityHistory('demo');
  await client.getTransactionHistory('demo');
  await client.getMarketNavigation('demo');
  await client.getMarketNavigationNode('demo', 'node');
  await client.searchMarkets('demo', 'gold');
  await client.getMarketsByEpics('demo', ['XAUUSD']);
  await client.getAllMarkets('demo');
  await client.getMarketDetails('demo', 'XAUUSD');
  await client.getPricesRaw('demo', 'XAUUSD', 'MINUTE_5', 5);
  await client.getAllClientSentiments('demo', ['XAUUSD']);
  await client.getClientSentiment('demo', 'XAUUSD');
  await client.getWatchlists('demo');
  await client.createWatchlist('demo', 'apitest', ['XAUUSD']);
  await client.getWatchlist('demo', 'watchlist-id');
  await client.addEpicToWatchlist('demo', 'watchlist-id', 'XAUUSD');
  await client.removeEpicFromWatchlist('demo', 'watchlist-id', 'XAUUSD');
  await client.deleteWatchlist('demo', 'watchlist-id');
  await client.getPositions('demo');
  await client.createPosition('demo', { epic: 'XAUUSD', direction: 'BUY', size: 1 });
  await client.getDealConfirmation('demo', 'reference');
  await client.getPositionById('demo', 'deal-id');
  await client.updatePosition('demo', 'deal-id', { stopLevel: 1 });
  await client.closePosition('demo', 'deal-id');
  await client.getWorkingOrders('demo');
  await client.createWorkingOrder('demo', { epic: 'XAUUSD', direction: 'BUY', size: 1, type: 'LIMIT', level: 1 });
  await client.getWorkingOrderConfirmation('demo', 'reference');
  await client.updateWorkingOrder('demo', 'order-id', { level: 2 });
  await client.deleteWorkingOrder('demo', 'order-id');

  assert.equal(calls.length, 39);
  assert.deepEqual(calls.find((call) => call.path === '/api/v1/positions' && call.method === 'POST')?.body, {
    epic: 'GOLD', direction: 'BUY', size: 1,
  });
  assert.equal(calls.find((call) => call.path.includes('/api/v1/watchlists/watchlist-id/') && call.method === 'DELETE')?.path,
    '/api/v1/watchlists/watchlist-id/GOLD');
  assert.ok(calls.every((call) => call.path.startsWith('/api/v1/')));
});

test('getCandles returns unavailable without generating fake candles when broker credentials are absent', async () => {
  const client = new CapitalClient();
  // Live mode credentials are not configured in .env
  const res = await client.getCandles('live', 'XAUUSD', '15m', 50);
  assert.equal(res.source, 'unavailable');
  assert.equal(res.candles.length, 0);
  assert.ok(typeof res.error === 'string' && res.error.length > 0);
});

