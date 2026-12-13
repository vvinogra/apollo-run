import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DeviceInfo, Driver, DriverAction, Observation, StableObservation, UiNode } from '@appolo/devices';
import { CostMeter, LlmClient } from '@appolo/providers';
import { fakeFactory, promptText, type FakeStep } from '@appolo/providers/dist/test-support/fake.js';
import { SecretVault, type CompiledTest, type ResolvedStep } from '@appolo/spec';
import { RunBudget, type Clock, type RunBudgetConfig } from './budget.js';
import { expectedText, runTest, type ArtifactSink, type TestEvent, type TestResult } from './run-test.js';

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
const failed = () => reply({ ...base, decision: { status: 'failed', reason: 'error banner shown' } });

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
  const pending = runTest({ test: s.t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink });
  await new Promise((r) => setImmediate(r));
  clock.advance(5_000);
  const res = await pending;
  assert.ok(Date.now() - started < 1_000, 'returns promptly after the timeout');
  assert.equal(res.status, 'error');
  assert.equal(res.reason, 'timeout');
  assert.equal(res.budgetScope, undefined);
  assert.match(res.message, /timed out after 5000 ms/);
  assert.equal(res.steps.length, 1);
  assert.equal(res.steps[0]!.status, 'error');
  assert.deepEqual(s.finished, [res]);
  assert.equal(clock.pending, 0, 'the budget was disposed');
});

test('a short real timeout also aborts a driver that ignores its signal', async () => {
  const s = setup([tap()], { test: compiled(['Open the next page'], { timeout_s: 0.05 }) });
  s.driver.hang = true;
  const started = Date.now();
  // The budget's timer is unref'd and the hung driver holds nothing open: keep the loop alive meanwhile.
  const keepAlive = setTimeout(() => {}, 5_000);
  const res = await runTest({ test: s.t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink }).finally(() => clearTimeout(keepAlive));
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

test('a verdict reached by the call that crossed the cost limit is still a budget stop', async () => {
  const s = setup([done(1_000_000)], { test: compiled(['Open the next page'], { max_cost_usd: 0.5 }) });
  const res = await runTest({ test: s.t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink });
  assert.equal(res.status, 'error');
  assert.equal(res.reason, 'budget');
});

test('run cancel: the test ends as error/cancelled', async () => {
  const run = new AbortController();
  const s = setup([tap()], { signal: run.signal });
  s.driver.hang = true;
  const pending = runTest({ test: s.t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink });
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

test('without an assertion runner, a test with an assertion cannot pass', async () => {
  const t = compiled(['one'], { expected_state: [{ kind: 'assert', assert: { visible: 'Checkout' }, source }] });
  const s = setup([done()], { test: t });
  const res = await runTest({ test: t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink });
  assert.equal(res.status, 'error');
  assert.match(res.message, /assertions are not run yet/);
});

test('maxActions is a running total across steps', async () => {
  // Cap 3: step one uses 2 actions, so step two gets 1 and fails when it wants a second.
  const s = setup([tap(), tap(), done(), tap(), tap()], { test: compiled(['one', 'two']), config: { caps: { maxActions: 3 } } });
  const res = await runTest({ test: s.t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink });
  assert.equal(res.status, 'failed');
  assert.match(res.message, /max actions \(1\) reached/);
  assert.equal(s.driver.performed.length, 3);
  assert.equal(res.actionsUsed, 3);
  assert.deepEqual(res.steps.map((r) => r.actionsUsed), [2, 1]);
});

test('a step that starts with no actions left fails without running', async () => {
  const s = setup([tap(), tap(), done()], { test: compiled(['one', 'two']), config: { caps: { maxActions: 2 } } });
  const res = await runTest({ test: s.t, driver: s.driver, llm: s.factory, budget: s.budget, sink: s.sink });
  assert.equal(res.status, 'failed');
  assert.match(res.message, /action budget of 2 used up/);
  assert.equal(s.calls.length, 3);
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
  const pending = runTest({ test: s.t, driver: s.driver, llm: s.factory, budget: s.budget, sink });
  await new Promise((r) => setImmediate(r));
  clock.advance(1_000);
  await pending;
  await new Promise((r) => setImmediate(r));
  assert.equal(afterFinish, 0);
});
