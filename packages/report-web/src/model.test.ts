import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  EVENTS_FILE,
  jsonlSink,
  RunBudget,
  formatUsd as runnerFormatUsd,
  formatUsdAgainst as runnerFormatUsdAgainst,
  runSummaryJson,
  runTest,
  type ReportRun,
  type ReportTest,
  type RunTestInput,
  type TestEvent,
  type TestResult,
} from '@apollo-run/runner';
import { MAX_RETRIES, MemoryName, RoleName, SecretVault, type CompiledTest, type ResolvedStep } from '@apollo-run/spec';
import {
  MAX_ATTEMPTS,
  MAX_MODELS,
  MAX_TEST_ID,
  addProgress,
  attemptEventsPath,
  isTestId,
  liveAttempts,
  liveSummaryTest,
  liveTestStatus,
  liveUrl,
  parseLiveEvent,
  parseProgress,
  progressUrl,
  type ProgressCounts,
  MAX_REMEMBER_MESSAGE,
  MAX_ROLE_NAME,
  buildTimeline,
  cacheBadge,
  compareRuns,
  defaultStep,
  describeAction,
  deviceRole,
  hideRememberReason,
  rememberMessage,
  describeCache,
  describeStepCost,
  attemptDir,
  fileUrl,
  findReportedAttempt,
  formatCache,
  formatDuration,
  formatRunCost,
  formatUsd,
  formatUsdAgainst,
  parseJsonl,
  parseRoute,
  parseRunList,
  parseSummary,
  reportedResultStatus,
  runOutcome,
  testAttempts,
  testRoute,
  testVerdict,
  toRunListEntry,
  verdictLabel,
  type Attempt,
  type RunListEntry,
} from './app/model.js';
import {
  HOSTILE,
  LOGIN_EVENTS,
  PAIRING_EVENTS,
  PAIRING_RUN,
  REMEMBERED,
  RUN,
  RUN_LIMIT_USD,
  SIGNUP_ATTEMPT_1_EVENTS,
  SIGNUP_ATTEMPT_2_EVENTS,
} from './test-helpers.js';

test('parseSummary reads what runSummaryJson writes', () => {
  const s = parseSummary(JSON.parse(JSON.stringify(runSummaryJson(RUN))));
  assert.ok(s);
  assert.equal(s.suiteName, 'smoke');
  assert.equal(s.startedAt, '2026-12-13T10:00:00Z');
  assert.equal(s.durationMs, 65_000);
  assert.deepEqual(s.totals, { tests: 3, passed: 1, flaky: 1, failed: 1, errors: 0, skipped: 1, platformSkipped: 0 });
  assert.deepEqual(s.tests.map((t) => [t.id, t.status, t.file]), [
    ['login', 'failed', 'e2e/tests/login.yaml'],
    ['auth/signup[0]', 'flaky', 'e2e/tests/auth/signup.yaml'],
    ['logout', 'skipped', null],
  ]);
  assert.equal(s.tests[0]!.message, `Screen says ${HOSTILE}`);
  assert.equal(s.tests[0]!.type, 'step');
  assert.equal(s.tests[1]!.name, 'auth/signup[0] [plan=free]');
  assert.deepEqual(s.tests[1]!.flakyFailures, ['first attempt failed']);
  assert.equal(s.tests[2]!.type, 'cancelled');
});

test('parseSummary refuses other JSON and cleans bad fields', () => {
  assert.equal(parseSummary(null), undefined);
  assert.equal(parseSummary([]), undefined);
  assert.equal(parseSummary({ schemaVersion: 3, tests: [] }), undefined);
  assert.equal(parseSummary({ schemaVersion: 1 }), undefined);
  const s = parseSummary({ schemaVersion: 1, totals: { tests: -1, passed: 'x' }, tests: [{ id: 'a', status: 'weird', artifacts: ['x', 3], durationMs: 'NaN' }, { name: 'no id' }, 7] });
  assert.ok(s);
  assert.deepEqual(s.totals, { tests: 0, passed: 0, flaky: 0, failed: 0, errors: 0, skipped: 0, platformSkipped: 0 });
  assert.equal(s.tests.length, 1);
  assert.equal(s.tests[0]!.status, 'error');
  assert.deepEqual(s.tests[0]!.artifacts, ['x']);
  assert.equal(s.tests[0]!.durationMs, null);
});

test('runOutcome follows the exit code: failures, then errors, not started or empty', () => {
  const t = { tests: 2, passed: 2, flaky: 0, failed: 0, errors: 0, skipped: 0, platformSkipped: 0 };
  assert.equal(runOutcome(t), 'passed');
  assert.equal(runOutcome({ ...t, failed: 1, errors: 1 }), 'failed');
  assert.equal(runOutcome({ ...t, errors: 1 }), 'error');
  assert.equal(runOutcome({ ...t, skipped: 1 }), 'error');
  assert.equal(runOutcome({ ...t, tests: 0, passed: 0 }), 'error');
});

test('a test skipped for the platform: read with its reason, decided by the platform filter, and no error outcome unless nothing else ran', () => {
  const reason = 'test runs on ios only; the device is android';
  const run: ReportRun = {
    suiteName: 's', startedAt: 0, durationMs: 0,
    tests: [{ testId: 'a', status: 'passed', message: 'm', durationMs: 1 }],
    skipped: [{ testId: 'face-id', reason, file: 'face-id.yaml' }],
  };
  const s = parseSummary(JSON.parse(JSON.stringify(runSummaryJson(run))))!;
  assert.deepEqual(s.totals, { tests: 2, passed: 1, flaky: 0, failed: 0, errors: 0, skipped: 1, platformSkipped: 1 });
  const t = s.tests[1]!;
  assert.deepEqual([t.id, t.status, t.type, t.message, t.file, t.costUsd, t.attempts], ['face-id', 'skipped', 'platform', reason, 'face-id.yaml', null, null]);
  assert.deepEqual(testVerdict(t), { source: 'platform', cause: null });
  assert.equal(verdictLabel(testVerdict(t)), 'Platform filter');
  assert.equal(runOutcome(s.totals), 'passed', 'a skip for the platform is not an error');
  assert.equal(runOutcome({ ...s.totals, tests: 3, skipped: 2 }), 'error', 'a test that did not start still is');
  // Every test skipped: no test ran, as `apollo-run run`'s exit code 2 says.
  assert.equal(runOutcome(parseSummary(JSON.parse(JSON.stringify(runSummaryJson({ ...run, tests: [] }))))!.totals), 'error');
  // An older summary has no platformSkipped (its skipped tests did not start); a count over `skipped` is capped.
  assert.equal(parseSummary({ schemaVersion: 1, tests: [], totals: { tests: 2, passed: 1, skipped: 1 } })!.totals.platformSkipped, 0);
  const over = parseSummary({ schemaVersion: 1, tests: [], totals: { tests: 3, passed: 1, skipped: 2, platformSkipped: 9 } })!.totals;
  assert.equal(over.platformSkipped, 2);
  assert.equal(runOutcome({ ...over, skipped: 3 }), 'error');
});

test('compareRuns: newest first, runs without a time last', () => {
  const r = (id: string, startedAt: string | null): RunListEntry => ({ id, startedAt, suiteName: id, durationMs: null, totals: { tests: 0, passed: 0, flaky: 0, failed: 0, errors: 0, skipped: 0, platformSkipped: 0 }, costUsd: null, budget: null });
  const runs = [r('old', '2026-01-01T00:00:00Z'), r('none', null), r('new', '2026-12-01T00:00:00Z'), r('bad', 'x')];
  assert.deepEqual(runs.sort(compareRuns).map((x) => x.id), ['new', 'old', 'bad', 'none']);
});

test('testAttempts lists the run-relative events file of each attempt, in order', () => {
  const s = parseSummary(runSummaryJson(RUN))!;
  assert.deepEqual(testAttempts(s.tests[0]!), [{ n: 1, events: 'tests/login/events.jsonl' }]);
  assert.deepEqual(testAttempts(s.tests[1]!), [
    { n: 1, events: 'tests/auth/signup[0]/events.jsonl' },
    { n: 2, events: 'attempts/2/auth/signup[0]/events.jsonl' },
  ]);
  assert.deepEqual(testAttempts(s.tests[2]!), []);
  assert.equal(attemptDir(testAttempts(s.tests[1]!)[1]!), 'attempts/2/auth/signup[0]');
  // Absolute paths (artifacts dir outside the working dir) and Windows separators; listed out of
  // order or twice, attempts still come out once each, by number.
  assert.deepEqual(testAttempts({ id: 'a', artifacts: ['C:\\ci\\out\\tests\\a\\events.jsonl'] }), [{ n: 1, events: 'tests/a/events.jsonl' }]);
  assert.deepEqual(testAttempts({ id: 'a', artifacts: ['/abs/out/attempts/10/a/events.jsonl', '/abs/out/attempts/3/a/events.jsonl', 'x/tests/a/events.jsonl', 'y/tests/a/events.jsonl'] }).map((a) => [a.n, a.events]), [
    [1, 'tests/a/events.jsonl'],
    [3, 'attempts/3/a/events.jsonl'],
    [10, 'attempts/10/a/events.jsonl'],
  ]);
  // Another test's file, a lookalike id, a regex-looking id or attempt 0 do not match.
  assert.deepEqual(testAttempts({ id: 'a', artifacts: ['out/tests/ab/events.jsonl', 'out/tests/x/a/events.jsonl.bak', 'out/attempts/0/a/events.jsonl', 'out/attempts/02/a/events.jsonl'] }), []);
  assert.deepEqual(testAttempts({ id: 'a.b', artifacts: ['out/tests/axb/events.jsonl'] }), []);
});

test('MAX_ATTEMPTS is the first run plus MAX_RETRIES', () => {
  assert.equal(MAX_ATTEMPTS, 1 + MAX_RETRIES);
});

test('testAttempts ignores attempt numbers runSuite never writes, above MAX_ATTEMPTS', () => {
  const artifacts = ['out/tests/a/events.jsonl'];
  for (let n = 2; n <= 5000; n++) artifacts.push(`out/attempts/${n}/a/events.jsonl`);
  artifacts.push('out/attempts/999999999/a/events.jsonl');
  const attempts = testAttempts({ id: 'a', artifacts });
  assert.equal(attempts.length, MAX_ATTEMPTS);
  assert.deepEqual(attempts.map((a) => a.n), Array.from({ length: MAX_ATTEMPTS }, (_, i) => i + 1));
  assert.equal(attempts.at(-1)!.events, `attempts/${MAX_ATTEMPTS}/a/events.jsonl`);
  // Only out-of-range attempts: none left.
  assert.deepEqual(testAttempts({ id: 'a', artifacts: [`out/attempts/${MAX_ATTEMPTS + 1}/a/events.jsonl`] }), []);
});

test('reportedResultStatus: the result line the kept attempt ends with', () => {
  assert.equal(reportedResultStatus('passed'), 'passed');
  assert.equal(reportedResultStatus('flaky'), 'passed');
  assert.equal(reportedResultStatus('failed'), 'failed');
  assert.equal(reportedResultStatus('error'), 'error');
  assert.equal(reportedResultStatus('skipped'), undefined);
});

