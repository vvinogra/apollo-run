import type { StructuredLlm } from '@appolo/agent';
import type { Driver, Platform } from '@appolo/devices';
import type { CostMeter } from '@appolo/providers';
import path from 'node:path';
import { safeJoin } from '@appolo/security';
import { MAX_RETRIES, type CompiledTest } from '@appolo/spec';
import {
  BudgetConfigError,
  RunBudget,
  RunBudgetExhaustedError,
  systemClock,
  type Clock,
  type EffectiveBudget,
  type RunBudgetConfig,
  type TestBudget,
} from './budget.js';
import { runBudgetReport, testBudgetReport, type NotStartedTest, type RunBudgetReport, type TestBudgetReport } from './budget-report.js';
import { EXIT_FAILED, EXIT_INFRA, exitCodeFor, testExitCode, type ExitCode, type RunProblem, type RunProblemKind } from './exit-codes.js';
import { writeReports, type ReportNotStarted, type ReportOptions, type ReportTest } from './reports.js';
import { SinkError, runTest, type ArtifactSink, type RunTestInput, type TestResult } from './run-test.js';

/**
 * Runs a compiled suite one test at a time (sharding comes later) and turns it into CI output:
 * results, `junit.xml` / `summary.md` / `summary.json` in the artifacts dir, and an exit code
 * (exitCodeFor, see exit-codes.ts for the table).
 *
 * Test ids must be unique: the second and later tests with an id already used are `infra` errors
 * ("duplicate test id") and get no device, budget or sink. Per test, in order:
 *
 *   1. `RunBudget.canStartTest()`: false once the run's cost limit is reached or the run is
 *      cancelled; then the test is listed as not started (`budget` or `cancelled`).
 *   2. Resolve the test's budget (a BudgetConfigError makes the test an `infra` error).
 *   3. `acquireDriver(test, signal)`, raced against the run signal: a cancel while it is pending
 *      makes the test not started (`cancelled`) at once, and a lease that still arrives later is
 *      released with `{ reset: false }` (a late release failure is ignored: the reports are done).
 *   4. `RunBudget.startTest`, then the sink (`sink(test, dir)`), then `runTest`. The sink is created
 *      only once the test will run, so every sink that is created gets `finish` exactly once.
 *   5. Release the device with `{ reset: true }` when the result says `deviceSettled: false`
 *      (a driver call may still land on it), else `{ reset: false }`.
 *   6. Retries: while the result is a test failure (`failed`, a timeout, the test's own cost or
 *      action limit, a failed setup step: exit 1 in exit-codes.ts) and the test has retries left
 *      (`input.retries`, else `test.retries`, at most MAX_RETRIES), run steps 3 to 5 again, if
 *      `canStartTest()` still holds (no cancel, run cost limit not reached). Each attempt gets its
 *      own device lease, a fresh test budget under the meter id `<id>#<n>` (the spec loader rejects
 *      `#` in ids, so this cannot be another test's; the run budget is charged for all of them) and
 *      its own sink. The reported result is the last attempt's, with `attempts`, `flakyFailures`
 *      (the earlier attempts' scrubbed messages, oldest first), `retriedCostUsd`,
 *      `retriedDurationMs` and `retriedActions` (the other attempts' spend, time and device
 *      actions, so the reports count every attempt) and, when it passed, `flaky: true`. Not retried, keeping the failed result:
 *      - a retry that cannot start because of a cancel or the run cost limit; one that cannot start
 *        because of infrastructure (no device, sink) also adds a run problem;
 *      - a retry that ends in an exit-2 result (cancel, run cost limit, an error): a `retry`
 *        problem whose message is also appended to `flakyFailures`, and the failed result stands
 *        (the retry's spend, actions and artifacts are still counted); a retry stopped by the run
 *        cost limit also sets `retryStoppedByRunLimit` (counted in the budget report's
 *        `stoppedByRunLimit`);
 *      - an attempt that left the device unsettled (`deviceSettled: false`): its message gets
 *        "(not retried: device still busy)", since pools may not reset the device yet.
 *      A programmer error on a retry keeps the earlier attempts' messages, spend and artifacts.
 *
 * Per-test artifacts live in `<artifactsDir>/tests/<id>` (the id's `/` are subdirectories), apart
 * from the run's report files; a retry's in `<artifactsDir>/attempts/<n>/<id>` (n = 2, 3, ...), a
 * separate tree so no test id can collide with an attempt directory. runSuite does not create
 * these directories: it passes them to the sink factory, and a sink that writes files creates
 * them. The sinks' `artifacts()` paths (every attempt's, in order) go in the reports.
 *
 * Infrastructure failures never throw: `acquireDriver` or the sink factory throwing, an invalid
 * budget, a reused id or a duplicate test id make that test `error` with reason `infra`; an acquire
 * that fails because the run was cancelled makes it not started. A SinkError keeps the test's
 * result and adds a `sink` problem; a failing `release` adds a `device` problem; a failing report
 * write adds a `reports` problem. Each problem is exit 2. An invalid run budget config adds a
 * `config` problem and runs nothing (every test is `infra`).
 *
 * Only a programmer error (runTest rejecting with anything but a SinkError, for example a bad
 * `assertionTimeoutMs`) is rethrown, after the test's budget is disposed, its sink (if runTest did
 * not finish it) gets an `infra` result, the device is released with `reset: true`, the tests not
 * reached are recorded as not started (`aborted`) and the reports are written. That result keeps
 * what the meter already charged the attempt (its spend, teardown spend and time), so the reports'
 * cost matches the run meter.
 */

