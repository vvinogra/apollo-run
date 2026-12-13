// runSuite end to end: compiled tests run sequentially on fake devices (@appolo/agent/testing) with
// a scripted fake planner, reports are written to a temp dir, and the exit code follows the table
// in exit-codes.ts (openspec/changes/add-ci-reporting, "Exit codes").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CompiledTest } from '@appolo/spec';
import { FakeApp, PLANNER_MODEL, SHOP_APP, fakeLlm, reply, type FakeAppSpec, type FakeStep } from '@appolo/agent/testing';
import { runSuite, type DriverLease, type RunSuiteInput, type RunSuiteResult } from './run-suite.js';
import type { ArtifactSink, TestResult } from './run-test.js';
import type { RunSummaryJson } from './reports.js';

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
/** $1 per million input tokens. */
const PRICING = { [PLANNER_MODEL]: { input: 1, output: 0 } };
const priced = (value: unknown, usd: number): FakeStep => (usd ? { text: JSON.stringify(value), inputTokens: Math.round(usd * 1_000_000) } : reply(value));
const tap = (usd = 0): FakeStep => priced({ ...base, decision: { status: 'act', action: { type: 'tap', target: { description: 'the Next button', index: NEXT } } } }, usd);
const done = (usd = 0): FakeStep => priced({ ...base, decision: { status: 'done', reason: 'done' } }, usd);
const failed = (usd = 0): FakeStep => priced({ ...base, decision: { status: 'failed', reason: 'error banner shown' } }, usd);

const source = { file: 'tests/t.yaml', flows: [] };
function compiled(id: string): CompiledTest {
  return {
    id, name: id, file: `tests/${id}.yaml`, relativePath: `${id}.yaml`, tags: [], retries: 0,
    setup: [], steps: [{ kind: 'action', text: 'Tap Next', source }], expected_state: [], teardown: [], secrets: [],
  };
}

interface Harness {
  input: RunSuiteInput;
  dir: string;
  acquired: string[];
  released: { testId: string; reset: boolean }[];
  finished: TestResult[];
}

/**
 * A suite over `ids`: each test gets a fresh fake app and the planner script `scripts[id]`
 * (default: tap, then done).
 */
async function harness(ids: string[], scripts: Record<string, FakeStep[]> = {}, extra: Partial<RunSuiteInput> = {}): Promise<Harness> {
  const dir = await mkdtemp(path.join(tmpdir(), 'appolo-suite-'));
  const acquired: string[] = [];
  const released: { testId: string; reset: boolean }[] = [];
  const finished: TestResult[] = [];
  const input: RunSuiteInput = {
    suiteName: 'smoke',
    tests: ids.map(compiled),
    artifactsDir: path.join(dir, 'artifacts'),
    acquireDriver: async (t): Promise<DriverLease> => {
      acquired.push(t.id);
      return { driver: new FakeApp(counterApp()), platform: 'android', release: ({ reset }) => { released.push({ testId: t.id, reset }); } };
    },
    llm: (meter, t) => fakeLlm({ planner: scripts[t.id] ?? [tap(), done()] }, { meter, pricing: PRICING }).llm,
    sink: (): ArtifactSink => ({ finish: (r) => { finished.push(r); } }),
    testOptions: { appIds: [SHOP_APP], graceMs: 50 },
    ...extra,
  };
  return { input, dir, acquired, released, finished };
}

async function summary(out: RunSuiteResult): Promise<RunSummaryJson> {
  assert.ok(out.reports, 'reports were written');
  return JSON.parse(await readFile(out.reports.json, 'utf8')) as RunSummaryJson;
}

test('one of ten tests fails: exit code is 1, every test ran, reports list the failure', async (t) => {
  const ids = Array.from({ length: 10 }, (_, i) => `t${i}`);
  const h = await harness(ids, { t3: [failed()] });
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  const out = await runSuite(h.input);
  assert.equal(out.exitCode, 1);
  assert.deepEqual(out.results.map((r) => r.status), ids.map((id) => (id === 't3' ? 'failed' : 'passed')));
  assert.deepEqual(out.notStarted, []);
  assert.deepEqual(out.problems, []);
  assert.equal(out.cancelled, false);
  assert.deepEqual(h.acquired, ids, 'sequential, in suite order');
  assert.deepEqual(h.released, ids.map((testId) => ({ testId, reset: false })));
  assert.equal(h.finished.length, 10);
  const json = await summary(out);
  assert.deepEqual(json.totals, { tests: 10, passed: 9, flaky: 0, failed: 1, errors: 0, skipped: 0 });
  assert.equal(json.tests[3]!.file, 't3.yaml');
  const junit = await readFile(out.reports!.junit, 'utf8');
  assert.match(junit, /<testsuites name="smoke" tests="10" failures="1" errors="0" skipped="0"/);
});

test('all pass: exit code is 0; strict changes nothing without flaky tests', async (t) => {
  const h = await harness(['a', 'b'], {}, { strict: true });
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  const out = await runSuite(h.input);
  assert.equal(out.exitCode, 0);
});