test('findReportedAttempt: the last attempt whose result matches the summary, loading from the last back', async () => {
  const attempts: Attempt[] = [1, 2, 3].map((n) => ({ n, events: n === 1 ? 'tests/a/events.jsonl' : `attempts/${n}/a/events.jsonl` }));
  const find = async (status: Parameters<typeof findReportedAttempt>[0], results: Record<number, string | undefined | Error>, list = attempts) => {
    const asked: number[] = [];
    const found = await findReportedAttempt(status, list, async (a) => {
      asked.push(a.n);
      const r = results[a.n];
      if (r instanceof Error) throw r;
      return r;
    });
    return { n: found?.n, asked };
  };
  // Usual case: the last attempt is the reported one, and only its file is read.
  assert.deepEqual(await find('failed', { 1: 'failed', 2: 'failed', 3: 'failed' }), { n: 3, asked: [3] });
  // Flaky: the last attempt passed.
  assert.deepEqual(await find('flaky', { 1: 'failed', 2: 'failed', 3: 'passed' }), { n: 3, asked: [3] });
  // A retry that ended in an error (cancel, run cost limit, driver failure) leaves the failed
  // attempt before it as the result: that one is picked, not the last.
  assert.deepEqual(await find('failed', { 1: 'failed', 2: 'failed', 3: 'error' }), { n: 2, asked: [3, 2] });
  // A file that cannot be read, or has no result line, is no match.
  assert.deepEqual(await find('failed', { 1: 'failed', 2: undefined, 3: new Error('404') }), { n: 1, asked: [3, 2, 1] });
  // No attempt matches: the last.
  assert.deepEqual(await find('error', { 1: 'failed', 2: 'failed', 3: 'failed' }), { n: 3, asked: [3, 2, 1] });
  // A loader that throws synchronously counts as no match too.
  assert.equal((await findReportedAttempt('passed', attempts, (a) => {
    if (a.n === 3) throw new Error('sync');
    return Promise.resolve('passed');
  }))?.n, 2);
  // Not run, or no attempts.
  assert.deepEqual(await find('skipped', {}), { n: 3, asked: [] });
  assert.deepEqual(await find('failed', {}, []), { n: undefined, asked: [] });
});

test('fileUrl encodes each segment and refuses ones that leave the dir', () => {
  assert.equal(fileUrl('.', 'summary.json'), '/files/summary.json');
  assert.equal(fileUrl('nightly-1', 'tests/auth/signup[0]/screenshot-0001.png'), '/files/nightly-1/tests/auth/signup%5B0%5D/screenshot-0001.png');
  assert.equal(fileUrl('.', 'tests/a b#?/x.png'), '/files/tests/a%20b%23%3F/x.png');
  for (const bad of ['../x', 'tests/../../x', './x', 'tests//x', '.hidden', 'a\\..\\b', '']) {
    assert.throws(() => fileUrl('.', bad), /invalid artifact path/, bad);
  }
  assert.throws(() => fileUrl('..', 'summary.json'), /invalid artifact path/);
});

test('routes round-trip, ids with slashes and specials included', () => {
  assert.deepEqual(parseRoute(''), { view: 'runs' });
  assert.deepEqual(parseRoute('#/'), { view: 'runs' });
  assert.deepEqual(parseRoute('#/run/.'), { view: 'run', runId: '.' });
  const id = 'auth/sign up[0]#?';
  assert.deepEqual(parseRoute(testRoute('nightly', id)), { view: 'test', runId: 'nightly', testId: id });
  assert.deepEqual(parseRoute(testRoute('.', id, { step: 3 })), { view: 'test', runId: '.', testId: id, step: 3 });
  assert.deepEqual(parseRoute(testRoute('.', id, { step: 3, shot: 1 })), { view: 'test', runId: '.', testId: id, step: 3, shot: 1 });
  assert.equal(testRoute('.', 'a', { attempt: 2, step: 3, shot: 1 }), '#/run/./test/a/attempt/2/step/3/shot/1');
  assert.deepEqual(parseRoute(testRoute('.', id, { attempt: 2 })), { view: 'test', runId: '.', testId: id, attempt: 2 });
  assert.deepEqual(parseRoute(testRoute('.', id, { attempt: 2, step: 3 })), { view: 'test', runId: '.', testId: id, attempt: 2, step: 3 });
  assert.deepEqual(parseRoute(testRoute('.', id, { attempt: 2, step: 3, shot: 1 })), { view: 'test', runId: '.', testId: id, attempt: 2, step: 3, shot: 1 });
  for (const bad of [
    '#/nope', '#/run/a/x', '#/run/a/test/b/step/-1', '#/run/a/test/b/step/1/shot', '#/run/%E0%A4%A', '#/run/a/test/b/step/1/shot/2/x',
    '#/run/a/test/b/attempt', '#/run/a/test/b/attempt/0', '#/run/a/test/b/attempt/x', '#/run/a/test/b/step/1/attempt/2', '#/run/a/test/b/attempt/2/attempt/3',
  ]) {
    assert.deepEqual(parseRoute(bad), { view: 'not-found' }, bad);
  }
});

test('parseJsonl skips blank lines and counts broken ones', () => {
  assert.deepEqual(parseJsonl('{"a":1}\n\n  \n{broken\n[2]\n'), { records: [{ a: 1 }, [2]], badLines: 1 });
});

test('buildTimeline groups events by step, keeps text as data', () => {
  const t = buildTimeline(LOGIN_EVENTS);
  assert.equal(t.steps.length, 2);
  const [open, signIn] = t.steps;
  assert.equal(open!.text, 'Open the login screen');
  assert.equal(open!.status, 'passed');
  assert.equal(open!.durationMs, 4200);
  assert.deepEqual(open!.shots, [{ file: 'screenshot-0001.png' }, { file: 'screenshot-0002.png' }]);
  assert.deepEqual(open!.actions, [{ text: 'tap (120, 640)', cached: false }]);
  assert.equal(open!.reasoning, 'The app shows a splash; tap Sign in');
  assert.equal(signIn!.status, 'failed');
  assert.equal(signIn!.message, `Screen says ${HOSTILE}`);
  assert.equal(signIn!.reasoning, HOSTILE);
  assert.deepEqual(signIn!.shots, [{ omitted: true }]);
  assert.deepEqual(signIn!.actions.map((a) => a.text), ['input_text "***"', 'failed tap: no element']);
  assert.deepEqual(signIn!.assertions, [{ status: 'failed', text: '{"visible":"Welcome"}', message: 'not visible' }]);
  assert.deepEqual(t.result, {
    status: 'failed', message: `Screen says ${HOSTILE}`, durationMs: 42000, type: 'step', reason: null, budgetScope: null,
    costUsd: 0.03, teardownCostUsd: 0.004, costByRole: [{ role: 'planner', usd: 0.025 }, { role: 'grounder', usd: 0.005 }],
    cache: { hits: 0, misses: 2, healQueued: 0, healed: null },
    network: null,
  });
  assert.equal(defaultStep(t), 1);
  // Live steps: their cost from step-end, the planner's model.
  assert.deepEqual(open!.cost, { usd: 0.01, inputTokens: null, outputTokens: null, modelCalls: 1, models: ['m'] });
  assert.deepEqual(open!.verdict, { source: 'step', cause: null });
  assert.deepEqual(signIn!.verdict, { source: 'step', cause: null });
});

test('buildTimeline: unfinished steps, unknown records and unsafe screenshot names', () => {
  const t = buildTimeline([
    { type: 'step-start', index: 2, kind: 'assert', text: 'x' },
    { type: 'agent', index: 2, event: { type: 'observe', observation: { screenshot: { file: '../../etc/passwd' } } } },
    { type: 'agent', index: 2, event: { type: 'observe', observation: { screenshot: { file: 'screenshot-0001.png/../x' } } } },
    { type: 'agent', index: -1, event: { type: 'act', action: { type: 'tap' } } },
    { type: 'agent', index: 1.5, event: { type: 'act', action: { type: 'tap' } } },
    { type: 'replay', index: 2, status: 'attempt' },
    { type: 'mystery' },
    null,
  ]);
  assert.equal(t.steps.length, 1);
  assert.equal(t.steps[0]!.status, 'unfinished');
  assert.deepEqual(t.steps[0]!.shots, []);
  assert.equal(t.result, undefined);
  assert.equal(defaultStep(t), 2);
  assert.equal(defaultStep(buildTimeline([])), undefined);
});

test('describeAction', () => {
  assert.equal(describeAction({ type: 'swipe', from: { x: 1, y: 2 }, to: { x: 3, y: 4 } }), 'swipe (1, 2) \u2192 (3, 4)');
  assert.equal(describeAction({ type: 'deep_link', url: 'app://x' }), 'deep_link "app://x"');
  assert.equal(describeAction({ type: 'input_text', text: 'x'.repeat(500) }).length, 'input_text '.length + 122);
  assert.equal(describeAction(null), 'action');
});

test('formatDuration', () => {
  assert.equal(formatDuration(null), 'NA');
  assert.equal(formatDuration(0), '0s');
  assert.equal(formatDuration(4_400), '4s');
  assert.equal(formatDuration(65_000), '1m 5s');
  assert.equal(formatDuration(3_720_000), '1h 2m');
});

// ---- Verdict source, cost and cache (appolo-gqi.2) ----

test('parseSummary reads cost, budget and cache from what runSummaryJson writes', () => {
  const s = parseSummary(JSON.parse(JSON.stringify(runSummaryJson(RUN))))!;
  const [login, signup, logout] = s.tests;
  // login: its attempt plus teardown; signup: its reported attempt, teardown and the other attempt.
  assert.equal(login!.costUsd, 0.03 + 0.004);
  assert.equal(login!.retriedCostUsd, 0);
  assert.equal(login!.attempts, 1);
  assert.deepEqual(login!.cache, { hits: 0, misses: 2, healQueued: 0, healed: 0 });
  assert.equal(signup!.costUsd, 0.012 + 0.002 + 0.02);
  assert.equal(signup!.retriedCostUsd, 0.02);
  assert.equal(signup!.attempts, 2);
  assert.deepEqual(signup!.cache, { hits: 1, misses: 1, healQueued: 1, healed: 1 });
  assert.deepEqual([logout!.costUsd, logout!.retriedCostUsd, logout!.attempts, logout!.cache], [null, null, null, null]);
  assert.equal(s.costUsd, login!.costUsd! + signup!.costUsd!);
  assert.deepEqual(s.cache, { hits: 1, misses: 3, healQueued: 1, healed: 1 });
  assert.deepEqual(s.budget, { costUsd: RUN.budget.cost.used, limitUsd: RUN_LIMIT_USD, exceeded: false, actionsUsed: RUN.budget.actionsUsed });
  assert.ok(Math.abs(s.budget!.costUsd - s.costUsd!) < 1e-12, 'the budget report counts the same spend');
  // The run list entry carries the cost and budget too.
  const entry = toRunListEntry('.', s);
  assert.equal(entry.costUsd, s.costUsd);
  assert.deepEqual(entry.budget, s.budget);
});

