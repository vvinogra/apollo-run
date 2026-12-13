// End-to-end tests of deterministic assertions deciding test verdicts
// (openspec/changes/add-deterministic-assertions): compiled tests run through runTest and the
// default assertion runner against a stateful fake app (@appolo/agent/testing) with a scripted fake
// planner. Time is a fake clock, so the assertion's poll interval and timeout are deterministic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CostMeter } from '@appolo/providers';
import { SecretVault, type Assertion, type CompiledTest, type ResolvedStep } from '@appolo/spec';
import { FakeApp, SHOP_APP, fakeLlm, reply, type FakeAppHooks, type FakeAppSpec, type FakeCall, type FakeStep } from '@appolo/agent/testing';
import { RunBudget, type Clock } from './budget.js';
import { runTest, type ArtifactSink, type RunTestInput, type TestEvent, type TestResult } from './run-test.js';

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
  advance(ms: number): void {
    this.t += ms;
    for (const [id, tm] of [...this.timers].sort((a, b) => a[1].at - b[1].at)) {
      if (tm.at > this.t) break;
      this.timers.delete(id);
      tm.fn();
    }
  }
}

/** A counter screen; `Ready` shows once `app.data.ready` is set. */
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
          ...(app.data.ready ? [{ key: 'ready', className: 'android.widget.TextView', id: 'ready', text: 'Ready', bounds: { x: 0, y: 900, width: 1080, height: 120 } }] : []),
        ],
      },
    },
  };
}
const NEXT = new FakeApp(counterApp()).find('next').index;

const base = { plan: '[→ step]', think: 'thinking' };
const tap = (): FakeStep => reply({ ...base, decision: { status: 'act', action: { type: 'tap', target: { description: 'the Next button', index: NEXT } } } });
const done = (): FakeStep => reply({ ...base, decision: { status: 'done', reason: 'done' } });
const failed = (): FakeStep => reply({ ...base, decision: { status: 'failed', reason: 'error banner shown' } });

const source = { file: 'tests/t.yaml', flows: [] };
const act = (text: string): ResolvedStep => ({ kind: 'action', text, source });
const check = (a: Assertion): ResolvedStep => ({ kind: 'assert', assert: a, source });
function compiled(steps: ResolvedStep[], extra: Partial<CompiledTest> = {}): CompiledTest {
  return {
    id: 't', name: 't', file: 'tests/t.yaml', relativePath: 't.yaml', tags: [], retries: 0,
    setup: [], steps, expected_state: [], teardown: [], secrets: [], ...extra,
  };
}

interface Ran { res: TestResult; app: FakeApp; clock: FakeClock; calls: FakeCall[]; events: TestEvent[] }

/** Run `t` on a fresh fake app, advancing the fake clock 100 ms whenever the test is idle. */
async function run(
  t: CompiledTest,
  script: { planner?: FakeStep[]; verifier?: FakeStep[] },
  opts: { hooks?: (clock: FakeClock) => FakeAppHooks; app?: FakeApp; input?: Partial<RunTestInput> } = {},
): Promise<Ran> {
  const clock = new FakeClock();
  const budget = new RunBudget({ clock }).startTest(t);
  const app = opts.app ?? new FakeApp(counterApp(), opts.hooks?.(clock));
  const model: { calls: FakeCall[] } = { calls: [] };
  const llm = (meter: CostMeter) => {
    const fake = fakeLlm(script, { meter });
    model.calls = fake.calls;
    return fake.llm;
  };
  const events: TestEvent[] = [];
  const sink: ArtifactSink = { onEvent: (e) => events.push(e), finish: () => {} };
  const pending = runTest({ test: t, driver: app, llm, budget, sink, appIds: [SHOP_APP], platform: 'android', graceMs: 50, ...opts.input });
  let settled = false;
  void pending.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < 2_000 && !settled; i++) {
    await new Promise((r) => setImmediate(r));
    if (!settled) clock.advance(100);
  }
  return { res: await pending, app, clock, calls: model.calls, events };
}

