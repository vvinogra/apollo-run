// The exit-code table in exit-codes.ts, row by row (openspec/specs/ci-reporting, "Exit codes").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EXIT_FAILED, EXIT_INFRA, EXIT_OK, exitCodeFor, testExitCode, type ExitTest, type RunProblemKind } from './exit-codes.js';

const passed: ExitTest = { status: 'passed' };

test('the constants are 0, 1 and 2', () => {
  assert.deepEqual([EXIT_OK, EXIT_FAILED, EXIT_INFRA], [0, 1, 2]);
});

const rows: [string, ExitTest, 0 | 1 | 2][] = [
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
  ['error, budget scope run', { status: 'error', reason: 'budget', budgetScope: 'run' }, 2],
  ['error, setup step failed', { status: 'error', reason: 'setup', steps: [{ status: 'passed' }, { status: 'failed' }] }, 1],
  ['error, setup assertion failed', { status: 'error', reason: 'setup', cause: 'assertion', steps: [{ status: 'failed' }] }, 1],
  ['error, setup step errored', { status: 'error', reason: 'setup', steps: [{ status: 'error' }] }, 2],
  ['error, setup step inconclusive', { status: 'error', reason: 'setup', steps: [{ status: 'inconclusive' }] }, 2],
  ['error, setup without steps', { status: 'error', reason: 'setup' }, 2],
  ['error, cancelled', { status: 'error', reason: 'cancelled' }, 2],
  ['error, infra', { status: 'error', reason: 'infra' }, 2],
  ['error, assertion could not be evaluated', { status: 'error', cause: 'assertion' }, 2],
  ['error, no reason', { status: 'error' }, 2],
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

test('table: not started because of the run cost limit is 2', () => {
  assert.equal(exitCodeFor({ tests: [passed], notStarted: [{ notStarted: 'budget' }] }), 2);
});

test('table: not started because the run was cancelled is 2', () => {
  assert.equal(exitCodeFor({ tests: [passed], notStarted: [{ notStarted: 'cancelled' }] }), 2);
});

test('table: a cancelled run is 2, even when every test that ran passed', () => {
  assert.equal(exitCodeFor({ tests: [passed], cancelled: true }), 2);
});

for (const kind of ['spec', 'config', 'no-device', 'device', 'sink', 'reports'] as RunProblemKind[]) {
  test(`table: a ${kind} problem is 2`, () => {
    assert.equal(exitCodeFor({ tests: [passed], problems: [{ kind, message: 'x' }] }), 2);
  });
}

test('table: a warning problem (a quarantined device) does not change the exit code; any other problem still makes it 2', () => {
  const warning = { kind: 'device' as const, message: 'device emu-1 is quarantined', testId: 'a', warning: true };
  assert.equal(exitCodeFor({ tests: [passed], problems: [warning] }), 0);
  assert.equal(exitCodeFor({ tests: [passed, { status: 'failed' }], problems: [warning] }), 1);
  assert.equal(exitCodeFor({ tests: [passed], problems: [warning, { kind: 'sink', message: 'x' }] }), 2);
});

test('table: an empty suite is 2', () => {
  assert.equal(exitCodeFor({ tests: [] }), 2);
  assert.equal(exitCodeFor({ tests: [], notStarted: [] }), 2);
});

test('a suite where only not-started tests exist is 2', () => {
  assert.equal(exitCodeFor({ tests: [], notStarted: [{ notStarted: 'budget' }] }), 2);
});

test('precedence: 2 wins over 1, 1 over 0, in any order', () => {
  const failed: ExitTest = { status: 'failed' };
  const infra: ExitTest = { status: 'error', reason: 'infra' };
  assert.equal(exitCodeFor({ tests: [failed, infra] }), 2);
  assert.equal(exitCodeFor({ tests: [infra, failed] }), 2);
  assert.equal(exitCodeFor({ tests: [passed, failed, passed] }), 1);
  assert.equal(exitCodeFor({ tests: [failed], problems: [{ kind: 'sink', message: 'x' }] }), 2);
});

test('one of ten tests fails: exit code is 1', () => {
  const tests: ExitTest[] = Array.from({ length: 10 }, (_, i) => (i === 6 ? { status: 'failed' } : passed));
  assert.equal(exitCodeFor({ tests }), 1);
});