test('parseSummary: an older summary without cost, budget, cache or attempts still reads, with nulls', () => {
  const old = {
    schemaVersion: 1, suiteName: 'old', startedAt: null, durationMs: 1000,
    totals: { tests: 1, passed: 0, flaky: 0, failed: 1, errors: 0, skipped: 0 },
    tests: [{ id: 'a', name: 'a', file: null, params: null, status: 'failed', type: 'step', reason: null, message: 'm', durationMs: 5, artifacts: [], flakyFailures: [] }],
  };
  const s = parseSummary(old)!;
  assert.deepEqual([s.costUsd, s.budget, s.cache], [null, null, null]);
  const t = s.tests[0]!;
  assert.deepEqual([t.costUsd, t.retriedCostUsd, t.attempts, t.cache, t.budgetScope], [null, null, null, null, null]);
  assert.deepEqual(testVerdict(t), { source: 'step', cause: null });
});

test('parseSummary drops bad cost, budget, cache and code fields', () => {
  const s = parseSummary({
    schemaVersion: 1, tests: [
      { id: 'a', status: 'failed', type: '<b>x</b>', reason: 'budget', budgetScope: 'RUN', costUsd: -1, retriedCostUsd: 'x', attempts: 0, cache: { hits: -2, misses: 1.5, healQueued: '1', healed: 2 } },
      { id: 'b', status: 'error', type: 'x'.repeat(33), costUsd: Number.MAX_VALUE, attempts: 2.5, cache: [1, 2] },
    ],
    costUsd: 'free', budget: { costUsd: -0.5, limitUsd: 1 }, cache: 'yes',
  })!;
  const [a, b] = s.tests;
  assert.deepEqual([a!.type, a!.reason, a!.budgetScope, a!.costUsd, a!.retriedCostUsd, a!.attempts], [null, 'budget', null, null, null, null]);
  assert.deepEqual(a!.cache, { hits: 0, misses: 0, healQueued: 0, healed: 2 });
  assert.deepEqual([b!.type, b!.costUsd, b!.attempts, b!.cache], [null, Number.MAX_VALUE, null, null]);
  assert.deepEqual([s.costUsd, s.budget, s.cache], [null, null, null]);
  // A budget without a limit, or a non-boolean `exceeded`.
  const n = parseSummary({ schemaVersion: 1, tests: [], budget: { costUsd: 0.5, limitUsd: null, exceeded: 'yes', actionsUsed: -1 } })!;
  assert.deepEqual(n.budget, { costUsd: 0.5, limitUsd: null, exceeded: false, actionsUsed: null });
  assert.equal(formatRunCost(n.costUsd, n.budget), '$0.50 (no limit)');
});

test('parseSummary: a limit that is there but not a dollar amount is unknown, never "no limit"', () => {
  for (const limitUsd of [-1, '1', 'none', true, {}, [1], undefined]) {
    const s = parseSummary({ schemaVersion: 1, tests: [], costUsd: 0.5, budget: { costUsd: 0.5, limitUsd, exceeded: false, actionsUsed: 1 } })!;
    assert.deepEqual(s.budget, { costUsd: 0.5, limitUsd: undefined, exceeded: false, actionsUsed: 1 }, String(limitUsd));
    assert.equal(formatRunCost(s.costUsd, s.budget), '$0.50 / NA', String(limitUsd));
    // Through /api/runs (JSON drops the undefined field) it stays unknown.
    const [entry] = parseRunList(JSON.parse(JSON.stringify({ runs: [toRunListEntry('.', s)] })));
    assert.equal(entry!.budget!.limitUsd, undefined);
    assert.equal(formatRunCost(entry!.costUsd, entry!.budget), '$0.50 / NA');
  }
  // An exceeded run with an unknown limit still says so.
  const over = parseSummary({ schemaVersion: 1, tests: [], budget: { costUsd: 2, limitUsd: -1, exceeded: true } })!;
  assert.deepEqual([over.budget!.limitUsd, over.budget!.exceeded, formatRunCost(null, over.budget)], [undefined, true, '$2.00 / NA']);
});

test('parseRunList keeps only well-formed run entries', () => {
  const s = parseSummary(runSummaryJson(RUN))!;
  const good = toRunListEntry('nightly-1', s);
  const runs = parseRunList(JSON.parse(JSON.stringify({ runs: [good, { ...good, id: '..' }, { ...good, id: 'a/b' }, null, { id: '.', totals: 'x', costUsd: -1, budget: 3 }] })));
  assert.deepEqual(runs.map((r) => r.id), ['nightly-1', '.']);
  assert.deepEqual(runs[0], good);
  assert.deepEqual(runs[1], { id: '.', suiteName: '', startedAt: null, durationMs: null, totals: { tests: 0, passed: 0, flaky: 0, failed: 0, errors: 0, skipped: 0, platformSkipped: 0 }, costUsd: null, budget: null });
  assert.deepEqual(parseRunList(null), []);
  assert.deepEqual(parseRunList({ runs: 'x' }), []);
});

/** Run one ReportTest through the runner's own summary writer and read it back. */
function verdictOf(t: Partial<ReportTest>, notStarted?: 'budget' | 'cancelled' | 'aborted'): string {
  const run: ReportRun = notStarted
    ? { suiteName: 's', startedAt: 0, durationMs: 0, tests: [], notStarted: [{ testId: 't', notStarted }] }
    : { suiteName: 's', startedAt: 0, durationMs: 0, tests: [{ testId: 't', status: 'passed', message: 'm', durationMs: 1, ...t }] };
  return verdictLabel(testVerdict(parseSummary(JSON.parse(JSON.stringify(runSummaryJson(run))))!.tests[0]!));
}

test('testVerdict names what decided each status the runner reports', () => {
  const failedStep = (cause?: 'stuck' | 'verifier' | 'max-actions') => ({ status: 'failed', ...(cause ? { result: { cause } } : {}) });
  assert.equal(verdictOf({}), 'Step verdict');
  assert.equal(verdictOf({ flaky: true }), 'Step verdict');
  assert.equal(verdictOf({ status: 'failed', cause: 'assertion' }), 'Assertion');
  assert.equal(verdictOf({ status: 'failed', steps: [failedStep('verifier')] }), 'Verifier');
  assert.equal(verdictOf({ status: 'failed', steps: [failedStep('stuck')] }), 'Step verdict (stuck: the screen stopped changing)');
  assert.equal(verdictOf({ status: 'failed', steps: [failedStep('max-actions')] }), "Step verdict (the step's action cap)");
  assert.equal(verdictOf({ status: 'failed', steps: [failedStep()] }), 'Step verdict');
  // A failed verdict stands when the budget also tripped.
  assert.equal(verdictOf({ status: 'failed', reason: 'budget', budgetScope: 'test', steps: [failedStep()] }), 'Step verdict (also hit the test cost limit)');
  assert.equal(verdictOf({ status: 'failed', cause: 'assertion', reason: 'timeout' }), 'Assertion (also hit the timeout)');
  assert.equal(verdictOf({ status: 'error', reason: 'timeout' }), 'Budget stop (timeout)');
  assert.equal(verdictOf({ status: 'error', reason: 'budget', budgetScope: 'run' }), 'Budget stop (run cost limit)');
  assert.equal(verdictOf({ status: 'error', reason: 'budget', budgetScope: 'actions' }), 'Budget stop (test action total)');
  assert.equal(verdictOf({ status: 'error', reason: 'cancelled' }), 'Budget stop (run cancelled)');
  assert.equal(verdictOf({ status: 'error', reason: 'infra' }), 'Infrastructure');
  assert.equal(verdictOf({ status: 'error', reason: 'setup' }), 'Step verdict (a setup step did not pass)');
  assert.equal(verdictOf({ status: 'error', cause: 'assertion' }), 'Assertion (could not be evaluated)');
  assert.equal(verdictOf({ status: 'error' }), 'Step verdict (no verdict: model or device error)');
  assert.equal(verdictOf({}, 'budget'), 'Budget stop (not started: run cost limit)');
  assert.equal(verdictOf({}, 'cancelled'), 'Budget stop (not started: run cancelled)');
  assert.equal(verdictOf({}, 'aborted'), 'Infrastructure (not started: runner error)');
  // Codes a newer runner may add are shown as they are; a summary without codes still has a verdict.
  assert.deepEqual(testVerdict({ status: 'error', type: 'quota', reason: 'quota', budgetScope: null }), { source: 'step', cause: 'quota' });
  assert.deepEqual(testVerdict({ status: 'skipped', type: null, reason: null, budgetScope: null }), { source: 'infra', cause: 'not started' });
  assert.deepEqual(testVerdict({ status: 'failed', type: 'constructor', reason: null, budgetScope: null }), { source: 'step', cause: 'constructor' });
});

test('buildTimeline: replayed, live and healed steps, their cost, models and verdicts', () => {
  const t = buildTimeline(SIGNUP_ATTEMPT_2_EVENTS);
  const [replayed, healed, assertStep] = t.steps;
  assert.deepEqual(replayed!.cache, { status: 'hit', actions: 1 });
  assert.deepEqual(replayed!.actions, [{ text: 'tap (10, 20)', cached: true }]);
  assert.deepEqual(replayed!.shots, [{ file: 'screenshot-0001.png' }]);
  assert.deepEqual(replayed!.cost, { usd: 0, inputTokens: 0, outputTokens: 0, modelCalls: 0, models: [] });
  assert.deepEqual(replayed!.verdict, { source: 'replay', cause: null });

  assert.deepEqual(healed!.cache, { status: 'miss', actions: 0, reason: `selector text=Accept not on screen ${HOSTILE}`, healQueued: 1 });
  assert.deepEqual(healed!.actions, [{ text: 'tap (30, 40)', cached: false }]);
  assert.deepEqual(healed!.cost, { usd: 0.012, inputTokens: 1200, outputTokens: 85, modelCalls: 3, models: ['planner-1', 'verifier-1'] });
  assert.deepEqual(healed!.verify, { verdict: 'pass', reason: 'terms accepted' });
  assert.deepEqual(healed!.verdict, { source: 'verifier', cause: null });
  assert.equal(healed!.reasoning, 'Done');

  assert.equal(assertStep!.kind, 'assert');
  assert.equal(assertStep!.cache, undefined);
  assert.deepEqual(assertStep!.verdict, { source: 'assertion', cause: null });

  assert.deepEqual(t.result, {
    status: 'passed', message: 'ok', durationMs: 6000, type: null, reason: null, budgetScope: null,
    costUsd: 0.012, teardownCostUsd: 0.002, costByRole: [{ role: 'planner', usd: 0.008 }, { role: 'verifier', usd: 0.004 }],
    cache: { hits: 1, misses: 1, healQueued: 1, healed: null },
    network: null,
  });
  assert.deepEqual(testVerdict(t.result!), { source: 'step', cause: null });

  // The first attempt: the verifier failed the step, and its result line says so.
  const first = buildTimeline(SIGNUP_ATTEMPT_1_EVENTS);
  assert.deepEqual(first.steps[0]!.verdict, { source: 'verifier', cause: null });
  assert.deepEqual(first.steps[0]!.verify, { verdict: 'fail', reason: 'still on the form' });
  assert.equal(first.steps[0]!.cause, 'verifier');
  assert.equal(first.result!.type, 'verifier');
  assert.deepEqual(testVerdict(first.result!), { source: 'verifier', cause: null });
});

