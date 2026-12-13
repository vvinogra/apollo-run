// The replay-cache replayer (openspec/changes/add-replay-cache, task 1.3): compiled tests run twice
// through runTest against a stateful fake app (@appolo/agent/testing) with a scripted fake planner;
// the second run replays cached steps without model calls, re-finding each selector on the live screen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CostMeter } from '@appolo/providers';
import { FakeApp, SHOP_APP, fakeLlm, loginApp, reply, type FakeAppSpec, type FakeStep } from '@appolo/agent/testing';
import { MemoryReplayCache, refind, stepKeys, type CacheScope, type CachedStep, type ReplayCache } from '@appolo/replay';
import { SecretVault, type CompiledTest, type ResolvedStep } from '@appolo/spec';
import type { UiNode } from '@appolo/devices';
import { RunBudget, type Clock, type RunBudgetConfig } from './budget.js';
import { formatBudgetSummary, runBudgetReport, testBudgetReport } from './budget-report.js';
import { cacheStepText, type CacheMode } from './recorder.js';
import { runTest, type RunTestInput, type TestEvent, type TestResult } from './run-test.js';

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

/** A counter with two buttons: Next (+1) and a second one (+10) whose text can be changed. */
function counterApp(opts: { doneText?: string; size?: { width: number; height: number } } = {}): FakeAppSpec {
  return {
    appId: SHOP_APP,
    start: 'main',
    ...(opts.size ? { size: opts.size } : {}),
    screens: {
      main: {
        render: (app) => [
          { key: 'count', className: 'android.widget.TextView', id: 'count', text: `Count: ${Number(app.data.count ?? 0)}`, bounds: { x: 0, y: 200, width: 1080, height: 120 } },
          {
            key: 'next', className: 'android.widget.Button', id: 'next', text: 'Next', bounds: { x: 60, y: 600, width: 960, height: 140 },
            onTap: (a) => { a.data.count = Number(a.data.count ?? 0) + 1; },
          },
          {
            key: 'ten', className: 'android.widget.Button', id: 'ten', text: opts.doneText ?? 'Add ten', bounds: { x: 60, y: 900, width: 960, height: 140 },
            onTap: (a) => { a.data.count = Number(a.data.count ?? 0) + 10; },
          },
        ],
      },
    },
  };
}
const probe = new FakeApp(counterApp());
const NEXT = probe.find('next').index;
const TEN = probe.find('ten').index;
const base = { plan: '[→ step]', think: 'thinking' };
const act = (action: unknown): FakeStep => reply({ ...base, decision: { status: 'act', action } });
const tapNext = (): FakeStep => act({ type: 'tap', target: { description: 'the Next button', index: NEXT } });
const tapTen = (): FakeStep => act({ type: 'tap', target: { description: 'the Add ten button', index: TEN } });
const done = (): FakeStep => reply({ ...base, decision: { status: 'done', reason: 'done' } });

const source = { file: 'tests/t.yaml', flows: [] };
const step = (text: string): ResolvedStep => ({ kind: 'action', text, source });
function compiled(steps: ResolvedStep[], extra: Partial<CompiledTest> = {}): CompiledTest {
  return {
    id: 't', name: 't', file: 'tests/t.yaml', relativePath: 't.yaml', tags: [], retries: 0,
    setup: [], steps, expected_state: [], teardown: [], secrets: [], ...extra,
  };
}

interface Run { res: TestResult; calls: number; events: TestEvent[]; app: FakeApp }

