// The exit-code table in exit-codes.ts, row by row (openspec/specs/ci-reporting, "Exit codes").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EXIT_CONFIG, EXIT_FAILED, EXIT_INFRA, EXIT_OK, EXIT_STOPPED, exitCodeFor, outcomeFor, testExitCode, type ExitTest, type RunProblemKind } from './exit-codes.js';

const passed: ExitTest = { status: 'passed' };

test('the constants are 0 to 4, each with its outcome', () => {
  assert.deepEqual([EXIT_OK, EXIT_FAILED, EXIT_CONFIG, EXIT_INFRA, EXIT_STOPPED], [0, 1, 2, 3, 4]);
  assert.deepEqual([0, 1, 2, 3, 4].map((c) => outcomeFor(c as 0)), ['passed', 'failed', 'config_error', 'infra_error', 'stopped']);
});

const rows: [string, ExitTest, 0 | 1 | 3 | 4][] = [
  ['passed', passed, 0],
  ['passed, flaky', { status: 'passed', flaky: true }, 0],
  ['failed: step verdict', { status: 'failed', steps: [{ status: 'failed' }] }, 1],
  ['failed: assertion', { status: 'failed', cause: 'assertion' }, 1],
  ['failed, budget noted beside it (test)', { status: 'failed', reason: 'budget', budgetScope: 'test' }, 1],
  ['failed, budget noted beside it (run)', { status: 'failed', reason: 'budget', budgetScope: 'run' }, 1],
  ['failed, timeout noted beside it', { status: 'failed', reason: 'timeout' }, 1],
  ['error, timeout', { status: 'error', reason: 'timeout' }, 1],
  ['error, budget scope test', { status: 'error', reason: 'budget', budgetScope: 'test' }, 1],
  ['error, budget scope actions', { status: 'error', reason: 'budget', budgetScope: 'actions' }, 1],
  ['error, budget scope run', { status: 'error', reason: 'budget', budgetScope: 'run' }, 4],
  ['error, setup step failed', { status: 'error', reason: 'setup', steps: [{ status: 'passed' }, { status: 'failed' }] }, 1],
  ['error, setup assertion failed', { status: 'error', reason: 'setup', cause: 'assertion', steps: [{ status: 'failed' }] }, 1],
  ['error, setup step errored', { status: 'error', reason: 'setup', steps: [{ status: 'error' }] }, 3],
  ['error, setup step inconclusive', { status: 'error', reason: 'setup', steps: [{ status: 'inconclusive' }] }, 3],
  ['error, setup without steps', { status: 'error', reason: 'setup' }, 3],
  ['error, cancelled', { status: 'error', reason: 'cancelled' }, 4],
  ['error, infra', { status: 'error', reason: 'infra' }, 3],
  ['error, assertion could not be evaluated', { status: 'error', cause: 'assertion' }, 3],
  ['error, no reason', { status: 'error' }, 3],
];

for (const [name, t, code] of rows) {
  test(`table: ${name} is ${code}`, () => {
    assert.equal(testExitCode(t), code);
    assert.equal(exitCodeFor({ tests: [passed, t, passed] }), code);
  });
}

test('table: flaky with strict is 1', () => {
  const flaky: ExitTest = { status: 'passed', flaky: true };
  assert.equal(testExitCode(flaky, { strict: true }), 1);
  assert.equal(exitCodeFor({ tests: [passed, flaky] }, { strict: true }), 1);
  assert.equal(exitCodeFor({ tests: [passed, flaky] }, { strict: false }), 0);
  // strict changes nothing for a plain pass
  assert.equal(exitCodeFor({ tests: [passed, passed] }, { strict: true }), 0);
});

test('table: not started because of the run cost limit is 4', () => {
  assert.equal(exitCodeFor({ tests: [passed], notStarted: [{ notStarted: 'budget' }] }), 4);
});

test('table: not started because the run was cancelled is 4', () => {
  assert.equal(exitCodeFor({ tests: [passed], notStarted: [{ notStarted: 'cancelled' }] }), 4);
});

test('table: a cancelled run is 4, even when every test that ran passed', () => {
  assert.equal(exitCodeFor({ tests: [passed], cancelled: true }), 4);
});

for (const [kind, code] of [['spec', 2], ['config', 2], ['no-device', 3], ['device', 3], ['sink', 3], ['reports', 3], ['network', 3], ['retry', 3]] as [RunProblemKind, number][]) {
  test(`table: a ${kind} problem is ${code}`, () => {
    assert.equal(exitCodeFor({ tests: [passed], problems: [{ kind, message: 'x' }] }), code);
  });
}

test('table: a warning problem (a quarantined device) does not change the exit code; any other problem still counts', () => {
  const warning = { kind: 'device' as const, message: 'device emu-1 is quarantined', testId: 'a', warning: true };
  assert.equal(exitCodeFor({ tests: [passed], problems: [warning] }), 0);
  assert.equal(exitCodeFor({ tests: [passed, { status: 'failed' }], problems: [warning] }), 1);
  assert.equal(exitCodeFor({ tests: [passed], problems: [warning, { kind: 'sink', message: 'x' }] }), 3);
});

test('table: an empty suite is 2', () => {
  assert.equal(exitCodeFor({ tests: [] }), 2);
  assert.equal(exitCodeFor({ tests: [], notStarted: [] }), 2);
});

test('a suite where only not-started tests exist is 4', () => {
  assert.equal(exitCodeFor({ tests: [], notStarted: [{ notStarted: 'budget' }] }), 4);
});

test('precedence: config 2 over stopped 4 over infra 3 over failed 1 over passed 0, in any order', () => {
  const failed: ExitTest = { status: 'failed' };
  const infra: ExitTest = { status: 'error', reason: 'infra' };
  const stopped: ExitTest = { status: 'error', reason: 'cancelled' };
  assert.equal(exitCodeFor({ tests: [failed, infra] }), 3);
  assert.equal(exitCodeFor({ tests: [infra, failed] }), 3);
  assert.equal(exitCodeFor({ tests: [infra, stopped, failed] }), 4);
  assert.equal(exitCodeFor({ tests: [passed, failed, passed] }), 1);
  assert.equal(exitCodeFor({ tests: [failed], problems: [{ kind: 'sink', message: 'x' }] }), 3);
  assert.equal(exitCodeFor({ tests: [stopped], problems: [{ kind: 'config', message: 'x' }] }), 2);
});

test('one of ten tests fails: exit code is 1', () => {
  const tests: ExitTest[] = Array.from({ length: 10 }, (_, i) => (i === 6 ? { status: 'failed' } : passed));
  assert.equal(exitCodeFor({ tests }), 1);
});
