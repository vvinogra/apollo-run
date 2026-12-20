/* eslint-disable no-control-regex -- these tests look for terminal escape sequences */
// The progress lines of a run (openspec/specs/ci-reporting, "Progress on stderr"): what each line
// says, that each stands on its own, and that nothing from a test file, a device or the app can
// write to the terminal through one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CompiledTest } from '@apollo-run/spec';
import {
  MAX_PROGRESS_MESSAGE,
  attemptStartedLine,
  oneLine,
  progressReporter,
  runStartedLine,
  testFinishedLine,
  type AttemptStarted,
  type ProgressOutput,
  type TestFinished,
} from './progress.js';

const source = { file: 'tests/t.yaml', flows: [] };
function compiled(id: string): CompiledTest {
  return {
    id, name: id, file: `tests/${id}.yaml`, relativePath: `${id}.yaml`, tags: [], retries: 0,
    setup: [], steps: [{ kind: 'action', text: 'Tap Next', source }], expected_state: [], teardown: [], secrets: [],
  };
}

const at = (id: string, position: number, total = 12) => ({ test: compiled(id), position, total });
const started = (over: Partial<AttemptStarted> = {}): AttemptStarted => ({ ...at('auth/login', 3), attempt: 1, maxAttempts: 1, device: 'emulator-5554 (android)', ...over });
const finished = (over: Partial<TestFinished> = {}): TestFinished => ({
  ...at('auth/login', 3), status: 'passed', type: null, message: 'all steps passed', durationMs: 42_000, costUsd: 0.0123, attempts: 1, device: 'emulator-5554 (android)', ...over,
});

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

test('the run-start line says how many tests, and how many at once when shards run', () => {
  assert.equal(runStartedLine({ total: 12, shards: 1 }), 'running 12 tests');
  assert.equal(runStartedLine({ total: 12, shards: 2 }), 'running 12 tests, up to 2 at once');
  assert.equal(runStartedLine({ total: 1, shards: 4 }), 'running 1 test', 'one test never runs two at once');
  assert.equal(runStartedLine({ total: 3, shards: 8 }), 'running 3 tests, up to 3 at once');
});

test('a passing test: a start line with its device, a finish line with status, time, cost and device', () => {
  assert.equal(attemptStartedLine(started()), '[3/12] auth/login: started on emulator-5554 (android)');
  assert.equal(testFinishedLine(finished()), '[3/12] auth/login: passed in 42s, $0.01 on emulator-5554 (android)');
});

test('a retry says which one, on which device, and how the attempt before it ended; the finish says flaky', () => {
  const retry = started({ attempt: 2, maxAttempts: 3, previous: { status: 'failed', message: 'no Sign in button', durationMs: 40_000 } });
  assert.equal(attemptStartedLine(retry), '[3/12] auth/login: retry 1 of 2 on emulator-5554 (android); attempt 1 failed after 40s: no Sign in button');
  const afterError = started({ attempt: 3, maxAttempts: 3, previous: { status: 'error', message: 'time limit 60s reached', durationMs: 60_000 } });
  assert.equal(attemptStartedLine(afterError), '[3/12] auth/login: retry 2 of 2 on emulator-5554 (android); attempt 2 ended in an error after 1m: time limit 60s reached');
  assert.equal(
    testFinishedLine(finished({ status: 'flaky', attempts: 2, durationMs: 85_000, costUsd: 0.03 })),
    '[3/12] auth/login: flaky (passed on attempt 2) in 1m25s, $0.03 on emulator-5554 (android)',
  );
});

test('a failure and an error carry what decided them and the message; a test that got no device has no time or cost', () => {
  assert.equal(
    testFinishedLine(finished({ ...at('cart/add', 4), status: 'failed', type: 'assertion', message: 'expected "2 items", got "1 item"', durationMs: 12_000, costUsd: 0.01, device: 'emulator-5556 (android)' })),
    '[4/12] cart/add: failed (assertion) in 12s, $0.01 on emulator-5556 (android): expected "2 items", got "1 item"',
  );
  assert.equal(
    testFinishedLine(finished({ status: 'failed', type: 'step', message: 'error banner shown', attempts: 3 })),
    '[3/12] auth/login: failed (step, 3 attempts) in 42s, $0.01 on emulator-5554 (android): error banner shown',
  );
  const { device: _none, ...noDevice } = finished({ ...at('cart/pay', 5), status: 'error', type: 'infra', message: 'not run: no device: none connected', durationMs: 0, costUsd: 0 });
  assert.equal(testFinishedLine(noDevice), '[5/12] cart/pay: error (infra): not run: no device: none connected');
});

test('a test the run did not start has one line: skipped, and why', () => {
  const { device: _none, ...notStarted } = finished({ ...at('cart/empty', 6), status: 'skipped', type: 'cancelled', message: 'not started: the run was cancelled', durationMs: null, costUsd: null, attempts: null });
  assert.equal(testFinishedLine(notStarted), '[6/12] cart/empty: skipped (cancelled): not started: the run was cancelled');
});

