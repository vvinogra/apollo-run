// End to end (openspec/specs/environment-actions; task 1.4 of the archived add-environment-actions
// change): a fake app's fingerprint prompt
// answered by a deterministic `device: {biometric}` step, and by the agent's `biometric` intent only
// when the run opts in (allowBiometrics). Compiled tests run through runTest against a stateful fake
// app (@apollo-run/agent/testing) with a scripted fake planner, on a fake clock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CostMeter } from '@apollo-run/providers';
import type { DriverAction } from '@apollo-run/devices';
import type { Assertion, CompiledTest, ResolvedStep } from '@apollo-run/spec';
import { FakeApp, SHOP_APP, fakeLlm, reply, type FakeAppSpec, type FakeCall, type FakeStep } from '@apollo-run/agent/testing';
import { RunBudget, type Clock } from './budget.js';
import { runTest, type RunTestInput, type TestResult } from './run-test.js';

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

/** A login screen that waits for a fingerprint: a match opens `home`, a non-match shows an error. */
function fingerprintApp(): FakeAppSpec {
  return {
    appId: SHOP_APP,
    start: 'locked',
    screens: {
      locked: {
        render: (app) => [
          { key: 'prompt', className: 'android.widget.TextView', id: 'prompt', text: 'Touch the fingerprint sensor', bounds: { x: 0, y: 400, width: 1080, height: 120 } },
          ...(app.data.rejected ? [{ key: 'error', className: 'android.widget.TextView', id: 'error', text: 'Fingerprint not recognized', bounds: { x: 0, y: 600, width: 1080, height: 120 } }] : []),
        ],
      },
      home: {
        render: () => [{ key: 'welcome', className: 'android.widget.TextView', id: 'welcome', text: 'Welcome back', bounds: { x: 0, y: 400, width: 1080, height: 120 } }],
      },
    },
  };
}

/** The app reacts to the simulated finger as a real one would. */
function newApp(): FakeApp {
  return new FakeApp(fingerprintApp(), {
    afterPerform: (app, action: DriverAction) => {
      if (action.type !== 'biometric') return;
      if (action.result === 'match') app.goTo('home');
      else app.data.rejected = true;
    },
  });
}

const source = { file: 'tests/t.yaml', flows: [] };
const act = (text: string): ResolvedStep => ({ kind: 'action', text, source });
const check = (a: Assertion): ResolvedStep => ({ kind: 'assert', assert: a, source });
const finger = (result: 'match' | 'no_match'): ResolvedStep => ({ kind: 'device', action: { type: 'biometric', result }, source });
function compiled(steps: ResolvedStep[]): CompiledTest {
  return { id: 't', name: 't', file: 'tests/t.yaml', relativePath: 't.yaml', tags: [], retries: 0, setup: [], steps, expected_state: [], teardown: [], secrets: [] };
}

const base = { plan: '[→ step]', think: 'thinking' };
const useFinger = (result: 'match' | 'no_match'): FakeStep => reply({ ...base, decision: { status: 'act', action: { type: 'biometric', result } } });
const done = (): FakeStep => reply({ ...base, decision: { status: 'done', reason: 'unlocked' } });

async function run(t: CompiledTest, planner: FakeStep[], input: Partial<RunTestInput> = {}): Promise<{ res: TestResult; app: FakeApp; calls: FakeCall[] }> {
  const clock = new FakeClock();
  const budget = new RunBudget({ clock }).startTest(t);
  const app = newApp();
  const model: { calls: FakeCall[] } = { calls: [] };
  const llm = (meter: CostMeter) => {
    const fake = fakeLlm({ planner }, { meter });
    model.calls = fake.calls;
    return fake.llm;
  };
  const pending = runTest({ test: t, driver: app, llm, budget, sink: { finish: () => {} }, appIds: [SHOP_APP], platform: 'android', graceMs: 50, ...input });
  let settled = false;
  void pending.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < 2_000 && !settled; i++) {
    await new Promise((r) => setImmediate(r));
    if (!settled) clock.advance(100);
  }
  return { res: await pending, app, calls: model.calls };
}

const biometrics = (app: FakeApp): DriverAction[] => app.performed.filter((a) => a.type === 'biometric');

test('device: biometric match unlocks the app, checked by an assertion, with no model call', async () => {
  const { res, app, calls } = await run(compiled([finger('match'), check({ visible: 'Welcome back' })]), []);
  assert.equal(res.status, 'passed', res.message);
  assert.deepEqual(biometrics(app), [{ type: 'biometric', result: 'match' }]);
  assert.equal(calls.length, 0);
});

test('device: biometric no_match leaves the app locked with its error', async () => {
  const { res, app } = await run(compiled([finger('no_match'), check({ visible: 'Fingerprint not recognized' }), check({ not_visible: 'Welcome back' })]), []);
  assert.equal(res.status, 'passed', res.message);
  assert.deepEqual(biometrics(app), [{ type: 'biometric', result: 'no_match' }]);
});

test('the agent answers the prompt with its biometric intent when the run allows biometrics', async () => {
  const t = compiled([act('Unlock the app with your fingerprint'), check({ visible: 'Welcome back' })]);
  const { res, app } = await run(t, [useFinger('match'), done()], { allow: { allowBiometrics: true } });
  assert.equal(res.status, 'passed', res.message);
  assert.deepEqual(biometrics(app), [{ type: 'biometric', result: 'match' }]);
});

test('without allowBiometrics the agent\'s biometric intent never reaches the device', async () => {
  const t = compiled([act('Unlock the app with your fingerprint')]);
  const { res, app, calls } = await run(t, [useFinger('match')]);
  assert.equal(res.status, 'error');
  assert.match(res.message, /biometric is not allowed/);
  assert.equal(calls.length, 1, 'refused at the first plan');
  assert.deepEqual(biometrics(app), [], 'the device got no biometric action');
});
