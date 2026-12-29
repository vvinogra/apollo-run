// Scenario coverage for the replay cache spec (openspec/specs/replay-cache/spec.md; the change that
// introduced it is openspec/changes/archive/2026-12-13-add-replay-cache). Every scenario of
// the spec maps to the tests that prove it, as `<package>/src/<file> > <test name>`, the name being
// the test's first argument as written (a template literal's `${...}` included). The last test in
// this file checks the map: every scenario of the spec is listed, nothing else is, and every named
// test is declared (`test(` or `it(` with exactly that name) in its file, outside this header. The
// tests below the map fill what the per-module suites left open, mostly the end-to-end side of
// store-level scenarios. The CLI round trip (record, replay with no model call, edit a step, rename
// a button and heal) is in cli/src/replay-spec.test.ts: the runner cannot import the CLI, which
// depends on it.
//
// Scenario: Second run
//   runner/src/replayer.test.ts > second run of an unchanged passing test makes no model calls for its steps
//   cli/src/replay-spec.test.ts > CLI round trip: record, replay with no model call, edit a step, rename a button and heal, then replay everything
// Scenario: Selector not found
//   runner/src/replayer.test.ts > a renamed button misses: only that step calls the model, and the cache is updated
//   runner/src/replayer.test.ts > a miss after some replayed actions runs the rest of the step live from the current screen
// Scenario: Secret replayed
//   runner/src/replayer.test.ts > a secret typed on replay reaches the driver; events and the record keep only the placeholder
// Scenario: Hidden duplicate
//   runner/src/replayer.test.ts > refind: hidden and off-screen duplicates are never candidates
//   runner/src/replayer.test.ts > replay never taps a hidden or off-screen duplicate: with the visible target gone it is a miss
//   runner/src/replay-spec.test.ts > Hidden duplicate: with only a hidden copy of the target left, nothing is tapped and the step runs live
// Scenario: Sliver of the target
//   agent/src/test/observation.test.ts > actionable: a tap target needs at least MIN_TARGET_SIZE x MIN_TARGET_SIZE of it on the screen
//   agent/src/test/grounder.test.ts > a sliver below the minimum tap size is a GroundingError, as replay misses it
//   runner/src/replay-spec.test.ts > Sliver of the target: refind misses below 4x4 visible and taps inside a 4 px strip
//   runner/src/replay-spec.test.ts > Sliver of the target: a target scrolled to a 1 px sliver is a replay miss, and the live loop cannot tap it either
// Scenario: Cached action the live agent cannot emit
//   runner/src/replayer.test.ts > cachedActionProblem: only what the live planner could emit, under the live policy
//   runner/src/replayer.test.ts > a cached launch_app with permissions is a miss and is never sent
//   runner/src/replayer.test.ts > a cached action the policy refuses is a miss and is never sent
// Scenario: App build unknown
//   cli/src/cli.test.ts > replay cache: with no app_file the cache is written but never read, with one warning saying how to enable it
// Scenario: Keys nothing was seen to take
//   runner/src/replayer.test.ts > typing that nothing was seen to take is not a replay hit: the live agent judges the screen
//   runner/src/replayer.test.ts > after keys that nothing was seen to take, the replay sends nothing more
// Scenario: Keys that used the last action
//   runner/src/replayer.test.ts > keys nothing was seen to take that used the last action still get the live agent's look, which acts no more
// Scenario: Passing test
//   runner/src/recorder.test.ts > a passing test writes one entry per action step, keyed by the chain over setup, steps and assertions
// Scenario: Failing test
//   runner/src/recorder.test.ts > a failing test writes nothing
//   runner/src/recorder.test.ts > a test whose expected_state assertion fails writes nothing
//   runner/src/replayer.test.ts > self-heal: a later step failing keeps the healed entry; a step that misses and fails live keeps its old entry
// Scenario: Button renamed
//   runner/src/replayer.test.ts > a renamed button misses: only that step calls the model, and the cache is updated
//   cli/src/replay-spec.test.ts > CLI round trip: record, replay with no model call, edit a step, rename a button and heal, then replay everything
// Scenario: Later step fails
//   runner/src/replayer.test.ts > self-heal: a later step failing keeps the healed entry; a step that misses and fails live keeps its old entry
//   runner/src/replayer.test.ts > self-heal: a partial replay plus live continuation stores the combined actions under the same key
// Scenario: Healed step fails live
//   runner/src/replayer.test.ts > self-heal: a later step failing keeps the healed entry; a step that misses and fails live keeps its old entry
// Scenario: Expected-state assertion fails
//   runner/src/replayer.test.ts > self-heal: the step carrying the expected-state check heals only once the expected_state asserts pass
// Scenario: Secret in the healed path
//   runner/src/replayer.test.ts > self-heal: a heal the store would refuse (a secret value) is not written, so the old entry stays
// Scenario: Refused step in a passing test
//   runner/src/replayer.test.ts > self-heal: in a passing test, a step that may not heal (detour, secret) loses its old entry to the green recording
// Scenario: Slow cache write
//   runner/src/replayer.test.ts > self-heal: heals are written after sink.finish, so a slow write never changes the result or the time budget
//   runner/src/recorder.test.ts > the cache is written after sink.finish, and a slow write is bounded and never fails the test
// Scenario: Run cancelled after a heal
//   runner/src/replayer.test.ts > self-heal: a run cancel after a heal was queued writes nothing
// Scenario: Run cancelled during teardown
//   runner/src/replayer.test.ts > self-heal: a run cancel after the test's verdict (during teardown or sink.finish) still writes no heal
// Scenario: Timed out after a heal
//   runner/src/replayer.test.ts > self-heal: a test that times out after a heal was queued still writes the heal
// Scenario: Edited step 3
//   runner/src/replayer.test.ts > editing step 3: steps 1-2 replay, 3 onward run live
//   cli/src/replay-spec.test.ts > CLI round trip: record, replay with no model call, edit a step, rename a button and heal, then replay everything
// Scenario: New app build or screen
//   replay/src/store.test.ts > keys depend on test id, platform and app version
//   replay/src/store.test.ts > keys depend on screen size (and so orientation) and app binary hash
//   runner/src/replayer.test.ts > a different screen size misses everywhere (it is in the key)
//   runner/src/replay-spec.test.ts > New app build or screen: another app version, build hash or platform misses every step
//   cli/src/cli.test.ts > replay cache: a second run replays the passing test with no model calls and prints the counts
// Scenario: Edited device step
//   runner/src/device-step.test.ts > a device step is part of the replay key chain: changing it changes the keys of the steps after it
// Scenario: Corrupt cache file
//   replay/src/store.test.ts > file: corrupt, unknown version, wrong test and oversized files read as a miss with one warning
//   runner/src/replay-spec.test.ts > Corrupt cache file: its steps run live with one warning, the next green run rewrites it, and the run after replays
// Scenario: Symlinked cache directory
//   replay/src/store.test.ts > file: a symlinked ${which} disables the cache, nothing written outside
//   runner/src/replay-spec.test.ts > Symlinked cache directory: every step runs live, one warning, nothing written through the link (${linked})
// Scenario: Secret typed
//   runner/src/recorder.test.ts > a step typing ${secrets.x} stores only the placeholder
//   runner/src/recorder.test.ts > a step with a non-replayable action or a secret value is not stored
// Scenario: Second run of a test that remembers a value
//   runner/src/step-memory.test.ts > a step that keeps a value, and every step given one, runs live and is not cached
// Scenario: The value changes between runs
//   runner/src/step-memory.test.ts > a step that keeps a value, and every step given one, runs live and is not cached
// Scenario: A wrong action caught by the check-only step
//   runner/src/replayer.test.ts > self-heal (${profile}): with a step after the last action, its heal waits for the check-only step
// Scenario: The check-only step acts
//   runner/src/replayer.test.ts > a check-only step that asks to act does nothing, fails the test and heals nothing
//   runner/src/run-test.test.ts > the check may only look: an action it wants fails the test, with or without actions left
// Scenario: A failing check after replayed steps
//   runner/src/replayer.test.ts > a failing check-only step after replayed steps suggests --cache update
// Scenario: A check inside an action step
//   runner/src/replayer.test.ts > a step that also asks to check something is looked at again after its replay
// Scenario: A Verify step that only waited
//   runner/src/replayer.test.ts > a Verify step that only waited is looked at again after its replay
// Scenario: A check between two actions
//   runner/src/replayer.test.ts > a check that could only be seen between actions keeps the step out of the cache
// Scenario: A step that only acts
//   runner/src/replayer.test.ts > second run of an unchanged passing test makes no model calls for its steps
// Scenario: A toast from a replayed action
//   runner/src/replayer.test.ts > after a replayed step, the look at it and the check are shown what its actions produced
// Scenario: A wait after the replay stopped
//   runner/src/replayer.test.ts > a wait made live after a replay took over keeps the replayed tap's message
// Scenario: The look writes a value down
//   runner/src/replayer.test.ts > what the look at a replayed step writes down does not stop later steps replaying
// Scenario: A dialog that draws late
//   runner/src/replayer.test.ts > a target that draws after the screen was judged settled is looked for again
// Scenario: Gone for good
//   runner/src/replayer.test.ts > a target that draws after the screen was judged settled is looked for again
//
// Requirement text with no scenario of its own: `--cache off` and `--cache update`
// (recorder.test.ts > without cache (--cache off) nothing is written; update mode (--cache update)
// drops entries past the last step; record mode keeps them; replayer.test.ts > --cache off, record
// and --cache update never read the cache) and a failed write (recorder.test.ts > a cache that
// cannot be written never fails the test).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CostMeter } from '@apollo-run/providers';
import { FakeApp, SHOP_APP, fakeLlm, reply, type FakeAppSpec, type FakeStep } from '@apollo-run/agent/testing';
import { FileReplayCache, MemoryReplayCache, refind, type CacheFile, type ReplayCache } from '@apollo-run/replay';
import type { CompiledTest, ResolvedStep } from '@apollo-run/spec';
import type { Platform, UiNode } from '@apollo-run/devices';
import { RunBudget, type Clock } from './budget.js';
import type { TestCacheOptions } from './recorder.js';
import { runTest, type RunTestInput, type TestEvent, type TestResult } from './run-test.js';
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

