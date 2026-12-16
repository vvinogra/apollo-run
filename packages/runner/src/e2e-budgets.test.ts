// End-to-end tests of run budgets (openspec/specs/run-budgets/spec.md, every scenario): compiled
// tests run through RunBudget and runTest against a stateful fake app (@apollo-run/agent/testing) with a
// scripted, priced fake planner charged to the run's meter, then through testBudgetReport,
// runBudgetReport and formatBudgetSummary. Time is a fake clock that advances one second per device
// action, so timeouts and reported durations are deterministic and nothing waits.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CostMeter } from '@apollo-run/providers';
import type { CompiledTest } from '@apollo-run/spec';
import { FakeApp, PLANNER_MODEL, SHOP_APP, fakeLlm, type FakeAppSpec, type FakeCall, type FakeStep } from '@apollo-run/agent/testing';
import { RunBudget, RunBudgetExhaustedError, type Clock, type RunBudgetConfig, type TestBudget } from './budget.js';
import { runTest, type ArtifactSink, type TestEvent, type TestResult } from './run-test.js';
import {
  formatBudgetSummary,
  runBudgetReport,
  testBudgetReport,
  type NotStartedTest,
  type RunBudgetReport,
  type TestBudgetReport,
} from './budget-report.js';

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

/** What one device action takes on the fake clock. */
const ACTION_MS = 1_000;
/** The fake planner costs $1 per million input tokens; output is free. */
const PRICING = { [PLANNER_MODEL]: { input: 1, output: 0 } };
const tokens = (usd: number): number => Math.round(usd * 1_000_000);

/** A counter screen: every tap on Next changes the screen, so the no-progress guard never trips. */
function counterApp(): FakeAppSpec {
  return {
    appId: SHOP_APP,
    start: 'main',
    screens: {
      main: {
        render: (app) => [
          { key: 'count', className: 'android.widget.TextView', id: 'count', text: `Count: ${Number(app.data.count ?? 0)}`, bounds: { x: 0, y: 200, width: 1080, height: 120 } },
          {
            key: 'next', className: 'android.widget.Button', id: 'next', text: 'Next', bounds: { x: 60, y: 600, width: 960, height: 140 },
            onTap: (a) => { a.data.count = Number(a.data.count ?? 0) + 1; },
          },
        ],
      },
    },
  };
}
const NEXT = new FakeApp(counterApp()).find('next').index;

// Planner replies, each costing `usd`.
const base = { plan: '[→ step]', think: 'thinking' };
const priced = (value: unknown, usd: number): FakeStep => ({ text: JSON.stringify(value), inputTokens: tokens(usd) });
const tap = (usd = 0.01): FakeStep => priced({ ...base, decision: { status: 'act', action: { type: 'tap', target: { description: 'the Next button', index: NEXT } } } }, usd);
const done = (usd = 0.01): FakeStep => priced({ ...base, decision: { status: 'done', reason: 'done' } }, usd);
const failed = (usd = 0.01): FakeStep => priced({ ...base, decision: { status: 'failed', reason: 'error banner shown' } }, usd);
const taps = (n: number, usd = 0.01): FakeStep[] => Array.from({ length: n }, () => tap(usd));

const source = { file: 'tests/t.yaml', flows: [] };
function compiled(id: string, steps: string[], extra: Partial<CompiledTest> & { teardownSteps?: string[] } = {}): CompiledTest {
  const { teardownSteps = [], ...rest } = extra;
  const action = (text: string) => ({ kind: 'action' as const, text, source });
  return {
    id, name: id, file: `tests/${id}.yaml`, relativePath: `${id}.yaml`, tags: [], retries: 0,
    setup: [], steps: steps.map(action), expected_state: [], teardown: teardownSteps.map(action), secrets: [], ...rest,
  };
}

interface Spec {
  test: CompiledTest;
  /** The planner's replies, test steps then teardown. */
  planner: FakeStep[];
  /** Called after the n-th device action (counted from 1, teardown included) and its clock tick. */
  onAction?: (n: number, app: FakeApp) => void;
  teardownMaxCostUsd?: number;
  teardownTimeoutMs?: number;
}

interface Ran {
  result: TestResult;
  report: TestBudgetReport;
  app: FakeApp;
  budget: TestBudget;
  calls: FakeCall[];
  events: TestEvent[];
  finished: TestResult[];
}

