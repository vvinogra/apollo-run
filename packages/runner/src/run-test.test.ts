import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DeviceInfo, Driver, DriverAction, Observation, StableObservation, UiNode } from '@apollo-run/devices';
import { CostMeter, LlmClient } from '@apollo-run/providers';
import { fakeFactory, promptText, type FakeStep } from '@apollo-run/providers/testing';
import { SecretVault, type CompiledTest, type ResolvedStep } from '@apollo-run/spec';
import { RunBudget, type Clock, type RunBudgetConfig } from './budget.js';
import { SinkError, expectedText, runTest, type ArtifactSink, type TestEvent, type TestResult } from './run-test.js';
import { formatBudgetSummary, runBudgetReport, testBudgetReport } from './budget-report.js';
import { driveClock } from './testing/drive-clock.js';

const PLANNER = 'anthropic/fake-planner';
const GROUNDER = 'google/fake-grounder';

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

const shot = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, n]);
const button: UiNode = { index: 1, role: 'android.widget.Button', text: 'Next', bounds: { x: 100, y: 200, width: 400, height: 100 }, enabled: true, children: [] };

/**
 * A Driver whose screenshot changes on every action (so the no-progress guard never trips).
 * `hang` makes every call hang and ignore its signal, like a stuck gRPC channel.
 */