interface CounterOptions {
  /** The text of the +10 button. Default `Add ten`. */
  tenText?: string;
  /** Top of the +10 button. Default 900; past 2260 it runs off the bottom of the 1080x2400 screen. */
  tenY?: number;
}

/** A counter with two buttons: Next (+1) and Add ten (+10), whose text and position can change. */
function counterApp(opts: CounterOptions = {}): FakeAppSpec {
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
          {
            key: 'ten', className: 'android.widget.Button', id: 'ten', text: opts.tenText ?? 'Add ten', bounds: { x: 60, y: opts.tenY ?? 900, width: 960, height: 140 },
            onTap: (a) => { a.data.count = Number(a.data.count ?? 0) + 10; },
          },
        ],
      },
    },
  };
}

/** The counter app; with `hideTen`, the +10 button is reported with `visibleToUser: false` (still drawn and tappable). */
function counter(opts: CounterOptions & { hideTen?: boolean } = {}): FakeApp {
  const app = new FakeApp(counterApp(opts));
  if (opts.hideTen) {
    const ten = app.find('ten').index;
    const snapshot = app.snapshot.bind(app);
    app.snapshot = () => {
      const obs = snapshot();
      return { ...obs, hierarchy: obs.hierarchy.map((n) => (n.index === ten ? { ...n, visibleToUser: false } : n)) };
    };
  }
  return app;
}