/** A leased device for one test. */
export interface DriverLease {
  driver: Driver;
  /** `reset: true` means a driver call may still be running: reset or discard the device before reuse. */
  release(options: { reset: boolean }): void | Promise<void>;
  platform?: Platform;
}

/** The runTest options that apply to every test of the suite. */
export type SuiteTestOptions = Pick<
  RunTestInput,
  'profile' | 'appIds' | 'vault' | 'assertions' | 'assertionTimeoutMs' | 'graceMs' | 'teardownTimeoutMs' | 'teardownMaxCostUsd'
>;

export interface RunSuiteInput {
  /** The JUnit suite name and summary heading. */
  suiteName: string;
  tests: readonly CompiledTest[];
  /** Lease a device for `test`. `signal` is the run's cancel signal. A throw makes the test an `infra` error. */
  acquireDriver(test: CompiledTest, signal?: AbortSignal): Promise<DriverLease>;
  /** The model client for one test; its calls must be charged to `meter`. */
  llm(meter: CostMeter, test: CompiledTest): StructuredLlm;
  budget?: RunBudgetConfig;
  /** Cancels the run: the test in flight stops with `cancelled`, later tests do not start. */
  signal?: AbortSignal;
  clock?: Clock;
  /** Where junit.xml, summary.md and summary.json go (created if missing). */
  artifactsDir: string;
  /**
   * Where each test's events and result go. Default: none. Called once the test will run (device
   * leased, budget started), so the sink always gets `finish`. `dir` is the test's own artifacts
   * directory, `<artifactsDir>/tests/<id>`; it is not created: a sink that writes files creates it.
   * A throw makes the test an `infra` error.
   */
  sink?(test: CompiledTest, dir: string): ArtifactSink;
  /** `--strict`: flaky counts as failed. */
  strict?: boolean;
  /** Overrides every test's own `retries` (`--retries`). */
  retries?: number;
  /** Problems found before the run (spec load errors); they make the exit code 2. */
  problems?: readonly RunProblem[];
  /** The tests dir relative to the repo root, for the reports' file paths. */
  filePathPrefix?: string;
  reportOptions?: ReportOptions;
  testOptions?: SuiteTestOptions;
}