test('buildTimeline: the budget stop is the verdict of the step it stopped; step causes and errors', () => {
  const end = (index: number, status: string, extra: object = {}) => ({ type: 'step-end', step: { index, kind: 'action', text: `s${index}`, status, ...extra } });
  const t = buildTimeline([
    end(0, 'passed'),
    end(1, 'error'),
    end(5, 'error'),
    // The result's `steps` holds the main sequence's records (steps 0 and 1); 5 is teardown's.
    { type: 'result', result: { status: 'error', reason: 'budget', budgetScope: 'run', steps: [{ index: 0 }, { index: 1 }] } },
  ]);
  assert.deepEqual(t.steps.map((s) => s.verdict), [
    { source: 'step', cause: null },
    { source: 'budget', cause: 'run cost limit' },
    // A later error (a teardown step) is its own.
    { source: 'step', cause: 'no verdict: model or device error' },
  ]);
  assert.equal(t.result!.type, 'budget');
  const stuck = buildTimeline([end(0, 'failed', { result: { cause: 'stuck' } }), { type: 'result', result: { status: 'failed', steps: [{ status: 'failed', result: { cause: 'stuck' } }] } }]);
  assert.deepEqual(stuck.steps[0]!.verdict, { source: 'step', cause: 'stuck: the screen stopped changing' });
  assert.equal(stuck.result!.type, 'stuck');
  assert.deepEqual(buildTimeline([{ type: 'result', result: { status: 'failed', cause: 'assertion' } }]).result!.type, 'assertion');
  assert.deepEqual(buildTimeline([{ type: 'result', result: { status: 'error', cause: 'assertion' } }]).result!.type, 'assertion');
  assert.deepEqual(buildTimeline([{ type: 'result', result: { status: 'error' } }]).result!.type, 'error');
  // A step still running has no verdict yet.
  assert.equal(buildTimeline([{ type: 'step-start', index: 0, kind: 'action', text: 'x' }]).steps[0]!.verdict, undefined);
});

test('buildTimeline: an assertion the budget cut short shows the budget stop, not the assertion', () => {
  const assertEnd = (status: string) => ({ type: 'step-end', step: { index: 1, kind: 'assert', text: '{"visible":"id:done"}', status, message: 'aborted' } });
  const steps = [{ type: 'step-end', step: { index: 0, kind: 'action', text: 'open', status: 'passed' } }];
  const stopped = (reason: string | undefined, budgetScope?: string) => buildTimeline([
    ...steps, assertEnd('error'), { type: 'result', result: { status: 'error', ...(reason ? { reason } : {}), ...(budgetScope ? { budgetScope } : {}) } },
  ]).steps[1]!.verdict;
  assert.deepEqual(stopped('budget', 'test'), { source: 'budget', cause: 'test cost limit' });
  assert.deepEqual(stopped('timeout'), { source: 'budget', cause: 'timeout' });
  assert.deepEqual(stopped('cancelled'), { source: 'budget', cause: 'run cancelled' });
  // No budget stop: an assertion in error is its own verdict, one that could not be evaluated.
  assert.deepEqual(stopped('infra'), { source: 'assertion', cause: 'could not be evaluated' });
  assert.deepEqual(stopped(undefined), { source: 'assertion', cause: 'could not be evaluated' });
  // An assertion that failed is the assertion's verdict, whatever the result says.
  const failed = buildTimeline([...steps, assertEnd('failed'), { type: 'result', result: { status: 'error', reason: 'budget', budgetScope: 'run' } }]);
  assert.deepEqual(failed.steps[1]!.verdict, { source: 'assertion', cause: null });
});

test('buildTimeline: cache records out of order or only in step-end, partial replays, bad values', () => {
  const t = buildTimeline([
    // Partial replay: two actions replayed, then live.
    { type: 'replay', index: 0, status: 'attempt' },
    { type: 'replay', index: 0, status: 'miss', actions: 2, reason: 'screen mismatch' },
    // Only the step-end knows: its replay event is missing.
    { type: 'step-end', step: { index: 1, status: 'passed', replay: { status: 'hit', actions: 3 }, meteredCostUsd: -1, usage: { costUsd: 0.5, inputTokens: -3, outputTokens: 'x' } } },
    // A replay that never reported a result.
    { type: 'replay', index: 2, status: 'attempt' },
    // Unknown status, bad index.
    { type: 'replay', index: 3, status: 'weird' },
    { type: 'replay', index: -1, status: 'hit', actions: 1 },
    // Many models, non-string ids, a long one.
    ...Array.from({ length: 10 }, (_, i) => ({ type: 'agent', index: 4, event: { type: 'plan', decision: {}, modelId: `m${i % 6}` } })),
    { type: 'agent', index: 4, event: { type: 'plan', decision: {}, modelId: 7 } },
    { type: 'agent', index: 5, event: { type: 'verify', verdict: 'maybe', modelId: 'x'.repeat(500) } },
  ]);
  const [partial, onlyEnd, pending, unknown, models, verify] = t.steps;
  assert.deepEqual(partial!.cache, { status: 'miss', actions: 2, reason: 'screen mismatch' });
  assert.deepEqual(cacheBadge(partial!.cache!), { tone: 'live', label: 'Partly replayed' });
  assert.deepEqual(onlyEnd!.cache, { status: 'hit', actions: 3 });
  // meteredCostUsd is negative: the step's own usage stands in; bad token counts are unknown.
  assert.deepEqual([onlyEnd!.cost.usd, onlyEnd!.cost.inputTokens, onlyEnd!.cost.outputTokens], [0.5, null, null]);
  assert.deepEqual(pending!.cache, { status: 'attempt', actions: 0 });
  assert.deepEqual(cacheBadge(pending!.cache!), { tone: 'pending', label: 'Replaying' });
  assert.equal(unknown!.cache, undefined);
  assert.equal(models!.cost.modelCalls, 11);
  assert.deepEqual(models!.cost.models, ['m0', 'm1', 'm2', 'm3']);
  assert.equal(models!.cost.models.length, MAX_MODELS);
  assert.equal(verify!.verify, undefined);
  assert.equal(verify!.cost.models[0]!.length, 80);
});

test('formatUsd and formatUsdAgainst agree with the runner', () => {
  for (const n of [0, 0.001, 0.0042, 0.0099, 0.01, 0.068, 1, 12.345]) assert.equal(formatUsd(n), runnerFormatUsd(n), String(n));
  assert.equal(formatUsd(null), 'NA');
  assert.equal(formatUsd(Number.NaN), 'NA');
  for (const [used, limit, exceeded] of [[0.996, 1, false], [1, 1, true], [0.068, 0.1, false], [0.0004, 0.001, false], [2, 1, true], [0.00999, 0.01, false]] as const) {
    assert.equal(formatUsdAgainst(used, limit, exceeded), runnerFormatUsdAgainst({ used, limit, exceeded, fraction: used / limit }), `${used} / ${limit}`);
  }
});

test('formatRunCost: against the limit with a percent that never contradicts it', () => {
  const budget = (costUsd: number, limitUsd: number | null, exceeded: boolean) => ({ costUsd, limitUsd, exceeded, actionsUsed: 0 });
  assert.equal(formatRunCost(0.068, budget(0.068, 0.1, false)), '$0.07 / $0.10 (68%)');
  assert.equal(formatRunCost(0.996, budget(0.996, 1, false)), '$0.996 / $1.000 (99%)');
  assert.equal(formatRunCost(1.2, budget(1.2, 1, true)), '$1.20 / $1.00 (120%)');
  assert.equal(formatRunCost(0.5, budget(0.5, null, false)), '$0.50 (no limit)');
  assert.equal(formatRunCost(0, budget(0, 0, true)), '$0.00 / $0.00');
  assert.equal(formatRunCost(0.25, null), '$0.25');
  assert.equal(formatRunCost(null, null), 'NA');
});

test('cache and step cost text', () => {
  assert.equal(formatCache({ hits: 3, misses: 1, healQueued: 1, healed: 1 }), '3 replayed · 1 live · 1 healed');
  assert.equal(formatCache({ hits: 0, misses: 2, healQueued: 2, healed: 1 }), '0 replayed · 2 live · 1 healed (2 queued)');
  assert.equal(formatCache({ hits: 1, misses: 1, healQueued: 1, healed: null }), '1 replayed · 1 live · 1 heal queued');
  assert.deepEqual(cacheBadge({ status: 'hit', actions: 2 }), { tone: 'replayed', label: 'Replayed' });
  assert.deepEqual(cacheBadge({ status: 'miss', actions: 0 }), { tone: 'live', label: 'Live' });
  assert.deepEqual(cacheBadge({ status: 'miss', actions: 0, healQueued: 2 }), { tone: 'healed', label: 'Healed' });
  assert.equal(describeCache({ status: 'hit', actions: 1 }), 'replayed 1 action from the cache');
  assert.equal(describeCache({ status: 'miss', actions: 2, reason: 'gone', healQueued: 3 }), 'replayed 2 actions, then ran live; miss: gone; new entry of 3 actions queued to replace the cached one');
  assert.equal(describeCache({ status: 'attempt', actions: 0 }), 'replay from the cache started');
  assert.equal(describeStepCost({ usd: 0.012, inputTokens: 1200, outputTokens: 85, modelCalls: 1, models: ['m'] }), '$0.01 · 1200 in / 85 out tokens · 1 model call (m)');
  assert.equal(describeStepCost({ usd: null, inputTokens: null, outputTokens: null, modelCalls: 0, models: [] }), 'NA');
});

// ---- Multi-device tests and shared memory ----

test('buildTimeline: each step\'s device role; remember steps by key, never their value', () => {
  const t = buildTimeline(PAIRING_EVENTS);
  assert.deepEqual(t.steps.map((s) => [s.index, s.kind, s.device, s.memoryKey, s.status]), [
    [0, 'remember', 'alice', 'code', 'passed'],
    [1, 'action', 'bob', undefined, 'passed'],
    [2, 'remember', 'bob', 'echo', 'passed'],
    [3, 'assert', 'alice', undefined, 'passed'],
    [4, 'remember', 'bob', 'again', 'failed'],
  ]);
  const [code, open, echo, , again] = t.steps;
  // The text names the key and the selector as written: placeholders, not values.
  assert.equal(code!.text, 'remember code: text of id:pair_code');
  assert.equal(echo!.text, 'remember echo: text of id:row-${memory.code}');
  // The runner's messages quote the filled selector and the matches' text; the report's do not.
  assert.equal(code!.message, 'remembered code (the value is not shown: it may be a secret)');
  assert.equal(echo!.message, 'remembered echo (the value is not shown: it may be a secret)');
  assert.equal(again!.message, 'could not remember again: 2 elements matched, not one');
  assert.equal(open!.message, 'done');
  assert.deepEqual(open!.actions, [{ text: 'tap (50, 60)', cached: false }]);
  assert.deepEqual([code!.verdict, again!.verdict], [{ source: 'step', cause: null }, { source: 'step', cause: null }]);
  assert.equal(t.result!.message, 'step 5 (remember again: text of id:code): could not remember again: 2 elements matched, not one');
  assert.equal(defaultStep(t), 4);
  assert.ok(JSON.stringify(PAIRING_EVENTS).includes(REMEMBERED), 'the fixture holds the value where the runner writes it');
  assert.ok(!JSON.stringify(t).includes(REMEMBERED), 'the timeline does not');
  assert.ok(!JSON.stringify(t).includes(HOSTILE), 'nor the other match\'s screen text');
});

