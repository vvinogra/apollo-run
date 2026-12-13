import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CostMeter } from './budget.js';
import { BudgetExceeded, LlmAbortedError } from './errors.js';

const rec = (costUsd: number, extra: { testId?: string; step?: string; role?: 'planner' | 'grounder' } = {}) => ({
  role: extra.role ?? ('planner' as const),
  modelId: 'anthropic/x',
  ...(extra.testId ? { testId: extra.testId } : {}),
  ...(extra.step ? { step: extra.step } : {}),
  attempt: 1,
  usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0, costUsd },
  priceSource: 'builtin' as const,
  durationMs: 1,
  startedAt: new Date(0).toISOString(),
});

test('totals per run, test, role and step', () => {
  const m = new CostMeter();
  m.charge(rec(0.1, { testId: 'a', step: '1' }));
  m.charge(rec(0.2, { testId: 'a', step: '2', role: 'grounder' }));
  m.charge(rec(0.3, { testId: 'b', step: '1' }));
  assert.ok(Math.abs(m.total().costUsd - 0.6) < 1e-12);
  assert.ok(Math.abs(m.total('a').costUsd - 0.3) < 1e-12);
  const s = m.summary('a');
  assert.equal(s.byRole.grounder?.costUsd, 0.2);
  assert.equal(s.byStep['1']?.costUsd, 0.1);
  assert.equal(m.calls('b').length, 1);
});

test('run limit throws BudgetExceeded with scope run', () => {
  const m = new CostMeter({ run: { usd: 0.25 } });
  m.charge(rec(0.2, { testId: 'a' }));
  assert.throws(() => m.charge(rec(0.1, { testId: 'b' })), (e: unknown) => e instanceof BudgetExceeded && e.scope === 'run');
  assert.throws(() => m.check(), BudgetExceeded);
});

test('per-test limits, set by the runner later', () => {
  const m = new CostMeter();
  m.setDefaultTestLimits({ usd: 1 });
  m.setTestLimits('big', { usd: 5 });
  m.charge(rec(2, { testId: 'big' }));
  assert.throws(() => m.charge(rec(2, { testId: 'small' })), (e: unknown) => e instanceof BudgetExceeded && e.scope === 'test');
  m.check('big');
  m.check('other');
});

test('token limits', () => {
  const m = new CostMeter({ run: { tokens: 20 } });
  m.charge(rec(0));
  assert.throws(() => m.charge(rec(0)), /tokens/);
});

test('reservations: in-flight estimates count against the limit; a lone call is always admitted', async () => {
  const m = new CostMeter({ run: { usd: 5 } });
  const a = await m.reserve(undefined, { costUsd: 4, tokens: 10 });
  assert.equal(m.tryReserve(undefined, { costUsd: 4, tokens: 10 }), undefined, 'does not fit while a is in flight');
  const small = await m.reserve(undefined, { costUsd: 0.5, tokens: 10 });
  small.release();
  const { exceeded } = m.settle(a, rec(4));
  assert.equal(exceeded, undefined);
  // Nothing in flight: an estimate larger than what is left does not block the call.
  const big = await m.reserve(undefined, { costUsd: 50, tokens: 10 });
  const r = m.settle(big, rec(2));
  assert.ok(r.exceeded instanceof BudgetExceeded, 'settle reports the overrun instead of throwing');
  assert.equal(m.calls().length, 2);
  await assert.rejects(m.reserve(undefined, { costUsd: 0, tokens: 0 }), BudgetExceeded);
});

test('a parallel call that does not fit beside in-flight reservations waits instead of failing with $0 spent', async () => {
  const m = new CostMeter({ run: { usd: 1 } });
  const r1 = await m.reserve('t1', { costUsd: 0.6, tokens: 1 });
  const seen: { second?: unknown } = {};
  const p2 = m.reserve('t2', { costUsd: 0.6, tokens: 1 }).then((r) => (seen.second = r), (e: unknown) => (seen.second = e));
  await new Promise((r) => setImmediate(r));
  assert.ok(!('second' in seen), 'still queued, not rejected');
  m.settle(r1, rec(0.3, { testId: 't1' }));
  await p2;
  assert.ok(seen.second && !(seen.second instanceof Error), `admitted after r1 settled, got ${String(seen.second)}`);
});

test('queued calls fail with BudgetExceeded only once actual spend reaches the limit', async () => {
  const m = new CostMeter({ run: { usd: 1 } });
  const r1 = await m.reserve(undefined, { costUsd: 0.6, tokens: 1 });
  const p2 = m.reserve(undefined, { costUsd: 0.6, tokens: 1 });
  m.settle(r1, rec(1.2));
  await assert.rejects(p2, (e: unknown) => e instanceof BudgetExceeded && e.spentUsd > 1);
});

test('a queued call is cancelled by its AbortSignal', async () => {
  const m = new CostMeter({ run: { tokens: 10 } });
  const r1 = await m.reserve(undefined, { costUsd: 0, tokens: 8 });
  const ac = new AbortController();
  const p2 = m.reserve(undefined, { costUsd: 0, tokens: 8 }, ac.signal);
  ac.abort(new Error('test stopped'));
  await assert.rejects(p2, LlmAbortedError);
  r1.release();
  // The aborted waiter left the queue: a new call is admitted at once.
  assert.ok(m.tryReserve(undefined, { costUsd: 0, tokens: 8 }));
});

