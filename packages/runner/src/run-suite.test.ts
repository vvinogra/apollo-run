// runSuite end to end: compiled tests run (sequentially, or in shards) on fake devices (@apollo-run/agent/testing) with
// a scripted fake planner, reports are written to a temp dir, and the exit code follows the table
// in exit-codes.ts (openspec/specs/ci-reporting, "Exit codes").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SecretVault, type CompiledTest } from '@apollo-run/spec';
import { FakeApp, PLANNER_MODEL, SHOP_APP, fakeLlm, reply, type FakeAppSpec, type FakeStep } from '@apollo-run/agent/testing';
import { DeviceSetupError, needsDeviceReset, runSuite, type DriverLease, type RunSuiteInput, type RunSuiteResult } from './run-suite.js';
import type { ArtifactSink, TeardownResult, TestResult } from './run-test.js';
import type { DriverAction } from '@apollo-run/devices';
import type { RunSummaryJson } from './reports.js';
import { MemoryReplayCache, stepKeys, type CacheScope } from '@apollo-run/replay';
import { cacheStepText } from './recorder.js';
import { formatUsd } from './budget-report.js';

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
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-suite-'));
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
  assert.deepEqual(json.totals, { tests: 10, passed: 9, flaky: 0, failed: 1, errors: 0, skipped: 0, platformSkipped: 0, notFinished: 0 });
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
  assert.equal(out.exitCode, 3);
  assert.deepEqual(out.results.map((r) => [r.testId, r.status, r.reason]), [['a', 'passed', undefined], ['b', 'error', 'infra'], ['c', 'passed', undefined]]);
  assert.match(out.results[1]!.message, /no device: no emulator matched/);
  assert.deepEqual(h.released.map((r) => r.testId), ['a', 'c'], 'nothing to release for b');
  assert.deepEqual(h.finished.map((r) => r.testId), ['a', 'c'], 'no sink is created for a test that gets no device');
  const json = await summary(out);
  assert.equal(json.tests[1]!.status, 'error');
  assert.equal(json.tests[1]!.type, 'infra');
  assert.match(await readFile(out.reports!.junit, 'utf8'), /<error message="not run: no device: no emulator matched" type="infra">/);
  const md = await readFile(out.reports!.summary, 'utf8');
  assert.match(md, /\| b \| error \| infra: not run/);
  assert.match(md, /^b .*ERROR: infra$/m, 'the budget block names the infra error');
});

test('the run cost limit leaves later tests not started: exit 4, listed as skipped', async (t) => {
  // The first test spends $0.03 of a $0.02 run limit; nothing else may start.
  const h = await harness(['a', 'b', 'c'], { a: [tap(0.01), done(0.02)] }, { budget: { maxCostUsdPerRun: 0.02 } });
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  const out = await runSuite(h.input);
  assert.equal(out.exitCode, 4);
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
  assert.equal(out.exitCode, 4);
  assert.equal(out.cancelled, true);
  assert.deepEqual(out.notStarted.map((n) => n.notStarted), ['cancelled', 'cancelled']);
  assert.deepEqual(h.acquired, []);
});

test('an empty suite: exit 2, a configuration error, so nothing is written', async (t) => {
  const h = await harness([]);
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  const out = await runSuite(h.input);
  assert.equal(out.exitCode, 2);
  assert.deepEqual(out.results, []);
  assert.equal(out.configFailed, true);
  assert.equal(out.reports, undefined);
  assert.deepEqual(out.problems, [], 'not writing is not a `reports` problem');
  assert.deepEqual(await readdir(h.dir), [], 'the artifacts dir is not created');
  // The summary is still in the result, for a caller that reports from memory (the MCP server).
  assert.equal(out.summary.outcome, 'config_error');
  assert.equal(out.summary.totals.tests, 0);
});

test('tests skipped for the platform: listed in every report with their reason scrubbed, never run, never in the exit code', async (t) => {
  const vault = new SecretVault({ role: 'hunter2-secret-role' });
  const iosOnly = { ...compiled('face-id'), platforms: ['ios' as const] };
  const skipped = [
    { test: iosOnly, reason: 'test runs on ios only; the device is android' },
    { test: compiled('pair'), reason: 'device role "hunter2-secret-role" runs on ios; the run is limited to android' },
  ];
  const h = await harness(['a'], {}, { skipped });
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  h.input.testOptions = { ...h.input.testOptions, vault };
  const out = await runSuite(h.input);
  assert.equal(out.exitCode, 0, 'a skipped test does not change the exit code');
  assert.deepEqual(h.acquired, ['a'], 'a skipped test leases no device');
  assert.deepEqual(out.notStarted, []);
  assert.deepEqual(out.skipped, [
    { testId: 'face-id', reason: 'test runs on ios only; the device is android', file: 'face-id.yaml' },
    { testId: 'pair', reason: 'device role "${secrets.role}" runs on ios; the run is limited to android', file: 'pair.yaml' },
  ]);
  assert.equal(out.budget.platformSkipped, 2);
  const json = await summary(out);
  assert.deepEqual(json.totals, { tests: 3, passed: 1, flaky: 0, failed: 0, errors: 0, skipped: 2, platformSkipped: 2, notFinished: 0 });
  assert.deepEqual(json.tests.map((x) => [x.id, x.status, x.type, x.message]), [
    ['a', 'passed', null, out.results[0]!.message],
    ['face-id', 'skipped', 'platform', 'test runs on ios only; the device is android'],
    ['pair', 'skipped', 'platform', 'device role "${secrets.role}" runs on ios; the run is limited to android'],
  ]);
  const junit = await readFile(out.reports!.junit, 'utf8');
  assert.match(junit, /<testsuites name="smoke" tests="3" failures="0" errors="0" skipped="2"/);
  assert.match(junit, /<testcase name="face-id" classname="face-id" file="face-id.yaml" time="0.000">\n {6}<skipped message="test runs on ios only; the device is android"\/>/);
  const md = await readFile(out.reports!.summary, 'utf8');
  assert.match(md, /2 skipped \(2 for their platform\)/);
  assert.match(md, /\| face-id \| skipped \| platform: test runs on ios only; the device is android \| - \| - \|/);
  assert.match(md, /^run .* 1 started {2}2 skipped \(platform\)$/m, 'the budget block counts them');
  for (const text of [junit, md, JSON.stringify(json)]) assert.doesNotMatch(text, /hunter2-secret-role/);

  // Every test skipped: nothing runs, so the run has no tests (exit 2, as an empty suite): a
  // configuration error, so no report is written; the result's summary still lists them.
  const none = await harness([], {}, { skipped: skipped.slice(0, 1) });
  t.after(() => rm(none.dir, { recursive: true, force: true }));
  const all = await runSuite(none.input);
  assert.equal(all.exitCode, 2);
  assert.deepEqual(none.acquired, []);
  assert.equal(all.configFailed, true);
  assert.equal(all.reports, undefined);
  assert.deepEqual(await readdir(none.dir), []);
  assert.deepEqual(all.summary.totals, { tests: 1, passed: 0, flaky: 0, failed: 0, errors: 0, skipped: 1, platformSkipped: 1, notFinished: 0 });

  // The same skipped tests with a `no-device` problem (no usable device of their platform) are an
  // infrastructure error, not a configuration error: the reports are written and list them.
  const noDevice = await harness([], {}, { skipped: skipped.slice(0, 1), problems: [{ kind: 'no-device', message: 'no test ran: no usable device' }] });
  t.after(() => rm(noDevice.dir, { recursive: true, force: true }));
  const infra = await runSuite(noDevice.input);
  assert.equal(infra.exitCode, 3);
  assert.equal(infra.configFailed, false);
  assert.deepEqual((await summary(infra)).totals, { tests: 1, passed: 0, flaky: 0, failed: 0, errors: 0, skipped: 1, platformSkipped: 1, notFinished: 0 });
  assert.match(await readFile(infra.reports!.junit, 'utf8'), /<testsuites name="smoke" tests="1" failures="0" errors="0" skipped="1"/);
});

test('a sink that fails: the result is kept, a sink problem makes it exit 2', async (t) => {
  const h = await harness(['a', 'b'], {}, {
    sink: (test) => ({ finish: () => { if (test.id === 'a') throw new Error('disk full'); } }),
  });
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  const out = await runSuite(h.input);
  assert.equal(out.exitCode, 3);
  assert.deepEqual(out.results.map((r) => r.status), ['passed', 'passed']);
  assert.deepEqual(out.problems.map((p) => [p.kind, p.testId]), [['sink', 'a']]);
});

test('spec load problems from before the run make it exit 2; with tests that still ran, the reports are written', async (t) => {
  const h = await harness(['a'], {}, { problems: [{ kind: 'spec', message: 'tests/bad.yaml:3: steps: required' }] });
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  const out = await runSuite(h.input);
  assert.equal(out.results[0]!.status, 'passed');
  assert.equal(out.exitCode, 2);
  // Exit 2, but past configuration: a test asked for a device, so the run has results to report.
  assert.equal(out.configFailed, false);
  assert.equal((await summary(out)).outcome, 'config_error');
});

test('a spec or config problem with no test to run is a configuration error: nothing is written or replaced', async (t) => {
  for (const kind of ['spec', 'config'] as const) {
    const h = await harness([], {}, { problems: [{ kind, message: 'tests/bad.yaml:3: steps: required' }] });
    t.after(() => rm(h.dir, { recursive: true, force: true }));
    // An earlier run's reports are in the artifacts dir.
    const earlier = { 'junit.xml': '<testsuites/>\n', 'summary.md': '## earlier\n', 'summary.json': '{"schemaVersion":2}\n' };
    await mkdir(h.input.artifactsDir, { recursive: true });
    for (const [name, text] of Object.entries(earlier)) await writeFile(path.join(h.input.artifactsDir, name), text);
    const out = await runSuite(h.input);
    assert.equal(out.exitCode, 2);
    assert.equal(out.configFailed, true);
    assert.equal(out.reports, undefined);
    assert.deepEqual(out.problems.map((p) => p.kind), [kind]);
    assert.deepEqual((await readdir(h.input.artifactsDir)).sort(), Object.keys(earlier).sort(), 'no file added, none removed');
    for (const [name, text] of Object.entries(earlier)) assert.equal(await readFile(path.join(h.input.artifactsDir, name), 'utf8'), text, name);
  }
});

test('a warning alone is not a configuration error, and a cancel before the first test writes the reports', async (t) => {
  const warned = await harness(['a'], {}, { problems: [{ kind: 'config', message: 'ignored key', warning: true }] });
  t.after(() => rm(warned.dir, { recursive: true, force: true }));
  const ok = await runSuite(warned.input);
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.configFailed, false);
  assert.ok(ok.reports);

  const cancel = new AbortController();
  cancel.abort();
  const h = await harness(['a', 'b'], {}, { signal: cancel.signal });
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  const out = await runSuite(h.input);
  assert.equal(out.exitCode, 4);
  assert.equal(out.configFailed, false);
  assert.deepEqual((await summary(out)).tests.map((x) => [x.id, x.status, x.type]), [['a', 'skipped', 'cancelled'], ['b', 'skipped', 'cancelled']]);

  // Cancelled and misconfigured: the configuration error wins (exit 2), and nothing is written.
  const both = await harness([], {}, { signal: cancel.signal, problems: [{ kind: 'spec', message: 'no test to run' }] });
  t.after(() => rm(both.dir, { recursive: true, force: true }));
  const none = await runSuite(both.input);
  assert.equal(none.exitCode, 2);
  assert.equal(none.configFailed, true);
  assert.deepEqual(await readdir(both.dir), []);
});

test('an invalid run budget config or shards: nothing runs, every test is an infra error, exit 2, nothing is written', async (t) => {
  for (const extra of [{ budget: { maxCostUsdPerRun: -1 } }, { shards: 0 }, { shards: 1.5 }]) {
    const h = await harness(['a'], {}, extra);
    t.after(() => rm(h.dir, { recursive: true, force: true }));
    const out = await runSuite(h.input);
    assert.equal(out.exitCode, 2);
    assert.deepEqual(out.problems.map((p) => p.kind), ['config']);
    assert.deepEqual(out.results.map((r) => r.reason), ['infra']);
    assert.deepEqual(h.acquired, []);
    assert.deepEqual(h.finished, [], 'no sink is created');
    // A configuration error: no report, no artifacts dir; the summary in the result lists the tests.
    assert.equal(out.configFailed, true);
    assert.equal(out.reports, undefined);
    assert.deepEqual(await readdir(h.dir), []);
    assert.deepEqual(out.summary.tests.map((x) => [x.id, x.status, x.type]), [['a', 'error', 'infra']]);
  }
});

