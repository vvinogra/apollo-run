import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { DeviceInfo, Driver, DriverAction, Observation, StableObservation, UiNode } from '@appolo/devices';
import { flashPolicy, intentToAction, runFlashStep, swipePoints, EDGE_INSET, type FlashEvent } from '../flash.js';
import { ActionIntent } from '../intents.js';
import { GroundingError } from '../grounding-converter.js';
import { fakeLlm, node, observation, reply } from './support.js';

const shot = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, n]);
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** A Driver whose screens come from a list (the last one repeats) and that records every action. */
class FakeDriver implements Driver {
  readonly device: DeviceInfo = { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14' };
  readonly performed: DriverAction[] = [];
  readonly signals: (AbortSignal | undefined)[] = [];
  private i = 0;
  constructor(private readonly screens: Observation[], private readonly onPerform?: (a: DriverAction) => void) {}
  async observe(): Promise<Observation> { return this.screens[Math.min(this.i, this.screens.length - 1)]!; }
  async waitForStable(opts?: { signal?: AbortSignal }): Promise<StableObservation> {
    opts?.signal?.throwIfAborted();
    this.signals.push(opts?.signal);
    return { ...(await this.observe()), stable: true, waitedMs: 0, polls: 1 };
  }
  async perform(action: DriverAction, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.signals.push(signal);
    this.performed.push(action);
    this.onPerform?.(action);
    this.i++;
  }
  async startRecording(): Promise<void> {}
  async stopRecording(): Promise<void> {}
  async dispose(): Promise<void> {}
}

const base = { plan: '[→ step]', think: 'thinking' };
const act = (action: unknown) => reply({ ...base, decision: { status: 'act', action } });
const done = (reason = 'Home screen visible') => reply({ ...base, decision: { status: 'done', reason } });
const groundIndex = (index: number) => reply({ reason: 'matches', result: { status: 'index', index } });

const signInButton = node({ index: 4, role: 'android.widget.Button', text: 'Sign in', id: 'com.example:id/sign_in', bounds: { x: 100, y: 200, width: 400, height: 100 } });
const emailField = node({ index: 7, role: 'android.widget.EditText', hint: 'Email', editable: true, bounds: { x: 0, y: 400, width: 1080, height: 120 } });
const login = (): Observation => ({ ...observation([signInButton, emailField]), screenshot: shot(1) });
const typed = (): Observation => ({ ...observation([signInButton, emailField]), screenshot: shot(2) });
const home = (): Observation => ({ ...observation([node({ index: 1, text: 'Hi, Ana' })]), screenshot: shot(3) });

test('completes a goal in two actions, with selectors, hashes, history and summed usage', async () => {
  const { llm, calls } = fakeLlm({
    planner: [
      act({ type: 'input_text', text: 'ana@example.com', clear: true, target: { description: 'the Email field' } }),
      act({ type: 'tap', target: { description: 'the Sign in button', index: 4 } }),
      done(),
    ],
    // The Email field has no index from the planner, so the grounder locates it.
    grounder: [groundIndex(7)],
  });
  const driver = new FakeDriver([login(), typed(), typed(), home()]);
  const events: FlashEvent['type'][] = [];
  const res = await runFlashStep({ goal: 'Sign in as Ana', driver, llm, signal: new AbortController().signal, maxActions: 5, onEvent: (e) => events.push(e.type) });

  assert.equal(res.status, 'passed', res.reason);
  assert.equal(res.reason, 'Home screen visible');
  assert.deepEqual(driver.performed, [
    { type: 'tap', target: { x: 540, y: 460 } },
    { type: 'input_text', text: 'ana@example.com', clear: true },
    { type: 'tap', target: { x: 300, y: 250 } },
  ]);
  assert.deepEqual(res.actions.map((a) => a.selector), [
    { role: 'android.widget.EditText', index: 7 },
    undefined,
    { id: 'com.example:id/sign_in', text: 'Sign in', role: 'android.widget.Button', index: 4 },
  ]);
  assert.equal(res.actions[0]!.before, sha(shot(1)));
  assert.equal(res.actions[2]!.after, sha(shot(3)));
  // 3 planner calls + 1 grounder call at 100 input tokens each from the fake model.
  assert.equal(calls.length, 4);
  assert.equal(res.usage.inputTokens, 400);
  assert.equal(res.usage.outputTokens, 80);
  // The last planner prompt carries the compact history of both actions.
  const lastPlan = JSON.stringify(calls[3]!.options.prompt);
  assert.match(lastPlan, /1\. input_text \\"ana@example.com\\" on the Email field -> done/);
  assert.match(lastPlan, /2\. tap on the Sign in button -> done/);
  assert.deepEqual(events.filter((e) => e !== 'observe'), ['plan', 'ground', 'act', 'act', 'plan', 'ground', 'act', 'plan']);
});

test('a failed verdict from the planner fails the step with its reason', async () => {
  const { llm } = fakeLlm({ planner: [reply({ ...base, decision: { status: 'failed', reason: 'Expected: home. Actual: error 500' } })] });
  const driver = new FakeDriver([login()]);
  const res = await runFlashStep({ goal: 'Sign in', driver, llm, signal: new AbortController().signal, maxActions: 3 });
  assert.equal(res.status, 'failed');
  assert.equal(res.reason, 'Expected: home. Actual: error 500');
  assert.deepEqual(driver.performed, []);
});

test('max actions: the planner judges the last screen, and wanting more fails the step', async () => {
  const back = act({ type: 'back' });
  const { llm, calls } = fakeLlm({ planner: [back, back, back] });
  const driver = new FakeDriver([login()]);
  const res = await runFlashStep({ goal: 'Find settings', driver, llm, signal: new AbortController().signal, maxActions: 2 });
  assert.equal(res.status, 'failed');
  assert.match(res.reason, /max actions \(2\)/);
  assert.equal(driver.performed.length, 2);
  assert.equal(calls.length, 3);
  await assert.rejects(runFlashStep({ goal: 'x', driver, llm, signal: new AbortController().signal, maxActions: 0 }), RangeError);
});

test('the grounder is skipped when the planner gives a listed index or the intent has no target', async () => {
  const { llm, calls } = fakeLlm({
    planner: [act({ type: 'tap', target: { description: 'Sign in', index: 4 } }), act({ type: 'press_key', key: 'enter' }), done()],
  });
  const driver = new FakeDriver([login(), typed(), home()]);
  const res = await runFlashStep({ goal: 'Sign in', driver, llm, signal: new AbortController().signal, maxActions: 5 });
  assert.equal(res.status, 'passed');
  assert.deepEqual(driver.performed, [{ type: 'tap', target: { x: 300, y: 250 } }, { type: 'press_key', key: 'enter' }]);
  assert.equal(calls.length, 3);
  assert.ok(calls.every((c) => c.modelId.includes('planner')));
});

test('a target the grounder cannot find is recorded and the planner tries again', async () => {
  const { llm, calls } = fakeLlm({
    planner: [act({ type: 'tap', target: { description: 'the Settings icon' } }), done('Already on settings')],
    grounder: [reply({ reason: 'no such icon', result: { status: 'not_found' } })],
  });
  const driver = new FakeDriver([login()]);
  const res = await runFlashStep({ goal: 'Open settings', driver, llm, signal: new AbortController().signal, maxActions: 3 });
  assert.equal(res.status, 'passed');
  assert.deepEqual(driver.performed, []);
  assert.match(JSON.stringify(calls[2]!.options.prompt), /tap on the Settings icon -> FAILED: target not found: no such icon/);
});

test('swipe conversion stays inside the screen, and inside a scroll container when one is grounded', () => {
  const screen = { width: 1080, height: 2400 };
  for (const dir of ['up', 'down', 'left', 'right'] as const) {
    const { from, to } = swipePoints(dir, screen);
    for (const p of [from, to]) {
      assert.ok(p.x >= EDGE_INSET && p.x <= screen.width - 1 - EDGE_INSET, `${dir} x=${p.x}`);
      assert.ok(p.y >= EDGE_INSET && p.y <= screen.height - 1 - EDGE_INSET, `${dir} y=${p.y}`);
    }
  }
  assert.deepEqual(swipePoints('up', screen), { from: { x: 540, y: 1920 }, to: { x: 540, y: 480 } });
  // A container hanging off the screen edge is clamped back inside.
  const list = { x: -100, y: 2000, width: 1300, height: 1000 };
  const s = swipePoints('left', screen, list);
  assert.ok(s.from.x <= screen.width - 1 - EDGE_INSET && s.to.x >= EDGE_INSET && s.from.y <= screen.height - 1 - EDGE_INSET);
  const listNode: UiNode = node({ index: 9, role: 'androidx.recyclerview.widget.RecyclerView', scrollable: true, bounds: { x: 0, y: 1000, width: 1080, height: 1000 } });
  const [action] = intentToAction({ type: 'swipe', direction: 'up', target: { description: 'the list', index: null } }, [{ kind: 'planner-index', point: { x: 540, y: 1500 }, index: 9, node: listNode }], observation([listNode]));
  assert.deepEqual(action, { type: 'swipe', from: { x: 540, y: 1800 }, to: { x: 540, y: 1200 } });
  assert.throws(() => intentToAction({ type: 'swipe', direction: 'up', target: null }, [], observation([], null)), GroundingError);
});

test('intentToAction covers drag, pinch, wait and pass-through actions', () => {
  const obs = observation([]);
  const at = (x: number, y: number) => ({ kind: 'point' as const, point: { x, y }, normalized: { x: 0, y: 0 }, reason: '' });
  assert.deepEqual(intentToAction({ type: 'drag', target: { description: 'a', index: null }, to: { description: 'b', index: null } }, [at(10, 20), at(30, 40)], obs), [{ type: 'drag', from: { x: 10, y: 20 }, to: { x: 30, y: 40 } }]);
  assert.deepEqual(intentToAction({ type: 'pinch', scale: 2, target: null }, [], obs), [{ type: 'pinch', center: { x: 540, y: 1200 }, scale: 2 }]);
  assert.deepEqual(intentToAction({ type: 'wait', seconds: 1.5 }, [], obs), [{ type: 'wait', ms: 1500 }]);
  assert.deepEqual(intentToAction({ type: 'deep_link', url: 'app://x' }, [], obs), [{ type: 'deep_link', url: 'app://x' }]);
  assert.throws(() => intentToAction({ type: 'tap', target: { description: 'a', index: null } }, [{ kind: 'not_found', reason: 'gone' }], obs), /not found: gone/);
});

test('abort during a wait ends the step as aborted', async () => {
  const controller = new AbortController();
  const { llm } = fakeLlm({ planner: [act({ type: 'wait', seconds: 30 })] });
  const driver = new FakeDriver([login()]);
  const started = Date.now();
  const res = await runFlashStep({
    goal: 'Wait for load', driver, llm, signal: controller.signal, maxActions: 3,
    onEvent: (e) => { if (e.type === 'act') setImmediate(() => controller.abort()); },
  });
  assert.deepEqual([res.status, res.reason], ['error', 'aborted']);
  assert.ok(Date.now() - started < 5000);
});

test('abort during a planner call ends the step as aborted', async () => {
  const controller = new AbortController();
  const { llm } = fakeLlm({ planner: ['hang'] });
  const driver = new FakeDriver([login()]);
  const res = await runFlashStep({
    goal: 'Sign in', driver, llm, signal: controller.signal, maxActions: 3,
    onEvent: (e) => { if (e.type === 'observe') setImmediate(() => controller.abort()); },
  });
  assert.deepEqual([res.status, res.reason], ['error', 'aborted']);
  assert.deepEqual(driver.performed, []);
  assert.ok(driver.signals.every((s) => s === controller.signal));
});

test('a planner error (no usable action or verdict) ends the step with status error, no loop', async () => {
  const garbage = { text: '{"plan":"x","think":"y","decision":{"status":"act"}}' };
  const { llm, calls } = fakeLlm({ planner: [garbage, garbage, garbage, garbage] });
  const driver = new FakeDriver([login()]);
  const res = await runFlashStep({ goal: 'Sign in', driver, llm, signal: new AbortController().signal, maxActions: 10 });
  assert.equal(res.status, 'error');
  assert.notEqual(res.reason, 'aborted');
  assert.deepEqual(driver.performed, []);
  assert.ok(calls.length <= 3, `plan() was called again after failing (${calls.length} model calls)`);
});

test('a failed device action is recorded in the history and counts toward the cap', async () => {
  const { llm, calls } = fakeLlm({ planner: [act({ type: 'back' }), done('Back on home')] });
  const driver = new FakeDriver([login(), home()], () => { throw new Error('back failed: driver busy'); });
  const res = await runFlashStep({ goal: 'Go back', driver, llm, signal: new AbortController().signal, maxActions: 2 });
  assert.equal(res.status, 'passed');
  assert.deepEqual(res.actions, []);
  assert.match(JSON.stringify(calls[1]!.options.prompt), /back -> FAILED: back failed: driver busy/);
});

test('set_permissions: the planner list becomes the driver object keyed by permission', () => {
  const intent = ActionIntent.parse({
    type: 'set_permissions',
    appId: 'com.example.app',
    permissions: [{ permission: 'camera', state: 'grant' }, { permission: ' location ', state: 'deny' }],
  });
  const [action] = intentToAction(intent, [], observation([]));
  // Typed as the driver's own action, so a change to either shape fails the build here as well.
  const expected: Extract<DriverAction, { type: 'set_permissions' }> = {
    type: 'set_permissions',
    appId: 'com.example.app',
    permissions: { camera: 'grant', location: 'deny' },
  };
  assert.deepEqual(action, expected);
  assert.ok(action && action.type === 'set_permissions' && !Array.isArray(action.permissions));
  // Duplicates are refused by the schema, so no entry can silently override another.
  assert.equal(ActionIntent.safeParse({ ...intent, permissions: [{ permission: 'camera', state: 'grant' }, { permission: 'Camera', state: 'deny' }] }).success, false);
});

test('flashPolicy: only the test app ids, everything outside the app denied unless opted in', () => {
  assert.deepEqual(flashPolicy({ appIds: ['com.example.app'] }), { appIds: ['com.example.app'] });
  assert.deepEqual(flashPolicy({}), { appIds: [] });
  assert.deepEqual(flashPolicy({ appIds: ['a'], allow: { allowDeepLinks: true } }), { appIds: ['a'], allowDeepLinks: true });
});

test('an action the policy refuses ends the step as error, performs nothing and still reports its usage', async () => {
  for (const action of [
    { type: 'deep_link', url: 'https://evil.example' },
    { type: 'set_permissions', appId: 'com.example.app', permissions: [{ permission: 'camera', state: 'grant' }] },
    { type: 'launch_app', appId: 'com.example.app', clearState: true },
    { type: 'launch_app', appId: 'com.other.app' },
    { type: 'home' },
    { type: 'set_locale', locale: 'es-ES' },
  ]) {
    const { llm, calls } = fakeLlm({ planner: [act(action)] });
    const driver = new FakeDriver([login()]);
    const events: FlashEvent[] = [];
    const res = await runFlashStep({
      goal: 'Sign in', driver, llm, signal: new AbortController().signal, maxActions: 3, appIds: ['com.example.app'],
      onEvent: (e) => events.push(e),
    });
    assert.equal(res.status, 'error', action.type);
    assert.match(res.reason, /refused by policy/);
    assert.deepEqual(driver.performed, []);
    assert.equal(calls.length, 1);
    // Charged to the client's meter and reported by the step.
    assert.equal(res.usage.inputTokens, 100);
    assert.deepEqual(res.usage, { inputTokens: llm.total().inputTokens, outputTokens: llm.total().outputTokens, costUsd: llm.total().costUsd });
    assert.ok(events.some((e) => e.type === 'policy-violation'));
    // The planner is told what is allowed.
    assert.match(JSON.stringify(calls[0]!.options.prompt), /deep_link: no/);
  }
});

test('opting in lets the action through', async () => {
  const { llm } = fakeLlm({ planner: [act({ type: 'deep_link', url: 'app://example/login' }), done('Login shown')] });
  const driver = new FakeDriver([login(), typed()]);
  const res = await runFlashStep({
    goal: 'Open login', driver, llm, signal: new AbortController().signal, maxActions: 3,
    appIds: ['com.example.app'], allow: { allowDeepLinks: true },
  });
  assert.equal(res.status, 'passed', res.reason);
  assert.deepEqual(driver.performed, [{ type: 'deep_link', url: 'app://example/login' }]);
});

test('leaving the app under test fails the step after the action, unless allowLeaveApp', async () => {
  const browser = (): Observation => ({ ...observation([node({ index: 1, text: 'Terms' })]), foregroundApp: 'com.android.chrome', screenshot: shot(9) });
  const tapTerms = act({ type: 'tap', target: { description: 'Terms link', index: 4 } });
  {
    const { llm, calls } = fakeLlm({ planner: [tapTerms, done()] });
    const driver = new FakeDriver([login(), browser()]);
    const res = await runFlashStep({ goal: 'Sign in', driver, llm, signal: new AbortController().signal, maxActions: 3, appIds: ['com.example.app'] });
    assert.equal(res.status, 'failed');
    assert.match(res.reason, /left the app under test: "com\.android\.chrome"/);
    assert.equal(res.actions.length, 1);
    assert.equal(calls.length, 1);
  }
  {
    const { llm } = fakeLlm({ planner: [tapTerms, done('Terms open')] });
    const driver = new FakeDriver([login(), browser()]);
    const res = await runFlashStep({
      goal: 'Open terms', driver, llm, signal: new AbortController().signal, maxActions: 3,
      appIds: ['com.example.app'], allow: { allowLeaveApp: true },
    });
    assert.equal(res.status, 'passed', res.reason);
  }
  {
    // An unknown foreground app (empty) is not judged.
    const { llm } = fakeLlm({ planner: [tapTerms, done('ok')] });
    const driver = new FakeDriver([login(), { ...browser(), foregroundApp: '' }]);
    const res = await runFlashStep({ goal: 'x', driver, llm, signal: new AbortController().signal, maxActions: 3, appIds: ['com.example.app'] });
    assert.equal(res.status, 'passed', res.reason);
  }
});

test('a planner index for an element partly off screen taps the centre of its visible part', async () => {
  const half = node({ index: 5, role: 'android.widget.Button', text: 'More', bounds: { x: 980, y: 2300, width: 200, height: 200 } });
  const { llm, calls } = fakeLlm({ planner: [act({ type: 'tap', target: { description: 'More', index: 5 } }), done('ok')] });
  const driver = new FakeDriver([{ ...observation([half]), screenshot: shot(4) }, home()]);
  const res = await runFlashStep({ goal: 'More', driver, llm, signal: new AbortController().signal, maxActions: 3 });
  assert.equal(res.status, 'passed', res.reason);
  assert.deepEqual(driver.performed, [{ type: 'tap', target: { x: 1030, y: 2350 } }]);
  assert.equal(calls.length, 2);
});
