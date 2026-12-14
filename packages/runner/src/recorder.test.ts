// The replay-cache recorder (openspec/specs/replay-cache, "Record on green"; task 1.2 of the archived
// change openspec/changes/archive/2026-12-13-add-replay-cache): compiled tests run through runTest
// against a stateful fake app (@appolo/agent/testing) with a scripted fake planner, and the resolved
// actions of a passing test land in the file-backed cache with keys chained over the executed sequence.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CostMeter } from '@appolo/providers';
import { FakeApp, SHOP_APP, fakeLlm, loginApp, reply, type FakeAppSpec, type FakeStep } from '@appolo/agent/testing';
import { FileReplayCache, MemoryReplayCache, cacheFileName, stepKeys, type CacheFile, type ReplayCache } from '@appolo/replay';
import { SecretVault, compileTestFile, workspaceAt, type Assertion, type CompiledTest, type ResolvedStep } from '@appolo/spec';
import { RunBudget, type Clock } from './budget.js';
import { canonicalJson, cacheStepText, recordPassedTest, type TestCacheOptions } from './recorder.js';
import { runTest, type RunTestInput, type TestResult } from './run-test.js';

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
const base = { plan: '[→ step]', think: 'thinking' };
const act = (action: unknown): FakeStep => reply({ ...base, decision: { status: 'act', action } });
const tap = (): FakeStep => act({ type: 'tap', target: { description: 'the Next button', index: NEXT } });
const done = (): FakeStep => reply({ ...base, decision: { status: 'done', reason: 'done' } });
const failed = (): FakeStep => reply({ ...base, decision: { status: 'failed', reason: 'error banner shown' } });

const source = { file: 'tests/t.yaml', flows: [] };
const step = (text: string): ResolvedStep => ({ kind: 'action', text, source });
const check = (a: Assertion): ResolvedStep => ({ kind: 'assert', assert: a, source });
function compiled(steps: ResolvedStep[], extra: Partial<CompiledTest> = {}): CompiledTest {
  return {
    id: 't', name: 't', file: 'tests/t.yaml', relativePath: 't.yaml', tags: [], retries: 0,
    setup: [], steps, expected_state: [], teardown: [], secrets: [], ...extra,
  };
}

async function tempRoot(t: { after(fn: () => Promise<void>): void }): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'appolo-recorder-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A file cache under `root` that collects its warnings. */
function fileCache(root: string, redact: (s: string) => string = (s) => s): { store: FileReplayCache; warnings: string[] } {
  const warnings: string[] = [];
  return { store: new FileReplayCache(root, { redact, warn: (m) => warnings.push(m) }), warnings };
}