export interface RunSuiteResult {
  /** One per started (or attempted) test, in suite order. Ids are unique except for duplicate-id `infra` results. */
  results: TestResult[];
  notStarted: ReportNotStarted[];
  problems: RunProblem[];
  /** The report files; absent when writing them failed (then `problems` has a `reports` entry). */
  reports?: { junit: string; summary: string; json: string };
  budget: RunBudgetReport;
  cancelled: boolean;
  exitCode: ExitCode;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** What the meter already charged an attempt that ended in a runner error. */
interface Spent {
  meteredCostUsd: number;
  teardownCostUsd: number;
  durationMs: number;
}

function infraResult(test: CompiledTest, message: string, spent?: Spent): TestResult {
  const zero = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
  return {
    testId: test.id,
    status: 'error',
    reason: 'infra',
    message,
    assertions: [],
    steps: [],
    usage: zero,
    meteredCostUsd: spent?.meteredCostUsd ?? 0,
    costByRole: {},
    actionsUsed: 0,
    durationMs: spent?.durationMs ?? 0,
    deviceSettled: true,
    // Teardown's result is lost with the runner error; only its spend is known.
    ...(spent?.teardownCostUsd
      ? { teardown: { status: 'error' as const, skipped: false, message: '', steps: [], costUsd: spent.teardownCostUsd, usage: zero, durationMs: 0 } }
      : {}),
  };
}

const where = (test: CompiledTest): Pick<ReportTest, 'file' | 'params'> => ({
  file: test.relativePath,
  ...(test.params ? { params: test.params } : {}),
});

/** A test that got a result, with what its report entry needs. */
interface Entry {
  test: CompiledTest;
  result: TestResult;
  /** Set once the test's budget was resolved; the budget report lists only these. */
  limits?: EffectiveBudget;
  artifacts?: readonly string[];
}

type Acquired = { lease: DriverLease } | { error: unknown } | { cancelled: true };

/** How one attempt at a test ended. */
type Attempt =
  | { kind: 'ran'; result: TestResult; artifacts: readonly string[] }
  /** The run was cancelled or reached its cost limit before the attempt started. */
  | { kind: 'not-started'; why: 'budget' | 'cancelled' }
  /** Infrastructure: no device, the sink factory or startTest failed. */
  | { kind: 'not-run'; problem: RunProblemKind; message: string }
  /** runTest rejected with a programmer error (recorded in `programmerError`). */
  | { kind: 'runner-error'; result: TestResult };

/**
 * Whether a finished attempt is retried: exactly the results that count as a test failure (exit 1
 * in exit-codes.ts): `failed`, a timeout, the test's own cost or action limit, a failed setup step.
 * A stop by the run's cost limit, a cancel, infra and other errors are not about the test, so a
 * retry would not tell anything (and, for the first two, could not start).
 */
const retryable = (r: TestResult): boolean => testExitCode(r) === EXIT_FAILED;

/** Run `input.tests` sequentially and write the run's reports. See the top of this file. */
export async function runSuite(input: RunSuiteInput): Promise<RunSuiteResult> {
  const clock = input.clock ?? systemClock;
  const startedAt = clock.now();
  const { signal, testOptions = {} } = input;
  const scrub = (text: string): string => (testOptions.vault ? testOptions.vault.scrub(text) : text);
  const problems: RunProblem[] = [...(input.problems ?? [])];
  const entries: Entry[] = [];
  const notStarted: ReportNotStarted[] = [];
  let programmerError: { error: unknown } | undefined;

  const addInfra = (test: CompiledTest, message: string, limits?: EffectiveBudget): TestResult => {
    const result = infraResult(test, scrub(message));
    entries.push({ test, result, ...(limits ? { limits } : {}) });
    return result;
  };
  const skip = (test: CompiledTest, why: NotStartedTest['notStarted']): void => {
    notStarted.push({ testId: test.id, notStarted: why, ...where(test) });
  };
  const sinkProblem = (test: CompiledTest, err: unknown): void => {
    problems.push({ kind: 'sink', testId: test.id, message: scrub(`artifact sink failed for test ${test.id}: ${messageOf(err)}`) });
  };

  /** `acquireDriver`, raced against the run signal; a lease that arrives after a cancel is released. */
  const acquire = async (test: CompiledTest): Promise<Acquired> => {
    if (signal?.aborted) return { cancelled: true };
    const pending: Promise<Acquired> = (async () => ({ lease: await input.acquireDriver(test, signal) }))()
      .catch((error: unknown) => ({ error }));
    if (!signal) return pending;
    let onAbort!: () => void;
    const aborted = new Promise<Acquired>((resolve) => {
      onAbort = () => resolve({ cancelled: true });
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      const first = await Promise.race([pending, aborted]);
      if ('cancelled' in first) {
        // Nobody will use this lease: give it back when (if) it arrives.
        void pending.then((a) => ('lease' in a ? a.lease.release({ reset: false }) : undefined)).catch(() => {});
      }
      return first;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  };

  let run: RunBudget | undefined;
  try {
    run = new RunBudget({ ...(input.budget ? { config: input.budget } : {}), ...(signal ? { signal } : {}), clock });
  } catch (err) {
    if (!(err instanceof BudgetConfigError)) throw err;
    problems.push({ kind: 'config', message: err.message });
    for (const test of input.tests) addInfra(test, `not run: ${err.message}`);
  }

  /**
   * One attempt at `test`: lease a device, start a fresh test budget (under `budgetId`), open the
   * sink in `dir`, run it, release the device. Never throws: a programmer error is recorded in
   * `programmerError` and returned as `runner-error`.
   */
  const runAttempt = async (rb: RunBudget, test: CompiledTest, budgetId: string, dir: () => string): Promise<Attempt> => {
    const acquired = await acquire(test);
    if ('cancelled' in acquired) return { kind: 'not-started', why: 'cancelled' };
    if ('error' in acquired) {
      if (signal?.aborted) return { kind: 'not-started', why: 'cancelled' };
      return { kind: 'not-run', problem: 'no-device', message: `not run: no device: ${messageOf(acquired.error)}` };
    }
    const { lease } = acquired;
    let reset = false;
    try {
      let budget: TestBudget;
      try {
        budget = rb.startTest({ ...test, id: budgetId });
      } catch (err) {
        if (err instanceof RunBudgetExhaustedError) return { kind: 'not-started', why: err.reason };
        return { kind: 'not-run', problem: 'config', message: `not run: ${messageOf(err)}` };
      }
      let sink: ArtifactSink | undefined;
      try {
        sink = input.sink?.(test, dir());
      } catch (err) {
        budget.dispose();
        return { kind: 'not-run', problem: 'sink', message: `not run: artifact sink could not be created: ${messageOf(err)}` };
      }
      // Tracks whether runTest got as far as `finish`, so a programmer error finishes the sink only if it did not.
      let finishCalled = false;
      const tracked: ArtifactSink = {
        ...(sink?.onEvent ? { onEvent: (e) => sink.onEvent?.(e) } : {}),
        finish: (r) => {
          finishCalled = true;
          return sink?.finish(r);
        },
      };
      let result: TestResult;
      try {
        result = await runTest({
          ...testOptions,
          test,
          driver: lease.driver,
          llm: (meter) => input.llm(meter, test),
          budget,
          sink: tracked,
          ...(lease.platform ? { platform: lease.platform } : {}),
        });
      } catch (err) {
        if (!(err instanceof SinkError)) {
          reset = true;
          // The meter has already charged this attempt (and its teardown, under `<id>#teardown`):
          // keep that spend on the result so the reports' cost matches the run meter.
          const spent: Spent = {
            meteredCostUsd: budget.spentUsd(),
            teardownCostUsd: rb.meter.total(`${budget.testId}#teardown`).costUsd,
            durationMs: budget.elapsedMs(),
          };
          try {
            budget.dispose();
          } catch {
            // The programmer error is what gets rethrown.
          }
          programmerError = { error: err };
          const infra = infraResult(test, scrub(`runner error: ${messageOf(err)}`), spent);
          if (sink && !finishCalled) {
            try {
              await sink.finish(infra);
            } catch (finishErr) {
              sinkProblem(test, finishErr);
            }
          }
          return { kind: 'runner-error', result: infra };
        }
        result = err.result;
        problems.push({ kind: 'sink', testId: test.id, message: scrub(err.message) });
      }
      let artifacts: readonly string[] | undefined;
      try {
        artifacts = sink?.artifacts?.();
      } catch (err) {
        sinkProblem(test, err);
      }
      reset = !result.deviceSettled;
      return { kind: 'ran', result, artifacts: [...(artifacts ?? [])] };
    } finally {
      try {
        await lease.release({ reset });
      } catch (err) {
        problems.push({ kind: 'device', testId: test.id, message: scrub(`releasing the device for test ${test.id} failed: ${messageOf(err)}`) });
      }
    }
  };

  if (run) {
    const seen = new Set<string>();
    const duplicate = input.tests.map((t) => {
      const dup = seen.has(t.id);
      seen.add(t.id);
      return dup;
    });
    tests: for (const [i, test] of input.tests.entries()) {
      if (duplicate[i]) {
        addInfra(test, `not run: duplicate test id ${test.id} (ids must be unique in a run)`);
        continue;
      }
      if (!run.canStartTest()) {
        skip(test, signal?.aborted ? 'cancelled' : 'budget');
        continue;
      }
      let limits: EffectiveBudget;
      try {
        limits = run.resolve(test);
      } catch (err) {
        addInfra(test, `not run: ${messageOf(err)}`);
        continue;
      }
      const retries = input.retries ?? test.retries;
      const maxAttempts = 1 + (Number.isSafeInteger(retries) && retries > 0 ? Math.min(retries, MAX_RETRIES) : 0);
      /** Every attempt that ran, in order; `kept` indexes the one that is reported. */
      const ran: TestResult[] = [];
      const artifacts: string[] = [];
      let kept = -1;
      /** Set when a retry ran but ended in an exit-2 result: why its failed predecessor stands. */
      let retryStop: { message: string; runLimit: boolean } | undefined;
      /** Earlier attempts' messages, spend, actions and time, merged into the reported result. */
      const merged = (result: TestResult, attempts: number, others: readonly TestResult[], before: readonly TestResult[]): TestResult => {
        if (!others.length) return result;
        return {
          ...result,
          attempts,
          ...(result.status === 'passed' && before.length ? { flaky: true } : {}),
          flakyFailures: [...before.map((r) => scrub(r.message)), ...(retryStop ? [retryStop.message] : [])],
          retriedCostUsd: others.reduce((sum, r) => sum + r.meteredCostUsd + (r.teardown?.costUsd ?? 0), 0),
          retriedDurationMs: others.reduce((sum, r) => sum + r.durationMs, 0),
          retriedActions: others.reduce((sum, r) => sum + r.actionsUsed + (r.teardown?.steps.reduce((n, s) => n + s.actionsUsed, 0) ?? 0), 0),
          ...(retryStop?.runLimit ? { retryStoppedByRunLimit: true } : {}),
        };
      };
      for (let n = 1; n <= maxAttempts; n++) {
        // A retry starts only when the run could start a new test: not after a cancel or once the
        // run's cost limit is reached. The failed attempt's result then stands.
        if (n > 1 && !run.canStartTest()) break;
        const segments = test.id.split('/');
        const dir = (): string =>
          n === 1 ? safeJoin(path.join(input.artifactsDir, 'tests'), ...segments) : safeJoin(path.join(input.artifactsDir, 'attempts', String(n)), ...segments);
        const attempt = await runAttempt(run, test, n === 1 ? test.id : `${test.id}#${n}`, dir);
        if (attempt.kind === 'runner-error') {
          // Earlier attempts' messages, spend and artifacts stay with the test.
          entries.push({ test, result: merged(attempt.result, n, ran, ran), limits, ...(artifacts.length ? { artifacts } : {}) });
          for (const rest of input.tests.slice(i + 1)) skip(rest, 'aborted');
          break tests;
        }
        if (attempt.kind !== 'ran') {
          if (n === 1) {
            if (attempt.kind === 'not-started') skip(test, attempt.why);
            else addInfra(test, attempt.message, limits);
            continue tests;
          }
          // A retry that could not start keeps the last attempt's result. Cancel and the run's
          // cost limit are already in the report; an infrastructure failure is a run problem.
          if (attempt.kind === 'not-run') {
            problems.push({ kind: attempt.problem, testId: test.id, message: scrub(`retry ${n - 1} of test ${test.id} ${attempt.message}`) });
          }
          break;
        }
        ran.push(attempt.result);
        artifacts.push(...attempt.artifacts);
        if (n > 1 && testExitCode(attempt.result) === EXIT_INFRA) {
          // Not a verdict on the test (cancel, run cost limit, driver or model error): the failed
          // result stands, like a retry that could not start, and the run is incomplete. The
          // problem's message also goes in the test's rerun failures, so the reports say why the
          // last attempt does not count.
          const r = attempt.result;
          const runLimit = r.reason === 'budget' && r.budgetScope === 'run';
          const what = r.reason === 'cancelled'
            ? 'was cancelled, the failed result stands'
            : runLimit ? 'was stopped by the run cost limit, the failed result stands' : `ended in an error, the failed result stands: ${r.message}`;
          retryStop = { message: scrub(`retry ${n - 1} of test ${test.id} ${what}`), runLimit };
          problems.push({ kind: 'retry', testId: test.id, message: retryStop.message });
          break;
        }
        kept = ran.length - 1;
        if (!retryable(attempt.result)) break;
        if (n < maxAttempts && !attempt.result.deviceSettled) {
          // A driver call may still land on the device and pools may not reset it yet (bead
          // appolo-gmd.2): a retry on it would not tell anything.
          ran[kept] = { ...attempt.result, message: `${attempt.result.message} (not retried: device still busy)` };
          break;
        }
      }
      if (kept < 0) continue;
      const result = merged(ran[kept]!, ran.length, ran.filter((_, j) => j !== kept), ran.slice(0, kept));
      entries.push({ test, result, limits, ...(artifacts.length ? { artifacts } : {}) });
    }
  }

  const results = entries.map((e) => e.result);
  const cancelled = signal?.aborted ?? false;
  const budgetEntries: (TestBudgetReport | NotStartedTest)[] = [
    ...entries.flatMap((e) => (e.limits ? [testBudgetReport(e.result, e.limits)] : [])),
    ...notStarted,
  ];
  const budget = runBudgetReport(budgetEntries, run ?? { maxCostUsd: input.budget?.maxCostUsdPerRun ?? Infinity });

  let reports: RunSuiteResult['reports'];
  try {
    reports = await writeReports(input.artifactsDir, {
      suiteName: input.suiteName,
      tests: entries.map((e): ReportTest => ({ ...e.result, ...where(e.test), ...(e.artifacts ? { artifacts: e.artifacts } : {}) })),
      notStarted,
      startedAt,
      durationMs: clock.now() - startedAt,
      ...(input.filePathPrefix !== undefined ? { filePathPrefix: input.filePathPrefix } : {}),
      budget,
    }, input.reportOptions);
  } catch (err) {
    problems.push({ kind: 'reports', message: scrub(`writing reports to ${input.artifactsDir} failed: ${messageOf(err)}`) });
  }

  if (programmerError) throw programmerError.error;
  const exitCode = exitCodeFor({ tests: results, notStarted, cancelled, problems }, { strict: input.strict ?? false });
  return { results, notStarted, problems, ...(reports ? { reports } : {}), budget, cancelled, exitCode };
}