test('the planner says done but an expected_state assert fails: the test is failed with cause assertion and a diff', async () => {
  const t = compiled([act('Tap Next')], { expected_state: [check({ text_equals: { target: 'id:count', value: 'Count: 2' } })] });
  const { res, clock } = await run(t, { planner: [tap(), done()] });
  assert.equal(res.status, 'failed');
  assert.equal(res.cause, 'assertion');
  assert.equal(res.reason, undefined);
  assert.match(res.message, /"id:count" has text "Count: 1", expected "Count: 2" after \d+ ms/);
  assert.deepEqual(res.diff, { selector: 'id:count', expected: 'text "Count: 2"', actual: 'text "Count: 1"' });
  assert.deepEqual(res.steps.map((s) => [s.kind, s.status]), [['action', 'passed'], ['assert', 'failed']]);
  assert.equal(res.assertions.length, 1);
  const [a] = res.assertions;
  assert.equal(a!.index, 1);
  assert.equal(a!.phase, 'expected');
  assert.equal(a!.status, 'failed');
  assert.ok(a!.durationMs >= 5_000, `waited the default 5 s timeout, took ${a!.durationMs}`);
  assert.ok(a!.attempts! > 1);
  assert.ok(clock.t < 7_000);
});

test('the verifier says pass but the assert fails: the assertion wins', async () => {
  const t = compiled([act('Tap Next')], { expected_state: [act('The counter went up'), check({ visible: 'Checkout' })] });
  const verdict = reply({ verdict: 'pass', reason: 'counter shows 1', evidence: 'Count: 1' });
  const { res } = await run(t, { planner: [tap(), done()], verifier: [verdict, verdict] }, { input: { profile: 'pro', assertionTimeoutMs: 1_000 } });
  assert.equal(res.steps[0]!.status, 'passed', 'the model passed the step');
  assert.equal(res.status, 'failed');
  assert.equal(res.cause, 'assertion');
  assert.deepEqual(res.diff, { selector: 'Checkout', expected: 'visible', actual: 'not visible' });
});

test('a test with only assert steps makes no model call', async () => {
  const t = compiled([check({ visible: 'Next' }), check({ app_in_foreground: SHOP_APP })]);
  const { res, calls } = await run(t, {});
  assert.equal(res.status, 'passed', res.message);
  assert.equal(calls.length, 0);
  assert.deepEqual(res.assertions.map((a) => a.status), ['passed', 'passed']);
  assert.equal(res.cause, undefined);
});

test('an assert passes once the UI updates within the window', async () => {
  const t = compiled([check({ visible: 'Ready' })]);
  // The element appears 2 s in.
  const hooks = (clock: FakeClock): FakeAppHooks => ({ onStable: (app) => { if (clock.t >= 2_000) app.data.ready = true; } });
  const { res, app } = await run(t, {}, { hooks });
  assert.equal(res.status, 'passed', res.message);
  const [a] = res.assertions;
  assert.equal(a!.status, 'passed');
  assert.ok(a!.attempts! > 1, 'it polled');
  assert.ok(a!.durationMs >= 2_000 && a!.durationMs < 5_000, `passed within the window, took ${a!.durationMs}`);
  assert.equal(app.stableCalls, a!.attempts, 'each observation is a waitForStable');
});

test('an invalid selector is an error with cause assertion; the device is not polled', async () => {
  const t = compiled([check({ visible: 'id:' })]);
  const { res, app } = await run(t, {});
  assert.equal(res.status, 'error');
  assert.equal(res.cause, 'assertion');
  assert.equal(res.reason, undefined);
  assert.match(res.message, /invalid selector: empty value/);
  assert.equal(res.assertions[0]!.status, 'error');
  assert.equal(app.stableCalls, 0);
});

test('a driver that never returns an observation is an error with cause assertion', async () => {
  const app = new FakeApp(counterApp());
  app.waitForStable = async () => { throw new Error('gRPC unavailable'); };
  const t = compiled([check({ visible: 'Next' })]);
  const { res } = await run(t, {}, { app, input: { assertionTimeoutMs: 1_000 } });
  assert.equal(res.status, 'error');
  assert.equal(res.cause, 'assertion');
  assert.match(res.message, /assertion could not be evaluated: observe failed: gRPC unavailable/);
  assert.equal(res.diff, undefined);
});

