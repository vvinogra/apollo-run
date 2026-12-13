import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatBudgetSummary, formatDuration, formatUsd, runBudgetReport, testBudgetReport, type TestBudgetReport } from './budget-report.js';
import type { EffectiveBudget } from './budget.js';
import type { StepRecord, TestResult } from './run-test.js';

const source = { file: 'tests/t.yaml', flows: [] };
const limits: EffectiveBudget = { timeoutMs: 600_000, maxCostUsd: 1, maxActionsPerStep: 25, maxActionsPerTest: 200 };
const zero = { inputTokens: 0, outputTokens: 0, costUsd: 0 };

function step(index: number, costUsd: number, actionsUsed: number, durationMs: number, status: StepRecord['status'] = 'passed'): StepRecord {
  return { index, kind: 'action', text: `secret step text ${index}`, source, status, message: 'hunter2 in a message', usage: zero, meteredCostUsd: costUsd, actionsUsed, durationMs };
}

function result(over: Partial<TestResult> = {}): TestResult {
  return {
    testId: 'checkout.yaml', status: 'passed', message: 'all steps passed (token=hunter2)', steps: [step(0, 0.3, 20, 50_000), step(1, 0.12, 11, 22_000)],
    usage: zero, meteredCostUsd: 0.42, costByRole: { grounder: 0.1, planner: 0.32 }, actionsUsed: 31, durationMs: 72_000, deviceSettled: true, ...over,
  };
}

test('fractions and exceeded flags for time, cost and actions', () => {
  const r = testBudgetReport(result(), limits);
  assert.deepEqual(r.cost, { used: 0.42, limit: 1, fraction: 0.42, exceeded: false });
  assert.deepEqual(r.actions, { used: 31, limit: 200, fraction: 31 / 200, exceeded: false });
  assert.deepEqual(r.time, { used: 72_000, limit: 600_000, fraction: 0.12, exceeded: false });
  assert.equal(r.stop, undefined);

  const over = testBudgetReport(result({ status: 'error', reason: 'budget', budgetScope: 'test', meteredCostUsd: 1 - 1e-12, actionsUsed: 200, durationMs: 600_000 }), limits);
  assert.equal(over.cost.exceeded, true, 'reaching the limit within epsilon counts, as the budget does');
  assert.equal(over.actions.exceeded, true);
  assert.equal(over.time.exceeded, true);
  assert.deepEqual(over.stop, { reason: 'budget', scope: 'test' });
});

test('stop reasons: timeout has no scope, actions scope is kept, no limit gives fraction 0', () => {
  assert.deepEqual(testBudgetReport(result({ status: 'error', reason: 'timeout' }), limits).stop, { reason: 'timeout' });
  assert.deepEqual(testBudgetReport(result({ status: 'error', reason: 'budget', budgetScope: 'actions' }), limits).stop, { reason: 'budget', scope: 'actions' });
  const r = testBudgetReport(result(), { ...limits, maxCostUsd: Infinity });
  assert.equal(r.cost.fraction, 0);
  assert.equal(r.cost.exceeded, false);
});

test('per-step cost, actions and duration; role costs in role order', () => {
  const r = testBudgetReport(result(), limits);
  assert.deepEqual(r.steps, [
    { index: 0, kind: 'action', status: 'passed', costUsd: 0.3, actionsUsed: 20, durationMs: 50_000 },
    { index: 1, kind: 'action', status: 'passed', costUsd: 0.12, actionsUsed: 11, durationMs: 22_000 },
  ]);
  assert.deepEqual(Object.keys(r.costByRole), ['planner', 'grounder']);
});

test('teardown is listed separately and not counted in the test\'s time, cost or actions', () => {
  const r = testBudgetReport(result({
    durationMs: 76_000,
    teardown: { status: 'passed', message: 'teardown passed', steps: [step(2, 0.03, 2, 4_000)], costUsd: 0.03, usage: zero, durationMs: 4_000 },
  }), limits);
  assert.equal(r.time.used, 72_000);
  assert.equal(r.cost.used, 0.42);
  assert.equal(r.actions.used, 31);
  assert.deepEqual({ ...r.teardown, steps: r.teardown!.steps.length }, { status: 'passed', skipped: false, costUsd: 0.03, actionsUsed: 2, durationMs: 4_000, steps: 1 });

  const skipped = testBudgetReport(result({ teardown: { status: 'error', message: 'skipped: run cancelled', steps: [], costUsd: 0, usage: zero, durationMs: 0 } }), limits);
  assert.equal(skipped.teardown?.skipped, true);
});

