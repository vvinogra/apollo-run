import { test } from 'node:test';
import assert from 'node:assert/strict';
import { APICallError } from 'ai';
import { backoffDelay, classifyError, sleep } from './retry.js';

const err = (statusCode: number, headers: Record<string, string> = {}) =>
  new APICallError({ message: 'x', url: 'u', requestBodyValues: {}, statusCode, responseHeaders: headers });

test('classifies transient vs permanent errors', () => {
  for (const s of [408, 429, 500, 502, 503, 529]) assert.equal(classifyError(err(s)).transient, true, String(s));
  for (const s of [400, 401, 403, 404, 422]) assert.equal(classifyError(err(s)).transient, false, String(s));
  assert.equal(classifyError(Object.assign(new Error('x'), { code: 'ECONNRESET' })).transient, true);
  assert.equal(classifyError(new TypeError('fetch failed')).transient, true);
  assert.equal(classifyError(new Error('boom')).transient, false);
  assert.equal(classifyError(err(429, { 'retry-after': '2' })).retryAfterMs, 2000);
});

test('backoff is exponential with full jitter, capped, and honours Retry-After', () => {
  const cfg = { maxAttempts: 5, baseDelayMs: 100, maxDelayMs: 1000 };
  assert.equal(backoffDelay(1, cfg, undefined, () => 0.999), 99);
  assert.equal(backoffDelay(3, cfg, undefined, () => 0.5), 200);
  assert.equal(backoffDelay(10, cfg, undefined, () => 0.5), 500);
  assert.equal(backoffDelay(1, cfg, 3000, () => 0), 3000);
});

test('sleep rejects as soon as the signal aborts', async () => {
  const ac = new AbortController();
  const p = sleep(60_000, ac.signal);
  ac.abort(new Error('stop'));
  await assert.rejects(p, /stop/);
});