/**
 * A run: one RunBudget on the fake clock with a cancel signal, one fake device per test, and the
 * reports in start order (not-started tests included), as a runner would collect them.
 */
class Run {
  readonly clock = new FakeClock();
  readonly cancel = new AbortController();
  readonly budget: RunBudget;
  private readonly entries: (TestBudgetReport | NotStartedTest | undefined)[] = [];

  constructor(config: RunBudgetConfig = {}) {
    this.budget = new RunBudget({ config, signal: this.cancel.signal, clock: this.clock });
  }

  /** Start `spec` if the run allows it; otherwise record it as not started and return undefined. */
  start(spec: Spec): { ran: Promise<Ran>; calls: () => FakeCall[] } | undefined {
    if (!this.budget.canStartTest()) {
      this.entries.push({ testId: spec.test.id, notStarted: this.cancel.signal.aborted ? 'cancelled' : 'budget' });
      return undefined;
    }
    const slot = this.entries.push(undefined) - 1;
    const budget = this.budget.startTest(spec.test);
    let actions = 0;
    const app = new FakeApp(counterApp(), {
      afterPerform: () => {
        actions++;
        this.clock.advance(ACTION_MS);
        spec.onAction?.(actions, app);
      },
    });
    // The model's recorded calls, once runTest has built it from the run's meter.
    const model: { calls: FakeCall[] } = { calls: [] };
    const llm = (meter: CostMeter) => {
      const fake = fakeLlm({ planner: spec.planner }, { meter, pricing: PRICING });
      model.calls = fake.calls;
      return fake.llm;
    };
    const events: TestEvent[] = [];
    const finished: TestResult[] = [];
    const sink: ArtifactSink = { onEvent: (e) => events.push(e), finish: (r) => { finished.push(r); } };
    const ran = runTest({
      test: spec.test, driver: app, llm, budget, sink, appIds: [SHOP_APP], platform: 'android',
      ...(spec.teardownMaxCostUsd !== undefined ? { teardownMaxCostUsd: spec.teardownMaxCostUsd } : {}),
      ...(spec.teardownTimeoutMs !== undefined ? { teardownTimeoutMs: spec.teardownTimeoutMs } : {}),
    }).then((result) => {
      const report = testBudgetReport(result, budget.limits);
      this.entries[slot] = report;
      return { result, report, app, budget, calls: model.calls, events, finished };
    });
    return { ran, calls: () => model.calls };
  }

  /** Run `specs` one after another; a test the run does not start is recorded and skipped. */
  async sequence(...specs: Spec[]): Promise<Map<string, Ran>> {
    const out = new Map<string, Ran>();
    for (const spec of specs) {
      const started = this.start(spec);
      if (started) out.set(spec.test.id, await started.ran);
    }
    return out;
  }

  report(): RunBudgetReport {
    return runBudgetReport(this.entries.filter((e): e is TestBudgetReport | NotStartedTest => e !== undefined), this.budget);
  }
}

async function runOne(spec: Spec, config: RunBudgetConfig = {}): Promise<Ran & { run: Run }> {
  const run = new Run(config);
  const ran = await run.sequence(spec);
  return { ...ran.get(spec.test.id)!, run };
}

/** Wait (on real microtasks and I/O, never the fake clock) until `cond` holds. */
async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 1_000 && !cond(); i++) await new Promise((r) => setImmediate(r));
  assert.ok(cond(), 'condition never held');
}

const close = (actual: number, expected: number, what: string): void => {
  assert.ok(Math.abs(actual - expected) < 1e-9, `${what}: ${actual} != ${expected}`);
};

/** The test's first summary line. */
const line = (r: Ran): string => formatBudgetSummary(r.report).split('\n')[0]!;

// ---- Test timeout ----