async function readCache(root: string, testId = 't'): Promise<CacheFile | undefined> {
  try {
    return JSON.parse(await readFile(path.join(root, '.appolo', 'cache', cacheFileName(testId, 'android')), 'utf8')) as CacheFile;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

/** Run `t` on a fresh app (counter by default), advancing the fake clock whenever the test is idle. */
async function run(t: CompiledTest, planner: FakeStep[] | { planner: FakeStep[]; grounder?: FakeStep[] }, input: Partial<RunTestInput> = {}, app: FakeApp = new FakeApp(counterApp())): Promise<TestResult> {
  const clock = new FakeClock();
  const budget = new RunBudget({ clock }).startTest(t);
  const script = Array.isArray(planner) ? { planner } : planner;
  const llm = (meter: CostMeter) => fakeLlm(script, { meter }).llm;
  const pending = runTest({ test: t, driver: app, llm, budget, sink: { finish: () => {} }, appIds: [SHOP_APP], platform: 'android', graceMs: 50, ...input });
  let settled = false;
  void pending.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < 2_000 && !settled; i++) {
    await new Promise((r) => setImmediate(r));
    if (!settled) clock.advance(100);
  }
  return pending;
}

const SCOPE = { testId: 't', platform: 'android' as const, appVersion: '1.2.3', screen: { width: 1080, height: 2400 } };

test('a passing test writes one entry per action step, keyed by the chain over setup, steps and assertions', async (t) => {
  const root = await tempRoot(t);
  const { store, warnings } = fileCache(root);
  const assertion: Assertion = { text_equals: { value: 'Count: 3', target: 'id:count' } };
  const tc = compiled([step('Tap Next'), step('Tap Next again')], {
    setup: [step('Tap Next first')],
    expected_state: [check(assertion)],
    teardown: [step('Tap Next to clean up')],
  });
  const res = await run(tc, [tap(), done(), tap(), done(), tap(), done(), tap(), done()], { cache: { store, appVersion: '1.2.3' } });
  assert.equal(res.status, 'passed', res.message);
  const file = await readCache(root);
  assert.ok(file, 'the cache file was written');
  assert.equal(file.appVersion, '1.2.3');
  const keys = stepKeys(SCOPE, ['action:Tap Next first', 'action:Tap Next', 'action:Tap Next again', `assert:${canonicalJson(assertion)}`]);
  assert.deepEqual(file.steps.map((s) => [s.index, s.key]), [[0, keys[0]], [1, keys[1]], [2, keys[2]]], 'no entry for the assertion or teardown');
  for (const s of file.steps) {
    assert.equal(s.profile, 'flash');
    assert.deepEqual(s.screen, { width: 1080, height: 2400 });
    assert.equal(s.actions.length, 1);
    assert.equal(s.actions[0]!.action.type, 'tap');
    assert.equal(s.actions[0]!.selector?.id, 'next');
  }
  assert.deepEqual(warnings, []);
});

test('the key text is the compiled step text (plus expected); an assertion is canonical JSON', () => {
  assert.equal(canonicalJson({ b: [{ d: 1, c: 2 }], a: 'x' }), '{"a":"x","b":[{"c":2,"d":1}]}');
  assert.equal(cacheStepText(check({ visible: 'X' })), 'assert:{"visible":"X"}');
  assert.equal(cacheStepText(step('Tap')), 'action:Tap');
  assert.equal(cacheStepText(step('Tap'), 'ok'), 'action:Tap\0expected:ok');
});

test('flash and pro record the same keys (the goal flash sends is not in the key)', async (t) => {
  const tc = compiled([step('Tap Next'), step('Tap Next again')], { expected_state: [step('The counter shows 2')] });
  const keysOf = async (profile: 'flash' | 'pro'): Promise<string[]> => {
    const root = await tempRoot(t);
    const { store } = fileCache(root);
    const planner = [tap(), done(), tap(), done()];
    const verdict = reply({ verdict: 'pass', reason: 'shows 2', evidence: 'Count: 2' });
    const llm = (meter: CostMeter) => fakeLlm({ planner, verifier: [verdict, verdict, verdict] }, { meter }).llm;
    const res = await run(tc, planner, { profile, llm, cache: { store, appVersion: '1' } });
    assert.equal(res.status, 'passed', `${profile}: ${res.message}`);
    return (await readCache(root))!.steps.map((s) => s.key);
  };
  const flash = await keysOf('flash');
  assert.deepEqual(await keysOf('pro'), flash);
  assert.deepEqual(flash, stepKeys({ ...SCOPE, appVersion: '1' }, ['action:Tap Next', 'action:Tap Next again\0expected:The counter shows 2']));
});

test('a failing test writes nothing', async (t) => {
  const root = await tempRoot(t);
  const { store } = fileCache(root);
  const res = await run(compiled([step('Tap Next'), step('Tap Next again')]), [tap(), done(), tap(), failed()], { cache: { store } });
  assert.equal(res.status, 'failed');
  assert.equal(await readCache(root), undefined);
  assert.deepEqual(await readdir(root), [], 'not even the cache directory');
});

test('a test whose expected_state assertion fails writes nothing', async (t) => {
  const root = await tempRoot(t);
  const { store } = fileCache(root);
  const res = await run(compiled([step('Tap Next')], { expected_state: [check({ text_equals: { target: 'id:count', value: 'Count: 9' } })] }), [tap(), done()], {
    cache: { store }, assertionTimeoutMs: 300,
  });
  assert.equal(res.status, 'failed');
  assert.equal(await readCache(root), undefined);
});

test('without cache (--no-cache) nothing is written', async (t) => {
  const root = await tempRoot(t);
  const res = await run(compiled([step('Tap Next')]), [tap(), done()]);
  assert.equal(res.status, 'passed');
  assert.deepEqual(await readdir(root), []);
});

test('a step typing ${secrets.x} stores only the placeholder', async (t) => {
  const root = await tempRoot(t);
  const vault = new SecretVault({ password: 'hunter2-secret' });
  const { store } = fileCache(root, (s) => vault.scrub(s));
  const app = new FakeApp(loginApp({ email: 'ann@example.com', password: 'hunter2-secret' }));
  const field = app.find('password').index;
  const tc = compiled([step('Type ${secrets.password} into the password field')], { secrets: ['password'] });
  const res = await run(tc, [act({ type: 'input_text', text: '${secrets.password}', target: { description: 'the password field', index: field } }), done()], {
    vault, cache: { store },
  }, app);
  assert.equal(res.status, 'passed', res.message);
  assert.equal(app.fields.password, 'hunter2-secret', 'the device got the value');
  const text = await readFile(path.join(root, '.appolo', 'cache', cacheFileName('t', 'android')), 'utf8');
  assert.doesNotMatch(text, /hunter2-secret/);
  const file = JSON.parse(text) as CacheFile;
  const typed = file.steps[0]!.actions.find((a) => a.action.type === 'input_text');
  assert.deepEqual(typed?.action, { type: 'input_text', text: '${secrets.password}' });
});

test('a step with a non-replayable action or a secret value is not stored', async () => {
  const store = new MemoryReplayCache({ redact: (s) => s.replaceAll('hunter2-secret', '${secrets.pw}'), warn: () => {} });
  const tapAt = { action: { type: 'tap' as const, target: { x: 1, y: 2 } }, before: 'a', after: 'b' };
  const res = await recordPassedTest({
    cache: { store, appVersion: '1' }, testId: 't', platform: 'android', profile: 'flash',
    steps: [
      { index: 0, text: 'action:one', cacheable: true, actions: [tapAt], screen: SCOPE.screen },
      { index: 1, text: 'action:two', cacheable: true, actions: [{ action: { type: 'input_text', text: '***' }, before: 'a', after: 'b', replayable: false }] },
      { index: 2, text: 'action:three', cacheable: true, actions: [{ action: { type: 'input_text', text: 'hunter2-secret' }, before: 'a', after: 'b' }] },
    ],
  });
  assert.deepEqual(res?.stored, [0]);
  assert.deepEqual(res?.skipped, [{ index: 1, reason: 'not-replayable' }, { index: 2, reason: 'secret' }]);
  assert.doesNotMatch([...store.raw.values()].join(''), /hunter2-secret/);
});

test('editing a flow file changes the keys of the steps it expands to, and of the steps after; not those before', async (t) => {
  const root = await tempRoot(t);
  const ws = path.join(root, 'ws');
  await mkdir(path.join(ws, '.appolo', 'flows'), { recursive: true });
  await mkdir(path.join(ws, '.appolo', 'tests'), { recursive: true });
  const flow = path.join(ws, '.appolo', 'flows', 'next.yaml');
  const testFile = path.join(ws, '.appolo', 'tests', 't.yaml');
  await writeFile(testFile, 'name: Uses a flow\nsteps:\n  - Tap Next\n  - flow: next\n  - Tap Next at the end\n');
  await writeFile(flow, 'steps:\n  - Tap Next in the flow\n');
  const workspace = workspaceAt(ws);
  const { store } = fileCache(ws);
  const cache: TestCacheOptions = { store, appVersion: '1' };
  const script = (): FakeStep[] => [tap(), done(), tap(), done(), tap(), done()];

  const [first] = await compileTestFile(testFile, { workspace });
  assert.equal((await run(first!, script(), { cache })).status, 'passed');
  const before = (await readCache(ws))!.steps;
  assert.deepEqual(before.map((s) => s.index), [0, 1, 2]);

  await writeFile(flow, 'steps:\n  - Tap the Next button in the flow\n');
  const [edited] = await compileTestFile(testFile, { workspace });
  assert.equal((await run(edited!, script(), { cache })).status, 'passed');
  const after = (await readCache(ws))!.steps;
  const keysAt = (i: number) => after.filter((s) => s.index === i).map((s) => s.key);
  assert.deepEqual(keysAt(0), [before[0]!.key], 'the step before the flow keeps its key (one entry, replaced)');
  assert.deepEqual(keysAt(1), [before[1]!.key, stepKeys({ ...SCOPE, appVersion: '1' }, ['action:Tap Next', 'action:Tap the Next button in the flow'])[1]], 'the flow step has a new key');
  assert.equal(keysAt(2).length, 2, 'the step after the flow has a new key too');
  assert.notEqual(keysAt(2)[1], before[2]!.key);
});

test('params rows record under distinct scopes (one file each)', async (t) => {
  const root = await tempRoot(t);
  const ws = path.join(root, 'ws');
  await mkdir(path.join(ws, '.appolo', 'tests'), { recursive: true });
  const testFile = path.join(ws, '.appolo', 'tests', 'p.yaml');
  await writeFile(testFile, 'name: Rows ${params.n}\nparams: [{ n: "1" }, { n: "2" }]\nsteps:\n  - Tap Next ${params.n} times\n');
  const { store } = fileCache(ws);
  const rows = await compileTestFile(testFile, { workspace: workspaceAt(ws) });
  assert.deepEqual(rows.map((r) => r.id), ['p[0]', 'p[1]']);
  for (const row of rows) assert.equal((await run(row, [tap(), done()], { cache: { store, appVersion: '1' } })).status, 'passed');
  const files = (await readdir(path.join(ws, '.appolo', 'cache'))).sort();
  assert.deepEqual(files, [cacheFileName('p[0]', 'android'), cacheFileName('p[1]', 'android')].sort());
  const [a, b] = await Promise.all([readCache(ws, 'p[0]'), readCache(ws, 'p[1]')]);
  assert.equal(a!.testId, 'p[0]');
  assert.equal(b!.testId, 'p[1]');
  assert.notEqual(a!.steps[0]!.key, b!.steps[0]!.key);
});

test('update mode (--update-cache) drops entries past the last step; record mode keeps them', async (t) => {
  for (const mode of ['record', 'update'] as const) {
    const root = await tempRoot(t);
    const { store } = fileCache(root);
    // A longer, older version of the test left entries at indexes 2 and 3.
    const old = stepKeys(SCOPE, ['action:a', 'action:b', 'action:c', 'action:d']);
    const entry = (index: number) => ({ index, key: old[index]!, actions: [{ action: { type: 'back' as const }, before: 'x', after: 'y' }] });
    await store.put({ ...SCOPE, appVersion: '1' }, [entry(2), entry(3)]);
    const res = await run(compiled([step('Tap Next'), step('Tap Next again')]), [tap(), done(), tap(), done()], { cache: { store, mode, appVersion: '1' } });
    assert.equal(res.status, 'passed');
    const indexes = (await readCache(root))!.steps.map((s) => s.index);
    assert.deepEqual(indexes, mode === 'update' ? [0, 1] : [0, 1, 2, 3], mode);
  }
});

test('a cache that cannot be written never fails the test', async (t) => {
  const root = await tempRoot(t);
  await writeFile(path.join(root, '.appolo'), 'not a directory');
  const { store, warnings } = fileCache(root);
  const res = await run(compiled([step('Tap Next')]), [tap(), done()], { cache: { store, appVersion: '1' } });
  assert.equal(res.status, 'passed', res.message);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /replay cache disabled: .*not a directory/);

  // A store that throws something it does not absorb (a bug) is a warning too.
  const thrown: string[] = [];
  const broken: ReplayCache = {
    get: () => Promise.resolve(undefined),
    put: () => Promise.reject(new TypeError('boom')),
    invalidateFrom: () => Promise.resolve(true),
  };
  const res2 = await run(compiled([step('Tap Next')]), [tap(), done()], { cache: { store: broken, warn: (m) => thrown.push(m) } });
  assert.equal(res2.status, 'passed', res2.message);
  assert.deepEqual(thrown, ['replay cache: recording test t failed (boom); continuing without it']);
});