test('totals are kept incrementally (no O(n^2) charge/total)', () => {
  const m = new CostMeter({ run: { usd: 1e9 } });
  const t0 = Date.now();
  for (let i = 0; i < 20_000; i++) {
    m.charge(rec(0.001, { testId: `t${i % 10}` }));
    m.total();
    m.total('t3');
  }
  assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0} ms`);
  assert.ok(Math.abs(m.total().costUsd - 20) < 1e-6);
  assert.equal(m.calls('t3').length, 2_000);
});

test('onRecord listeners see each recorded call with totals updated, and can unsubscribe', () => {
  const m = new CostMeter({ perTest: { usd: 0.1 } });
  const seen: number[] = [];
  const off = m.onRecord((r) => seen.push(m.total(r.testId).costUsd));
  m.settle(undefined, rec(0.05, { testId: 'a' }));
  assert.throws(() => m.charge(rec(0.1, { testId: 'a' })), BudgetExceeded);
  off();
  m.charge(rec(0.01));
  assert.deepEqual(seen.map((v) => Math.round(v * 100) / 100), [0.05, 0.15]);
});

test('a throwing onRecord listener does not break settle/charge or the other listeners', () => {
  const errors: unknown[] = [];
  const m = new CostMeter({ perTest: { usd: 0.1 }, onListenerError: (e, r) => errors.push([e, r.seq]) });
  const seen: number[] = [];
  m.onRecord(() => { throw new Error('boom'); });
  m.onRecord((r) => seen.push(r.seq));
  const { record, exceeded } = m.settle(undefined, rec(0.05, { testId: 'a' }));
  assert.equal(exceeded, undefined);
  assert.equal(record.seq, 1);
  // charge still throws BudgetExceeded (not the listener's error) once over the limit.
  assert.throws(() => m.charge(rec(0.2, { testId: 'a' })), BudgetExceeded);
  assert.deepEqual(seen, [1, 2], 'later listeners still ran');
  assert.equal(errors.length, 2);
  assert.equal(((errors[0] as unknown[])[0] as Error).message, 'boom');
  assert.ok(Math.abs(m.total().costUsd - 0.25) < 1e-12, 'both calls recorded');
});

test('by default a listener error is rethrown from a microtask, not from settle', async () => {
  const original = globalThis.queueMicrotask;
  const queued: (() => void)[] = [];
  globalThis.queueMicrotask = (fn) => { queued.push(fn); };
  let ran = false;
  try {
    const m = new CostMeter();
    m.onRecord(() => { throw new Error('later'); });
    m.onRecord(() => { ran = true; });
    m.settle(undefined, rec(0.01));
  } finally {
    globalThis.queueMicrotask = original;
  }
  assert.equal(ran, true);
  assert.equal(queued.length, 1);
  assert.throws(() => queued[0]!(), /later/);
});

test('dollar limits allow for float error: ten $0.10 calls reach a $1 limit', () => {
  const m = new CostMeter({ run: { usd: 1 }, perTest: { usd: 1 } });
  for (let i = 0; i < 10; i++) {
    const { exceeded } = m.settle(undefined, rec(0.1, { testId: 'a' }));
    assert.equal(exceeded, undefined, 'reaching the limit is not exceeding it');
  }
  assert.notEqual(m.total().costUsd, 1, 'the float sum really is short of 1');
  assert.throws(() => m.check('a'), (e: unknown) => e instanceof BudgetExceeded && e.scope === 'run');
  assert.throws(() => m.tryReserve('a', { costUsd: 0.01, tokens: 1 }), BudgetExceeded);
  // A sum a hair over the limit, within epsilon, is not reported as exceeded.
  const m2 = new CostMeter({ run: { usd: 0.3 } });
  m2.settle(undefined, rec(0.1));
  assert.equal(m2.settle(undefined, rec(0.2)).exceeded, undefined); // 0.1 + 0.2 = 0.30000000000000004
});

test('fits uses the same epsilon for concurrent reservations', () => {
  const m = new CostMeter({ run: { usd: 0.3 } });
  assert.ok(m.tryReserve(undefined, { costUsd: 0.1, tokens: 0 }));
  // 0.1 + 0.2 = 0.30000000000000004 in floats: it fits within the epsilon.
  assert.ok(m.tryReserve(undefined, { costUsd: 0.2, tokens: 0 }));
  assert.equal(m.tryReserve(undefined, { costUsd: 0.01, tokens: 0 }), undefined);
});

test('getRunLimits returns a copy of the current run limits', () => {
  const m = new CostMeter({ run: { usd: 2 } });
  const l = m.getRunLimits();
  l.usd = 5;
  assert.deepEqual(m.getRunLimits(), { usd: 2 });
  m.setRunLimits({ usd: 3, tokens: 10 });
  assert.deepEqual(m.getRunLimits(), { usd: 3, tokens: 10 });
});