test('slow test: past timeout_s it ends as error/timeout, and still has a report and one finish', async () => {
  const r = await runOne({ test: compiled('slow', ['Tap Next ten times']), planner: taps(10) }, { defaults: { timeoutS: 5 } });
  assert.equal(r.result.status, 'error');
  assert.equal(r.result.reason, 'timeout');
  assert.equal(r.result.budgetScope, undefined);
  assert.match(r.result.message, /timed out after 5000 ms/);
  // The timer fired on the fifth action's tick: no planner call or device action after it.
  assert.equal(r.app.performed.length, 5);
  assert.equal(r.calls.length, 5);
  assert.equal(r.result.actionsUsed, 5, 'the aborted step still reports its actions');
  assert.equal(r.result.deviceSettled, true);
  assert.equal(r.result.steps.length, 1);
  assert.equal(r.result.steps[0]!.status, 'error');
  // Artifacts: the step's events reached the sink, and finish was called exactly once.
  assert.deepEqual(r.finished, [r.result]);
  assert.ok(r.events.some((e) => e.type === 'step-end'));
  assert.equal(r.events.filter((e) => e.type === 'agent' && e.event.type === 'act').length, 5);
  assert.deepEqual(r.report.time, { used: 5_000, limit: 5_000, fraction: 1, exceeded: true });
  assert.deepEqual(r.report.stop, { reason: 'timeout' });
  assert.equal(line(r), 'slow  $0.05 / $1.00 (5%)  5/200 actions  5s / 5s  STOPPED: timeout');
  assert.equal(r.run.clock.pending, 0, 'the budget was disposed');
});

// ---- Cost limit ----

test('expensive test: spend reaching max_cost_usd stops it with reason budget, scope test', async () => {
  // Spec numbers: max_cost_usd 1, stopped after $1.00 and 31 of 200 actions. Step 1 takes 25 actions
  // (the per-step default) and passes; step 2 takes 6; the 33rd planner call brings spend to $1.00.
  const planner = [...taps(25, 0.03), done(0.03), ...taps(6, 0.03), tap(0.04), ...taps(5)];
  const r = await runOne({ test: compiled('expensive', ['Tap Next 25 times', 'Keep tapping Next'], { max_cost_usd: 1 }), planner });
  assert.equal(r.result.status, 'error');
  assert.equal(r.result.reason, 'budget');
  assert.equal(r.result.budgetScope, 'test');
  assert.match(r.result.message, /reached its cost limit/);
  assert.equal(r.calls.length, 33, 'no model call after the limit');
  assert.equal(r.app.performed.length, 31, 'no device action after the limit');
  close(r.result.meteredCostUsd, 1, 'metered');
  assert.deepEqual(r.result.steps.map((s) => [s.status, s.actionsUsed]), [['passed', 25], ['error', 6]]);
  assert.equal(r.report.cost.exceeded, true);
  assert.deepEqual(r.report.stop, { reason: 'budget', scope: 'test' });
  assert.equal(line(r), 'expensive  $1.00 / $1.00 (100%)  31/200 actions  31s / 10m  STOPPED: budget (test)');
  assert.deepEqual(r.finished, [r.result]);
});

test('run limit: running tests stop with scope run, later tests are not started', async () => {
  const run = new Run({ maxCostUsdPerRun: 0.5 });
  const first = await run.sequence({ test: compiled('alpha', ['Tap Next twice']), planner: [...taps(2, 0.05), done(0.1)] });
  assert.equal(first.get('alpha')!.result.status, 'passed');

  // gamma waits on a planner call; beta's call then brings the run to $0.50.
  const gamma = run.start({ test: compiled('gamma', ['Tap Next']), planner: ['hang'] })!;
  await until(() => gamma.calls().length === 1);
  const beta = run.start({ test: compiled('beta', ['Tap Next']), planner: [tap(0.3), done()] })!;
  const [b, g] = await Promise.all([beta.ran, gamma.ran]);
  for (const r of [b, g]) {
    assert.equal(r.result.status, 'error', r.result.testId);
    assert.equal(r.result.reason, 'budget');
    assert.equal(r.result.budgetScope, 'run', 'the run limit, not the test limit, stopped it');
    assert.match(r.result.message, /run reached its cost limit/);
    assert.equal(r.app.performed.length, 0);
    assert.deepEqual(r.finished, [r.result]);
  }
  close(b.result.meteredCostUsd, 0.3, 'beta');
  assert.equal(g.result.meteredCostUsd, 0, 'the abandoned call was never charged');

  // Later tests are not started.
  assert.equal(run.budget.canStartTest(), false);
  assert.throws(() => run.budget.startTest({ id: 'delta' }), (e) => e instanceof RunBudgetExhaustedError && e.reason === 'budget');
  await run.sequence(
    { test: compiled('delta', ['Tap Next']), planner: [done()] },
    { test: compiled('epsilon', ['Tap Next']), planner: [done()] },
  );
  const report = run.report();
  close(report.cost.used, 0.5, 'run spend');
  assert.equal(report.cost.exceeded, true);
  assert.equal(report.stoppedByRunLimit, 2);
  assert.equal(report.notStartedByRunLimit, 2);
  assert.deepEqual(report.notStarted.map((t) => t.testId), ['delta', 'epsilon']);
  assert.deepEqual(report.tests.map((t) => t.testId), ['alpha', 'gamma', 'beta'], 'reports in start order');
  assert.equal(formatBudgetSummary(report).split('\n').at(-2), 'run  $0.50 / $0.50 (100%)  2 actions  3 started  2 stopped by run limit  2 not started (run limit)');
});