/**
 * A file cache already holding an entry (one `back`) under the keys of `texts` at the given indexes.
 * The tests that use it run in `record` mode (no replay), so the stale entry is never replayed.
 */
async function seeded(root: string, texts: string[], indexes: number[]): Promise<{ store: FileReplayCache; warnings: string[]; keys: string[] }> {
  const { store, warnings } = fileCache(root);
  const scope = { ...SCOPE, appVersion: '1' };
  const keys = stepKeys(scope, texts);
  await store.put(scope, indexes.map((index) => ({ index, key: keys[index]!, actions: [{ action: { type: 'back' as const }, before: 'x', after: 'y' }] })));
  return { store, warnings, keys };
}

test('a step that performed no action removes the stale entry under its key (it is not replayed)', async (t) => {
  const root = await tempRoot(t);
  const { store, keys } = await seeded(root, ['action:Look at the counter', 'action:Tap Next'], [0]);
  const res = await run(compiled([step('Look at the counter'), step('Tap Next')]), [done(), tap(), done()], { cache: { store, mode: 'record', appVersion: '1' } });
  assert.equal(res.status, 'passed', res.message);
  const file = (await readCache(root))!;
  assert.deepEqual(file.steps.map((s) => [s.index, s.key]), [[1, keys[1]]], 'the old entry for step 0 is gone');

  const direct = await recordPassedTest({
    cache: { store: new MemoryReplayCache({ warn: () => {} }), appVersion: '1' }, testId: 't', platform: 'android', profile: 'flash',
    steps: [{ index: 0, text: 'action:look', cacheable: true, actions: [], screen: SCOPE.screen }],
  });
  assert.deepEqual(direct?.skipped, [{ index: 0, reason: 'no-actions' }]);
});

