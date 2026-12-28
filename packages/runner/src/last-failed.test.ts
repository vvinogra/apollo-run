// `--last-failed` reads the previous run's summary.json (openspec/specs/ci-reporting, "Rerun the
// tests that did not pass"): which tests count as not passed, and what each unusable summary says.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ERROR_CODES } from './error-codes.js';
import { LastFailedError, didNotPass, readLastFailed } from './last-failed.js';
import { runSummaryJson, type ReportTest } from './reports.js';
import type { TestResult } from './run-test.js';

const zero = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
function result(over: Partial<TestResult> & Partial<ReportTest> = {}): TestResult & ReportTest {
  return {
    testId: 'login', status: 'passed', message: 'all steps passed', steps: [], assertions: [], usage: zero,
    meteredCostUsd: 0.12, costByRole: {}, actionsUsed: 3, durationMs: 1234, deviceSettled: true, ...over,
  };
}

async function artifacts(t: { after(fn: () => Promise<void>): void }, summary?: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-last-failed-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const out = path.join(dir, 'artifacts');
  await mkdir(out);
  if (summary !== undefined) await writeFile(path.join(out, 'summary.json'), summary);
  return out;
}

/** A summary as a run writes it: one test of every status, and every reason a test did not run. */
const PREVIOUS = runSummaryJson({
  suiteName: 'apollo',
  startedAt: Date.UTC(2026, 11, 20, 9, 30),
  durationMs: 5000,
  exitCode: 1,
  filePathPrefix: '.apollo/tests',
  tests: [
    result({ testId: 'ok', file: 'ok.yaml' }),
    result({ testId: 'shaky', file: 'shaky.yaml', flaky: true, attempts: 2, flakyFailures: ['once'] }),
    result({ testId: 'broken', file: 'broken.yaml', status: 'failed', message: 'error banner shown' }),
    result({ testId: 'rows[1]', file: 'rows.yaml', params: { n: '1' }, status: 'error', reason: 'infra', message: 'not run: no device' }),
  ],
  notStarted: [
    { testId: 'over-budget', notStarted: 'budget', file: 'later.yaml' },
    { testId: 'cancelled', notStarted: 'cancelled' },
    { testId: 'aborted', notStarted: 'aborted' },
  ],
  skipped: [{ testId: 'face-id', reason: 'test runs on ios only; the device is android', file: 'face-id.yaml' }],
});

test('what did not pass: failed and error; flaky only when strict; skipped for anything but the platform', () => {
  assert.equal(didNotPass({ status: 'passed' }, false), false);
  assert.equal(didNotPass({ status: 'passed' }, true), false);
  assert.equal(didNotPass({ status: 'failed', type: 'step' }, false), true);
  assert.equal(didNotPass({ status: 'error', type: 'infra' }, false), true);
  assert.equal(didNotPass({ status: 'flaky' }, false), false, 'a flaky test passed');
  assert.equal(didNotPass({ status: 'flaky' }, true), true, 'and fails a strict run');
  for (const type of ['not-finished', 'budget', 'cancelled', 'aborted', null, undefined]) {
    assert.equal(didNotPass({ status: 'skipped', type }, false), true, String(type));
  }
  assert.equal(didNotPass({ status: 'skipped', type: 'platform' }, false), false, 'skipped for its platform is not a failure');
  assert.equal(didNotPass({ status: 'skipped', type: 'platform' }, true), false);
});

