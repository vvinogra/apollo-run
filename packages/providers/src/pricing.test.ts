import { test } from 'node:test';
import assert from 'node:assert/strict';
import { costOf, lookupPrice } from './pricing.js';

test('built-in, override, free and unknown prices', () => {
  assert.equal(lookupPrice('anthropic/claude-opus-5-5', 'anthropic').price?.input, 4);
  assert.equal(lookupPrice('anthropic/claude-opus-5-5', 'anthropic', { 'anthropic/claude-opus-5-5': { input: 1, output: 1 } }).source, 'override');
  assert.equal(lookupPrice('ollama/llama3', 'ollama').source, 'free');
  assert.equal(lookupPrice('openai-compatible/whatever', 'openai-compatible').source, 'unknown');
});

test('gateway ids map to the underlying model price', () => {
  assert.equal(lookupPrice('amazon-bedrock/us.anthropic.claude-sonnet-5-5-v1:0', 'amazon-bedrock').price?.output, 10);
  assert.equal(lookupPrice('openrouter/openai/gpt-5', 'openai-compatible').price?.input, 1.25);
  assert.equal(lookupPrice('google-vertex/claude-haiku-4-5@20251001', 'google-vertex').price?.input, 1);
});

test('cost splits plain input, cache reads, cache writes and output', () => {
  const price = { input: 10, output: 20, cachedInput: 1, cacheWrite: 12.5 };
  const usd = costOf({ inputTokens: 1_000_000, cachedInputTokens: 200_000, cacheWriteTokens: 100_000, outputTokens: 50_000 }, price);
  // 700k*10 + 200k*1 + 100k*12.5 + 50k*20 = 7 + 0.2 + 1.25 + 1 = 9.45
  assert.ok(Math.abs(usd - 9.45) < 1e-9);
  assert.equal(costOf({ inputTokens: 5, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 5 }, undefined), 0);
});
