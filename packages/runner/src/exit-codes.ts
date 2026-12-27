import type { NotStartedTest } from './budget-report.js';
import type { ErrorCode } from './error-codes.js';
import type { TestResult } from './run-test.js';

/**
 * CI exit codes for a run (openspec/specs/ci-reporting, "Exit codes"): 0 when every test passed,
 * 1 when a test failed, 2 on a usage or config problem (fix the command or the files), 3 on an
 * infrastructure problem (a device, driver, install, sink or model provider: a retry may help),
 * 4 when the run was stopped (its run-wide cost limit, or a cancel). When several apply the most
 * severe wins, in the order 2, 4, 3, 1, 0: a run that could not be configured says so first, a
 * stopped run is incomplete whatever else happened, and an infrastructure problem hides a test
 * failure, since CI must see that the run is incomplete.
 *
 * | Outcome                                                              | Exit |
 * | -------------------------------------------------------------------- | ---- |
 * | passed                                                               | 0    |
 * | passed, flaky (failed, then passed on a retry)                       | 0    |
 * | passed, flaky, with `strict`                                         | 1    |
 * | failed: step verdict, stuck, verifier, max-actions, assertion        | 1    |
 * | failed, with a budget stop noted beside the verdict (any scope)      | 1    |
 * | error, reason `timeout` (the test's own time limit)                  | 1    |
 * | error, reason `budget`, scope `test` or `actions`                    | 1    |
 * | error, reason `setup`, the setup step that stopped it `failed`       | 1    |
 * | a run problem of kind `spec` or `config`                             | 2    |
 * | no tests at all (empty selection)                                    | 2    |
 * | error, reason `setup`, that step errored or was inconclusive         | 3    |
 * | error, reason `infra` (no device, sink or budget config failed)      | 3    |
 * | error, cause `assertion`, no reason (could not be evaluated)         | 3    |
 * | error, no reason (inconclusive step, driver/model error, unexpected) | 3    |
 * | a run problem: no-device, device, release, sink, reports, network, retry | 3 |
 * | error, reason `budget`, scope `run` (stopped by the run's limit)     | 4    |
 * | error, reason `cancelled`                                            | 4    |
 * | not started: run cost limit reached, or run cancelled                | 4    |
 * | run cancelled                                                        | 4    |
 * | skipped for its platform: excluded by the run's, or no usable device | none |
 *
 * A test skipped for its platform never ran and is not counted (runSuite does not pass it here); a
 * run whose every test was skipped has a run problem that says why: `no-device` (3) when no usable
 * device of their platform is connected, `spec` (2) when the run's platform excludes them.
 *
 * Why:
 * - A timeout or a test-level budget stop is 1: the test did not pass within the limits it
 *   declared, which is a result about the test or the app, not about the machinery. A stop by
 *   the run-wide cost limit (scope `run`) says nothing about that test, so it is 4, like the
 *   tests the run limit kept from starting.
 * - Setup steps are the test's own steps: a setup step with a `failed` verdict (or a failed
 *   assert) is 1, like any other failed step; one that errored is 3, like any other error.
 * - An assertion that could not be evaluated (bad selector, no reading from the driver) never
 *   compared anything with the app: 3. One that ran and did not hold is `failed`: 1.
 * - Teardown never changes a test's verdict, so it never changes the exit code.
 */

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
/** A usage or config problem: the command, the test files or the config are wrong. */
export const EXIT_CONFIG = 2;
/** A device, driver, install, sink or provider problem: the run is incomplete; a retry may help. */
export const EXIT_INFRA = 3;
/** The run was stopped: its run-wide cost limit, or a cancel. */
export const EXIT_STOPPED = 4;

export type ExitCode = typeof EXIT_OK | typeof EXIT_FAILED | typeof EXIT_CONFIG | typeof EXIT_INFRA | typeof EXIT_STOPPED;

/** A run's outcome by its exit code, as summary.json and the MCP server's get_run name it. */
export type RunOutcome = 'passed' | 'failed' | 'config_error' | 'infra_error' | 'stopped';

const OUTCOMES: Record<ExitCode, RunOutcome> = {
  [EXIT_OK]: 'passed',
  [EXIT_FAILED]: 'failed',
  [EXIT_CONFIG]: 'config_error',
  [EXIT_INFRA]: 'infra_error',
  [EXIT_STOPPED]: 'stopped',
};

/** The outcome an exit code stands for. */
export function outcomeFor(code: ExitCode): RunOutcome {
  return OUTCOMES[code];
}

/** Severity, highest first wins: 2, then 4, then 3, then 1, then 0. */
const SEVERITY: Record<ExitCode, number> = { [EXIT_OK]: 0, [EXIT_FAILED]: 1, [EXIT_INFRA]: 2, [EXIT_STOPPED]: 3, [EXIT_CONFIG]: 4 };

/** The more severe of two exit codes. */
export function worseExit(a: ExitCode, b: ExitCode): ExitCode {
  return SEVERITY[b] > SEVERITY[a] ? b : a;
}

