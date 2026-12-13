import type { StructuredLlm } from '@appolo/agent';
import type { Driver, Platform } from '@appolo/devices';
import type { CostMeter } from '@appolo/providers';
import path from 'node:path';
import { safeJoin } from '@appolo/security';
import type { CompiledTest } from '@appolo/spec';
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
import { exitCodeFor, type ExitCode, type RunProblem } from './exit-codes.js';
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
 *
 * Per-test artifacts live in `<artifactsDir>/tests/<id>` (the id's `/` are subdirectories), apart
 * from the run's report files. runSuite does not create that directory: it passes it to the sink
 * factory, and a sink that writes files creates it. The sink's `artifacts()` paths go in the reports.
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
 * reached are recorded as not started (`aborted`) and the reports are written.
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

function infraResult(test: CompiledTest, message: string): TestResult {
  return {
    testId: test.id,
    status: 'error',
    reason: 'infra',
    message,
    assertions: [],
    steps: [],
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    meteredCostUsd: 0,
    costByRole: {},
    actionsUsed: 0,
    durationMs: 0,
    deviceSettled: true,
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

  if (run) {
    const seen = new Set<string>();
    const duplicate = input.tests.map((t) => {
      const dup = seen.has(t.id);
      seen.add(t.id);
      return dup;
    });
    for (const [i, test] of input.tests.entries()) {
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
      const acquired = await acquire(test);
      if ('cancelled' in acquired) {
        skip(test, 'cancelled');
        continue;
      }
      if ('error' in acquired) {
        if (signal?.aborted) skip(test, 'cancelled');
        else addInfra(test, `not run: no device: ${messageOf(acquired.error)}`, limits);
        continue;
      }
      const { lease } = acquired;
      let reset = false;
      try {
        let budget: TestBudget;
        try {
          budget = run.startTest(test);
        } catch (err) {
          if (err instanceof RunBudgetExhaustedError) skip(test, err.reason);
          else addInfra(test, `not run: ${messageOf(err)}`, limits);
          continue;
        }
        let sink: ArtifactSink | undefined;
        try {
          sink = input.sink?.(test, safeJoin(path.join(input.artifactsDir, 'tests'), ...test.id.split('/')));
        } catch (err) {
          budget.dispose();
          addInfra(test, `not run: artifact sink could not be created: ${messageOf(err)}`, limits);
          continue;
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
            budget.dispose();
            programmerError = { error: err };
            const infra = addInfra(test, `runner error: ${messageOf(err)}`, limits);
            if (sink && !finishCalled) {
              try {
                await sink.finish(infra);
              } catch (finishErr) {
                sinkProblem(test, finishErr);
              }
            }
            for (const rest of input.tests.slice(i + 1)) skip(rest, 'aborted');
            break;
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
        entries.push({ test, result, limits, ...(artifacts?.length ? { artifacts: [...artifacts] } : {}) });
        reset = !result.deviceSettled;
      } finally {
        try {
          await lease.release({ reset });
        } catch (err) {
          problems.push({ kind: 'device', testId: test.id, message: scrub(`releasing the device for test ${test.id} failed: ${messageOf(err)}`) });
        }
      }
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