test('parseSummary: a failed remember step quoted in the test message loses its reason', () => {
  const s = parseSummary(JSON.parse(JSON.stringify(runSummaryJson(PAIRING_RUN))))!;
  const raw = runSummaryJson(PAIRING_RUN).tests[0]!.message!;
  assert.ok(raw.includes(REMEMBERED));
  assert.equal(s.tests[0]!.message, 'step 5 (remember again: text of id:code): could not remember again: 2 elements matched, not one');
  // An earlier attempt's message (flakyFailures) too.
  const retried = parseSummary(runSummaryJson({ ...PAIRING_RUN, tests: [{ ...PAIRING_RUN.tests[0]!, status: 'passed', flaky: true, flakyFailures: [raw] }] }))!;
  assert.deepEqual(retried.tests[0]!.flakyFailures, [s.tests[0]!.message]);
  assert.ok(!JSON.stringify(s).includes(REMEMBERED));
});

test('rememberMessage: a fixed reason for each way runTest fails a remember step; anything else is not shown', () => {
  const failed = (m: string): string => rememberMessage('code', 'failed', m);
  const v = REMEMBERED;
  for (const [runner, shown] of [
    [`remember code: "id:code": ambiguous selector (3 matches): TextView#code "${v}", TextView "x", TextView "y" after 5000 ms (9 attempts)`, '3 elements matched, not one'],
    [`remember code: "id:code" has text "${v}" once on a frame that was not stable, not yet confirmed after 5000 ms (9 attempts)`, 'the text read was not confirmed by a second reading in time'],
    [`remember code: "id:row-${v}" is not visible after 5000 ms (9 attempts)`, 'no element matched'],
    [`remember code: "id:row-${v}" was not found in the part of the screen that was read after 5000 ms (9 attempts)`, 'no element matched in the part of the screen that was read'],
    [`remember code: "id:row-${v}" has no text after 5000 ms (9 attempts)`, 'the element has no text'],
    [`remember code: could not read the screen: observe timed out after 5000 ms (1 attempt)`, 'the screen could not be read'],
    [`remember code: invalid selector: bad "id:${v}["`, 'invalid selector'],
    [`remember code: the text read contains "\${", which is not allowed (it could form a placeholder)`, 'the text read contains "${", which is not allowed'],
    ['remember code: aborted', 'aborted'],
    ['aborted; the step was still running 2000 ms later', 'aborted'],
    ['memory "pin" was not set (the step that remembers it did not run)', 'memory "pin" was not set (the step that remembers it did not run)'],
    ['a remembered value joins the text next to it into ${secrets.…}, which is not allowed', 'a remembered value would join its selector into a ${...} reference'],
  ] as const) {
    assert.equal(failed(runner), `could not remember code: ${shown}`, runner);
  }
  // A reason is read only at the start of the message, after the quoted selector: the words of
  // another reason in screen text (a value filled into the selector, the text read, the matches
  // listed) do not pick it.
  for (const [runner, shown] of [
    ['remember code: "id:is not visible" has no text after 5000 ms (9 attempts)', 'the element has no text'],
    ['remember code: "id:\\" is not visible" has no text after 5000 ms (9 attempts)', 'the element has no text'],
    ['remember code: "id:a" has text "x: ambiguous selector (7 matches)" once, not yet confirmed after 9 ms (1 attempt)', 'the text read was not confirmed by a second reading in time'],
    ['remember code: "id:a": ambiguous selector (2 matches): TextView "joins the text next to it into ${", TextView "could not read the screen" after 9 ms (1 attempt)', '2 elements matched, not one'],
  ] as const) {
    assert.equal(failed(runner), `could not remember code: ${shown}`, runner);
  }
  for (const runner of [
    `remember code: "id:a" read "${v} is not visible, has no text, not yet confirmed"`,
    `remember code: "id:a" has text "${v}" is not visible`,
    `remember code: read "${v}": ambiguous selector (2 matches)`,
    `remember code: ${v} joins the text next to it into \${x}, which is not allowed`,
    `remember code: "${v}" could not read the screen: x`,
    `remember code: ${v} contains "\${", which is not allowed`,
    `remember code: "unterminated ${v} is not visible`,
    `unexpected error: "id:${v}" is not visible`,
  ]) {
    assert.equal(failed(runner), 'could not remember code (the reason is not shown: it can hold screen text)', runner);
  }
  // A message in no known form (a newer runner, an unexpected error): no reason at all.
  assert.equal(failed(`unexpected error: ${v}`), 'could not remember code (the reason is not shown: it can hold screen text)');
  assert.equal(failed(`memory "${HOSTILE}" was not set`), 'could not remember code (the reason is not shown: it can hold screen text)');
  assert.equal(rememberMessage(undefined, 'error', v), 'could not remember a value (the reason is not shown: it can hold screen text)');
  assert.equal(rememberMessage('code', 'passed', `remembered code (6 characters) from "id:${v}"`), 'remembered code (the value is not shown: it may be a secret)');
  assert.equal(rememberMessage('code', 'unfinished', v), '');
});

test('hideRememberReason: only the part a remember step wrote is replaced', () => {
  const v = REMEMBERED;
  assert.equal(
    hideRememberReason(`run cancelled; step 2 (remember code: text of id:a): remember code: "id:a" has text "${v}" once on a frame that was not stable, not yet confirmed after 9 ms (1 attempt)`),
    'run cancelled; step 2 (remember code: text of id:a): could not remember code: the text read was not confirmed by a second reading in time',
  );
  assert.equal(
    hideRememberReason(`setup step 1 (remember code: text of id:a\nb): remember code: "id:a\nb" has no text ${v}`),
    'setup step 1 (remember code: text of id:a\nb): could not remember code: the element has no text',
  );
  // A selector holding "): " ends the quoted text early: more is hidden, never less.
  assert.ok(!hideRememberReason(`step 1 (remember k: text of id:a): b): remember k: "id:a): b" is not visible ${v}`).includes(v));
  for (const other of ['all steps passed', `step 1 (Type ${v}): stuck`, 'step 1 (remember: x): y']) assert.equal(hideRememberReason(other), other);
  // Many openings and no close: fails closed (only the text before the first is kept), in linear
  // time (a lazy regex would take minutes).
  const long = '(remember a: text of '.repeat(100_000);
  assert.equal(hideRememberReason(long), 'could not remember a (the reason is not shown: it can hold screen text)');
  assert.equal(hideRememberReason(`step 1 ${long}`), 'step 1 could not remember a (the reason is not shown: it can hold screen text)');
  assert.equal(hideRememberReason(`${long}x): ${v}`), `${long}x): could not remember a (the reason is not shown: it can hold screen text)`);
});

test('a secret inside the quoted remember step (scrubbed by the vault) hides the rest of the message, never shows it', () => {
  const v = REMEMBERED;
  const hidden = 'could not remember a value (the reason is not shown: it can hold screen text)';
  const runner = (key: string) => `step 2 (remember ${key}: text of id:row-\${memory.code}): remember ${key}: "id:row-${v}" is not visible after 5000 ms (9 attempts)`;
  // Secret values (3 or more characters) in the key, or in the runner's own words around it.
  for (const [values, key] of [
    [{ USER: 'admin' }, 'admin_pin'],
    [{ USER: 'pin' }, 'admin_pin'],
    [{ USER: 'remember' }, 'code'],
    [{ USER: 'ber' }, 'code'],
    [{ USER: 'text' }, 'code'],
    [{ USER: 'ext of' }, 'code'],
    // Both the opening and `: text of` are gone; the step's own message still starts `): remember `.
    [{ USER: 'ember code: te' }, 'code'],
  ] as const) {
    const message = new SecretVault(values).scrub(runner(key));
    assert.ok(message.includes('${secrets.USER}') && message.includes(v), message);
    const header = message.slice(0, message.indexOf('): ', message.indexOf('${secrets.USER}')) + 3);
    assert.equal(hideRememberReason(message), `${header}${hidden}`, message);
    // In summary.json's message and flakyFailures, and an attempt's result line.
    const s = parseSummary({ schemaVersion: 1, tests: [{ id: 'codes', status: 'flaky', message, flakyFailures: [message, `run cancelled; ${message}`] }] })!;
    assert.deepEqual([s.tests[0]!.message, ...s.tests[0]!.flakyFailures], [`${header}${hidden}`, `${header}${hidden}`, `run cancelled; ${header}${hidden}`]);
    const t = buildTimeline([
      { type: 'step-start', index: 1, kind: 'remember', text: message.slice(8, header.length - 3) },
      { type: 'step-end', step: { index: 1, kind: 'remember', status: 'failed', message: message.slice(header.length) } },
      { type: 'result', result: { status: 'failed', message } },
    ]);
    assert.equal(t.result!.message, `${header}${hidden}`);
    assert.ok(!JSON.stringify(s).includes(v) && !JSON.stringify(t).includes(v), message);
  }
  // The runner's form with a key the vault left alone still keeps its reason.
  assert.equal(
    hideRememberReason(new SecretVault({ USER: 'admin' }).scrub(runner('code'))),
    'step 2 (remember code: text of id:row-${memory.code}): could not remember code: no element matched',
  );
  // A quote QUOTED_REMEMBER reads, after an earlier marker it does not: nothing after that marker is kept.
  const late = `step 2 (remember \${secrets.USER}_pin: text of id:a): remember \${secrets.USER}_pin: "id:a" has text "${v} (remember k: text of z): x" once, not yet confirmed`;
  assert.equal(hideRememberReason(late), `step 2 (remember \${secrets.USER}_pin: text of id:a): ${hidden}`);
  // Something that cannot be read at all fails closed too.
  assert.equal(hideRememberReason(null as unknown as string), hidden);
  assert.equal(rememberMessage('code', 'failed', null as unknown as string), 'could not remember code (the reason is not shown: it can hold screen text)');
});

