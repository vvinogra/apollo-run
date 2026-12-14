import type { NotStartedTest } from './budget-report.js';
import type { TestResult } from './run-test.js';

/**
 * CI exit codes for a run (openspec/specs/ci-reporting, "Exit codes"): 0 when every test
 * passed, 1 when a test failed, 2 on a config or infrastructure problem. When several apply the
 * highest wins (2 over 1 over 0): a run with an infrastructure problem is incomplete, so CI must
 * see that even if a test also failed.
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
 * | error, reason `budget`, scope `run` (stopped by the run's limit)     | 2    |
 * | error, reason `setup`, the setup step that stopped it `failed`       | 1    |
 * | error, reason `setup`, that step errored or was inconclusive         | 2    |
 * | error, reason `cancelled`                                            | 2    |
 * | error, reason `infra` (no device, sink or budget config failed)      | 2    |
 * | error, cause `assertion`, no reason (could not be evaluated)         | 2    |
 * | error, no reason (inconclusive step, driver/model error, unexpected) | 2    |
 * | not started: run cost limit reached (`budget`)                       | 2    |
 * | not started: run cancelled                                           | 2    |
 * | run cancelled                                                        | 2    |
 * | a run problem: spec, config, device, release, sink, reports, retry  | 2    |
 * | no tests at all (empty suite)                                        | 2    |
 * | skipped for its platform: excluded by the run's, or no usable device | none |
 *
 * A test skipped for its platform (its `platforms:` exclude the run's, or a run with no platform
 * has no usable device of it) never ran and is not counted (runSuite does not pass it here); a run
 * whose every test was skipped so has no tests: 2, as an empty suite.
 *
 * Why:
 * - A timeout or a test-level budget stop is 1: the test did not pass within the limits it
 *   declared, which is a result about the test or the app, not about the machinery. A stop by
 *   the run-wide cost limit (scope `run`) says nothing about that test, so it is 2, like the
 *   tests the run limit kept from starting: they have no result, so the run is incomplete.
 * - Setup steps are the test's own steps: a setup step with a `failed` verdict (or a failed
 *   assert) is 1, like any other failed step; one that errored is 2, like any other error.
 * - An assertion that could not be evaluated (bad selector, no reading from the driver) never
 *   compared anything with the app: 2. One that ran and did not hold is `failed`: 1.
 * - Teardown never changes a test's verdict, so it never changes the exit code.
 */

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_INFRA = 2;

export type ExitCode = typeof EXIT_OK | typeof EXIT_FAILED | typeof EXIT_INFRA;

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

/** A run-level problem that is not one test's result. Every kind is exit 2, unless it is a `warning`. */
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
  /** A retry of a failed test ended in an error that is not a test failure (exit 2 class); the failed result stands. */
  | 'retry';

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

/** The exit code for one test's result; see the table at the top of this file. */
export function testExitCode(t: ExitTest, options: ExitOptions = {}): ExitCode {
  if (t.status === 'passed') return t.flaky && options.strict ? EXIT_FAILED : EXIT_OK;
  if (t.status === 'failed') return EXIT_FAILED;
  switch (t.reason) {
    case 'timeout':
      return EXIT_FAILED;
    case 'budget':
      return t.budgetScope === 'run' ? EXIT_INFRA : EXIT_FAILED;
    case 'setup':
      return t.steps?.at(-1)?.status === 'failed' ? EXIT_FAILED : EXIT_INFRA;
    default:
      // cancelled, infra, an assertion that could not be evaluated, any other error.
      return EXIT_INFRA;
  }
}

/** The process exit code for a run: 0, 1 or 2, per the table at the top of this file. Pure. */
export function exitCodeFor(run: ExitRun, options: ExitOptions = {}): ExitCode {
  const notStarted = run.notStarted ?? [];
  if (run.cancelled || run.problems?.some((p) => !p.warning) || notStarted.length) return EXIT_INFRA;
  if (run.tests.length === 0) return EXIT_INFRA;
  let code: ExitCode = EXIT_OK;
  for (const t of run.tests) {
    const c = testExitCode(t, options);
    if (c === EXIT_INFRA) return EXIT_INFRA;
    if (c > code) code = c;
  }
  return code;
}