test('a release that fails is a device problem: exit 3', async (t) => {
  const h = await harness(['a']);
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  h.input.acquireDriver = async () => ({ driver: new FakeApp(counterApp()), release: () => { throw new Error('adb gone'); } });
  const out = await runSuite(h.input);
  assert.equal(out.results[0]!.status, 'passed');
  assert.deepEqual(out.problems.map((p) => p.kind), ['device']);
  assert.equal(out.exitCode, 3);
});

test('a programmer error is rethrown after the device is reset and the reports are written; unreached tests are aborted', async (t) => {
  const h = await harness(['a', 'b', 'c'], {}, { testOptions: { appIds: [SHOP_APP], assertionTimeoutMs: -1 } });
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  await assert.rejects(runSuite(h.input), RangeError);
  assert.deepEqual(h.released, [{ testId: 'a', reset: true }]);
  assert.deepEqual(h.acquired, ['a']);
  assert.deepEqual(h.finished.map((r) => [r.testId, r.status, r.reason]), [['a', 'error', 'infra']], "a's sink got the runner error once");
  assert.match(h.finished[0]!.message, /^runner error: assertionTimeoutMs/);
  const json = JSON.parse(await readFile(path.join(h.input.artifactsDir, 'summary.json'), 'utf8')) as RunSummaryJson;
  assert.deepEqual(json.tests.map((x) => [x.id, x.status, x.type, x.message]), [
    ['a', 'error', 'infra', 'runner error: assertionTimeoutMs must be a finite number > 0, got -1'],
    ['b', 'skipped', 'aborted', 'not started: the runner stopped on an earlier error'],
    ['c', 'skipped', 'aborted', 'not started: the runner stopped on an earlier error'],
  ]);
  assert.deepEqual(json.totals, { tests: 3, passed: 0, flaky: 0, failed: 0, errors: 1, skipped: 2, platformSkipped: 0, notFinished: 0 });
  const md = await readFile(path.join(h.input.artifactsDir, 'summary.md'), 'utf8');
  assert.match(md, /2 not started \(runner error\)/);
  assert.doesNotMatch(md, /not started \(cancelled\)/);
});

// ---- sinks: opened only for tests that run, finished exactly once ----

interface SinkLog {
  factory: (test: CompiledTest, dir: string) => ArtifactSink;
  opened: string[];
  finished: string[];
  dirs: string[];
}
function sinkLog(extra: (test: CompiledTest, dir: string) => Partial<ArtifactSink> = () => ({})): SinkLog {
  const log: SinkLog = { opened: [], finished: [], dirs: [], factory: (test, dir) => {
    log.opened.push(test.id);
    log.dirs.push(dir);
    return { finish: (r) => { log.finished.push(r.testId); }, ...extra(test, dir) };
  } };
  return log;
}
const abortListeners = (signal: AbortSignal): number => getEventListeners(signal, 'abort').length;

test('every sink that is opened is finished exactly once, on every path', async (t) => {
  // ok: runs normally; nodev: acquire fails; reused: startTest throws after acquire; sinkfail:
  // the factory throws; boom: the programmer error (runTest rejects before finishing the sink).
  const cancel = new AbortController();
  const ids = ['ok', 'nodev', 'reused', 'sinkfail'];
  const sinks = sinkLog();
  const h = await harness(ids, {}, { signal: cancel.signal });
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  h.input.sink = (test, dir) => {
    if (test.id === 'sinkfail') throw new Error('no space');
    return sinks.factory(test, dir);
  };
  const acquire = h.input.acquireDriver;
  h.input.acquireDriver = async (test, signal) => {
    if (test.id === 'nodev') throw new Error('no emulator');
    return acquire(test, signal);
  };
  h.input.llm = (meter, test) => {
    // Spend charged under `reused` makes its startTest throw TestIdReusedError.
    if (test.id === 'ok') meter.charge({ role: 'planner', modelId: PLANNER_MODEL, testId: 'reused', attempt: 1, usage: { inputTokens: 1, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 }, priceSource: 'free', durationMs: 0, startedAt: '' });
    return fakeLlm({ planner: [tap(), done()] }, { meter, pricing: PRICING }).llm;
  };
  const out = await runSuite(h.input);
  assert.deepEqual(out.results.map((r) => [r.testId, r.status, r.reason]), [
    ['ok', 'passed', undefined], ['nodev', 'error', 'infra'], ['reused', 'error', 'infra'], ['sinkfail', 'error', 'infra'],
  ]);
  assert.match(out.results[2]!.message, /already has recorded spend/);
  assert.match(out.results[3]!.message, /artifact sink could not be created: no space/);
  assert.deepEqual(sinks.opened, ['ok']);
  assert.deepEqual(sinks.finished, sinks.opened);
  assert.deepEqual(h.acquired, ['ok', 'reused', 'sinkfail']);
  assert.deepEqual(h.released, [{ testId: 'ok', reset: false }, { testId: 'reused', reset: false }, { testId: 'sinkfail', reset: false }],
    'the lease is released when startTest or the sink factory throws');
  assert.equal(abortListeners(cancel.signal), 0, "sinkfail's started budget was disposed");
  assert.equal(out.exitCode, 3);

  // The programmer error, and a cancel that lands while acquire is in flight.
  const boom = sinkLog();
  const p = await harness(['a', 'b'], {}, { sink: boom.factory, testOptions: { appIds: [SHOP_APP], assertionTimeoutMs: -1 } });
  t.after(() => rm(p.dir, { recursive: true, force: true }));
  await assert.rejects(runSuite(p.input), RangeError);
  assert.deepEqual(boom.opened, ['a']);
  assert.deepEqual(boom.finished, ['a']);

  const c = new AbortController();
  const late = sinkLog();
  const q = await harness(['a', 'b'], {}, { sink: late.factory, signal: c.signal });
  t.after(() => rm(q.dir, { recursive: true, force: true }));
  const acq = q.input.acquireDriver;
  q.input.acquireDriver = async (test, signal) => { const lease = await acq(test, signal); c.abort(); return lease; };
  const qo = await runSuite(q.input);
  assert.deepEqual(qo.notStarted.map((n) => [n.testId, n.notStarted]), [['a', 'cancelled'], ['b', 'cancelled']]);
  assert.deepEqual(late.opened, [], 'cancel between acquire and startTest: no sink');
  assert.deepEqual(q.released, [{ testId: 'a', reset: false }]);
});

test('acquire that rejects because of a cancel: not started, no sink', async (t) => {
  const cancel = new AbortController();
  const sinks = sinkLog();
  const h = await harness(['a'], {}, { signal: cancel.signal, sink: sinks.factory });
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  h.input.acquireDriver = async () => { cancel.abort(); throw new Error('aborted'); };
  const out = await runSuite(h.input);
  assert.deepEqual(out.notStarted.map((n) => [n.testId, n.notStarted]), [['a', 'cancelled']]);
  assert.deepEqual(out.results, []);
  assert.deepEqual(sinks.opened, []);
  assert.equal(out.exitCode, 4);
});

// ---- duplicate ids ----

const at = (id: string, file: string): CompiledTest => ({ ...compiled(id), file: `tests/${file}.yaml`, relativePath: `${file}.yaml` });

test('duplicate test ids: the second is an infra error with no device or sink, and keeps its own file', async (t) => {
  const sinks = sinkLog();
  const h = await harness([], {}, { sink: sinks.factory });
  h.input = { ...h.input, tests: [at('a', 'a'), at('a', 'a2')] };
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  const out = await runSuite(h.input);
  assert.deepEqual(out.results.map((r) => [r.testId, r.status, r.reason]), [['a', 'passed', undefined], ['a', 'error', 'infra']]);
  assert.match(out.results[1]!.message, /duplicate test id a/);
  assert.deepEqual(h.acquired, ['a']);
  assert.deepEqual(sinks.opened, ['a']);
  assert.deepEqual(sinks.finished, ['a']);
  assert.equal(out.exitCode, 3);
  const json = await summary(out);
  assert.deepEqual(json.tests.map((x) => [x.id, x.file, x.status, x.type]), [['a', 'a.yaml', 'passed', null], ['a', 'a2.yaml', 'error', 'infra']]);
  assert.equal(out.budget.tests.length, 1, 'only the test that resolved its budget is in the budget report');
});

test('duplicate test ids where the first gets no device: the duplicate still does not run (P3b)', async (t) => {
  const h = await harness([]);
  h.input = { ...h.input, tests: [at('a', 'a'), at('a', 'a2')] };
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  h.input.acquireDriver = async (test) => { h.acquired.push(test.id); throw new Error('no dev'); };
  const out = await runSuite(h.input);
  assert.deepEqual(h.acquired, ['a'], 'the duplicate never asks for a device');
  assert.deepEqual(out.results.map((r) => [r.testId, r.reason, r.message]), [
    ['a', 'infra', 'not run: no device: no dev'],
    ['a', 'infra', 'not run: duplicate test id a (ids must be unique in a run)'],
  ]);
  const json = await summary(out);
  assert.deepEqual(json.tests.map((x) => [x.id, x.file, x.status, x.type]), [['a', 'a.yaml', 'error', 'infra'], ['a', 'a2.yaml', 'error', 'infra']]);
});

// ---- budgets ----

test('a non-SinkError rejection from runTest disposes the test budget (no listener left on the run signal)', async (t) => {
  // runTest throws a TypeError before its own try/finally (a test with no steps array).
  const cancel = new AbortController();
  const sinks = sinkLog();
  const h = await harness([], {}, { signal: cancel.signal, sink: sinks.factory });
  h.input = { ...h.input, tests: [{ ...compiled('a'), steps: undefined as unknown as CompiledTest['steps'] }] };
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  await assert.rejects(runSuite(h.input), TypeError);
  assert.equal(abortListeners(cancel.signal), 0);
  assert.deepEqual(h.released, [{ testId: 'a', reset: true }]);
  assert.deepEqual(sinks.finished, ['a']);
});

test('an invalid test budget is an infra error for that test only; it gets no device and no sink', async (t) => {
  const sinks = sinkLog();
  const h = await harness([], {}, { sink: sinks.factory });
  h.input = { ...h.input, tests: [compiled('a'), { ...compiled('b'), timeout_s: -1 }, compiled('c')] };
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  const out = await runSuite(h.input);
  assert.deepEqual(out.results.map((r) => [r.testId, r.status]), [['a', 'passed'], ['b', 'error'], ['c', 'passed']]);
  assert.equal(out.results[1]!.reason, 'infra');
  assert.match(out.results[1]!.message, /^not run: .*timeout_s/);
  assert.deepEqual(h.acquired, ['a', 'c']);
  assert.deepEqual(sinks.opened, ['a', 'c']);
  assert.equal(out.exitCode, 3);
});

// ---- cancel and device release ----

test('a cancel during runTest: that test is cancelled, later tests do not start', async (t) => {
  const cancel = new AbortController();
  const h = await harness(['a', 'b', 'c'], { a: [tap(), tap(), done()] }, { signal: cancel.signal });
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  h.input.acquireDriver = async (test) => {
    h.acquired.push(test.id);
    const driver = new FakeApp(counterApp());
    const perform = driver.perform.bind(driver);
    driver.perform = async (a: DriverAction, s?: AbortSignal) => { await perform(a, s); cancel.abort(); };
    return { driver, release: ({ reset }) => { h.released.push({ testId: test.id, reset }); } };
  };
  const out = await runSuite(h.input);
  assert.deepEqual(out.results.map((r) => [r.testId, r.status, r.reason]), [['a', 'error', 'cancelled']]);
  assert.deepEqual(out.notStarted.map((n) => [n.testId, n.notStarted]), [['b', 'cancelled'], ['c', 'cancelled']]);
  assert.deepEqual(h.acquired, ['a']);
  assert.deepEqual(h.released, [{ testId: 'a', reset: true }], 'a cancelled test resets its device');
  assert.equal(h.finished.length, 1);
  assert.equal(out.cancelled, true);
  assert.equal(out.exitCode, 4);
});

test('acquireDriver is raced against the run signal; a lease that arrives late is released before runSuite resolves', async (t) => {
  const cancel = new AbortController();
  const sinks = sinkLog();
  const h = await harness(['a', 'b', 'c'], {}, { shards: 2, signal: cancel.signal, sink: sinks.factory });
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  const released: string[] = [];
  h.input.acquireDriver = (test) => {
    h.acquired.push(test.id);
    // Ignores its signal, like a slow pool: the lease arrives well after the cancel.
    return new Promise<DriverLease>((resolve) => {
      cancel.signal.addEventListener('abort', () => {
        setTimeout(() => resolve({ driver: new FakeApp(counterApp()), release: async ({ reset }) => {
          await sleepMs(5);
          released.push(`${test.id}:${String(reset)}`);
        } }), 30);
      }, { once: true });
    });
  };
  setImmediate(() => cancel.abort());
  const out = await runSuite(h.input);
  assert.deepEqual(out.notStarted.map((n) => [n.testId, n.notStarted]), [['a', 'cancelled'], ['b', 'cancelled'], ['c', 'cancelled']]);
  assert.deepEqual(h.acquired, ['a', 'b']);
  assert.deepEqual(sinks.opened, []);
  assert.equal(abortListeners(cancel.signal), 0);
  assert.deepEqual(released.sort(), ['a:false', 'b:false'], 'both late leases were given back before the run ended');
});