for (const [what, error] of [
  ['refused', () => new Error('driver refused the tap')],
  ['timed out', () => Object.assign(new Error('deadline exceeded'), { name: 'TimeoutError' })],
] as const) {
  test(`a step with an action the driver ${what} is not stored, and its old entry is removed`, async (t) => {
    const root = await tempRoot(t);
    const { store, keys } = await seeded(root, ['action:Tap Next', 'action:Tap Next again'], [0]);
    let thrown = false;
    const app = new FakeApp(counterApp(), {
      beforePerform: () => {
        if (!thrown) { thrown = true; throw error(); }
      },
    });
    const res = await run(compiled([step('Tap Next'), step('Tap Next again')]), [tap(), tap(), done(), tap(), done()], { cache: { store, mode: 'record', appVersion: '1' } }, app);
    assert.equal(res.status, 'passed', res.message);
    const file = (await readCache(root))!;
    assert.deepEqual(file.steps.map((s) => [s.index, s.key]), [[1, keys[1]]], 'step 0 detoured: neither stored nor its old entry kept');
  });
}

test('a launch_app recovery after the step left the app is not stored; a step that starts outside and launches is', async (t) => {
  const launch = (): FakeStep => act({ type: 'launch_app', appId: SHOP_APP });
  // Step 0: the first tap lands the device in another app; the agent relaunches and taps again.
  const root = await tempRoot(t);
  const { store } = await seeded(root, ['action:Tap Next'], [0]);
  let taps = 0;
  const app = new FakeApp(counterApp(), {
    afterPerform: (a, action) => {
      if (action.type === 'tap' && ++taps === 1) a.foreground = 'com.other.app';
    },
  });
  const res = await run(compiled([step('Tap Next')]), [tap(), launch(), tap(), done()], { cache: { store, mode: 'record', appVersion: '1' } }, app);
  assert.equal(res.status, 'passed', res.message);
  assert.equal(await readCache(root), undefined, 'the detoured step is not stored and its old entry is removed (file now empty)');

  // A step that begins on the launcher (after a kill_app, say) and launches the app: its own path, stored.
  const root2 = await tempRoot(t);
  const { store: store2 } = fileCache(root2);
  const app2 = new FakeApp(counterApp());
  app2.foreground = 'com.android.launcher';
  const res2 = await run(compiled([step('Open the app and tap Next')]), [launch(), tap(), done()], { cache: { store: store2, appVersion: '1' } }, app2);
  assert.equal(res2.status, 'passed', res2.message);
  const file = (await readCache(root2))!;
  assert.deepEqual(file.steps[0]!.actions.map((a) => a.action.type), ['launch_app', 'tap']);
});

