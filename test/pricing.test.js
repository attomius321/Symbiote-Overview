import test from 'node:test';
import assert from 'node:assert/strict';
import { baseModelId, costOf, priceKey, ratesFor, tokensFromUsage } from '../src/pricing.js';

test('cost matches Claude Code’s own count for a real Opus 5.5 reply', () => {
  // From a session log: cost-state said $0.196561 for these tokens (1-hour cache writes).
  const t = [4, 450, 0, 22372, 42845, 0];
  assert.equal(costOf('claude-opus-5-5', t).toFixed(6), '0.196561');
});

test('usage line to token array, with the 5-minute / 1-hour split', () => {
  const u = {
    input_tokens: 2,
    output_tokens: 91,
    cache_read_input_tokens: 11370,
    cache_creation_input_tokens: 20105,
    cache_creation: { ephemeral_1h_input_tokens: 20105, ephemeral_5m_input_tokens: 0 },
    server_tool_use: { web_search_requests: 3 },
  };
  assert.deepEqual(tokensFromUsage(u), [2, 91, 0, 20105, 11370, 3]);
  // Older logs without the split count as 5-minute writes.
  assert.deepEqual(tokensFromUsage({ input_tokens: 1, cache_creation_input_tokens: 10 }), [1, 0, 10, 0, 0, 0]);
});

test('cache writes default to 1.25x and 2x input', () => {
  const r = ratesFor('claude-sonnet-4-6');
  assert.equal(r.cacheWrite5m, 3.75);
  assert.equal(r.cacheWrite1h, 6);
  assert.equal(r.cacheRead, 0.3);
});

test('fast mode and long prompts get their own price key', () => {
  assert.equal(priceKey('claude-opus-5-5', { speed: 'fast' }), 'claude-opus-5-5@fast');
  assert.equal(ratesFor('claude-opus-5-5@fast').input, 8);
  assert.equal(priceKey('claude-haiku-5-5', { input_tokens: 5, cache_read_input_tokens: 150_000 }), 'claude-haiku-5-5@long');
  assert.equal(priceKey('claude-haiku-5-5', { input_tokens: 5 }), 'claude-haiku-5-5');
  assert.equal(ratesFor('claude-haiku-5-5@long').output, 2.5);
});

test('dated ids map to the base model; unknown models have no price', () => {
  assert.equal(baseModelId('claude-sonnet-4-5-20250929'), 'claude-sonnet-4-5');
  assert.equal(costOf('some-other-model', [1, 1, 0, 0, 0, 0]), null);
});

test('web searches cost $10 per 1,000', () => {
  assert.equal(costOf('claude-opus-5-5', [0, 0, 0, 0, 0, 100]), 1);
});