test('a runner that throws is an error with cause assertion', async () => {
  const t = compiled([check({ visible: 'Next' })]);
  const { res } = await run(t, {}, { input: { assertions: async () => { throw new Error('boom'); } } });
  assert.equal(res.status, 'error');
  assert.equal(res.cause, 'assertion');
  assert.match(res.message, /assertion could not be evaluated: boom/);
});

test('the test timing out mid-assert is a budget stop (timeout), not an assertion verdict', async () => {
  const t = compiled([check({ visible: 'Checkout' })], { timeout_s: 1 });
  const { res } = await run(t, {}, { input: { assertionTimeoutMs: 10_000 } });
  assert.equal(res.status, 'error');
  assert.equal(res.reason, 'timeout');
  assert.equal(res.cause, undefined);
  assert.match(res.message, /timed out after 1000 ms/);
  assert.equal(res.assertions[0]!.status, 'error');
  assert.ok(res.durationMs < 2_000, `stopped at the timeout, took ${res.durationMs}`);
});

test('a run cancel mid-assert ends the test as error/cancelled', async () => {
  const clock = new FakeClock();
  const cancel = new AbortController();
  const t = compiled([check({ visible: 'Checkout' })]);
  const budget = new RunBudget({ clock, signal: cancel.signal }).startTest(t);
  const app = new FakeApp(counterApp(), { onStable: (_a, n) => { if (n === 3) cancel.abort(); } });
  const pending = runTest({ test: t, driver: app, llm: (meter) => fakeLlm({}, { meter }).llm, budget, sink: { finish: () => {} } });
  let settled = false;
  void pending.then(() => { settled = true; });
  for (let i = 0; i < 200 && !settled; i++) {
    await new Promise((r) => setImmediate(r));
    clock.advance(100);
  }
  const res = await pending;
  assert.equal(res.status, 'error');
  assert.equal(res.reason, 'cancelled');
  assert.equal(res.cause, undefined);
});

test('assertions run where they appear in the steps, between actions', async () => {
  const t = compiled([
    act('Tap Next'),
    check({ text_equals: { target: 'id:count', value: 'Count: 1' } }),
    act('Tap Next again'),
    check({ text_equals: { target: 'id:count', value: 'Count: 2' } }),
  ], { expected_state: [check({ visible: 'Next' })] });
  const { res, events } = await run(t, { planner: [tap(), done(), tap(), done()] });
  assert.equal(res.status, 'passed', res.message);
  assert.deepEqual(res.steps.map((s) => s.kind), ['action', 'assert', 'action', 'assert', 'assert']);
  assert.deepEqual(res.assertions.map((a) => [a.index, a.phase, a.status]), [[1, 'steps', 'passed'], [3, 'steps', 'passed'], [4, 'expected', 'passed']]);
  // Each assertion event follows its own step-end and precedes the next step.
  const order = events.flatMap((e) => (e.type === 'step-start' ? [`start ${e.index}`] : e.type === 'assertion' ? [`assert ${e.assertion.index}`] : []));
  assert.deepEqual(order, ['start 0', 'start 1', 'assert 1', 'start 2', 'start 3', 'assert 3', 'start 4', 'assert 4']);
});

test('a passing assertion cannot rescue a failed step: the sequence stops at the failure', async () => {
  const t = compiled([act('Tap Next'), check({ visible: 'Next' })]);
  const { res } = await run(t, { planner: [failed()] });
  assert.equal(res.status, 'failed');
  assert.equal(res.cause, undefined);
  assert.deepEqual(res.assertions, []);
});