test('a message of ten million characters is read without a RangeError; its remember reason is hidden', () => {
  const v = REMEMBERED;
  const big = `${v}${'a'.repeat(10_000_000)}`;
  const text = 'remember code: text of id:row-${memory.code}';
  const hidden = 'could not remember code (the reason is not shown: it can hold screen text)';
  for (const message of [
    `remember code: "id:row-${big}" is not visible after 5000 ms (9 attempts)`,
    `remember code: "id:row-${v}${'\\"'.repeat(5_000_000)}" has no text after 5000 ms (9 attempts)`,
    `remember code: "id:row" has text "${big}" once, not yet confirmed after 9 ms (1 attempt)`,
    `remember code: "id:row": ambiguous selector (2 matches): TextView "${big}"`,
    `remember code: "${big}`,
  ]) {
    const quoted = `step 1 (${text}): ${message}`;
    const s = parseSummary({ schemaVersion: 1, tests: [{ id: 't', status: 'failed', message: quoted, flakyFailures: [quoted] }] })!;
    assert.deepEqual([s.tests[0]!.message, ...s.tests[0]!.flakyFailures], [`step 1 (${text}): ${hidden}`, `step 1 (${text}): ${hidden}`]);
    const t = buildTimeline([
      { type: 'step-start', index: 0, kind: 'remember', text },
      { type: 'step-end', step: { index: 0, kind: 'remember', status: 'failed', message } },
      { type: 'result', result: { status: 'failed', message: quoted } },
    ]);
    assert.deepEqual([t.steps[0]!.message, t.result!.message], [hidden, `step 1 (${text}): ${hidden}`]);
    assert.ok(!JSON.stringify(s).includes(v) && !JSON.stringify(t).includes(v));
  }
  // Up to MAX_REMEMBER_MESSAGE characters a reason is read; past it, none.
  const sized = (n: number) => {
    const m = `remember code: "id:" is not visible`;
    return `remember code: "id:${'a'.repeat(n - m.length + 15)}" is not visible`;
  };
  assert.equal(sized(MAX_REMEMBER_MESSAGE).length - 'remember code: '.length, MAX_REMEMBER_MESSAGE);
  assert.equal(rememberMessage('code', 'failed', sized(MAX_REMEMBER_MESSAGE)), 'could not remember code: no element matched');
  assert.equal(rememberMessage('code', 'failed', sized(MAX_REMEMBER_MESSAGE + 1)), hidden);
});

test('buildTimeline: a budget stop never lands on a teardown step', () => {
  const end = (index: number, status: string, kind = 'action') => ({ type: 'step-end', step: { index, kind, text: `s${index}`, status } });
  const stop = { status: 'error', reason: 'timeout' };
  const verdicts = (records: unknown[]) => buildTimeline(records).steps.map((s) => [s.index, s.verdict]);
  const own = { source: 'step', cause: 'no verdict: model or device error' };
  // Stopped between steps 2 and 3 (of 3, indexes 0-2): no main step in error; teardown (index 3)
  // then errored under its own budget. It keeps its own verdict.
  const between = [end(0, 'passed'), end(1, 'passed'), end(3, 'error')];
  const main = [{ index: 0, status: 'passed' }, { index: 1, status: 'passed' }];
  const teardown = { status: 'error', steps: [{ index: 3, status: 'error' }] };
  assert.deepEqual(verdicts([...between, { type: 'result', result: { ...stop, steps: main, teardown } }]), [
    [0, { source: 'step', cause: null }], [1, { source: 'step', cause: null }], [3, own],
  ]);
  // A teardown assertion in error is its own too.
  assert.deepEqual(
    verdicts([end(0, 'passed'), end(2, 'error', 'assert'), { type: 'result', result: { status: 'error', reason: 'budget', budgetScope: 'run', steps: [main[0]] } }])[1],
    [2, { source: 'assertion', cause: 'could not be evaluated' }],
  );
  // Without `steps`, teardown's own records say where it starts.
  assert.deepEqual(verdicts([...between, { type: 'result', result: { ...stop, teardown } }])[2], [3, own]);
  // The main step in error is the one stopped, whatever teardown did after it.
  assert.deepEqual(
    verdicts([end(0, 'passed'), end(1, 'error'), end(3, 'error'), { type: 'result', result: { ...stop, steps: main, teardown } }]).map(([, v]) => (v as { source: string }).source),
    ['step', 'budget', 'step'],
  );
  // A result that says neither: the first step in error, as before.
  assert.deepEqual(verdicts([...between, { type: 'result', result: stop }])[2], [3, { source: 'budget', cause: 'timeout' }]);
});

test('a memory key of any length (packages/spec MemoryName) keeps its reason, never its value', () => {
  const key = `k${'ey_-9'.repeat(40)}`.slice(0, 200);
  assert.equal(key.length, 200);
  assert.ok(MemoryName.safeParse(key).success);
  const v = REMEMBERED;
  const text = `remember ${key}: text of id:row-\${memory.code}`;
  const message = `remember ${key}: "id:row-${v}" is not visible after 5000 ms (9 attempts)`;
  const t = buildTimeline([
    { type: 'step-start', index: 0, kind: 'remember', text, device: 'bob' },
    { type: 'step-end', step: { index: 0, kind: 'remember', status: 'failed', device: 'bob', message } },
    { type: 'result', result: { status: 'failed', message: `step 1 (${text}): ${message}` } },
  ]);
  assert.deepEqual([t.steps[0]!.memoryKey, t.steps[0]!.text], [key, text]);
  assert.equal(t.steps[0]!.message, `could not remember ${key}: no element matched`);
  assert.equal(t.result!.message, `step 1 (${text}): could not remember ${key}: no element matched`);
  assert.ok(!JSON.stringify(t).includes(v));
  // In summary.json's test message and flakyFailures too.
  const s = parseSummary({ schemaVersion: 1, tests: [{ id: 'pairing', status: 'flaky', message: `step 1 (${text}): ${message}`, flakyFailures: [`step 1 (${text}): ${message}`] }] })!;
  assert.equal(s.tests[0]!.message, `step 1 (${text}): could not remember ${key}: no element matched`);
  assert.deepEqual(s.tests[0]!.flakyFailures, [s.tests[0]!.message]);
  assert.ok(!JSON.stringify(s).includes(v));
  // As the name of a memory not set yet.
  assert.equal(
    rememberMessage('code', 'failed', `memory "${key}" was not set (the step that remembers it did not run)`),
    `could not remember code: memory "${key}" was not set (the step that remembers it did not run)`,
  );
});

test('the remember patterns take linear time, whatever the key length or the message', () => {
  const n = 200_000;
  const a = 'a'.repeat(n);
  const quoted = 'step 1 (remember k: text of id:x): ';
  const inputs = [
    `(remember ${a}`,
    `(remember ${a}: text of `,
    `(remember a${'a'.repeat(1_000)}`.repeat(n / 1_000),
    '(remember a'.repeat(n / 10),
    '(remember (remember '.repeat(n / 20),
    `remember ${a}`,
    `remember ${a}: text of`,
    `memory "${a}`,
    `${quoted}remember ${a}`,
    `${quoted}memory "${a}`,
    `${quoted}remember k: "${'\\"'.repeat(n)}`,
    `${quoted}remember k: "${'\\'.repeat(n)}`,
    `${quoted}remember k: ${'"'.repeat(n)}`,
    `${quoted}remember k: "${a}" has text "${'\\"'.repeat(n)}`,
    `${quoted}remember k: "${a}" has text "${a}" once${' on a frame'.repeat(n / 10)}`,
    `${quoted}remember k: "${a}": ambiguous selector (${'1'.repeat(n)}`,
  ];
  for (const input of inputs) {
    const started = performance.now();
    hideRememberReason(input);
    rememberMessage('k', 'failed', input);
    buildTimeline([
      { type: 'step-start', index: 0, kind: 'remember', text: input },
      { type: 'step-end', step: { index: 0, kind: 'remember', status: 'failed', message: input } },
    ]);
    const ms = performance.now() - started;
    assert.ok(ms < 1_000, `${ms.toFixed(0)} ms for ${input.slice(0, 60)}`);
  }
});

test('buildTimeline checks the device role and kind; a remember step in another form shows no text', () => {
  assert.equal(deviceRole('alice'), 'alice');
  assert.equal(deviceRole('b0b_2-x'), 'b0b_2-x');
  // Any valid RoleName (no length cap there), up to the viewer's bound.
  const long = `r${'ole_-9'.repeat(60)}`.slice(0, MAX_ROLE_NAME);
  assert.equal(deviceRole(long), long);
  for (const name of ['alice', 'b0b_2-x', 'a'.repeat(65), 'a'.repeat(200), long, 'Alice', '1bob', '', 'a b', '_a', 'a.b', `a${HOSTILE}`]) {
    assert.equal(deviceRole(name) !== undefined, RoleName.safeParse(name).success, name);
  }
  for (const bad of ['Alice', '1bob', '', 'a'.repeat(MAX_ROLE_NAME + 1), `a${HOSTILE}`, 'a b', 7, null]) assert.equal(deviceRole(bad), undefined, String(bad));
  const t = buildTimeline([
    { type: 'step-start', index: 0, kind: 'remember', text: `remember the code ${REMEMBERED}`, device: HOSTILE },
    { type: 'step-end', step: { index: 0, kind: 'remember', status: 'passed', device: 'Alice', message: `remembered ${REMEMBERED}` } },
    { type: 'step-start', index: 1, kind: '<b>x</b>', text: 'x', device: 'bob' },
    { type: 'step-end', step: { index: 1, kind: 'action', status: 'passed', device: ['bob'] } },
    // A step-end's role is the final word.
    { type: 'step-start', index: 2, kind: 'action', text: 'y', device: 'alice' },
    { type: 'step-end', step: { index: 2, kind: 'action', status: 'passed', device: 'bob' } },
    // A remember step still running: no message yet.
    { type: 'step-start', index: 3, kind: 'remember', text: 'remember pin: text of id:pin', device: 'bob' },
  ]);
  assert.deepEqual(t.steps.map((s) => [s.kind, s.text, s.device, s.memoryKey, s.message]), [
    ['remember', 'remember', undefined, undefined, 'remembered a value (the value is not shown: it may be a secret)'],
    ['action', 'x', 'bob', undefined, ''],
    ['action', 'y', 'bob', undefined, ''],
    ['remember', 'remember pin: text of id:pin', 'bob', 'pin', ''],
  ]);
});