test('every line is one line with no control character, whatever the id, the device and the message hold', () => {
  const hostile = 'line one\nline two\r\u001b[2K\u001b[31mred\u001b[0m \u0007bell\ttab \u009b1A';
  const lines = [
    attemptStartedLine(started({ ...at(`auth/${hostile}`, 1), device: `dev\u001b]0;title\u0007ice (android)` })),
    attemptStartedLine(started({ attempt: 2, maxAttempts: 2, previous: { status: 'failed', message: hostile, durationMs: 5 } })),
    testFinishedLine(finished({ status: 'failed', type: 'step', message: hostile, device: `emu\nlator (android)` })),
    testFinishedLine(finished({ status: 'error', type: 'infra', message: hostile }), true),
  ];
  for (const line of lines.slice(0, 3)) {
    assert.doesNotMatch(line, CONTROL, JSON.stringify(line));
    assert.doesNotMatch(line, /\[2K|\[31m|\]0;title/, 'no escape sequence survives, with or without its ESC');
  }
  // With colour, the only escape sequences are the two around the status word.
  assert.equal(lines[3]!.replace('\u001b[31merror\u001b[0m', 'error').match(CONTROL), null);
  assert.match(lines[2]!, /: line one line two/);
  // A long message is cut, so a line stays a line a terminal can show.
  const long = testFinishedLine(finished({ status: 'failed', type: 'step', message: 'x'.repeat(5000) }));
  assert.ok(long.length < 400, String(long.length));
  assert.ok(long.endsWith('…'));
  assert.equal(oneLine('x'.repeat(5000), MAX_PROGRESS_MESSAGE).length, MAX_PROGRESS_MESSAGE);
});

test('no colour unless asked: plain status words, and with colour only the status word is wrapped', () => {
  for (const status of ['passed', 'flaky', 'failed', 'error', 'skipped'] as const) {
    const plain = testFinishedLine(finished({ status, type: null }));
    assert.doesNotMatch(plain, CONTROL, status);
    assert.match(plain, new RegExp(`^\\[3/12\\] auth/login: ${status}\\b`));
    const coloured = testFinishedLine(finished({ status, type: null }), true);
    const code = { passed: '32', flaky: '33', failed: '31', error: '31', skipped: '2' }[status];
    assert.ok(coloured.startsWith(`[3/12] auth/login: \u001b[${code}m${status}\u001b[0m`), coloured);
    assert.equal(coloured.replace(`\u001b[${code}m${status}\u001b[0m`, status), plain);
  }
});

/** A ProgressOutput that records what it got. */
function recorder(over: Partial<ProgressOutput> = {}): { out: ProgressOutput; lines: string[]; statuses: (string | undefined)[] } {
  const lines: string[] = [];
  const statuses: (string | undefined)[] = [];
  return { lines, statuses, out: { line: (text) => { lines.push(text); }, status: (text) => { statuses.push(text); }, ...over } };
}

test('the reporter writes the lines as runSuite reports them, each through the scrubber', () => {
  const { out, lines } = recorder();
  const scrub = (text: string): string => text.replaceAll('hunter2', '[secret]');
  const reporter = progressReporter(out, scrub);
  reporter.runStarted({ total: 2, shards: 1 });
  reporter.attemptStarted(started({ ...at('a', 1, 2) }));
  reporter.testFinished(finished({ ...at('a', 1, 2), status: 'failed', type: 'step', message: 'the field shows hunter2' }));
  reporter.testFinished(finished({ ...at('b', 2, 2) }));
  assert.deepEqual(lines, [
    'running 2 tests',
    '[1/2] a: started on emulator-5554 (android)',
    '[1/2] a: failed (step) in 42s, $0.01 on emulator-5554 (android): the field shows [secret]',
    '[2/2] b: passed in 42s, $0.01 on emulator-5554 (android)',
  ]);
  assert.ok(lines.every((l) => !l.includes('\u001b')), 'no colour unless the output asks for it');
  const coloured = recorder({ color: true });
  progressReporter(coloured.out).testFinished(finished());
  assert.match(coloured.lines[0]!, /\u001b\[32mpassed\u001b\[0m/);
});

test('the status line names the step each running test is on, and goes away when none runs', () => {
  const { out, lines, statuses } = recorder();
  const reporter = progressReporter(out, (text) => text.replaceAll('hunter2', '[secret]'));
  const a = compiled('a');
  const b = compiled('b');
  reporter.stepStarted(a, 0, 'ignored: the test has not started');
  reporter.attemptStarted(started({ test: a, position: 1, total: 2 }));
  reporter.stepStarted(a, 0, 'Open the app');
  reporter.attemptStarted(started({ test: b, position: 2, total: 2, attempt: 2, maxAttempts: 2 }));
  reporter.stepStarted(b, 2, 'Type hunter2\ninto the \u001b[31mfield');
  reporter.testFinished(finished({ test: a, position: 1, total: 2 }));
  reporter.testFinished(finished({ test: b, position: 2, total: 2 }));
  assert.deepEqual(statuses, [
    'a',
    'a step 1: Open the app',
    'a step 1: Open the app | b (attempt 2)',
    'a step 1: Open the app | b step 3: Type [secret] into the field',
    'b step 3: Type [secret] into the field',
    undefined,
  ]);
  for (const s of statuses) if (s !== undefined) assert.doesNotMatch(s, CONTROL);
  assert.equal(lines.length, 4, 'two start lines and two finish lines');

  // Without a status sink (not a terminal) a step costs nothing and writes nothing.
  const plain: string[] = [];
  const quiet = progressReporter({ line: (text) => { plain.push(text); } });
  quiet.attemptStarted(started({ test: a }));
  quiet.stepStarted(a, 0, 'Open the app');
  assert.deepEqual(plain, ['[3/12] a: started on emulator-5554 (android)']);
});