test('assertion messages and diffs are scrubbed with the vault', async () => {
  const vault = new SecretVault({ pw: 'hunter2-secret' });
  const t = compiled([check({ text_equals: { target: 'id:count', value: '${secrets.pw}' } })], { secrets: ['pw'] });
  const { res, events } = await run(t, {}, { input: { vault, assertionTimeoutMs: 500 } });
  assert.equal(res.status, 'failed');
  assert.ok(!JSON.stringify(res).includes('hunter2-secret'));
  assert.ok(!JSON.stringify(events).includes('hunter2-secret'));
  assert.equal(res.diff?.expected, 'text "${secrets.pw}"');
  assert.match(res.message, /expected "\$\{secrets\.pw\}"/);
});

test('an assertion without placeholders runs as is, even when a declared secret has no value', async () => {
  // resolveAssertion scopes the vault only for an assertion that uses a placeholder.
  const vault = new SecretVault({ pw: 'hunter2-secret' }, { unavailable: { token: 'APP_TOKEN is not set' } });
  const t = compiled([check({ visible: 'Next' })], { secrets: ['token'] });
  const { res } = await run(t, {}, { input: { vault } });
  assert.equal(res.status, 'passed', res.message);
  assert.deepEqual(res.assertions.map((a) => a.status), ['passed']);
  // One that does use a placeholder still scopes the vault, so the missing secret is an error.
  const t2 = compiled([check({ visible: 'text:${secrets.token}' })], { secrets: ['token'] });
  const { res: res2 } = await run(t2, {}, { input: { vault } });
  assert.deepEqual([res2.status, res2.cause], ['error', 'assertion']);
  assert.match(res2.message, /secret "token" has no value: APP_TOKEN is not set/);
});

/** A profile screen that shows `name` in id:user. */
function profileApp(name: string): FakeApp {
  return new FakeApp({
    appId: SHOP_APP,
    start: 'main',
    screens: {
      main: {
        render: () => [
          { key: 'user', className: 'android.widget.TextView', id: 'user', text: name, bounds: { x: 0, y: 200, width: 1080, height: 120 } },
        ],
      },
    },
  });
}

test('a ${secrets.x} placeholder in an assertion is resolved with the vault; output stays scrubbed', async () => {
  const vault = new SecretVault({ user: 'alice-secret-name', other: 'bob-other-secret' });
  const t = compiled([
    check({ text_equals: { target: 'id:user', value: '${secrets.user}' } }),
    check({ visible: 'text:${secrets.user}' }),
  ], { secrets: ['user'] });
  const { res, events } = await run(t, {}, { app: profileApp('alice-secret-name'), input: { vault } });
  assert.equal(res.status, 'passed', res.message);
  assert.deepEqual(res.assertions.map((a) => a.status), ['passed', 'passed']);
  assert.ok(!JSON.stringify(res).includes('alice-secret-name'));
  assert.ok(!JSON.stringify(events).includes('alice-secret-name'));
  assert.equal(res.assertions[0]!.text, JSON.stringify({ text_equals: { target: 'id:user', value: '${secrets.user}' } }));
  // A secret the test does not reference is refused, not typed in: an assertion error.
  const t2 = compiled([check({ visible: 'text:${secrets.other}' })], { secrets: ['user'] });
  const { res: res2 } = await run(t2, {}, { app: profileApp('bob-other-secret'), input: { vault } });
  assert.equal(res2.status, 'error');
  assert.equal(res2.cause, 'assertion');
  assert.match(res2.message, /secret "other" is not referenced by this test/);
  assert.ok(!JSON.stringify(res2).includes('bob-other-secret'));
});