test('the runner\'s own events for a multi-device test with memory: roles and keys shown, values never', async () => {
  const source = { file: 'tests/pairing.yaml', flows: [] };
  const remember = (as: string, selector: string, device: string): ResolvedStep => ({ kind: 'remember', as, selector, source, device });
  const t: CompiledTest = {
    id: 'pairing', name: 'pairing', file: 'tests/pairing.yaml', relativePath: 'pairing.yaml', tags: [], retries: 0,
    devices: [{ role: 'alice' }, { role: 'bob' }],
    setup: [], expected_state: [], teardown: [], secrets: [], memory: ['again', 'code', 'echo'],
    steps: [remember('code', 'id:pair_code', 'alice'), remember('echo', 'id:row-${memory.code}', 'bob'), remember('again', 'id:code', 'bob')],
  };
  // Devices that only show a screen: remember steps read it and take no action (and no model is called).
  const node = (id: string, text: string) => ({ index: 0, role: 'android.widget.TextView', id, text, bounds: { x: 0, y: 0, width: 100, height: 40 }, enabled: true, children: [] });
  const device = (id: string, hierarchy: unknown[]) => ({
    device: { id, platform: 'android', kind: 'emulator', name: id, osVersion: '1' },
    waitForStable: async () => ({ screenshot: new Uint8Array(), hierarchy, foregroundApp: 'com.example', takenAt: 0, screen: { width: 1080, height: 2400 }, stable: true, waitedMs: 0, polls: 1 }),
  }) as unknown as RunTestInput['driver'];
  const alice = device('emulator-5554', [node('pair_code', REMEMBERED)]);
  const bob = device('emulator-5556', [node(`row-${REMEMBERED}`, REMEMBERED), node('code', REMEMBERED), node('code', 'other')]);
  const events: TestEvent[] = [];
  let result: TestResult | undefined;
  const r = await runTest({
    test: t, driver: alice, devices: { alice: { driver: alice }, bob: { driver: bob } },
    llm: (() => ({})) as unknown as RunTestInput['llm'], budget: new RunBudget().startTest(t), assertionTimeoutMs: 300,
    sink: { onEvent: (e) => events.push(e), finish: (x) => { result = x; } },
  });
  assert.equal(r.status, 'failed', r.message);
  // As the CLI sink writes them: JSON lines, the result last.
  const records = JSON.parse(JSON.stringify([...events, { type: 'result', result }])) as unknown[];
  const timeline = buildTimeline(records);
  assert.deepEqual(timeline.steps.map((s) => [s.kind, s.device, s.memoryKey, s.status, s.text, s.message]), [
    ['remember', 'alice', 'code', 'passed', 'remember code: text of id:pair_code', 'remembered code (the value is not shown: it may be a secret)'],
    ['remember', 'bob', 'echo', 'passed', 'remember echo: text of id:row-${memory.code}', 'remembered echo (the value is not shown: it may be a secret)'],
    ['remember', 'bob', 'again', 'failed', 'remember again: text of id:code', 'could not remember again: 2 elements matched, not one'],
  ]);
  const summary = parseSummary(JSON.parse(JSON.stringify(runSummaryJson({ suiteName: 'pairing', startedAt: 0, durationMs: 1, tests: [{ ...r, artifacts: [] }] }))))!;
  assert.equal(summary.tests[0]!.message, 'step 3 (remember again: text of id:code): could not remember again: 2 elements matched, not one');
  // The runner masks remembered values in what it writes (appolo-ins.5); the report never shows them either.
  assert.ok(!JSON.stringify(timeline).includes(REMEMBERED));
  assert.ok(!JSON.stringify(summary).includes(REMEMBERED));
});

/** A device that only shows a screen: remember steps read it (no action, no model call). `frame` gives each reading. */
function screenDevice(frame: () => { hierarchy: unknown[]; stable?: boolean }): RunTestInput['driver'] {
  return {
    device: { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'emulator-5554', osVersion: '1' },
    waitForStable: async () => {
      const f = frame();
      return { screenshot: new Uint8Array(), hierarchy: f.hierarchy, foregroundApp: 'com.example', takenAt: 0, screen: { width: 1080, height: 2400 }, stable: f.stable ?? true, waitedMs: 0, polls: 1 };
    },
  } as unknown as RunTestInput['driver'];
}
const textView = (id: string, text: string) => ({ index: 0, role: 'android.widget.TextView', id, text, bounds: { x: 0, y: 0, width: 100, height: 40 }, enabled: true, children: [] });

/**
 * runTest's real messages for a test of remember steps, as the viewer reads them: events.jsonl as
 * the CLI sink writes it, and summary.json (runSummaryJson) with the message in flakyFailures too.
 */
async function runRemembers(steps: ResolvedStep[], frame: () => { hierarchy: unknown[]; stable?: boolean }, vault?: SecretVault) {
  const t: CompiledTest = {
    id: 'codes', name: 'codes', file: 'tests/codes.yaml', relativePath: 'codes.yaml', tags: [], retries: 0,
    setup: [], expected_state: [], teardown: [], secrets: [], memory: steps.map((s) => (s.kind === 'remember' ? s.as : '')), steps,
  };
  const driver = screenDevice(frame);
  const events: TestEvent[] = [];
  let finished: TestResult | undefined;
  const r = await runTest({
    test: t, driver, llm: (() => ({})) as unknown as RunTestInput['llm'], budget: new RunBudget().startTest(t), assertionTimeoutMs: 300,
    sink: { onEvent: (e) => events.push(e), finish: (x) => { finished = x; } }, ...(vault ? { vault } : {}),
  });
  const records = JSON.parse(JSON.stringify([...events, { type: 'result', result: finished }])) as unknown[];
  const raw = JSON.parse(JSON.stringify(runSummaryJson({ suiteName: 'codes', startedAt: 0, durationMs: 1, tests: [{ ...r, artifacts: [], flakyFailures: [r.message] }] })));
  return { r, records, timeline: buildTimeline(records), summary: parseSummary(raw)! };
}

test('runTest\'s own messages for a remember step that finds no element, an element with no text, or text not confirmed', async () => {
  const v = REMEMBERED;
  const source = { file: 'tests/codes.yaml', flows: [] };
  const remember = (as: string, selector: string): ResolvedStep => ({ kind: 'remember', as, selector, source });
  // The second step's selector holds the first one's value once filled in; the runner quotes it.
  const two = [remember('code', 'id:pair_code'), remember('row', 'id:row-${memory.code}')];
  const rowText = 'remember row: text of id:row-${memory.code}';
  let reading = 0;
  for (const { name, steps, frame, runner, shown } of [
    // The runner masks the remembered value in the filled selector it quotes (appolo-ins.5).
    { name: 'not visible', steps: two, frame: () => ({ hierarchy: [textView('pair_code', v)] }), runner: '"id:row-${memory.code}" is not visible after', shown: 'no element matched' },
    { name: 'no text', steps: two, frame: () => ({ hierarchy: [textView('pair_code', v), textView(`row-${v}`, '')] }), runner: '"id:row-${memory.code}" has no text after', shown: 'the element has no text' },
    // Text that changes on every frame that is not stable is never confirmed; the runner quotes the text read.
    {
      name: 'not confirmed', steps: [remember('row', 'id:row')], frame: () => ({ hierarchy: [textView('row', `${v}-${++reading}`)], stable: false }),
      // The runner gives only the length of the text read (appolo-ins.5); older runners quoted it (tested above).
      runner: '"id:row" has text (8 characters) once', shown: 'the text read was not confirmed by a second reading in time',
    },
  ]) {
    const { r, timeline, summary } = await runRemembers(steps, frame);
    const n = steps.length;
    const text = steps.length === 2 ? rowText : 'remember row: text of id:row';
    assert.equal(r.status, 'failed', name);
    assert.ok(r.message.startsWith(`step ${n} (${text}): remember row: ${runner}`), `${name}: ${r.message}`);
    if (name === 'not confirmed') assert.match(r.message, /once on a frame that was not stable, not yet confirmed after/);
    // The viewer shows the key and a fixed reason.
    const step = timeline.steps[n - 1]!;
    assert.deepEqual([step.memoryKey, step.text, step.message], ['row', text, `could not remember row: ${shown}`], name);
    const message = `step ${n} (${text}): could not remember row: ${shown}`;
    assert.equal(timeline.result!.message, message, name);
    assert.deepEqual([summary.tests[0]!.message, ...summary.tests[0]!.flakyFailures], [message, message], name);
    assert.ok(!JSON.stringify(timeline).includes(v) && !JSON.stringify(summary).includes(v), name);
  }
});

test('runTest with a secret inside a memory key: the vault scrubs the key, the viewer hides what the step read', async () => {
  const v = REMEMBERED;
  const source = { file: 'tests/codes.yaml', flows: [] };
  const remember = (as: string, selector: string): ResolvedStep => ({ kind: 'remember', as, selector, source });
  const { r, timeline, summary } = await runRemembers(
    [remember('code', 'id:pair_code'), remember('admin_pin', 'id:row-${memory.code}')],
    () => ({ hierarchy: [textView('pair_code', v)] }),
    new SecretVault({ USER: 'admin' }),
  );
  const header = 'step 2 (remember ${secrets.USER}_pin: text of id:row-${memory.code}): ';
  // What the runner writes: the key scrubbed, the filled selector masked (appolo-ins.5).
  assert.equal(r.status, 'failed');
  assert.ok(r.message.startsWith(`${header}remember \${secrets.USER}_pin: "id:row-\${memory.code}" is not visible after`), r.message);
  const hidden = `${header}could not remember a value (the reason is not shown: it can hold screen text)`;
  assert.equal(timeline.result!.message, hidden);
  assert.deepEqual([summary.tests[0]!.message, ...summary.tests[0]!.flakyFailures], [hidden, hidden]);
  // The step itself: no key it can read, so no text, and no reason.
  assert.deepEqual([timeline.steps[1]!.text, timeline.steps[1]!.memoryKey, timeline.steps[1]!.message], [
    'remember', undefined, 'could not remember a value (the reason is not shown: it can hold screen text)',
  ]);
  for (const shown of [JSON.stringify(timeline), JSON.stringify(summary)]) {
    assert.ok(!shown.includes(v));
    assert.ok(!shown.includes('admin'));
  }
});

// ---- Live progress: a run with no summary.json yet ----

const jsonl = (records: readonly unknown[]): string => records.map((r) => `${JSON.stringify(r)}\n`).join('');

test('parseJsonl partial: text after the last newline is a line still being written, left out and not counted bad', () => {
  const done = jsonl(LOGIN_EVENTS.slice(0, 6));
  const cut = done + JSON.stringify(LOGIN_EVENTS[6]).slice(0, 25);
  assert.deepEqual(parseJsonl(cut, { partial: true }), { records: LOGIN_EVENTS.slice(0, 6), badLines: 0 });
  // A finished file has no such line: there it is a bad one.
  assert.equal(parseJsonl(cut).badLines, 1);
  assert.equal(parseJsonl(cut).records.length, 6);
  // A cut that happens to parse is still left out: `12` of `123`.
  assert.deepEqual(parseJsonl('{"a":1}\n12', { partial: true }), { records: [{ a: 1 }], badLines: 0 });
  assert.deepEqual(parseJsonl('{"a":1}', { partial: true }), { records: [], badLines: 0 });
  assert.deepEqual(parseJsonl('', { partial: true }), { records: [], badLines: 0 });
  // A complete line that does not parse still counts.
  assert.deepEqual(parseJsonl('{broken\n{"a":1}\n', { partial: true }), { records: [{ a: 1 }], badLines: 1 });
});