// ---- Action limits ----

test('per-step limit: a step that uses its own cap while the test has actions left fails the test', async () => {
  const r = await runOne(
    { test: compiled('per-step', ['Tap Next until done', 'Never reached'], { max_actions: 30 }), planner: taps(4) },
    { defaults: { maxActionsPerStep: 3 } },
  );
  assert.equal(r.result.status, 'failed');
  assert.equal(r.result.reason, undefined);
  assert.equal(r.result.budgetScope, undefined);
  assert.match(r.result.message, /max actions \(3\)/);
  assert.equal(r.result.steps.length, 1, 'the next step does not run');
  assert.equal(r.result.steps[0]!.result?.cause, 'max-actions');
  assert.equal(r.app.performed.length, 3);
  assert.equal(line(r), 'per-step  $0.04 / $1.00 (4%)  3/30 actions  3s / 10m  FAILED');
});

test('per-test total: with max_actions 30 used up, a step that still needs to act stops the test with budget/actions', async () => {
  // Per-step cap 25: step 1 takes 25, step 2 the 5 left (and is done), step 3 starts with none left.
  const planner = [...taps(25), done(), ...taps(5), done(), tap()];
  const r = await runOne({ test: compiled('per-test', ['First batch', 'Second batch', 'One more'], { max_actions: 30 }), planner });
  assert.equal(r.result.status, 'error');
  assert.equal(r.result.reason, 'budget');
  assert.equal(r.result.budgetScope, 'actions');
  assert.match(r.result.message, /action budget of 30 is used up/);
  assert.deepEqual(r.result.steps.map((s) => [s.status, s.actionsUsed]), [['passed', 25], ['passed', 5], ['error', 0]]);
  assert.equal(r.calls.length, 32, 'step 3 made no planner call');
  assert.equal(r.app.performed.length, 30);
  assert.deepEqual(r.report.actions, { used: 30, limit: 30, fraction: 1, exceeded: true });
  assert.equal(line(r), 'per-test  $0.32 / $1.00 (32%)  30/30 actions  30s / 10m  STOPPED: budget (actions)');
});

for (const [maxActions, expected] of [[10, 'budget'], [11, 'failed']] as const) {
  test(`tie case: per-step cap 5 with ${maxActions - 5} test actions left ${expected === 'budget' ? 'is a budget stop' : 'stays a step failure'}`, async () => {
    // Step 1 takes 5 and is done; step 2 gets min(5, left), uses all 5 and still wants to act.
    const planner = [...taps(5), done(), ...taps(6)];
    const r = await runOne(
      { test: compiled('tie', ['First batch', 'Second batch'], { max_actions: maxActions }), planner },
      { defaults: { maxActionsPerStep: 5 } },
    );
    assert.equal(r.app.performed.length, 10);
    assert.equal(r.result.actionsUsed, 10);
    if (expected === 'budget') {
      assert.equal(r.result.status, 'error');
      assert.equal(r.result.reason, 'budget');
      assert.equal(r.result.budgetScope, 'actions');
      assert.match(r.result.message, /action budget of 10 ran out/);
      assert.equal(line(r), 'tie  $0.12 / $1.00 (12%)  10/10 actions  10s / 10m  STOPPED: budget (actions)');
    } else {
      assert.equal(r.result.status, 'failed');
      assert.equal(r.result.reason, undefined);
      assert.equal(line(r), 'tie  $0.12 / $1.00 (12%)  10/11 actions  10s / 10m  FAILED');
    }
  });
}

// ---- Teardown budget ----