const probe = new FakeApp(counterApp());
const NEXT = probe.find('next').index;
const TEN = probe.find('ten').index;
const base = { plan: '[→ step]', think: 'thinking' };
const act = (action: unknown): FakeStep => reply({ ...base, decision: { status: 'act', action } });
const tapNext = (): FakeStep => act({ type: 'tap', target: { description: 'the Next button', index: NEXT } });
const tapTen = (): FakeStep => act({ type: 'tap', target: { description: 'the Add ten button', index: TEN } });
const done = (): FakeStep => reply({ ...base, decision: { status: 'done', reason: 'done' } });
const failStep = (): FakeStep => reply({ ...base, decision: { status: 'failed', reason: 'not possible' } });

const source = { file: 'tests/t.yaml', flows: [] };
const step = (text: string): ResolvedStep => ({ kind: 'action', text, source });
function compiled(texts: string[]): CompiledTest {
  return {
    id: 't', name: 't', file: 'tests/t.yaml', relativePath: 't.yaml', tags: [], retries: 0,
    setup: [], steps: texts.map(step), expected_state: [], teardown: [], secrets: [],
  };
}

interface Run { res: TestResult; calls: number; events: TestEvent[]; app: FakeApp }

/** Run `t` on `app` with the cache, advancing the fake clock whenever the test is idle; counts model calls. */
async function run(t: CompiledTest, planner: FakeStep[], cache: TestCacheOptions, app: FakeApp = counter(), extra: Partial<RunTestInput> = {}): Promise<Run> {
  const clock = new FakeClock();
  const budget = new RunBudget({ clock }).startTest(t);
  let calls = 0;
  const llm = (meter: CostMeter) => {
    const fake = fakeLlm({ planner }, { meter });
    const generateStructured: typeof fake.llm.generateStructured = (...args) => { calls++; return fake.llm.generateStructured(...args); };
    return { generateStructured };
  };
  const events: TestEvent[] = [];
  const pending = runTest({
    test: t, driver: app, llm, budget, sink: { onEvent: (e) => events.push(e), finish: () => {} }, appIds: [SHOP_APP], platform: 'android', graceMs: 50, cache, ...extra,
  });
  return { res: await driveClock(clock, pending, 100), calls, events, app };
}