/** Run `t` on `app`, advancing the fake clock whenever the test is idle; counts model calls. */
async function run(
  t: CompiledTest,
  planner: FakeStep[],
  input: Partial<RunTestInput> & { budgetConfig?: RunBudgetConfig; runSignal?: AbortSignal } = {},
  app: FakeApp = new FakeApp(counterApp()),
): Promise<Run> {
  const clock = new FakeClock();
  const { budgetConfig, runSignal, ...rest } = input;
  const budget = new RunBudget({ clock, ...(budgetConfig ? { config: budgetConfig } : {}), ...(runSignal ? { signal: runSignal } : {}) }).startTest(t);
  let calls = 0;
  const llm = (meter: CostMeter) => {
    const fake = fakeLlm({ planner, verifier: [] }, { meter });
    return new Proxy(fake.llm, {
      get(target, prop) {
        const v: unknown = Reflect.get(target, prop, target);
        if (typeof v !== 'function') return v;
        return (...args: unknown[]) => {
          calls++;
          return (v as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
  };
  const events: TestEvent[] = [];
  const pending = runTest({
    test: t, driver: app, llm, budget, sink: { onEvent: (e) => events.push(e), finish: () => {} }, appIds: [SHOP_APP], platform: 'android', graceMs: 50, ...rest,
  });
  let settled = false;
  void pending.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < 2_000 && !settled; i++) {
    await new Promise((r) => setImmediate(r));
    if (!settled) clock.advance(100);
  }
  return { res: await pending, calls, events, app };
}

const newStore = (): MemoryReplayCache => new MemoryReplayCache({ warn: () => {} });
const SCOPE: CacheScope = { testId: 't', platform: 'android', appVersion: '1', screen: { width: 1080, height: 2400 } };

test('second run of an unchanged passing test makes no model calls for its steps', async () => {
  const store = newStore();
  const cache = { store, appVersion: '1' };
  const tc = compiled([step('Tap Next'), step('Tap Add ten')]);
  const first = await run(tc, [tapNext(), done(), tapTen(), done()], { cache });
  assert.equal(first.res.status, 'passed', first.res.message);
  assert.ok(first.calls > 0);
  assert.deepEqual(first.res.cache, { hits: 0, misses: 2 });
  const recordedFile = [...store.raw.values()][0];

  const second = await run(tc, [], { cache });
  assert.equal(second.res.status, 'passed', second.res.message);
  assert.equal(second.calls, 0, 'no model call');
  assert.equal(second.app.data.count, 11, 'both taps reached the app');
  assert.deepEqual(second.res.cache, { hits: 2, misses: 0 });
  assert.deepEqual(second.res.steps.map((s) => s.replay?.status), ['hit', 'hit']);
  assert.equal(second.res.actionsUsed, 2);
  assert.equal(second.res.meteredCostUsd, 0);
  const replayed = second.events.filter((e): e is Extract<TestEvent, { type: 'agent' }> => e.type === 'agent');
  assert.ok(replayed.length > 0 && replayed.every((e) => e.source === 'cache'), 'every agent event is marked as replayed');
  assert.deepEqual(replayed.filter((e) => e.event.type === 'act').map((e) => e.index), [0, 1]);
  assert.deepEqual(second.events.filter((e) => e.type === 'replay').map((e) => e.type === 'replay' && [e.index, e.status, e.actions]), [[0, 'hit', 1], [1, 'hit', 1]]);
  // The replayed step's record is what was replayed, and the green run records it again, unchanged.
  assert.deepEqual(second.res.steps[0]!.result!.actions.map((a) => [a.action, a.selector?.id]), [[{ type: 'tap', target: probe.centre('next') }, 'next']]);
  const after = JSON.parse([...store.raw.values()][0]!) as { steps: CachedStep[] };
  const before = JSON.parse(recordedFile!) as { steps: CachedStep[] };
  assert.deepEqual(after.steps.map((s) => [s.key, s.actions.map((a) => a.action)]), before.steps.map((s) => [s.key, s.actions.map((a) => a.action)]));

  const summary = formatBudgetSummary(runBudgetReport([testBudgetReport(second.res, { timeoutMs: 60_000, maxCostUsd: 1, maxActionsPerStep: 25, maxActionsPerTest: 200 })], { maxCostUsd: 1 }));
  assert.match(summary, /^ {2}cache {2}2 replayed {2}0 live$/m);
  assert.match(summary, /^cache {2}2 steps replayed {2}0 live$/m);
});

test('a renamed button misses: only that step calls the model, and the cache is updated', async () => {
  const store = newStore();
  const cache = { store, appVersion: '1' };
  const tc = compiled([step('Tap Next'), step('Tap Add ten')]);
  assert.equal((await run(tc, [tapNext(), done(), tapTen(), done()], { cache })).res.status, 'passed');

  const renamed = new FakeApp(counterApp({ doneText: 'Plus ten' }));
  const second = await run(tc, [tapTen(), done()], { cache }, renamed);
  assert.equal(second.res.status, 'passed', second.res.message);
  assert.equal(second.calls, 2, 'the planner ran for step 2 only (tap, done)');
  assert.deepEqual(second.res.steps.map((s) => s.replay?.status), ['hit', 'miss']);
  assert.match(second.res.steps[1]!.replay!.reason!, /no element matches id "ten", text "Add ten"/);
  assert.equal(renamed.data.count, 11);

  const third = await run(tc, [], { cache }, new FakeApp(counterApp({ doneText: 'Plus ten' })));
  assert.equal(third.calls, 0, 'the green run stored the live path of the renamed step');
  assert.deepEqual(third.res.cache, { hits: 2, misses: 0 });
});

test('editing step 3: steps 1-2 replay, 3 onward run live', async () => {
  const store = newStore();
  const cache = { store, appVersion: '1' };
  const texts = ['Tap Next', 'Tap Next again', 'Tap Next a third time', 'Tap Next a fourth time'];
  assert.equal((await run(compiled(texts.map(step)), [tapNext(), done(), tapNext(), done(), tapNext(), done(), tapNext(), done()], { cache })).res.status, 'passed');

  const edited = [...texts];
  edited[2] = 'Tap Add ten';
  const second = await run(compiled(edited.map(step)), [tapTen(), done(), tapNext(), done()], { cache });
  assert.equal(second.res.status, 'passed', second.res.message);
  assert.deepEqual(second.res.steps.map((s) => s.replay?.status), ['hit', 'hit', 'miss', 'miss']);
  assert.equal(second.calls, 4);
  assert.equal(second.app.data.count, 13);
});

test('a different screen size misses everywhere (it is in the key)', async () => {
  const store = newStore();
  const cache = { store, appVersion: '1' };
  const tc = compiled([step('Tap Next')]);
  assert.equal((await run(tc, [tapNext(), done()], { cache })).res.status, 'passed');
  const tablet = new FakeApp(counterApp({ size: { width: 1600, height: 2560 } }));
  const second = await run(tc, [tapNext(), done()], { cache }, tablet);
  assert.equal(second.res.status, 'passed');
  assert.equal(second.calls, 2);
  assert.deepEqual(second.res.steps[0]!.replay, { status: 'miss', actions: 0, reason: 'no cached entry for this step' });
});

/** Put one entry for step 0 of `texts` under SCOPE. */
async function seed(store: ReplayCache, texts: string[], entry: Omit<CachedStep, 'index' | 'key'>): Promise<void> {
  const keys = stepKeys(SCOPE, texts.map((t) => cacheStepText(step(t))));
  await store.put(SCOPE, [{ index: 0, key: keys[0]!, ...entry }]);
}

test('a selector-less coordinate action replays only on the screen it was recorded on', async () => {
  for (const [screen, hit] of [[{ width: 1080, height: 2400 }, true], [{ width: 1200, height: 2400 }, false]] as const) {
    const store = newStore();
    await seed(store, ['Tap Next'], { screen, actions: [{ action: { type: 'tap', target: probe.centre('next') }, before: 'a', after: 'b' }] });
    const r = await run(compiled([step('Tap Next')]), hit ? [] : [tapNext(), done()], { cache: { store, appVersion: '1' } });
    assert.equal(r.res.status, 'passed', r.res.message);
    assert.equal(r.res.steps[0]!.replay!.status, hit ? 'hit' : 'miss');
    if (!hit) assert.match(r.res.steps[0]!.replay!.reason!, /has no selector and the screen differs/);
    assert.equal(r.app.data.count, 1, 'one tap either way');
  }
});

test('swipes scale from the recorded screen to the live one', async () => {
  const store = newStore();
  await seed(store, ['Scroll'], { screen: { width: 540, height: 1200 }, actions: [{ action: { type: 'swipe', from: { x: 270, y: 960 }, to: { x: 270, y: 240 } }, before: 'a', after: 'b' }] });
  const r = await run(compiled([step('Scroll')]), [], { cache: { store, appVersion: '1' } });
  assert.equal(r.res.status, 'passed', r.res.message);
  assert.deepEqual(r.app.performed, [{ type: 'swipe', from: { x: 540, y: 1920 }, to: { x: 540, y: 480 } }]);
});

test('a secret typed on replay reaches the driver; events and the record keep only the placeholder', async () => {
  const store = newStore();
  const vault = new SecretVault({ password: 'hunter2-secret' });
  const cache = { store, appVersion: '1' };
  const tc = compiled([step('Type ${secrets.password} into the password field')], { secrets: ['password'] });
  const field = new FakeApp(loginApp({ email: 'a@b.c', password: 'hunter2-secret' })).find('password').index;
  const typing = act({ type: 'input_text', text: '${secrets.password}', target: { description: 'the password field', index: field } });
  const first = await run(tc, [typing, done()], { vault, cache }, new FakeApp(loginApp({ email: 'a@b.c', password: 'hunter2-secret' })));
  assert.equal(first.res.status, 'passed', first.res.message);

  const app = new FakeApp(loginApp({ email: 'a@b.c', password: 'hunter2-secret' }));
  const second = await run(tc, [], { vault, cache }, app);
  assert.equal(second.res.status, 'passed', second.res.message);
  assert.equal(second.calls, 0);
  assert.equal(app.fields.password, 'hunter2-secret', 'the device got the value');
  const shown = JSON.stringify({ events: second.events, result: second.res }, (_k, v: unknown) => (v instanceof Uint8Array ? undefined : v));
  assert.doesNotMatch(shown, /hunter2-secret/);
  const typed = second.events.find((e) => e.type === 'agent' && e.event.type === 'act' && e.event.action.type === 'input_text');
  assert.deepEqual(typed?.type === 'agent' && typed.event.type === 'act' && typed.event.action, { type: 'input_text', text: '${secrets.password}' });
  assert.doesNotMatch([...store.raw.values()].join(''), /hunter2-secret/);

  // Without a vault the placeholder cannot be resolved: a miss, never the placeholder typed.
  const noVault = new FakeApp(loginApp({ email: 'a@b.c', password: 'hunter2-secret' }));
  const third = await run(tc, [done()], { cache }, noVault);
  assert.equal(third.res.steps[0]!.replay!.status, 'miss');
  assert.match(third.res.steps[0]!.replay!.reason!, /no vault/);
  assert.ok(!noVault.performed.some((a) => a.type === 'input_text'));
});

test('--no-cache, record and --update-cache never read the cache', async () => {
  const gets: string[] = [];
  const inner = newStore();
  const store: ReplayCache = {
    get: (s, k) => { gets.push(k); return inner.get(s, k); },
    put: (s, e) => inner.put(s, e),
    invalidateFrom: (s, i) => inner.invalidateFrom(s, i),
  };
  const tc = compiled([step('Tap Next')]);
  assert.equal((await run(tc, [tapNext(), done()], { cache: { store, appVersion: '1' } })).res.status, 'passed');
  assert.equal(gets.length, 1);
  gets.length = 0;
  for (const mode of ['record', 'update'] as CacheMode[]) {
    const r = await run(tc, [tapNext(), done()], { cache: { store, mode, appVersion: '1' } });
    assert.equal(r.res.status, 'passed');
    assert.equal(r.calls, 2, `${mode}: the step ran live`);
    assert.equal(r.res.cache, undefined);
  }
  const off = await run(tc, [tapNext(), done()]);
  assert.equal(off.calls, 2);
  assert.deepEqual(gets, []);
});

test('a cached action the policy refuses is a miss and is never sent', async () => {
  const store = newStore();
  await seed(store, ['Tap Next'], { screen: SCOPE.screen!, actions: [{ action: { type: 'home' }, before: 'a', after: 'b' }] });
  const r = await run(compiled([step('Tap Next')]), [tapNext(), done()], { cache: { store, appVersion: '1' } });
  assert.equal(r.res.status, 'passed', r.res.message);
  assert.equal(r.res.steps[0]!.replay!.status, 'miss');
  assert.match(r.res.steps[0]!.replay!.reason!, /refused by policy: home is not allowed/);
  assert.ok(!r.app.performed.some((a) => a.type === 'home'));

  // launch_app of another app, too.
  const store2 = newStore();
  await seed(store2, ['Tap Next'], { screen: SCOPE.screen!, actions: [{ action: { type: 'launch_app', appId: 'com.evil' }, before: 'a', after: 'b' }] });
  const r2 = await run(compiled([step('Tap Next')]), [tapNext(), done()], { cache: { store: store2, appVersion: '1' } });
  assert.match(r2.res.steps[0]!.replay!.reason!, /launch_app on "com.evil" is not allowed/);
});

test('replayed actions count toward max-actions; an entry needing more than is left is a miss', async () => {
  const store = newStore();
  const cache = { store, appVersion: '1' };
  const tc = compiled([step('Tap Next'), step('Tap Next again')]);
  await run(tc, [tapNext(), done(), tapNext(), done()], { cache });
  const r = await run(tc, [], { cache });
  assert.equal(r.res.actionsUsed, 2);
  assert.deepEqual(r.res.steps.map((s) => s.actionsUsed), [1, 1]);

  const store2 = newStore();
  const nextTap = { action: { type: 'tap' as const, target: probe.centre('next') }, selector: { id: 'next', text: 'Next', role: 'button', index: NEXT }, before: 'a', after: 'b' };
  await seed(store2, ['Tap Next three times'], { screen: SCOPE.screen!, actions: [nextTap, nextTap, nextTap] });
  const r2 = await run(compiled([step('Tap Next three times')]), [tapNext(), done()], {
    cache: { store: store2, appVersion: '1' }, budgetConfig: { caps: { maxActionsPerTest: 2 } },
  });
  assert.equal(r2.res.steps[0]!.replay!.status, 'miss');
  assert.match(r2.res.steps[0]!.replay!.reason!, /needs 3 device action\(s\) and 2 are left/);
  assert.equal(r2.res.status, 'passed', r2.res.message);
  assert.equal(r2.res.actionsUsed, 1);
});

test('a miss after some replayed actions runs the rest of the step live from the current screen', async () => {
  const store = newStore();
  const nextTap = { action: { type: 'tap' as const, target: probe.centre('next') }, selector: { id: 'next', text: 'Next', role: 'button', index: NEXT }, before: 'a', after: 'b' };
  const gone = { action: { type: 'tap' as const, target: { x: 10, y: 10 } }, selector: { id: 'gone', text: 'Gone' }, before: 'a', after: 'b' };
  await seed(store, ['Tap Next then Add ten'], { screen: SCOPE.screen!, actions: [nextTap, gone] });
  const r = await run(compiled([step('Tap Next then Add ten')]), [tapTen(), done()], { cache: { store, appVersion: '1' } });
  assert.equal(r.res.status, 'passed', r.res.message);
  assert.deepEqual(r.res.steps[0]!.replay, { status: 'miss', actions: 1, reason: 'action 2 (tap): no element matches id "gone", text "Gone"' });
  assert.equal(r.app.data.count, 11);
  assert.deepEqual(r.res.steps[0]!.result!.actions.map((a) => a.selector?.id), ['next', 'ten']);
  assert.equal(r.res.actionsUsed, 2);
  assert.equal(r.calls, 2);
});

test('a driver failure during replay runs the step live and the step is not recorded', async () => {
  const store = newStore();
  const cache = { store, appVersion: '1' };
  const tc = compiled([step('Tap Next')]);
  await run(tc, [tapNext(), done()], { cache });
  let thrown = false;
  const app = new FakeApp(counterApp(), { beforePerform: () => { if (!thrown) { thrown = true; throw new Error('driver refused'); } } });
  const r = await run(tc, [tapNext(), done()], { cache }, app);
  assert.equal(r.res.status, 'passed', r.res.message);
  assert.match(r.res.steps[0]!.replay!.reason!, /the driver failed \(driver refused\)/);
  const files = [...store.raw.values()].map((t) => JSON.parse(t) as { steps: CachedStep[] });
  assert.deepEqual(files.flatMap((f) => f.steps), [], 'the detoured step was not stored and its old entry is gone');
});

test('a cancel between replayed actions stops the replay: nothing more is sent', async () => {
  const store = newStore();
  const nextTap = { action: { type: 'tap' as const, target: probe.centre('next') }, selector: { id: 'next', text: 'Next', role: 'button', index: NEXT }, before: 'a', after: 'b' };
  await seed(store, ['Tap Next twice'], { screen: SCOPE.screen!, actions: [nextTap, nextTap] });
  const ctrl = new AbortController();
  const app = new FakeApp(counterApp(), { afterPerform: () => ctrl.abort() });
  const r = await run(compiled([step('Tap Next twice')]), [], { cache: { store, appVersion: '1' }, runSignal: ctrl.signal }, app);
  assert.equal(r.res.status, 'error');
  assert.equal(r.res.reason, 'cancelled');
  assert.equal(app.performed.length, 1);
  assert.equal(r.calls, 0);
});

test('the step carrying the expected-state check replays its actions, then runs the check live', async () => {
  const store = newStore();
  const cache = { store, appVersion: '1' };
  const tc = compiled([step('Tap Next'), step('Tap Add ten')], { expected_state: [step('The counter shows 11')] });
  assert.equal((await run(tc, [tapNext(), done(), tapTen(), done()], { cache })).res.status, 'passed');
  const r = await run(tc, [done()], { cache });
  assert.equal(r.res.status, 'passed', r.res.message);
  assert.deepEqual(r.res.cache, { hits: 2, misses: 0 });
  assert.equal(r.calls, 1, 'one planner call: the check');
  assert.equal(r.app.data.count, 11);
  const plans = r.events.filter((e) => e.type === 'agent' && e.event.type === 'plan');
  assert.deepEqual(plans.map((e) => e.type === 'agent' && [e.index, e.source]), [[1, undefined]]);
});

test('refind: id, text and label must match; index then point break a tie', () => {
  const n = (index: number, extra: Partial<UiNode>): UiNode => ({ index, role: 'button', bounds: { x: 0, y: index * 100, width: 100, height: 100 }, enabled: true, children: [], ...extra });
  const tree = [n(1, { id: 'a', text: 'OK' }), n(2, { id: 'a', text: 'OK' }), n(3, { text: 'Cancel' }), n(4, { id: 'b', text: 'Off', enabled: false })];
  assert.equal(refind({ id: 'a', text: 'OK', index: 2 }, tree).ok && 2, 2);
  const byPoint = refind({ id: 'a', text: 'OK', index: 9 }, tree, { point: { x: 50, y: 150 } });
  assert.equal(byPoint.ok && byPoint.node.index, 1);
  assert.match((refind({ id: 'a', text: 'OK', index: 9 }, tree) as { reason: string }).reason, /2 elements match/);
  assert.match((refind({ id: 'a', text: 'Yes' }, tree) as { reason: string }).reason, /no element matches/);
  assert.equal(refind({ text: 'Cancel', role: 'button' }, tree).ok, true);
  assert.match((refind({ id: 'b' }, tree) as { reason: string }).reason, /disabled/);
  assert.equal(refind({ role: 'button', index: 3 }, tree).ok, false, 'role-only needs the same screen');
  assert.equal(refind({ role: 'button', index: 3 }, tree, { sameScreen: true, point: { x: 5, y: 305 } }).ok, true);
});