test('teardown after a normal finish: its own budget; the test is not reported as reaching its limit', async () => {
  // The test spends $0.08 of $0.10; teardown spends $0.06, more than the $0.02 the test had left.
  const r = await runOne({
    test: compiled('tidy', ['Tap Next'], { max_cost_usd: 0.1, teardownSteps: ['Reset the counter'] }),
    planner: [tap(0.04), done(0.04), tap(0.03), done(0.03)],
  });
  assert.equal(r.result.status, 'passed', r.result.message);
  assert.equal(r.result.reason, undefined);
  close(r.result.meteredCostUsd, 0.08, 'test spend');
  close(r.result.costByRole.planner!, 0.08, 'planner spend');
  assert.equal(r.result.actionsUsed, 1);
  const td = r.result.teardown!;
  assert.equal(td.status, 'passed');
  assert.equal(td.skipped, false);
  assert.equal(td.reason, undefined);
  close(td.costUsd, 0.06, 'teardown spend');
  assert.equal(td.steps[0]!.actionsUsed, 1);
  close(r.budget.meter.total('tidy#teardown').costUsd, 0.06, 'charged under its own id');
  close(r.budget.meter.total('tidy').costUsd, 0.08, 'never against the test');
  assert.equal(r.report.cost.exceeded, false);
  assert.equal(r.report.time.used, 1_000, 'test time excludes teardown');
  assert.equal(r.app.performed.length, 2);
  assert.equal(formatBudgetSummary(r.report), [
    'tidy  $0.08 / $0.10 (80%)  1/200 actions  1s / 10m  PASSED',
    '  roles  planner $0.08',
    '  teardown  $0.06  1 actions  1s  PASSED',
  ].join('\n'));
  close(r.run.report().cost.used, 0.14, 'run spend includes teardown');
});

test('teardown after a cost stop runs with its own capped budget, reported separately', async () => {
  const r = await runOne({
    test: compiled('costly', ['Tap Next twice'], { max_cost_usd: 0.05, teardownSteps: ['Reset the counter'] }),
    planner: [tap(0.03), tap(0.03), tap(0.01), done(0.01)],
    teardownMaxCostUsd: 0.03,
  });
  assert.equal(r.result.status, 'error');
  assert.equal(r.result.reason, 'budget');
  assert.equal(r.result.budgetScope, 'test');
  close(r.result.meteredCostUsd, 0.06, 'test spend');
  assert.equal(r.result.actionsUsed, 1);
  const td = r.result.teardown!;
  assert.equal(td.status, 'passed', td.message);
  close(td.costUsd, 0.02, 'teardown spend');
  assert.equal(r.app.performed.length, 2, 'teardown acted after the stop');
  assert.equal(formatBudgetSummary(r.report), [
    'costly  $0.06 / $0.05 (120%)  1/200 actions  1s / 10m  STOPPED: budget (test)',
    '  roles  planner $0.06',
    '  teardown  $0.02  1 actions  1s  PASSED',
  ].join('\n'));
});

test('teardown that reaches its own dollar cap stops with budget/test, and the test verdict stands', async () => {
  const r = await runOne({
    test: compiled('greedy', ['Tap Next'], { teardownSteps: ['Reset everything'] }),
    planner: [tap(), done(), tap(0.02), tap(0.02), tap(0.02)],
    teardownMaxCostUsd: 0.03,
  });
  assert.equal(r.result.status, 'passed');
  const td = r.result.teardown!;
  assert.equal(td.status, 'error');
  assert.equal(td.reason, 'budget');
  assert.equal(td.budgetScope, 'test');
  assert.match(td.message, /teardown of greedy reached its cost limit/);
  close(td.costUsd, 0.04, 'teardown spend');
  assert.equal(r.app.performed.length, 2, 'one test action and one teardown action');
  assert.equal(formatBudgetSummary(r.report).split('\n')[2], '  teardown  $0.04  1 actions  1s  STOPPED: budget (test)');
});