const taps = (app: FakeApp) => app.performed.filter((a) => a.type === 'tap');
const replays = (r: Run) => r.res.steps.map((s) => s.replay?.status);

test('Hidden duplicate: with only a hidden copy of the target left, nothing is tapped and the step runs live', async () => {
  const cache = { store: new MemoryReplayCache({ warn: () => {} }), appVersion: '1' };
  const tc = compiled(['Tap Add ten']);
  assert.equal((await run(tc, [tapTen(), done()], cache)).res.status, 'passed');

  // The +10 button is still in the hierarchy with the same id and text, but not shown to the user.
  const r = await run(tc, [failStep()], cache, counter({ hideTen: true }));
  assert.equal(r.res.steps[0]!.replay?.status, 'miss');
  assert.match(r.res.steps[0]!.replay!.reason!, /^action 1 \(tap\): no visible element matches id "ten", text "Add ten"/);
  assert.deepEqual(taps(r.app), [], 'nothing was tapped');
  assert.equal(r.app.data.count, undefined);
  assert.equal(r.calls, 1, 'the step ran live (the planner gave up)');
  assert.equal(r.res.status, 'failed');
});

test('Sliver of the target: refind misses below 4x4 visible and taps inside a 4 px strip', () => {
  const screen = { width: 1080, height: 2400 };
  const row = (y: number, height = 140, x = 60, width = 960): UiNode => ({ index: 5, role: 'button', id: 'row', text: 'Row', bounds: { x, y, width, height }, enabled: true, children: [] });
  const selector = { id: 'row', text: 'Row', index: 5 };
  for (const sliver of [row(2399), row(2397), row(1000, 1), row(1000, 140, 1079, 300)]) {
    const r = refind(selector, [sliver], { screen });
    assert.equal(r.ok, false, JSON.stringify(sliver.bounds));
    assert.match(r.ok ? '' : r.reason, /no visible element matches/);
  }
  // A 1 px sliver of a copy is no candidate, so it cannot make the shown match ambiguous.
  const shown = { ...row(600), index: 6 };
  const pick = refind({ id: 'row', text: 'Row' }, [row(2399), shown], { screen });
  assert.deepEqual(pick.ok && [pick.node.index, pick.point], [6, { x: 540, y: 670 }]);
  // Exactly 4 px on screen (y 2396-2399): a candidate, tapped inside it.
  const strip = refind(selector, [row(2396)], { screen });
  assert.deepEqual(strip.ok && strip.point, { x: 540, y: 2398 });
});