test('a secret with surrounding spaces on screen is still scrubbed (raw value, before trimming)', async () => {
  const vault = new SecretVault({ pw: 'hunter2pw ' });
  const t = compiled([check({ text_equals: { target: 'id:user', value: 'someone else' } })], { secrets: ['pw'] });
  const { res, events } = await run(t, {}, { app: profileApp('hunter2pw '), input: { vault, assertionTimeoutMs: 500 } });
  assert.equal(res.status, 'failed');
  assert.deepEqual(res.diff, { selector: 'id:user', expected: 'text "someone else"', actual: 'text "${secrets.pw}"' });
  assert.match(res.message, /has text "\$\{secrets\.pw\}"/);
  assert.ok(!JSON.stringify(res).includes('hunter2pw'));
  assert.ok(!JSON.stringify(events).includes('hunter2pw'));
  // And when the expected value is the spaced secret itself.
  const t2 = compiled([check({ text_equals: { target: 'id:user', value: '${secrets.pw}' } })], { secrets: ['pw'] });
  const { res: res2 } = await run(t2, {}, { app: profileApp('someone else'), input: { vault, assertionTimeoutMs: 500 } });
  assert.equal(res2.status, 'failed');
  assert.equal(res2.diff?.expected, 'text "${secrets.pw}"');
  assert.ok(!JSON.stringify(res2).includes('hunter2pw'));
});

test('a failing setup assert ends the test as error/setup with cause assertion; steps do not run', async () => {
  const t = compiled([act('Tap Next')], { setup: [check({ visible: 'Checkout' })] });
  const { res, calls } = await run(t, {}, { input: { assertionTimeoutMs: 500 } });
  assert.equal(res.status, 'error');
  assert.equal(res.reason, 'setup');
  assert.equal(res.cause, 'assertion');
  assert.match(res.message, /^setup step 1/);
  assert.deepEqual(res.diff, { selector: 'Checkout', expected: 'visible', actual: 'not visible' });
  assert.deepEqual(res.assertions.map((a) => [a.phase, a.status]), [['setup', 'failed']]);
  assert.equal(res.steps.length, 1);
  assert.equal(calls.length, 0);
  // A passing setup assert lets the steps run.
  const ok = compiled([act('Tap Next')], { setup: [check({ visible: 'Next' })] });
  const { res: res2 } = await run(ok, { planner: [tap(), done()] });
  assert.equal(res2.status, 'passed', res2.message);
  assert.deepEqual(res2.assertions.map((a) => [a.phase, a.status]), [['setup', 'passed']]);
});

test('teardown asserts never change the verdict', async () => {
  // Passed test, failing teardown assert: still passed; the failure is in teardown only.
  const t = compiled([check({ visible: 'Next' })], { teardown: [check({ visible: 'Checkout' })] });
  const { res, events } = await run(t, {}, { input: { assertionTimeoutMs: 500 } });
  assert.equal(res.status, 'passed', res.message);
  assert.equal(res.cause, undefined);
  assert.equal(res.diff, undefined);
  assert.equal(res.teardown?.status, 'failed');
  assert.deepEqual(res.teardown?.steps.map((s) => [s.kind, s.status]), [['assert', 'failed']]);
  assert.deepEqual(res.assertions.map((a) => a.phase), ['steps'], 'teardown asserts are not in TestResult.assertions');
  assert.ok(events.some((e) => e.type === 'assertion' && e.assertion.phase === 'teardown' && e.assertion.status === 'failed'));
  // Failed test, passing teardown assert: still failed, with the test's own assertion as cause.
  const t2 = compiled([check({ visible: 'Checkout' })], { teardown: [check({ visible: 'Next' })] });
  const { res: res2 } = await run(t2, {}, { input: { assertionTimeoutMs: 500 } });
  assert.equal(res2.status, 'failed');
  assert.equal(res2.cause, 'assertion');
  assert.equal(res2.diff?.selector, 'Checkout');
  assert.equal(res2.teardown?.status, 'passed');
});

test('a bad assertionTimeoutMs is a RangeError before anything runs', async () => {
  for (const assertionTimeoutMs of [0, -1, NaN, Infinity]) {
    const clock = new FakeClock();
    const t = compiled([check({ visible: 'Next' })]);
    const budget = new RunBudget({ clock }).startTest(t);
    const app = new FakeApp(counterApp());
    let finished = 0;
    await assert.rejects(
      runTest({ test: t, driver: app, llm: (meter) => fakeLlm({}, { meter }).llm, budget, sink: { finish: () => { finished++; } }, assertionTimeoutMs }),
      RangeError,
    );
    assert.equal(app.stableCalls, 0);
    assert.equal(finished, 0);
  }
});