test('the tests of the previous run that did not pass, in its order, with their files', async (t) => {
  const dir = await artifacts(t, JSON.stringify(PREVIOUS));
  const last = await readLastFailed(dir);
  assert.deepEqual(last.tests, [
    { id: 'broken', file: '.apollo/tests/broken.yaml', status: 'failed', type: 'step' },
    { id: 'rows[1]', file: '.apollo/tests/rows.yaml', status: 'error', type: 'infra', params: { n: '1' } },
    { id: 'over-budget', file: '.apollo/tests/later.yaml', status: 'skipped', type: 'budget' },
    { id: 'cancelled', file: null, status: 'skipped', type: 'cancelled' },
    { id: 'aborted', file: null, status: 'skipped', type: 'aborted' },
  ]);
  assert.deepEqual([last.total, last.unfinished, last.from], [8, false, path.join(dir, 'summary.json')]);
  // --strict: the flaky test fails a strict run, so it is run again too.
  const strict = await readLastFailed(dir, { strict: true, shown: 'artifacts/summary.json' });
  assert.deepEqual(strict.tests.map((x) => x.id), ['shaky', 'broken', 'rows[1]', 'over-budget', 'cancelled', 'aborted']);
  assert.equal(strict.from, 'artifacts/summary.json');
  assert.deepEqual(await readdir(dir), ['summary.json'], 'reading writes nothing');
});

test('what a narrowed rerun did not rerun (notRerun) is read with its own tests, by the same rule', async (t) => {
  const summary = runSummaryJson({
    suiteName: 'apollo', startedAt: Date.UTC(2026, 11, 20, 9, 30), durationMs: 5000,
    tests: [result({ testId: 'one', status: 'failed', message: 'no' })],
    skipped: [{ testId: 'two', reason: 'test runs on ios only; the device is android' }],
    notRerun: [
      { id: 'two', file: 'two.yaml', status: 'failed', type: 'step' },
      { id: 'three[1]', file: 'three.yaml', status: 'error', type: 'infra', params: { n: '1' } },
      { id: 'shaky', file: 'shaky.yaml', status: 'flaky', type: null },
    ],
  });
  const dir = await artifacts(t, JSON.stringify(summary));
  const last = await readLastFailed(dir);
  assert.deepEqual(last.tests.map((x) => x.id), ['one', 'two', 'three[1]']);
  assert.deepEqual(last.rows, [{ id: 'three[1]', params: { n: '1' } }]);
  assert.equal(last.total, 2, 'the run itself listed two tests');
  assert.deepEqual((await readLastFailed(dir, { strict: true })).tests.map((x) => x.id), ['one', 'two', 'three[1]', 'shaky']);
  await assert.rejects(readLastFailed(await artifacts(t, JSON.stringify({ ...summary, notRerun: [{ id: 'x' }] }))), /notRerun\[0\] has no id or status/);
});

test('a killed run: its failed tests and the ones it never finished', async (t) => {
  const killed = runSummaryJson({
    suiteName: 'apollo', startedAt: Date.UTC(2026, 11, 20, 9, 30), durationMs: 5000, state: 'running',
    tests: [result({ testId: 'one' }), result({ testId: 'two', status: 'failed', message: 'no' })],
    notFinished: [{ testId: 'three', running: true }, { testId: 'four', running: false }, { testId: 'five', running: false }],
  });
  const last = await readLastFailed(await artifacts(t, JSON.stringify(killed)));
  assert.deepEqual(last.tests.map((x) => [x.id, x.status, x.type]), [
    ['two', 'failed', 'step'], ['three', 'skipped', 'not-finished'], ['four', 'skipped', 'not-finished'], ['five', 'skipped', 'not-finished'],
  ]);
  assert.deepEqual([last.total, last.unfinished], [5, true]);
});

test('every test passed: an empty list, not an error', async (t) => {
  const passed = runSummaryJson({
    suiteName: 'apollo', startedAt: 0, durationMs: 1, exitCode: 0,
    tests: [result({ testId: 'a' }), result({ testId: 'b', flaky: true, attempts: 2, flakyFailures: ['once'] })],
    skipped: [{ testId: 'ios-only', reason: 'test runs on ios only' }],
  });
  const dir = await artifacts(t, JSON.stringify(passed));
  assert.deepEqual((await readLastFailed(dir)).tests, []);
  assert.equal((await readLastFailed(dir)).total, 3);
  assert.deepEqual((await readLastFailed(dir, { strict: true })).tests.map((x) => x.id), ['b']);
});