test('Sliver of the target: a target scrolled to a 1 px sliver is a replay miss, and the live loop cannot tap it either', async () => {
  const cache = { store: new MemoryReplayCache({ warn: () => {} }), appVersion: '1' };
  const tc = compiled(['Tap Add ten']);
  assert.equal((await run(tc, [tapTen(), done()], cache)).res.status, 'passed');

  // Pushed down so only its top pixel row is on the screen (clipped to y 2399, height 1).
  const sliver = counter({ tenY: 2399 });
  assert.deepEqual(sliver.find('ten').bounds, { x: 60, y: 2399, width: 960, height: 1 });
  assert.equal(sliver.find('ten').index, TEN);
  // Live, the planner names the sliver: grounding refuses it (nothing sent), and the planner gives up.
  const r = await run(tc, [tapTen(), failStep()], cache, sliver);
  assert.equal(r.res.steps[0]!.replay?.status, 'miss');
  assert.match(r.res.steps[0]!.replay!.reason!, /no visible element matches id "ten", text "Add ten"/);
  const failed = r.events.flatMap((e) => (e.type === 'agent' && e.event.type === 'action-failed' ? [e.event] : []));
  assert.deepEqual(failed.map((e) => e.cause), ['grounding']);
  assert.match(failed[0]!.error, /shows only 960x1 on the screen; a tap target needs at least 4x4: swipe to bring it fully into view/);
  assert.deepEqual(taps(r.app), [], 'neither replay nor the live loop tapped the sliver');
  assert.equal(r.res.status, 'failed');

  // With 4 px showing it is a target again: the cached tap replays inside the strip, no model call.
  const strip = counter({ tenY: 2396 });
  const hit = await run(tc, [], cache, strip);
  assert.equal(hit.res.status, 'passed', hit.res.message);
  assert.equal(hit.calls, 0);
  assert.deepEqual(taps(hit.app), [{ type: 'tap', target: { x: 540, y: 2398 } }]);
  assert.equal(hit.app.data.count, 10);
});

test('New app build or screen: another app version, build hash or platform misses every step', async () => {
  const texts = ['Tap Next', 'Tap Add ten'];
  const recorded: Partial<TestCacheOptions> = { appVersion: '1', appBinaryHash: 'a'.repeat(64) };
  const variants: [string, Partial<TestCacheOptions>, Platform][] = [
    ['same build', recorded, 'android'],
    ['app version', { ...recorded, appVersion: '2' }, 'android'],
    ['build hash', { ...recorded, appBinaryHash: 'b'.repeat(64) }, 'android'],
    ['platform', recorded, 'ios'],
  ];
  for (const [what, scope, platform] of variants) {
    const store = new MemoryReplayCache({ warn: () => {} });
    assert.equal((await run(compiled(texts), [tapNext(), done(), tapTen(), done()], { store, ...recorded })).res.status, 'passed');
    const same = what === 'same build';
    const r = await run(compiled(texts), same ? [] : [tapNext(), done(), tapTen(), done()], { store, ...scope }, counter(), { platform });
    assert.equal(r.res.status, 'passed', `${what}: ${r.res.message}`);
    if (same) {
      assert.deepEqual(replays(r), ['hit', 'hit'], what);
      assert.equal(r.calls, 0, what);
    } else {
      assert.deepEqual(r.res.steps.map((s) => s.replay), [0, 1].map(() => ({ status: 'miss', actions: 0, reason: 'no cached entry for this step' })), what);
      assert.equal(r.calls, 4, `${what}: every step ran live`);
    }
    assert.equal(r.app.data.count, 11, what);
  }
});

/** A temp workspace root for a file-backed cache. */
async function workspace(t: { after(fn: () => Promise<void>): void }): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-replay-spec-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('Corrupt cache file: its steps run live with one warning, the next green run rewrites it, and the run after replays', async (t) => {
  const root = await workspace(t);
  const warnings: string[] = [];
  const fileCache = (): TestCacheOptions => ({ store: new FileReplayCache(root, { redact: (s) => s, warn: (m) => warnings.push(m) }), appVersion: '1' });
  const tc = compiled(['Tap Next', 'Tap Add ten']);
  const script = (): FakeStep[] => [tapNext(), done(), tapTen(), done()];
  assert.equal((await run(tc, script(), fileCache())).res.status, 'passed');
  const dir = path.join(root, '.apollo', 'cache');
  const [name, ...others] = await readdir(dir);
  assert.ok(name && others.length === 0);
  const file = path.join(dir, name);
  await writeFile(file, '{"schema": 1, "steps": [');

  const cache = fileCache();
  const live = await run(tc, script(), cache);
  assert.equal(live.res.status, 'passed', live.res.message);
  assert.deepEqual(replays(live), ['miss', 'miss']);
  assert.equal(live.calls, 4, 'both steps ran live');
  assert.equal(warnings.length, 1, warnings.join('\n'));
  assert.match(warnings[0]!, new RegExp(`replay cache ${name.replace(/\./g, '\\.')}: .*treating as a miss`));
  const rewritten = JSON.parse(await readFile(file, 'utf8')) as CacheFile;
  assert.deepEqual(rewritten.steps.map((s) => s.index), [0, 1], 'the green run rewrote the file');

  const again = await run(tc, [], cache);
  assert.equal(again.res.status, 'passed', again.res.message);
  assert.deepEqual(replays(again), ['hit', 'hit']);
  assert.equal(again.calls, 0);
  assert.equal(warnings.length, 1, 'no new warning');
});

