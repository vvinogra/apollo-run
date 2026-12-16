import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BudgetConfigError,
  DEFAULT_BUDGETS,
  RunBudget,
  RunBudgetExhaustedError,
  TestAbortedError,
  TestIdReusedError,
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
    maxActionsPerStep: 25,
    maxActionsPerTest: 200,
  });
  const defaults = { timeoutS: 120, maxCostUsd: 0.5, maxActionsPerStep: 10, maxActionsPerTest: 50 };
  assert.deepEqual(resolveTestBudget({}, { defaults }), { timeoutMs: 120_000, maxCostUsd: 0.5, maxActionsPerStep: 10, maxActionsPerTest: 50 });
  assert.deepEqual(
    resolveTestBudget({ timeout_s: 30, max_cost_usd: 2, max_actions: 80 }, { defaults }),
    { timeoutMs: 30_000, maxCostUsd: 2, maxActionsPerStep: 10, maxActionsPerTest: 80 },
  );
  // Caps clamp test and default values down, never up.
  const caps = { timeoutS: 60, maxCostUsd: 1, maxActionsPerStep: 5, maxActionsPerTest: 40 };
  assert.deepEqual(
    resolveTestBudget({ timeout_s: 300, max_cost_usd: 2, max_actions: 80 }, { defaults, caps }),
    { timeoutMs: 60_000, maxCostUsd: 1, maxActionsPerStep: 5, maxActionsPerTest: 40 },
  );
  assert.deepEqual(
    resolveTestBudget({ timeout_s: 10, max_cost_usd: 0.1, max_actions: 12 }, { defaults, caps }),
    { timeoutMs: 10_000, maxCostUsd: 0.1, maxActionsPerStep: 5, maxActionsPerTest: 12 },
  );
});

test("a one-step test's max_actions above the built-in per-step limit raises it; run defaults and caps still win", () => {
  const one = { steps: [{ kind: 'action' }, { kind: 'assert' }] };
  const two = { setup: [{ kind: 'action' }], steps: [{ kind: 'action' }] };
  assert.equal(resolveTestBudget({ max_actions: 60, ...one }).maxActionsPerStep, 60, 'its one step may use what the test asked for');
  assert.equal(resolveTestBudget({ max_actions: 60, ...two }).maxActionsPerStep, 25, 'with two agent steps (setup counts), each keeps 25');
  assert.equal(resolveTestBudget({ max_actions: 60 }).maxActionsPerStep, 25, 'steps unknown: unchanged');
  assert.equal(resolveTestBudget({ ...one }).maxActionsPerStep, 25, 'no max_actions of its own: unchanged');
  assert.equal(resolveTestBudget({ max_actions: 10, ...one }).maxActionsPerStep, 25, 'never lowered: the test total binds first anyway');
  assert.equal(resolveTestBudget({ max_actions: 60, ...one }, { defaults: { maxActionsPerStep: 10 } }).maxActionsPerStep, 10, 'an explicit run default wins');
  assert.equal(resolveTestBudget({ max_actions: 60, ...one }, { caps: { maxActionsPerStep: 30 } }).maxActionsPerStep, 30, 'a per-step cap clamps it');
  assert.equal(resolveTestBudget({ max_actions: 60, ...one }, { caps: { maxActionsPerTest: 40 } }).maxActionsPerStep, 40, 'raised to the capped total, not past it');
});