test('problems are in a fixed order with shards: the run\'s own first, then per test in suite order', async (t) => {
  // a ends last, so its release problem happens last, but it is still listed first among the tests.
  const dev = devices(['d1', 'd2'], async (id, run) => {
    if (id === 'a') await sleepMs(40);
    await run();
  });
  const h = await harness(['a', 'b', 'c', 'd'], {}, {
    shards: 2,
    problems: [{ kind: 'spec', message: 'tests/bad.yaml:3: steps: required' }],
    acquireDriver: async (test, signal) => {
      const lease = await dev.acquireDriver(test, signal);
      return { ...lease, release: async (o) => { await lease.release(o); throw new Error('adb gone'); } };
    },
  });
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  const out = await runSuite(h.input);
  assert.ok(dev.log.indexOf('end a') > dev.log.indexOf('end b'), 'a ended after b');
  assert.deepEqual(out.problems.map((p) => [p.kind, p.testId]), [['spec', undefined], ['device', 'a'], ['device', 'b'], ['device', 'c'], ['device', 'd']]);
});

test('the caller signal listener is removed even when runSuite throws', async (t) => {
  const cancel = new AbortController();
  const h = await harness(['a'], {}, { signal: cancel.signal });
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  // A run budget config whose getter throws something that is not a BudgetConfigError.
  h.input.budget = { get maxCostUsdPerRun(): number { throw new TypeError('boom'); } };
  await assert.rejects(runSuite(h.input), /boom/);
  assert.equal(abortListeners(cancel.signal), 0);
});

test('deviceSettled: false on a normal test releases the device with reset: true', async (t) => {
  const h = await harness([]);
  h.input = { ...h.input, tests: [{ ...compiled('a'), timeout_s: 0.05 }, compiled('b')] };
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  let open!: () => void;
  const gate = new Promise<void>((r) => { open = r; });
  const acquire = h.input.acquireDriver;
  h.input.acquireDriver = async (test, signal) => {
    const lease = await acquire(test, signal);
    // a's tap ignores its signal and outlives the grace period.
    if (test.id === 'a') lease.driver.perform = async () => { await gate; };
    return lease;
  };
  const keepAlive = setTimeout(() => {}, 5_000);
  const out = await runSuite(h.input).finally(() => clearTimeout(keepAlive));
  open();
  assert.equal(out.results[0]!.reason, 'timeout');
  assert.equal(out.results[0]!.deviceSettled, false);
  assert.deepEqual(h.released, [{ testId: 'a', reset: true }, { testId: 'b', reset: false }]);
});

// ---- per-test artifacts ----

test('per-test artifacts go under <artifactsDir>/tests/<id>, so an id like junit.xml cannot collide with a report', async (t) => {
  const h = await harness(['junit.xml', 'flows/login'], {});
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  const sinks = sinkLog((test, dir) => ({
    finish: async () => {
      sinks.finished.push(test.id);
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, 'log.txt'), 'x');
    },
  }));
  h.input.sink = sinks.factory;
  const out = await runSuite(h.input);
  const root = h.input.artifactsDir;
  assert.deepEqual(sinks.dirs, [path.join(root, 'tests', 'junit.xml'), path.join(root, 'tests', 'flows', 'login')]);
  assert.deepEqual(out.problems, []);
  assert.equal(out.exitCode, 0);
  assert.equal(out.reports!.junit, path.join(root, 'junit.xml'));
  assert.match(await readFile(out.reports!.junit, 'utf8'), /<testsuites /);
  assert.equal(await readFile(path.join(root, 'tests', 'junit.xml', 'log.txt'), 'utf8'), 'x');
});

test('a test id that would leave <artifactsDir>/tests is an infra error; its lease is released', async (t) => {
  const sinks = sinkLog();
  const h = await harness(['../junit.xml'], {}, { sink: sinks.factory });
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  const out = await runSuite(h.input);
  assert.equal(out.results[0]!.reason, 'infra');
  assert.match(out.results[0]!.message, /artifact sink could not be created/);
  assert.deepEqual(sinks.opened, []);
  assert.deepEqual(h.released, [{ testId: '../junit.xml', reset: false }]);
});

test("a sink's artifact paths reach JUnit attachments and summary.json", async (t) => {
  const h = await harness(['a', 'b'], { b: [failed()] });
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  const sinks = sinkLog((test) => ({
    artifacts: () => {
      if (test.id === 'b') throw new Error('index lost');
      return [`tests/${test.id}/screen-1.png`, `tests/${test.id}/log.txt`];
    },
  }));
  h.input.sink = sinks.factory;
  const out = await runSuite(h.input);
  assert.deepEqual(out.results.map((r) => r.status), ['passed', 'failed'], 'a failing artifacts() keeps the result');
  assert.deepEqual(out.problems.map((p) => [p.kind, p.testId]), [['sink', 'b']]);
  const junit = await readFile(out.reports!.junit, 'utf8');
  assert.match(junit, /\[\[ATTACHMENT\|tests\/a\/screen-1\.png\]\]/);
  assert.match(junit, /<property name="artifact" value="tests\/a\/log\.txt"\/>/);
  const json = await summary(out);
  assert.deepEqual(json.tests.map((x) => x.artifacts), [['tests/a/screen-1.png', 'tests/a/log.txt'], []]);
});

// ---- retries and flaky tests ----

/** Per test, one planner script per attempt (the last one repeats); replaces the harness's llm. */
function perAttempt(h: Harness, scripts: Record<string, FakeStep[][]>): void {
  const count = new Map<string, number>();
  h.input.llm = (meter, t) => {
    const n = count.get(t.id) ?? 0;
    count.set(t.id, n + 1);
    const list = scripts[t.id] ?? [[tap(), done()]];
    return fakeLlm({ planner: [...list[Math.min(n, list.length - 1)]!] }, { meter, pricing: PRICING }).llm;
  };
}
const withRetries = (id: string, retries: number): CompiledTest => ({ ...compiled(id), retries });

test('fails, then passes on a retry: flaky, exit 0; each attempt has its own device lease and artifacts dir', async (t) => {
  const sinks = sinkLog((test, dir) => ({ artifacts: () => [`${path.relative(h.input.artifactsDir, dir).split(path.sep).join('/')}/log.txt`] }));
  const h = await harness([], {}, { sink: sinks.factory });
  h.input = { ...h.input, tests: [withRetries('flows/a', 2), compiled('b')] };
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  perAttempt(h, { 'flows/a': [[failed()], [tap(), done()]] });
  const out = await runSuite(h.input);
  assert.equal(out.exitCode, 0);
  const a = out.results[0]!;
  assert.deepEqual([a.testId, a.status, a.flaky, a.attempts], ['flows/a', 'passed', true, 2]);
  assert.equal(a.flakyFailures?.length, 1);
  assert.match(a.flakyFailures![0]!, /error banner shown/);
  assert.equal(out.results[1]!.attempts, undefined, 'a test that passed at once has no attempts field');
  assert.deepEqual(h.acquired, ['flows/a', 'flows/a', 'b'], 'a fresh lease per attempt; no third attempt after the pass');
  assert.deepEqual(h.released, [{ testId: 'flows/a', reset: false }, { testId: 'flows/a', reset: false }, { testId: 'b', reset: false }]);
  const root = h.input.artifactsDir;
  assert.deepEqual(sinks.dirs, [path.join(root, 'tests', 'flows', 'a'), path.join(root, 'attempts', '2', 'flows', 'a'), path.join(root, 'tests', 'b')]);
  assert.deepEqual(sinks.finished, ['flows/a', 'flows/a', 'b'], 'every attempt finishes its own sink');
  const json = await summary(out);
  assert.deepEqual(json.totals, { tests: 2, passed: 2, flaky: 1, failed: 0, errors: 0, skipped: 0, platformSkipped: 0, notFinished: 0 });
  assert.equal(json.tests[0]!.status, 'flaky');
  assert.deepEqual(json.tests[0]!.artifacts, ['tests/flows/a/log.txt', 'attempts/2/flows/a/log.txt'], "both attempts' artifacts are listed");
  assert.match(await readFile(out.reports!.junit, 'utf8'), /<flakyFailure message="[^"]*error banner shown[^"]*" type="flaky">/);
  assert.equal(out.budget.tests.length, 2, 'one budget entry per test, not per attempt');
});

test('fails, then passes on a retry, with strict: exit 1', async (t) => {
  const h = await harness([], {}, { strict: true });
  h.input = { ...h.input, tests: [withRetries('a', 1)] };
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  perAttempt(h, { a: [[failed()], [tap(), done()]] });
  const out = await runSuite(h.input);
  assert.equal(out.results[0]!.flaky, true);
  assert.equal(out.exitCode, 1);
});

test('every attempt fails: the last result is failed, earlier ones are rerun failures, exit 1', async (t) => {
  const h = await harness([]);
  h.input = { ...h.input, tests: [withRetries('a', 2)] };
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  perAttempt(h, { a: [[failed()]] });
  const out = await runSuite(h.input);
  const a = out.results[0]!;
  assert.deepEqual([a.status, a.flaky, a.attempts, a.flakyFailures?.length], ['failed', undefined, 3, 2]);
  assert.equal(h.acquired.length, 3);
  assert.equal(h.finished.length, 3);
  assert.equal(out.exitCode, 1);
  const junit = await readFile(out.reports!.junit, 'utf8');
  assert.equal(junit.match(/<rerunFailure /g)?.length, 2);
  assert.doesNotMatch(junit, /<flakyFailure /);
  assert.equal((await summary(out)).tests[0]!.flakyFailures.length, 2);
});

test('no retry once the run is cancelled', async (t) => {
  const cancel = new AbortController();
  const h = await harness([], {}, { signal: cancel.signal, sink: () => ({ finish: () => { cancel.abort(); } }) });
  h.input = { ...h.input, tests: [withRetries('a', 3), compiled('b')] };
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  perAttempt(h, { a: [[failed()], [tap(), done()]] });
  const out = await runSuite(h.input);
  assert.deepEqual(h.acquired, ['a']);
  assert.deepEqual([out.results[0]!.status, out.results[0]!.attempts], ['failed', undefined]);
  assert.deepEqual(out.notStarted.map((n) => [n.testId, n.notStarted]), [['b', 'cancelled']]);
  assert.equal(out.exitCode, 4);
});

test('no retry once the run cost limit is reached; every attempt is charged to the run', async (t) => {
  // $0.01 per attempt, $0.02 for the run: the second attempt reaches the limit, a third never starts.
  const h = await harness([], {}, { budget: { maxCostUsdPerRun: 0.02 } });
  h.input = { ...h.input, tests: [withRetries('a', 5)] };
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  perAttempt(h, { a: [[failed(0.01)]] });
  const out = await runSuite(h.input);
  assert.equal(h.acquired.length, 2);
  const a = out.results[0]!;
  assert.deepEqual([a.status, a.attempts], ['failed', 2]);
  assert.ok(Math.abs(out.budget.cost.used - 0.02) < 1e-9, `run spend counts both attempts, got ${out.budget.cost.used}`);
  assert.ok(Math.abs(a.meteredCostUsd - 0.01) < 1e-9, 'the result is the last attempt, with its own fresh test budget');
  assert.equal(out.exitCode, 1);
});

test('results that are not a test failure are not retried', async (t) => {
  // An infra error (no device) on the first attempt is final.
  const h = await harness([]);
  h.input = { ...h.input, tests: [withRetries('a', 2)] };
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  h.input.acquireDriver = async (test) => { h.acquired.push(test.id); throw new Error('no emulator'); };
  const out = await runSuite(h.input);
  assert.deepEqual(h.acquired, ['a']);
  assert.deepEqual([out.results[0]!.reason, out.results[0]!.attempts], ['infra', undefined]);
});

