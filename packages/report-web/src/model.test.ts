import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runSummaryJson } from '@appolo/runner';
import { MAX_RETRIES } from '@appolo/spec';
import {
  MAX_ATTEMPTS,
  buildTimeline,
  compareRuns,
  defaultStep,
  describeAction,
  attemptDir,
  fileUrl,
  findReportedAttempt,
  formatDuration,
  parseJsonl,
  parseRoute,
  parseSummary,
  reportedResultStatus,
  runOutcome,
  testAttempts,
  testRoute,
  type Attempt,
  type RunListEntry,
} from './app/model.js';
import { HOSTILE, LOGIN_EVENTS, RUN } from './test-helpers.js';

test('parseSummary reads what runSummaryJson writes', () => {
  const s = parseSummary(JSON.parse(JSON.stringify(runSummaryJson(RUN))));
  assert.ok(s);
  assert.equal(s.suiteName, 'smoke');
  assert.equal(s.startedAt, '2026-12-13T10:00:00Z');
  assert.equal(s.durationMs, 65_000);
  assert.deepEqual(s.totals, { tests: 3, passed: 1, flaky: 1, failed: 1, errors: 0, skipped: 1 });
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
  assert.equal(parseSummary({ schemaVersion: 2, tests: [] }), undefined);
  assert.equal(parseSummary({ schemaVersion: 1 }), undefined);
  const s = parseSummary({ schemaVersion: 1, totals: { tests: -1, passed: 'x' }, tests: [{ id: 'a', status: 'weird', artifacts: ['x', 3], durationMs: 'NaN' }, { name: 'no id' }, 7] });
  assert.ok(s);
  assert.deepEqual(s.totals, { tests: 0, passed: 0, flaky: 0, failed: 0, errors: 0, skipped: 0 });
  assert.equal(s.tests.length, 1);
  assert.equal(s.tests[0]!.status, 'error');
  assert.deepEqual(s.tests[0]!.artifacts, ['x']);
  assert.equal(s.tests[0]!.durationMs, null);
});

test('runOutcome follows the exit code: failures, then errors, not started or empty', () => {
  const t = { tests: 2, passed: 2, flaky: 0, failed: 0, errors: 0, skipped: 0 };
  assert.equal(runOutcome(t), 'passed');
  assert.equal(runOutcome({ ...t, failed: 1, errors: 1 }), 'failed');
  assert.equal(runOutcome({ ...t, errors: 1 }), 'error');
  assert.equal(runOutcome({ ...t, skipped: 1 }), 'error');
  assert.equal(runOutcome({ ...t, tests: 0, passed: 0 }), 'error');
});

test('compareRuns: newest first, runs without a time last', () => {
  const r = (id: string, startedAt: string | null): RunListEntry => ({ id, startedAt, suiteName: id, durationMs: null, totals: { tests: 0, passed: 0, flaky: 0, failed: 0, errors: 0, skipped: 0 } });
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
  assert.deepEqual(open!.actions, ['tap (120, 640)']);
  assert.equal(open!.reasoning, 'The app shows a splash; tap Sign in');
  assert.equal(signIn!.status, 'failed');
  assert.equal(signIn!.message, `Screen says ${HOSTILE}`);
  assert.equal(signIn!.reasoning, HOSTILE);
  assert.deepEqual(signIn!.shots, [{ omitted: true }]);
  assert.deepEqual(signIn!.actions, ['input_text "***"', 'failed tap: no element']);
  assert.deepEqual(signIn!.assertions, [{ status: 'failed', text: '{"visible":"Welcome"}', message: 'not visible' }]);
  assert.deepEqual(t.result, { status: 'failed', message: `Screen says ${HOSTILE}`, durationMs: 42000 });
  assert.equal(defaultStep(t), 1);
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
