import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BudgetConfigError,
  DEFAULT_BUDGETS,
  RunBudget,
  RunBudgetExhaustedError,
  TestAbortedError,
  resolveTestBudget,
  systemClock,
  type Clock,
} from './budget.js';

/** Deterministic clock: timers fire only on `advance`. */
class FakeClock implements Clock {
  t = 0;
  private nextId = 1;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();
  now(): number { return this.t; }
  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.timers.set(id, { at: this.t + ms, fn });
    return id;
  }
  clearTimeout(handle: unknown): void { this.timers.delete(handle as number); }
  get pending(): number { return this.timers.size; }
  advance(ms: number): void {
    this.t += ms;
    for (const [id, tm] of [...this.timers].sort((a, b) => a[1].at - b[1].at)) {
      if (tm.at > this.t) break;
      this.timers.delete(id);
      tm.fn();
    }
  }
}

const call = (costUsd: number, testId?: string) => ({
  role: 'planner' as const,
  modelId: 'anthropic/x',
  ...(testId !== undefined ? { testId } : {}),
  attempt: 1,
  usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, costUsd },
  priceSource: 'builtin' as const,
  durationMs: 1,
  startedAt: new Date(0).toISOString(),
});

test('precedence: test beats run defaults beats built-ins; caps clamp all', () => {
  assert.deepEqual(resolveTestBudget({}), {
    timeoutMs: DEFAULT_BUDGETS.testTimeoutS * 1000,
    maxCostUsd: DEFAULT_BUDGETS.maxCostUsdPerTest,
    maxActions: DEFAULT_BUDGETS.maxActionsPerStep,
  });
  const defaults = { timeoutS: 120, maxCostUsd: 0.5, maxActions: 10 };
  assert.deepEqual(resolveTestBudget({}, { defaults }), { timeoutMs: 120_000, maxCostUsd: 0.5, maxActions: 10 });
  assert.deepEqual(
    resolveTestBudget({ timeout_s: 30, max_cost_usd: 2 }, { defaults }),
    { timeoutMs: 30_000, maxCostUsd: 2, maxActions: 10 },
  );
  // Caps clamp test and default values down, never up.
  const caps = { timeoutS: 60, maxCostUsd: 1, maxActions: 5 };
  assert.deepEqual(
    resolveTestBudget({ timeout_s: 300, max_cost_usd: 2 }, { defaults, caps }),
    { timeoutMs: 60_000, maxCostUsd: 1, maxActions: 5 },
  );
  assert.deepEqual(
    resolveTestBudget({ timeout_s: 10, max_cost_usd: 0.1 }, { defaults, caps }),
    { timeoutMs: 10_000, maxCostUsd: 0.1, maxActions: 5 },
  );
});

test('invalid config and test values are rejected, listing every issue', () => {
  assert.throws(() => resolveTestBudget({ timeout_s: -1 }), BudgetConfigError);
  assert.throws(() => resolveTestBudget({ max_cost_usd: Number.NaN }), BudgetConfigError);
  assert.throws(() => resolveTestBudget({ timeout_s: 1e9 }), /at most/);
  const err = (() => {
    try {
      new RunBudget({ config: { defaults: { maxActions: 2.5 }, caps: { timeoutS: 0 }, maxCostUsdPerRun: -3 } });
    } catch (e) {
      return e;
    }
    return undefined;
  })();
  assert.ok(err instanceof BudgetConfigError);
  assert.deepEqual(err.issues.map((i) => i.split(' ')[0]), ['defaults.maxActions', 'caps.timeoutS', 'maxCostUsdPerRun']);
});

test('timeout trips the signal with reason timeout', () => {
  const clock = new FakeClock();
  const run = new RunBudget({ clock });
  const t = run.startTest({ id: 'a', timeout_s: 5 });
  clock.advance(4_999);
  assert.equal(t.signal.aborted, false);
  clock.advance(1);
  assert.equal(t.signal.aborted, true);
  assert.equal(t.reason, 'timeout');
  assert.ok(t.signal.reason instanceof TestAbortedError);
  assert.equal(t.signal.reason.reason, 'timeout');
  assert.equal(t.elapsedMs(), 5_000);
  t.dispose();
});

