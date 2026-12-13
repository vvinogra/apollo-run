import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CostMeter } from './budget.js';
import { BudgetExceeded } from './errors.js';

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

test('reservations: in-flight estimates count against the limit; a lone call is always admitted', () => {
  const m = new CostMeter({ run: { usd: 5 } });
  const a = m.reserve(undefined, { costUsd: 4, tokens: 10 });
  assert.throws(() => m.reserve(undefined, { costUsd: 4, tokens: 10 }), BudgetExceeded);
  const small = m.reserve(undefined, { costUsd: 0.5, tokens: 10 });
  small.release();
  const { exceeded } = m.settle(a, rec(4));
  assert.equal(exceeded, undefined);
  // Nothing in flight: an estimate larger than what is left does not block the call.
  const big = m.reserve(undefined, { costUsd: 50, tokens: 10 });
  const r = m.settle(big, rec(2));
  assert.ok(r.exceeded instanceof BudgetExceeded, 'settle reports the overrun instead of throwing');
  assert.equal(m.calls().length, 2);
  assert.throws(() => m.reserve(undefined, { costUsd: 0, tokens: 0 }), BudgetExceeded);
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