test('a timeout is retried, with a fresh time budget', async (t) => {
  const h = await harness([]);
  h.input = { ...h.input, tests: [{ ...withRetries('a', 1), timeout_s: 0.05 }] };
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  let calls = 0;
  const acquire = h.input.acquireDriver;
  h.input.acquireDriver = async (test, signal) => {
    const lease = await acquire(test, signal);
    if (++calls === 1) {
      const perform = lease.driver.perform.bind(lease.driver);
      // The first attempt's tap is slow but honours its signal.
      lease.driver.perform = (a, s) => new Promise((resolve, reject) => {
        const timer = setTimeout(() => { perform(a, s).then(resolve, reject); }, 1_000);
        s?.addEventListener('abort', () => { clearTimeout(timer); reject(s.reason as Error); }, { once: true });
      });
    }
    return lease;
  };
  const out = await runSuite(h.input);
  const a = out.results[0]!;
  assert.deepEqual([a.status, a.flaky, a.attempts], ['passed', true, 2]);
  assert.match(a.flakyFailures![0]!, /timed out/);
});

test('a retry that gets no device keeps the failed result and adds a no-device problem', async (t) => {
  const h = await harness([]);
  h.input = { ...h.input, tests: [withRetries('a', 2)] };
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  perAttempt(h, { a: [[failed()]] });
  const acquire = h.input.acquireDriver;
  h.input.acquireDriver = async (test, signal) => {
    if (h.acquired.length) throw new Error('emulator crashed');
    return acquire(test, signal);
  };
  const out = await runSuite(h.input);
  assert.deepEqual([out.results[0]!.status, out.results[0]!.attempts], ['failed', undefined]);
  assert.deepEqual(out.problems.map((p) => [p.kind, p.testId]), [['no-device', 'a']]);
  assert.match(out.problems[0]!.message, /^retry 1 of test a not run: no device: emulator crashed$/);
  assert.equal(out.exitCode, 3);
});

test('a DeviceSetupError from acquireDriver keeps its own message (no "no device" prefix); on a retry it is a device problem', async (t) => {
  class InstallFailed extends DeviceSetupError { override readonly name = 'InstallFailed'; }
  const h = await harness(['a', 'b']);
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  const acquire = h.input.acquireDriver;
  h.input.acquireDriver = async (test, signal) => {
    if (test.id === 'b') throw new InstallFailed('app_file.ios could not be installed on sim-1: disk full');
    return acquire(test, signal);
  };
  const out = await runSuite(h.input);
  assert.equal(out.exitCode, 3);
  assert.deepEqual(out.results.map((r) => [r.testId, r.status, r.reason]), [['a', 'passed', undefined], ['b', 'error', 'infra']]);
  assert.equal(out.results[1]!.message, 'not run: app_file.ios could not be installed on sim-1: disk full');
  assert.match(await readFile(out.reports!.junit, 'utf8'), /<error message="not run: app_file\.ios could not be installed on sim-1: disk full" type="infra">/);

  const r = await harness([]);
  r.input = { ...r.input, tests: [withRetries('a', 2)] };
  t.after(() => rm(r.dir, { recursive: true, force: true }));
  perAttempt(r, { a: [[failed()]] });
  const first = r.input.acquireDriver;
  r.input.acquireDriver = async (test, signal) => {
    if (r.acquired.length) throw new DeviceSetupError('app_file.ios could not be installed on sim-2: disk full');
    return first(test, signal);
  };
  const retried = await runSuite(r.input);
  assert.deepEqual([retried.results[0]!.status, retried.results[0]!.attempts], ['failed', undefined]);
  assert.deepEqual(retried.problems.map((p) => [p.kind, p.testId, p.message]), [['device', 'a', 'retry 1 of test a not run: app_file.ios could not be installed on sim-2: disk full']]);
});

test('input.retries overrides the tests\' own retries', async (t) => {
  const h = await harness([], {}, { retries: 0 });
  h.input = { ...h.input, tests: [withRetries('a', 2)] };
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  perAttempt(h, { a: [[failed()], [tap(), done()]] });
  const out = await runSuite(h.input);
  assert.deepEqual(h.acquired, ['a']);
  assert.equal(out.results[0]!.status, 'failed');

  const g = await harness([], {}, { retries: 1 });
  g.input = { ...g.input, tests: [compiled('a')] };
  t.after(() => rm(g.dir, { recursive: true, force: true }));
  perAttempt(g, { a: [[failed()], [tap(), done()]] });
  const out2 = await runSuite(g.input);
  assert.deepEqual([out2.results[0]!.status, out2.results[0]!.flaky], ['passed', true]);
});

test("a retried test's replay-cache counts sum every attempt's hits, misses and heals", async (t) => {
  const h = await harness([]);
  const steps = ['Tap Next', 'Tap Next again'].map((text) => ({ kind: 'action' as const, text, source }));
  h.input = { ...h.input, tests: [{ ...withRetries('a', 1), steps }] };
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  // Step 1's entry replays; step 2's names a button that is gone, so it misses and runs live.
  const store = new MemoryReplayCache({ warn: () => {} });
  const screen = { width: 1080, height: 2400 };
  const scope: CacheScope = { testId: 'a', platform: 'android', appVersion: '1', screen };
  const keys = stepKeys(scope, steps.map((s) => cacheStepText(s)));
  await store.put(scope, [
    { index: 0, key: keys[0]!, screen, actions: [{ action: { type: 'tap', target: new FakeApp(counterApp()).centre('next') }, selector: { id: 'next', text: 'Next' }, before: 'a', after: 'b' }] },
    { index: 1, key: keys[1]!, screen, actions: [{ action: { type: 'tap', target: { x: 10, y: 10 } }, selector: { id: 'gone', text: 'Gone' }, before: 'a', after: 'b' }] },
  ]);
  h.input.testOptions = { ...h.input.testOptions, cache: { store, appVersion: '1' } };
  // Attempt 1: step 2 fails live (its old entry stays). Attempt 2: step 2 passes live and heals.
  perAttempt(h, { a: [[failed()], [tap(), done()]] });
  const out = await runSuite(h.input);
  const a = out.results[0]!;
  assert.deepEqual([a.status, a.flaky, a.attempts], ['passed', true, 2]);
  assert.deepEqual(h.finished.map((r) => r.cache), [{ hits: 1, misses: 1, healQueued: 0 }, { hits: 1, misses: 1, healQueued: 1 }], 'per attempt, as each sink got it');
  assert.deepEqual(a.cache, { hits: 2, misses: 2, healQueued: 1, healed: 1 });
  assert.deepEqual(out.budget.tests[0]!.cache, { hits: 2, misses: 2, healed: 1 });
  assert.deepEqual(out.budget.cache, { hits: 2, misses: 2, healed: 1 });
});

const close = (actual: number, expected: number, what: string): void => {
  assert.ok(Math.abs(actual - expected) < 1e-9, `${what}: expected ${expected}, got ${actual}`);
};

test('a retried test reports the spend and time of every attempt, teardown included; attempt 2 teardown is metered as <id>#2#teardown', async (t) => {
  const sinks = sinkLog();
  const h = await harness([], {}, { sink: sinks.factory });
  const teardownTest: CompiledTest = { ...withRetries('a', 1), teardown: [{ kind: 'action', text: 'Tap Next', source }] };
  h.input = { ...h.input, tests: [teardownTest, compiled('b')] };
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  // Attempt 1: fails ($0.01), teardown $0.002. Attempt 2: passes ($0.02), teardown $0.003. b: $0.004.
  let meter: Parameters<RunSuiteInput['llm']>[0] | undefined;
  perAttempt(h, { a: [[failed(0.01), tap(0.002), done()], [tap(0.02), done(), tap(0.003), done()]], b: [[tap(0.004), done()]] });
  const llm = h.input.llm;
  h.input.llm = (m, test, hooks) => { meter = m; return llm(m, test, hooks); };
  const out = await runSuite(h.input);
  assert.equal(out.exitCode, 0);
  const a = out.results[0]!;
  assert.deepEqual([a.status, a.flaky, a.attempts], ['passed', true, 2]);
  const m = meter!;
  const spent = (id: string): number => m.total(id).costUsd;
  // Every reply costs at least $0.0001 (the fake's default tokens), so compare with the meter.
  assert.ok(spent('a#2#teardown') >= 0.003, 'attempt 2 teardown is charged under its own id');
  assert.ok(spent('a#teardown') >= 0.002 && spent('a#teardown') < 0.003, 'attempt 1 teardown is charged under the test id');
  close(a.meteredCostUsd, spent('a#2'), 'the result keeps its own attempt spend against its limit');
  close(a.teardown!.costUsd, spent('a#2#teardown'), "attempt 2's teardown is the result's");
  close(a.retriedCostUsd!, spent('a') + spent('a#teardown'), "attempt 1's spend and teardown");
  assert.ok(a.retriedDurationMs !== undefined && a.retriedDurationMs >= 0);
  const all = a.meteredCostUsd + a.teardown!.costUsd + a.retriedCostUsd!;

  const json = await summary(out);
  close(json.costUsd, json.budget!.costUsd, 'summary cost equals the run meter');
  close(json.tests[0]!.costUsd!, all, 'per-test cost covers both attempts');
  assert.equal(json.tests[0]!.durationMs, a.durationMs + a.retriedDurationMs!, 'per-test duration covers both attempts');
  assert.equal(out.budget.topSpenders[0]!.testId, 'a');
  close(out.budget.topSpenders[0]!.costUsd, all, 'top spender counts every attempt');
  close(out.budget.tests[0]!.retriedCostUsd!, a.retriedCostUsd!, 'budget entry lists the other attempts');
  const md = await readFile(out.reports!.summary, 'utf8');
  assert.ok(md.includes(`, ${formatUsd(json.budget!.costUsd)}`), md);
  assert.ok(md.includes(`| a | flaky |`) && md.includes(`| ${formatUsd(all)} |`), md);
});

test('a retried test whose attempts took time reports all of it in JUnit and summary.json', async (t) => {
  const h = await harness([]);
  h.input = { ...h.input, tests: [{ ...withRetries('a', 1), timeout_s: 0.05 }] };
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  let calls = 0;
  const acquire = h.input.acquireDriver;
  h.input.acquireDriver = async (test, signal) => {
    const lease = await acquire(test, signal);
    if (++calls === 1) {
      // The first attempt's tap honours its signal and is stopped by the 50 ms timeout (timers may fire a little early: >= 40 below).
      lease.driver.perform = (_a, s) => new Promise((_resolve, reject) => {
        s?.addEventListener('abort', () => { reject(s.reason as Error); }, { once: true });
      });
    }
    return lease;
  };
  const keepAlive = setTimeout(() => {}, 5_000);
  const out = await runSuite(h.input).finally(() => clearTimeout(keepAlive));
  const a = out.results[0]!;
  assert.deepEqual([a.status, a.attempts], ['passed', 2]);
  assert.ok(a.retriedDurationMs! >= 40, `the timed-out attempt's time is kept, got ${a.retriedDurationMs}`);
  const json = await summary(out);
  assert.equal(json.tests[0]!.durationMs, a.durationMs + a.retriedDurationMs!);
  const junit = await readFile(out.reports!.junit, 'utf8');
  const time = Number(/<testcase [^>]*time="([\d.]+)"/.exec(junit)![1]);
  assert.ok(time >= 0.04, `JUnit time covers both attempts, got ${time}`);
});

test('an attempt that left the device unsettled is retried once its device has been reset (appolo-gmd.2)', async (t) => {
  const h = await harness([]);
  h.input = { ...h.input, tests: [{ ...withRetries('a', 2), timeout_s: 0.05 }, compiled('b')] };
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  let open!: () => void;
  const gate = new Promise<void>((r) => { open = r; });
  const log: string[] = [];
  let attempt = 0;
  h.input.acquireDriver = async (test) => {
    const n = test.id === 'a' ? ++attempt : 1;
    log.push(`acquire ${test.id}#${n}`);
    const driver = new FakeApp(counterApp());
    // a's first tap ignores its signal and outlives the grace period.
    if (test.id === 'a' && n === 1) driver.perform = async () => { await gate; };
    return {
      driver, platform: 'android',
      release: async ({ reset }) => {
        log.push(`release ${test.id}#${n}${reset ? ' reset' : ''}`);
        // A reset takes a while: the next attempt must not lease before it is done.
        if (reset) await sleepMs(20);
        log.push(`released ${test.id}#${n}`);
      },
    };
  };
  const keepAlive = setTimeout(() => {}, 5_000);
  const out = await runSuite(h.input).finally(() => clearTimeout(keepAlive));
  open();
  const a = out.results[0]!;
  assert.deepEqual([a.status, a.flaky, a.attempts], ['passed', true, 2], a.message);
  assert.match(a.flakyFailures![0]!, /time/);
  assert.doesNotMatch(a.flakyFailures![0]!, /not retried/);
  assert.deepEqual(log, ['acquire a#1', 'release a#1 reset', 'released a#1', 'acquire a#2', 'release a#2', 'released a#2', 'acquire b#1', 'release b#1', 'released b#1']);
  assert.deepEqual(out.problems, []);
  assert.equal(out.exitCode, 0);
});