class FakeDriver implements Driver {
  readonly device: DeviceInfo = { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14' };
  readonly performed: DriverAction[] = [];
  hang = false;
  private i = 0;
  async observe(): Promise<Observation> {
    if (this.hang) return new Promise<never>(() => {});
    return { screenshot: shot(this.i), hierarchy: [button], foregroundApp: 'com.example.app', takenAt: 0, screen: { width: 1080, height: 2400 } };
  }
  async waitForStable(): Promise<StableObservation> {
    return { ...(await this.observe()), stable: true, waitedMs: 0, polls: 1 };
  }
  async perform(action: DriverAction): Promise<void> {
    if (this.hang) return new Promise<never>(() => {});
    this.performed.push(action);
    this.i++;
  }
  async startRecording(): Promise<void> {}
  async stopRecording(): Promise<void> {}
  async dispose(): Promise<void> {}
}

const reply = (value: unknown, inputTokens?: number): FakeStep => ({ text: JSON.stringify(value), ...(inputTokens !== undefined ? { inputTokens } : {}) });
const base = { plan: '[→ step]', think: 'thinking' };
const tap = (inputTokens?: number) => reply({ ...base, decision: { status: 'act', action: { type: 'tap', target: { description: 'the Next button', index: 1 } } } }, inputTokens);
const done = (inputTokens?: number) => reply({ ...base, decision: { status: 'done', reason: 'done' } }, inputTokens);
const failed = (inputTokens?: number) => reply({ ...base, decision: { status: 'failed', reason: 'error banner shown' } }, inputTokens);

/** A factory for an LlmClient over the fake model, charged to the budget's meter. Planner input costs $1 per 1M tokens. */
function llmFactory(planner: FakeStep[]) {
  const fake = fakeFactory({ [PLANNER]: planner, [GROUNDER]: [] });
  const factory = (meter: CostMeter) => new LlmClient({
    config: { default: PLANNER, roles: { grounder: { model: GROUNDER } }, pricing: { [PLANNER]: { input: 1, output: 0 } } },
    env: {},
    meter,
    modelFactory: fake.factory,
    runtime: { sleep: async () => {}, random: () => 0.5, warn: () => {} },
  });
  return { factory, calls: fake.calls };
}

const source = { file: 'tests/t.yaml', flows: [] };
const action = (text: string): ResolvedStep => ({ kind: 'action', text, source });
function compiled(steps: string[], extra: Partial<CompiledTest> = {}): CompiledTest {
  return {
    id: 't', name: 't', file: 'tests/t.yaml', relativePath: 't.yaml', tags: [], retries: 0,
    setup: [], steps: steps.map(action), expected_state: [], teardown: [], secrets: [], ...extra,
  };
}

function recordingSink() {
  const events: TestEvent[] = [];
  const finished: TestResult[] = [];
  const sink: ArtifactSink = { onEvent: (e) => events.push(e), finish: (r) => { finished.push(r); } };
  return { sink, events, finished };
}

function setup(planner: FakeStep[], opts: { test?: CompiledTest; config?: RunBudgetConfig; signal?: AbortSignal; clock?: Clock } = {}) {
  const t = opts.test ?? compiled(['Open the next page']);
  const run = new RunBudget({ ...(opts.config ? { config: opts.config } : {}), ...(opts.signal ? { signal: opts.signal } : {}), ...(opts.clock ? { clock: opts.clock } : {}) });
  const budget = run.startTest(t);
  const { factory, calls } = llmFactory(planner);
  const driver = new FakeDriver();
  const { sink, events, finished } = recordingSink();
  return { t, run, budget, factory, calls, driver, sink, events, finished };
}

test('slow test: a hung driver past timeout_s ends as error/timeout, promptly, with a report', async () => {
  const clock = new FakeClock();
  const s = setup([tap(), done()], { test: compiled(['Open the next page'], { timeout_s: 5 }), clock });
  s.driver.hang = true;
  const started = Date.now();
  const pending = runTest({ test: s.t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink, graceMs: 20 });
  await new Promise((r) => setImmediate(r));
  clock.advance(5_000);
  // The grace period runs on the budget's clock too.
  const res = await driveClock(clock, pending, 20);
  assert.ok(Date.now() - started < 1_000, 'returns promptly after the timeout and the grace period');
  assert.equal(clock.t, 5_020, 'the grace timer ran on the injected clock');
  assert.equal(res.deviceSettled, false, 'the hung driver call may still land');
  assert.equal(res.status, 'error');
  assert.equal(res.reason, 'timeout');
  assert.equal(res.budgetScope, undefined);
  assert.match(res.message, /timed out after 5000 ms/);
  assert.equal(res.steps.length, 1);
  assert.equal(res.steps[0]!.status, 'error');
  assert.deepEqual(s.finished, [res]);
  assert.equal(clock.pending, 0, 'the budget was disposed');
});

test('a model client can pause the test\'s timeout while it waits for an answer from outside the run', async () => {
  const clock = new FakeClock();
  const s = setup([tap(), done()], { test: compiled(['Open the next page'], { timeout_s: 5 }), clock });
  let calls = 0;
  const res = await runTest({
    test: s.t,
    driver: s.driver,
    llm: (meter, hooks) => {
      const inner = s.factory(meter);
      return {
        generateStructured: async (opts) => {
          const resume = hooks.pauseTimeout!();
          clock.advance(60_000); // far past timeout_s
          calls++;
          resume();
          return inner.generateStructured(opts);
        },
      };
    },
    budget: s.budget,
    sink: s.sink,
    graceMs: 20,
  });
  assert.equal(calls, 2);
  assert.equal(res.status, 'passed', res.message ?? '');
});

test('a short real timeout also aborts a driver that ignores its signal', async () => {
  const s = setup([tap()], { test: compiled(['Open the next page'], { timeout_s: 0.05 }) });
  s.driver.hang = true;
  const started = Date.now();
  // The budget's timer is unref'd and the hung driver holds nothing open: keep the loop alive meanwhile.
  const keepAlive = setTimeout(() => {}, 5_000);
  const res = await runTest({ test: s.t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink, graceMs: 20 }).finally(() => clearTimeout(keepAlive));
  assert.ok(Date.now() - started < 1_000);
  assert.equal(res.status, 'error');
  assert.equal(res.reason, 'timeout');
  assert.equal(s.finished.length, 1);
});

test('cost limit: spend reaching max_cost_usd stops the test with reason budget, scope test', async () => {
  // The first planner call costs $1 (1M input tokens at $1/1M), over the test's $0.5.
  const s = setup([tap(1_000_000), tap(), done()], { test: compiled(['Open the next page', 'Open another'], { max_cost_usd: 0.5 }) });
  const res = await runTest({ test: s.t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink });
  assert.equal(res.status, 'error');
  assert.equal(res.reason, 'budget');
  assert.equal(res.budgetScope, 'test');
  assert.match(res.message, /reached its cost limit/);
  assert.equal(s.calls.length, 1, 'no model call after the limit');
  assert.equal(s.driver.performed.length, 0, 'no device action after the limit');
  assert.equal(res.steps.length, 1);
  assert.ok(Math.abs(res.meteredCostUsd - 1) < 1e-9);
  assert.ok(Math.abs(res.steps[0]!.meteredCostUsd - 1) < 1e-9);
  assert.equal(s.finished.length, 1);
});

test('a pass reached by a call that went over the cost limit is a budget stop; the step result is kept', async () => {
  // P9: $1 + a little on a $0.5 limit.
  const s = setup([tap(), done(1_000_000)], { test: compiled(['Open the next page'], { max_cost_usd: 0.5 }) });
  const res = await runTest({ test: s.t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink });
  assert.equal(res.status, 'error');
  assert.equal(res.reason, 'budget');
  assert.equal(res.budgetScope, 'test');
  const step = res.steps[0]!;
  assert.equal(step.status, 'error');
  assert.match(step.message, /had reached passed/);
  assert.equal(step.result?.status, 'passed', 'the partial StepResult is recorded');
  assert.equal(step.actionsUsed, 1);
  assert.equal(res.actionsUsed, 1);
  assert.equal(step.usage.inputTokens, 1_000_100);
  assert.equal(res.deviceSettled, true);
});

test('a pass reached by the call that brought spend to exactly the cost limit is kept: that call was within budget', async () => {
  // usdReached uses >=, so the signal fires at exactly $0.5; usdOver does not, so the pass stands.
  const s = setup([done(500_000)], { test: compiled(['Open the next page'], { max_cost_usd: 0.5 }) });
  const res = await runTest({ test: s.t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink });
  assert.equal(s.budget.signal.aborted, true, 'the limit was reached');
  assert.equal(res.status, 'passed', res.message);
  assert.equal(res.reason, undefined);
});

test('a pass at exactly the limit is kept, but the next step does not run', async () => {
  const s = setup([done(500_000), done()], { test: compiled(['one', 'two'], { max_cost_usd: 0.5 }) });
  const res = await runTest({ test: s.t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink });
  assert.equal(res.status, 'error');
  assert.equal(res.reason, 'budget');
  assert.deepEqual(res.steps.map((r) => r.status), ['passed']);
  assert.equal(s.calls.length, 1);
});

test('a failed verdict from the call that crossed the cost limit stays failed, annotated, with its result', async () => {
  // P2
  const s = setup([tap(), failed(1_000_000)], { test: compiled(['one'], { max_cost_usd: 0.5 }) });
  const res = await runTest({ test: s.t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink });
  assert.equal(res.status, 'failed');
  assert.equal(res.reason, 'budget');
  assert.equal(res.budgetScope, 'test');
  assert.match(res.message, /error banner shown/);
  assert.equal(res.steps[0]!.result?.status, 'failed');
  assert.equal(res.steps[0]!.actionsUsed, 1);
  assert.equal(res.actionsUsed, 1);
  assert.equal(res.usage.inputTokens, 1_000_100);
});

test('the driver is told the run\'s app ids before the first action', async () => {
  const s = setup([tap(), done()]);
  const told: { ids: readonly string[]; actionsBefore: number }[] = [];
  const driver = Object.assign(s.driver, { expectApps: async (ids: readonly string[]) => { told.push({ ids, actionsBefore: s.driver.performed.length }); } });
  const res = await runTest({ test: s.t, driver, llm: s.factory, budget: s.budget, sink: s.sink, appIds: ['com.example.app'] });
  assert.equal(res.status, 'passed', res.message);
  assert.deepEqual(told, [{ ids: ['com.example.app'], actionsBefore: 0 }]);
});

test('budgetScope run: another test spending the run limit stops this one', async () => {
  const run = new RunBudget({ config: { maxCostUsdPerRun: 1 } });
  const t = compiled(['one']);
  const budget = run.startTest(t);
  const { factory } = llmFactory([tap()]);
  const driver = new FakeDriver();
  driver.hang = true;
  const { sink, finished } = recordingSink();
  // The grace timer is unref'd and the hung driver holds nothing open: keep the loop alive meanwhile.
  const keepAlive = setTimeout(() => {}, 5_000);
  const pending = runTest({ test: t, driver, llm: factory, budget, sink, graceMs: 20 }).finally(() => clearTimeout(keepAlive));
  await new Promise((r) => setImmediate(r));
  run.meter.settle(undefined, {
    modelId: PLANNER, role: 'planner', testId: 'other', attempt: 1,
    usage: { inputTokens: 1, outputTokens: 0, cachedInputTokens: 0, costUsd: 2 }, priceSource: 'builtin', durationMs: 1, startedAt: new Date(0).toISOString(),
  } as Parameters<CostMeter['settle']>[1]);
  const res = await pending;
  assert.equal(res.status, 'error');
  assert.equal(res.reason, 'budget');
  assert.equal(res.budgetScope, 'run');
  assert.match(res.message, /run reached its cost limit/);
  assert.equal(finished.length, 1);
});

test('run cancel: the test ends as error/cancelled', async () => {
  const run = new AbortController();
  const s = setup([tap()], { signal: run.signal });
  s.driver.hang = true;
  const keepAlive = setTimeout(() => {}, 5_000);
  const pending = runTest({ test: s.t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink, graceMs: 20 }).finally(() => clearTimeout(keepAlive));
  await new Promise((r) => setImmediate(r));
  run.abort(new Error('ctrl-c'));
  const res = await pending;
  assert.equal(res.status, 'error');
  assert.equal(res.reason, 'cancelled');
  assert.equal(s.finished.length, 1);
});

test('steps run in order and stop at the first failure; usage and cost add up', async () => {
  const s = setup([done(), failed()], { test: compiled(['one', 'two', 'three']) });
  const res = await runTest({ test: s.t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink });
  assert.equal(res.status, 'failed');
  assert.equal(res.reason, undefined);
  assert.match(res.message, /^step 2 \(two\): error banner shown/);
  assert.deepEqual(res.steps.map((r) => [r.text, r.status]), [['one', 'passed'], ['two', 'failed']]);
  assert.equal(s.calls.length, 2);
  assert.equal(res.usage.inputTokens, 200);
  assert.deepEqual(s.events.filter((e) => e.type === 'step-start').map((e) => e.type === 'step-start' && e.text), ['one', 'two']);
  assert.ok(s.events.some((e) => e.type === 'agent' && e.event.type === 'plan'));
});

test('a passing test is passed and every step is reported', async () => {
  const s = setup([tap(), done(), done()], { test: compiled(['one', 'two']) });
  const res = await runTest({ test: s.t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink });
  assert.equal(res.status, 'passed', res.message);
  assert.equal(res.actionsUsed, 1);
  assert.equal(res.deviceSettled, true);
  assert.equal(s.finished.length, 1);
});

test('expected_state text entries reach the last step as `expected`; assert entries do not', async () => {
  const expected_state: ResolvedStep[] = [
    action('The cart shows 2 items'),
    { kind: 'assert', assert: { visible: 'Checkout' }, source },
    action('The total is $10'),
  ];
  assert.equal(expectedText({ expected_state }), 'The cart shows 2 items\nThe total is $10');
  const t = compiled(['one', 'two'], { expected_state });
  // Pro shows `expected` to the verifier; the verifier role falls back to the planner model here.
  const verdict = reply({ verdict: 'pass', reason: 'cart shows 2 items', evidence: 'Cart (2)' });
  const s = setup([done(), verdict, done(), verdict], { test: t });
  let seen: unknown;
  const res = await runTest({
    test: t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink, profile: 'pro',
    assertions: async (a) => { seen = a; return { passed: true, message: 'visible' }; },
  });
  assert.equal(res.status, 'passed', res.message);
  const prompts = s.calls.map(promptText);
  assert.ok(prompts.at(-1)!.includes('The cart shows 2 items') && prompts.at(-1)!.includes('The total is $10'), 'the verifier saw the expected state');
  assert.ok(!prompts[1]!.includes('The cart shows 2 items'), 'only the last step gets the expected state');
  assert.ok(!prompts.some((p) => p.includes('Checkout')), 'assert entries are not given to the model');
  assert.deepEqual(seen, { visible: 'Checkout' });
  assert.deepEqual(res.steps.map((r) => r.kind), ['action', 'action', 'assert']);
});

test('without an assertion runner, runTest evaluates assertions with the default engine', async () => {
  const t = compiled(['one'], { expected_state: [{ kind: 'assert', assert: { visible: 'Next' }, source }] });
  const s = setup([done()], { test: t });
  const res = await runTest({ test: t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink });
  assert.equal(res.status, 'passed', res.message);
  assert.deepEqual(res.assertions.map((a) => [a.index, a.phase, a.status]), [[1, 'expected', 'passed']]);
});

test('each step gets its own per-step cap; hitting it is a step failure', async () => {
  const s = setup([tap(), tap(), tap()], { test: compiled(['one']), config: { caps: { maxActionsPerStep: 2 } } });
  const res = await runTest({ test: s.t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink });
  assert.equal(res.status, 'failed');
  assert.equal(res.reason, undefined);
  assert.match(res.message, /max actions \(2\) reached/);
  assert.equal(s.driver.performed.length, 2);
});

test('the per-step cap resets for each step (P7: 26 one-tap steps pass under the defaults)', async () => {
  const n = 26;
  const script: FakeStep[] = [];
  for (let i = 0; i < n; i++) script.push(tap(), done());
  const s = setup(script, { test: compiled(Array.from({ length: n }, (_, i) => `step ${i}`)) });
  const res = await runTest({ test: s.t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink });
  assert.equal(res.status, 'passed', res.message);
  assert.equal(res.actionsUsed, 26);
  assert.equal(s.budget.limits.maxActionsPerStep, 25);
  assert.equal(s.budget.limits.maxActionsPerTest, 200);
});

/** The fake driver, with a new page (element text) after each action, so the no-progress guard never trips. */
function changingPages(driver: FakeDriver): FakeDriver {
  let page = 0;
  return Object.assign(Object.create(driver) as FakeDriver, {
    async observe(): Promise<Observation> {
      const o = await driver.observe();
      return { ...o, hierarchy: [{ ...button, text: `Page ${page}` }] };
    },
    async waitForStable(): Promise<StableObservation> {
      return { ...(await this.observe()), stable: true, waitedMs: 0, polls: 1 };
    },
    async perform(action: DriverAction): Promise<void> {
      await driver.perform(action);
      page++;
    },
  });
}

test('a one-step test with max_actions above 25 may use them all in its step', async () => {
  // AndroidWorld: a long task is one step; the hidden per-step limit of 25 used to end it early.
  const script: FakeStep[] = [];
  for (let i = 0; i < 30; i++) script.push(tap());
  script.push(done());
  const s = setup(script, { test: compiled(['one'], { max_actions: 40 }) });
  const res = await runTest({ test: s.t, driver: changingPages(s.driver), llm: s.factory, budget: s.budget, sink: s.sink });
  assert.equal(res.status, 'passed', res.message);
  assert.equal(res.actionsUsed, 30);
  assert.equal(s.budget.limits.maxActionsPerStep, 40);
});

test('with several steps, each keeps the 25-action limit: one stuck step cannot use up the test', async () => {
  const script: FakeStep[] = [];
  for (let i = 0; i < 30; i++) script.push(tap());
  const s = setup(script, { test: compiled(['one', 'two'], { max_actions: 60 }) });
  const res = await runTest({ test: s.t, driver: changingPages(s.driver), llm: s.factory, budget: s.budget, sink: s.sink });
  assert.equal(res.status, 'failed');
  assert.equal(res.reason, undefined, 'a step failure, not the test budget');
  assert.equal(res.actionsUsed, 25);
});

test('the per-test total binding inside a step is error/budget/actions', async () => {
  // Total 3, per step 25: step one uses 2, step two gets 1 and Flash stops it at max-actions.
  const s = setup([tap(), tap(), done(), tap(), tap()], { test: compiled(['one', 'two'], { max_actions: 3 }) });
  const res = await runTest({ test: s.t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink });
  assert.equal(res.status, 'error');
  assert.equal(res.reason, 'budget');
  assert.equal(res.budgetScope, 'actions');
  assert.match(res.message, /action budget of 3 ran out: max actions \(1\) reached/);
  assert.equal(s.driver.performed.length, 3);
  assert.deepEqual(res.steps.map((r) => r.actionsUsed), [2, 1]);
});

test('a step that starts with the per-test total used up is error/budget/actions without running', async () => {
  const s = setup([tap(), tap(), done()], { test: compiled(['one', 'two']), config: { caps: { maxActionsPerTest: 2 } } });
  const res = await runTest({ test: s.t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink });
  assert.equal(res.status, 'error');
  assert.equal(res.reason, 'budget');
  assert.equal(res.budgetScope, 'actions');
  assert.match(res.message, /action budget of 2 is used up/);
  assert.equal(s.calls.length, 3);
});

test('max_actions in the test is clamped by the cap', async () => {
  const s = setup([], { test: compiled(['one'], { max_actions: 500 }), config: { caps: { maxActionsPerTest: 100 } } });
  assert.equal(s.budget.limits.maxActionsPerTest, 100);
});

test('an unexpected throw in a step still calls finish', async () => {
  // A declared secret the vault does not have rejects runFlashStep before the step starts.
  const t = compiled(['one'], { secrets: ['missing'] });
  const s = setup([done()], { test: t });
  const res = await runTest({ test: t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink, vault: new SecretVault({}) });
  assert.equal(res.status, 'error');
  assert.equal(res.reason, undefined);
  assert.equal(s.finished.length, 1);
  assert.deepEqual(s.finished, [res]);
});

test('a throwing llm factory still calls finish', async () => {
  const s = setup([]);
  const res = await runTest({ test: s.t, driver: s.driver, llm: () => { throw new Error('no api key'); }, budget: s.budget, sink: s.sink });
  assert.equal(res.status, 'error');
  assert.match(res.message, /no api key/);
  assert.equal(s.finished.length, 1);
});

test('events from a step still unwinding after finish are dropped', async () => {
  const clock = new FakeClock();
  const s = setup([tap()], { test: compiled(['one'], { timeout_s: 1 }), clock });
  s.driver.hang = true;
  let afterFinish = 0;
  let finishedAt = false;
  const sink: ArtifactSink = { onEvent: () => { if (finishedAt) afterFinish++; }, finish: () => { finishedAt = true; } };
  const pending = runTest({ test: s.t, driver: s.driver, llm: s.factory, budget: s.budget, sink, graceMs: 20 });
  await new Promise((r) => setImmediate(r));
  clock.advance(1_000);
  await driveClock(clock, pending, 20);
  await new Promise((r) => setImmediate(r));
  assert.equal(afterFinish, 0);
});

test('P1: a device call still running past the grace period is reported as deviceSettled: false', async () => {
  const s = setup([tap(), done()], { test: compiled(['one'], { timeout_s: 0.05 }) });
  let landed = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  // perform ignores its signal and finishes only when released, after runTest returned.
  s.driver.perform = async (a: DriverAction) => { await gate; s.driver.performed.push(a); landed++; };
  const keepAlive = setTimeout(() => {}, 5_000);
  const res = await runTest({ test: s.t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink, graceMs: 30 }).finally(() => clearTimeout(keepAlive));
  assert.equal(res.status, 'error');
  assert.equal(res.reason, 'timeout');
  assert.equal(res.deviceSettled, false);
  assert.match(res.steps[0]!.message, /driver call was still running 30 ms later/);
  assert.equal(landed, 0);
  release();
  await new Promise((r) => setImmediate(r));
  assert.equal(landed, 1, 'the call landed after runTest returned, as deviceSettled warned');
});

test('a step that settles within the grace period after an abort is recorded with its partial result', async () => {
  const s = setup([tap(), tap()], { test: compiled(['one'], { timeout_s: 0.05 }) });
  // The second perform is slow (ignores its signal) and returns after the timeout but within the grace.
  let n = 0;
  const orig = s.driver.perform.bind(s.driver);
  s.driver.perform = async (a: DriverAction) => { if (++n === 2) await new Promise((r) => setTimeout(r, 120)); await orig(a); };
  const res = await runTest({ test: s.t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink, graceMs: 2_000 });
  assert.equal(res.status, 'error');
  assert.equal(res.reason, 'timeout');
  assert.equal(res.deviceSettled, true);
  const step = res.steps[0]!;
  assert.equal(step.result?.status, 'error');
  assert.equal(step.actionsUsed, 2);
  assert.equal(step.result?.actions.length, 1, 'the action that completed before the abort is kept');
  assert.equal(step.usage.inputTokens, 200);
  assert.equal(res.actionsUsed, 2);
});

test('P3: in flash the expected_state text is checked by a step of its own, never by the one that acted', async () => {
  const t = compiled(['one', 'two'], { expected_state: [action('The cart shows 2 items')] });
  const s = setup([done(), done(), done()], { test: t });
  const res = await runTest({ test: t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink });
  assert.equal(res.status, 'passed', res.message);
  const prompts = s.calls.map(promptText);
  assert.ok(!prompts[0]!.includes('cart shows 2') && !prompts[1]!.includes('cart shows 2'));
  assert.ok(prompts[2]!.includes('Verify (observe only): The cart shows 2 items'));
  assert.deepEqual(res.steps.map((r) => r.text), ['one', 'two', 'Verify (observe only): The cart shows 2 items']);
});

test('verifyExpected: in flash the verifier judges the expected_state check, and only that', async () => {
  const t = compiled(['one'], { expected_state: [action('The cart shows 2 items')] });
  const fail = reply({ verdict: 'fail', reason: 'the cart shows 1 item', evidence: 'Cart (1)' });
  for (const verifyExpected of [false, true]) {
    const s = setup([done(), done(), ...(verifyExpected ? [fail] : [])], { test: t });
    const res = await runTest({ test: t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink, verifyExpected });
    assert.equal(s.calls.length, verifyExpected ? 3 : 2);
    assert.equal(res.status, verifyExpected ? 'failed' : 'passed', res.message);
    if (verifyExpected) assert.match(res.message, /verifier: the cart shows 1 item/);
  }
});

test('P4: expected text with no action step gets a check-only step, in both profiles', async () => {
  for (const profile of ['flash', 'pro'] as const) {
    const t = compiled([], { steps: [{ kind: 'assert', assert: { visible: 'X' }, source }], expected_state: [action('The cart shows 2 items')] });
    const verdict = reply({ verdict: 'pass', reason: 'cart shows 2 items', evidence: 'Cart (2)' });
    const s = setup(profile === 'pro' ? [done(), verdict] : [done()], { test: t });
    const res = await runTest({ test: t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink, profile, assertions: async () => ({ passed: true, message: 'ok' }) });
    assert.equal(res.status, 'passed', res.message);
    assert.deepEqual(res.steps.map((r) => [r.kind, r.text]), [['assert', '{"visible":"X"}'], ['action', 'Verify (observe only): The cart shows 2 items']]);
    assert.ok(s.calls.length >= 1);
    assert.ok(promptText(s.calls[0]!).includes('Verify (observe only): The cart shows 2 items'));
    if (profile === 'pro') assert.ok(promptText(s.calls.at(-1)!).includes('The cart shows 2 items'), 'the verifier sees it');
  }
});

test('a check-only step passes on done with zero device actions', async () => {
  const t = compiled([], { steps: [{ kind: 'assert', assert: { visible: 'X' }, source }], expected_state: [action('The cart shows 2 items')] });
  const s = setup([done()], { test: t });
  const res = await runTest({ test: t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink, assertions: async () => ({ passed: true, message: 'ok' }) });
  assert.equal(res.status, 'passed', res.message);
  const check = res.steps[1]!;
  assert.equal(check.status, 'passed');
  assert.equal(check.result?.status, 'passed');
  assert.equal(check.actionsUsed, 0);
  assert.equal(check.result?.actions.length, 0);
  assert.equal(s.driver.performed.length, 0, 'the check took no action on the device');
  assert.equal(res.actionsUsed, 0);
});

test('a failing check-only step fails the test', async () => {
  const t = compiled([], { steps: [{ kind: 'assert', assert: { visible: 'X' }, source }], expected_state: [action('The cart shows 2 items')] });
  const s = setup([failed()], { test: t });
  const res = await runTest({ test: t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink, assertions: async () => ({ passed: true, message: 'ok' }) });
  assert.equal(res.status, 'failed');
});

test('P5: teardown runs after a pass, and its steps are reported apart', async () => {
  const t = compiled(['one'], { teardown: [action('Log out')] });
  const s = setup([done(), done()], { test: t });
  const res = await runTest({ test: t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink });
  assert.equal(res.status, 'passed');
  assert.equal(s.calls.length, 2);
  assert.equal(res.teardown?.status, 'passed');
  assert.deepEqual(res.teardown?.steps.map((r) => [r.index, r.text]), [[1, 'Log out']]);
  assert.deepEqual(res.steps.map((r) => r.text), ['one']);
  // Teardown usage and spend are reported apart from the test's own.
  assert.equal(res.usage.inputTokens, 100);
  assert.equal(res.teardown?.usage.inputTokens, 100);
  assert.ok(Math.abs(res.teardown!.costUsd - 0.0001) < 1e-12);
  assert.ok(Math.abs(res.meteredCostUsd - 0.0001) < 1e-12, 'teardown spend is not in the test spend');
});

test('teardown actions stay in teardown.steps and are not added to actionsUsed', async () => {
  const t = compiled(['one'], { teardown: [action('Log out')] });
  const s = setup([tap(), done(), tap(), tap(), done()], { test: t });
  const res = await runTest({ test: t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink });
  assert.equal(res.status, 'passed', res.message);
  assert.equal(res.teardown?.status, 'passed', res.teardown?.message);
  assert.equal(res.teardown?.steps[0]!.actionsUsed, 2);
  assert.equal(res.actionsUsed, 1, 'only the test step\'s action');
  assert.equal(s.driver.performed.length, 3);
});

test('teardown runs after a failure; a teardown failure annotates without changing the verdict', async () => {
  const t = compiled(['one'], { teardown: [action('Log out'), action('Clear data')] });
  const s = setup([failed(), failed(), done()], { test: t });
  const res = await runTest({ test: t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink });
  assert.equal(res.status, 'failed');
  assert.match(res.message, /^step 1 \(one\)/);
  assert.equal(res.teardown?.status, 'failed');
  assert.match(res.teardown!.message, /teardown step 1 \(Log out\): error banner shown/);
});

test('a failing teardown step does not skip the rest of teardown', async () => {
  const t = compiled(['one'], { teardown: [action('Log out'), action('Clear data'), action('Close')] });
  const s = setup([done(), failed(), done(), failed()], { test: t });
  const res = await runTest({ test: t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink });
  assert.equal(res.status, 'passed');
  assert.equal(res.teardown?.status, 'failed');
  assert.deepEqual(res.teardown?.steps.map((r) => [r.text, r.status]), [['Log out', 'failed'], ['Clear data', 'passed'], ['Close', 'failed']]);
  assert.match(res.teardown!.message, /^teardown step 1 \(Log out\): error banner shown; teardown step 3 \(Close\): error banner shown/);
});

test('expected_state text is judged after the steps that follow the last action', async () => {
  const offline: ResolvedStep = { kind: 'device', action: { type: 'network', mode: 'offline' }, source };
  for (const profile of ['flash', 'pro'] as const) {
    const t = compiled(['Tap Refresh'], { steps: [action('Tap Refresh'), offline], expected_state: [action('The offline banner is shown')] });
    const pro = profile === 'pro';
    const verdict = reply({ verdict: 'pass', reason: 'shown', evidence: 'banner' });
    const s = setup(pro ? [done(), verdict, done(), verdict] : [done(), done()], { test: t });
    // The device step runs before any model call that is shown the expected state.
    let callsBefore = -1;
    const perform = s.driver.perform.bind(s.driver);
    s.driver.perform = async (a) => { callsBefore = s.calls.length; await perform(a); };
    const res = await runTest({ test: t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink, profile });
    assert.equal(res.status, 'passed', `${profile}: ${res.message}`);
    assert.deepEqual(res.steps.map((r) => r.kind), ['action', 'device', 'action'], profile);
    const judged = s.calls.findIndex((c) => promptText(c).includes('The offline banner is shown'));
    assert.ok(callsBefore >= 0 && judged >= callsBefore, `${profile}: judged by call ${judged + 1}, the device step ran after ${callsBefore} calls`);
  }
});

test('a teardown failure after a pass leaves the test passed', async () => {
  const t = compiled(['one'], { teardown: [action('Log out')] });
  const s = setup([done(), failed()], { test: t });
  const res = await runTest({ test: t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink });
  assert.equal(res.status, 'passed');
  assert.equal(res.teardown?.status, 'failed');
});

test('teardown after a cost abort runs on a fresh signal, its own cap, charged apart', async () => {
  const t = compiled(['one'], { max_cost_usd: 0.5, max_actions: 1, teardown: [action('Log out')] });
  const s = setup([tap(1_000_000), tap(), tap(), done()], { test: t });
  const res = await runTest({ test: t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink });
  assert.equal(res.status, 'error');
  assert.equal(res.reason, 'budget');
  assert.equal(res.teardown?.status, 'passed', res.teardown?.message);
  assert.equal(res.teardown?.steps[0]!.actionsUsed, 2, 'per-step cap, not the used-up test total');
  assert.equal(s.run.meter.calls('t#teardown').length, 3);
  assert.ok(Math.abs(res.meteredCostUsd - 1) < 1e-9, 'teardown spend is not the test spend');
  assert.ok(Math.abs(res.teardown!.costUsd - 0.0003) < 1e-12);
  assert.equal(res.teardown?.usage.inputTokens, 300);
  assert.equal(res.actionsUsed, 0, 'the test\'s own step was stopped before acting; teardown\'s 2 actions are not added');
});

test('teardown after a cost abort is capped at the test\'s maxCostUsd (reviewer $9 probe)', async () => {
  // Without a cap, three $3 teardown calls spent $9 against a $0.5 test.
  const t = compiled(['one'], { max_cost_usd: 0.5, teardown: [action('Log out')] });
  const s = setup([tap(1_000_000), tap(3_000_000), tap(3_000_000), done(3_000_000)], { test: t });
  const res = await runTest({ test: t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink });
  assert.equal(res.reason, 'budget');
  assert.equal(s.run.meter.calls('t#teardown').length, 1, 'no model call after teardown reached its cap');
  assert.ok(Math.abs(res.teardown!.costUsd - 3) < 1e-9, 'bounded by one call\'s overshoot');
  assert.equal(res.teardown?.usage.inputTokens, 3_000_000);
  assert.equal(res.teardown?.status, 'error');
  assert.match(res.teardown!.message, /teardown of t reached its cost limit: \$3\.0000 of \$0\.5000/);
  assert.equal(s.driver.performed.length, 0, 'no device action after the cap');
  assert.ok(Math.abs(res.meteredCostUsd - 1) < 1e-9);
});

test('teardownMaxCostUsd sets teardown\'s own cap', async () => {
  const t = compiled(['one'], { max_cost_usd: 0.5, teardown: [action('Log out')] });
  const s = setup([tap(1_000_000), tap(3_000_000), done(3_000_000)], { test: t });
  const res = await runTest({ test: t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink, teardownMaxCostUsd: 10 });
  assert.equal(res.teardown?.status, 'passed', res.teardown?.message);
  assert.equal(s.run.meter.calls('t#teardown').length, 2);
  assert.ok(Math.abs(res.teardown!.costUsd - 6) < 1e-9);
});

test('a test\'s teardown_max_cost_usd sets teardown\'s own cap, above the runner\'s default', async () => {
  const t = compiled(['one'], { max_cost_usd: 0.5, teardown_max_cost_usd: 10, teardown: [action('Log out')] });
  const s = setup([tap(1_000_000), tap(3_000_000), done(3_000_000)], { test: t });
  const res = await runTest({ test: t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink, teardownMaxCostUsd: 1 });
  assert.equal(res.teardown?.status, 'passed', res.teardown?.message);
  assert.ok(Math.abs(res.teardown!.costUsd - 6) < 1e-9);
});

test('teardown is skipped when a step is still running on the device after a timeout', async () => {
  const t = compiled(['one'], { timeout_s: 0.05, teardown: [action('Log out')] });
  const s = setup([tap(), tap()], { test: t });
  s.driver.hang = true;
  const keepAlive = setTimeout(() => {}, 5_000);
  const res = await runTest({ test: t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink, graceMs: 2_000 }).finally(() => clearTimeout(keepAlive));
  // The hung step never settled: teardown is skipped rather than driving a busy device.
  assert.equal(res.deviceSettled, false);
  assert.equal(res.teardown?.status, 'error');
  assert.match(res.teardown!.message, /skipped/);
});

test('after a timeout, a step that settles within the grace lets teardown run on a fresh signal and pass', async () => {
  const t = compiled(['one'], { timeout_s: 0.05, teardown: [action('Log out')] });
  const s = setup([tap(), tap(), done()], { test: t });
  // The second perform ignores its signal and lands after the timeout, within the grace.
  let n = 0;
  const orig = s.driver.perform.bind(s.driver);
  s.driver.perform = async (a: DriverAction) => { if (++n === 2) await new Promise((r) => setTimeout(r, 120)); await orig(a); };
  const res = await runTest({ test: t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink, graceMs: 2_000 });
  assert.equal(res.status, 'error');
  assert.equal(res.reason, 'timeout');
  assert.equal(res.deviceSettled, true);
  assert.equal(res.teardown?.status, 'passed', res.teardown?.message);
  assert.equal(res.teardown?.steps[0]!.status, 'passed');
  assert.equal(s.run.meter.calls('t#teardown').length, 1, 'charged to the teardown id, on a fresh signal');
});

test('run cancel: teardown is skipped', async () => {
  const run = new AbortController();
  const t = compiled(['one'], { teardown: [action('Log out')] });
  const s = setup([tap(), done(), done()], { test: t, signal: run.signal });
  // Cancel the run as the step starts; the step settles at once, so the device is idle.
  const sink: ArtifactSink = { onEvent: (e) => { if (e.type === 'step-start' && e.text === 'one') run.abort(new Error('ctrl-c')); }, finish: () => {} };
  const res = await runTest({ test: t, driver: s.driver, llm: s.factory, budget: s.budget, sink, graceMs: 20 });
  assert.equal(res.status, 'error');
  assert.equal(res.reason, 'cancelled');
  assert.equal(res.deviceSettled, true);
  assert.equal(res.teardown?.status, 'error');
  assert.equal(res.teardown?.message, 'skipped: run cancelled');
  assert.deepEqual(res.teardown?.steps, []);
  assert.equal(s.run.meter.calls('t#teardown').length, 0);
  assert.equal(s.driver.performed.length, 0);
});

test('the teardown timer runs on the budget\'s clock', async () => {
  const clock = new FakeClock();
  const t = compiled(['one'], { max_cost_usd: 0.5, teardown: [action('Log out')] });
  const s = setup([tap(1_000_000), tap()], { test: t, clock });
  const orig = s.driver.observe.bind(s.driver);
  let teardownStarted = false;
  s.driver.waitForStable = async () => {
    if (teardownStarted) return new Promise<never>(() => {});
    return { ...(await orig()), stable: true, waitedMs: 0, polls: 1 };
  };
  const sink: ArtifactSink = { onEvent: (e) => { if (e.type === 'step-start' && e.text === 'Log out') teardownStarted = true; }, finish: () => {} };
  const pending = runTest({ test: t, driver: s.driver, llm: s.factory, budget: s.budget, sink, teardownTimeoutMs: 7_000, graceMs: 20 });
  const res = await driveClock(clock, pending, 1_000);
  assert.equal(res.teardown?.status, 'error');
  assert.match(res.teardown!.message, /timed out after 7000 ms/);
  assert.ok(clock.t >= 7_000, 'only the injected clock moved teardown along');
  assert.equal(clock.pending, 0, 'teardown and grace timers were cleared');
});

test('teardown hanging after an abort is cut off by teardownTimeoutMs', async () => {
  const t = compiled(['one'], { max_cost_usd: 0.5, teardown: [action('Log out')] });
  const s = setup([tap(1_000_000), tap()], { test: t });
  const orig = s.driver.observe.bind(s.driver);
  let teardownStarted = false;
  s.driver.waitForStable = async () => {
    if (teardownStarted) return new Promise<never>(() => {});
    return { ...(await orig()), stable: true, waitedMs: 0, polls: 1 };
  };
  const sink: ArtifactSink = { onEvent: (e) => { if (e.type === 'step-start' && e.text === 'Log out') teardownStarted = true; }, finish: () => {} };
  const started = Date.now();
  const keepAlive = setTimeout(() => {}, 5_000);
  const res = await runTest({ test: t, driver: s.driver, llm: s.factory, budget: s.budget, sink, teardownTimeoutMs: 50, graceMs: 20 }).finally(() => clearTimeout(keepAlive));
  assert.ok(Date.now() - started < 1_000);
  assert.equal(res.reason, 'budget');
  assert.equal(res.teardown?.status, 'error');
  assert.equal(res.deviceSettled, false);
});

test('P6: a finish() error rejects with SinkError carrying the result', async () => {
  const s = setup([done()]);
  const err = await runTest({ test: s.t, driver: s.driver, llm: s.factory, budget: s.budget, sink: { finish: () => { throw new Error('disk full'); } } })
    .then(() => undefined, (e: unknown) => e);
  assert.ok(err instanceof SinkError);
  assert.equal(err.result.status, 'passed');
  assert.equal((err.cause as Error).message, 'disk full');
  assert.match(err.message, /disk full/);
});

test('P8: runner-built messages are scrubbed with the vault', async () => {
  const t = compiled(['one'], { secrets: ['pw'], expected_state: [{ kind: 'assert', assert: { visible: 'X' }, source }] });
  const s = setup([done()], { test: t });
  const vault = new SecretVault({ pw: 'hunter2-secret' });
  const res = await runTest({ test: t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink, vault, assertions: async () => ({ passed: false, message: 'field shows hunter2-secret' }) });
  assert.equal(res.status, 'failed');
  assert.ok(!JSON.stringify(res).includes('hunter2-secret'), JSON.stringify(res.message));
  assert.match(res.message, /\$\{secrets\.pw\}/);
  // A thrown error is scrubbed too.
  const t2 = compiled(['one'], { secrets: ['pw'], expected_state: [{ kind: 'assert', assert: { visible: 'X' }, source }] });
  const s2 = setup([done()], { test: t2 });
  const res2 = await runTest({ test: t2, driver: s2.driver, llm: s2.factory, budget: s2.budget, sink: s2.sink, vault, assertions: async () => { throw new Error('boom hunter2-secret'); } });
  assert.equal(res2.status, 'error');
  assert.ok(!JSON.stringify(res2).includes('hunter2-secret'));
});

test('a failed setup step ends the test as error with reason setup; teardown still runs', async () => {
  const t = compiled(['one'], { setup: [action('Launch the app')], teardown: [action('Log out')] });
  const s = setup([failed(), done()], { test: t });
  const res = await runTest({ test: t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink });
  assert.equal(res.status, 'error');
  assert.equal(res.reason, 'setup');
  assert.match(res.message, /^setup step 1 \(Launch the app\): error banner shown/);
  assert.deepEqual(res.steps.map((r) => r.text), ['Launch the app']);
  assert.equal(res.teardown?.status, 'passed');
});

test('a throwing sink.onEvent does not break the test; the errors are counted', async () => {
  const s = setup([tap(), done()]);
  const finished: TestResult[] = [];
  const sink: ArtifactSink = { onEvent: () => { throw new Error('log closed'); }, finish: (r) => { finished.push(r); } };
  const res = await runTest({ test: s.t, driver: s.driver, llm: s.factory, budget: s.budget, sink });
  assert.equal(res.status, 'passed', res.message);
  assert.ok((res.eventErrors ?? 0) > 0);
  assert.deepEqual(finished, [res]);
});

test('runTest records per-step metered cost and duration, cost by role, and teardown time apart', async () => {
  const clock = new FakeClock();
  const t = compiled(['one', 'two'], { teardown: [action('Log out')] });
  // 'one': tap (1 call) then done; 'two': done; teardown: tap then done. Each planner call is 100 tokens = $0.0001.
  const s = setup([tap(), done(), done(), tap(), done()], { test: t, clock });
  // Each device action takes 1 s on the fake clock.
  const perform = s.driver.perform.bind(s.driver);
  s.driver.perform = async (a) => { await perform(a); clock.advance(1_000); };
  const res = await runTest({ test: t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink });
  assert.equal(res.status, 'passed', res.message);
  assert.deepEqual(res.steps.map((r) => Math.round(r.meteredCostUsd * 1e6)), [200, 100]);
  assert.deepEqual(res.steps.map((r) => r.durationMs), [1_000, 0]);
  assert.ok(Math.abs(res.meteredCostUsd - 0.0003) < 1e-12);
  assert.deepEqual(Object.keys(res.costByRole), ['planner']);
  assert.ok(Math.abs(res.costByRole.planner! - 0.0003) < 1e-12, 'teardown spend is not in costByRole');
  assert.equal(res.teardown?.durationMs, 1_000);
  assert.equal(res.durationMs, 2_000, 'durationMs includes teardown');
});

// ---- Review fixes: action-limit tie, teardown budget, report integration ----

test('tie: a step that uses its whole cap when the cap equals what the test has left is error/budget/actions', async () => {
  // Per step 2, total 2: the step's own cap and the test's remainder are equal, and the test has none left after.
  const s = setup([tap(), tap(), tap()], { test: compiled(['one'], { max_actions: 2 }), config: { caps: { maxActionsPerStep: 2 } } });
  const res = await runTest({ test: s.t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink });
  assert.equal(res.status, 'error');
  assert.equal(res.reason, 'budget');
  assert.equal(res.budgetScope, 'actions');
  assert.match(res.message, /action budget of 2 ran out/);
  assert.equal(s.driver.performed.length, 2);
});

test('teardown after a normal finish runs under its own id and cap: it cannot trip or inflate the test', async () => {
  // Test cap $0.5: the test spends $0.4 and passes; teardown spends $0.3 (would be $0.7 on the test's id).
  const t = compiled(['one'], { max_cost_usd: 0.5, teardown: [action('Log out')] });
  const s = setup([done(400_000), done(300_000)], { test: t });
  const res = await runTest({ test: t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink });
  assert.equal(res.status, 'passed', res.message);
  assert.equal(res.teardown?.status, 'passed', res.teardown?.message);
  assert.equal(res.teardown?.skipped, false);
  assert.equal(res.teardown?.reason, undefined);
  assert.equal(s.run.meter.calls('t').length, 1, 'only the test\'s own call is on its id');
  assert.equal(s.run.meter.calls('t#teardown').length, 1);
  assert.ok(Math.abs(res.meteredCostUsd - 0.4) < 1e-9);
  assert.ok(Math.abs(res.teardown!.costUsd - 0.3) < 1e-9);
  const report = testBudgetReport(res, s.budget.limits);
  assert.equal(report.cost.exceeded, false);
  assert.ok(Math.abs(report.cost.used - 0.4) < 1e-9, 'the test\'s report uses its own id only');
  assert.equal(report.stop, undefined);
  assert.equal(report.teardown?.stop, undefined);
});

test('teardown after a normal finish is cut off by its own cap, reported on the teardown entry', async () => {
  const t = compiled(['one'], { max_cost_usd: 0.5, teardown: [action('Log out')] });
  const s = setup([done(), tap(600_000), done()], { test: t });
  const res = await runTest({ test: t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink });
  assert.equal(res.status, 'passed');
  assert.equal(res.reason, undefined, 'teardown\'s stop never touches the test');
  assert.equal(res.teardown?.status, 'error');
  assert.equal(res.teardown?.reason, 'budget');
  assert.equal(res.teardown?.budgetScope, 'test');
  const report = testBudgetReport(res, s.budget.limits);
  assert.equal(report.cost.exceeded, false);
  assert.deepEqual(report.teardown?.stop, { reason: 'budget', scope: 'test' });
  assert.match(formatBudgetSummary(report), /\n {2}teardown {2}\$0\.60 {2}0 actions {2}\S+ {2}STOPPED: budget \(test\)$/);
});

test('teardown after a normal finish has its own timer (teardownTimeoutMs), not the test\'s', async () => {
  const clock = new FakeClock();
  const t = compiled(['one'], { timeout_s: 600, teardown: [action('Log out')] });
  const s = setup([done(), tap()], { test: t, clock });
  const orig = s.driver.observe.bind(s.driver);
  let teardownStarted = false;
  s.driver.waitForStable = async () => {
    if (teardownStarted) return new Promise<never>(() => {});
    return { ...(await orig()), stable: true, waitedMs: 0, polls: 1 };
  };
  const sink: ArtifactSink = { onEvent: (e) => { if (e.type === 'step-start' && e.text === 'Log out') teardownStarted = true; }, finish: () => {} };
  const pending = runTest({ test: t, driver: s.driver, llm: s.factory, budget: s.budget, sink, teardownTimeoutMs: 3_000, graceMs: 20 });
  const res = await driveClock(clock, pending, 500);
  assert.equal(res.status, 'passed');
  assert.equal(res.teardown?.reason, 'timeout');
  assert.match(res.teardown!.message, /timed out after 3000 ms/);
  assert.ok(clock.t < 600_000, 'the test\'s own 600 s timer did not cut teardown');
  const report = testBudgetReport(res, s.budget.limits);
  assert.equal(report.time.exceeded, false);
  assert.deepEqual(report.teardown?.stop, { reason: 'timeout' });
});

test('a run cancel arriving after a timeout, during teardown, stops teardown with reason cancelled', async () => {
  const clock = new FakeClock();
  const runCtl = new AbortController();
  const t = compiled(['one'], { timeout_s: 5, teardown: [action('Log out'), action('Clear data')] });
  const s = setup([tap(), tap(), tap(), tap()], { test: t, clock, signal: runCtl.signal });
  const sink: ArtifactSink = {
    onEvent: (e) => {
      if (e.type !== 'step-start') return;
      if (e.text === 'one') clock.advance(5_000); // the test times out as its step starts
      if (e.text === 'Log out') runCtl.abort(new Error('ctrl-c')); // then the run is cancelled mid-teardown
    },
    finish: () => {},
  };
  const res = await runTest({ test: t, driver: s.driver, llm: s.factory, budget: s.budget, sink, graceMs: 20 });
  assert.equal(res.status, 'error');
  assert.equal(res.reason, 'timeout', 'the test keeps its own reason');
  assert.equal(res.deviceSettled, true);
  assert.equal(res.teardown?.skipped, false);
  assert.equal(res.teardown?.status, 'error');
  assert.equal(res.teardown?.reason, 'cancelled');
  assert.match(res.teardown!.message, /teardown of t cancelled/);
  assert.equal(res.teardown?.steps.length, 1, 'the second teardown step never started');
  assert.equal(s.driver.performed.length, 0);
});

test('teardown: the first stop wins; a cancel after teardown\'s own timeout keeps reason timeout', async () => {
  const clock = new FakeClock();
  const runCtl = new AbortController();
  const t = compiled(['one'], { teardown: [action('Log out')] });
  const s = setup([done(), tap()], { test: t, clock, signal: runCtl.signal });
  const orig = s.driver.observe.bind(s.driver);
  let teardownStarted = false;
  s.driver.waitForStable = async () => {
    if (teardownStarted) {
      clock.advance(1_000); // teardown's timer fires...
      runCtl.abort(new Error('ctrl-c')); // ...then the run is cancelled
      return new Promise<never>(() => {});
    }
    return { ...(await orig()), stable: true, waitedMs: 0, polls: 1 };
  };
  const sink: ArtifactSink = { onEvent: (e) => { if (e.type === 'step-start' && e.text === 'Log out') teardownStarted = true; }, finish: () => {} };
  const pending = runTest({ test: t, driver: s.driver, llm: s.factory, budget: s.budget, sink, teardownTimeoutMs: 1_000, graceMs: 20 });
  const res = await driveClock(clock, pending, 20);
  assert.equal(res.status, 'passed');
  assert.equal(res.teardown?.reason, 'timeout');
});

test('a run cancelled after the test finished but before teardown skips teardown', async () => {
  const runCtl = new AbortController();
  const t = compiled(['one'], { teardown: [action('Log out')] });
  const s = setup([done(), done()], { test: t, signal: runCtl.signal });
  const sink: ArtifactSink = { onEvent: (e) => { if (e.type === 'step-end' && e.step.text === 'one') runCtl.abort(); }, finish: () => {} };
  const res = await runTest({ test: t, driver: s.driver, llm: s.factory, budget: s.budget, sink });
  assert.equal(res.teardown?.skipped, true);
  assert.equal(res.teardown?.reason, 'cancelled');
  assert.equal(s.run.meter.calls('t#teardown').length, 0);
  assert.equal(formatBudgetSummary(testBudgetReport(res, s.budget.limits)).split('\n').at(-1), '  teardown  skipped (cancelled)');
});

test('spec scenario: a real cost stop at max_cost_usd 1 after 31 of 200 actions prints the spec line', async () => {
  const clock = new FakeClock();
  // Ten steps of 3 taps, then one more tap: 31 taps at $0.01 each (done calls are free). The next
  // call, $0.69, brings the test to exactly $1.00.
  const script: FakeStep[] = [];
  for (let i = 0; i < 10; i++) script.push(tap(10_000), tap(10_000), tap(10_000), done(0));
  script.push(tap(10_000), tap(690_000), done(0));
  const t = compiled(Array.from({ length: 11 }, (_, i) => `step ${i}`), { max_cost_usd: 1 });
  const s = setup(script, { test: t, clock });
  const res = await runTest({ test: t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink, graceMs: 20 });
  assert.equal(res.status, 'error', res.message);
  assert.equal(res.reason, 'budget');
  assert.equal(res.budgetScope, 'test');
  assert.equal(res.actionsUsed, 31);
  const line = formatBudgetSummary(testBudgetReport(res, s.budget.limits)).split('\n')[0];
  assert.equal(line, 't  $1.00 / $1.00 (100%)  31/200 actions  0ms / 10m  STOPPED: budget (test)');
});

test('runBudgetReport with a real RunBudget: the run meter is the run spend, teardown included', async () => {
  const t = compiled(['one'], { teardown: [action('Log out')] });
  const s = setup([done(200_000), done(100_000)], { test: t, config: { maxCostUsdPerRun: 1 } });
  const res = await runTest({ test: t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink });
  const run = runBudgetReport([testBudgetReport(res, s.budget.limits), { testId: 'u', notStarted: 'budget' }], s.run);
  assert.ok(Math.abs(run.cost.used - 0.3) < 1e-9);
  assert.equal(run.cost.limit, 1);
  assert.equal(run.cost.exceeded, false);
  assert.ok(Math.abs(run.cost.fraction - 0.3) < 1e-9);
  assert.equal(run.notStartedByRunLimit, 1);
  assert.deepEqual(run.topSpenders.map((x) => x.testId), ['t']);
  assert.equal(formatBudgetSummary(run).split('\n').at(-2), 'run  $0.30 / $1.00 (30%)  0 actions  1 started  1 not started (run limit)');
});

test('the check-only step runs when the steps before it used up the action budget', async () => {
  const offline: ResolvedStep = { kind: 'device', action: { type: 'network', mode: 'offline' }, source };
  const t = compiled(['Tap Refresh'], { steps: [action('Tap Refresh'), offline], expected_state: [action('The offline banner is shown')] });
  const s = setup([tap(), done(), done()], { test: t, config: { caps: { maxActionsPerTest: 1 } } });
  const res = await runTest({ test: t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink });
  assert.equal(res.status, 'passed', res.message);
  assert.deepEqual(res.steps.map((r) => [r.kind, r.status]), [['action', 'passed'], ['device', 'passed'], ['action', 'passed']]);
});

test('the check may only look: an action it wants fails the test, with or without actions left', async () => {
  const offline: ResolvedStep = { kind: 'device', action: { type: 'network', mode: 'offline' }, source };
  for (const steps of [[action('Tap Refresh'), offline], [action('Tap Refresh')]]) {
    for (const maxActionsPerTest of [1, 10]) {
      const t = compiled(['Tap Refresh'], { steps, expected_state: [action('The offline banner is shown')] });
      const s = setup([tap(), done(), tap(), done()], { test: t, config: { caps: { maxActionsPerTest } } });
      const res = await runTest({ test: t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink });
      const at = `${steps.length} steps, max ${maxActionsPerTest}`;
      assert.equal(res.status, 'failed', `${at}: ${res.message}`);
      assert.match(res.message, /may only look, and the model tried to act \(tap\)/, at);
      assert.equal(res.actionsUsed, 1, at);
    }
  }
});

test('the check may wait five times, however many actions the test has left', async () => {
  const offline: ResolvedStep = { kind: 'device', action: { type: 'network', mode: 'offline' }, source };
  const t = compiled(['Tap Refresh'], { steps: [action('Tap Refresh'), offline], expected_state: [action('The offline banner is shown')] });
  const wait = reply({ plan: '[→ step]', think: 'loading', decision: { status: 'act', action: { type: 'wait', seconds: 0.001 } } });
  const run = async (maxActionsPerTest: number, waits: number) => {
    const s = setup([tap(), done(), ...Array.from({ length: waits }, () => wait), done()], { test: t, config: { caps: { maxActionsPerTest } } });
    return runTest({ test: t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink });
  };
  // 0, 1, 2 and 5 actions left for the check: raising the limit never takes a wait away.
  for (const max of [1, 2, 3, 6]) {
    const res = await run(max, 5);
    assert.deepEqual([res.status, res.actionsUsed], ['passed', 1], `max_actions ${max}: ${res.message}`);
    const more = await run(max, 6);
    assert.equal(more.status, 'failed', `max_actions ${max}: ${more.message}`);
    assert.match(more.message, /still waiting after 5 waits/);
  }
});

/** After a tap, shows a toast on the looks named (the first one after it is 1), on no other; `''` draws one the elements do not list. */
class ToastDriver extends FakeDriver {
  private looks = 0;
  private before = 0;
  constructor(private readonly toasts: Record<number, string> = { 1: 'Saved' }) { super(); }
  /** Start over for another run of the same test. */
  reset(): void { this.looks = 0; this.before = this.performed.length; }
  override async observe(): Promise<Observation> {
    const obs = await super.observe();
    // `text@n` sets the screenshot: `@n` alone is a screen whose elements are as they were.
    const [text, n] = (this.performed.length > this.before ? this.toasts[++this.looks] : undefined)?.split('@') ?? [];
    if (text === undefined) return obs;
    if (text === '') return { ...obs, screenshot: shot(Number(n ?? 102)) };
    const toast: UiNode = { index: 2, role: 'android.widget.TextView', text, bounds: { x: 100, y: 2200, width: 400, height: 80 }, enabled: true, children: [] };
    return { ...obs, screenshot: shot(Number(n ?? (text === 'Saved' ? 100 : 101))), hierarchy: [button, toast] };
  }
}

const wait = () => reply({ ...base, decision: { status: 'act', action: { type: 'wait', seconds: 0.001 } } });
const verdictPass = () => reply({ verdict: 'pass', reason: 'the toast was shown', evidence: 'toast' });

/** The text of a model call's user message, images left out. */
const userText = (call: { options: { prompt: unknown } }): string =>
  (call.options.prompt as { role: string; content: string | { type: string; text?: string }[] }[])
    .filter((m) => m.role === 'user')
    .flatMap((m) => (typeof m.content === 'string' ? [m.content] : m.content.map((p) => p.text ?? '')))
    .join('\n');

test('the check after the last step is shown a message that step produced and that is gone since', async () => {
  const t = compiled(['Tap Next'], { expected_state: [action('A "Saved" toast')] });
  const pass = reply({ verdict: 'pass', reason: 'the toast was shown', evidence: 'Saved' });
  for (const verifyExpected of [false, true]) {
    const s = setup([tap(), done(), done(), ...(verifyExpected ? [pass] : [])], { test: t });
    const res = await runTest({ test: t, driver: new ToastDriver(), llm: s.factory, budget: s.budget, sink: s.sink, verifyExpected });
    assert.equal(res.status, 'passed', res.message);
    const look = userText(s.calls[2]!);
    const [earlier, now] = look.split('Current screen:') as [string, string];
    assert.match(earlier, /Screen that action ended on:\n[\s\S]*"Saved"/);
    assert.doesNotMatch(earlier.split('Screen that action ended on:')[0]!, /TextView "Saved"/, 'it was not there before the tap');
    assert.doesNotMatch(now, /TextView "Saved"/, 'it is gone from the screen now');
    assert.match(look, /at most 5 times, up to 30 s each/);
    if (verifyExpected) assert.match(userText(s.calls[3]!), /Screen when the agent finished:\n[\s\S]*"Saved"[\s\S]*Screen now:/);
  }
});

test('the check is shown no earlier screen unless the step right before it acted', async () => {
  const assertStep: ResolvedStep = { kind: 'assert', assert: { visible: 'Next' }, source };
  const expected = { expected_state: [action('A "Saved" toast')] };
  const cases: [string, CompiledTest, FakeStep[]][] = [
    ['an assert comes last', compiled([], { steps: [action('Tap Next'), assertStep], ...expected }), [tap(), done(), done()]],
    ['the last step took no action', compiled(['Tap Next', 'Look'], expected), [tap(), done(), done(), done()]],
  ];
  for (const [name, t, script] of cases) {
    const s = setup(script, { test: t });
    const res = await runTest({ test: t, driver: new ToastDriver(), llm: s.factory, budget: s.budget, sink: s.sink, assertions: async () => ({ passed: true, message: 'ok' }) });
    assert.equal(res.status, 'passed', `${name}: ${res.message}`);
    assert.doesNotMatch(userText(s.calls.at(-1)!), /that action ended on/, name);
  }
});

test('the verifier of a waiting check gets the last step\'s message and one that appears during the wait', async () => {
  const t = compiled(['Tap Next'], { expected_state: [action('A "Saved" toast, then a "Synced" one')] });
  const judged = async (toasts: Record<number, string>) => {
    const s = setup([tap(), done(), wait(), done(), verdictPass()], { test: t });
    const res = await runTest({ test: t, driver: new ToastDriver(toasts), llm: s.factory, budget: s.budget, sink: s.sink, verifyExpected: true });
    assert.equal(res.status, 'passed', res.message);
    return userText(s.calls[4]!);
  };
  // Looks after the tap: the step's own, the check's first, the one after its wait, the verifier's.
  const both = await judged({ 1: 'Saved', 3: 'Synced' });
  // The toast left and another came: each heading says when its screen was on.
  const [before, after] = both.split(/Screen when the agent finished \(seen 2nd\):/) as [string, string];
  const [finished, rest] = after.split('Screen seen while waiting') as [string, string];
  const [late, now] = rest.split('Screen now:') as [string, string];
  assert.match(finished, /TextView "Saved"/);
  assert.match(late, /TextView "Synced"/);
  for (const screen of [before, now]) assert.doesNotMatch(screen, /TextView "(Saved|Synced)"/);

  assert.match(rest, /Screenshot seen while waiting:/);

  // A toast that is only in the pixels, drawn as the loading line goes.
  const drawn = await judged({ 1: 'Saved', 2: 'Loading', 3: '' });
  assert.match(drawn, /Screenshot seen while waiting:/);

  const quiet = await judged({ 1: 'Saved' });
  assert.match(quiet, /Screen when the agent finished:\n[\s\S]*TextView "Saved"/);
  assert.doesNotMatch(quiet, /Screen seen while waiting/);
});

test('a wait that changed nothing leaves the check the message the last action showed', async () => {
  const t = compiled(['Tap Next'], { expected_state: [action('A "Saved" toast')] });
  const s = setup([tap(), wait(), done(), done()], { test: t });
  const res = await runTest({ test: t, driver: new ToastDriver({ 1: 'Saved', 2: 'Saved' }), llm: s.factory, budget: s.budget, sink: s.sink });
  assert.equal(res.status, 'passed', res.message);
  const [earlier, now] = userText(s.calls[3]!).split('Current screen:') as [string, string];
  assert.match(earlier, /Screen that action ended on:\n[\s\S]*TextView "Saved"/);
  assert.doesNotMatch(now, /TextView "Saved"/);
});

/** The part of a check's or a verifier's prompt that holds the screens from after the last action. */
const sinceAction = (text: string): string => {
  const from = text.search(/Screen (that action ended on|after the first wait|when the agent finished|seen while waiting)/);
  return from < 0 ? '' : text.slice(from).split(/Current screen:|Screen now:/)[0]!;
};

test('a message gone during the last step\'s own wait still reaches the check', async () => {
  const t = compiled(['Tap Next'], { expected_state: [action('A "Saved" toast')] });
  // On the screen the tap ended on, gone after the wait; or up between two waits only.
  const cases: [string, Record<number, string>, number][] = [['before the wait', { 1: 'Saved' }, 1], ['between two waits', { 2: 'Saved' }, 2]];
  for (const [name, toasts, waits] of cases) {
    for (const [mode, verifyExpected, profile] of [['flash', false, 'flash'], ['verify-expected', true, 'flash'], ['pro', false, 'pro']] as const) {
      const step = [tap(), ...Array.from({ length: waits }, wait), done()];
      const s = setup([...step, ...(mode === 'pro' ? [verdictPass()] : [done()]), ...(mode === 'verify-expected' ? [verdictPass()] : [])], { test: t });
      const res = await runTest({ test: t, driver: new ToastDriver(toasts), llm: s.factory, budget: s.budget, sink: s.sink, verifyExpected, profile });
      assert.equal(res.status, 'passed', `${name}, ${mode}: ${res.message}`);
      const judged = userText(s.calls.at(-1)!);
      assert.match(sinceAction(judged), /TextView "Saved"/, `${name}, ${mode}`);
      assert.doesNotMatch(judged.slice(0, judged.indexOf(sinceAction(judged))), /TextView "Saved"/, `${name}, ${mode}: not there before the tap`);
    }
  }
});

test('a message up only during an earlier wait of a check still reaches it', async () => {
  const assertStep: ResolvedStep = { kind: 'assert', assert: { visible: 'Next' }, source };
  const expected = { expected_state: [action('A "Saved" toast')] };
  const cases: [string, CompiledTest][] = [
    ['after an action step', compiled(['Tap Next'], expected)],
    ['after an assert', compiled([], { steps: [action('Tap Next'), assertStep], ...expected })],
  ];
  for (const [name, t] of cases) {
    for (const verifyExpected of [false, true]) {
      // Looks after the tap: the step's own, the check's first, one after each wait.
      const s = setup([tap(), done(), wait(), wait(), done(), ...(verifyExpected ? [verdictPass()] : [])], { test: t });
      const res = await runTest({ test: t, driver: new ToastDriver({ 3: 'Saved' }), llm: s.factory, budget: s.budget, sink: s.sink, verifyExpected, assertions: async () => ({ passed: true, message: 'ok' }) });
      assert.equal(res.status, 'passed', `${name}: ${res.message}`);
      assert.match(sinceAction(userText(s.calls[4]!)), /TextView "Saved"/, `${name}: the planner`);
      // With no action of an earlier step to show, the planner is not told of one.
      if (name === 'after an assert') assert.doesNotMatch(userText(s.calls[4]!), /that action/, name);
      if (verifyExpected) assert.match(sinceAction(userText(s.calls[5]!)), /TextView "Saved"/, `${name}: the verifier`);
    }
  }
});

test('a message an earlier step showed does not count as new, however long the waits', async () => {
  const t = compiled(['Tap Next', 'Tap Next again'], { expected_state: [action('A "Saved" toast')] });
  // The first tap's toast is still up when the second step starts, and gone after its tap.
  const s = setup([tap(), done(), tap(), wait(), done(), wait(), wait(), done(), verdictPass()], { test: t });
  const res = await runTest({ test: t, driver: new ToastDriver({ 1: 'Saved', 2: 'Saved' }), llm: s.factory, budget: s.budget, sink: s.sink, verifyExpected: true });
  assert.equal(res.status, 'passed', res.message);
  for (const call of s.calls.slice(5)) assert.doesNotMatch(sinceAction(userText(call)), /TextView "Saved"/);
});

/** The last byte of every image of a model call's user message: a `shot(n)` screenshot reads as n. */
const shotsOf = (call: { options: { prompt: unknown } }): number[] => {
  const bytesIn = (v: unknown): Uint8Array[] => {
    if (v instanceof Uint8Array) return [v];
    if (typeof v === 'string') return v.startsWith('iVBOR') ? [Buffer.from(v, 'base64')] : [];
    return v && typeof v === 'object' ? Object.values(v).flatMap(bytesIn) : [];
  };
  return bytesIn(call.options.prompt).map((bytes) => bytes.at(-1)!);
};

test('a toast drawn only in pixels, seen during a wait, reaches the check', async () => {
  const expected = { expected_state: [action('A "Saved" toast')] };
  const assertStep: ResolvedStep = { kind: 'assert', assert: { visible: 'Next' }, source };
  const afterTap = compiled(['Tap Next'], expected);
  const afterAssert = compiled([], { steps: [action('Tap Next'), assertStep], ...expected });
  const stepAndCheck = (checkWaits: number) => [tap(), done(), ...Array.from({ length: checkWaits }, wait), done()];
  // [name, test, the planner's turns, the look (counted from the tap) the toast is on]
  const cases: [string, CompiledTest, ReturnType<typeof tap>[], number][] = [
    ['during the step\'s own wait', afterTap, [tap(), wait(), wait(), done(), done()], 2],
    ['during the check\'s only wait', afterTap, stepAndCheck(1), 3],
    ['during an earlier wait of the check', afterTap, stepAndCheck(2), 3],
    ['during a wait of a check after an assert', afterAssert, stepAndCheck(2), 3],
    ['during the first wait, which is all there was', afterAssert, stepAndCheck(1), 3],
  ];
  for (const [name, t, turns, look] of cases) {
    for (const verifyExpected of [false, true]) {
      const s = setup([...turns, ...(verifyExpected ? [verdictPass()] : [])], { test: t });
      const res = await runTest({ test: t, driver: new ToastDriver({ [look]: '' }), llm: s.factory, budget: s.budget, sink: s.sink, verifyExpected, assertions: async () => ({ passed: true, message: 'ok' }) });
      assert.equal(res.status, 'passed', `${name}: ${res.message}`);
      const judged = s.calls.at(-1)!;
      // Unless it is still on screen when the check is judged, only the wait's own screenshot has it.
      assert.ok(shotsOf(judged).includes(102), `${name}, ${verifyExpected}: ${shotsOf(judged)}`);
      if (userText(judged).includes('which lists no new element') || userText(judged).includes('list no new element')) {
        assert.match(userText(judged), /Screenshot before (that action|the first wait|the last action):/, `${name}: the screen to compare with`);
      }
    }
  }
});

test('a check is shown the screenshot of the newest screen seen while it waits', async () => {
  // A toast outside the element tree can arrive with a change the list does show.
  const t = compiled([], { steps: [action('Tap Next'), { kind: 'assert', assert: { visible: 'Next' }, source }], expected_state: [action('A "Saved" toast')] });
  const s = setup([tap(), done(), wait(), wait(), wait(), done()], { test: t });
  const res = await runTest({ test: t, driver: new ToastDriver({ 4: 'Loading' }), llm: s.factory, budget: s.budget, sink: s.sink, assertions: async () => ({ passed: true, message: 'ok' }) });
  assert.equal(res.status, 'passed', res.message);
  // The last wait drew nothing new, so this image is the previous screenshot too: sent once, and said so.
  assert.match(userText(s.calls.at(-1)!), /Screenshot seen while waiting since \(your previous screenshot, /);
  assert.equal(shotsOf(s.calls.at(-1)!).filter((n) => n === 101).length, 1, `${shotsOf(s.calls.at(-1)!)}`);
});

/** A toast on some looks, and a canvas over the screen as Flutter or a game draws one: the elements say nothing. */
class CanvasToastDriver extends ToastDriver {
  override async observe(): Promise<Observation> {
    const obs = await super.observe();
    const canvas: UiNode = { index: 3, role: 'android.view.SurfaceView', bounds: { x: 0, y: 300, width: 1080, height: 1800 }, enabled: true, children: [] };
    return { ...obs, hierarchy: [...obs.hierarchy, canvas] };
  }
}

test('a pixel toast stays with the check on the screens #213 dropped it from', async () => {
  const expected = { expected_state: [action('A "Saved" toast')] };
  const assertStep: ResolvedStep = { kind: 'assert', assert: { visible: 'Next' }, source };
  const afterAssert = compiled([], { steps: [action('Tap Next'), assertStep], ...expected });
  const lastStep = compiled(['Tap Next'], expected);
  const stepAndCheck = (checkWaits: number) => [tap(), done(), ...Array.from({ length: checkWaits }, wait), done()];
  // [name, test, the planner's turns, the driver, the screenshot with the toast]
  const cases: [string, CompiledTest, ReturnType<typeof tap>[], FakeDriver, number][] = [
    // Later screens with new elements took the only screenshot.
    ['on the first wait of a check after an assert', afterAssert, stepAndCheck(3), new ToastDriver({ 3: 'Loading@103', 4: 'Syncing@104', 5: 'Done@105' }), 103],
    // On a canvas screen every changed pixel counted as a new element list, of which one kept its screenshot.
    ['on a canvas screen', afterAssert, stepAndCheck(4), new CanvasToastDriver({ 4: '@102', 5: '@103' }), 102],
    // No element changed by the tap, so the screen it ended on was not looked back on.
    ['on the screen the action ended on', lastStep, [tap(), done(), done()], new ToastDriver({ 1: '@102' }), 102],
    ['on the screen the action ended on, then a wait', lastStep, [tap(), wait(), done(), done()], new ToastDriver({ 1: '@102' }), 102],
  ];
  for (const [name, t, turns, driver, toast] of cases) {
    for (const verifyExpected of [false, true]) {
      (driver as ToastDriver).reset();
      const s = setup([...turns, ...(verifyExpected ? [verdictPass()] : [])], { test: t });
      const res = await runTest({ test: t, driver, llm: s.factory, budget: s.budget, sink: s.sink, verifyExpected, assertions: async () => ({ passed: true, message: 'ok' }) });
      assert.equal(res.status, 'passed', `${name}: ${res.message}`);
      assert.ok(shotsOf(s.calls.at(-1)!).includes(toast), `${name}, ${verifyExpected}: ${shotsOf(s.calls.at(-1)!)}`);
    }
  }
});

test('a check is shown the screen from before an action that changed no element on a canvas screen', async () => {
  // There every changed pixel counts as a change, and only the screenshot tells what was drawn before.
  const t = compiled(['Tap Next'], { expected_state: [action('A "Saved" toast')] });
  for (const verifyExpected of [false, true]) {
    const s = setup([tap(), done(), done(), ...(verifyExpected ? [verdictPass()] : [])], { test: t });
    const res = await runTest({ test: t, driver: new CanvasToastDriver({ 1: '@102' }), llm: s.factory, budget: s.budget, sink: s.sink, verifyExpected });
    assert.equal(res.status, 'passed', res.message);
    const shots = shotsOf(s.calls.at(-1)!);
    assert.ok(shots.includes(0) && shots.includes(102), `${verifyExpected}: ${shots}`);
    assert.equal(shots.filter((n) => n === 102).length, 1, `${verifyExpected}: ${shots}`);
  }
});

test('the screen after a check\'s own first wait is listed when it was seen, after the older waited screens', async () => {
  const t = compiled([], { steps: [action('Tap Next'), action('Wait for the list')], expected_state: [action('A "Saved" toast')] });
  // The step waits three times, the check three times: a waited screen is older and one newer than its first.
  const turns = [tap(), done(), wait(), wait(), wait(), done(), wait(), wait(), wait(), done()];
  // Look n, counted from the tap, lists "Screen n": each lists something new.
  const looks = Object.fromEntries(Array.from({ length: 14 }, (_, i) => [i + 1, `Screen ${i + 1}@${101 + i}`]));
  const s = setup([...turns, verdictPass()], { test: t });
  const res = await runTest({ test: t, driver: new ToastDriver(looks), llm: s.factory, budget: s.budget, sink: s.sink, verifyExpected: true });
  assert.equal(res.status, 'passed', res.message);
  // The check's last planner turn and the verifier.
  for (const call of s.calls.slice(-2)) {
    const text = userText(call);
    const listed = [...text.matchAll(/"Screen (\d+)"/g)].map((m) => Number(m[1]));
    assert.match(text, /after (this check's first wait|the first wait of this check)/);
    assert.deepEqual(listed, [...listed].sort((a, b) => a - b));
    assert.match(text, /after (this check's first wait|the first wait of this check)[\s\S]*?"Screen 7"[\s\S]*Screen seen while waiting[\s\S]*"Screen 8"/);
  }
});

/** A line of text that is no control, on screen once the model was asked that many times. */
class MessageDriver extends FakeDriver {
  constructor(private readonly asked: () => number, private readonly from: Record<number, string>) { super(); }
  override async observe(): Promise<Observation> {
    const obs = await super.observe();
    const text = Object.entries(this.from).filter(([n]) => this.asked() >= Number(n)).at(-1)?.[1];
    if (text === undefined) return obs;
    const line: UiNode = { index: 2, role: 'android.widget.TextView', text, bounds: { x: 100, y: 2200, width: 400, height: 80 }, enabled: true, children: [] };
    return { ...obs, screenshot: shot(text === 'Loading' ? 101 : 102), hierarchy: [button, line] };
  }
}

test('a check is given the text of the screen its first wait ended on, though it stays on display', async () => {
  const expected = { expected_state: [action('The upload succeeded')] };
  const waiting = [action('Tap Next'), action('Wait for the list')];
  const asserted = [action('Tap Next'), { kind: 'assert', assert: { visible: 'Next' }, source }] satisfies ResolvedStep[];
  // [name, test, the planner's turns, what is on screen from which question on]
  const cases: [string, CompiledTest, ReturnType<typeof tap>[], Record<number, string>][] = [
    ['after an action', compiled(['Tap Next'], expected), [tap(), done(), wait(), done()], { 3: 'Upload failed' }],
    ['after an assert', compiled([], { steps: asserted, ...expected }), [tap(), done(), wait(), done()], { 3: 'Upload failed' }],
    ['after a step that only waited', compiled([], { steps: waiting, ...expected }), [tap(), done(), wait(), done(), wait(), done()], { 5: 'Upload failed' }],
    ['after a step whose wait saw something else', compiled([], { steps: waiting, ...expected }), [tap(), done(), wait(), done(), wait(), done()], { 3: 'Loading', 5: 'Upload failed' }],
  ];
  for (const [name, t, turns, from] of cases) {
    const s = setup(turns, { test: t });
    const driver = new MessageDriver(() => s.calls.length, from);
    const res = await runTest({ test: t, driver, llm: s.factory, budget: s.budget, sink: s.sink, assertions: async () => ({ passed: true, message: 'ok' }) });
    assert.equal(res.status, 'passed', `${name}: ${res.message}`);
    const text = userText(s.calls.at(-1)!);
    assert.match(text, /"Upload failed"/, `${name}: ${text}`);
    assert.equal(text.match(/"Upload failed"/g)!.length, 1, `${name}: ${text}`);
  }
});

test('a check and the verifier are told the app came back to a screen listed before others', async () => {
  const t = compiled(['Tap Next'], { expected_state: [action('A "Saved" toast')] });
  // Looks after the tap: Alpha twice, Beta, Alpha again, then where the app ends up.
  for (const [last, marked] of [['Gamma@104', 1], ['Alpha@101', 0]] as const) {
    const looks = Object.fromEntries(['Alpha@101', 'Alpha@101', 'Beta@103', 'Alpha@101', ...Array.from({ length: 10 }, () => last)].map((screen, i) => [i + 1, screen]));
    const s = setup([tap(), done(), wait(), wait(), wait(), done(), verdictPass()], { test: t });
    const res = await runTest({ test: t, driver: new ToastDriver(looks), llm: s.factory, budget: s.budget, sink: s.sink, verifyExpected: true });
    assert.equal(res.status, 'passed', res.message);
    // The check's last planner turn and the verifier. The current screen is given last: it needs no mark.
    for (const call of s.calls.slice(-2)) {
      const text = userText(call);
      assert.equal(text.match(/the app came back to it later/g)?.length ?? 0, marked, text);
      if (marked) assert.match(text, /\(the app came back to it later\):\n(?:[^\n]*\n){4}[^\n]*"Alpha"/, text);
    }
  }
});

test('the check after a step that only waited keeps the screenshot of its own first wait', async () => {
  const t = compiled([], { steps: [action('Tap Next'), action('Wait for the list')], expected_state: [action('A "Saved" toast')] });
  const turns = [tap(), done(), wait(), done(), wait(), wait(), wait(), done()];
  // [name, what each look (counted from the tap) shows]
  const cases: [string, Record<number, string>][] = [
    // Later screens with new elements took the only screenshot.
    ['a screen that lists new elements', { 3: 'Loading@101', 5: 'Saved@103', 6: 'Syncing@104', 7: 'Done@105' }],
    // Two later screens drawn differently took both.
    ['a screen that differs only in what is drawn', { 3: 'Loading@101', 5: '@103', 6: '@104', 7: '@105' }],
  ];
  for (const [name, looks] of cases) {
    for (const verifyExpected of [false, true]) {
      const s = setup([...turns, ...(verifyExpected ? [verdictPass()] : [])], { test: t });
      const res = await runTest({ test: t, driver: new ToastDriver(looks), llm: s.factory, budget: s.budget, sink: s.sink, verifyExpected });
      assert.equal(res.status, 'passed', `${name}: ${res.message}`);
      assert.ok(shotsOf(s.calls.at(-1)!).includes(103), `${name}, ${verifyExpected}: ${shotsOf(s.calls.at(-1)!)}`);
    }
  }
});