test('an action that never reached the device (a grounding failure) is no detour: the step is stored', async (t) => {
  const root = await tempRoot(t);
  const { store } = fileCache(root);
  // The first tap names an element the grounder cannot find: grounding fails, nothing is sent.
  const missing = act({ type: 'tap', target: { description: 'a button that is not there' } });
  const notFound = reply({ reason: 'not there', result: { status: 'not_found' } });
  const res = await run(compiled([step('Tap Next')]), { planner: [missing, tap(), done()], grounder: [notFound] }, { cache: { store, appVersion: '1' } });
  assert.equal(res.status, 'passed', res.message);
  const file = (await readCache(root))!;
  assert.deepEqual(file.steps.map((s) => s.actions.map((a) => a.action.type)), [['tap']]);
});

test('with a vault, a relaunch is still seen when the app id holds a vault value (ids compared scrubbed)', async (t) => {
  const root = await tempRoot(t);
  const { store } = await seeded(root, ['action:Tap Next'], [0]);
  // The observation events reach the runner scrubbed: `com.${secrets.org}.shop`.
  const vault = new SecretVault({ org: 'example' });
  let taps = 0;
  const app = new FakeApp(counterApp(), {
    afterPerform: (a, action) => {
      if (action.type === 'tap' && ++taps === 1) a.foreground = 'com.other.app';
    },
  });
  const launch = act({ type: 'launch_app', appId: SHOP_APP });
  const res = await run(compiled([step('Tap Next')]), [tap(), launch, tap(), done()], { vault, cache: { store, mode: 'record', appVersion: '1' } }, app);
  assert.equal(res.status, 'passed', res.message);
  assert.equal(await readCache(root), undefined, 'the detoured step is not stored and its old entry is removed');
});