test('needsDeviceReset: a stopped or unsettled test resets its device; a pass or a failed verdict does not', () => {
  const r = (status: TestResult['status'], reason?: TestResult['reason'], deviceSettled = true): Pick<TestResult, 'status' | 'reason' | 'deviceSettled'> =>
    ({ status, ...(reason ? { reason } : {}), deviceSettled });
  assert.equal(needsDeviceReset(r('passed')), false);
  assert.equal(needsDeviceReset(r('failed')), false, 'a failed verdict (the agent\'s or an assertion\'s)');
  for (const reason of ['timeout', 'cancelled', 'budget', 'setup', 'infra'] as const) {
    assert.equal(needsDeviceReset(r('error', reason)), true, reason);
  }
  assert.equal(needsDeviceReset(r('error')), true, 'a driver or model error');
  assert.equal(needsDeviceReset(r('failed', 'timeout')), true, 'a failed verdict reached as the timer fired');
  assert.equal(needsDeviceReset(r('passed', undefined, false)), true, 'a teardown step still running');
  assert.equal(needsDeviceReset(r('failed', undefined, false)), true);
  // A teardown that stopped part-way (its timer, cost cap, a driver or model error, skipped) resets
  // whatever the test's own verdict; a teardown's failed verdict does not.
  const td = (status: TeardownResult['status']): TeardownResult => ({ status }) as TeardownResult;
  assert.equal(needsDeviceReset({ ...r('passed'), teardown: td('error') }), true, 'a pass whose teardown stopped part-way');
  assert.equal(needsDeviceReset({ ...r('failed'), teardown: td('error') }), true);
  assert.equal(needsDeviceReset({ ...r('passed'), teardown: td('failed') }), false, 'a teardown verdict');
  assert.equal(needsDeviceReset({ ...r('passed'), teardown: td('passed') }), false);
});

test('release: reset after a timeout, a cost limit or an error; not after a pass, a failed verdict or a failed assertion', async (t) => {
  const assertion: CompiledTest = {
    ...compiled('assertfail'),
    steps: [
      { kind: 'action', text: 'Tap Next', source },
      { kind: 'assert', assert: { text_equals: { target: 'id:count', value: 'Count: 5' } }, source },
    ],
  };
  const h = await harness([], {
    fail: [failed()],
    assertfail: [tap(), done()],
    error: [],
    cost: [tap(0.02), done()],
  }, { testOptions: { appIds: [SHOP_APP], graceMs: 50, assertionTimeoutMs: 50 } });
  h.input = {
    ...h.input,
    tests: [compiled('pass'), compiled('fail'), assertion, compiled('error'), { ...compiled('timeout'), timeout_s: 0.05 }, { ...compiled('cost'), max_cost_usd: 0.01 }],
  };
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  const acquire = h.input.acquireDriver;
  h.input.acquireDriver = async (test, signal) => {
    const lease = await acquire(test, signal);
    // The timeout test's tap honours its signal: the device settles, but the test stopped part-way.
    if (test.id === 'timeout') {
      lease.driver.perform = (_a, s) => new Promise((_resolve, reject) => {
        s?.addEventListener('abort', () => { reject(s.reason as Error); }, { once: true });
      });
    }
    return lease;
  };
  const keepAlive = setTimeout(() => {}, 5_000);
  const out = await runSuite(h.input).finally(() => clearTimeout(keepAlive));
  assert.deepEqual(out.results.map((r) => [r.testId, r.status, r.reason ?? r.cause ?? null, r.deviceSettled]), [
    ['pass', 'passed', null, true],
    ['fail', 'failed', null, true],
    ['assertfail', 'failed', 'assertion', true],
    ['error', 'error', null, true],
    ['timeout', 'error', 'timeout', true],
    ['cost', 'error', 'budget', true],
  ]);
  assert.deepEqual(h.released.map((r) => [r.testId, r.reset]), [
    ['pass', false], ['fail', false], ['assertfail', false], ['error', true], ['timeout', true], ['cost', true],
  ]);
});

test('release: reset after an action limit or a teardown that stopped part-way; not after a teardown\'s failed verdict', async (t) => {
  const teardown = [{ kind: 'action' as const, text: 'Tap Next', source }];
  const h = await harness([], {
    // Two taps, one allowed: the action limit stops the test part-way.
    actions: [tap(), tap(), done()],
    // The test passes; teardown's planner has no reply: a model error stops teardown part-way.
    tderror: [tap(), done()],
    // Teardown's agent gives a failed verdict: the device is as teardown left it.
    tdfailed: [tap(), done(), failed()],
    tdpassed: [tap(), done(), tap(), done()],
  });
  h.input = {
    ...h.input,
    tests: [
      { ...compiled('actions'), max_actions: 1 },
      { ...compiled('tderror'), teardown },
      { ...compiled('tdfailed'), teardown },
      { ...compiled('tdpassed'), teardown },
    ],
  };
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  const out = await runSuite(h.input);
  assert.deepEqual(out.results.map((r) => [r.testId, r.status, r.reason ?? null, r.budgetScope ?? null, r.teardown?.status ?? null]), [
    ['actions', 'error', 'budget', 'actions', null],
    ['tderror', 'passed', null, null, 'error'],
    ['tdfailed', 'passed', null, null, 'failed'],
    ['tdpassed', 'passed', null, null, 'passed'],
  ]);
  assert.deepEqual(h.released.map((r) => [r.testId, r.reset]), [['actions', true], ['tderror', true], ['tdfailed', false], ['tdpassed', false]]);
});