/** What exitCodeFor reads of a test result. A TestResult (with `flaky` once retries exist) fits. */
export interface ExitTest {
  status: TestResult['status'];
  reason?: TestResult['reason'];
  budgetScope?: TestResult['budgetScope'];
  cause?: TestResult['cause'];
  /** Failed, then passed on a retry. Only read when `status` is `passed`. */
  flaky?: boolean;
  /** Only the last step's `status` is read, for reason `setup`: the step that stopped the test. */
  steps?: readonly { status: string }[];
}

/** A run-level problem that is not one test's result: `spec` and `config` are exit 2, the others 3, unless it is a `warning`. */
export type RunProblemKind =
  /** The test files or suite could not be loaded or compiled (SpecError), or they leave no test to run. */
  | 'spec'
  /** Invalid run configuration (BudgetConfigError, bad flags). */
  | 'config'
  /** No device matched, or the pool could not be reached; or every test is for a platform with no usable device. */
  | 'no-device'
  /** Releasing, resetting or preparing a device (DeviceSetupError, such as an app install) failed. */
  | 'device'
  /** An artifact sink's `finish` failed (SinkError). */
  | 'sink'
  /** The JUnit or summary files could not be written. */
  | 'reports'
  /** A test's network capture is incomplete or missing (`TestResult.network.problem`). */
  | 'network'
  /** A retry of a failed test ended in an error that is not a test failure (exit 3 or 4); the failed result stands. */
  | 'retry'
  /** A test's teardown did not pass; its result stands. Always a warning. */
  | 'teardown';

export interface RunProblem {
  kind: RunProblemKind;
  message: string;
  /** The test it happened in, when there was one. */
  testId?: string;
  /**
   * The run recovered from it (a device whose reset failed was set aside, and later tests use the
   * others): reported like any problem (stderr, summary.json, JUnit) but it does not change the exit code.
   */
  warning?: boolean;
  /** The exit code it stands for, when not its kind's (a retry stopped by the run cost limit: 4). */
  exitCode?: ExitCode;
  /**
   * Its code in the catalogue (error-codes.ts): finer than `kind`, and what `apollo-run run --json`
   * reports. The runner sets it on every problem it makes; `problemCode` gives a problem without
   * one its kind's general code. The reports (summary.json, JUnit) carry `kind` only.
   */
  code?: ErrorCode;
  /** What to do about it, when this problem knows better than its code's own hint. */
  hint?: string;
}

/** The code of a problem that carries none: its kind's general one. */
const KIND_CODES: Record<RunProblemKind, ErrorCode> = {
  spec: 'test_invalid',
  config: 'settings_invalid',
  'no-device': 'no_usable_device',
  device: 'device_release_failed',
  sink: 'artifacts_write_failed',
  reports: 'reports_write_failed',
  network: 'network_capture_incomplete',
  retry: 'retry_incomplete',
  teardown: 'teardown_failed',
};

/** A problem's code: its own, else its kind's general one (a quarantine warning: `device_quarantined`). */
export function problemCode(p: Pick<RunProblem, 'kind' | 'code' | 'warning'>): ErrorCode {
  if (p.code) return p.code;
  return p.kind === 'device' && p.warning ? 'device_quarantined' : KIND_CODES[p.kind];
}

export interface ExitRun {
  tests: readonly ExitTest[];
  notStarted?: readonly Pick<NotStartedTest, 'notStarted'>[];
  /** The run was cancelled (its signal aborted). */
  cancelled?: boolean;
  problems?: readonly RunProblem[];
}

export interface ExitOptions {
  /** `--strict`: a flaky test counts as failed. */
  strict?: boolean;
}

/** The exit code a run problem stands for (when it is not a warning). */
export function problemExitCode(kind: RunProblemKind): ExitCode {
  return kind === 'spec' || kind === 'config' ? EXIT_CONFIG : EXIT_INFRA;
}

/** The exit code for one test's result; see the table at the top of this file. */
export function testExitCode(t: ExitTest, options: ExitOptions = {}): ExitCode {
  if (t.status === 'passed') return t.flaky && options.strict ? EXIT_FAILED : EXIT_OK;
  if (t.status === 'failed') return EXIT_FAILED;
  switch (t.reason) {
    case 'timeout':
      return EXIT_FAILED;
    case 'budget':
      return t.budgetScope === 'run' ? EXIT_STOPPED : EXIT_FAILED;
    case 'setup':
      return t.steps?.at(-1)?.status === 'failed' ? EXIT_FAILED : EXIT_INFRA;
    case 'cancelled':
      return EXIT_STOPPED;
    default:
      // infra, an assertion that could not be evaluated, any other error.
      return EXIT_INFRA;
  }
}

/** The process exit code for a run, per the table at the top of this file. Pure. */
export function exitCodeFor(run: ExitRun, options: ExitOptions = {}): ExitCode {
  let code: ExitCode = EXIT_OK;
  for (const p of run.problems ?? []) if (!p.warning) code = worseExit(code, p.exitCode ?? problemExitCode(p.kind));
  if (run.cancelled || (run.notStarted ?? []).length) code = worseExit(code, EXIT_STOPPED);
  if (run.tests.length === 0 && code === EXIT_OK) return EXIT_CONFIG;
  for (const t of run.tests) code = worseExit(code, testExitCode(t, options));
  return code;
}
