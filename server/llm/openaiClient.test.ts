import test from 'node:test';
import assert from 'node:assert/strict';
import { callOpenAIJsonContent, parseOpenAIJsonContent, resolveEmbeddingUrl, setOpenAIClientTestOverrides } from './openaiClient.ts';

test('JSON content parser extracts the JSON object before a trailing SSE done marker', () => {
  assert.deepEqual(parseOpenAIJsonContent('{"action":"HOLD"}data: [DONE]'), { action: 'HOLD' });
});

test('JSON content parser ignores model reasoning and markdown fences around JSON', () => {
  const parsed = parseOpenAIJsonContent<{ action: string; nested: { reason: string } }>(
    '<thinking>internal notes with { braces }</thinking>\n```json\n{"action":"HOLD","nested":{"reason":"safe"}}\n```\n'
  );
  assert.deepEqual(parsed, { action: 'HOLD', nested: { reason: 'safe' } });
});

test('JSON content parser rejects missing or incomplete objects', () => {
  assert.throws(() => parseOpenAIJsonContent('No JSON here'), /did not contain a JSON object/);
  assert.throws(() => parseOpenAIJsonContent('{"action":"HOLD"'), /incomplete JSON object/);
});

test('JSON helper retries once when the model reply is not valid JSON', async (t) => {
  let calls = 0;
  const restore = setOpenAIClientTestOverrides({
    isConfigured: () => true,
    chat: async () => {
      calls += 1;
      return {
        content: calls === 1 ? 'I think the market is bearish.' : '{"action":"HOLD"}',
        toolCalls: [], rawModel: 'mock-worker-model',
      };
    },
  });
  t.after(restore);
  const parsed = await callOpenAIJsonContent<{ action: string }>('workers', [{ role: 'user', content: 'decide' }]);
  assert.deepEqual(parsed, { action: 'HOLD' });
  assert.equal(calls, 2);
});

test('embedding URL resolves provider root and versioned routes', () => {
  assert.equal(resolveEmbeddingUrl('http://localhost:20128'), 'http://localhost:20128/v1/embeddings');
  assert.equal(resolveEmbeddingUrl('http://localhost:20128/v1/'), 'http://localhost:20128/v1/embeddings');
  assert.equal(resolveEmbeddingUrl('http://localhost:20128/custom/embeddings'), 'http://localhost:20128/custom/embeddings');
});