test('a retry that ends in an error keeps the failed result and its earlier rerun failures, and adds a retry problem: exit 3', async (t) => {
  const sinks = sinkLog((test, dir) => ({ artifacts: () => [`${path.relative(h.input.artifactsDir, dir).split(path.sep).join('/')}/log.txt`] }));
  const h = await harness([], {}, { sink: sinks.factory });
  h.input = { ...h.input, tests: [withRetries('a', 3)] };
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  // Attempts 1 and 2 fail ($0.01 each); attempt 3's planner has no reply: an error, not a verdict.
  perAttempt(h, { a: [[failed(0.01)], [failed(0.01)], []] });
  const out = await runSuite(h.input);
  assert.equal(h.acquired.length, 3, 'no fourth attempt after the error');
  const a = out.results[0]!;
  assert.deepEqual([a.status, a.reason, a.attempts], ['failed', undefined, 3]);
  assert.match(a.message, /error banner shown/);
  assert.equal(a.flakyFailures?.length, 2, "attempt 1's message, then why attempt 3 does not count: attempt 2 is the result");
  assert.match(a.flakyFailures![1]!, /^retry 2 of test a ended in an error, the failed result stands: /);
  close(a.retriedCostUsd!, 0.01, "attempts 1 and 3's spend");
  assert.deepEqual(out.problems.map((p) => [p.kind, p.testId]), [['retry', 'a']]);
  assert.match(out.problems[0]!.message, /^retry 2 of test a ended in an error, the failed result stands: /);
  assert.equal(out.exitCode, 3);
  const json = await summary(out);
  assert.equal(json.tests[0]!.status, 'failed');
  assert.equal(json.tests[0]!.artifacts.length, 3, "every attempt's artifacts are listed");
  assert.deepEqual(json.tests[0]!.flakyFailures, a.flakyFailures);
  assert.match(await readFile(out.reports!.junit, 'utf8'), /<rerunFailure message="retry 2 of test a ended in an error/);
  close(json.costUsd, json.budget!.costUsd, 'summary cost equals the run meter');
});

test('a programmer error on a retry keeps the earlier attempts\' messages, spend and artifacts', async (t) => {
  const sinks = sinkLog((test, dir) => ({ artifacts: () => [`${path.relative(h.input.artifactsDir, dir).split(path.sep).join('/')}/log.txt`] }));
  let runs = 0;
  // A valid assertion timeout for attempt 1, an invalid one (a RangeError in runTest) for attempt 2.
  const testOptions = { appIds: [SHOP_APP], graceMs: 50, get assertionTimeoutMs(): number | undefined { return runs++ ? -1 : undefined; } };
  const h = await harness([], {}, { sink: sinks.factory, testOptions });
  h.input = { ...h.input, tests: [withRetries('a', 2), compiled('b')] };
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  perAttempt(h, { a: [[failed(0.01)]] });
  await assert.rejects(runSuite(h.input), RangeError);
  assert.deepEqual(h.acquired, ['a', 'a']);
  assert.deepEqual(h.released, [{ testId: 'a', reset: false }, { testId: 'a', reset: true }]);
  const json = JSON.parse(await readFile(path.join(h.input.artifactsDir, 'summary.json'), 'utf8')) as RunSummaryJson;
  const a = json.tests[0]!;
  assert.deepEqual([a.id, a.status, a.type], ['a', 'error', 'infra']);
  assert.match(a.message!, /^runner error: assertionTimeoutMs/);
  assert.equal(a.flakyFailures.length, 1);
  assert.match(a.flakyFailures[0]!, /error banner shown/);
  assert.deepEqual(a.artifacts, ['tests/a/log.txt']);
  close(a.costUsd!, 0.01, "attempt 1's spend");
  assert.deepEqual(json.tests[1]!.type, 'aborted');
});

test('a retry stopped by the run cost limit keeps the failed result, says why in its rerun failures and counts as stopped by the run limit', async (t) => {
  // Attempt 1 fails ($0.01); attempt 2's first reply ($0.025) takes the run past its $0.03 limit.
  const h = await harness([], {}, { budget: { maxCostUsdPerRun: 0.03 } });
  h.input = { ...h.input, tests: [withRetries('a', 2)] };
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  perAttempt(h, { a: [[failed(0.01)], [tap(0.025), done()]] });
  const out = await runSuite(h.input);
  assert.equal(h.acquired.length, 2);
  const a = out.results[0]!;
  assert.deepEqual([a.status, a.reason, a.attempts, a.retryStoppedByRunLimit], ['failed', undefined, 2, true]);
  assert.deepEqual(out.problems.map((p) => [p.kind, p.message]), [['retry', 'retry 1 of test a was stopped by the run cost limit, the failed result stands']]);
  assert.deepEqual(a.flakyFailures, ['retry 1 of test a was stopped by the run cost limit, the failed result stands']);
  assert.equal(out.budget.stoppedByRunLimit, 1);
  assert.equal(out.budget.tests[0]!.retryStoppedByRunLimit, true);
  assert.equal(out.exitCode, 4);
  const json = await summary(out);
  assert.deepEqual(json.tests[0]!.flakyFailures, a.flakyFailures);
  assert.match(await readFile(out.reports!.junit, 'utf8'), /<rerunFailure message="retry 1 of test a was stopped by the run cost limit/);
});

test("a retried test's other attempts' device actions and time count in the run totals; per-test values are the last attempt's", async (t) => {
  const h = await harness([]);
  h.input = { ...h.input, tests: [withRetries('a', 1)] };
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  perAttempt(h, { a: [[tap(), tap(), failed()], [tap(), done()]] });
  const out = await runSuite(h.input);
  const a = out.results[0]!;
  assert.deepEqual([a.status, a.flaky, a.actionsUsed, a.retriedActions], ['passed', true, 1, 2]);
  const b = out.budget.tests[0]!;
  assert.equal(b.actions.used, 1, 'per-test actions are the last attempt, against its own limit');
  assert.equal(b.retriedActions, 2);
  assert.equal(b.retriedDurationMs, a.retriedDurationMs || undefined);
  assert.equal(out.budget.actionsUsed, 3, 'run actions count every attempt');
  assert.equal((await summary(out)).budget!.actionsUsed, 3);
});

test('a runner error after the meter charged the attempt keeps that spend, teardown included: summary cost equals the run meter', async (t) => {
  // A clock whose clearTimeout fails for the test's own timer (timeout_s 123): runTest's
  // budget.dispose() then throws after the steps and teardown were charged, a programmer error.
  const clock = {
    now: () => Date.now(),
    setTimeout: (fn: () => void, ms: number): unknown => {
      const handle = setTimeout(fn, ms);
      handle.unref();
      return ms === 123_000 ? { broken: handle } : handle;
    },
    clearTimeout: (handle: unknown): void => {
      if (typeof handle === 'object' && handle !== null && 'broken' in handle) {
        clearTimeout(handle.broken as ReturnType<typeof setTimeout>);
        throw new Error('clock broke');
      }
      clearTimeout(handle as ReturnType<typeof setTimeout>);
    },
  };
  const h = await harness([], {}, { clock });
  const teardownTest: CompiledTest = { ...compiled('a'), timeout_s: 123, teardown: [{ kind: 'action', text: 'Tap Next', source }] };
  h.input = { ...h.input, tests: [teardownTest, compiled('b')] };
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  let meter: Parameters<RunSuiteInput['llm']>[0] | undefined;
  perAttempt(h, { a: [[tap(0.01), done(), tap(0.002), done()]] });
  const llm = h.input.llm;
  h.input.llm = (m, test, hooks) => { meter = m; return llm(m, test, hooks); };
  await assert.rejects(runSuite(h.input), /clock broke/);
  const json = JSON.parse(await readFile(path.join(h.input.artifactsDir, 'summary.json'), 'utf8')) as RunSummaryJson;
  assert.deepEqual([json.tests[0]!.status, json.tests[0]!.type], ['error', 'infra']);
  assert.match(json.tests[0]!.message!, /^runner error: clock broke$/);
  const m = meter!;
  assert.ok(m.total('a').costUsd >= 0.01 && m.total('a#teardown').costUsd >= 0.002, 'the attempt and its teardown were charged');
  close(json.tests[0]!.costUsd!, m.total('a').costUsd + m.total('a#teardown').costUsd, "the test's cost is what the meter charged");
  close(json.costUsd, json.budget!.costUsd, 'summary cost equals the run meter');
  close(json.budget!.costUsd, m.total().costUsd, 'budget cost is the run meter');
});

// ---- sharding (openspec/specs/ci-reporting, "Sharding") ----

interface Devices {
  acquireDriver: RunSuiteInput['acquireDriver'];
  /** `start <test>` / `end <test>` in the order they happened. */
  log: string[];
  /** The most leases held at once. */
  maxLeased: number;
  /** Set if a device was leased twice at once (must never happen). */
  doubleLease: boolean;
  released: { testId: string; reset: boolean }[];
}

/**
 * A pool of named fake devices: a test leases a free one, or waits for a release (like
 * LocalDevicePool). `perform(test, action, signal)` replaces the driver's perform when given.
 */
function devices(names: string[], perform?: (test: string, run: () => Promise<unknown>, signal?: AbortSignal) => Promise<void>): Devices {
  const free = [...names];
  const busy = new Set<string>();
  const waiting: (() => void)[] = [];
  const d: Devices = {
    log: [], maxLeased: 0, doubleLease: false, released: [],
    acquireDriver: async (test, signal) => {
      while (!free.length) {
        signal?.throwIfAborted();
        await new Promise<void>((r) => waiting.push(r));
      }
      const name = free.shift()!;
      if (busy.has(name)) d.doubleLease = true;
      busy.add(name);
      d.maxLeased = Math.max(d.maxLeased, busy.size);
      d.log.push(`start ${test.id}`);
      const driver = new FakeApp(counterApp());
      if (perform) {
        const own = driver.perform.bind(driver);
        driver.perform = (a: DriverAction, s?: AbortSignal) => perform(test.id, () => own(a, s), s);
      }
      return {
        driver, platform: 'android',
        release: ({ reset }) => {
          d.log.push(`end ${test.id}`);
          d.released.push({ testId: test.id, reset });
          busy.delete(name);
          free.push(name);
          waiting.shift()?.();
        },
      };
    },
  };
  return d;
}

/** Resolves once `n` callers are waiting (or after 2 s, so a sequential run fails instead of hanging). */
function barrier(n: number): { wait(): Promise<void>; met: boolean } {
  let open!: () => void;
  const opened = new Promise<void>((r) => { open = r; });
  let count = 0;
  const b = {
    met: false,
    wait: async (): Promise<void> => {
      if (++count >= n) {
        b.met = true;
        open();
      }
      const timer = setTimeout(open, 2_000);
      await opened;
      clearTimeout(timer);
    },
  };
  return b;
}

const sleepMs = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

test('two shards, two devices: tests run in parallel, results and reports keep suite order, one JUnit file', async (t) => {
  const both = barrier(2);
  // a waits for b to be running too, then is the slowest: b ends first.
  const dev = devices(['emulator-5554', 'emulator-5556'], async (id, run) => {
    if (id === 'a' || id === 'b') await both.wait();
    if (id === 'a') await sleepMs(30);
    await run();
  });
  const ids = ['a', 'b', 'c', 'd', 'e'];
  const h = await harness(ids, { c: [failed()] }, { shards: 2, acquireDriver: dev.acquireDriver });
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  const out = await runSuite(h.input);
  assert.ok(both.met, 'a and b were both running at once');
  assert.deepEqual(dev.log.slice(0, 2), ['start a', 'start b'], 'both started before either ended');
  assert.ok(dev.log.indexOf('end b') < dev.log.indexOf('end a'), 'b ended first');
  assert.equal(dev.maxLeased, 2);
  assert.equal(dev.doubleLease, false, 'no device ran two tests at once');
  assert.deepEqual(out.results.map((r) => r.testId), ids, 'suite order, not completion order');
  assert.deepEqual(out.results.map((r) => r.status), ['passed', 'passed', 'failed', 'passed', 'passed']);
  assert.equal(out.exitCode, 1);
  const json = await summary(out);
  assert.deepEqual(json.tests.map((x) => x.id), ids);
  const junit = await readFile(out.reports!.junit, 'utf8');
  assert.match(junit, /<testsuites name="smoke" tests="5" failures="1" errors="0" skipped="0"/);
  assert.deepEqual([...junit.matchAll(/<testcase name="([^"]+)"/g)].map((m) => m[1]), ids);
  const xml = (await readdir(h.input.artifactsDir)).filter((f) => f.endsWith('.xml'));
  assert.deepEqual(xml, ['junit.xml'], 'one merged JUnit file');
});

test('more shards than devices: workers wait for a device, every test still runs', async (t) => {
  const dev = devices(['only'], async (_id, run) => { await sleepMs(5); await run(); });
  const ids = ['a', 'b', 'c'];
  const h = await harness(ids, {}, { shards: 3, acquireDriver: dev.acquireDriver });
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  const out = await runSuite(h.input);
  assert.equal(out.exitCode, 0);
  assert.deepEqual(out.results.map((r) => [r.testId, r.status]), ids.map((id) => [id, 'passed']));
  assert.equal(dev.maxLeased, 1);
  assert.equal(dev.doubleLease, false);
});

test('a test with no device does not stop the other shards', async (t) => {
  const dev = devices(['d1', 'd2']);
  const h = await harness(['a', 'b', 'c', 'd'], {}, {
    shards: 2,
    acquireDriver: async (test, signal) => {
      if (test.id === 'b') throw new Error('no emulator matched');
      return dev.acquireDriver(test, signal);
    },
  });
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  const out = await runSuite(h.input);
  assert.deepEqual(out.results.map((r) => [r.testId, r.status]), [['a', 'passed'], ['b', 'error'], ['c', 'passed'], ['d', 'passed']]);
  assert.equal(out.exitCode, 3);
});

test('a cancel with two shards in flight: both stop, no worker starts another test', async (t) => {
  const cancel = new AbortController();
  const both = barrier(2);
  const dev = devices(['d1', 'd2'], async (id, run) => {
    await both.wait();
    if (id === 'a') cancel.abort();
    await run();
  });
  const h = await harness(['a', 'b', 'c', 'd'], { a: [tap(), tap(), done()], b: [tap(), tap(), done()] }, { shards: 2, signal: cancel.signal, acquireDriver: dev.acquireDriver });
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  const out = await runSuite(h.input);
  assert.ok(both.met);
  assert.deepEqual(out.results.map((r) => [r.testId, r.reason]), [['a', 'cancelled'], ['b', 'cancelled']]);
  assert.deepEqual(out.notStarted.map((n) => [n.testId, n.notStarted]), [['c', 'cancelled'], ['d', 'cancelled']]);
  assert.deepEqual(dev.log.filter((l) => l.startsWith('start')), ['start a', 'start b']);
  assert.deepEqual(dev.released.map((r) => r.testId).sort(), ['a', 'b']);
  assert.equal(out.cancelled, true);
  assert.equal(out.exitCode, 4);
  assert.equal(abortListeners(cancel.signal), 0, 'runSuite left no listener on the caller signal');
});

test('the run cost limit holds across shards: in-flight tests stop, no worker starts another', async (t) => {
  // $0.01 per test, $0.015 for the run: a and b start together, b's spend reaches the limit.
  const dev = devices(['d1', 'd2'], async (_id, run) => { await sleepMs(20); await run(); });
  const h = await harness(['a', 'b', 'c', 'd'], { a: [tap(0.01), done()], b: [tap(0.01), done()] }, {
    shards: 2, budget: { maxCostUsdPerRun: 0.015 }, acquireDriver: dev.acquireDriver,
  });
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  let meter: Parameters<RunSuiteInput['llm']>[0] | undefined;
  const llm = h.input.llm;
  h.input.llm = (m, test, hooks) => { meter = m; return llm(m, test, hooks); };
  const out = await runSuite(h.input);
  assert.deepEqual(dev.log.filter((l) => l.startsWith('start')), ['start a', 'start b']);
  assert.deepEqual(out.results.map((r) => [r.testId, r.reason, r.budgetScope]), [['a', 'budget', 'run'], ['b', 'budget', 'run']]);
  assert.deepEqual(out.notStarted.map((n) => [n.testId, n.notStarted]), [['c', 'budget'], ['d', 'budget']]);
  close(out.budget.cost.used, meter!.total().costUsd, 'the report charges both shards');
  close(out.budget.cost.used, 0.02, 'both tests were charged');
  assert.equal(out.exitCode, 4);
});

test('a runner error on one shard cancels the test in flight on the other, releases its device, then rethrows', async (t) => {
  let slowRunning!: () => void;
  const running = new Promise<void>((r) => { slowRunning = r; });
  const dev = devices(['d1', 'd2'], async (id, _run, signal) => {
    if (id !== 'slow') return;
    slowRunning();
    // Honours its signal only.
    await new Promise<void>((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason as Error), { once: true }));
  });
  const sinks = sinkLog();
  const h = await harness([], {}, {
    shards: 2,
    sink: sinks.factory,
    acquireDriver: async (test, signal) => {
      if (test.id === 'boom') await running;
      return dev.acquireDriver(test, signal);
    },
  });
  h.input = { ...h.input, tests: [{ ...compiled('boom'), steps: undefined as unknown as CompiledTest['steps'] }, compiled('slow'), compiled('c')] };
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  await assert.rejects(runSuite(h.input), TypeError);
  assert.deepEqual(dev.released.map((r) => r.testId).sort(), ['boom', 'slow'], 'both devices were released before the rethrow');
  assert.equal(dev.released.find((r) => r.testId === 'boom')!.reset, true);
  assert.deepEqual(sinks.finished.sort(), ['boom', 'slow']);
  const json = JSON.parse(await readFile(path.join(h.input.artifactsDir, 'summary.json'), 'utf8')) as RunSummaryJson;
  assert.deepEqual(json.tests.map((x) => [x.id, x.status, x.type]), [['boom', 'error', 'infra'], ['slow', 'error', 'cancelled'], ['c', 'skipped', 'aborted']]);
});

test('retries work under sharding: each attempt leases a device, the flaky test keeps its place', async (t) => {
  const dev = devices(['d1', 'd2']);
  const h = await harness([], {}, { shards: 2, acquireDriver: dev.acquireDriver });
  h.input = { ...h.input, tests: [withRetries('a', 2), compiled('b'), compiled('c')] };
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  perAttempt(h, { a: [[failed()], [tap(), done()]] });
  const out = await runSuite(h.input);
  assert.equal(out.exitCode, 0);
  assert.deepEqual(out.results.map((r) => [r.testId, r.status, r.flaky, r.attempts]), [['a', 'passed', true, 2], ['b', 'passed', undefined, undefined], ['c', 'passed', undefined, undefined]]);
  assert.equal(dev.log.filter((l) => l === 'start a').length, 2);
  assert.equal(dev.doubleLease, false);
});

test('an invalid shards value is a config problem and runs nothing', async (t) => {
  const h = await harness(['a'], {}, { shards: 0 });
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  const out = await runSuite(h.input);
  assert.deepEqual(out.problems.map((p) => p.kind), ['config']);
  assert.match(out.results[0]!.message, /shards must be a positive integer/);
  assert.deepEqual(h.acquired, []);
  assert.equal(out.exitCode, 2);
});

test('a multi-device lease: devices reach runTest, a timeout with a hung role releases with reset, a failed release is a device problem', async (t) => {
  const h = await harness([]);
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  const two = (id: string, extra: Partial<CompiledTest> = {}): CompiledTest => ({
    ...compiled(id),
    devices: [{ role: 'alice' }, { role: 'bob' }],
    steps: [{ kind: 'action', text: 'Tap Next', source, device: 'alice' }, { kind: 'action', text: 'Tap Next', source, device: 'bob' }],
    ...extra,
  });
  h.input = { ...h.input, tests: [two('ok'), two('hung', { timeout_s: 0.05 }), two('badrelease')] };
  h.input.llm = (meter) => fakeLlm({ planner: [tap(), done(), tap(), done()] }, { meter, pricing: PRICING }).llm;
  let open!: () => void;
  const gate = new Promise<void>((r) => { open = r; });
  const apps: Record<string, { alice: FakeApp; bob: FakeApp }> = {};
  h.input.acquireDriver = async (test): Promise<DriverLease> => {
    const alice = new FakeApp(counterApp());
    const bob = new FakeApp(counterApp());
    apps[test.id] = { alice, bob };
    if (test.id === 'hung') bob.perform = async () => { await gate; };
    return {
      driver: alice,
      platform: 'android',
      devices: { alice: { driver: alice }, bob: { driver: bob } },
      release: ({ reset }) => {
        h.released.push({ testId: test.id, reset });
        if (test.id === 'badrelease') throw new Error('bob: dispose failed');
      },
    };
  };
  const keepAlive = setTimeout(() => {}, 5_000);
  const out = await runSuite(h.input).finally(() => clearTimeout(keepAlive));
  open();
  assert.equal(out.results[0]!.status, 'passed', out.results[0]!.message);
  assert.equal(apps.ok!.alice.data.count, 1, 'alice tapped once');
  assert.equal(apps.ok!.bob.data.count, 1, 'bob tapped once');
  assert.deepEqual(out.results[0]!.steps.map((s) => s.device), ['alice', 'bob']);
  assert.equal(out.results[1]!.reason, 'timeout');
  assert.equal(out.results[1]!.deviceSettled, false);
  assert.deepEqual(h.released, [{ testId: 'ok', reset: false }, { testId: 'hung', reset: true }, { testId: 'badrelease', reset: false }]);
  assert.ok(out.problems.some((p) => p.kind === 'device' && p.testId === 'badrelease' && /bob: dispose failed/.test(p.message)));
  assert.equal(out.exitCode, 3);
});

test('roles whose devices leave every step out are not run, never passed', async (t) => {
  const h = await harness([]);
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  h.input.tests = [{
    ...compiled('ios-steps'),
    devices: [{ role: 'alice' }],
    steps: [{ kind: 'action', text: 'Tap Next', source, device: 'alice', platform: 'ios' }],
  }];
  h.input.acquireDriver = async (test): Promise<DriverLease> => {
    const alice = new FakeApp(counterApp());
    return { driver: alice, platform: 'android', devices: { alice: { driver: alice, platform: 'android' } }, release: ({ reset }) => { h.released.push({ testId: test.id, reset }); } };
  };
  const out = await runSuite(h.input);
  assert.equal(out.results[0]!.status, 'error');
  assert.match(out.results[0]!.message, /not run: no step is left to run on the devices it got/);
  assert.equal(out.exitCode, 3);
  assert.deepEqual(h.released, [{ testId: 'ios-steps', reset: false }]);
});

// ---- progress, and the reports while a run goes (openspec/specs/ci-reporting) ----

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { attemptStartedLine, runStartedLine, testFinishedLine, type RunProgress } from './progress.js';

/** A RunProgress that keeps the lines `apollo-run run` would write, with times and costs made stable. */
function progressLog(): { progress: RunProgress; lines: string[] } {
  const lines: string[] = [];
  const stable = (line: string): string => line.replace(/ in \d+(\.\d+)?(ms|s), \$\d+(\.\d+)?/, ' in <time>, <cost>').replace(/ after \d+(\.\d+)?(ms|s)\b/, ' after <time>');
  return {
    lines,
    progress: {
      runStarted: (e) => { lines.push(runStartedLine(e)); },
      attemptStarted: (e) => { lines.push(stable(attemptStartedLine(e))); },
      testFinished: (e) => { lines.push(stable(testFinishedLine(e))); },
    },
  };
}

test('progress: a start and a finish line per test in run order; a retry has its own line and the finish says flaky; a failure says why', async (t) => {
  const log = progressLog();
  const h = await harness([], {}, { progress: log.progress });
  h.input = { ...h.input, tests: [compiled('a'), withRetries('flows/b', 2), compiled('c'), compiled('d')] };
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  perAttempt(h, { 'flows/b': [[failed()], [tap(0.004), done(0.004)]], c: [[failed()]] });
  const acquire = h.input.acquireDriver;
  h.input.acquireDriver = async (test, signal) => {
    if (test.id === 'd') throw new Error('no emulator matched');
    return acquire(test, signal);
  };
  const out = await runSuite(h.input);
  assert.equal(out.exitCode, 3);
  assert.deepEqual(log.lines, [
    'running 4 tests',
    '[1/4] a: started on fake-1 (android)',
    '[1/4] a: passed in <time>, <cost> on fake-1 (android)',
    '[2/4] flows/b: started on fake-1 (android)',
    '[2/4] flows/b: retry 1 of 2 on fake-1 (android); attempt 1 failed after <time>: step 1 (Tap Next): error banner shown',
    '[2/4] flows/b: flaky (passed on attempt 2) in <time>, <cost> on fake-1 (android)',
    '[3/4] c: started on fake-1 (android)',
    '[3/4] c: failed (step) in <time>, <cost> on fake-1 (android): step 1 (Tap Next): error banner shown',
    '[4/4] d: error (infra): not run: no device: no emulator matched',
  ]);
});

test('progress: a test the run does not start has one line; a run whose configuration fails has none', async (t) => {
  // The run's cost limit stops it after `a`: b and c are not started.
  const log = progressLog();
  const h = await harness(['a', 'b', 'c'], { a: [tap(0.02), done(0.02)] }, { progress: log.progress, budget: { maxCostUsdPerRun: 0.03 } });
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  assert.equal((await runSuite(h.input)).exitCode, 4);
  assert.deepEqual(log.lines.slice(0, 2), ['running 3 tests', '[1/3] a: started on fake-1 (android)']);
  assert.match(log.lines[2]!, /^\[1\/3\] a: error \(budget\) in <time>, <cost> on fake-1 \(android\): /);
  assert.deepEqual(log.lines.slice(3), [
    '[2/3] b: skipped (budget): not started: the run reached its cost limit',
    '[3/3] c: skipped (budget): not started: the run reached its cost limit',
  ]);

  // A cancel before the first test: every test has its one line, and no start line.
  const cancelled = progressLog();
  const cancel = new AbortController();
  cancel.abort(new Error('cancelled by signal'));
  const g = await harness(['a', 'b'], {}, { progress: cancelled.progress, signal: cancel.signal });
  t.after(() => rm(g.dir, { recursive: true, force: true }));
  assert.equal((await runSuite(g.input)).exitCode, 4);
  assert.deepEqual(cancelled.lines, [
    '[1/2] a: skipped (cancelled): not started: the run was cancelled',
    '[2/2] b: skipped (cancelled): not started: the run was cancelled',
  ]);

  // A configuration error: nothing ran, and nothing is said.
  const config = progressLog();
  const c = await harness(['a'], {}, { progress: config.progress, shards: 0 });
  t.after(() => rm(c.dir, { recursive: true, force: true }));
  assert.equal((await runSuite(c.input)).exitCode, 2);
  assert.deepEqual(config.lines, []);
});

test('progress with shards: the lines of tests running at once interleave, and each still says which test, where and how it ended', async (t) => {
  const log = progressLog();
  const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
  const h = await harness(ids, { c: [failed()] }, { progress: log.progress, shards: 3 });
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  // One device per shard, so a line's device tells the shards apart.
  let n = 0;
  h.input.acquireDriver = async (): Promise<DriverLease> => {
    const driver = new FakeApp(counterApp());
    Object.assign(driver.device, { id: `emulator-${5554 + 2 * (n++ % 3)}` });
    return { driver, platform: 'android', release: () => {} };
  };
  const out = await runSuite(h.input);
  assert.equal(out.exitCode, 1);
  assert.equal(log.lines[0], 'running 6 tests, up to 3 at once');
  const rest = log.lines.slice(1);
  assert.equal(rest.length, 12, rest.join('\n'));
  // Every line stands on its own: position and total, the test, what happened, on which device.
  for (const line of rest) assert.match(line, /^\[[1-6]\/6\] [a-f]: (started|passed in <time>, <cost>|failed \(step\) in <time>, <cost>) on emulator-555[468] \(android\)/, line);
  // A test's position is its place in the run's order, the same in its start and its finish line.
  ids.forEach((id, i) => {
    const own = rest.filter((line) => line.startsWith(`[${i + 1}/6] ${id}: `));
    assert.equal(own.length, 2, `${id}: ${own.join(' | ')}`);
    assert.match(own[0]!, /: started on /);
    assert.match(own[1]!, id === 'c' ? /: failed \(step\) .*: step 1 \(Tap Next\): error banner shown$/ : /: passed in <time>, <cost> on emulator-555[468] \(android\)$/);
    assert.equal(own[0]!.match(/emulator-\d+/)![0], own[1]!.match(/emulator-\d+/)![0], 'the finish names the device the test ran on');
  });
  // They did interleave: some test started before the one before it in the order finished.
  const firstFinish = rest.findIndex((line) => !line.includes(': started on '));
  assert.ok(firstFinish >= 2, `at least two tests started before the first one finished: ${rest.join('\n')}`);
});

/** `summary.json` in `dir`, or undefined when there is none. */
function summaryOnDisk(dir: string): RunSummaryJson | undefined {
  const file = path.join(dir, 'summary.json');
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as RunSummaryJson) : undefined;
}

test('while a run goes: summary.json is the run\'s from its first device request, the previous junit.xml and summary.md are gone, and they come back only at the end', async (t) => {
  const h = await harness(['a', 'b', 'c'], { b: [failed()] }, { liveSummary: true, liveSummaryIntervalMs: 0 });
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  const dir = h.input.artifactsDir;
  // An earlier run's reports, and a file of its own that is not a report.
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'junit.xml'), '<testsuites name="earlier"/>\n');
  await writeFile(path.join(dir, 'summary.md'), '## earlier\n');
  await writeFile(path.join(dir, 'summary.json'), JSON.stringify({ schemaVersion: 2, state: 'done', suiteName: 'earlier', tests: [] }));
  await mkdir(path.join(dir, 'tests', 'old'), { recursive: true });
  await writeFile(path.join(dir, 'tests', 'old', 'events.jsonl'), '{}\n');

  const seen: Record<string, { files: string[]; summary: RunSummaryJson | undefined }> = {};
  const look = (at: string): void => {
    seen[at] = { files: readdirSync(dir).filter((f) => !f.startsWith('.')).sort(), summary: summaryOnDisk(dir) };
  };
  const acquire = h.input.acquireDriver;
  h.input.acquireDriver = async (test, signal) => {
    look(`${test.id} asks`);
    return acquire(test, signal);
  };
  // The sink is opened once the test has its device.
  h.input.sink = (test) => {
    look(`${test.id} runs`);
    return { finish: () => {} };
  };
  const out = await runSuite(h.input);
  assert.equal(out.exitCode, 1);

  // Before the run is past configuration the directory is the previous run's, untouched.
  assert.deepEqual(seen['a asks']!.files, ['junit.xml', 'summary.json', 'summary.md', 'tests']);
  assert.equal(seen['a asks']!.summary?.suiteName, 'earlier');
  // Once the first test has its device: the new run's summary.json, and no junit.xml or summary.md.
  for (const at of ['a runs', 'b asks', 'b runs', 'c asks', 'c runs']) {
    assert.deepEqual(seen[at]!.files, ['summary.json', 'tests'], at);
    const s = seen[at]!.summary!;
    assert.deepEqual([s.suiteName, s.state, s.outcome, s.exitCode, s.totals.tests], ['smoke', 'running', null, null, 3], at);
  }
  const statuses = (at: string): [string, string, string | null][] => seen[at]!.summary!.tests.map((x) => [x.id, x.status, x.type]);
  assert.deepEqual(statuses('a runs'), [['a', 'skipped', 'not-finished'], ['b', 'skipped', 'not-finished'], ['c', 'skipped', 'not-finished']]);
  assert.deepEqual(statuses('b asks'), [['a', 'passed', null], ['b', 'skipped', 'not-finished'], ['c', 'skipped', 'not-finished']]);
  assert.deepEqual(statuses('c asks'), [['a', 'passed', null], ['b', 'failed', 'step'], ['c', 'skipped', 'not-finished']]);
  assert.deepEqual(seen['c asks']!.summary!.totals, { tests: 3, passed: 1, flaky: 0, failed: 1, errors: 0, skipped: 1, platformSkipped: 0, notFinished: 1 });
  // What a killed run leaves is the last of those: it parses, says it did not end, and lists what was known.
  assert.equal(seen['c runs']!.summary!.tests[1]!.message, 'step 1 (Tap Next): error banner shown');

  // The end: the three reports, and summary.json says the run is done.
  assert.deepEqual(readdirSync(dir).filter((f) => !f.startsWith('.')).sort(), ['junit.xml', 'summary.json', 'summary.md', 'tests']);
  const final = summaryOnDisk(dir)!;
  assert.deepEqual([final.state, final.outcome, final.exitCode, final.totals.notFinished], ['done', 'failed', 1, 0]);
  assert.match(await readFile(path.join(dir, 'junit.xml'), 'utf8'), /<testsuites name="smoke" tests="3" failures="1"/);
  assert.match(await readFile(path.join(dir, 'summary.md'), 'utf8'), /\*\*3 tests\*\*/);
  assert.ok(existsSync(path.join(dir, 'tests', 'old', 'events.jsonl')), 'only the reports are replaced');
  // No temp file of a write is left behind.
  assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith('.')), []);
});

