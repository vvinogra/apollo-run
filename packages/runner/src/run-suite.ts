import type { StructuredLlm } from '@appolo/agent';
import type { Driver, Platform } from '@appolo/devices';
import type { CostMeter } from '@appolo/providers';
import type { CompiledTest } from '@appolo/spec';
import {
  BudgetConfigError,
  RunBudget,
  RunBudgetExhaustedError,
  systemClock,
  type Clock,
  type EffectiveBudget,
  type RunBudgetConfig,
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
 * Per test, in order:
 *
 *   1. `RunBudget.canStartTest()`: false once the run's cost limit is reached or the run is
 *      cancelled; then this test and every later one is listed as not started (`budget` or
 *      `cancelled`).
 *   2. Resolve the test's budget (a BudgetConfigError makes the test an `infra` error).
 *   3. Create its sink, then `acquireDriver(test, signal)`.
 *   4. `RunBudget.startTest` and `runTest`.
 *   5. Release the device with `{ reset: true }` when the result says `deviceSettled: false`
 *      (a driver call may still land on it), else `{ reset: false }`.
 *
 * Infrastructure failures never throw: `acquireDriver` or the sink factory throwing, an invalid
 * budget, or a duplicate test id make that test `error` with reason `infra` (its sink, if it has
 * one, still gets `finish`); an acquire that fails because the run was cancelled makes it not
 * started. A SinkError keeps the test's result and adds a `sink` problem; a failing `release` adds
 * a `device` problem; a failing report write adds a `reports` problem. Each problem is exit 2.
 * An invalid run budget config adds a `config` problem and runs nothing (every test is `infra`).
 *
 * Only a programmer error (runTest rejecting with anything but a SinkError, for example a bad
 * `assertionTimeoutMs`) is rethrown, after the device is released with `reset: true`, the
 * current and remaining tests are recorded as `infra` errors and the reports are written.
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
  /** Where each test's events and result go. Default: none. A throw makes the test an `infra` error. */
  sink?(test: CompiledTest): ArtifactSink;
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
  /** One per started (or attempted) test, in suite order. */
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

/** Run `input.tests` sequentially and write the run's reports. See the top of this file. */
export async function runSuite(input: RunSuiteInput): Promise<RunSuiteResult> {
  const clock = input.clock ?? systemClock;
  const startedAt = clock.now();
  const { signal, testOptions = {} } = input;
  const scrub = (text: string): string => (testOptions.vault ? testOptions.vault.scrub(text) : text);
  const problems: RunProblem[] = [...(input.problems ?? [])];
  const results: TestResult[] = [];
  const limits = new Map<string, EffectiveBudget>();
  const notStarted: ReportNotStarted[] = [];
  let programmerError: { error: unknown } | undefined;

  let run: RunBudget | undefined;
  try {
    run = new RunBudget({ ...(input.budget ? { config: input.budget } : {}), ...(signal ? { signal } : {}), clock });
  } catch (err) {
    if (!(err instanceof BudgetConfigError)) throw err;
    problems.push({ kind: 'config', message: err.message });
    for (const test of input.tests) results.push(infraResult(test, scrub(`not run: ${err.message}`)));
  }

  /** Give a result that runTest did not produce to the test's sink, if it has one. */
  const finishInfra = async (test: CompiledTest, sink: ArtifactSink | undefined, message: string): Promise<void> => {
    const result = infraResult(test, scrub(message));
    results.push(result);
    if (!sink) return;
    try {
      await sink.finish(result);
    } catch (err) {
      problems.push({ kind: 'sink', testId: test.id, message: scrub(`artifact sink failed for test ${test.id}: ${messageOf(err)}`) });
    }
  };
  const skip = (test: CompiledTest, why: NotStartedTest['notStarted']): void => {
    notStarted.push({ testId: test.id, notStarted: why, ...where(test) });
  };

  if (run) {
    for (const [i, test] of input.tests.entries()) {
      if (!run.canStartTest()) {
        const why = signal?.aborted ? 'cancelled' : 'budget';
        for (const rest of input.tests.slice(i)) skip(rest, why);
        break;
      }
      try {
        limits.set(test.id, run.resolve(test));
      } catch (err) {
        await finishInfra(test, undefined, `not run: ${messageOf(err)}`);
        continue;
      }
      let sink: ArtifactSink;
      try {
        sink = input.sink?.(test) ?? { finish: () => {} };
      } catch (err) {
        await finishInfra(test, undefined, `not run: artifact sink could not be created: ${messageOf(err)}`);
        continue;
      }
      let lease: DriverLease;
      try {
        lease = await input.acquireDriver(test, signal);
      } catch (err) {
        if (signal?.aborted) skip(test, 'cancelled');
        else await finishInfra(test, sink, `not run: no device: ${messageOf(err)}`);
        continue;
      }
      let reset = false;
      try {
        let budget;
        try {
          budget = run.startTest(test);
        } catch (err) {
          if (err instanceof RunBudgetExhaustedError) skip(test, err.reason);
          else await finishInfra(test, sink, `not run: ${messageOf(err)}`);
          continue;
        }
        let result: TestResult;
        try {
          result = await runTest({
            ...testOptions,
            test,
            driver: lease.driver,
            llm: (meter) => input.llm(meter, test),
            budget,
            sink,
            ...(lease.platform ? { platform: lease.platform } : {}),
          });
        } catch (err) {
          if (!(err instanceof SinkError)) {
            reset = true;
            programmerError = { error: err };
            results.push(infraResult(test, scrub(`runner error: ${messageOf(err)}`)));
            break;
          }
          result = err.result;
          problems.push({ kind: 'sink', testId: test.id, message: scrub(err.message) });
        }
        results.push(result);
        reset = !result.deviceSettled;
      } finally {
        try {
          await lease.release({ reset });
        } catch (err) {
          problems.push({ kind: 'device', testId: test.id, message: scrub(`releasing the device for test ${test.id} failed: ${messageOf(err)}`) });
        }
      }
    }
    if (programmerError) {
      const done = new Set([...results.map((r) => r.testId), ...notStarted.map((t) => t.testId)]);
      for (const test of input.tests) {
        if (!done.has(test.id)) results.push(infraResult(test, 'not run: the runner stopped on an earlier error'));
      }
    }
  }

  const cancelled = signal?.aborted ?? false;
  const byId = new Map(input.tests.map((t) => [t.id, t]));
  const budgetEntries: (TestBudgetReport | NotStartedTest)[] = [
    ...results.flatMap((r) => {
      const l = limits.get(r.testId);
      return l ? [testBudgetReport(r, l)] : [];
    }),
    ...notStarted,
  ];
  const budget = runBudgetReport(budgetEntries, run ?? { maxCostUsd: input.budget?.maxCostUsdPerRun ?? Infinity });

  let reports: RunSuiteResult['reports'];
  try {
    reports = await writeReports(input.artifactsDir, {
      suiteName: input.suiteName,
      tests: results.map((r) => {
        const t = byId.get(r.testId);
        return { ...r, ...(t ? where(t) : {}) };
      }),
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
