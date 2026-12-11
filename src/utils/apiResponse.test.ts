import test from 'node:test';
import assert from 'node:assert/strict';
import { readApiJson } from './apiResponse.ts';

test('readApiJson returns response body on success', async () => {
  const response = new Response(JSON.stringify({ candles: [] }), { status: 200 });
  assert.deepEqual(await readApiJson(response), { candles: [] });
});

test('readApiJson turns API error responses into useful failures', async () => {
  const response = new Response(JSON.stringify({ error: 'Unsupported timeframe: bad' }), { status: 400 });
  await assert.rejects(readApiJson(response), /Unsupported timeframe: bad/);
});