test('the report carries no step text or messages', () => {
  const r = testBudgetReport(result({ teardown: { status: 'failed', message: 'hunter2', steps: [step(2, 0, 0, 0, 'failed')], costUsd: 0, usage: zero, durationMs: 0 } }), limits);
  assert.doesNotMatch(JSON.stringify(r), /hunter2|secret step text/);
  assert.doesNotMatch(formatBudgetSummary(r), /hunter2|secret step text/);
});

function reports(): TestBudgetReport[] {
  return [
    testBudgetReport(result({ teardown: { status: 'passed', message: 'teardown passed', steps: [step(2, 0.03, 2, 4_000)], costUsd: 0.03, usage: zero, durationMs: 4_000 }, durationMs: 76_000 }), limits),
    testBudgetReport(result({ testId: 'login.yaml', status: 'error', reason: 'budget', budgetScope: 'run', meteredCostUsd: 0.58, costByRole: { planner: 0.58 }, actionsUsed: 9, durationMs: 30_000, steps: [step(0, 0.58, 9, 30_000, 'error')] }), limits),
    testBudgetReport(result({ testId: 'search.yaml', status: 'failed', meteredCostUsd: 0, costByRole: {}, actionsUsed: 0, durationMs: 800, steps: [] }), limits),
  ];
}

test('run totals, not-started counts and top spenders', () => {
  const run = runBudgetReport([...reports(), { testId: 'cart.yaml', notStarted: 'budget' }, { testId: 'pay.yaml', notStarted: 'budget' }, { testId: 'x.yaml', notStarted: 'cancelled' }], { maxCostUsd: 1 });
  assert.ok(Math.abs(run.cost.used - 1.03) < 1e-12, 'test spend plus teardown spend');
  assert.equal(run.cost.exceeded, true);
  assert.equal(run.actionsUsed, 31 + 2 + 9);
  assert.equal(run.tests.length, 3);
  assert.equal(run.notStarted.length, 3);
  assert.equal(run.notStartedByRunLimit, 2);
  assert.equal(run.stoppedByRunLimit, 1);
  assert.deepEqual(run.topSpenders.map((s) => s.testId), ['login.yaml', 'checkout.yaml'], 'highest first; zero spenders left out');
  assert.equal(runBudgetReport(reports(), { maxCostUsd: 1 }, { top: 1 }).topSpenders.length, 1);
});

test('the run meter, when given, is the authoritative run spend', () => {
  const run = runBudgetReport(reports(), { maxCostUsd: 20, meter: { total: () => ({ costUsd: 2 }) } });
  assert.equal(run.cost.used, 2);
  assert.equal(run.cost.fraction, 0.1);
});

test('formatUsd and formatDuration', () => {
  assert.deepEqual([0, 0.42, 1, 0.0042, Infinity].map(formatUsd), ['$0.00', '$0.42', '$1.00', '$0.0042', 'no limit']);
  assert.deepEqual([0, 850, 1_000, 72_000, 600_000, 3_720_000].map(formatDuration), ['0ms', '850ms', '1s', '1m12s', '10m', '1h2m']);
});

test('formatBudgetSummary snapshot', () => {
  const run = runBudgetReport([...reports(), { testId: 'cart.yaml', notStarted: 'budget' }, { testId: 'x.yaml', notStarted: 'cancelled' }], { maxCostUsd: 20 });
  const expected = [
    'checkout.yaml  $0.42 / $1.00 (42%)  31/200 actions  1m12s / 10m  PASSED',
    '  roles  planner $0.32  grounder $0.10',
    '  teardown  $0.03  2 actions  4s  PASSED',
    'login.yaml     $0.58 / $1.00 (58%)  9/200 actions  30s / 10m  STOPPED: budget (run)',
    '  roles  planner $0.58',
    'search.yaml    $0.00 / $1.00 (0%)  0/200 actions  800ms / 10m  FAILED',
    'run  $1.03 / $20.00 (5%)  42 actions  3 started  1 stopped by run limit  1 not started (run limit)  1 not started (cancelled)',
    'top spenders  login.yaml $0.58  checkout.yaml $0.45',
  ].join('\n');
  assert.equal(formatBudgetSummary(run), expected);
  assert.equal(formatBudgetSummary(run), formatBudgetSummary(run));
});

test('formatBudgetSummary of one test; test ids stay on one line', () => {
  const r = testBudgetReport(result({ testId: 'a\nb.yaml', status: 'error', reason: 'setup', costByRole: {} }), limits);
  assert.equal(formatBudgetSummary(r), 'a b.yaml  $0.42 / $1.00 (42%)  31/200 actions  1m12s / 10m  ERROR: setup');
});