test('a caller that does not ask for it (the MCP server): the reports are written once, at the end, and nothing is touched before', async (t) => {
  const h = await harness(['a', 'b'], { b: [failed()] });
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  const dir = h.input.artifactsDir;
  await mkdir(dir, { recursive: true });
  const earlier = { 'junit.xml': '<testsuites name="earlier"/>\n', 'summary.md': '## earlier\n', 'summary.json': '{"schemaVersion":2,"suiteName":"earlier","tests":[]}' };
  for (const [name, text] of Object.entries(earlier)) await writeFile(path.join(dir, name), text);

  const seen: Record<string, Record<string, string>> = {};
  const look = (at: string): void => {
    seen[at] = Object.fromEntries(readdirSync(dir).filter((f) => f.includes('.')).sort().map((f) => [f, readFileSync(path.join(dir, f), 'utf8')]));
  };
  h.input.sink = (test) => {
    look(`${test.id} runs`);
    return { finish: () => {} };
  };
  const out = await runSuite(h.input);
  assert.equal(out.exitCode, 1);
  // While it went: the directory as it was, so a reader that takes summary.json to mean "the run
  // is over" (get_run's and inspect_trace's readers of a run's own dir) is not told so early.
  assert.deepEqual(seen['a runs'], earlier);
  assert.deepEqual(seen['b runs'], earlier);
  // The end: the three reports, final.
  const final = summaryOnDisk(dir)!;
  assert.deepEqual([final.suiteName, final.state, final.outcome, final.totals.notFinished], ['smoke', 'done', 'failed', 0]);
  assert.match(await readFile(path.join(dir, 'junit.xml'), 'utf8'), /<testsuites name="smoke" tests="2" failures="1"/);
  assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith('.')), []);
});