test('buildTimeline over a growing events.jsonl: the running step is unfinished and selected, then finishes', () => {
  const file = jsonl(LOGIN_EVENTS.slice(0, 14));
  // Every byte length of the file as the sink appends it: a timeline that only grows.
  const read = (bytes: number) => buildTimeline(parseJsonl(file.slice(0, bytes), { partial: true }).records);
  let last = { steps: 0, finished: 0 };
  for (let n = 0; n <= file.length; n += 7) {
    const t = read(n);
    const finished = t.steps.filter((s) => s.status !== 'unfinished').length;
    assert.ok(t.steps.length >= last.steps && finished >= last.finished, `byte ${n}: the timeline never shrinks`);
    last = { steps: t.steps.length, finished };
  }
  // Step 0 started: two screenshots so far, no status yet; it is the one shown.
  const running = read(file.indexOf(JSON.stringify(LOGIN_EVENTS[5])));
  assert.equal(running.steps.length, 1);
  assert.equal(running.steps[0]!.status, 'unfinished');
  assert.equal(running.steps[0]!.verdict, undefined);
  assert.deepEqual(running.steps[0]!.shots, [{ file: 'screenshot-0001.png' }, { file: 'screenshot-0002.png' }]);
  assert.equal(defaultStep(running), 0);
  // Its step-end line half written: still running.
  const half = file.indexOf(JSON.stringify(LOGIN_EVENTS[5])) + 30;
  assert.equal(read(half).steps[0]!.status, 'unfinished');
  // Step 0 passed and step 1 started: the running step 1 is shown.
  const next = read(file.indexOf(JSON.stringify(LOGIN_EVENTS[7])));
  assert.deepEqual(next.steps.map((s) => s.status), ['passed', 'unfinished']);
  assert.equal(defaultStep(next), 1);
  assert.equal(next.result, undefined);
  // The whole file: as the finished test reads.
  assert.deepEqual(read(file.length), buildTimeline(LOGIN_EVENTS.slice(0, 14)));
});

test('addProgress counts step-end lines, the last one\'s status and the result line', () => {
  const p: ProgressCounts = { steps: 0, lastStatus: null, result: null };
  for (const r of LOGIN_EVENTS.slice(0, 6)) addProgress(p, r);
  assert.deepEqual(p, { steps: 1, lastStatus: 'passed', result: null });
  for (const r of LOGIN_EVENTS.slice(6)) addProgress(p, r);
  assert.deepEqual(p, { steps: 2, lastStatus: 'failed', result: 'failed' });
  // Unknown values are not passed on as they are.
  const q: ProgressCounts = { steps: 0, lastStatus: null, result: null };
  for (const r of [{ type: 'step-end', step: { status: HOSTILE } }, { type: 'result', result: { status: HOSTILE } }, { type: 'step-end' }, null, 'x', [1]]) addProgress(q, r);
  assert.deepEqual(q, { steps: 1, lastStatus: 'error', result: 'error' });
});

test('attempt paths, URLs and statuses of a running test', () => {
  assert.equal(attemptEventsPath('auth/signup[0]', 1), 'tests/auth/signup[0]/events.jsonl');
  assert.equal(attemptEventsPath('auth/signup[0]', 3), 'attempts/3/auth/signup[0]/events.jsonl');
  const t = { id: 'auth/signup[0]', attempts: [{ n: 1, steps: 1, lastStatus: 'failed' as const, result: 'failed' }, { n: 2, steps: 0, lastStatus: null, result: null }] };
  const attempts = liveAttempts(t);
  // The same attempts testAttempts finds once the summary lists the files.
  assert.deepEqual(attempts, testAttempts({ id: t.id, artifacts: ['artifacts/tests/auth/signup[0]/events.jsonl', 'artifacts/attempts/2/auth/signup[0]/events.jsonl'] }));
  assert.equal(fileUrl('nightly', attempts[1]!.events), '/files/nightly/attempts/2/auth/signup%5B0%5D/events.jsonl');
  assert.equal(liveTestStatus(t), 'running');
  assert.equal(liveTestStatus(t, true), 'unfinished');
  assert.equal(liveTestStatus({ id: 'x', attempts: [{ n: 1, steps: 2, lastStatus: 'passed', result: 'passed' }] }), 'passed');
  assert.equal(liveSummaryTest(t).name, 'auth/signup[0]');
  assert.equal(liveSummaryTest(t).attempts, 2);
  // The root run goes in the query, where a `.` is not normalised away.
  assert.equal(progressUrl('.'), '/api/progress?run=.');
  assert.equal(liveUrl('nightly-2'), '/api/events?run=nightly-2');
  assert.equal(liveUrl('a&b'), '/api/events?run=a%26b');
});

test('parseProgress and parseLiveEvent keep only well-formed tests, attempts and events', () => {
  const good = { n: 1, steps: 2, lastStatus: 'passed', result: null };
  const p = parseProgress({
    complete: false,
    tests: [
      { id: 'login', attempts: [good, { ...good, n: 1, steps: 9 }, { n: 3, steps: -1, lastStatus: HOSTILE, result: 'Not A Code' }, { n: 0 }, { n: MAX_ATTEMPTS + 1 }, { n: 1.5 }, null] },
      { id: 'login', attempts: [good] },
      { id: '../etc', attempts: [good] },
      { id: 'a//b', attempts: [good] },
      { id: '.git/x', attempts: [good] },
      { id: 'a'.repeat(MAX_TEST_ID + 1), attempts: [good] },
      { id: 'no-attempts', attempts: [] },
      { id: 'auth/signup[0]', attempts: [{ ...good, n: 2 }, good] },
      'x',
    ],
  });
  assert.deepEqual(p, {
    complete: false,
    unfinished: false,
    tests: [
      { id: 'login', attempts: [good, { n: 3, steps: 0, lastStatus: null, result: null }] },
      { id: 'auth/signup[0]', attempts: [good, { ...good, n: 2 }] },
    ],
  });
  assert.equal(parseProgress({ complete: false, unfinished: true, tests: [] })?.unfinished, true);
  assert.equal(parseProgress({ complete: false, unfinished: 'yes', tests: [] })?.unfinished, false);
  assert.equal(parseProgress({ complete: 'yes', tests: [] }), undefined);
  assert.equal(parseProgress({ complete: true }), undefined);
  assert.equal(parseProgress(null), undefined);

  assert.deepEqual(parseLiveEvent('run-updated', '{"complete":true}'), { event: 'run-updated', data: { complete: true, unfinished: false } });
  assert.deepEqual(parseLiveEvent('run-updated', '{"complete":false,"unfinished":true}'), { event: 'run-updated', data: { complete: false, unfinished: true } });
  assert.deepEqual(parseLiveEvent('run-updated', '{"complete":false,"unfinished":1}'), { event: 'run-updated', data: { complete: false, unfinished: false } });
  assert.deepEqual(parseLiveEvent('test-progress', '{"testId":"auth/signup[0]","attempt":2,"steps":3,"lastStatus":"failed","result":null}'), {
    event: 'test-progress', data: { testId: 'auth/signup[0]', attempt: 2, steps: 3, lastStatus: 'failed', result: null },
  });
  for (const [type, data] of [
    ['run-updated', '{"complete":1}'], ['run-updated', 'not json'], ['message', '{"complete":true}'],
    ['test-progress', '{"testId":"../x","attempt":1}'], ['test-progress', '{"testId":"a","attempt":0}'], ['test-progress', '{"testId":"a","attempt":12}'],
    ['test-progress', '[]'], ['test-progress', '{"attempt":1}'],
  ] as const) {
    assert.equal(parseLiveEvent(type, data), undefined, `${type} ${data}`);
  }
  assert.ok(isTestId('auth/signup[0]'));
  assert.ok(!isTestId('auth/../x') && !isTestId('') && !isTestId(1));
});

test('compareRuns puts runs in progress first; parseRunList keeps the flag only when it is true', () => {
  const base: RunListEntry = { id: 'old', suiteName: 's', startedAt: '2026-01-01T00:00:00Z', durationMs: 1, totals: { tests: 1, passed: 1, flaky: 0, failed: 0, errors: 0, skipped: 0, platformSkipped: 0 }, costUsd: null, budget: null };
  const runs: RunListEntry[] = [base, { ...base, id: 'stopped', startedAt: null, unfinished: true }, { ...base, id: 'new', startedAt: '2026-06-01T00:00:00Z' }, { ...base, id: 'live', startedAt: null, inProgress: true }];
  // An unfinished run is not live: it sorts like any run without a start time.
  assert.deepEqual(runs.sort(compareRuns).map((r) => r.id), ['live', 'new', 'old', 'stopped']);
  const parsed = parseRunList({ runs: [{ ...base, inProgress: true }, { ...base, id: 'b', inProgress: 'yes' }, { ...base, id: 'c', unfinished: true }, { ...base, id: 'd', unfinished: 1 }, { ...base, id: 'e', inProgress: true, unfinished: true }] });
  assert.equal(parsed[0]!.inProgress, true);
  assert.equal('inProgress' in parsed[1]!, false);
  assert.equal(parsed[2]!.unfinished, true);
  assert.equal('unfinished' in parsed[3]!, false);
  // Never both.
  assert.equal(parsed[4]!.inProgress, true);
  assert.equal('unfinished' in parsed[4]!, false);
});

test('the runner\'s rewritten events.jsonl (a value shown before its remember step, masked at finish) still builds the timeline (appolo-gqi.6)', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-report-masked-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = { file: 'tests/pair.yaml', flows: [] };
  const observe = (index: number, n: number, text: string): TestEvent => ({
    type: 'agent', index,
    event: { type: 'observe', hash: `h${n}`, observation: { screenshot: new Uint8Array([0x89, n]), hierarchy: [textView('pair_code', text)], foregroundApp: 'com.example', takenAt: n } },
  } as TestEvent);
  const end = (index: number, kind: string, text: string, message: string) => ({ index, kind, text, source, status: 'passed', message, usage: {}, meteredCostUsd: 0, actionsUsed: 0, durationMs: 10 });
  const steps = [end(0, 'action', 'Open the pairing screen', `the code ${REMEMBERED} is shown`), end(1, 'remember', 'remember code: text of id:pair_code', 'remembered code (6 characters) from "id:pair_code"')];
  const sink = jsonlSink(dir);
  for (const e of [
    { type: 'step-start', index: 0, kind: 'action', text: 'Open the pairing screen', source },
    observe(0, 1, 'Welcome'),
    observe(0, 2, REMEMBERED),
    { type: 'step-end', step: steps[0] },
    { type: 'step-start', index: 1, kind: 'remember', text: 'remember code: text of id:pair_code', source },
    { type: 'step-end', step: steps[1] },
  ]) sink.onEvent!(e as TestEvent);
  const result = { testId: 'pair', status: 'passed', message: '', steps, assertions: [], durationMs: 20 } as unknown as TestResult;
  await sink.finish(result, { redactMemory: (text) => text.replaceAll(REMEMBERED, '${memory.code}') });

  const raw = await readFile(path.join(dir, EVENTS_FILE), 'utf8');
  assert.ok(!raw.includes(REMEMBERED));
  const { records, badLines } = parseJsonl(raw);
  assert.equal(badLines, 0);
  const timeline = buildTimeline(records);
  assert.deepEqual(timeline.steps.map((s) => [s.kind, s.status]), [['action', 'passed'], ['remember', 'passed']]);
  assert.deepEqual(timeline.steps[0]!.shots, [{ file: 'screenshot-0001.png' }, { omitted: true }], 'the screen that showed the value is left out');
  assert.equal(timeline.steps[0]!.message, 'the code ${memory.code} is shown');
  assert.equal(timeline.result?.status, 'passed');
  assert.deepEqual((await readdir(dir)).sort(), [EVENTS_FILE, 'screenshot-0001.png']);
});