test('teardown that brings the run to its cost limit stops with budget/run, and the test verdict stands', async () => {
  // The test spends $0.02 and passes; teardown's own cap is the test's $1, but its second planner
  // call brings the run to its $0.10 limit.
  const run = new Run({ maxCostUsdPerRun: 0.1 });
  const ran = await run.sequence({
    test: compiled('last-straw', ['Tap Next'], { teardownSteps: ['Reset the counter'] }),
    planner: [tap(), done(), tap(0.04), tap(0.04), tap(), done()],
  });
  const r = ran.get('last-straw')!;
  assert.equal(r.result.status, 'passed', r.result.message);
  assert.equal(r.result.reason, undefined);
  close(r.result.meteredCostUsd, 0.02, 'test spend');
  const td = r.result.teardown!;
  assert.equal(td.skipped, false);
  assert.equal(td.status, 'error');
  assert.equal(td.reason, 'budget');
  assert.equal(td.budgetScope, 'run');
  assert.match(td.message, /teardown of last-straw stopped: run reached its cost limit/);
  close(td.costUsd, 0.08, 'teardown spend');
  assert.equal(r.calls.length, 4, 'no planner call after the run limit');
  assert.equal(r.app.performed.length, 2, 'one test action and one teardown action');
  assert.equal(run.clock.pending, 0, 'teardown timer cleared');
  close(run.report().cost.used, 0.1, 'run spend');
  assert.equal(formatBudgetSummary(r.report).split('\n')[2], '  teardown  $0.08  1 actions  1s  STOPPED: budget (run)');
});

test('teardown that runs past teardownTimeoutMs stops with reason timeout, and the test verdict stands', async () => {
  // Teardown starts at 1s with a 2s timer; its second action's tick reaches 3s and fires it.
  const r = await runOne({
    test: compiled('slow-teardown', ['Tap Next'], { teardownSteps: ['Reset the counter'] }),
    planner: [tap(), done(), ...taps(4), done()],
    teardownTimeoutMs: 2_000,
  });
  assert.equal(r.result.status, 'passed', r.result.message);
  assert.equal(r.result.reason, undefined);
  const td = r.result.teardown!;
  assert.equal(td.skipped, false);
  assert.equal(td.status, 'error');
  assert.equal(td.reason, 'timeout');
  assert.equal(td.budgetScope, undefined);
  assert.match(td.message, /teardown of slow-teardown timed out after 2000 ms/);
  assert.equal(td.steps[0]!.actionsUsed, 2);
  assert.equal(r.app.performed.length, 3, 'no teardown action after the timer');
  assert.equal(r.calls.length, 4, 'no planner call after the timer');
  assert.equal(r.run.clock.pending, 0);
  assert.equal(formatBudgetSummary(r.report).split('\n')[2], '  teardown  $0.02  2 actions  2s  STOPPED: timeout');
});

test('run cancelled while a test with teardown runs: error/cancelled, teardown skipped, later tests not started', async () => {
  const run = new Run();
  const ran = await run.sequence(
    {
      test: compiled('cancelled', ['Tap Next five times'], { teardownSteps: ['Reset the counter'] }),
      planner: [...taps(5), done(), tap(), done()],
      onAction: (n) => { if (n === 2) run.cancel.abort(); },
    },
    { test: compiled('next', ['Tap Next']), planner: [done()] },
  );
  const r = ran.get('cancelled')!;
  assert.equal(r.result.status, 'error');
  assert.equal(r.result.reason, 'cancelled');
  assert.equal(r.app.performed.length, 2, 'no action after the cancel, and no teardown action');
  assert.equal(r.calls.length, 2);
  const td = r.result.teardown!;
  assert.equal(td.skipped, true);
  assert.equal(td.reason, 'cancelled');
  assert.equal(td.costUsd, 0);
  assert.deepEqual(r.finished, [r.result]);
  assert.equal(ran.has('next'), false);
  const report = run.report();
  assert.deepEqual(report.notStarted, [{ testId: 'next', notStarted: 'cancelled' }]);
  assert.equal(report.notStartedByRunLimit, 0);
  assert.equal(formatBudgetSummary(report), [
    'cancelled  $0.02 / $1.00 (2%)  2/200 actions  2s / 10m  STOPPED: cancelled',
    '  roles  planner $0.02',
    '  teardown  skipped (cancelled)',
    'run  $0.02 / $20.00 (0%)  2 actions  1 started  1 not started (cancelled)',
    'top spenders  cancelled $0.02',
  ].join('\n'));
});