test('while a run goes with shards: a test that is running is listed as running, one that waits as not started', async (t) => {
  const h = await harness(['a', 'b', 'c'], {}, { shards: 2, liveSummary: true, liveSummaryIntervalMs: 0 });
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  // b holds its device until a has finished and its summary is written: c asks for a's device then.
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let atC: RunSummaryJson | undefined;
  h.input.acquireDriver = async (test): Promise<DriverLease> => {
    if (test.id === 'b') await held;
    if (test.id === 'c') {
      atC = summaryOnDisk(h.input.artifactsDir);
      release();
    }
    return { driver: new FakeApp(counterApp()), platform: 'android', release: () => {} };
  };
  const out = await runSuite(h.input);
  assert.equal(out.exitCode, 0);
  assert.deepEqual(atC?.tests.map((x) => [x.id, x.status, x.message]), [
    ['a', 'passed', 'all steps passed'],
    ['b', 'skipped', 'not finished: it was running when this summary was written'],
    ['c', 'skipped', 'not finished: it had not started when this summary was written'],
  ]);
  assert.equal(summaryOnDisk(h.input.artifactsDir)?.state, 'done');
});

test('a configuration error still writes nothing, also with an earlier run\'s reports in place', async (t) => {
  const h = await harness(['a'], {}, { shards: 0, liveSummary: true, liveSummaryIntervalMs: 0 });
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  const dir = h.input.artifactsDir;
  await mkdir(dir, { recursive: true });
  const earlier = { 'junit.xml': '<testsuites name="earlier"/>\n', 'summary.md': '## earlier\n', 'summary.json': '{"schemaVersion":2,"suiteName":"earlier","tests":[]}\n' };
  for (const [name, text] of Object.entries(earlier)) await writeFile(path.join(dir, name), text);
  const out = await runSuite(h.input);
  assert.equal(out.exitCode, 2);
  assert.equal(out.reports, undefined);
  assert.deepEqual(h.acquired, []);
  assert.deepEqual(readdirSync(dir).sort(), Object.keys(earlier).sort());
  for (const [name, text] of Object.entries(earlier)) assert.equal(await readFile(path.join(dir, name), 'utf8'), text, name);
});

test('writes of summary.json are spaced: tests that end at once do not each rewrite it, and the final file is complete', async (t) => {
  const ids = Array.from({ length: 12 }, (_, i) => `t${i}`);
  const debug: string[] = [];
  const h = await harness(ids, {}, { liveSummary: true, liveSummaryIntervalMs: 60_000, debug: (message) => { debug.push(message); } });
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  // No test gets a device, so all twelve are over within a few milliseconds.
  h.input.acquireDriver = async () => { throw new Error('no emulator matched'); };
  const started = Date.now();
  const out = await runSuite(h.input);
  assert.ok(Date.now() - started < 5_000, 'the run does not wait for a write it held back');
  const writes = debug.filter((line) => /^reports: (the run is past configuration|wrote .*summary\.json \(state running)/.test(line));
  assert.equal(writes.length, 1, `only the first write happened while the run went: ${writes.join('\n')}`);
  const final = summaryOnDisk(h.input.artifactsDir)!;
  assert.deepEqual([final.state, final.totals.tests, final.totals.errors, final.totals.notFinished], ['done', 12, 12, 0]);
  assert.equal(out.exitCode, 3);
});

test('a write of summary.json that fails while the run goes does not fail the run: the final write reports', async (t) => {
  const debug: string[] = [];
  const h = await harness(['a'], {}, { liveSummary: true, liveSummaryIntervalMs: 0, debug: (message) => { debug.push(message); } });
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  // A file where the artifacts directory should be: no report can be written, at any point.
  await writeFile(h.input.artifactsDir, 'not a directory');
  const out = await runSuite(h.input);
  assert.deepEqual(out.results.map((r) => r.status), ['passed'], 'the test ran all the same');
  assert.equal(out.reports, undefined);
  assert.deepEqual(out.problems.map((p) => p.kind), ['reports']);
  assert.ok(debug.some((line) => /^reports: writing the first summary\.json to .* failed: /.test(line)), debug.join('\n'));
});

test('debug: model calls are logged from the run\'s meter, and no listener is attached without it', async (t) => {
  const debug: string[] = [];
  const h = await harness(['a'], { a: [tap(0.01), done(0.01)] }, { debug: (message) => { debug.push(message); } });
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  assert.equal((await runSuite(h.input)).exitCode, 0);
  const calls = debug.filter((line) => line.startsWith('model call: '));
  assert.equal(calls.length, 2, debug.join('\n'));
  for (const line of calls) assert.match(line, new RegExp(`^model call: planner ${PLANNER_MODEL.replace(/[.*+?^$()|[\]\\]/g, '\\$&')} \\d+(ms|s), 10000 in / \\d+ out, \\$0\\.01 \\(test a.*\\)$`));
  assert.ok(debug.some((line) => /^test a: attempt 1 of 1 starts on fake-1 \(android\)/.test(line)));
  assert.ok(debug.some((line) => /^test a: attempt 1 ended: passed /.test(line)));
  assert.ok(debug.some((line) => line === 'release: fake-1 (android) after test a'));

  // A retry is said, with why.
  const retried: string[] = [];
  const g = await harness([], {}, { debug: (message) => { retried.push(message); } });
  g.input = { ...g.input, tests: [withRetries('r', 1)] };
  t.after(() => rm(g.dir, { recursive: true, force: true }));
  perAttempt(g, { r: [[failed()], [tap(), done()]] });
  assert.equal((await runSuite(g.input)).exitCode, 0);
  assert.ok(retried.some((line) => /^test r: attempt 1 ended: failed /.test(line)), retried.join('\n'));
  assert.ok(retried.some((line) => /^test r: .*retr/.test(line)), retried.join('\n'));
  assert.ok(retried.some((line) => /^test r: attempt 2 of 2 starts on /.test(line)));
});

test('a push only the shell posted is a warning of the run and its summary; verdict and exit code stay', async (t) => {
  const h = await harness(['a']);
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  h.input.tests = [{ ...compiled('a'), steps: [{ kind: 'device', action: { type: 'push', title: 'Hi', body: 'There' }, source }] }];
  const out = await runSuite(h.input);
  assert.equal(out.exitCode, 0);
  assert.equal(out.results[0]!.status, 'passed', out.results[0]!.message);
  assert.deepEqual(out.problems.map((p) => [p.kind, p.code, p.testId, p.warning]), [['spec', 'push_not_delivered', 'a', true]]);
  const json = await summary(out);
  assert.deepEqual(json.problems.map((p) => [p.kind, p.testId, p.warning]), [['spec', 'a', true]]);
  assert.match(json.problems[0]!.message, /^test a: a push step passed, but .+ never received the push/);
});

test('a failed teardown is reported in summary.json, junit.xml and the problems; verdict and exit code stay', async (t) => {
  const h = await harness(['a'], { a: [tap(), done(), failed(), done()] });
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  const step = (text: string) => ({ kind: 'action' as const, text, source });
  h.input.tests = [{ ...compiled('a'), teardown: [step('Log out'), step('Clear the cart')] }];
  const out = await runSuite(h.input);
  assert.equal(out.exitCode, 0);
  assert.equal(out.results[0]!.status, 'passed');
  assert.deepEqual(out.problems.map((p) => [p.kind, p.code, p.testId, p.warning]), [['teardown', 'teardown_failed', 'a', true]]);
  const message = /teardown of test a failed; its result stands: teardown step 1 \(Log out\): error banner shown/;
  assert.match(out.problems[0]!.message, message);
  const json = await summary(out);
  assert.deepEqual(json.problems.map((p) => [p.kind, p.testId, p.warning]), [['teardown', 'a', true]]);
  assert.match(json.problems[0]!.message, message);
  assert.match(await readFile(out.reports!.junit, 'utf8'), /<system-err>warning \(teardown\): teardown of test a failed/);
});

test('a symlinked artifacts dir: reports and artifact paths stay under the path the caller gave', async (t) => {
  const real = await mkdtemp(path.join(tmpdir(), 'apollo-suite-real-'));
  t.after(() => rm(real, { recursive: true, force: true }));
  const link = `${real}-link`;
  await symlink(real, link, 'dir');
  t.after(() => rm(link, { force: true }));
  const dirs: string[] = [];
  const h = await harness(['a'], {}, {
    artifactsDir: link,
    sink: (_test, dir): ArtifactSink => { dirs.push(dir); return { finish: () => {}, artifacts: () => [path.relative(path.dirname(link), path.join(dir, 'events.jsonl'))] }; },
  });
  t.after(() => rm(h.dir, { recursive: true, force: true }));
  const out = await runSuite(h.input);
  assert.equal(out.exitCode, 0);
  assert.deepEqual(dirs, [path.join(link, 'tests', 'a')]);
  assert.deepEqual((await summary(out)).tests[0]!.artifacts, [path.join(path.basename(link), 'tests', 'a', 'events.jsonl')]);
});

test('a teardown step that failed is reported although the run was cancelled during a later one', async (t) => {
  const step = (text: string) => ({ kind: 'action' as const, text, source });
  // A cancel alone is not a teardown failure; a failure before it still is.
  for (const [script, reported] of [[[tap(), done(), done(), done()], []], [[tap(), done(), failed(), done()], ['a']]] as const) {
    const run = new AbortController();
    const sink = (): ArtifactSink => ({ onEvent: (e) => { if (e.type === 'step-start' && e.text === 'Clear the cart') run.abort(new Error('ctrl-c')); }, finish: () => {} });
    const h = await harness(['a'], { a: [...script] }, { signal: run.signal, sink });
    t.after(() => rm(h.dir, { recursive: true, force: true }));
    h.input.tests = [{ ...compiled('a'), teardown: [step('Log out'), step('Clear the cart')] }];
    const out = await runSuite(h.input);
    assert.equal(out.results[0]!.teardown?.reason, 'cancelled');
    assert.deepEqual(out.problems.filter((p) => p.kind === 'teardown').map((p) => p.testId), [...reported]);
  }
});