test('test spend reaching max_cost_usd trips with reason budget', () => {
  const clock = new FakeClock();
  const run = new RunBudget({ clock });
  const t = run.startTest({ id: 'a', max_cost_usd: 0.5 });
  const other = run.startTest({ id: 'b', max_cost_usd: 0.5 });
  run.meter.settle(undefined, call(0.3, 'a'));
  assert.equal(t.signal.aborted, false);
  run.meter.settle(undefined, call(0.2, 'a'));
  assert.equal(t.reason, 'budget');
  assert.equal(t.signal.reason.reason, 'budget');
  assert.equal(clock.pending, 1, 'the tripped test cleared its timer');
  assert.equal(other.signal.aborted, false, 'other tests are unaffected');
  // The meter itself refuses further calls for the test.
  assert.throws(() => run.meter.check('a'), /test budget exceeded/);
  t.dispose();
  other.dispose();
});

test('run limit blocks new tests and stops running ones', () => {
  const run = new RunBudget({ clock: new FakeClock(), config: { maxCostUsdPerRun: 1 } });
  const a = run.startTest({ id: 'a', max_cost_usd: 5 });
  const b = run.startTest({ id: 'b', max_cost_usd: 5 });
  run.meter.settle(undefined, call(0.6, 'a'));
  assert.equal(run.canStartTest(), true);
  run.meter.settle(undefined, call(0.4, 'b'));
  assert.equal(run.canStartTest(), false);
  assert.equal(a.reason, 'budget');
  assert.equal(b.reason, 'budget');
  assert.throws(() => run.startTest({ id: 'c' }), (e: unknown) => e instanceof RunBudgetExhaustedError && e.reason === 'budget');
  a.dispose();
  b.dispose();
});

test('run signal abort gives reason cancelled and blocks new tests', () => {
  const ac = new AbortController();
  const run = new RunBudget({ clock: new FakeClock(), signal: ac.signal });
  const t = run.startTest({ id: 'a' });
  ac.abort(new Error('SIGINT'));
  assert.equal(t.reason, 'cancelled');
  assert.equal(t.signal.reason.reason, 'cancelled');
  assert.equal((t.signal.reason as Error).cause instanceof Error, true);
  assert.equal(run.canStartTest(), false);
  assert.throws(() => run.startTest({ id: 'b' }), (e: unknown) => e instanceof RunBudgetExhaustedError && e.reason === 'cancelled');
  t.dispose();
});

test('the first trip wins', () => {
  const clock = new FakeClock();
  const ac = new AbortController();
  const run = new RunBudget({ clock, signal: ac.signal });
  const t = run.startTest({ id: 'a', timeout_s: 1, max_cost_usd: 0.1 });
  clock.advance(1_000);
  ac.abort();
  run.meter.settle(undefined, call(1, 'a'));
  assert.equal(t.reason, 'timeout');
  t.dispose();
});

test('dispose clears timers and listeners and does not abort', () => {
  const clock = new FakeClock();
  const ac = new AbortController();
  const run = new RunBudget({ clock, signal: ac.signal });
  const t = run.startTest({ id: 'a', timeout_s: 1, max_cost_usd: 0.1 });
  assert.equal(clock.pending, 1);
  t.dispose();
  t.dispose();
  assert.equal(clock.pending, 0);
  clock.advance(10_000);
  ac.abort();
  run.meter.settle(undefined, call(1, 'a'));
  assert.equal(t.signal.aborted, false);
  assert.equal(t.reason, undefined);
});

test('an id can be reused once disposed, but not while active', () => {
  const run = new RunBudget({ clock: new FakeClock() });
  const t = run.startTest({ id: 'a' });
  assert.throws(() => run.startTest({ id: 'a' }), /already has an active budget/);
  t.dispose();
  run.startTest({ id: 'a' }).dispose();
});

test('the system clock unrefs its timers', () => {
  const handle = systemClock.setTimeout(() => assert.fail('must not fire'), 60_000) as ReturnType<typeof setTimeout>;
  assert.equal(handle.hasRef(), false);
  systemClock.clearTimeout(handle);
});