test('nothing is recorded when budget.dispose() throws', async (t) => {
  const root = await tempRoot(t);
  const { store } = fileCache(root);
  const tc = compiled([step('Tap Next')]);
  const budget = new RunBudget({ clock: new FakeClock() }).startTest(tc);
  const dispose = budget.dispose.bind(budget);
  budget.dispose = () => { dispose(); throw new Error('dispose failed'); };
  await assert.rejects(run(tc, [tap(), done()], { budget, cache: { store, appVersion: '1' } }), /dispose failed/);
  assert.deepEqual(await readdir(root), [], 'nothing written');
});

test('the screen in the key is the one the driver reports; with none, nothing is recorded (one warning per store)', async (t) => {
  const root = await tempRoot(t);
  const { store, warnings } = fileCache(root);
  const noScreen = (): FakeApp => {
    const app = new FakeApp(counterApp());
    const snapshot = app.snapshot.bind(app);
    // The hierarchy still spans 1080 x ...: a guess from it must not be used.
    app.snapshot = () => { const { screen: _drop, ...obs } = snapshot(); return obs; };
    return app;
  };
  for (let i = 0; i < 2; i++) {
    const res = await run(compiled([step('Tap Next')]), [tap(), done()], { cache: { store, appVersion: '1' } }, noScreen());
    assert.equal(res.status, 'passed', res.message);
  }
  assert.deepEqual(await readdir(root), [], 'nothing written');
  assert.deepEqual(warnings, [], 'the store saw nothing');

  // The warning above went to process.emitWarning (once for that store); a new store warns once through cache.warn.
  const told: string[] = [];
  const cache: TestCacheOptions = { store: fileCache(root).store, appVersion: '1', warn: (m) => told.push(m) };
  for (let i = 0; i < 2; i++) await run(compiled([step('Tap Next')]), [tap(), done()], { cache }, noScreen());
  assert.equal(told.length, 1);
  assert.match(told[0]!, /reported no screen size, so nothing is recorded/);

  // A reported size (not the hierarchy's extent) goes into the scope.
  const root2 = await tempRoot(t);
  const { store: store2 } = fileCache(root2);
  const tablet = new FakeApp({ ...counterApp(), size: { width: 1600, height: 2560 } });
  assert.equal((await run(compiled([step('Tap Next')]), [tap(), done()], { cache: { store: store2, appVersion: '1' } }, tablet)).status, 'passed');
  const file = (await readCache(root2))!;
  assert.deepEqual(file.steps[0]!.screen, { width: 1600, height: 2560 });
  assert.equal(file.steps[0]!.key, stepKeys({ ...SCOPE, appVersion: '1', screen: { width: 1600, height: 2560 } }, ['action:Tap Next'])[0]);
});