test('invalid config and test values are rejected, listing every issue', () => {
  assert.throws(() => resolveTestBudget({ timeout_s: -1 }), BudgetConfigError);
  assert.throws(() => resolveTestBudget({ max_cost_usd: Number.NaN }), BudgetConfigError);
  assert.throws(() => resolveTestBudget({ max_actions: 0 }), /test\.max_actions/);
  assert.throws(() => resolveTestBudget({ timeout_s: 1e9 }), /at most/);
  const err = (() => {
    try {
      new RunBudget({ config: { defaults: { maxActionsPerStep: 2.5 }, caps: { timeoutS: 0, maxActionsPerTest: -1 }, maxCostUsdPerRun: -3 } });
    } catch (e) {
      return e;
    }
    return undefined;
  })();
  assert.ok(err instanceof BudgetConfigError);
  assert.deepEqual(err.issues.map((i) => i.split(' ')[0]), ['defaults.maxActionsPerStep', 'caps.timeoutS', 'caps.maxActionsPerTest', 'maxCostUsdPerRun']);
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

test('pauseTimeout: the paused time does not count toward the timeout; pauses nest; the run\'s cancel still fires', () => {
  const clock = new FakeClock();
  const ac = new AbortController();
  const run = new RunBudget({ clock, signal: ac.signal });
  const t = run.startTest({ id: 'a', timeout_s: 5 });
  clock.advance(1_000);
  const resume = t.pauseTimeout!();
  const inner = t.pauseTimeout!();
  assert.equal(clock.pending, 0, 'no timer while paused');
  clock.advance(60_000);
  inner();
  assert.equal(clock.pending, 0, 'still paused by the outer call');
  resume();
  resume();
  assert.equal(clock.pending, 1);
  clock.advance(3_999);
  assert.equal(t.signal.aborted, false, '4 s of the 5 left after the pause');
  clock.advance(1);
  assert.equal(t.reason, 'timeout');
  assert.equal(t.elapsedMs(), 65_000, 'elapsed time still counts the pause');
  t.dispose();

  const c = run.startTest({ id: 'b', timeout_s: 5 });
  const resumeC = c.pauseTimeout!();
  ac.abort(new Error('SIGINT'));
  assert.equal(c.reason, 'cancelled');
  resumeC();
  assert.equal(clock.pending, 0, 'no timer once it tripped');
  assert.equal(typeof c.pauseTimeout!(), 'function');
  c.dispose();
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

test('budget aborts say whether the test or the run limit was hit', () => {
  const run = new RunBudget({ clock: new FakeClock(), config: { maxCostUsdPerRun: 1 } });
  const a = run.startTest({ id: 'a', max_cost_usd: 0.5 });
  const b = run.startTest({ id: 'b', max_cost_usd: 5 });
  run.meter.settle(undefined, call(0.5, 'a'));
  assert.equal(a.budgetScope, 'test');
  assert.equal((a.signal.reason as TestAbortedError).scope, 'test');
  assert.equal(b.signal.aborted, false);
  run.meter.settle(undefined, call(0.5, 'b'));
  assert.equal(b.reason, 'budget');
  assert.equal(b.budgetScope, 'run');
  assert.equal((b.signal.reason as TestAbortedError).scope, 'run');
  a.dispose();
  b.dispose();
});

test('non-budget aborts have no budget scope', () => {
  const clock = new FakeClock();
  const run = new RunBudget({ clock });
  const t = run.startTest({ id: 'a', timeout_s: 1 });
  clock.advance(1_000);
  assert.equal(t.reason, 'timeout');
  assert.equal(t.budgetScope, undefined);
  assert.equal((t.signal.reason as TestAbortedError).scope, undefined);
  t.dispose();
});

test('a charge with no testId can reach the run limit and stops every active test', () => {
  const run = new RunBudget({ clock: new FakeClock(), config: { maxCostUsdPerRun: 1 } });
  const a = run.startTest({ id: 'a' });
  const b = run.startTest({ id: 'b' });
  run.meter.charge(call(0.6)); // no testId: counts only against the run
  assert.equal(a.signal.aborted, false);
  run.meter.charge(call(0.4)); // reaches (not exceeds) the run limit, so charge does not throw
  assert.equal(a.spentUsd(), 0);
  assert.equal(a.budgetScope, 'run');
  assert.equal(b.budgetScope, 'run');
  assert.equal(run.canStartTest(), false);
  a.dispose();
  b.dispose();
});

test('ten $0.10 charges trip a $1 limit despite float error', () => {
  const run = new RunBudget({ clock: new FakeClock(), config: { maxCostUsdPerRun: 1 } });
  const t = run.startTest({ id: 'a', max_cost_usd: 1 });
  for (let i = 0; i < 10; i++) run.meter.settle(undefined, call(0.1, 'a'));
  assert.notEqual(t.spentUsd(), 1, 'the float sum really is short of 1');
  assert.equal(t.signal.aborted, true);
  assert.equal(t.budgetScope, 'test');
  assert.throws(() => run.meter.check('a'), /budget exceeded/);
  assert.equal(run.runLimitReached(), true);
  assert.equal(run.canStartTest(), false);
  t.dispose();
});

test('setMaxCostUsdPerRun updates the meter and re-checks active tests', () => {
  const run = new RunBudget({ clock: new FakeClock(), config: { maxCostUsdPerRun: 10 } });
  const t = run.startTest({ id: 'a', max_cost_usd: 5 });
  run.meter.settle(undefined, call(1, 'a'));
  assert.equal(t.signal.aborted, false);
  run.setMaxCostUsdPerRun(1);
  assert.equal(run.maxCostUsd, 1);
  assert.equal(run.meter.getRunLimits().usd, 1);
  assert.equal(t.budgetScope, 'run', 'lowering the limit below spend stops active tests');
  assert.equal(run.canStartTest(), false);
  run.setMaxCostUsdPerRun(3);
  assert.equal(run.canStartTest(), true);
  assert.doesNotThrow(() => run.meter.check());
  assert.throws(() => run.setMaxCostUsdPerRun(0), BudgetConfigError);
  assert.throws(() => run.setMaxCostUsdPerRun(Number.NaN), BudgetConfigError);
  assert.equal(run.maxCostUsd, 3);
  t.dispose();
});

test('maxCostUsd is read from the meter, so the run and meter never disagree', () => {
  const run = new RunBudget({ clock: new FakeClock(), config: { maxCostUsdPerRun: 1 } });
  run.meter.setRunLimits({ usd: 10 }); // discouraged, but must not leave two different limits
  run.meter.settle(undefined, call(1));
  assert.equal(run.maxCostUsd, 10);
  assert.equal(run.canStartTest(), true);
  assert.doesNotThrow(() => run.meter.check());
});

test('startTest refuses an id that already has recorded spend', () => {
  const run = new RunBudget({ clock: new FakeClock() });
  const t = run.startTest({ id: 'a', max_cost_usd: 0.5 });
  run.meter.settle(undefined, call(0.1, 'a'));
  t.dispose();
  assert.throws(
    () => run.startTest({ id: 'a', max_cost_usd: 0.5 }),
    (e: unknown) => e instanceof TestIdReusedError && e.testId === 'a',
  );
  // A fresh id per attempt works.
  run.startTest({ id: 'a#2', max_cost_usd: 0.5 }).dispose();
});

test('an abort handler may dispose tests while the meter is notifying', () => {
  const run = new RunBudget({ clock: new FakeClock(), config: { maxCostUsdPerRun: 1 } });
  const a = run.startTest({ id: 'a' });
  const b = run.startTest({ id: 'b' });
  const c = run.startTest({ id: 'c' });
  // a's handler disposes itself and b before b is checked in the same onRecord pass.
  a.signal.addEventListener('abort', () => {
    a.dispose();
    b.dispose();
  });
  const later: number[] = [];
  run.meter.onRecord((r) => later.push(r.seq));
  run.meter.settle(undefined, call(1));
  assert.equal(a.reason, 'budget');
  assert.equal(b.signal.aborted, false, 'b was disposed before its check, so it does not abort');
  assert.equal(c.budgetScope, 'run', 'tests after the disposed one are still checked');
  assert.deepEqual(later, [1], 'later meter listeners still run');
  // Disposed ids can be checked again without error, and a and b are no longer active.
  run.setMaxCostUsdPerRun(5);
  run.startTest({ id: 'd' }).dispose();
  c.dispose();
});
