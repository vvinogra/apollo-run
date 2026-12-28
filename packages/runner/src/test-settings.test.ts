/** What a test file changes about how runTest runs it: platform-limited steps, waits and limits, push messages. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DeviceInfo, Driver, DriverAction, Observation, StableObservation } from '@apollo-run/devices';
import type { CompiledTest, DeviceStepAction, Platform, ResolvedStep } from '@apollo-run/spec';
import { RunBudget, resolveTestBudget } from './budget.js';
import { runTest, type RunTestInput } from './run-test.js';

class FakeDriver implements Driver {
  readonly performed: DriverAction[] = [];
  readonly device: DeviceInfo;
  constructor(platform: Platform) {
    this.device = { id: platform, platform, kind: platform === 'android' ? 'emulator' : 'simulator', name: platform, osVersion: '1' };
  }
  async observe(): Promise<Observation> {
    const node = { index: 0, text: 'Home', role: 'text_view', bounds: { x: 0, y: 0, width: 100, height: 40 }, enabled: true, children: [] };
    return { screenshot: new Uint8Array([1]), hierarchy: [node], foregroundApp: 'com.example.app', takenAt: 0, screen: { width: 1080, height: 2400 } };
  }
  async waitForStable(): Promise<StableObservation> {
    return { ...(await this.observe()), stable: true, waitedMs: 0, polls: 1 };
  }
  async perform(action: DriverAction): Promise<void> { this.performed.push(action); }
  async startRecording(): Promise<void> {}
  async stopRecording(): Promise<void> {}
  async dispose(): Promise<void> {}
}

const source = { file: 'tests/t.yaml', flows: [] };
const dev = (action: DeviceStepAction, platform?: Platform): ResolvedStep => ({ kind: 'device', action, source, ...(platform ? { platform } : {}) });
const compiled = (extra: Partial<CompiledTest>): CompiledTest => ({
  id: 't', name: 't', file: 'tests/t.yaml', relativePath: 't.yaml', tags: [], retries: 0,
  setup: [], steps: [], expected_state: [], teardown: [], secrets: [], ...extra,
});

async function run(t: CompiledTest, platform: Platform, more: Partial<RunTestInput> = {}) {
  const driver = new FakeDriver(platform);
  const budget = new RunBudget({}).startTest(t);
  const result = await runTest({
    test: t, driver, platform, budget, appIds: ['com.example.app'], sink: { finish: () => {} },
    // Device and assert steps make no model call; runTest only creates the client.
    llm: () => ({}) as ReturnType<Extract<RunTestInput['llm'], (...args: never[]) => unknown>>,
    ...more,
  });
  return { result, driver };
}

test('a step for another platform is not run', async () => {
  const t = compiled({ steps: [dev({ type: 'network', mode: 'offline' }, 'android'), dev({ type: 'biometric', result: 'match' })] });
  const ios = await run(t, 'ios');
  assert.equal(ios.result.status, 'passed', ios.result.message);
  assert.deepEqual(ios.driver.performed.map((a) => a.type), ['biometric']);
  assert.deepEqual(ios.result.steps.map((s) => s.index), [0]);
  const android = await run(t, 'android');
  assert.deepEqual(android.driver.performed.map((a) => a.type), ['set_network', 'biometric']);
});

test('a push step says whether it reached the app', async () => {
  const push = (extra: { androidAction?: string } = {}) => compiled({ steps: [dev({ type: 'push', title: 't', body: 'b', ...extra })] });
  const shell = await run(push(), 'android');
  assert.match(shell.result.steps[0]!.message, /posted by the shell.*not delivered to com\.example\.app.*android_action/);
  assert.match(shell.result.steps[0]!.warning ?? '', /com\.example\.app never received the push.*android_action/);
  const broadcast = await run(push({ androidAction: 'com.example.OPEN' }), 'android');
  assert.equal(broadcast.result.steps[0]!.message, 'push notification sent to com.example.app');
  const ios = await run(push(), 'ios');
  assert.equal(ios.result.steps[0]!.message, 'push notification sent to com.example.app');
  assert.deepEqual([broadcast, ios].map((r) => r.result.steps[0]!.warning), [undefined, undefined]);
});

test('a test sets how long its assertions wait', async () => {
  const t = compiled({ steps: [{ kind: 'assert', assert: { visible: 'Never' }, source }], assert_timeout_s: 0.05 });
  const started = Date.now();
  const { result } = await run(t, 'android');
  assert.equal(result.status, 'failed', result.message);
  assert.ok(Date.now() - started < 3_000, 'the 5 s default was not used');
});

test('a test raises its per-step action cap and sets its teardown time, within the run caps', () => {
  const steps = [{ kind: 'action' }, { kind: 'action' }];
  assert.equal(resolveTestBudget({ steps, max_actions_per_step: 40 }).maxActionsPerStep, 40);
  assert.equal(resolveTestBudget({ steps, max_actions_per_step: 40 }, { caps: { maxActionsPerStep: 30 } }).maxActionsPerStep, 30);
  assert.equal(resolveTestBudget({ steps }).maxActionsPerStep, 25);
  assert.equal(resolveTestBudget({ steps }).teardownTimeoutMs, undefined);
  assert.equal(resolveTestBudget({ steps, teardown_timeout_s: 90 }).teardownTimeoutMs, 90_000);
  assert.equal(resolveTestBudget({ steps, teardown_timeout_s: 90 }, { caps: { timeoutS: 60 } }).teardownTimeoutMs, 60_000);
  assert.equal(resolveTestBudget({ steps }).teardownMaxCostUsd, undefined);
  assert.equal(resolveTestBudget({ steps, teardown_max_cost_usd: 2 }).teardownMaxCostUsd, 2);
  assert.equal(resolveTestBudget({ steps, teardown_max_cost_usd: 2 }, { caps: { maxCostUsd: 1 } }).teardownMaxCostUsd, 1);
  assert.throws(() => resolveTestBudget({ steps, teardown_max_cost_usd: 0 }), /test\.teardown_max_cost_usd must be a positive dollar amount/);
});