test('a summary that cannot be used is a LastFailedError that names the file, with a hint that says what to do', async (t) => {
  const shown = 'artifacts/summary.json';
  const AGAIN = 'Run the tests once without --last-failed to write a new one.';
  // What is wrong, and the hint: undefined is the hint of the code (no_previous_run).
  const cases: [string, string | undefined, RegExp, string | undefined][] = [
    ['no file', undefined, /^--last-failed needs the previous run's summary, and there is no artifacts\/summary\.json$/, undefined],
    ['not JSON', '{"schemaVersion": 2, "tests": [', /^--last-failed cannot use artifacts\/summary\.json: it is not valid JSON$/, AGAIN],
    ['an empty file', '', /it is not valid JSON$/, AGAIN],
    ['not an object', '[1, 2]', /^--last-failed cannot use artifacts\/summary\.json: it is not a run summary$/, AGAIN],
    ['null', 'null', /it is not a run summary$/, AGAIN],
    ['another schemaVersion', JSON.stringify({ ...PREVIOUS, schemaVersion: 1 }), /^--last-failed cannot use artifacts\/summary\.json: it has schemaVersion 1 and this apollo-run reads schemaVersion 2 \(another version wrote it\)$/, AGAIN],
    ['a later schemaVersion', JSON.stringify({ ...PREVIOUS, schemaVersion: 3 }), /it has schemaVersion 3 and this apollo-run reads schemaVersion 2/, AGAIN],
    ['no schemaVersion', JSON.stringify({ tests: [] }), /it has no schemaVersion and this apollo-run reads schemaVersion 2/, AGAIN],
    ['no tests', JSON.stringify({ schemaVersion: 2 }), /it has no list of tests$/, AGAIN],
    ['a test without an id', JSON.stringify({ schemaVersion: 2, tests: [{ id: 'a', status: 'passed' }, { status: 'failed' }] }), /tests\[1\] has no id or status$/, AGAIN],
    ['a test that is not an object', JSON.stringify({ schemaVersion: 2, tests: [null] }), /tests\[0\] has no id or status$/, AGAIN],
  ];
  for (const [what, text, expected, hint] of cases) {
    const dir = await artifacts(t, text);
    const before = await readdir(dir);
    await assert.rejects(readLastFailed(dir, { shown }), (err: unknown) => {
      assert.ok(err instanceof LastFailedError, what);
      assert.match(err.message, expected, what);
      assert.doesNotMatch(err.message, /\n/, 'one line');
      assert.equal(err.hint, hint, `${what}: the hint`);
      return true;
    });
    assert.deepEqual(await readdir(dir), before, `${what}: nothing is written`);
  }
  // The code's own hint says what to do when there is no summary at all.
  assert.match(ERROR_CODES.no_previous_run.hint, /^Run the tests once without --last-failed, or give the previous run's directory with --artifacts\.$/);
  // A directory where the file should be: said as it is, not as "no summary".
  const dir = await artifacts(t);
  await mkdir(path.join(dir, 'summary.json'));
  await assert.rejects(readLastFailed(dir, { shown }), /^LastFailedError: --last-failed cannot read artifacts\/summary\.json: /);
});

test('a summary with fields added later is still read: only id, status, type and file are needed', async (t) => {
  const later = { schemaVersion: 2, state: 'done', addedLater: true, tests: [{ id: 'a', status: 'failed', type: 'new-type', somethingNew: 1 }, { id: 'b', status: 'passed' }, { id: 'c', status: 'not-a-status-yet' }] };
  const last = await readLastFailed(await artifacts(t, JSON.stringify(later)));
  assert.deepEqual(last.tests, [{ id: 'a', file: null, status: 'failed', type: 'new-type' }]);
});