test('run cancelled during teardown after a timeout: teardown ran, then stops with reason cancelled', async () => {
  const run = new Run({ defaults: { timeoutS: 2 } });
  const ran = await run.sequence({
    test: compiled('timed-out', ['Tap Next five times'], { teardownSteps: ['Reset the counter'] }),
    // Two test actions, then the timeout; teardown's first action is followed by the cancel.
    planner: [...taps(2), ...taps(3), done()],
    onAction: (n) => { if (n === 3) run.cancel.abort(); },
  });
  const r = ran.get('timed-out')!;
  assert.equal(r.result.status, 'error');
  assert.equal(r.result.reason, 'timeout');
  const td = r.result.teardown!;
  assert.equal(td.skipped, false, 'teardown ran after the timeout');
  assert.equal(td.status, 'error');
  assert.equal(td.reason, 'cancelled');
  assert.equal(td.steps[0]!.actionsUsed, 1);
  assert.equal(r.app.performed.length, 3, 'no teardown action after the cancel');
  assert.equal(r.calls.length, 3);
  assert.equal(run.clock.pending, 0, 'teardown timer cleared');
  assert.equal(formatBudgetSummary(r.report), [
    'timed-out  $0.02 / $1.00 (2%)  2/200 actions  2s / 2s  STOPPED: timeout',
    '  roles  planner $0.02',
    '  teardown  $0.01  1 actions  1s  STOPPED: cancelled',
  ].join('\n'));
});

// ---- Spend against budget report ----

test('a failed verdict that stands while the run limit also stopped the test shows FAILED (budget: run)', async () => {
  const run = new Run({ maxCostUsdPerRun: 0.3 });
  const ran = await run.sequence({ test: compiled('flaky-login', ['Sign in']), planner: [tap(0.1), failed(0.2)] });
  const r = ran.get('flaky-login')!;
  assert.equal(r.budget.signal.aborted, true, 'the run limit tripped');
  assert.equal(r.result.status, 'failed');
  assert.equal(r.result.reason, 'budget');
  assert.equal(r.result.budgetScope, 'run');
  assert.equal(line(r), 'flaky-login  $0.30 / $1.00 (30%)  1/200 actions  1s / 10m  FAILED (budget: run)');
  const report = run.report();
  assert.equal(report.stoppedByRunLimit, 0, 'a failed verdict is not counted as stopped by the run limit');
  assert.equal(formatBudgetSummary(report).split('\n').at(-2), 'run  $0.30 / $0.30 (100%)  1 actions  1 started');
});

test('run summary of a multi-test run', async () => {
  const run = new Run({ maxCostUsdPerRun: 1, defaults: { maxActionsPerStep: 3 } });
  await run.sequence(
    // Passes, with teardown.
    { test: compiled('login', ['Sign in'], { teardownSteps: ['Sign out'] }), planner: [...taps(2, 0.02), done(0.02), tap(), done()] },
    // Uses its per-step cap: a failed step.
    { test: compiled('search', ['Search'], { max_actions: 20 }), planner: taps(4, 0.02) },
    // Reaches its own cost limit.
    { test: compiled('checkout', ['Check out'], { max_cost_usd: 0.25 }), planner: taps(3, 0.1) },
    // Times out.
    { test: compiled('profile', ['Edit profile'], { timeout_s: 2 }), planner: taps(3, 0.05) },
    // Fails on the call that brings the run to its limit.
    { test: compiled('wishlist', ['Add to wishlist']), planner: [tap(0.2), failed(0.24)] },
    // Not started.
    { test: compiled('settings', ['Open settings']), planner: [done()] },
    { test: compiled('logout', ['Log out']), planner: [done()] },
  );
  const report = run.report();
  assert.equal(formatBudgetSummary(report), [
    'login     $0.06 / $1.00 (6%)  2/200 actions  2s / 10m  PASSED',
    '  roles  planner $0.06',
    '  teardown  $0.02  1 actions  1s  PASSED',
    'search    $0.08 / $1.00 (8%)  3/20 actions  3s / 10m  FAILED',
    '  roles  planner $0.08',
    'checkout  $0.30 / $0.25 (120%)  2/200 actions  2s / 10m  STOPPED: budget (test)',
    '  roles  planner $0.30',
    'profile   $0.10 / $1.00 (10%)  2/200 actions  2s / 2s  STOPPED: timeout',
    '  roles  planner $0.10',
    'wishlist  $0.44 / $1.00 (44%)  1/200 actions  1s / 10m  FAILED (budget: run)',
    '  roles  planner $0.44',
    'run  $1.00 / $1.00 (100%)  11 actions  5 started  2 not started (run limit)',
    'top spenders  wishlist $0.44  checkout $0.30  profile $0.10',
  ].join('\n'));
  assert.equal(formatBudgetSummary(report), formatBudgetSummary(run.report()), 'deterministic for a given report');
});