test('the cache is written after sink.finish, and a slow write is bounded and never fails the test', async () => {
  const order: string[] = [];
  const inner = new MemoryReplayCache({ warn: () => {} });
  const store: ReplayCache = {
    get: (s, k) => inner.get(s, k),
    put: (s, e) => { order.push('put'); return inner.put(s, e); },
    invalidateFrom: (s, i) => inner.invalidateFrom(s, i),
  };
  const res = await run(compiled([step('Tap Next')]), [tap(), done()], { cache: { store, appVersion: '1' }, sink: { finish: () => { order.push('finish'); } } });
  assert.equal(res.status, 'passed', res.message);
  assert.deepEqual(order, ['finish', 'put']);

  const told: string[] = [];
  const hung: ReplayCache = { ...store, put: () => new Promise(() => {}) };
  const started = Date.now();
  // The never-settling put holds no handle (a real write would): keep the loop alive for the (unref'd) timer.
  const keepAlive = setInterval(() => {}, 1_000);
  const out = await recordPassedTest({
    cache: { store: hung, appVersion: '1', writeTimeoutMs: 20, warn: (m) => told.push(m) }, testId: 't', platform: 'android', profile: 'flash',
    steps: [{ index: 0, text: 'action:one', cacheable: true, actions: [{ action: { type: 'back' }, before: 'a', after: 'b' }], screen: SCOPE.screen }],
  });
  clearInterval(keepAlive);
  assert.equal(out, undefined);
  assert.ok(Date.now() - started < 2_000);
  assert.deepEqual(told, ['replay cache: recording test t took longer than 20 ms; continuing without waiting for it']);
});