for (const linked of ['.apollo', '.apollo/cache']) {
  test(`Symlinked cache directory: every step runs live, one warning, nothing written through the link (${linked})`, { skip: process.platform === 'win32' }, async (t) => {
    const dir = await workspace(t);
    const root = path.join(dir, 'proj');
    const elsewhere = path.join(dir, 'elsewhere');
    await mkdir(path.join(root, path.dirname(linked)), { recursive: true });
    await mkdir(elsewhere);
    await symlink(elsewhere, path.join(root, linked), 'dir');
    const warnings: string[] = [];
    const store: ReplayCache = new FileReplayCache(root, { redact: (s) => s, warn: (m) => warnings.push(m) });
    const cache = { store, appVersion: '1', warn: (m: string) => warnings.push(m) };
    const tc = compiled(['Tap Next']);
    for (const attempt of [1, 2]) {
      const r = await run(tc, [tapNext(), done()], cache);
      assert.equal(r.res.status, 'passed', `run ${attempt}: ${r.res.message}`);
      assert.deepEqual(replays(r), ['miss'], `run ${attempt}`);
      assert.equal(r.calls, 2, `run ${attempt}: the step ran live`);
    }
    assert.equal(warnings.length, 1, warnings.join('\n'));
    assert.match(warnings[0]!, /^replay cache disabled: /);
    assert.deepEqual(await readdir(elsewhere, { recursive: true }), [], 'nothing written through the link');
  });
}

// ---- The map at the top of this file ----

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..', '..');
/** This file, as the map names it. */
const SELF = 'runner/src/replay-spec.test.ts';

/** `s` as regular expression source that matches it literally. */
const literal = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

test('every scenario of the replay-cache spec maps to tests that exist', async () => {
  const spec = await readFile(path.join(repo, 'openspec', 'specs', 'replay-cache', 'spec.md'), 'utf8');
  const scenarios = [...spec.matchAll(/^#### Scenario: (.+)$/gm)].map((m) => m[1]!.trim());
  assert.ok(scenarios.length >= 20, `${scenarios.length} scenarios`);
  const lines = (await readFile(path.join(repo, 'packages', SELF), 'utf8')).split(/\r?\n/);
  // The header comment block: the map. Everything after it is code.
  const headerEnd = lines.findIndex((line) => !line.startsWith('//'));
  const map = new Map<string, { file: string; name: string }[]>();
  let current: { file: string; name: string }[] | undefined;
  for (const line of lines.slice(0, headerEnd)) {
    const scenario = /^\/\/ Scenario: (.+)$/.exec(line);
    const ref = /^\/\/ {3}(\S+) > (.+)$/.exec(line);
    if (scenario) map.set(scenario[1]!.trim(), current = []);
    else if (ref && current) current.push({ file: ref[1]!, name: ref[2]!.replace(/\\'/g, "'") });
  }
  assert.deepEqual([...map.keys()], scenarios, 'the map lists every scenario, in spec order, and nothing else');
  const sources = new Map<string, string>();
  for (const [scenario, refs] of map) {
    assert.ok(refs.length > 0, `${scenario}: no test`);
    for (const { file, name } of refs) {
      if (!sources.has(file)) {
        // This file is searched below its header only: the map names every test, so the header would
        // always hold a same-file name.
        const text = file === SELF ? lines.slice(headerEnd).join('\n') : await readFile(path.join(repo, 'packages', file), 'utf8');
        sources.set(file, text.replace(/\\'/g, "'"));
      }
      // The declaration: `test(` or `it(` whose first argument is exactly this name, in any quotes.
      const declared = new RegExp(`\\b(?:test|it)\\(\\s*(['"\`])${literal(name)}\\1`);
      assert.ok(declared.test(sources.get(file)!), `${scenario}: no test(${JSON.stringify(name)}) or it(...) declared in packages/${file}`);
    }
  }
});
