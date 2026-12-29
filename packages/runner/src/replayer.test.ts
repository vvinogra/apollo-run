// The replay-cache replayer and self-heal (openspec/specs/replay-cache; tasks 1.3 and 1.4 of the
// archived change openspec/changes/archive/2026-12-13-add-replay-cache): compiled tests run twice
// through runTest against a stateful fake app (@apollo-run/agent/testing) with a scripted fake planner;
// the second run replays cached steps without model calls, re-finding each selector on the live screen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CostMeter } from '@apollo-run/providers';
import { FakeApp, SHOP_APP, fakeLlm, loginApp, reply, type FakeAppSpec, type FakeStep } from '@apollo-run/agent/testing';
import { CACHE_SCHEMA_VERSION, MemoryReplayCache, parseCacheFile, refind, stepKeys, type CacheScope, type CachedStep, type PutResult, type ReplayCache } from '@apollo-run/replay';
import { SecretVault, type CompiledTest, type ResolvedStep } from '@apollo-run/spec';
import type { FlashEvent, StepAction } from '@apollo-run/agent';
import type { Driver, DriverAction, StableObservation, UiNode } from '@apollo-run/devices';
import { RunBudget, type Clock, type RunBudgetConfig } from './budget.js';
import { formatBudgetSummary, runBudgetReport, testBudgetReport } from './budget-report.js';
import { cacheStepText, healEntry, type CacheMode, type RecordedStep } from './recorder.js';
import { cachedActionProblem, replayStep } from './replayer.js';
import { SinkError, runTest, type RunTestInput, type TestEvent, type TestResult } from './run-test.js';
import { driveClock } from './testing/drive-clock.js';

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
function counterApp(opts: { doneText?: string; nextText?: string; size?: { width: number; height: number } } = {}): FakeAppSpec {
  return {
    appId: SHOP_APP,
    start: 'main',
    ...(opts.size ? { size: opts.size } : {}),
    screens: {
      main: {
        render: (app) => [
          { key: 'count', className: 'android.widget.TextView', id: 'count', text: `Count: ${Number(app.data.count ?? 0)}`, bounds: { x: 0, y: 200, width: 1080, height: 120 } },
          {
            key: 'next', className: 'android.widget.Button', id: 'next', text: opts.nextText ?? 'Next', bounds: { x: 60, y: 600, width: 960, height: 140 },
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

interface Run { res: TestResult; calls: number; requests: unknown[]; events: TestEvent[]; app: FakeApp; /** What `sink.finish` got. */ finished?: TestResult }

/** Run `t` on `app`, advancing the fake clock whenever the test is idle; counts model calls. */
async function run(
  t: CompiledTest,
  planner: FakeStep[],
  input: Partial<RunTestInput> & { /** The clock of a `budget` passed in: the one driven. */ clock?: FakeClock; budgetConfig?: RunBudgetConfig; runSignal?: AbortSignal; verifier?: FakeStep[]; /** Gets `finish` when the sink's finish is called. */ trace?: string[] } = {},
  app: FakeApp = new FakeApp(counterApp()),
): Promise<Run> {
  const { clock = new FakeClock(), budgetConfig, runSignal, verifier, trace, ...rest } = input;
  const budget = new RunBudget({ clock, ...(budgetConfig ? { config: budgetConfig } : {}), ...(runSignal ? { signal: runSignal } : {}) }).startTest(t);
  let calls = 0;
  const requests: unknown[] = [];
  const llm = (meter: CostMeter) => {
    const fake = fakeLlm({ planner, verifier: verifier ?? [] }, { meter });
    return new Proxy(fake.llm, {
      get(target, prop) {
        const v: unknown = Reflect.get(target, prop, target);
        if (typeof v !== 'function') return v;
        return (...args: unknown[]) => {
          calls++;
          requests.push(args[0]);
          return (v as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
  };
  const events: TestEvent[] = [];
  let finished: TestResult | undefined;
  const pending = runTest({
    test: t, driver: app, llm, budget, sink: { onEvent: (e) => events.push(e), finish: (r) => { finished = r; trace?.push('finish'); } }, appIds: [SHOP_APP], platform: 'android', graceMs: 50, ...rest,
  });
  const res = await driveClock(clock, pending, 100);
  return { res, calls, requests, events, app, ...(finished ? { finished } : {}) };
}

const newStore = (): MemoryReplayCache => new MemoryReplayCache({ warn: () => {} });
/** Every entry in the store's files. */
const cachedSteps = (store: MemoryReplayCache): CachedStep[] => [...store.raw.values()].flatMap((t) => (JSON.parse(t) as { steps: CachedStep[] }).steps);
const SCOPE: CacheScope = { testId: 't', platform: 'android', appVersion: '1', screen: { width: 1080, height: 2400 } };

test('second run of an unchanged passing test makes no model calls for its steps', async () => {
  const store = newStore();
  const cache = { store, appVersion: '1' };
  const tc = compiled([step('Tap Next'), step('Tap Add ten')]);
  const first = await run(tc, [tapNext(), done(), tapTen(), done()], { cache });
  assert.equal(first.res.status, 'passed', first.res.message);
  assert.ok(first.calls > 0);
  assert.deepEqual(first.res.cache, { hits: 0, misses: 2, healQueued: 0, healed: 0 });
  const recordedFile = [...store.raw.values()][0];

  const second = await run(tc, [], { cache });
  assert.equal(second.res.status, 'passed', second.res.message);
  assert.equal(second.calls, 0, 'no model call');
  assert.equal(second.app.data.count, 11, 'both taps reached the app');
  assert.deepEqual(second.res.cache, { hits: 2, misses: 0, healQueued: 0, healed: 0 });
  assert.deepEqual(second.res.steps.map((s) => s.replay?.status), ['hit', 'hit']);
  assert.equal(second.res.actionsUsed, 2);
  assert.equal(second.res.meteredCostUsd, 0);
  const replayed = second.events.filter((e): e is Extract<TestEvent, { type: 'agent' }> => e.type === 'agent');
  assert.ok(replayed.length > 0 && replayed.every((e) => e.source === 'cache'), 'every agent event is marked as replayed');
  assert.deepEqual(replayed.filter((e) => e.event.type === 'act').map((e) => e.index), [0, 1]);
  assert.deepEqual(second.events.filter((e) => e.type === 'replay').map((e) => e.type === 'replay' && [e.index, e.status, 'actions' in e ? e.actions : null]), [[0, 'attempt', null], [0, 'hit', 1], [1, 'attempt', null], [1, 'hit', 1]]);
  // The replayed step's record is what was replayed, and the green run records it again, unchanged.
  assert.deepEqual(second.res.steps[0]!.result!.actions.map((a) => [a.action, a.selector?.id]), [[{ type: 'tap', target: probe.centre('next') }, 'next']]);
  const after = JSON.parse([...store.raw.values()][0]!) as { steps: CachedStep[] };
  const before = JSON.parse(recordedFile!) as { steps: CachedStep[] };
  assert.deepEqual(after.steps.map((s) => [s.key, s.actions.map((a) => a.action)]), before.steps.map((s) => [s.key, s.actions.map((a) => a.action)]));

  const summary = formatBudgetSummary(runBudgetReport([testBudgetReport(second.res, { timeoutMs: 60_000, maxCostUsd: 1, maxActionsPerStep: 25, maxActionsPerTest: 200 })], { maxCostUsd: 1 }));
  assert.match(summary, /^ {2}cache {2}2 replayed {2}0 live {2}0 healed$/m);
  assert.match(summary, /^cache {2}2 steps replayed {2}0 live {2}0 healed$/m);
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
  assert.match(second.res.steps[1]!.replay!.reason!, /no visible element matches id "ten", text "Add ten"/);
  assert.equal(renamed.data.count, 11);
  // Self-heal: the missed step's entry was queued when it passed live and written after the test.
  assert.deepEqual(second.res.cache, { hits: 1, misses: 1, healQueued: 1, healed: 1 });
  assert.deepEqual(second.finished?.cache, { hits: 1, misses: 1, healQueued: 1 }, 'the sink got the result before the write');
  const order = second.events.filter((e) => (e.type === 'replay' && e.index === 1) || (e.type === 'step-end' && e.step.index === 1))
    .map((e) => (e.type === 'replay' ? `replay:${e.status}` : e.type));
  assert.deepEqual(order, ['replay:attempt', 'replay:miss', 'step-end', 'replay:heal-queued']);
  const keys = stepKeys(SCOPE, ['Tap Next', 'Tap Add ten'].map((t) => cacheStepText(step(t))));
  const atOne = cachedSteps(store).filter((s) => s.index === 1);
  assert.deepEqual(atOne.map((s) => [s.key, s.actions.map((a) => a.selector?.text)]), [[keys[1], ['Plus ten']]], 'replaced under the same key, not added as a variant');
  const summary = formatBudgetSummary(runBudgetReport([testBudgetReport(second.res, { timeoutMs: 60_000, maxCostUsd: 1, maxActionsPerStep: 25, maxActionsPerTest: 200 })], { maxCostUsd: 1 }));
  assert.match(summary, /^ {2}cache {2}1 replayed {2}1 live {2}1 healed$/m);
  assert.match(summary, /^cache {2}1 steps replayed {2}1 live {2}1 healed$/m);

  const third = await run(tc, [], { cache }, new FakeApp(counterApp({ doneText: 'Plus ten' })));
  assert.equal(third.calls, 0, 'the healed entry replays');
  assert.deepEqual(third.res.cache, { hits: 2, misses: 0, healQueued: 0, healed: 0 });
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

test('--cache off, record and --cache update never read the cache', async () => {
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
  const r = await run(compiled([step('Tap Next')], { stay_in_app: true }), [tapNext(), done()], { cache: { store, appVersion: '1' } });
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
  assert.match(r2.res.steps[0]!.replay!.reason!, /needs 3 action\(s\) and 2 are left/);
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
  assert.deepEqual(r.res.steps[0]!.replay, { status: 'miss', actions: 1, reason: 'action 2 (tap): no visible element matches id "gone", text "Gone"' });
  assert.deepEqual(r.res.cache, { hits: 0, misses: 1, healQueued: 1, healed: 1 });
  assert.equal(r.app.data.count, 11);
  assert.deepEqual(r.res.steps[0]!.result!.actions.map((a) => a.selector?.id), ['next', 'ten']);
  assert.equal(r.res.actionsUsed, 2);
  assert.equal(r.calls, 2);
  // The planner is told what the replay did, so it does not tap Next again.
  assert.match(JSON.stringify(r.requests[0]).replaceAll('\\', ''), /tap on button "Next" -> done \(this step already did it, replayed from an earlier run\)/);
  assert.doesNotMatch(JSON.stringify(r.requests[0]), /this is the first turn/);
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

test('after replayed steps the expected-state check runs live, as a step of its own', async () => {
  const store = newStore();
  const cache = { store, appVersion: '1' };
  const tc = compiled([step('Tap Next'), step('Tap Add ten')], { expected_state: [step('The counter shows 11')] });
  assert.equal((await run(tc, [tapNext(), done(), tapTen(), done(), done()], { cache })).res.status, 'passed');
  const r = await run(tc, [done()], { cache });
  assert.equal(r.res.status, 'passed', r.res.message);
  assert.deepEqual(r.res.cache, { hits: 2, misses: 0, healQueued: 0, healed: 0 });
  assert.equal(r.calls, 1, 'one planner call: the check');
  assert.equal(r.app.data.count, 11);
  const plans = r.events.filter((e) => e.type === 'agent' && e.event.type === 'plan');
  assert.deepEqual(plans.map((e) => e.type === 'agent' && [e.index, e.source]), [[2, undefined]]);
});

/** A `done` that says the goal also asked to check something (PlannerDecision `checks`). */
const doneChecked = (checks: 'now' | 'earlier'): FakeStep => reply({ ...base, decision: { status: 'done', reason: 'checked', checks } });

test('a step that also asks to check something is looked at again after its replay', async () => {
  const store = newStore();
  const cache = { store, appVersion: '1' };
  const tc = compiled([step('Tap Next and check the count is 1')]);
  assert.equal((await run(tc, [tapNext(), doneChecked('now')], { cache })).res.status, 'passed');
  const ok = await run(tc, [done()], { cache });
  assert.equal(ok.res.status, 'passed', ok.res.message);
  assert.deepEqual([ok.calls, ok.res.steps[0]!.replay?.status, ok.app.data.count], [1, 'hit', 1]);
  // The app now shows the wrong thing: the replayed actions alone must not pass it, and the entry
  // the green run rewrote still says to look.
  const wrong = new FakeApp(counterApp());
  wrong.data.count = 4;
  const failed = reply({ ...base, decision: { status: 'failed', reason: 'the count is 5' } });
  const bad = await run(tc, [failed], { cache }, wrong);
  assert.equal(bad.res.status, 'failed', bad.res.message);
  assert.match(bad.res.message, /the count is 5 \(the step's actions were replayed from the replay cache .*rerun with --cache update/);
});

test('a Verify step that only waited is looked at again after its replay', async () => {
  const store = newStore();
  const cache = { store, appVersion: '1' };
  const tc = compiled([step('Verify the count is 0')]);
  const wait = act({ type: 'wait', seconds: 0.001 });
  assert.equal((await run(tc, [wait, doneChecked('now')], { cache })).res.status, 'passed');
  const wrong = new FakeApp(counterApp());
  wrong.data.count = 5;
  const failed = reply({ ...base, decision: { status: 'failed', reason: 'the count is 5' } });
  const bad = await run(tc, [failed], { cache }, wrong);
  assert.deepEqual([bad.res.status, bad.calls, bad.res.steps[0]!.replay?.status], ['failed', 1, 'hit'], bad.res.message);
});

test('an entry with no check of its own does not get one from the expected-state look after its replay', async () => {
  const store = newStore();
  const cache = { store, appVersion: '1' };
  const tc = compiled([step('Tap Next')], { expected_state: [step('The counter shows 1')] });
  const pass = reply({ verdict: 'pass', reason: 'shown', evidence: '1' });
  assert.equal((await run(tc, [tapNext(), done()], { cache, profile: 'pro', verifier: [pass] })).res.status, 'passed');
  const again = await run(tc, [doneChecked('now')], { cache, profile: 'pro', verifier: [pass] });
  assert.deepEqual([again.res.status, again.res.steps[0]!.replay?.status], ['passed', 'hit'], again.res.message);
  assert.deepEqual(cachedSteps(store).map((s) => s.checks), [undefined]);
});

test('a check that could only be seen between actions keeps the step out of the cache', async () => {
  const store = newStore();
  const cache = { store, appVersion: '1' };
  const tc = compiled([step('Tap Next, check the count is 1, then tap Next again')]);
  assert.equal((await run(tc, [tapNext(), tapNext(), doneChecked('earlier')], { cache })).res.status, 'passed');
  assert.deepEqual(cachedSteps(store), []);
  const again = await run(tc, [tapNext(), tapNext(), doneChecked('earlier')], { cache });
  assert.deepEqual([again.res.status, again.res.steps[0]!.replay?.status], ['passed', 'miss'], again.res.message);
});

test('refind: id, text and label must match; index then point break a tie', () => {
  const screen = { width: 1000, height: 1000 };
  const n = (index: number, extra: Partial<UiNode>): UiNode => ({ index, role: 'button', bounds: { x: 0, y: index * 100, width: 100, height: 100 }, enabled: true, children: [], ...extra });
  const tree = [n(1, { id: 'a', text: 'OK' }), n(2, { id: 'a', text: 'OK' }), n(3, { text: 'Cancel' }), n(4, { id: 'b', text: 'Off', enabled: false })];
  assert.equal(refind({ id: 'a', text: 'OK', index: 2 }, tree, { screen }).ok && 2, 2);
  const byPoint = refind({ id: 'a', text: 'OK', index: 9 }, tree, { screen, point: { x: 50, y: 150 } });
  assert.equal(byPoint.ok && byPoint.node.index, 1);
  assert.match((refind({ id: 'a', text: 'OK', index: 9 }, tree, { screen }) as { reason: string }).reason, /2 visible elements match/);
  assert.match((refind({ id: 'a', text: 'Yes' }, tree, { screen }) as { reason: string }).reason, /no visible element matches/);
  assert.equal(refind({ text: 'Cancel', role: 'button' }, tree, { screen }).ok, true);
  assert.match((refind({ id: 'b', text: 'Off' }, tree, { screen }) as { reason: string }).reason, /disabled/);
  assert.equal(refind({ role: 'button', index: 3 }, tree, { screen }).ok, false, 'role-only needs the same screen');
  assert.equal(refind({ role: 'button', index: 3 }, tree, { screen, sameScreen: true, point: { x: 5, y: 305 } }).ok, true);
  assert.equal(refind({ role: 'button', index: 3 }, tree, { screen, sameScreen: true }).ok, false, 'role-only needs the point');
  assert.match((refind({ text: 'Cancel' }, tree, { screen: undefined }) as { reason: string }).reason, /screen size is unknown/);
});

test('refind: hidden and off-screen duplicates are never candidates', () => {
  const screen = { width: 1080, height: 2400 };
  const node = (index: number, y: number, extra: Partial<UiNode> = {}): UiNode => ({ index, role: 'button', id: 'pay', text: 'Pay', bounds: { x: 0, y, width: 200, height: 100 }, enabled: true, children: [], ...extra });
  const hidden = node(1, 100, { visibleToUser: false });
  const offScreen = node(2, 2500);
  const zero = node(4, 300, { bounds: { x: 0, y: 300, width: 0, height: 100 } });
  const halfOff = node(5, 2380);
  const visible = node(3, 600);
  // The visible one present: it is the only candidate, so it wins even with another stored index.
  const hit = refind({ id: 'pay', text: 'Pay', index: 1 }, [hidden, offScreen, visible, zero], { screen });
  assert.equal(hit.ok && hit.node.index, 3);
  // The visible one gone: the hidden, off-screen and zero-size duplicates are a miss, never tapped.
  for (const dup of [hidden, offScreen, zero]) {
    const r = refind({ id: 'pay', text: 'Pay', index: dup.index }, [dup], { screen, point: { x: 100, y: dup.bounds.y + 50 }, sameScreen: true });
    assert.equal(r.ok, false, `node ${dup.index}`);
  }
  // One whose centre is off the screen but which partly shows is a candidate, at its visible part's centre.
  const partly = refind({ id: 'pay', text: 'Pay', index: 5 }, [halfOff], { screen });
  assert.deepEqual(partly.ok && partly.point, { x: 100, y: 2390 });
});

test('refind: a selector with no text and no label needs the recorded point inside the match', () => {
  const screen = { width: 1080, height: 2400 };
  const row = (index: number, y: number): UiNode => ({ index, role: 'button', id: 'delete', bounds: { x: 800, y, width: 200, height: 100 }, enabled: true, children: [] });
  // One row left of a list: the same resource id, but elsewhere than the recorded tap.
  assert.match((refind({ id: 'delete', index: 7 }, [row(7, 1200)], { screen, point: { x: 900, y: 350 } }) as { reason: string }).reason, /not where the action was recorded/);
  assert.equal(refind({ id: 'delete', index: 7 }, [row(7, 1200)], { screen }).ok, false, 'no point: no context, a miss');
  const at = refind({ id: 'delete', index: 7 }, [row(7, 300)], { screen, point: { x: 900, y: 350 } });
  assert.equal(at.ok && at.node.index, 7);
  // A text is context enough: a single match elsewhere is the same element moved.
  const named = refind({ id: 'delete', text: 'Delete' }, [{ ...row(7, 1200), text: 'Delete' }], { screen, point: { x: 900, y: 350 } });
  assert.equal(named.ok, true);
});

/** Why a refind missed ('' for a hit). */
const missReason = (r: ReturnType<typeof refind>): string => (r.ok ? '' : r.reason);
const hintField = (index: number, y: number, extra: Partial<UiNode> = {}): UiNode => ({ index, role: 'text_field', bounds: { x: 60, y, width: 960, height: 140 }, enabled: true, editable: true, children: [], ...extra });

test('refind: an empty field with no id is found by its exact hint where the action was recorded, also after the indices shifted', () => {
  const screen = { width: 1080, height: 2400 };
  const form = [hintField(4, 300, { hint: 'First name' }), hintField(5, 500, { hint: 'Last name' }), hintField(6, 700, { hint: 'Email' }), hintField(7, 900)];
  // Recorded at another index (a node inserted earlier in the tree since) but at the same point: the hint finds the field.
  const last = refind({ hint: 'Last name', role: 'text_field', index: 2 }, form, { screen, point: { x: 540, y: 570 } });
  assert.equal(last.ok && last.node.index, 5);
  assert.deepEqual(last.ok && last.point, { x: 540, y: 570 });
  // Without the hint the same field is found only by index and point on the same screen, as before.
  assert.equal(refind({ role: 'text_field', index: 2 }, form, { screen, point: { x: 540, y: 570 }, sameScreen: true }).ok, false);
  // The only field with the hint, but not where the action was recorded (it moved, or it is another
  // row's field): a hint is static per field template like an id, so a miss, never a guess; no point, a miss too.
  assert.match(missReason(refind({ hint: 'Last name', role: 'text_field', index: 5 }, form, { screen, point: { x: 540, y: 370 } })), /not where the action was recorded/);
  assert.equal(refind({ hint: 'Last name', role: 'text_field', index: 5 }, form, { screen }).ok, false, 'no point: no context, a miss');
  // A filled field keeps its hint: the selector recorded while it was empty still finds it.
  const filled = refind({ hint: 'Email', role: 'text_field', index: 6 }, [form[0]!, { ...form[2]!, text: 'ana@example.com' }], { screen, point: { x: 540, y: 770 } });
  assert.equal(filled.ok && filled.node.index, 6);
  // id and hint: the recorded point is needed exactly as for an id alone; a single match elsewhere is a miss.
  const withId = { id: 'email', hint: 'Email', role: 'text_field', index: 6 };
  assert.match(missReason(refind(withId, [{ ...form[2]!, id: 'email' }], { screen, point: { x: 540, y: 1500 } })), /not where the action was recorded/);
  assert.equal(refind(withId, [{ ...form[2]!, id: 'email' }], { screen }).ok, false, 'no point: no context, a miss');
  const atPoint = refind(withId, [{ ...form[2]!, id: 'email' }], { screen, point: { x: 540, y: 770 } });
  assert.equal(atPoint.ok && atPoint.node.index, 6);
});

test('refind: a hint must equal the node\'s; fields sharing a hint need the stored index and the recorded point on one of them', () => {
  const screen = { width: 1080, height: 2400 };
  const form = [hintField(4, 300, { hint: 'First name' }), hintField(5, 500, { hint: 'Last name' }), hintField(7, 900)];
  // Exact, like text: another hint, another case or a trailing space is not the field, nor is one without a hint.
  for (const hint of ['Phone', 'last name', 'Last name ']) {
    const r = refind({ hint, role: 'text_field', index: 5 }, form, { screen, point: { x: 540, y: 570 }, sameScreen: true });
    assert.match(missReason(r), new RegExp(`no visible element matches hint ${JSON.stringify(hint)}, role text_field, index 5`));
  }
  assert.equal(refind({ hint: 'Last name', role: 'button', index: 5 }, form, { screen, point: { x: 540, y: 570 } }).ok, false, 'the stored role must match too');
  // A text or a label equal to the hint does not make a node without that hint the field.
  for (const extra of [{ text: 'Email' }, { label: 'Email' }]) {
    const r = refind({ hint: 'Email', role: 'text_field', index: 6 }, [hintField(6, 700, extra)], { screen, point: { x: 540, y: 770 }, sameScreen: true });
    assert.match(missReason(r), /no visible element matches hint "Email"/);
  }
  // Two fields share the hint and nothing else tells them apart.
  const twins = [hintField(4, 300, { hint: 'Name' }), hintField(5, 500, { hint: 'Name' })];
  assert.match(missReason(refind({ hint: 'Name', role: 'text_field', index: 2 }, twins, { screen })), /2 visible elements match hint "Name"/);
  assert.equal(refind({ hint: 'Name', role: 'text_field', index: 2 }, twins, { screen, point: { x: 540, y: 1500 } }).ok, false);
  // Unlike a text, neither the stored index alone nor the recorded point alone breaks the tie.
  assert.match(missReason(refind({ hint: 'Name', role: 'text_field', index: 5 }, twins, { screen })), /2 visible elements match hint "Name".*none is both at the recorded index and where the action was recorded/);
  assert.equal(refind({ hint: 'Name', role: 'text_field', index: 2 }, twins, { screen, point: { x: 540, y: 370 } }).ok, false, 'the point alone');
  // Both on one field: that field.
  const both = refind({ hint: 'Name', role: 'text_field', index: 5 }, twins, { screen, point: { x: 540, y: 570 } });
  assert.equal(both.ok && both.node.index, 5);
  // A hidden field or a sliver of one with the hint is never a candidate.
  for (const dup of [hintField(5, 500, { hint: 'Last name', visibleToUser: false }), hintField(5, 2398, { hint: 'Last name' })]) {
    assert.equal(refind({ hint: 'Last name', role: 'text_field', index: 5 }, [dup], { screen, point: { x: 540, y: dup.bounds.y + 1 }, sameScreen: true }).ok, false);
  }
});

test('refind: when the stored index and the recorded point name different matches, a text takes the index; an id, a hint or both miss', () => {
  const screen = { width: 1080, height: 2400 };
  const row = (index: number, y: number, extra: Partial<UiNode>): UiNode => ({ index, role: 'text_field', bounds: { x: 0, y, width: 1080, height: 100 }, enabled: true, children: [], ...extra });
  const point = { x: 540, y: 350 }; // inside the row at index 4
  const pair = (extra: Partial<UiNode>) => [row(3, 100, extra), row(4, 300, extra)];
  // The stored index names row 3, the point lies in row 4.
  const text = refind({ text: 'Delete', role: 'text_field', index: 3 }, pair({ text: 'Delete' }), { screen, point });
  assert.equal(text.ok && text.node.index, 3, 'a text: the index wins');
  assert.match(missReason(refind({ id: 'qty', role: 'text_field', index: 3 }, pair({ id: 'qty' }), { screen, point })), /not where the action was recorded/, 'an id: the index picks row 3, which does not hold the point');
  assert.match(missReason(refind({ hint: 'Qty', role: 'text_field', index: 3 }, pair({ hint: 'Qty' }), { screen, point })), /none is both at the recorded index/);
  assert.match(missReason(refind({ id: 'qty', hint: 'Qty', role: 'text_field', index: 3 }, pair({ id: 'qty', hint: 'Qty' }), { screen, point })), /none is both at the recorded index/);
  // The stored index names no match: the point breaks the tie for a text and an id, never for a hint.
  const textByPoint = refind({ text: 'Delete', role: 'text_field', index: 9 }, pair({ text: 'Delete' }), { screen, point });
  assert.equal(textByPoint.ok && textByPoint.node.index, 4);
  const idByPoint = refind({ id: 'qty', role: 'text_field', index: 9 }, pair({ id: 'qty' }), { screen, point });
  assert.equal(idByPoint.ok && idByPoint.node.index, 4);
  assert.equal(refind({ hint: 'Qty', role: 'text_field', index: 9 }, pair({ hint: 'Qty' }), { screen, point }).ok, false);
  assert.equal(refind({ id: 'qty', hint: 'Qty', role: 'text_field', index: 9 }, pair({ id: 'qty', hint: 'Qty' }), { screen, point }).ok, false);
});

test('one-time code boxes share a hint: a node inserted before them shifts the indices, and replay misses instead of typing in the neighbour', async () => {
  const screen = { width: 1080, height: 2400 };
  const boxes = (first: number): UiNode[] => [0, 1, 2, 3, 4, 5].map((i) => hintField(first + i, 800, { hint: '-', bounds: { x: 60 + i * 160, y: 800, width: 140, height: 160 } }));
  // Recorded: the second box (index 11), tapped at its centre.
  const tapBox = { action: { type: 'tap' as const, target: { x: 290, y: 880 } }, selector: { hint: '-', role: 'text_field', index: 11 }, before: 'a', after: 'b' };
  const unchanged = boxes(10);
  const same = refind(tapBox.selector, unchanged, { screen, point: tapBox.action.target });
  assert.equal(same.ok && same.node.index, 11);
  const r = await replayOn(stubDriver(unchanged).driver, [tapBox]);
  assert.equal(r.kind, 'hit');
  // "Resend in 30s" now comes first in the tree (shown below the boxes): every box's index is one
  // more, so the first box is at the stored index while the second still holds the recorded point.
  const resend: UiNode = { index: 10, role: 'android.widget.TextView', text: 'Resend in 30s', bounds: { x: 60, y: 1100, width: 960, height: 80 }, enabled: true, children: [] };
  const shifted = [resend, ...boxes(11)];
  assert.equal(shifted.find((n) => n.index === 11)!.bounds.x, 60, 'the first box has the stored index');
  assert.match(missReason(refind(tapBox.selector, shifted, { screen, point: tapBox.action.target })), /6 visible elements match hint "-".*none is both at the recorded index/);
  const { driver, performed } = stubDriver(shifted);
  const out = await replayOn(driver, [tapBox]);
  assert.equal(out.kind, 'miss');
  assert.deepEqual(performed, [], 'no box was tapped');
});

test('list rows share an id and a hint: after a scroll, the one row left elsewhere on the screen is a miss', async () => {
  const screen = { width: 1080, height: 2400 };
  const qty = (index: number, y: number): UiNode => hintField(index, y, { id: 'qty', hint: 'Qty', bounds: { x: 800, y, width: 200, height: 120 } });
  // Recorded on the row at y 600; after a scroll the only row left sits lower, at the very same index.
  const tapQty = { action: { type: 'tap' as const, target: { x: 900, y: 660 } }, selector: { id: 'qty', hint: 'Qty', role: 'text_field', index: 12 }, before: 'a', after: 'b' };
  const scrolled = [qty(12, 1400)];
  assert.match(missReason(refind(tapQty.selector, scrolled, { screen, point: tapQty.action.target })), /not where the action was recorded/);
  const { driver, performed } = stubDriver(scrolled);
  const out = await replayOn(driver, [tapQty]);
  assert.equal(out.kind, 'miss');
  assert.match(out.kind === 'miss' ? out.reason : '', /not where the action was recorded/);
  assert.deepEqual(performed, [], 'no row was tapped');
  // The same for a list whose rows have no resource id (the hint alone), and for several rows none of which holds the point.
  const hintOnly = { hint: 'Qty', role: 'text_field', index: 12 };
  assert.match(missReason(refind(hintOnly, scrolled, { screen, point: tapQty.action.target })), /not where the action was recorded/);
  assert.equal(refind(hintOnly, [qty(12, 1400), qty(13, 1600)], { screen, point: tapQty.action.target }).ok, false);
  // Not scrolled: the row is where the action was recorded.
  const row = refind(tapQty.selector, [qty(11, 400), qty(12, 600), qty(13, 800)], { screen, point: tapQty.action.target });
  assert.equal(row.ok && row.node.index, 12);
});

test('a hint with no id: the one visible match at a shifted index is a miss when the hierarchy holds a twin, hidden ones included', async () => {
  const screen = { width: 1080, height: 2400 };
  const qty = (index: number, y: number, extra: Partial<UiNode> = {}): UiNode => hintField(index, y, { hint: 'Qty', bounds: { x: 800, y, width: 200, height: 120 }, ...extra });
  // Recorded on the row at index 12, tapped at its centre. That row is gone (recycled, or the
  // carousel moved on a page): another row's field sits under the point at index 14, and the rest
  // of the list is hidden (off the visible page), so it is the only visible match.
  const tapQty = { action: { type: 'tap' as const, target: { x: 900, y: 660 } }, selector: { hint: 'Qty', role: 'text_field', index: 12 }, before: 'a', after: 'b' };
  const recycled = [qty(14, 600), qty(15, 800, { visibleToUser: false }), qty(16, 1000, { visibleToUser: false })];
  assert.match(missReason(refind(tapQty.selector, recycled, { screen, point: tapQty.action.target })), /not at the recorded index and 3 elements in the hierarchy share its hint/);
  const { driver, performed } = stubDriver(recycled);
  const out = await replayOn(driver, [tapQty]);
  assert.equal(out.kind, 'miss');
  assert.deepEqual(performed, [], 'no row was tapped');
  // At the recorded index the twins do not matter; with no twin (or one of another role) the shifted field is found.
  const same = refind(tapQty.selector, [qty(12, 600), qty(15, 800, { visibleToUser: false })], { screen, point: tapQty.action.target });
  assert.equal(same.ok && same.node.index, 12);
  const alone = refind(tapQty.selector, [qty(14, 600)], { screen, point: tapQty.action.target });
  assert.equal(alone.ok && alone.node.index, 14);
  const otherRole = refind(tapQty.selector, [qty(14, 600), qty(15, 800, { role: 'button', visibleToUser: false })], { screen, point: tapQty.action.target });
  assert.equal(otherRole.ok && otherRole.node.index, 14);
  // With an id the rule does not apply: the id plus the point are the context, as for an id alone.
  const withId = { id: 'qty', ...tapQty.selector };
  const r = refind(withId, recycled.map((n) => ({ ...n, id: 'qty' })), { screen, point: tapQty.action.target });
  assert.equal(r.ok && r.node.index, 14);
});

test('an entry recorded without a hint still parses and replays as before', async () => {
  const entry = entryOf([nextTapAction()]);
  const parsed = parseCacheFile(JSON.stringify({ schema: CACHE_SCHEMA_VERSION, testId: 't', platform: 'android', appVersion: '1', steps: [entry] }));
  assert.ok(parsed.ok);
  assert.deepEqual(parsed.file.steps[0], entry);
  // A hintless selector does not constrain the live node's hint.
  const { driver, performed } = stubDriver([button(NEXT, { hint: 'Press to continue' })]);
  const r = await replayOn(driver, [nextTapAction()]);
  assert.equal(r.kind, 'hit');
  assert.deepEqual(performed, [{ type: 'tap', target: { x: 540, y: 670 } }]);
  // A field recorded before hints (role and index only) still replays on the same screen at the same index, and only there.
  const field: UiNode = { index: 3, role: 'text_field', hint: 'Email', editable: true, bounds: { x: 60, y: 300, width: 960, height: 140 }, enabled: true, children: [] };
  const old = { action: { type: 'tap' as const, target: { x: 540, y: 370 } }, selector: { role: 'text_field', index: 3 }, before: 'a', after: 'b' };
  assert.equal((await replayOn(stubDriver([field]).driver, [old])).kind, 'hit');
  assert.equal((await replayOn(stubDriver([{ ...field, index: 4 }]).driver, [old])).kind, 'miss');
});

/**
 * A sign-up form of two empty fields with no resource id, told apart only by their hints. `notice`:
 * a node before the fields in the tree, either a banner above the form that moves it down, or a
 * note below it that only shifts the fields' indices.
 */
function signUpApp(opts: { notice?: 'above' | 'below' } = {}): FakeAppSpec {
  const top = opts.notice === 'above' ? 300 : 0;
  return {
    appId: SHOP_APP,
    start: 'main',
    screens: {
      main: {
        render: () => [
          ...(opts.notice ? [{ key: 'notice', className: 'android.widget.TextView', text: 'Welcome back', bounds: { x: 0, y: opts.notice === 'above' ? 200 : 2000, width: 1080, height: 200 } }] : []),
          { key: 'first', className: 'android.widget.EditText', hint: 'First name', field: 'first', bounds: { x: 60, y: 500 + top, width: 960, height: 140 } },
          { key: 'last', className: 'android.widget.EditText', hint: 'Last name', field: 'last', bounds: { x: 60, y: 700 + top, width: 960, height: 140 } },
        ],
      },
    },
  };
}

/** Records "Type Lovelace as the last name" on the plain sign-up form; returns the store and the test. */
async function recordSignUp() {
  const store = newStore();
  const cache = { store, appVersion: '1' };
  const tc = compiled([step('Type Lovelace as the last name')]);
  const probeSignUp = new FakeApp(signUpApp());
  const typeLast = act({ type: 'input_text', text: 'Lovelace', target: { description: 'the Last name field', index: probeSignUp.find('last').index } });
  const first = await run(tc, [typeLast, done()], { cache }, probeSignUp);
  assert.equal(first.res.status, 'passed', first.res.message);
  assert.deepEqual(cachedSteps(store)[0]!.actions[0]!.selector, { hint: 'Last name', role: 'text_field', index: probeSignUp.find('last').index });
  return { cache, tc, recordedIndex: probeSignUp.find('last').index };
}

test('an empty field with no id replays by its hint after the indices shifted, the field in place', async () => {
  const { cache, tc, recordedIndex } = await recordSignUp();
  // A note below the form now comes first in the tree: the field has another index, at the same place.
  const shifted = new FakeApp(signUpApp({ notice: 'below' }));
  assert.notEqual(shifted.find('last').index, recordedIndex);
  const second = await run(tc, [], { cache }, shifted);
  assert.equal(second.res.status, 'passed', second.res.message);
  assert.equal(second.calls, 0, 'no model call');
  assert.deepEqual(second.res.steps.map((s) => s.replay?.status), ['hit']);
  assert.deepEqual(shifted.fields, { last: 'Lovelace' });
});

test('a replayed tap on a field and the typing after it cost one action, as live', async () => {
  const { cache, tc } = await recordSignUp();
  const app = new FakeApp(signUpApp());
  const second = await run(tc, [], { cache, budgetConfig: { caps: { maxActionsPerTest: 1 } } }, app);
  assert.equal(second.res.status, 'passed', second.res.message);
  assert.deepEqual(second.res.steps.map((s) => s.replay?.status), ['hit']);
  assert.deepEqual(app.performed.map((a) => a.type), ['tap', 'input_text']);
  assert.equal(second.res.actionsUsed, 1);
});

test('an empty field with no id that the layout moved is a miss, run live: its hint alone does not tell it from another field of its template', async () => {
  const { cache, tc } = await recordSignUp();
  // A banner now sits above the form: the field is the only one with its hint, but elsewhere than
  // the recorded tap. It could as well be another row's field of the same template, so it is not guessed.
  const moved = new FakeApp(signUpApp({ notice: 'above' }));
  const typeLast = act({ type: 'input_text', text: 'Lovelace', target: { description: 'the Last name field', index: moved.find('last').index } });
  const second = await run(tc, [typeLast, done()], { cache }, moved);
  assert.equal(second.res.status, 'passed', second.res.message);
  assert.ok(second.calls > 0, 'the step ran live');
  assert.deepEqual(second.res.steps.map((s) => s.replay?.status), ['miss']);
  assert.match(second.res.steps[0]!.replay?.reason ?? '', /not where the action was recorded/);
  assert.deepEqual(moved.fields, { last: 'Lovelace' }, 'typed once, by the live run');
});

// ---- Review fixes: candidates, context, strict cached actions, settled screens, events, secrets ----

const nextTapAction = () => ({ action: { type: 'tap' as const, target: probe.centre('next') }, selector: { id: 'next', text: 'Next', role: 'button', index: NEXT }, before: 'a', after: 'b' });

/** A driver whose screen is `hierarchy` (stable unless told otherwise); records what it performs. */
function stubDriver(hierarchy: UiNode[] | ((call: number) => UiNode[]), opts: { stable?: boolean; app?: string } = {}) {
  const performed: DriverAction[] = [];
  let calls = 0;
  const obs = (): StableObservation => ({
    screenshot: new Uint8Array([1, 2, 3]), hierarchy: typeof hierarchy === 'function' ? hierarchy(calls++) : hierarchy, foregroundApp: opts.app ?? SHOP_APP, takenAt: 1, screen: { width: 1080, height: 2400 },
    stable: opts.stable ?? true, waitedMs: 0, polls: 1,
  });
  const driver: Driver = {
    device: { id: 'stub', platform: 'android', kind: 'emulator', name: 'stub', osVersion: '14' },
    observe: async () => obs(),
    waitForStable: async () => obs(),
    perform: async (a) => { performed.push(a); },
    startRecording: async () => {},
    stopRecording: async () => {},
    dispose: async () => {},
  };
  return { driver, performed };
}

const entryOf = (actions: CachedStep['actions']): CachedStep => ({ index: 0, key: '0'.repeat(64), screen: { width: 1080, height: 2400 }, actions });
const replayOn = (driver: Driver, actions: CachedStep['actions']) => replayStep({
  entry: entryOf(actions), driver, signal: new AbortController().signal, maxActions: 10, appIds: [SHOP_APP], onEvent: () => {},
});
const button = (index: number, extra: Partial<UiNode>): UiNode => ({ index, role: 'button', id: 'next', text: 'Next', bounds: { x: 60, y: 600, width: 960, height: 140 }, enabled: true, children: [], ...extra });

test('replay never taps a hidden or off-screen duplicate: with the visible target gone it is a miss', async () => {
  const tap = { action: { type: 'tap' as const, target: { x: 540, y: 670 } }, selector: { id: 'next', text: 'Next', role: 'button', index: 3 }, before: 'a', after: 'b' };
  for (const dup of [button(3, { visibleToUser: false }), button(3, { bounds: { x: 60, y: 2600, width: 960, height: 140 } })]) {
    const { driver, performed } = stubDriver([dup]);
    const out = await replayOn(driver, [tap]);
    assert.equal(out.kind, 'miss');
    assert.match(out.kind === 'miss' ? out.reason : '', /no visible element matches/);
    assert.deepEqual(performed, [], 'nothing was tapped');
  }
  // Next to a hidden copy, the visible one is tapped (at its own centre).
  const { driver, performed } = stubDriver([button(3, { visibleToUser: false, bounds: { x: 0, y: 100, width: 100, height: 100 } }), button(4, {})]);
  assert.equal((await replayOn(driver, [tap])).kind, 'hit');
  assert.deepEqual(performed, [{ type: 'tap', target: { x: 540, y: 670 } }]);
});

test('a target that draws after the screen was judged settled is looked for again', async () => {
  const spinner: UiNode = { index: 9, role: 'progress', bounds: { x: 500, y: 100, width: 80, height: 80 }, enabled: true, children: [] };
  // The first two looks hold no button.
  const late = stubDriver((call) => (call < 2 ? [spinner] : [button(NEXT, {})]));
  const seen: FlashEvent[] = [];
  const hit = await replayStep({ entry: entryOf([nextTapAction()]), driver: late.driver, signal: new AbortController().signal, maxActions: 10, appIds: [SHOP_APP], onEvent: (e) => seen.push(e) });
  assert.equal(hit.kind, 'hit', hit.kind === 'miss' ? hit.reason : '');
  assert.deepEqual(late.performed, [{ type: 'tap', target: probe.centre('next') }]);
  // The first look, the one the target was found on, and the one after the tap.
  assert.equal(seen.filter((e) => e.type === 'observe').length, 3);

  const never = stubDriver([spinner]);
  const started = Date.now();
  const miss = await replayOn(never.driver, [nextTapAction()]);
  assert.match(miss.kind === 'miss' ? miss.reason : '', /no visible element matches id "next"/);
  assert.ok(Date.now() - started >= 2_000, `looked for ${Date.now() - started} ms`);
  assert.deepEqual(never.performed, []);

  // A later look that shows another app is judged as the first would be: this step may not leave.
  const left = stubDriver([spinner]);
  let looks = 0;
  const app: Driver = {
    ...left.driver,
    waitForStable: async () => ({ ...await left.driver.waitForStable(), ...(looks++ ? { foregroundApp: 'com.other' } : {}) }),
  };
  const out = await replayOn(app, [nextTapAction()]);
  assert.match(out.kind === 'miss' ? out.reason : '', /is not a test app/);
  assert.equal(looks, 2);
});

test('an id-only cached selector whose single match is elsewhere is a miss', async () => {
  const tap = { action: { type: 'tap' as const, target: { x: 900, y: 350 } }, selector: { id: 'delete', role: 'button', index: 7 }, before: 'a', after: 'b' };
  const { driver, performed } = stubDriver([button(7, { id: 'delete', text: undefined, bounds: { x: 800, y: 1200, width: 200, height: 100 } })]);
  const out = await replayOn(driver, [tap]);
  assert.match(out.kind === 'miss' ? out.reason : '', /not where the action was recorded/);
  assert.deepEqual(performed, []);
});

test('cachedActionProblem: only what the live planner could emit, under the live policy', () => {
  const policy = { appIds: [SHOP_APP] };
  const bad: [unknown, RegExp][] = [
    [{ type: 'launch_app', appId: SHOP_APP, permissions: { camera: 'grant' } }, /launch_app with permissions/],
    [{ type: 'launch_app', appId: SHOP_APP, args: { debug: '1' } }, /launch_app with args/],
    [{ type: 'launch_app', appId: SHOP_APP, clearState: true }, /refused by policy: launch_app with clearState is not allowed/],
    [{ type: 'wait', ms: 60_000 }, /wait of 60000 ms/],
    [{ type: 'wait', ms: -1 }, /wait of -1 ms/],
    [{ type: 'tap', target: { x: 1, y: 1 }, repeat: 50 }, /repeat 50/],
    [{ type: 'long_press', target: { x: 1, y: 1 }, durationMs: 60_000 }, /durationMs/],
    [{ type: 'erase_text', count: 10_000 }, /count 10000/],
    [{ type: 'swipe', from: { x: 1, y: 1 }, to: { x: 2, y: 2 }, durationMs: 5 }, /swipe duration/],
    [{ type: 'set_location', lat: 100, lon: 0 }, /location outside/],
    [{ type: 'deep_link', url: 'app://x' }, /deep_link is not allowed/],
    [{ type: 'set_permissions', appId: SHOP_APP, permissions: { camera: 'grant' } }, /set_permissions is not allowed/],
    [{ type: 'kill_app', appId: 'com.other' }, /kill_app on "com.other" is not allowed/],
    [{ type: 'teleport' }, /cannot emit "teleport"/],
  ];
  for (const [action, why] of bad) assert.match(cachedActionProblem(action as StepAction, policy) ?? '', why, JSON.stringify(action));
  for (const ok of [{ type: 'launch_app', appId: SHOP_APP }, { type: 'wait', ms: 30_000 }, { type: 'wait', ms: 0 }, { type: 'tap', target: { x: 1, y: 1 }, repeat: 3 }, { type: 'input_text', text: 'x' }, { type: 'back' }]) {
    assert.equal(cachedActionProblem(ok as StepAction, policy), undefined, JSON.stringify(ok));
  }
  assert.equal(cachedActionProblem({ type: 'launch_app', appId: SHOP_APP, clearState: true }, { ...policy, allowClearState: true }), undefined);
});

test('a cached launch_app with permissions is a miss and is never sent', async () => {
  const store = newStore();
  await seed(store, ['Open the app'], { screen: SCOPE.screen!, actions: [{ action: { type: 'launch_app', appId: SHOP_APP, permissions: { camera: 'grant' } }, before: 'a', after: 'b' }] });
  const r = await run(compiled([step('Open the app')]), [done()], { cache: { store, appVersion: '1' } });
  assert.equal(r.res.steps[0]!.replay!.status, 'miss');
  assert.match(r.res.steps[0]!.replay!.reason!, /action 1 \(launch_app\): launch_app with permissions/);
  assert.ok(!r.app.performed.some((a) => a.type === 'launch_app'));
});

test('a screen that never settles but holds the target still replays; the step\'s stable options reach every waitForStable', async () => {
  class Unsettled extends FakeApp {
    readonly opts: unknown[] = [];
    override async waitForStable(o?: { signal?: AbortSignal }): Promise<StableObservation> {
      this.opts.push(o);
      return { ...await super.waitForStable(o), stable: false };
    }
  }
  const store = newStore();
  await seed(store, ['Tap Next'], { screen: SCOPE.screen!, actions: [nextTapAction()] });
  const app = new Unsettled(counterApp());
  const stable = { pollMs: 7, capMs: 70 };
  const r = await run(compiled([step('Tap Next')]), [tapNext(), done()], { cache: { store, appVersion: '1' }, stable }, app);
  assert.equal(r.res.steps[0]!.replay!.status, 'hit', JSON.stringify(r.res.steps[0]!.replay));
  assert.equal(r.calls, 0, 'no model call');
  assert.equal(r.app.data.count, 1, 'one tap: the replayed one');
  assert.ok(app.opts.length > 1);
  for (const o of app.opts) assert.deepEqual({ pollMs: (o as typeof stable).pollMs, capMs: (o as typeof stable).capMs }, stable);
});

test('a driver error echoing a secret is scrubbed everywhere, including the max-actions reason', async () => {
  const store = newStore();
  const vault = new SecretVault({ password: 'hunter2-secret' });
  const text = 'Type ${secrets.password}';
  await seed(store, [text], { screen: SCOPE.screen!, actions: [{ action: { type: 'input_text', text: '${secrets.password}' }, before: 'a', after: 'b' }] });
  const app = new FakeApp(counterApp(), { beforePerform: (_a, action) => { throw new Error(`refused to type ${action.type === 'input_text' ? action.text : ''}`); } });
  const r = await run(compiled([step(text)], { secrets: ['password'] }), [], {
    vault, cache: { store, appVersion: '1' }, budgetConfig: { caps: { maxActionsPerTest: 1 } },
  }, app);
  assert.equal(app.performed.length, 1, 'the device got the action');
  assert.equal(r.res.steps[0]!.result!.cause, 'max-actions');
  assert.match(r.res.steps[0]!.result!.reason, /max actions \(1\) reached while replaying: .*refused to type \$\{secrets\.password\}/);
  const shown = JSON.stringify({ events: r.events, result: r.res }, (_k, v: unknown) => (v instanceof Uint8Array ? undefined : v));
  assert.doesNotMatch(shown, /hunter2-secret/);
});

test('replay events: attempt before the replayed actions, one result after; no entry is just a miss; an abort counts', async () => {
  const store = newStore();
  const cache = { store, appVersion: '1' };
  const tc = compiled([step('Tap Next')]);
  const first = await run(tc, [tapNext(), done()], { cache });
  const kinds = (events: TestEvent[]) => events.filter((e) => e.type === 'replay' || (e.type === 'agent' && e.event.type !== 'timing') || e.type === 'step-end')
    .map((e) => (e.type === 'replay' ? `replay:${e.status}` : e.type === 'agent' ? `${e.source ?? 'live'}:${e.event.type}` : e.type));
  const firstKinds = kinds(first.events);
  assert.equal(firstKinds[0], 'replay:miss', 'no entry: the result comes before the live events');
  assert.ok(!firstKinds.includes('replay:attempt'));
  assert.equal(firstKinds.filter((k) => k.startsWith('replay:')).length, 1);

  const second = await run(tc, [], { cache });
  assert.deepEqual(kinds(second.events), ['replay:attempt', 'cache:observe', 'cache:act', 'cache:observe', 'replay:hit', 'step-end']);

  // Cancelled mid-replay: the step still gets its result and is counted.
  const store2 = newStore();
  await seed(store2, ['Tap Next twice'], { screen: SCOPE.screen!, actions: [nextTapAction(), nextTapAction()] });
  const ctrl = new AbortController();
  const app = new FakeApp(counterApp(), { afterPerform: () => ctrl.abort() });
  const r = await run(compiled([step('Tap Next twice')]), [], { cache: { store: store2, appVersion: '1' }, runSignal: ctrl.signal }, app);
  assert.deepEqual(r.res.cache, { hits: 0, misses: 1, healQueued: 0, healed: 0 });
  assert.deepEqual(r.res.steps[0]!.replay, { status: 'miss', actions: 0, reason: 'aborted during the replay' });
  const k = kinds(r.events);
  assert.equal(k[0], 'replay:attempt');
  assert.equal(k.filter((x) => x === 'replay:miss').length, 1);
});

test('a live check that fails after a replay hit says the step was replayed and suggests --cache update', async () => {
  const store = newStore();
  const cache = { store, appVersion: '1' };
  const tc = compiled([step('Tap Next')], { expected_state: [step('The counter shows 1')] });
  assert.equal((await run(tc, [tapNext(), done(), done()], { cache })).res.status, 'passed');
  const failed = reply({ ...base, decision: { status: 'failed', reason: 'the counter shows 2' } });
  const r = await run(tc, [failed], { cache });
  assert.equal(r.res.steps[0]!.replay!.status, 'hit');
  assert.equal(r.res.status, 'failed');
  assert.match(r.res.message, /the counter shows 2 \(earlier steps were replayed from the replay cache .*rerun with --cache update/);
});

test('outside-app rule during replay: a foreground switch mid-replay is a miss and no further cached action is sent', async () => {
  const store = newStore();
  await seed(store, ['Tap Next twice'], { screen: SCOPE.screen!, actions: [nextTapAction(), nextTapAction()] });
  let switched = false;
  const app = new FakeApp(counterApp(), { afterPerform: (a) => { if (!switched) { switched = true; a.foreground = 'com.android.launcher'; } } });
  const r = await run(compiled([step('Tap Next twice')], { stay_in_app: true }), [act({ type: 'launch_app', appId: SHOP_APP }), done()], { cache: { store, appVersion: '1' } }, app);
  assert.equal(r.res.steps[0]!.replay!.status, 'miss');
  assert.match(r.res.steps[0]!.replay!.reason!, /action 2 \(tap\): the foreground app "com.android.launcher" is not a test app/);
  assert.equal(app.performed.filter((a) => a.type === 'tap').length, 1, 'the second cached tap was never sent');
});

test('a replayed test may answer a permission dialog, by selector only, and never ends outside the app as a hit', async () => {
  const DIALOG = 'com.android.permissioncontroller';
  const allow = button(1, { id: 'permission_allow_button', text: 'Allow' });
  const tapAllow = { action: { type: 'tap' as const, target: { x: 540, y: 670 } }, selector: { id: 'permission_allow_button', text: 'Allow', role: 'button', index: 1 }, before: 'a', after: 'b' };
  const replay = async (cached: CachedStep['actions'], opts: { leaveApp?: boolean; closes?: boolean }) => {
    let app = DIALOG;
    const { driver, performed } = stubDriver([allow]);
    const observe = driver.waitForStable.bind(driver);
    const out = await replayStep({
      entry: entryOf(cached), signal: new AbortController().signal, maxActions: 10, appIds: [SHOP_APP], onEvent: () => {},
      ...(opts.leaveApp ? { leaveApp: true } : {}),
      driver: {
        ...driver,
        waitForStable: async (o) => ({ ...(await observe(o)), foregroundApp: app }),
        perform: async (a, s) => { await driver.perform(a, s); if (opts.closes) app = SHOP_APP; },
      },
    });
    return { kind: out.kind, reason: out.kind === 'miss' ? out.reason : '', taps: performed.length };
  };
  assert.deepEqual(await replay([tapAllow], { leaveApp: true, closes: true }), { kind: 'hit', reason: '', taps: 1 });
  // stay_in_app: nothing is sent.
  const stays = await replay([tapAllow], { closes: true });
  assert.equal(stays.taps, 0);
  assert.match(stays.reason, /"com\.android\.permissioncontroller" is not a test app$/);
  // Raw coordinates in another app are never replayed.
  const { selector: _selector, ...raw } = tapAllow;
  const blind = await replay([raw], { leaveApp: true, closes: true });
  assert.equal(blind.taps, 0);
  assert.match(blind.reason, /is not a test app and the action has no selector/);
  // Ending in another app is left to the live agent to judge.
  const away = await replay([tapAllow], { leaveApp: true });
  assert.equal(away.kind, 'miss');
  assert.match(away.reason, /the step ended outside the app under test/);
});

test('iOS: a replay that ends with a system alert over the app is a miss', async () => {
  const { driver } = stubDriver([button(1, { text: 'Take photo' }), { ...button(2, { text: 'Would Like to Access the Camera' }), role: 'alert' }]);
  const wait = { action: { type: 'wait' as const, ms: 1 }, before: 'a', after: 'b' };
  const out = await replayStep({ entry: entryOf([wait]), signal: new AbortController().signal, maxActions: 10, appIds: [SHOP_APP], leaveApp: true, onEvent: () => {}, driver: { ...driver, waitForStable: async (o) => ({ ...(await driver.waitForStable(o)), foregroundApp: SHOP_APP }) } });
  assert.equal(out.kind, 'miss');
  assert.match(out.kind === 'miss' ? out.reason : '', /ended outside the app under test \("com\.apple\.springboard"/);
});

test('a live check that wants to act after a replay hit fails the test, and the cached entries stay', async () => {
  const store = newStore();
  const cache = { store, appVersion: '1' };
  const tc = compiled([step('Tap Next'), step('Tap Add ten')], { expected_state: [step('The counter shows 12')] });
  assert.equal((await run(tc, [tapNext(), done(), tapTen(), done(), done()], { cache })).res.status, 'passed');
  const r = await run(tc, [tapNext(), done()], { cache });
  assert.equal(r.res.status, 'failed', r.res.message);
  assert.match(r.res.message, /may only look, and the model tried to act \(tap\)/);
  assert.equal(r.app.data.count, 11, 'the tap it wanted was not performed');
  assert.deepEqual((await run(tc, [done()], { cache })).res.steps.map((s) => s.replay?.status), ['hit', 'hit', undefined]);
});

test('pro: the step carrying the expected-state check replays its actions, then the verifier judges it live', async () => {
  const store = newStore();
  const cache = { store, appVersion: '1' };
  const tc = compiled([step('Tap Next')], { expected_state: [step('The counter shows 1')] });
  const pass = reply({ verdict: 'pass', reason: 'counter shows 1', evidence: 'Count: 1' });
  const first = await run(tc, [tapNext(), done()], { cache, profile: 'pro', verifier: [pass, pass] });
  assert.equal(first.res.status, 'passed', first.res.message);
  const r = await run(tc, [done()], { cache, profile: 'pro', verifier: [pass, pass] });
  assert.equal(r.res.status, 'passed', r.res.message);
  assert.deepEqual(r.res.cache, { hits: 1, misses: 0, healQueued: 0, healed: 0 });
  assert.equal(r.app.data.count, 1);
  assert.ok(r.calls >= 1 && r.calls < first.calls, `the check ran live (${r.calls} calls, ${first.calls} on the first run)`);
  const live = r.events.filter((e) => e.type === 'agent' && e.source === undefined).map((e) => e.type === 'agent' && e.event.type);
  assert.ok(live.includes('verify'), JSON.stringify(live));

  const fail = reply({ verdict: 'fail', reason: 'counter shows 0', evidence: 'Count: 0' });
  const failed = await run(tc, [done()], { cache, profile: 'pro', verifier: [fail, fail] });
  assert.equal(failed.res.status, 'failed');
  assert.match(failed.res.message, /replayed from the replay cache/);
});

// ---- Review fixes: clipped tap centres, swipe containers, animated screens ----

test('a swipe in a tall list container running past the bottom of the screen replays', async () => {
  const list: UiNode = { index: 2, role: 'list', id: 'feed', bounds: { x: 0, y: 300, width: 1080, height: 4000 }, enabled: true, children: [] };
  const swipe = { action: { type: 'swipe' as const, from: { x: 540, y: 1800 }, to: { x: 540, y: 600 } }, selector: { id: 'feed', role: 'list', index: 2 }, before: 'a', after: 'b' };
  const { driver, performed } = stubDriver([list]);
  const out = await replayOn(driver, [swipe]);
  assert.equal(out.kind, 'hit', out.kind === 'miss' ? out.reason : '');
  assert.deepEqual(performed, [swipe.action]);
});

test('a partly visible row is tapped at the centre of its visible part', async () => {
  // Full centre (540, 2400) is off the 1080x2400 screen; the visible part is y 2300-2400.
  const row = button(5, { id: 'row', text: 'Row', bounds: { x: 0, y: 2300, width: 1080, height: 200 } });
  const tap = { action: { type: 'tap' as const, target: { x: 540, y: 2350 } }, selector: { id: 'row', text: 'Row', role: 'button', index: 5 }, before: 'a', after: 'b' };
  const { driver, performed } = stubDriver([row]);
  const out = await replayOn(driver, [tap]);
  assert.equal(out.kind, 'hit', out.kind === 'miss' ? out.reason : '');
  assert.deepEqual(performed, [{ type: 'tap', target: { x: 540, y: 2350 } }]);
  assert.deepEqual(refind({ id: 'row', text: 'Row' }, [row], { screen: { width: 1080, height: 2400 } }), { ok: true, node: row, point: { x: 540, y: 2350 } });
});

test('a perpetually animating screen: a static target replays, a moving one misses', async () => {
  const tap = { action: { type: 'tap' as const, target: { x: 540, y: 670 } }, selector: { id: 'next', text: 'Next', role: 'button', index: 4 }, before: 'a', after: 'b' };
  const spinner = (call: number): UiNode => ({ index: 9, role: 'progress', bounds: { x: 500 + (call % 3), y: 100, width: 80, height: 80 }, enabled: true, children: [] });
  const still = stubDriver((call) => [spinner(call), button(4, {})], { stable: false });
  const hit = await replayOn(still.driver, [tap]);
  assert.equal(hit.kind, 'hit', hit.kind === 'miss' ? hit.reason : '');
  assert.deepEqual(still.performed, [{ type: 'tap', target: { x: 540, y: 670 } }]);

  const moving = stubDriver((call) => [spinner(call), button(4, { bounds: { x: 60, y: 600 + call * 40, width: 960, height: 140 } })], { stable: false });
  const miss = await replayOn(moving.driver, [tap]);
  assert.equal(miss.kind, 'miss');
  assert.match(miss.kind === 'miss' ? miss.reason : '', /did not settle and the target moved/);
  assert.deepEqual(moving.performed, [], 'nothing was tapped');

  const gone = stubDriver((call) => (call === 0 ? [button(4, {})] : [spinner(call)]), { stable: false });
  const lost = await replayOn(gone.driver, [tap]);
  assert.match(lost.kind === 'miss' ? lost.reason : '', /no visible element matches .*second look/);
  assert.deepEqual(gone.performed, []);

  // A selector-less tap has nothing to compare: it needs the second look to have settled.
  const raw = { action: { type: 'tap' as const, target: { x: 540, y: 670 } }, before: 'a', after: 'b' };
  const unsettled = stubDriver([button(4, {})], { stable: false });
  assert.match(((await replayOn(unsettled.driver, [raw])) as { reason: string }).reason, /no selector to check/);
  assert.deepEqual(unsettled.performed, []);
});

// ---- Self-heal (task 1.4) ----

const failStep = (): FakeStep => reply({ ...base, decision: { status: 'failed', reason: 'not possible' } });
const goneTap = () => ({ action: { type: 'tap' as const, target: { x: 10, y: 10 } }, selector: { id: 'gone', text: 'Gone' }, before: 'a', after: 'b' });

test('self-heal: a later step failing keeps the healed entry; a step that misses and fails live keeps its old entry', async () => {
  const store = newStore();
  const cache = { store, appVersion: '1' };
  const texts = ['Tap Add ten', 'Tap Next'];
  const tc = compiled(texts.map(step));
  assert.equal((await run(tc, [tapTen(), done(), tapNext(), done()], { cache })).res.status, 'passed');
  const keys = stepKeys(SCOPE, texts.map((t) => cacheStepText(step(t))));

  // Both buttons renamed: step 1 heals; step 2 misses, then fails live, so the test fails.
  const renamed = new FakeApp(counterApp({ doneText: 'Plus ten', nextText: 'Forward' }));
  const second = await run(tc, [tapTen(), done(), failStep()], { cache }, renamed);
  assert.equal(second.res.status, 'failed', second.res.message);
  assert.deepEqual(second.res.cache, { hits: 0, misses: 2, healQueued: 1, healed: 1 });
  assert.deepEqual(second.events.filter((e) => e.type === 'replay' && e.status === 'heal-queued').map((e) => e.index), [0]);
  const byKey = new Map(cachedSteps(store).map((s) => [s.key, s.actions.map((a) => a.selector?.text)]));
  assert.deepEqual(byKey.get(keys[0]!), ['Plus ten'], 'the healed entry survives the failing test');
  assert.deepEqual(byKey.get(keys[1]!), ['Next'], 'the failing step keeps its old entry');

  // Next run on an app where only the ten button was renamed: everything replays.
  const third = await run(tc, [], { cache }, new FakeApp(counterApp({ doneText: 'Plus ten' })));
  assert.equal(third.res.status, 'passed', third.res.message);
  assert.equal(third.calls, 0);
  assert.deepEqual(third.res.cache, { hits: 2, misses: 0, healQueued: 0, healed: 0 });
});

test('self-heal: a partial replay plus live continuation stores the combined actions under the same key', async () => {
  const store = newStore();
  const texts = ['Tap Next then Add ten', 'Then fail'];
  await seed(store, texts, { screen: SCOPE.screen!, actions: [nextTapAction(), goneTap()] });
  const r = await run(compiled(texts.map(step)), [tapTen(), done(), failStep()], { cache: { store, appVersion: '1' } });
  assert.equal(r.res.status, 'failed', 'the later step fails, so only the heal wrote');
  assert.deepEqual(r.res.cache, { hits: 0, misses: 2, healQueued: 1, healed: 1 });
  const key = stepKeys(SCOPE, texts.map((t) => cacheStepText(step(t))))[0];
  assert.deepEqual(cachedSteps(store).map((s) => [s.index, s.key, s.actions.map((a) => a.selector?.id)]), [[0, key, ['next', 'ten']]]);
  const heal = r.events.find((e) => e.type === 'replay' && e.status === 'heal-queued');
  assert.deepEqual(heal, { type: 'replay', index: 0, status: 'heal-queued', actions: 2 });
});

test('self-heal: a step that passes live only after a detour does not heal; its old entry stays', async () => {
  const store = newStore();
  const texts = ['Tap Next', 'Then fail'];
  await seed(store, texts, { screen: SCOPE.screen!, actions: [goneTap()] });
  let thrown = false;
  // The replay misses before sending anything; the first live tap is refused by the driver (a detour).
  const app = new FakeApp(counterApp(), { beforePerform: () => { if (!thrown) { thrown = true; throw new Error('driver refused'); } } });
  const r = await run(compiled(texts.map(step)), [tapNext(), tapNext(), done(), failStep()], { cache: { store, appVersion: '1' } }, app);
  assert.equal(r.res.steps[0]!.status, 'passed', r.res.steps[0]!.message);
  assert.equal(r.res.status, 'failed');
  assert.deepEqual(r.res.cache, { hits: 0, misses: 2, healQueued: 0, healed: 0 });
  assert.ok(!r.events.some((e) => e.type === 'replay' && e.status === 'heal-queued'));
  assert.deepEqual(cachedSteps(store).map((s) => s.actions.map((a) => a.selector?.id)), [['gone']], 'the old entry is untouched');
});

test('self-heal: a cancel while the missed step runs live writes nothing', async () => {
  const store = newStore();
  await seed(store, ['Tap Next'], { screen: SCOPE.screen!, actions: [goneTap()] });
  const before = [...store.raw.values()];
  const ctrl = new AbortController();
  const app = new FakeApp(counterApp(), { afterPerform: () => ctrl.abort() });
  const r = await run(compiled([step('Tap Next')]), [tapNext(), done()], { cache: { store, appVersion: '1' }, runSignal: ctrl.signal }, app);
  assert.equal(r.res.status, 'error');
  assert.equal(r.res.reason, 'cancelled');
  assert.equal(app.performed.length, 1, 'the live tap ran, then the cancel');
  assert.deepEqual(r.res.cache, { hits: 0, misses: 1, healQueued: 0, healed: 0 });
  assert.deepEqual([...store.raw.values()], before);
});

test('self-heal: --cache update and --cache off never heal', async () => {
  const store = newStore();
  const tc = compiled([step('Tap Next'), step('Tap Add ten')]);
  assert.equal((await run(tc, [tapNext(), done(), tapTen(), done()], { cache: { store, appVersion: '1' } })).res.status, 'passed');
  const renamed = (): FakeApp => new FakeApp(counterApp({ doneText: 'Plus ten' }));
  // --cache update: no lookups, so no misses and no heal events; the green run's recorder rewrites both entries.
  const upd = await run(tc, [tapNext(), done(), tapTen(), done()], { cache: { store, mode: 'update', appVersion: '1' } }, renamed());
  assert.equal(upd.res.status, 'passed', upd.res.message);
  assert.equal(upd.res.cache, undefined);
  assert.ok(!upd.events.some((e) => e.type === 'replay'));
  assert.deepEqual(cachedSteps(store).map((s) => s.actions[0]!.selector?.text), ['Next', 'Plus ten']);
  // --cache off: no cache at all.
  const off = await run(tc, [tapNext(), done(), tapTen(), done()], {}, renamed());
  assert.equal(off.res.status, 'passed');
  assert.equal(off.res.cache, undefined);
  assert.ok(!off.events.some((e) => e.type === 'replay'));
});

test('self-heal: heals are written after sink.finish, so a slow write never changes the result or the time budget', async () => {
  const inner = newStore();
  const texts = ['Tap Add ten', 'Tap Next'];
  const tc = compiled(texts.map(step));
  assert.equal((await run(tc, [tapTen(), done(), tapNext(), done()], { cache: { store: inner, appVersion: '1' } })).res.status, 'passed');
  const trace: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let landed: Promise<PutResult> | undefined;
  // A put that hangs until released: far longer than the test's own time limit allows on the fake clock.
  const slow: ReplayCache = {
    get: (sc, k) => inner.get(sc, k),
    put: (sc, e) => { trace.push('put'); landed = gate.then(() => inner.put(sc, e)); return landed; },
    invalidateFrom: (sc, i) => inner.invalidateFrom(sc, i),
  };
  const warned: string[] = [];
  // The hung put holds no handle: keep the loop alive for the (unref'd) write timer.
  const keepAlive = setInterval(() => {}, 1_000);
  const r = await run(tc, [tapTen(), done()], {
    cache: { store: slow, appVersion: '1', writeTimeoutMs: 300, warn: (m) => warned.push(m) },
    budgetConfig: { defaults: { timeoutS: 5 } },
    trace,
  }, new FakeApp(counterApp({ doneText: 'Plus ten' })));
  clearInterval(keepAlive);
  assert.equal(r.res.status, 'passed', r.res.message);
  assert.equal(r.res.reason, undefined);
  assert.deepEqual(trace, ['finish', 'put'], 'step 1 healed, step 2 ran, and the write came after finish');
  assert.ok(r.res.durationMs < 5_000, `${r.res.durationMs} ms`);
  assert.equal(r.finished?.durationMs, r.res.durationMs);
  assert.deepEqual(r.res.cache, { hits: 1, misses: 1, healQueued: 1, healed: 0 }, 'the write timed out: nothing counted as healed');
  assert.deepEqual(warned, ['replay cache: recording test t took longer than 300 ms; continuing without waiting for it']);
  // The timed-out write still lands later.
  release();
  const put = await landed!;
  assert.ok(put.stored.includes(0));
  const key = stepKeys(SCOPE, texts.map((t) => cacheStepText(step(t))))[0];
  assert.deepEqual(cachedSteps(inner).filter((e) => e.key === key).map((e) => e.actions.map((a) => a.selector?.text)), [['Plus ten']]);
});

test('self-heal: a run cancel after a heal was queued writes nothing', async () => {
  const store = newStore();
  const texts = ['Tap Add ten', 'Tap Next'];
  const tc = compiled(texts.map(step));
  assert.equal((await run(tc, [tapTen(), done(), tapNext(), done()], { cache: { store, appVersion: '1' } })).res.status, 'passed');
  const before = [...store.raw.values()];
  const ctrl = new AbortController();
  let performed = 0;
  // Step 1 misses and taps live (1), step 2 replays its tap (2): cancel then.
  const app = new FakeApp(counterApp({ doneText: 'Plus ten' }), { afterPerform: () => { if (++performed === 2) ctrl.abort(); } });
  const r = await run(tc, [tapTen(), done()], { cache: { store, appVersion: '1' }, runSignal: ctrl.signal }, app);
  assert.equal(r.res.status, 'error');
  assert.equal(r.res.reason, 'cancelled');
  assert.deepEqual(r.res.cache, { hits: 0, misses: 2, healQueued: 1, healed: 0 });
  assert.deepEqual([...store.raw.values()], before);
});

test('self-heal: the step carrying the expected-state check heals only once the expected_state asserts pass', async () => {
  const store = newStore();
  const cache = { store, appVersion: '1' };
  const expected = 'The count is 11';
  const tc = compiled([step('Tap Next'), step('Tap Add ten')], {
    expected_state: [{ kind: 'action', text: expected, source }, { kind: 'assert', assert: { visible: 'Count: 11' }, source }],
  });
  assert.equal((await run(tc, [tapNext(), done(), tapTen(), done(), done()], { cache })).res.status, 'passed');
  const key = stepKeys(SCOPE, [cacheStepText(step('Tap Next')), cacheStepText(step('Tap Add ten'), expected)])[1];
  const atKey = (): (string | undefined)[][] => cachedSteps(store).filter((e) => e.key === key).map((e) => e.actions.map((a) => a.selector?.text));
  assert.deepEqual(atKey(), [['Add ten']]);

  // The button was renamed; the live run of step 2 taps the wrong button and says done: the assert catches it.
  const wrong = await run(tc, [tapNext(), done(), done()], { cache }, new FakeApp(counterApp({ doneText: 'Plus ten' })));
  assert.equal(wrong.res.steps[1]!.status, 'passed');
  assert.equal(wrong.res.status, 'failed');
  assert.equal(wrong.res.cause, 'assertion');
  assert.deepEqual(wrong.res.cache, { hits: 1, misses: 1, healQueued: 0, healed: 0 });
  assert.ok(!wrong.events.some((e) => e.type === 'replay' && e.status === 'heal-queued'));
  assert.deepEqual(atKey(), [['Add ten']], 'the old entry stays');

  // The right button: the assert passes, and only then is the heal queued.
  const right = await run(tc, [tapTen(), done(), done()], { cache }, new FakeApp(counterApp({ doneText: 'Plus ten' })));
  assert.equal(right.res.status, 'passed', right.res.message);
  assert.deepEqual(right.res.cache, { hits: 1, misses: 1, healQueued: 1, healed: 1 });
  const tail = right.events.filter((e) => e.type === 'step-end' || e.type === 'assertion' || (e.type === 'replay' && e.status === 'heal-queued'))
    .map((e) => (e.type === 'step-end' ? `end:${e.step.index}` : e.type === 'replay' ? `heal:${e.index}` : 'assertion'));
  assert.deepEqual(tail, ['end:0', 'end:1', 'end:2', 'end:3', 'assertion', 'heal:1']);
  assert.deepEqual(atKey(), [['Plus ten']]);
});

for (const profile of ['flash', 'pro'] as const) {
  test(`self-heal (${profile}): with a step after the last action, its heal waits for the check-only step`, async () => {
    const store = newStore();
    const cache = { store, appVersion: '1' };
    const expected = 'The count is 11';
    const after: ResolvedStep = { kind: 'assert', assert: { visible: 'Next' }, source };
    const tc = compiled([step('Tap Next'), step('Tap Add ten'), after], { expected_state: [step(expected)] });
    const pass = reply({ verdict: 'pass', reason: 'as expected', evidence: 'Count: 11' });
    // A new list per run: the fake takes replies out of it.
    const verifier = (): FakeStep[] => (profile === 'pro' ? [pass, pass, pass] : []);
    const first = await run(tc, [tapNext(), done(), tapTen(), done(), done()], { cache, profile, verifier: verifier() });
    assert.equal(first.res.status, 'passed', first.res.message);
    const key = stepKeys(SCOPE, [cacheStepText(step('Tap Next')), cacheStepText(step('Tap Add ten'))])[1];
    const atKey = (): (string | undefined)[][] => cachedSteps(store).filter((e) => e.key === key).map((e) => e.actions.map((a) => a.selector?.text));
    assert.deepEqual(atKey(), [['Add ten']]);
    const renamed = (): FakeApp => new FakeApp(counterApp({ doneText: 'Plus ten' }));

    // The button was renamed; the live run taps the wrong one and says done. The check is what catches it.
    const fails = reply({ ...base, decision: { status: 'failed', reason: 'the count is 2' } });
    const wrong = await run(tc, [tapNext(), done(), fails], { cache, profile, verifier: verifier() }, renamed());
    assert.deepEqual(wrong.res.steps.map((s) => s.status), ['passed', 'passed', 'passed', 'failed'], wrong.res.message);
    assert.deepEqual(wrong.res.cache, { hits: 1, misses: 1, healQueued: 0, healed: 0 });
    assert.deepEqual(atKey(), [['Add ten']], 'the old entry stays');

    const right = await run(tc, [tapTen(), done(), done()], { cache, profile, verifier: verifier() }, renamed());
    assert.equal(right.res.status, 'passed', right.res.message);
    assert.deepEqual(right.res.cache, { hits: 1, misses: 1, healQueued: 1, healed: 1 });
    const tail = right.events.filter((e) => e.type === 'step-end' || (e.type === 'replay' && e.status === 'heal-queued'))
      .map((e) => (e.type === 'step-end' ? `end:${e.step.index}` : e.type === 'replay' ? `heal:${e.index}` : ''));
    assert.deepEqual(tail, ['end:0', 'end:1', 'end:2', 'end:3', 'heal:1'], 'queued only once the check passed');
    assert.deepEqual(atKey(), [['Plus ten']]);
  });
}

test('a check-only step that asks to act does nothing, fails the test and heals nothing', async () => {
  const tc = compiled([step('Tap Next'), step('Tap Add ten'), { kind: 'assert', assert: { visible: 'Next' }, source }], { expected_state: [step('The count is 12')] });
  const store = newStore();
  const cache = { store, appVersion: '1' };
  assert.equal((await run(tc, [tapNext(), done(), tapTen(), done(), done()], { cache })).res.status, 'passed');
  const before = cachedSteps(store);
  // The second step misses and runs live, then the check wants to finish the work itself.
  const r = await run(tc, [tapTen(), done(), tapNext(), done()], { cache }, new FakeApp(counterApp({ doneText: 'Plus ten' })));
  assert.equal(r.res.status, 'failed', r.res.message);
  assert.match(r.res.message, /the check may only look/);
  assert.deepEqual(r.res.cache, { hits: 1, misses: 1, healQueued: 0, healed: 0 });
  assert.deepEqual(cachedSteps(store), before);
});

test('a failing check-only step after replayed steps suggests --cache update', async () => {
  const store = newStore();
  const cache = { store, appVersion: '1' };
  const tc = compiled([step('Tap Next'), { kind: 'assert', assert: { visible: 'Next' }, source }], { expected_state: [step('The count is 1')] });
  const first = await run(tc, [tapNext(), done(), done()], { cache });
  assert.equal(first.res.status, 'passed', first.res.message);
  const r = await run(tc, [reply({ ...base, decision: { status: 'failed', reason: 'the count is 0' } })], { cache });
  assert.equal(r.res.status, 'failed');
  assert.match(r.res.message, /the count is 0 .*replayed from the replay cache.*--cache update/);
});

/** A code field and a Go button whose text can change. */
function formApp(goText = 'Go'): FakeAppSpec {
  return {
    appId: SHOP_APP,
    start: 'main',
    screens: {
      main: {
        render: () => [
          { key: 'code', className: 'android.widget.EditText', id: 'code', hint: 'Code', field: 'code', bounds: { x: 60, y: 500, width: 960, height: 140 } },
          { key: 'go', className: 'android.widget.Button', id: 'go', text: goText, bounds: { x: 60, y: 900, width: 960, height: 140 }, onTap: (a) => { a.data.went = true; } },
        ],
      },
    },
  };
}

const probeForm = new FakeApp(formApp());
const tapGo = (): FakeStep => act({ type: 'tap', target: { description: 'the Go button', index: probeForm.find('go').index } });

/**
 * A store whose entry for step 1 ("Enter the code and go") types `hunter2-secret` literally: it was
 * recorded before that string was a vault value. The returned test declares it as a secret, and the
 * store redacts with the vault, so it refuses any entry holding the value.
 */
async function secretSeeded(): Promise<{ store: MemoryReplayCache; vault: SecretVault; tc: CompiledTest }> {
  const plain = newStore();
  const typeCode = act({ type: 'input_text', text: 'hunter2-secret', target: { description: 'the code field', index: probeForm.find('code').index } });
  const tc = compiled([step('Enter the code and go'), step('Then check')]);
  const first = await run(tc, [typeCode, tapGo(), done(), done()], { cache: { store: plain, appVersion: '1' } }, new FakeApp(formApp()));
  assert.equal(first.res.status, 'passed', first.res.message);
  const vault = new SecretVault({ code: 'hunter2-secret' });
  const store = new MemoryReplayCache({ redact: (t) => vault.scrub(t), warn: () => {} });
  for (const [name, text] of plain.raw) store.raw.set(name, text);
  return { store, vault, tc: compiled(tc.steps, { secrets: ['code'] }) };
}

test('self-heal: a heal the store would refuse (a secret value) is not written, so the old entry stays', async () => {
  const { store, vault, tc } = await secretSeeded();
  const before = [...store.raw.values()];

  // Go renamed: the typing replays (the test now declares the secret), the tap misses and runs
  // live, the step passes; a later step fails, so only the heal could write.
  const app = new FakeApp(formApp('Submit'));
  const r = await run(tc, [tapGo(), done(), failStep()], { vault, cache: { store, appVersion: '1' } }, app);
  assert.equal(app.fields.code, 'hunter2-secret', 'the cached typing was replayed');
  assert.equal(r.res.steps[0]!.status, 'passed', r.res.steps[0]!.message);
  assert.equal(r.res.steps[0]!.replay?.status, 'miss');
  assert.equal(r.res.status, 'failed');
  assert.deepEqual(r.res.cache, { hits: 0, misses: 2, healQueued: 0, healed: 0 });
  assert.deepEqual([...store.raw.values()], before, 'the old entry is not removed');
});

test('self-heal: in a passing test, a step that may not heal (detour, secret) loses its old entry to the green recording', async () => {
  // Detour: the replay misses before sending anything, the first live tap is refused by the driver,
  // the step passes on its second tap, and the later step passes too.
  const store = newStore();
  const texts = ['Tap Next', 'Then check'];
  await seed(store, texts, { screen: SCOPE.screen!, actions: [goneTap()] });
  let thrown = false;
  const app = new FakeApp(counterApp(), { beforePerform: () => { if (!thrown) { thrown = true; throw new Error('driver refused'); } } });
  const r = await run(compiled(texts.map(step)), [tapNext(), tapNext(), done(), done()], { cache: { store, appVersion: '1' } }, app);
  assert.equal(r.res.status, 'passed', r.res.message);
  assert.equal(r.res.steps[0]!.replay?.status, 'miss');
  assert.deepEqual(r.res.cache, { hits: 0, misses: 2, healQueued: 0, healed: 0 }, 'no heal');
  assert.ok(!r.events.some((e) => e.type === 'replay' && e.status === 'heal-queued'));
  assert.deepEqual(cachedSteps(store), [], 'Record on green: the detoured step\'s old entry is removed');

  // Secret: the same green run with a cached secret value in the step's path.
  const secret = await secretSeeded();
  assert.equal(cachedSteps(secret.store).length, 1);
  const s = await run(secret.tc, [tapGo(), done(), done()], { vault: secret.vault, cache: { store: secret.store, appVersion: '1' } }, new FakeApp(formApp('Submit')));
  assert.equal(s.res.status, 'passed', s.res.message);
  assert.equal(s.res.steps[0]!.replay?.status, 'miss');
  assert.deepEqual(s.res.cache, { hits: 0, misses: 2, healQueued: 0, healed: 0 }, 'no heal');
  assert.deepEqual(cachedSteps(secret.store), [], 'Record on green: the store refuses the secret and removes the old entry');
});

/** Record `texts` green on the counter app; returns the store, its file before the next run, and the steps' keys. */
async function greenCounter(texts: string[]): Promise<{ store: MemoryReplayCache; before: string[]; keys: string[] }> {
  const store = newStore();
  const r = await run(compiled(texts.map(step)), [tapTen(), done(), tapNext(), done()], { cache: { store, appVersion: '1' } });
  assert.equal(r.res.status, 'passed', r.res.message);
  return { store, before: [...store.raw.values()], keys: stepKeys(SCOPE, texts.map((t) => cacheStepText(step(t)))) };
}
/** Both buttons renamed: step 1 ("Tap Add ten") misses and heals live; step 2 ("Tap Next") misses. */
const bothRenamed = (hooks?: ConstructorParameters<typeof FakeApp>[1]): FakeApp => new FakeApp(counterApp({ doneText: 'Plus ten', nextText: 'Forward' }), hooks);
const HEAL_TEXTS = ['Tap Add ten', 'Tap Next'];

test('self-heal: a run cancel after the test\'s verdict (during teardown or sink.finish) still writes no heal', async () => {
  // Cancel during teardown: step 1 heals, step 2 fails live (no abort: the verdict is `failed`
  // with no reason), then the run is cancelled while teardown taps.
  {
    const { store, before } = await greenCounter(HEAL_TEXTS);
    const ctrl = new AbortController();
    let performed = 0;
    const app = bothRenamed({ afterPerform: () => { if (++performed === 2) ctrl.abort(); } });
    const tc = compiled(HEAL_TEXTS.map(step), { teardown: [step('Reset')] });
    const r = await run(tc, [tapTen(), done(), failStep(), tapTen(), done()], { cache: { store, appVersion: '1' }, runSignal: ctrl.signal }, app);
    assert.equal(r.res.status, 'failed', r.res.message);
    assert.equal(r.res.reason, undefined, 'the test itself was not cancelled');
    assert.equal(r.res.teardown?.reason, 'cancelled');
    assert.deepEqual(r.res.cache, { hits: 0, misses: 2, healQueued: 1, healed: 0 });
    assert.deepEqual([...store.raw.values()], before, 'nothing written');
  }
  // Cancel inside sink.finish: the budget is already disposed, so only the run signal says so.
  {
    const { store, before } = await greenCounter(HEAL_TEXTS);
    const ctrl = new AbortController();
    const r = await run(compiled(HEAL_TEXTS.map(step)), [tapTen(), done(), failStep()], {
      cache: { store, appVersion: '1' }, runSignal: ctrl.signal, sink: { finish: () => ctrl.abort() },
    }, bothRenamed());
    assert.equal(r.res.status, 'failed', r.res.message);
    assert.equal(r.res.reason, undefined);
    assert.deepEqual(r.res.cache, { hits: 0, misses: 2, healQueued: 1, healed: 0 });
    assert.deepEqual([...store.raw.values()], before, 'nothing written');
  }
});

test('self-heal: nothing is written when sink.finish throws', async () => {
  const { store, before } = await greenCounter(HEAL_TEXTS);
  await assert.rejects(
    run(compiled(HEAL_TEXTS.map(step)), [tapTen(), done(), failStep()], {
      cache: { store, appVersion: '1' }, sink: { finish: () => { throw new Error('sink down'); } },
    }, bothRenamed()),
    (err: unknown) => err instanceof SinkError && err.result.cache?.healQueued === 1,
  );
  assert.deepEqual([...store.raw.values()], before, 'the queued heal is not written');
});

test('self-heal: nothing is written when budget.dispose() throws', async () => {
  const { store, before } = await greenCounter(HEAL_TEXTS);
  const tc = compiled(HEAL_TEXTS.map(step));
  const clock = new FakeClock();
  const budget = new RunBudget({ clock }).startTest(tc);
  const dispose = budget.dispose.bind(budget);
  budget.dispose = () => { dispose(); throw new Error('dispose failed'); };
  const trace: string[] = [];
  await assert.rejects(run(tc, [tapTen(), done(), failStep()], { budget, clock, cache: { store, appVersion: '1' }, trace }, bothRenamed()), /dispose failed/);
  assert.deepEqual(trace, ['finish'], 'the result was still reported');
  assert.deepEqual([...store.raw.values()], before, 'the queued heal is not written');
});

test('self-heal: a test that times out after a heal was queued still writes the heal', async () => {
  const { store, keys } = await greenCounter(HEAL_TEXTS);
  // Step 1 heals; step 2 misses and its live planner call hangs until the test's time limit.
  const r = await run(compiled(HEAL_TEXTS.map(step)), [tapTen(), done(), 'hang'], {
    cache: { store, appVersion: '1' }, budgetConfig: { defaults: { timeoutS: 5 } },
  }, bothRenamed());
  assert.equal(r.res.status, 'error', r.res.message);
  assert.equal(r.res.reason, 'timeout');
  assert.deepEqual(r.res.cache, { hits: 0, misses: 2, healQueued: 1, healed: 1 });
  const byKey = new Map(cachedSteps(store).map((e) => [e.key, e.actions.map((a) => a.selector?.text)]));
  assert.deepEqual(byKey.get(keys[0]!), ['Plus ten'], 'the heal was written');
  assert.deepEqual(byKey.get(keys[1]!), ['Next'], 'the timed-out step keeps its old entry');
});

test('healEntry: only a step the store would keep heals', () => {
  const key = 'a'.repeat(64);
  const tap = { action: { type: 'tap' as const, target: { x: 1, y: 2 } }, before: 'a', after: 'b' };
  const recorded = (extra: Partial<RecordedStep>): RecordedStep => ({ index: 3, text: 'action:x', cacheable: true, actions: [tap], screen: SCOPE.screen!, ...extra });
  const redact = (t: string): string => t.replaceAll('hunter2-secret', '${secrets.pw}');
  assert.deepEqual(healEntry({ step: recorded({}), key, profile: 'pro', redact }), { index: 3, key, profile: 'pro', screen: SCOPE.screen, actions: [tap] });
  assert.equal(healEntry({ step: recorded({ cacheable: false }), key, profile: 'flash' }), undefined);
  assert.equal(healEntry({ step: recorded({ actions: [] }), key, profile: 'flash' }), undefined);
  assert.equal(healEntry({ step: recorded({ detoured: true }), key, profile: 'flash' }), undefined);
  assert.equal(healEntry({ step: recorded({ actions: [{ ...tap, replayable: false }] }), key, profile: 'flash' }), undefined);
  const typed = { action: { type: 'input_text' as const, text: 'hunter2-secret' }, before: 'a', after: 'b' };
  assert.ok(healEntry({ step: recorded({ actions: [typed] }), key, profile: 'flash' }), 'no redactor: nothing to refuse');
  assert.equal(healEntry({ step: recorded({ actions: [typed] }), key, profile: 'flash', redact }), undefined, 'the store would refuse it as a secret');
});

/** The counter app, with a "Saved" toast after Next that lasts for one look. */
function toastApp(): FakeApp {
  const app = counterApp();
  const [main] = [app.screens.main!];
  const next = main.render;
  app.screens.main = {
    render: (a) => [
      ...next(a).map((n) => (n.key === 'next' ? { ...n, onTap: (x: FakeApp) => { x.data.toast = 2; } } : n)),
      ...(Number(a.data.toast ?? 0) > 0 ? [{ key: 'toast', className: 'android.widget.TextView', id: 'toast', text: 'Saved', bounds: { x: 0, y: 2200, width: 1080, height: 80 } }] : []),
    ],
  };
  return new FakeApp(app, { onStable: (a) => { a.data.toast = Number(a.data.toast ?? 0) - 1; } });
}

const userText = (request: unknown): string =>
  (request as { messages: { role: string; content: string | { type: string; text?: string }[] }[] }).messages
    .filter((m) => m.role === 'user')
    .flatMap((m) => (typeof m.content === 'string' ? [m.content] : m.content.map((p) => p.text ?? '')))
    .join('\n');

test('after a replayed step, the look at it and the check are shown what its actions produced', async () => {
  const doneNow = (): FakeStep => reply({ ...base, decision: { status: 'done', reason: 'done', checks: 'now' } });
  for (const [name, tc, record, replayed] of [
    ['expected_state', compiled([step('Tap Next')], { expected_state: [step('A "Saved" toast')] }), [tapNext(), done(), done()], [done()]],
    ['the step\'s own check', compiled([step('Tap Next and check a "Saved" toast')]), [tapNext(), doneNow()], [done()]],
  ] as const) {
    const cache = { store: newStore(), appVersion: '1' };
    const first = await run(tc, [...record], { cache }, toastApp());
    assert.equal(first.res.status, 'passed', `${name}: ${first.res.message}`);
    const second = await run(tc, [...replayed], { cache }, toastApp());
    const prompts = second.requests.map(userText);
    assert.equal(second.res.status, 'passed', `${name}: ${second.res.message}`);
    assert.equal(second.res.cache!.hits, 1, name);
    assert.equal(prompts.length, 1, name);
    assert.match(prompts[0]!, /Screen that action ended on:\n[\s\S]*"Saved"[\s\S]*Current screen:/, name);
    assert.doesNotMatch(prompts[0]!.split('History:')[0]!, /current screen/, 'the goal must not rule the gone message out');
  }
});

test('pro: the look at a replayed step gets its action\'s message and one that appears while it waits', async () => {
  // "Saved" is up on the first look after the tap; "Synced" only on the look after the replayed look's wait.
  const lateApp = () => {
    const app = counterApp();
    const main = app.screens.main!;
    const next = main.render;
    const toast = (key: string, text: string) => ({ key, className: 'android.widget.TextView', id: key, text, bounds: { x: 0, y: 2200, width: 1080, height: 80 } });
    app.screens.main = {
      render: (a) => [
        ...next(a).map((n) => (n.key === 'next' ? { ...n, onTap: (x: FakeApp) => { x.data.looks = 0; } } : n)),
        ...(a.data.looks === 1 ? [toast('saved', 'Saved')] : []),
        ...(a.data.looks === 3 ? [toast('synced', 'Synced')] : []),
      ],
    };
    return new FakeApp(app, { onStable: (a) => { if (a.data.looks !== undefined) a.data.looks = Number(a.data.looks) + 1; } });
  };
  const pass = reply({ verdict: 'pass', reason: 'ok', evidence: 'ok' });
  const wait = reply({ ...base, decision: { status: 'act', action: { type: 'wait', seconds: 0.001 } } });
  const tc = compiled([step('Tap Next')], { expected_state: [step('A "Saved" toast, then a "Synced" one')] });
  const cache = { store: newStore(), appVersion: '1' };
  assert.equal((await run(tc, [tapNext(), done()], { cache, profile: 'pro', verifier: [pass] }, lateApp())).res.status, 'passed');
  const second = await run(tc, [wait, done()], { cache, profile: 'pro', verifier: [pass] }, lateApp());
  assert.equal(second.res.status, 'passed', second.res.message);
  assert.equal(second.res.cache!.hits, 1);
  const judged = userText(second.requests.at(-1));
  assert.match(judged, /Screen when the agent finished \(seen 2nd\):\n[\s\S]*"Saved"[\s\S]*Screen seen while waiting[\s\S]*"Synced"[\s\S]*Screen now:/);
  assert.doesNotMatch(judged.split('Screen now:')[1]!, /"(Saved|Synced)"/);
});

test('a message up only while the look at a replayed step waits reaches the check', async () => {
  // "Saved" is up only on the look after the replayed look's wait: the third after the tap.
  const wait = reply({ ...base, decision: { status: 'act', action: { type: 'wait', seconds: 0.001 } } });
  const doneNow = reply({ ...base, decision: { status: 'done', reason: 'done', checks: 'now' } });
  const tc = compiled([step('Tap Next and check the count')], { expected_state: [step('A "Saved" toast')] });
  const cache = { store: newStore(), appVersion: '1' };
  assert.equal((await run(tc, [tapNext(), doneNow, done()], { cache }, savedOn([]))).res.status, 'passed');
  const second = await run(tc, [wait, done(), done()], { cache }, savedOn([3]));
  assert.equal(second.res.status, 'passed', second.res.message);
  assert.equal(second.res.cache!.hits, 1);
  assert.match(userText(second.requests.at(-1)), /Screen seen while waiting since[^\n]*\n[\s\S]*"Saved"[\s\S]*Current screen:/);
});

test('a replayed wait that changed nothing leaves the check the message the tap showed', async () => {
  // "Saved" is up on the first two looks after the tap: the tap's own and the one after the wait.
  const slowToastApp = () => {
    const app = counterApp();
    const main = app.screens.main!;
    const next = main.render;
    app.screens.main = {
      render: (a) => [
        ...next(a).map((n) => (n.key === 'next' ? { ...n, onTap: (x: FakeApp) => { x.data.looks = 0; } } : n)),
        ...(a.data.looks === 1 || a.data.looks === 2 ? [{ key: 'toast', className: 'android.widget.TextView', id: 'toast', text: 'Saved', bounds: { x: 0, y: 2200, width: 1080, height: 80 } }] : []),
      ],
    };
    return new FakeApp(app, { onStable: (a) => { if (a.data.looks !== undefined) a.data.looks = Number(a.data.looks) + 1; } });
  };
  const wait = reply({ ...base, decision: { status: 'act', action: { type: 'wait', seconds: 0.001 } } });
  const tc = compiled([step('Tap Next')], { expected_state: [step('A "Saved" toast')] });
  const cache = { store: newStore(), appVersion: '1' };
  assert.equal((await run(tc, [tapNext(), wait, done(), done()], { cache }, slowToastApp())).res.status, 'passed');
  const second = await run(tc, [done()], { cache }, slowToastApp());
  assert.equal(second.res.status, 'passed', second.res.message);
  assert.equal(second.res.cache!.hits, 1);
  assert.match(userText(second.requests[0]), /Screen that action ended on:\n[\s\S]*"Saved"[\s\S]*Current screen:/);
});

/** The counter app with a "Saved" toast on the looks named, counted from a tap on Next (the first is 1). */
function savedOn(looks: number[], opts: { noTen?: boolean } = {}): FakeApp {
  const app = counterApp();
  const main = app.screens.main!;
  const next = main.render;
  app.screens.main = {
    render: (a) => [
      ...next(a)
        .filter((n) => !(opts.noTen && n.key === 'ten'))
        .map((n) => (n.key === 'next' ? { ...n, onTap: (x: FakeApp) => { x.data.looks = 0; } } : n)),
      ...(looks.includes(Number(a.data.looks)) ? [{ key: 'toast', className: 'android.widget.TextView', id: 'toast', text: 'Saved', bounds: { x: 0, y: 2200, width: 1080, height: 80 } }] : []),
    ],
  };
  return new FakeApp(app, { onStable: (a) => { if (a.data.looks !== undefined) a.data.looks = Number(a.data.looks) + 1; } });
}

test('a message gone during a replayed wait still reaches the check', async () => {
  const wait = reply({ ...base, decision: { status: 'act', action: { type: 'wait', seconds: 0.001 } } });
  const tc = compiled([step('Tap Next')], { expected_state: [step('A "Saved" toast')] });
  const cache = { store: newStore(), appVersion: '1' };
  assert.equal((await run(tc, [tapNext(), wait, done(), done()], { cache }, savedOn([1]))).res.status, 'passed');
  const second = await run(tc, [done()], { cache }, savedOn([1]));
  assert.equal(second.res.status, 'passed', second.res.message);
  assert.equal(second.res.cache!.hits, 1);
  assert.match(userText(second.requests[0]), /Screen that action ended on:\n[\s\S]*"Saved"[\s\S]*Current screen:/);
});

test('a wait made live after a replay took over keeps the replayed tap\'s message', async () => {
  const wait = reply({ ...base, decision: { status: 'act', action: { type: 'wait', seconds: 0.001 } } });
  const tc = compiled([step('Tap Next then Add ten')], { expected_state: [step('A "Saved" toast')] });
  const cache = { store: newStore(), appVersion: '1' };
  assert.equal((await run(tc, [tapNext(), tapTen(), done(), done()], { cache }, savedOn([1]))).res.status, 'passed');
  // "Add ten" is gone, so the replay misses after its tap; the toast is up for the live turn's first look only.
  const second = await run(tc, [wait, done(), done()], { cache }, savedOn([1, 2], { noTen: true }));
  assert.equal(second.res.status, 'passed', second.res.message);
  assert.equal(second.res.cache!.misses, 1);
  assert.match(userText(second.requests.at(-1)), /Screen before that action[\s\S]*Screen that action ended on:\n[\s\S]*"Saved"[\s\S]*Current screen:/);
  assert.doesNotMatch(userText(second.requests.at(-1)).split('Screen before that action')[1]!.split('Screen that action ended on:')[0]!, /text_view "Saved"/);
});

test('what the look at a replayed step writes down does not stop later steps replaying', async () => {
  const doneNow = (keep = ''): FakeStep => reply({ ...base, keep, decision: { status: 'done', reason: 'done', checks: 'now' } });
  const tc = compiled([step('Tap Next and check the count'), step('Tap Add ten')]);
  const cache = { store: newStore(), appVersion: '1' };
  assert.equal((await run(tc, [tapNext(), doneNow(), tapTen(), done()], { cache })).res.status, 'passed');
  const second = await run(tc, [doneNow('count: 1')], { cache });
  assert.equal(second.res.status, 'passed', second.res.message);
  assert.equal(second.calls, 1);
  assert.deepEqual(second.res.cache, { hits: 2, misses: 0, healQueued: 0, healed: 0 });
});

const UNSEEN = 'no keyboard, and no field that takes input, is to be seen: check that the input had an effect';

/** A FakeApp whose typing and keys nothing is seen to take, as the iOS driver says it. */
function unseenKeys(): FakeApp {
  const app = new FakeApp(counterApp());
  const perform = app.perform.bind(app);
  app.perform = async (action, signal) => {
    await perform(action, signal);
    if (action.type === 'input_text' || action.type === 'erase_text' || action.type === 'press_key') return { note: UNSEEN, unseen: true };
  };
  return app;
}

test('typing that nothing was seen to take is not a replay hit: the live agent judges the screen', async () => {
  const typed: CachedStep['actions'][number] = { action: { type: 'input_text', text: 'milk' }, before: 'a', after: 'b' };
  const erased: CachedStep['actions'][number] = { action: { type: 'erase_text', count: 2 }, before: 'a', after: 'b' };
  const entered: CachedStep['actions'][number] = { action: { type: 'press_key', key: 'enter' }, before: 'a', after: 'b' };
  const failed = reply({ ...base, decision: { status: 'failed', reason: 'the screen holds an error message' } });
  for (const cached of [typed, erased, entered]) {
    // A screen that stopped working since the recording, and an input the app hides: only a look tells them apart.
    for (const [verdict, status] of [[failed, 'failed'], [done(), 'passed']] as const) {
      const store = newStore();
      await seed(store, ['Type milk'], { screen: SCOPE.screen!, actions: [cached] });
      const app = unseenKeys();
      const r = await run(compiled([step('Type milk')]), [verdict], { cache: { store, appVersion: '1' } }, app);
      const { type } = cached.action;
      assert.equal(r.res.status, status, `${type}: ${r.res.message}`);
      assert.equal(r.calls, 1, type);
      assert.deepEqual(r.res.steps[0]!.replay, { status: 'miss', actions: 1, reason: `action 1 (${type}): ${UNSEEN}` });
      assert.deepEqual(app.performed, [cached.action], `${type}: an input the app hides is typed into, once`);
      // The planner is told both what the replay did and that nothing was seen to take it.
      const asked = JSON.stringify(r.requests[0]).replaceAll('\\', '');
      assert.match(asked, /this step already did it, replayed from an earlier run/);
      assert.match(asked, /no field that takes input, is to be seen/);
      // What the keys did is in doubt, so the path is not stored as it went: a passing run drops the entry
      // (the next one records it), a failing one leaves it.
      assert.equal(r.res.cache!.healQueued, 0);
      assert.equal(cachedSteps(store).length, status === 'passed' ? 0 : 1, type);
    }
  }
});

test('keys nothing was seen to take that used the last action still get the live agent\'s look, which acts no more', async () => {
  const typed: CachedStep['actions'][number] = { action: { type: 'input_text', text: 'milk' }, before: 'a', after: 'b' };
  const failed = reply({ ...base, decision: { status: 'failed', reason: 'the screen holds an error message' } });
  // The step's own cap, and the test's: a step that wants more than the test has left is a budget stop.
  for (const [caps, overCap] of [[{ maxActionsPerStep: 1 }, 'failed'], [{ maxActionsPerTest: 1 }, 'error']] as const) {
    for (const [verdict, status] of [[done(), 'passed'], [failed, 'failed'], [tapNext(), overCap]] as const) {
      const store = newStore();
      await seed(store, ['Type milk'], { screen: SCOPE.screen!, actions: [typed] });
      const app = unseenKeys();
      const r = await run(compiled([step('Type milk')]), [verdict], { cache: { store, appVersion: '1' }, budgetConfig: { caps } }, app);
      const what = `${Object.keys(caps)[0]}, ${status}`;
      assert.equal(r.res.status, status, `${what}: ${r.res.message}`);
      assert.equal(r.calls, 1, what);
      assert.deepEqual(app.performed, [typed.action], `${what}: nothing is done past the cap`);
      assert.equal(r.res.steps[0]!.actionsUsed, 1, what);
      if (verdict !== failed && status !== 'passed') {
        assert.equal(r.res.steps[0]!.result!.cause, 'max-actions', what);
        assert.match(r.res.steps[0]!.result!.reason, /max actions \(1\) reached while replaying: .*no field that takes input, is to be seen/, what);
      }
    }
  }
});

test('after keys that nothing was seen to take, the replay sends nothing more', async () => {
  const store = newStore();
  await seed(store, ['Type milk and tap Next'], { screen: SCOPE.screen!, actions: [{ action: { type: 'input_text', text: 'milk' }, before: 'a', after: 'b' }, nextTapAction()] });
  const app = unseenKeys();
  const r = await run(compiled([step('Type milk and tap Next')]), [tapNext(), done()], { cache: { store, appVersion: '1' } }, app);
  assert.equal(r.res.status, 'passed', r.res.message);
  assert.deepEqual(app.performed.map((a) => a.type), ['input_text', 'tap'], 'the tap is the live agent\'s, not the replay\'s');
  assert.equal(app.data.count, 1);
  assert.deepEqual(r.res.steps[0]!.result!.actions.map((a) => a.action.type), ['input_text', 'tap']);
  assert.equal(r.calls, 2);
});