test('acquireDriver fails: that test is an infra error, the rest still run, reports are written, exit 2', async (t) => {
  const h = await harness(['a', 'b', 'c']);
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  const acquire = h.input.acquireDriver;
  h.input.acquireDriver = async (test, signal) => {
    if (test.id === 'b') throw new Error('no emulator matched');
    return acquire(test, signal);
  };
  const out = await runSuite(h.input);
  assert.equal(out.exitCode, 2);
  assert.deepEqual(out.results.map((r) => [r.testId, r.status, r.reason]), [['a', 'passed', undefined], ['b', 'error', 'infra'], ['c', 'passed', undefined]]);
  assert.match(out.results[1]!.message, /no device: no emulator matched/);
  assert.deepEqual(h.released.map((r) => r.testId), ['a', 'c'], 'nothing to release for b');
  assert.deepEqual(h.finished.map((r) => r.testId), ['a', 'b', 'c'], "b's sink still got its result");
  const json = await summary(out);
  assert.equal(json.tests[1]!.status, 'error');
  assert.equal(json.tests[1]!.type, 'infra');
  assert.match(await readFile(out.reports!.junit, 'utf8'), /<error message="not run: no device: no emulator matched" type="infra">/);
  const md = await readFile(out.reports!.summary, 'utf8');
  assert.match(md, /\| b \| error \| infra: not run/);
  assert.match(md, /^b .*ERROR: infra$/m, 'the budget block names the infra error');
});

test('the run cost limit leaves later tests not started: exit 2, listed as skipped', async (t) => {
  // The first test spends $0.03 of a $0.02 run limit; nothing else may start.
  const h = await harness(['a', 'b', 'c'], { a: [tap(0.01), done(0.02)] }, { budget: { maxCostUsdPerRun: 0.02 } });
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  const out = await runSuite(h.input);
  assert.equal(out.exitCode, 2);
  assert.deepEqual(out.results.map((r) => r.testId), ['a']);
  assert.deepEqual(out.notStarted.map((n) => [n.testId, n.notStarted, n.file]), [['b', 'budget', 'b.yaml'], ['c', 'budget', 'c.yaml']]);
  assert.deepEqual(h.acquired, ['a'], 'no device leased for a test that does not start');
  assert.equal(out.budget.notStartedByRunLimit, 2);
  const json = await summary(out);
  assert.equal(json.totals.skipped, 2);
  assert.match(await readFile(out.reports!.junit, 'utf8'), /<skipped message="not started: the run reached its cost limit"\/>/);
});

test('a cancelled run: nothing starts, exit 2', async (t) => {
  const cancel = new AbortController();
  cancel.abort();
  const h = await harness(['a', 'b'], {}, { signal: cancel.signal });
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  const out = await runSuite(h.input);
  assert.equal(out.exitCode, 2);
  assert.equal(out.cancelled, true);
  assert.deepEqual(out.notStarted.map((n) => n.notStarted), ['cancelled', 'cancelled']);
  assert.deepEqual(h.acquired, []);
});

test('an empty suite: exit 2, reports still written', async (t) => {
  const h = await harness([]);
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  const out = await runSuite(h.input);
  assert.equal(out.exitCode, 2);
  assert.deepEqual(out.results, []);
  assert.deepEqual((await summary(out)).totals.tests, 0);
});

test('a sink that fails: the result is kept, a sink problem makes it exit 2', async (t) => {
  const h = await harness(['a', 'b'], {}, {
    sink: (test) => ({ finish: () => { if (test.id === 'a') throw new Error('disk full'); } }),
  });
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  const out = await runSuite(h.input);
  assert.equal(out.exitCode, 2);
  assert.deepEqual(out.results.map((r) => r.status), ['passed', 'passed']);
  assert.deepEqual(out.problems.map((p) => [p.kind, p.testId]), [['sink', 'a']]);
});

test('spec load problems from before the run make it exit 2', async (t) => {
  const h = await harness(['a'], {}, { problems: [{ kind: 'spec', message: 'tests/bad.yaml:3: steps: required' }] });
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  const out = await runSuite(h.input);
  assert.equal(out.results[0]!.status, 'passed');
  assert.equal(out.exitCode, 2);
});

test('an invalid run budget config: nothing runs, every test is an infra error, exit 2', async (t) => {
  const h = await harness(['a'], {}, { budget: { maxCostUsdPerRun: -1 } });
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  const out = await runSuite(h.input);
  assert.equal(out.exitCode, 2);
  assert.deepEqual(out.problems.map((p) => p.kind), ['config']);
  assert.deepEqual(out.results.map((r) => r.reason), ['infra']);
  assert.deepEqual(h.acquired, []);
  assert.ok(out.reports);
});

test('a release that fails is a device problem: exit 2', async (t) => {
  const h = await harness(['a']);
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  h.input.acquireDriver = async () => ({ driver: new FakeApp(counterApp()), release: () => { throw new Error('adb gone'); } });
  const out = await runSuite(h.input);
  assert.equal(out.results[0]!.status, 'passed');
  assert.deepEqual(out.problems.map((p) => p.kind), ['device']);
  assert.equal(out.exitCode, 2);
});

test('a programmer error is rethrown after the device is reset and the reports are written', async (t) => {
  const h = await harness(['a', 'b'], {}, { testOptions: { appIds: [SHOP_APP], assertionTimeoutMs: -1 } });
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  await assert.rejects(runSuite(h.input), RangeError);
  assert.deepEqual(h.released, [{ testId: 'a', reset: true }]);
  const json = JSON.parse(await readFile(path.join(h.input.artifactsDir, 'summary.json'), 'utf8')) as RunSummaryJson;
  assert.deepEqual(json.tests.map((x) => [x.id, x.status, x.type]), [['a', 'error', 'infra'], ['b', 'error', 'infra']]);
});
