import type { StructuredLlm } from '@apollo-run/agent';
import type { LastFailedTest } from './last-failed.js';
import type { Driver, Platform } from '@apollo-run/devices';
import type { CostMeter } from '@apollo-run/providers';
import path from 'node:path';
import { safeJoin } from '@apollo-run/security';
import { MAX_RETRIES, noStepLeft, testForPlatforms, type CompiledTest, type SkippedTest } from '@apollo-run/spec';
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
import { debugCallLine, type DebugLog } from './debug.js';
import type { ErrorCode } from './error-codes.js';
import { EXIT_CONFIG, EXIT_FAILED, EXIT_OK, exitCodeFor, testExitCode, type ExitCode, type RunProblem, type RunProblemKind } from './exit-codes.js';
import {
  errorType,
  failureType,
  notStartedText,
  runSummaryJson,
  startReports,
  statusLabel,
  testCost,
  testDuration,
  writeReports,
  writeSummaryJson,
  type ReportNotFinished,
  type ReportNotStarted,
  type ReportOptions,
  type ReportFlow,
  type ReportRun,
  type ReportSkipped,
  type ReportSuite,
  type ReportTest,
  type RunSummaryJson,
} from './reports.js';
import { redactDeep, TestMemory } from './memory.js';
import type { AttemptStarted, RunProgress } from './progress.js';
import { SinkError, runTest, type ArtifactSink, type LlmHooks, type NetworkCaptureHook, type RoleDevice, type RunTestInput, type TestResult } from './run-test.js';

/**
 * Runs a compiled suite and turns it into CI output: results, `junit.xml` / `summary.md` /
 * `summary.json` in the artifacts dir, and an exit code (exitCodeFor, see exit-codes.ts for the table).
 *
 * A run whose configuration failed writes nothing (`configFailed`): one that ends with exit code 2
 * before any test asked for a device. That is the caller's `spec` or `config` problems with no test
 * to run, an empty suite, an invalid `shards` or run budget config; such a run never reaches
 * `acquireDriver` or a sink. No report file is written or replaced and the artifacts dir is not
 * created, so an earlier run's reports stay as they were; the result still has the `summary` and
 * the `problems`. Everything else writes the reports, whatever the outcome: a run with no usable
 * device (exit 3), one cancelled before its first test (exit 4), and a `config` problem that came
 * up after a test asked for a device (a retry's: exit 2, with reports).
 *
 * Sharding (`shards`, default 1): up to `shards` workers take the next test in suite order and run
 * it as below, each test leasing its own device through `acquireDriver` (a pool with fewer free
 * devices than shards makes the extra workers wait there; LocalDevicePool waits for a release). The
 * run budget (cost limit, cancel) is shared, so once `canStartTest()` is false no worker starts a
 * test. Results, not-started tests and the reports keep suite order whatever order the tests end
 * in. `junit.xml` and `summary.md` are written once, at the end; `summary.json` is also written
 * while the run goes (below).
 *
 * While the run goes, when the caller asks for it with `liveSummary` (openspec/specs/ci-reporting,
 * "summary.json during the run"): when the first
 * test asks for a device the run is past configuration, and while that lease is made (so before
 * any test starts) the artifacts dir is created, the previous run's `junit.xml` and `summary.md`
 * are removed and `summary.json` is replaced with this run's, `state: running`: every test listed
 * as not finished, `outcome` and `exitCode` null. After each test finishes it is rewritten, atomically, before the
 * worker takes its next test: that test with its verdict, the others still not finished. Two
 * writes are at least `liveSummaryIntervalMs` apart; one held back for that is made when the time
 * is up. A write that fails does not fail the run (the final write reports a `reports` problem if
 * the dir cannot be written). The final reports are written last, `state: done`. So a run that is
 * killed leaves a `summary.json` that is true of the moment it was written, and no `junit.xml` or
 * `summary.md` (neither can say that a run is still going). A run that never asks for a device
 * (its configuration failed, it was cancelled first, or every test was skipped) writes nothing
 * while it goes.
 *
 * `progress` is told what happens as it happens (progress.ts): the run started (at that same first
 * device request), each attempt that starts on its leased device, each test that finished or did
 * not start. `debug` gets a line for each lease, attempt, retry, model call and report write
 * (debug.ts); without it nothing is formatted and the meter has no listener.
 *
 * Test ids must be unique: the second and later tests with an id already used are `infra` errors
 * ("duplicate test id") and get no device, budget or sink. Per test, in order:
 *
 *   1. `RunBudget.canStartTest()`: false once the run's cost limit is reached or the run is
 *      cancelled; then the test is listed as not started (`budget` or `cancelled`).
 *   2. Resolve the test's budget (a BudgetConfigError makes the test an `infra` error).
 *   3. `acquireDriver(test, signal)`, raced against the run signal: a cancel while it is pending
 *      makes the test not started (`cancelled`) at once, and a lease that still arrives later is
 *      released with `{ reset: false }`. Before it writes the reports, runSuite waits up to
 *      LATE_LEASE_WAIT_MS for those acquires to settle and their leases to be released (so the
 *      caller can shut the pool down after it); a late release failure is ignored.
 *   4. `RunBudget.startTest`, then the sink (`sink(test, dir)`), then `runTest`. The sink is created
 *      only once the test will run, so every sink that is created gets `finish` exactly once.
 *   5. Release the device with `{ reset: true }` when a driver call may still be running on it or
 *      the test was stopped part-way (`needsDeviceReset`: not settled, a timeout, cancel, cost or
 *      action limit, a setup step that did not pass, a driver or model error, a teardown that
 *      stopped part-way), else `{ reset: false }` (a pass, or a failed verdict: an assertion's or
 *      the agent's). The release is awaited before the worker leases a device again, so a retry
 *      starts on a reset device. Warnings it resolves with (a quarantined device) are `device`
 *      problems marked `warning`: in the reports, but not in the exit code.
 *   6. Retries: while the result is a test failure (`failed`, a timeout, the test's own cost or
 *      action limit, a failed setup step: exit 1 in exit-codes.ts) and the test has retries left
 *      (`input.retries`, else `test.retries`, at most MAX_RETRIES), run steps 3 to 5 again, if
 *      `canStartTest()` still holds (no cancel, run cost limit not reached). Each attempt gets its
 *      own device lease, a fresh test budget under the meter id `<id>#<n>` (the spec loader rejects
 *      `#` in ids, so this cannot be another test's; the run budget is charged for all of them) and
 *      its own sink. The reported result is the last attempt's, with `attempts`, `flakyFailures`
 *      (the earlier attempts' scrubbed messages, oldest first), `retriedCostUsd`,
 *      `retriedDurationMs` and `retriedActions` (the other attempts' spend, time and device
 *      actions, so the reports count every attempt), `cache` (the replay-cache counts `hits`,
 *      `misses`, `healQueued` and `healed`, summed over every attempt that ran, including a retry
 *      whose failed predecessor stands) and, when it passed, `flaky: true`. Not retried, keeping the failed result:
 *      - a retry that cannot start because of a cancel or the run cost limit; one that cannot start
 *        because of infrastructure (no device, sink) also adds a run problem;
 *      - a retry that ends in an exit-2 result (cancel, run cost limit, an error): a `retry`
 *        problem whose message is also appended to `flakyFailures`, and the failed result stands
 *        (the retry's spend, actions and artifacts are still counted); a retry stopped by the run
 *        cost limit also sets `retryStoppedByRunLimit` (counted in the budget report's
 *        `stoppedByRunLimit`).
 *      An attempt that left a driver call running (`deviceSettled: false`) is retried like any
 *      other: its device was reset when step 5 released it (appolo-gmd.2). A programmer error on
 *      a retry keeps the earlier attempts' messages, spend and artifacts.
 *
 * Tests the plan skipped for the run's platform (`skipped`, planRun's) never run: the reports list
 * them as skipped, after the tests that did not start, with their reason scrubbed with the vault
 * (it quotes the test file), and they never change the exit code. A run whose every test was
 * skipped so has no tests: exit 2 or 3, by the problem that says why (exit-codes.ts).
 *
 * Per-test artifacts live in `<artifactsDir>/tests/<id>` (the id's `/` are subdirectories), apart
 * from the run's report files; a retry's in `<artifactsDir>/attempts/<n>/<id>` (n = 2, 3, ...), a
 * separate tree so no test id can collide with an attempt directory. runSuite does not create
 * these directories: it passes them to the sink factory, and a sink that writes files creates
 * them. The sinks' `artifacts()` paths (every attempt's, in order) go in the reports. With
 * `testOptions.recordVideo`, runTest records each attempt's videos into that same dir
 * (`artifactsDir`), creating it, when the attempt's sink declares `handlesVideo` (it renames or
 * deletes them); with another sink, or none, nothing is recorded (a `recording` warning).
 *
 * Remembered values across attempts: each attempt runs with its own memory (`RunTestInput.memory`),
 * and its sink masks the attempt's saved files with it at `finish`. A value one attempt read can be
 * on screen in another that never read it (one that failed before its `remember` step), so once
 * the test's attempts are over, every attempt whose memory lacks a value another remembered gets
 * `remask` with the values of all of them and their names (jsonlSink rewrites its events.jsonl and
 * HAR, withholds the screenshots and video that showed one, and lists the names in `memoryMasked`),
 * its artifacts are read again, and the reported result (the earlier attempts' messages in
 * `flakyFailures` included) and the test's problems (a retry's error message, a network or sink
 * problem: in summary.json, JUnit and stderr) are masked with them too. A retry's sink gets its
 * result masked with the values earlier attempts remembered already at `finish` (what a live
 * observer such as an MCP run's progress sees); a value only a later attempt remembers is masked in
 * an earlier attempt's reported texts once the attempts end, not in what an observer saw live.
 *
 * Infrastructure failures never throw: `acquireDriver` or the sink factory throwing, an invalid
 * budget, a reused id or a duplicate test id make that test `error` with reason `infra`; an acquire
 * that fails because the run was cancelled makes it not started. A SinkError keeps the test's
 * result and adds a `sink` problem; a failing `release` adds a `device` problem; a failing report
 * write adds a `reports` problem. Each problem is exit 2 or 3 (exit-codes.ts). `problems` lists the run's own (the
 * caller's `problems`, then `config`) first, then each test's in suite order (also with shards),
 * then `reports`. An invalid run budget config adds a
 * `config` problem and runs nothing (every test is `infra`): a configuration error, so nothing is written.
 *
 * Only a programmer error (runTest rejecting with anything but a SinkError, for example a bad
 * `assertionTimeoutMs`) is rethrown, after the test's budget is disposed, its sink (if runTest did
 * not finish it) gets an `infra` result (with the attempt's `redactMemory` when it remembered a
 * value, so the events stored before the error are masked as runTest would have had them), the
 * device is released with `reset: true`, the tests not
 * reached are recorded as not started (`aborted`) and the reports are written. With shards, the
 * error also cancels the tests other workers have in flight (they end `cancelled`, or not started
 * `aborted` if still waiting for a device) and runSuite waits for them, and for their devices to be
 * released, before it writes the reports and rethrows. That result keeps
 * what the meter already charged the attempt (its spend, teardown spend and time), so the reports'
 * cost matches the run meter.
 */

/** What a lease's release reports when it recovered from a failure (see `DriverLease.release`). */
export interface ReleaseOutcome {
  warnings?: readonly string[];
}

/** A leased device for one test. */
export interface DriverLease {
  /** The device of a one-device test; of a multi-device test, the default (first) role's. */
  driver: Driver;
  /**
   * `reset: true` means a driver call may still be running, or the test stopped part-way: reset or
   * discard the device before reuse (see `needsDeviceReset`). A multi-device lease releases every
   * one of its devices (all of them, even if one release fails) and with `reset: true` resets them
   * all. runSuite awaits it before the same worker leases again (a retry starts on a reset device);
   * a rejection is a `device` problem, so a lease that can recover (a failed reset that set the
   * device aside, a cleanup error) should warn and resolve instead. It may resolve with `warnings`
   * (such as the quarantine of a device whose reset failed): each becomes a `device` problem of the
   * test marked `warning`, in the reports, that does not change the exit code.
   */
  release(options: { reset: boolean }): void | ReleaseOutcome | Promise<void | ReleaseOutcome>;
  platform?: Platform;
  /** What the leased devices will refuse of the test's steps: each a `load_warning` of the test, in the reports. */
  stepWarnings?: readonly string[];
  /** The app ids of the leased device's platform (none: an empty list), instead of `testOptions.appIds`. */
  appIds?: readonly string[];
  /** A multi-device test's devices, one per role (`RunTestInput.devices`); a role's `appIds` override `testOptions.appIds`. */
  devices?: Readonly<Record<string, RoleDevice>>;
}

/** The runTest options that apply to every test of the suite. */
export type SuiteTestOptions = Pick<
  RunTestInput,
  'profile' | 'appIds' | 'vault' | 'inboxes' | 'inboxFetch' | 'assertions' | 'assertionTimeoutMs' | 'graceMs' | 'teardownTimeoutMs' | 'teardownMaxCostUsd' | 'cache' | 'stable' | 'allow' | 'maxBatch'
  | 'recordVideo' | 'recordingTimeoutMs'
>;

/** A test left out before the run: `noDevice` when no device of its platform was connected (the summary says so). */
export type RunSkippedTest = SkippedTest & { noDevice?: boolean };

export interface RunSuiteInput {
  /** The JUnit suite name and summary heading. */
  suiteName: string;
  /** The `--suite` the tests came from, for the reports. */
  suite?: ReportSuite;
  tests: readonly CompiledTest[];
  /**
   * Tests skipped for the run's platform (planRun's `skipped`): never run, listed in the reports as
   * skipped with their reason (scrubbed with `testOptions.vault`); by themselves they are not in the
   * exit code (`--fail-on-no-device` adds a problem, which is).
   */
  skipped?: readonly RunSkippedTest[];
  /** `--last-failed`: what the previous run left failed and this run does not rerun; listed in summary.json. */
  notRerun?: readonly LastFailedTest[];
  /**
   * Lease a device for `test`. `signal` is the run's cancel signal. A throw makes the test an `infra`
   * error ("no device"; a DeviceSetupError gives its own message).
   */
  acquireDriver(test: CompiledTest, signal?: AbortSignal): Promise<DriverLease>;
  /** The model client for one test; its calls must be charged to `meter`. */
  llm(meter: CostMeter, test: CompiledTest, hooks: LlmHooks): StructuredLlm;
  budget?: RunBudgetConfig;
  /** Cancels the run: the tests in flight stop with `cancelled`, later tests do not start (on any shard). */
  signal?: AbortSignal;
  clock?: Clock;
  /** Where junit.xml, summary.md and summary.json go (created if missing), unless the run's configuration failed. */
  artifactsDir: string;
  /**
   * Where each test's events and result go. Default: none. Called once the test will run (device
   * leased, budget started), so the sink always gets `finish`. `dir` is the test's own artifacts
   * directory, `<artifactsDir>/tests/<id>`; it is not created: a sink that writes files creates it.
   * A throw makes the test an `infra` error.
   */
  sink?(test: CompiledTest, dir: string): ArtifactSink;
  /**
   * `--capture-network`: the capture for one attempt of `test` (`RunTestInput.networkCapture`),
   * called right after `sink` with the same `dir`. A throw makes the attempt an `infra` error, like
   * a capture that fails to start. A result whose `network.problem` is set adds a `network` problem.
   */
  networkCapture?(test: CompiledTest, dir: string): NetworkCaptureHook;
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
  /**
   * `--shards`: how many tests run at once, each on its own leased device. Default 1 (sequential).
   * Anything but a positive safe integer is a `config` problem and runs nothing.
   */
  shards?: number;
  /** Told what the run does as it does it: see the top of this file and progress.ts. A throw is ignored. */
  progress?: RunProgress;
  /** Gets a line per lease, attempt, retry, model call and report write (`--debug`). The caller scrubs it. A throw is ignored. */
  debug?: DebugLog;
  /**
   * Keep `summary.json` up to date while the run goes (the top of this file). Default false: the
   * reports are written once, at the end, and nothing in the artifacts dir is touched before that.
   * `apollo-run run` asks for it. The MCP server does not: it reads a run's progress from memory
   * (`get_run`) and from the events (`inspect_trace`), and both, like the report viewer before it
   * knew `state`, take a `summary.json` in a run's own dir to mean that the run is over.
   */
  liveSummary?: boolean;
  /** Least time between two writes of `summary.json` while the run goes. Default LIVE_SUMMARY_INTERVAL_MS; 0 writes after every test. */
  liveSummaryIntervalMs?: number;
}

export interface RunSuiteResult {
  /** One per started (or attempted) test, in suite order (also with shards). Ids are unique except for duplicate-id `infra` results. */
  results: TestResult[];
  notStarted: ReportNotStarted[];
  /** `input.skipped` as the reports list it (reason scrubbed), in input order. */
  skipped: ReportSkipped[];
  problems: RunProblem[];
  /**
   * The report files; absent when the run's configuration failed (`configFailed`: nothing is
   * written) and when writing them failed (then `problems` has a `reports` entry).
   */
  reports?: { junit: string; summary: string; json: string };
  /**
   * The run's configuration failed: it ended with exit code 2 before any test asked for a device.
   * Nothing was written: no report file, no artifacts dir (see the top of this file).
   */
  configFailed: boolean;
  /** What `summary.json` holds (also when it was not written): per-test verdicts, totals, cost. */
  summary: RunSummaryJson;
  /**
   * Per test id, the devices of its last attempt that leased any (one per role of a multi-device
   * test). A test that never got a device has no entry. Not in the reports: the result of
   * `apollo-run run --json` names them.
   */
  devices: Record<string, TestDevice[]>;
  budget: RunBudgetReport;
  cancelled: boolean;
  exitCode: ExitCode;
}

/**
 * Thrown by `acquireDriver` when it leased a device but could not prepare it for the test (for
 * example, the app build could not be installed on it). The test is still an `infra` error, but its
 * message is this error's own (`not run: <message>`) instead of `not run: no device: <message>`,
 * and a retry that fails this way adds a `device` problem instead of a `no-device` one.
 */
export class DeviceSetupError extends Error {
  override readonly name: string = 'DeviceSetupError';
}

/**
 * The settings of a run that are checked before anything else: `shards`, then the run's budget
 * config. Gives the run's budget, or why the configuration is invalid (a `config` problem, code
 * `settings_invalid`, and nothing runs). runSuite calls it first, and so does a dry run
 * (dry-run.ts), so both report the same problem for the same settings.
 */
export function openRunBudget(input: { shards?: number; budget?: RunBudgetConfig; signal?: AbortSignal; clock?: Clock }): { run: RunBudget } | { configError: string } {
  const shards = input.shards ?? 1;
  if (!Number.isSafeInteger(shards) || shards < 1) return { configError: `shards must be a positive integer, got ${String(shards)}` };
  try {
    return {
      run: new RunBudget({
        ...(input.budget ? { config: input.budget } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
        ...(input.clock ? { clock: input.clock } : {}),
      }),
    };
  } catch (err) {
    if (!(err instanceof BudgetConfigError)) throw err;
    return { configError: err.message };
  }
}

/** A device a test ran on. */
export interface TestDevice {
  id: string;
  platform: Platform;
  /** The device role, for a multi-device test; null for a one-device test. */
  role: string | null;
}

/** The devices of a lease, one per role. */
function leaseDevices(lease: DriverLease): TestDevice[] {
  if (lease.devices) {
    return Object.entries(lease.devices).map(([role, d]) => ({ id: d.driver.device.id, platform: d.platform ?? d.driver.device.platform, role }));
  }
  return [{ id: lease.driver.device.id, platform: lease.platform ?? lease.driver.device.platform, role: null }];
}

/** How long runSuite waits, before writing the reports, for leases that arrived after a cancel to be released. */
export const LATE_LEASE_WAIT_MS = 5_000;

/** Least time between two writes of `summary.json` while a run goes, so tests that end at once do not each rewrite it. */
export const LIVE_SUMMARY_INTERVAL_MS = 200;

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** A leased device as progress and debug lines name it: `<id> (<platform>)`, per role for a multi-device lease. */
function deviceLabel(lease: DriverLease): string {
  const one = (driver: Driver, platform?: Platform): string => `${driver.device.id} (${platform ?? driver.device.platform})`;
  if (lease.devices) return Object.entries(lease.devices).map(([role, d]) => `${role}=${one(d.driver, d.platform)}`).join(', ');
  return one(lease.driver, lease.platform);
}

/** For each leased driver that measured it: how long it took to answer after its launch. */
function readinessNote(lease: DriverLease): string {
  const drivers: [string, Driver][] = lease.devices
    ? Object.entries(lease.devices).map(([role, d]) => [`${role} `, d.driver])
    : [['', lease.driver]];
  return drivers.map(([role, { readiness }]) => (readiness
    ? `; ${role}ready ${formatMs(readiness.ms)} after launch${readiness.launchMs === undefined ? '' : ` (${formatMs(readiness.launchMs)} to start the process)`}`
      + `${readiness.attempts > 1 ? ', on the second launch' : ''}`
    : '')).join('');
}

/**
 * `summary.json` while a run goes: `start` once the run is past configuration, `update` after each
 * test, `stop` before the final reports. One write at a time, each of the state at the moment it
 * starts (`build`), at least `intervalMs` after the one before. Nothing here rejects: a failed
 * write is a debug line, and the final write is the one that reports.
 */
class LiveSummary {
  #started: Promise<void> | undefined;
  #writing: Promise<void> = Promise.resolve();
  #lastWriteAt = Number.NEGATIVE_INFINITY;
  #timer: NodeJS.Timeout | undefined;
  #dirty = false;
  #stopped = false;

  constructor(
    /** False: nothing is written or removed while the run goes (`RunSuiteInput.liveSummary`). */
    private readonly enabled: boolean,
    private readonly dir: string,
    private readonly build: () => ReportRun & { budget?: RunBudgetReport },
    private readonly intervalMs: number,
    private readonly debug: DebugLog | undefined,
  ) {}

  get started(): boolean {
    return this.#started !== undefined;
  }

  /** Make the artifacts dir this run's: see `startReports`. The same promise for every caller. */
  start(): Promise<void> {
    if (!this.enabled) return Promise.resolve();
    this.#started ??= (async () => {
      try {
        this.#lastWriteAt = performance.now();
        const file = await startReports(this.dir, this.build());
        this.debug?.(`reports: the run is past configuration: removed the previous junit.xml and summary.md, wrote ${file} (state running)`);
      } catch (err) {
        this.debug?.(`reports: writing the first summary.json to ${this.dir} failed: ${messageOf(err)}`);
      }
    })();
    return this.#started;
  }

  /** A test finished: write now, or when the last write was under `intervalMs` ago, once that time is up. */
  async update(): Promise<void> {
    if (!this.#started || this.#stopped) return;
    await this.#started;
    this.#dirty = true;
    const wait = this.#lastWriteAt + this.intervalMs - performance.now();
    if (wait > 0) {
      if (this.#timer === undefined && !this.#stopped) {
        this.#timer = setTimeout(() => {
          this.#timer = undefined;
          void this.#flush();
        }, wait);
        this.#timer.unref();
      }
      return;
    }
    await this.#flush();
  }

  #flush(): Promise<void> {
    this.#writing = this.#writing.then(async () => {
      if (!this.#dirty || this.#stopped) return;
      this.#dirty = false;
      this.#lastWriteAt = performance.now();
      try {
        const run = this.build();
        const file = await writeSummaryJson(this.dir, run);
        this.debug?.(`reports: wrote ${file} (state running, ${run.tests.length + (run.notStarted?.length ?? 0)} of ${run.tests.length + (run.notStarted?.length ?? 0) + (run.notFinished?.length ?? 0)} tests finished)`);
      } catch (err) {
        this.debug?.(`reports: writing summary.json to ${this.dir} failed: ${messageOf(err)}`);
      }
    });
    return this.#writing;
  }

  /** No more writes: one held back is dropped, one in flight is awaited. */
  async stop(): Promise<void> {
    this.#stopped = true;
    clearTimeout(this.#timer);
    this.#timer = undefined;
    await this.#started;
    await this.#writing;
  }
}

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

/** What an attempt that ran left behind: its sink and the values its `remember` steps read. */
interface Saved {
  sink: ArtifactSink | undefined;
  memory: TestMemory;
}

/** How one attempt at a test ended. */
type Attempt =
  | { kind: 'ran'; result: TestResult; artifacts: readonly string[]; saved: Saved }
  /** The run was cancelled or reached its cost limit before the attempt started. */
  | { kind: 'not-started'; why: 'budget' | 'cancelled' }
  /** Infrastructure: no device, the sink factory or startTest failed. */
  | { kind: 'not-run'; problem: NotRunKind; message: string }
  /** runTest rejected with a programmer error (recorded in `programmerError`). */
  | { kind: 'runner-error'; result: TestResult; saved: Saved };

/** Why an attempt could not run, as a problem kind. */
type NotRunKind = Extract<RunProblemKind, 'device' | 'no-device' | 'config' | 'sink'>;

/** The code of a retry that could not run (the first attempt's is the test's own `infra` result, not a problem). */
const NOT_RUN_CODES: Record<NotRunKind, ErrorCode> = {
  device: 'device_setup_failed',
  'no-device': 'device_unavailable',
  config: 'settings_invalid',
  sink: 'artifacts_write_failed',
};

/**
 * Whether a finished attempt is retried: exactly the results that count as a test failure (exit 1
 * in exit-codes.ts): `failed`, a timeout, the test's own cost or action limit, a failed setup step.
 * A stop by the run's cost limit, a cancel, infra and other errors are not about the test, so a
 * retry would not tell anything (and, for the first two, could not start).
 */
const retryable = (r: TestResult): boolean => testExitCode(r) === EXIT_FAILED;

/**
 * A retried test's replay-cache counts: `hits`, `misses`, `healQueued` and `healed` summed over
 * every attempt that ran (each attempt looks its steps up and heals on its own), so the reports
 * and budget summary count every replayed, live and healed step. `healed` is kept only when an
 * attempt has it (a SinkError's result has none). Nothing when no attempt read the cache.
 */
function cacheOver(attempts: readonly TestResult[]): Pick<TestResult, 'cache'> {
  const read = attempts.flatMap((r) => (r.cache ? [r.cache] : []));
  if (!read.length) return {};
  const sum = (count: (c: NonNullable<TestResult['cache']>) => number): number => read.reduce((n, c) => n + count(c), 0);
  return {
    cache: {
      hits: sum((c) => c.hits),
      misses: sum((c) => c.misses),
      healQueued: sum((c) => c.healQueued),
      ...(read.some((c) => c.healed !== undefined) ? { healed: sum((c) => c.healed ?? 0) } : {}),
    },
  };
}

/**
 * Whether an attempt's device is reset when its lease is released (appolo-gmd.2): when a driver
 * call may still be running on it, or the test stopped part-way and left the app in an unknown
 * state. That is a step or teardown step that had not settled (`deviceSettled: false`), any
 * `error` (a timeout, cancel, cost or action limit, a setup step that did not pass, a driver or
 * model error, a runner error), a failed verdict reached as the budget tripped (`reason` set) and
 * a teardown that stopped part-way (`teardown.status` `error`: its timer, cost cap, a driver or
 * model error, or skipped), whatever the test's own verdict. A pass, or a failed verdict on its
 * own (an assertion's or the agent's, in the steps or in teardown), leaves the device as the test
 * drove it: no reset. The spec DSL has no per-test reset option.
 */
export function needsDeviceReset(result: Pick<TestResult, 'status' | 'reason' | 'deviceSettled' | 'teardown'>): boolean {
  return !result.deviceSettled
    || result.status === 'error'
    || (result.status === 'failed' && result.reason !== undefined)
    || result.teardown?.status === 'error';
}

/** Wait for `releases` to settle, at most LATE_LEASE_WAIT_MS (a hung acquire must not hold up the reports). */
async function settleLateReleases(releases: readonly Promise<unknown>[]): Promise<void> {
  if (!releases.length) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Not unref'd: the finally below always clears it, and the run must not end while it waits.
  const cap = new Promise<void>((resolve) => { timer = setTimeout(resolve, LATE_LEASE_WAIT_MS); });
  try {
    await Promise.race([Promise.allSettled(releases), cap]);
  } finally {
    clearTimeout(timer);
  }
}

/** Run `input.tests` (in `shards` parallel workers) and write the run's reports. See the top of this file. */
export async function runSuite(input: RunSuiteInput): Promise<RunSuiteResult> {
  const clock = input.clock ?? systemClock;
  const startedAt = clock.now();
  const { signal, testOptions = {} } = input;
  const scrub = (text: string): string => (testOptions.vault ? testOptions.vault.scrub(text) : text);
  /** A suite's or a flow's own words, with secret values masked like every report text. */
  const scrubTexts = <T extends { name?: string; description?: string }>(of: T): T => ({
    ...of,
    ...(of.name !== undefined ? { name: scrub(of.name) } : {}),
    ...(of.description !== undefined ? { description: scrub(of.description) } : {}),
  });
  const flows: ReportFlow[] = [...new Map(input.tests.flatMap((t) => t.flows ?? []).map((f) => [f.flow, f])).values()]
    .sort((a, b) => a.flow.localeCompare(b.flow))
    .map(scrubTexts);
  /** The run's own problems (the caller's, config); each test's go in its slot. */
  const suiteProblems: RunProblem[] = [...(input.problems ?? [])];
  /** Per test, in suite order: what it reported. Workers fill their own slots, so order holds. */
  const slots = input.tests.map(() => ({ entries: [] as Entry[], notStarted: [] as ReportNotStarted[], problems: [] as RunProblem[] }));
  /** Releases of leases that arrived after a cancel; awaited (capped) before the reports. */
  const lateReleases: Promise<unknown>[] = [];
  let programmerError: { error: unknown } | undefined;
  /** Set once a test asks for a device: from then on the run is past configuration and writes its reports. */
  let deviceAsked = false;
  /** Per test: a worker took it; its outcome is in its slot (or it was left as not started). */
  const taken = input.tests.map(() => false);
  const finished = input.tests.map(() => false);
  /** Per test: the device of its last attempt that leased one, as the progress lines name it. */
  const lastDevice: (string | undefined)[] = input.tests.map(() => undefined);
  /** The same devices, as data (`RunSuiteResult.devices`). */
  const lastDevices: (TestDevice[] | undefined)[] = input.tests.map(() => undefined);
  const total = input.tests.length;
  const { debug } = input;
  /** Tell `progress` something; whatever it throws never changes the run. */
  const tell = <K extends keyof RunProgress>(what: K, e: Parameters<NonNullable<RunProgress[K]>>[0]): void => {
    try {
      (input.progress?.[what] as ((arg: typeof e) => void) | undefined)?.(e);
    } catch {
      // A watcher never changes the run.
    }
  };
  const say = (message: () => string): void => {
    if (!debug) return;
    try {
      debug(message());
    } catch {
      // Nor does a debug log.
    }
  };
  let run: RunBudget | undefined;

  /**
   * The run as far as it is known: the outcome of every finished test, and (while the run goes)
   * the others as not finished. A test's entry, its problems and its not-started note are read only
   * once it has finished: its problems are masked with every attempt's remembered values by then.
   */
  const snapshot = () => {
    const known = slots.filter((_, i) => finished[i]);
    const problems: RunProblem[] = [...suiteProblems, ...known.flatMap((s) => s.problems)];
    const entries = known.flatMap((s) => s.entries);
    const notStarted = known.flatMap((s) => s.notStarted);
    const notFinished = input.tests.flatMap((test, i): ReportNotFinished[] => (finished[i] ? [] : [{ testId: test.id, running: taken[i]!, ...where(test) }]));
    const results = entries.map((e) => e.result);
    const budgetEntries: (TestBudgetReport | NotStartedTest)[] = [
      ...entries.flatMap((e) => (e.limits ? [testBudgetReport(e.result, e.limits)] : [])),
      ...notStarted,
    ];
    const skipped = (input.skipped ?? []).map(({ test, reason, noDevice }): ReportSkipped => ({ testId: test.id, reason: scrub(reason), ...where(test), ...(noDevice ? { noDevice } : {}) }));
    const budget: RunBudgetReport = {
      ...runBudgetReport(budgetEntries, run ?? { maxCostUsd: input.budget?.maxCostUsdPerRun ?? Infinity }),
      ...(skipped.length ? { platformSkipped: skipped.length } : {}),
    };
    const reportRun = {
      suiteName: input.suiteName,
      ...(input.suite ? { suite: scrubTexts(input.suite) } : {}),
      ...(flows.length ? { flows } : {}),
      tests: entries.map((e): ReportTest => ({ ...e.result, ...where(e.test), ...(e.artifacts ? { artifacts: e.artifacts } : {}) })),
      notStarted,
      skipped,
      ...(input.notRerun?.length ? { notRerun: input.notRerun } : {}),
      // Every problem known so far (a failed report write is added after): CI sees them in the reports.
      problems: [...problems],
      startedAt,
      durationMs: clock.now() - startedAt,
      ...(input.filePathPrefix !== undefined ? { filePathPrefix: input.filePathPrefix } : {}),
      budget,
      ...(notFinished.length ? { state: 'running' as const, notFinished } : {}),
    };
    return { reportRun, results, notStarted, problems, skipped, budget };
  };
  const live = new LiveSummary(
    input.liveSummary === true,
    input.artifactsDir,
    // While the run goes the summary says so, also in the moment between its last test and its final reports.
    () => ({ ...snapshot().reportRun, state: 'running' }),
    input.liveSummaryIntervalMs ?? LIVE_SUMMARY_INTERVAL_MS,
    debug ? (message) => say(() => message) : undefined,
  );

  /** Tell `progress` how test `i` ended: its reported result over every attempt, or why it did not start. */
  const tellFinished = (i: number): void => {
    if (!input.progress?.testFinished) return;
    const test = input.tests[i]!;
    const at = { test, position: i + 1, total };
    const entry = slots[i]!.entries[0];
    if (entry) {
      const r = entry.result;
      tell('testFinished', {
        ...at,
        status: statusLabel(r),
        type: r.status === 'failed' ? failureType(r) : r.status === 'error' ? errorType(r) : null,
        message: r.message,
        durationMs: testDuration(r),
        costUsd: testCost(r),
        attempts: r.attempts ?? 1,
        ...(lastDevice[i] !== undefined ? { device: lastDevice[i] } : {}),
      });
      return;
    }
    const not = slots[i]!.notStarted[0];
    if (not) tell('testFinished', { ...at, status: 'skipped', type: not.notStarted, message: notStartedText(not), durationMs: null, costUsd: null, attempts: null });
  };

  /**
   * What the run budget, acquires and tests watch: the caller's signal, plus an abort of the tests
   * in flight on other shards when one of them hits a programmer error.
   */
  const runController = new AbortController();
  const onCallerAbort = (): void => runController.abort(signal?.reason);
  if (signal?.aborted) runController.abort(signal.reason);
  else signal?.addEventListener('abort', onCallerAbort, { once: true });
  try {
    const runSignal = runController.signal;
    const recordProgrammerError = (error: unknown): void => {
      programmerError ??= { error };
      runController.abort(new Error('run aborted: runner error in another test'));
    };

    const addInfra = (i: number, test: CompiledTest, message: string, limits?: EffectiveBudget): TestResult => {
      const result = infraResult(test, scrub(message));
      slots[i]!.entries.push({ test, result, ...(limits ? { limits } : {}) });
      return result;
    };
    const skip = (i: number, test: CompiledTest, why: NotStartedTest['notStarted']): void => {
      slots[i]!.notStarted.push({ testId: test.id, notStarted: programmerError ? 'aborted' : why, ...where(test) });
    };
    const sinkProblem = (i: number, test: CompiledTest, err: unknown): void => {
      slots[i]!.problems.push({ kind: 'sink', code: 'artifacts_write_failed', testId: test.id, message: scrub(`artifact sink failed for test ${test.id}: ${messageOf(err)}`) });
    };

    /** `acquireDriver`, raced against the run signal; a lease that arrives after a cancel is released. */
    const acquire = async (test: CompiledTest): Promise<Acquired> => {
      if (runSignal.aborted) return { cancelled: true };
      if (!deviceAsked) {
        deviceAsked = true;
        tell('runStarted', { total, shards: input.shards ?? 1 });
      }
      // Past configuration: the artifacts dir becomes this run's while the device is asked for, and
      // is this run's before the lease is handed on (so before any test starts).
      const dirReady = live.start();
      const askedAt = clock.now();
      say(() => `lease: test ${test.id} asks for a device`);
      const pending: Promise<Acquired> = (async () => ({ lease: await input.acquireDriver(test, runSignal) }))()
        .catch((error: unknown) => ({ error }));
      let onAbort!: () => void;
      const aborted = new Promise<Acquired>((resolve) => {
        onAbort = () => resolve({ cancelled: true });
        runSignal.addEventListener('abort', onAbort, { once: true });
      });
      try {
        const first = await Promise.race([pending, aborted]);
        if ('cancelled' in first) {
          // Nobody will use this lease: give it back when (if) it arrives.
          lateReleases.push(pending.then((a) => ('lease' in a ? a.lease.release({ reset: false }) : undefined)).catch(() => {}));
          say(() => `lease: test ${test.id} gave up waiting for a device: the run was cancelled`);
        } else if ('lease' in first) {
          const { lease } = first;
          say(() => `lease: test ${test.id} got ${deviceLabel(lease)} after ${formatMs(clock.now() - askedAt)} (driver started${readinessNote(lease)})`);
        } else if ('error' in first) {
          const { error } = first;
          say(() => `lease: test ${test.id} got no device after ${formatMs(clock.now() - askedAt)}: ${messageOf(error)}`);
        }
        await dirReady;
        return first;
      } finally {
        runSignal.removeEventListener('abort', onAbort);
      }
    };

    const shards = input.shards ?? 1;
    say(() => `run: ${total} test${total === 1 ? '' : 's'}, ${String(shards)} at once, artifacts in ${input.artifactsDir}`);
    const opened = openRunBudget({ shards, ...(input.budget ? { budget: input.budget } : {}), signal: runSignal, clock });
    const configError = 'configError' in opened ? opened.configError : undefined;
    if ('run' in opened) run = opened.run;
    if (configError !== undefined) {
      suiteProblems.push({ kind: 'config', code: 'settings_invalid', message: configError });
      for (const [i, test] of input.tests.entries()) addInfra(i, test, `not run: ${configError}`);
    }
    // --debug: every model call as the run's meter records it. No listener without it.
    const unsubscribe = debug && run ? run.meter.onRecord((record) => say(() => debugCallLine(record))) : undefined;

    /**
     * One attempt at `test`: lease a device, start a fresh test budget (under `budgetId`), open the
     * sink in `dir`, run it, release the device. Never throws: a programmer error is recorded in
     * `programmerError` and returned as `runner-error`.
     */
    const runAttempt = async (
      rb: RunBudget,
      i: number,
      test: CompiledTest,
      budgetId: string,
      dir: () => string,
      /** Masks the values earlier attempts of the test remembered (undefined when they remembered none). */
      earlier: ((text: string) => string) | undefined,
      /** Called once the attempt will run: its device is leased, its budget started and its sink made. */
      starting: (lease: DriverLease, budget: TestBudget) => void,
    ): Promise<Attempt> => {
      const acquired = await acquire(test);
      if ('cancelled' in acquired) return { kind: 'not-started', why: 'cancelled' };
      if ('error' in acquired) {
        if (runSignal.aborted) return { kind: 'not-started', why: 'cancelled' };
        if (acquired.error instanceof DeviceSetupError) return { kind: 'not-run', problem: 'device', message: `not run: ${acquired.error.message}` };
        return { kind: 'not-run', problem: 'no-device', message: `not run: no device: ${messageOf(acquired.error)}` };
      }
      const { lease } = acquired;
      for (const w of lease.stepWarnings ?? []) slots[i]!.problems.push({ kind: 'spec', code: 'load_warning', testId: test.id, message: scrub(w), warning: true });
      // What runs on the devices this attempt got: the budget, the sink and runTest see only that.
      const planned = testForPlatforms(test, (role) => {
        const device = role === undefined ? lease : lease.devices?.[role];
        return device?.platform ?? device?.driver.device?.platform;
      });
      let reset = false;
      try {
        const emptied = noStepLeft(test, planned);
        if (emptied !== undefined) return { kind: 'not-run', problem: 'config', message: `not run: ${emptied}` };
        let budget: TestBudget;
        try {
          budget = rb.startTest({ ...planned, id: budgetId });
        } catch (err) {
          if (err instanceof RunBudgetExhaustedError) return { kind: 'not-started', why: err.reason };
          return { kind: 'not-run', problem: 'config', message: `not run: ${messageOf(err)}` };
        }
        let sink: ArtifactSink | undefined;
        try {
          sink = input.sink?.(planned, dir());
        } catch (err) {
          budget.dispose();
          return { kind: 'not-run', problem: 'sink', message: `not run: artifact sink could not be created: ${messageOf(err)}` };
        }
        // Tracks whether runTest got as far as `finish`, so a programmer error finishes the sink only if it did not.
        let finishCalled = false;
        const tracked: ArtifactSink = {
          ...(sink?.onEvent ? { onEvent: (e) => sink.onEvent?.(e) } : {}),
          // Only a sink that keeps or deletes the videos gets them recorded (runTest checks it).
          ...(sink?.handlesVideo === true ? { handlesVideo: true } : {}),
          finish: (r, saved) => {
            finishCalled = true;
            // A value an earlier attempt remembered can be in this one's messages too: the sink (and
            // a live observer behind it) gets the result masked with those values as well. The
            // files it stored are masked with them once the attempts end (remaskAll).
            return sink?.finish(earlier ? redactDeep(r, earlier) : r, saved);
          },
        };
        let networkCapture: NetworkCaptureHook | undefined;
        if (input.networkCapture) {
          try {
            networkCapture = input.networkCapture(planned, dir());
          } catch (err) {
            networkCapture = { start: () => Promise.reject(err instanceof Error ? err : new Error(String(err))) };
          }
        }
        // `recordVideo`: the attempt's videos go next to its events (a dir that cannot be named is a recording warning).
        let artifactsDir: string | undefined;
        if (testOptions.recordVideo) {
          try {
            artifactsDir = dir();
          } catch {
            artifactsDir = undefined;
          }
        }
        // The attempt's memory: still here after a runner error, and for the other attempts' sinks (remask).
        const memory = new TestMemory();
        const saved: Saved = { sink, memory };
        starting(lease, budget);
        let result: TestResult;
        try {
          result = await runTest({
            ...testOptions,
            ...(networkCapture ? { networkCapture } : {}),
            ...(artifactsDir !== undefined ? { artifactsDir } : {}),
            memory,
            test: planned,
            driver: lease.driver,
            llm: (meter, hooks) => input.llm(meter, planned, hooks),
            budget,
            sink: tracked,
            ...(lease.platform ? { platform: lease.platform } : {}),
            ...(lease.appIds ? { appIds: lease.appIds } : {}),
            ...(lease.devices ? { devices: lease.devices } : {}),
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
            recordProgrammerError(err);
            const infra = infraResult(test, scrub(memory.redact(`runner error: ${messageOf(err)}`)), spent);
            if (sink && !finishCalled) {
              try {
                // The events the sink stored before the error can hold what `remember` steps read:
                // it masks them as runTest's own `finish` would have had it.
                await sink.finish(earlier ? redactDeep(infra, earlier) : infra, memory.size ? { redactMemory: (t) => memory.redact(t), memoryKeys: memory.names() } : undefined);
              } catch (finishErr) {
                sinkProblem(i, test, finishErr);
              }
            }
            return { kind: 'runner-error', result: infra, saved };
          }
          result = err.result;
          slots[i]!.problems.push({ kind: 'sink', code: 'artifacts_write_failed', testId: test.id, message: scrub(err.message) });
        }
        let artifacts: readonly string[] | undefined;
        try {
          artifacts = sink?.artifacts?.();
        } catch (err) {
          sinkProblem(i, test, err);
        }
        const attempt = budgetId === test.id ? '' : ` (attempt ${budgetId.slice(test.id.length + 1)})`;
        if (result.network?.problem !== undefined) {
          slots[i]!.problems.push({ kind: 'network', code: 'network_capture_incomplete', testId: test.id, message: scrub(`network capture of test ${test.id}${attempt}: ${result.network.problem}`) });
        }
        // A teardown that ran and did not pass: the verdict stands, and the run says so. A cancel alone is not a failure.
        const { teardown } = result;
        if (teardown && teardown.status !== 'passed' && !teardown.skipped && (teardown.reason !== 'cancelled' || teardown.stepFailed)) {
          slots[i]!.problems.push({ kind: 'teardown', code: 'teardown_failed', testId: test.id, message: scrub(`teardown of test ${test.id}${attempt} failed; its result stands: ${teardown.message}`), warning: true });
        }
        // A step that passed but did less than it reads like: the verdict stands, and the run says so.
        for (const step of [...result.steps, ...(teardown?.steps ?? [])]) {
          if (step.warning === undefined) continue;
          slots[i]!.problems.push({ kind: 'spec', code: 'push_not_delivered', testId: test.id, message: scrub(`test ${test.id}${attempt}: ${step.warning}`), warning: true });
        }
        reset = needsDeviceReset(result);
        return { kind: 'ran', result, artifacts: [...(artifacts ?? [])], saved };
      } finally {
        say(() => `release: ${deviceLabel(lease)} after test ${test.id}${reset ? ', with a reset' : ''}`);
        try {
          const released = await lease.release({ reset });
          for (const w of released?.warnings ?? []) slots[i]!.problems.push({ kind: 'device', code: 'device_quarantined', testId: test.id, message: scrub(w), warning: true });
        } catch (err) {
          slots[i]!.problems.push({ kind: 'device', code: 'device_release_failed', testId: test.id, message: scrub(`releasing the device for test ${test.id} failed: ${messageOf(err)}`) });
          say(() => `release: ${deviceLabel(lease)} failed: ${messageOf(err)}`);
        }
      }
    };

    const seen = new Set<string>();
    const duplicate = input.tests.map((t) => {
      const dup = seen.has(t.id);
      seen.add(t.id);
      return dup;
    });

    /** Test `i` with its retries; its outcome goes in `slots[i]`. Never throws (see runAttempt). */
    const runOne = async (run: RunBudget, i: number, test: CompiledTest): Promise<void> => {
      if (duplicate[i]) {
        addInfra(i, test, `not run: duplicate test id ${test.id} (ids must be unique in a run)`);
        return;
      }
      if (!run.canStartTest()) {
        skip(i, test, runSignal.aborted ? 'cancelled' : 'budget');
        return;
      }
      let limits: EffectiveBudget;
      try {
        limits = run.resolve(test);
      } catch (err) {
        addInfra(i, test, `not run: ${messageOf(err)}`);
        return;
      }
      const retries = input.retries ?? test.retries;
      const maxAttempts = 1 + (Number.isSafeInteger(retries) && retries > 0 ? Math.min(retries, MAX_RETRIES) : 0);
      /** Every attempt that ran, in order; `kept` indexes the one that is reported. */
      const ran: TestResult[] = [];
      /** Every attempt that got a sink and a memory (also one that hit a runner error): its artifacts once read. */
      const done: { saved: Saved; artifacts?: string[] }[] = [];
      const artifactsOf = (): string[] => done.flatMap((d) => d.artifacts ?? []);
      let kept = -1;
      /**
       * Once the test's attempts are over: a value one attempt read can be on screen in another
       * (one that failed before its `remember` step), so every attempt whose own memory lacks a
       * value another attempt remembered has its saved files masked again with all of them
       * (`ArtifactSink.remask`), and its artifacts read again (withheld screenshots are gone).
       * Returns the redact of every value, or undefined when no attempt lacks one.
       */
      const remaskAll = async (): Promise<((text: string) => string) | undefined> => {
        if (done.length < 2) return undefined;
        const union = TestMemory.union(done.map((d) => d.saved.memory));
        if (done.every((d) => d.saved.memory.masksAll(union))) return undefined;
        const redact = (text: string): string => union.redact(text);
        const keys = union.names();
        for (const d of done) {
          const sink = d.saved.sink;
          if (!sink?.remask || d.saved.memory.masksAll(union)) continue;
          try {
            await sink.remask(redact, keys);
          } catch (err) {
            sinkProblem(i, test, err);
          }
          if (d.artifacts) {
            try {
              d.artifacts = [...(sink.artifacts?.() ?? [])];
            } catch (err) {
              sinkProblem(i, test, err);
            }
          }
        }
        // The test's problems (its slot holds only its own) were formatted from the attempts'
        // results as they ended (a retry's error message, a network or sink problem): masked with
        // every value too, before anything reports them (summary.json, JUnit, stderr, an MCP run's log).
        for (const p of slots[i]!.problems) p.message = redact(p.message);
        return redact;
      };
      /** The reported result, with every attempt's remembered values masked (its earlier attempts' messages too). */
      const masked = (result: TestResult, redact: ((text: string) => string) | undefined): TestResult => (redact ? redactDeep(result, redact) : result);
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
          ...cacheOver([result, ...others]),
          ...(retryStop?.runLimit ? { retryStoppedByRunLimit: true } : {}),
        };
      };
      for (let n = 1; n <= maxAttempts; n++) {
        // A retry starts only when the run could start a new test: not after a cancel or once the
        // run's cost limit is reached. The failed attempt's result then stands.
        if (n > 1 && !run.canStartTest()) break;
        const segments = test.id.split('/');
        const dir = (): string => {
          const root = n === 1 ? path.join(input.artifactsDir, 'tests') : path.join(input.artifactsDir, 'attempts', String(n));
          // safeJoin only checks that the test's dir stays inside: it answers with the real path, and
          // behind a symlink (/var on macOS) that would give reports paths outside the artifacts dir as named.
          safeJoin(root, ...segments);
          return path.join(root, ...segments);
        };
        const before = TestMemory.union(done.map((d) => d.saved.memory));
        const previous = ran.at(-1);
        const starting = (lease: DriverLease, budget: TestBudget): void => {
          const started: AttemptStarted = {
            test, position: i + 1, total, attempt: n, maxAttempts, device: deviceLabel(lease),
            ...(previous ? { previous: { status: previous.status, message: previous.message, durationMs: previous.durationMs } } : {}),
          };
          lastDevice[i] = started.device;
          lastDevices[i] = leaseDevices(lease);
          say(() => `test ${test.id}: attempt ${n} of ${maxAttempts} starts on ${started.device} `
            + `(limits: ${formatMs(limits.timeoutMs)}, $${String(limits.maxCostUsd)}, ${String(limits.maxActionsPerTest)} actions; meter id ${budget.testId})`);
          tell('attemptStarted', started);
        };
        const attempt = await runAttempt(run, i, test, n === 1 ? test.id : `${test.id}#${n}`, dir, before.size ? (text) => before.redact(text) : undefined, starting);
        if (attempt.kind === 'ran' || attempt.kind === 'runner-error') {
          const r = attempt.result;
          say(() => `test ${test.id}: attempt ${n} ended: ${r.status}${r.reason ? ` (${r.reason}${r.budgetScope ? `: ${r.budgetScope}` : ''})` : ''} `
            + `in ${formatMs(r.durationMs)}, ${r.actionsUsed} actions, $${(r.meteredCostUsd + (r.teardown?.costUsd ?? 0)).toFixed(4)}: ${r.message}`);
        } else {
          say(() => `test ${test.id}: attempt ${n} did not run: ${attempt.kind === 'not-started' ? attempt.why : attempt.message}`);
        }
        if (attempt.kind === 'runner-error') {
          // Earlier attempts' messages, spend and artifacts stay with the test; the workers stop
          // taking tests and the ones not reached are recorded as `aborted` below.
          done.push({ saved: attempt.saved });
          const redact = await remaskAll();
          const artifacts = artifactsOf();
          slots[i]!.entries.push({ test, result: masked(merged(attempt.result, n, ran, ran), redact), limits, ...(artifacts.length ? { artifacts } : {}) });
          return;
        }
        if (attempt.kind !== 'ran') {
          if (n === 1) {
            if (attempt.kind === 'not-started') skip(i, test, attempt.why);
            else addInfra(i, test, attempt.message, limits);
            return;
          }
          // A retry that could not start keeps the last attempt's result. Cancel and the run's
          // cost limit are already in the report; an infrastructure failure is a run problem.
          if (attempt.kind === 'not-run') {
            slots[i]!.problems.push({ kind: attempt.problem, code: NOT_RUN_CODES[attempt.problem], testId: test.id, message: scrub(`retry ${n - 1} of test ${test.id} ${attempt.message}`) });
          }
          break;
        }
        ran.push(attempt.result);
        done.push({ saved: attempt.saved, artifacts: [...attempt.artifacts] });
        if (n > 1 && ![EXIT_OK, EXIT_FAILED].includes(testExitCode(attempt.result))) {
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
          slots[i]!.problems.push({ kind: 'retry', code: 'retry_incomplete', testId: test.id, message: retryStop.message, exitCode: testExitCode(r) });
          break;
        }
        kept = ran.length - 1;
        // runAttempt has already released (and, if needed, reset) this attempt's device.
        if (!retryable(attempt.result)) break;
        say(() => (n < maxAttempts
          ? `test ${test.id}: attempt ${n} failed, retrying (retry ${n} of ${maxAttempts - 1})`
          : `test ${test.id}: attempt ${n} failed and no retry is left${maxAttempts > 1 ? '' : ' (retries: 0)'}`));
      }
      const redact = await remaskAll();
      if (kept < 0) return;
      const result = masked(merged(ran[kept]!, ran.length, ran.filter((_, j) => j !== kept), ran.slice(0, kept)), redact);
      const artifacts = artifactsOf();
      slots[i]!.entries.push({ test, result, limits, ...(artifacts.length ? { artifacts } : {}) });
    };

    if (run) {
      const rb = run;
      let next = 0;
      // Each worker takes the next test in suite order until the list is done or a programmer error
      // stops the run. A worker never throws: anything runOne lets escape is a programmer error too.
      const worker = async (): Promise<void> => {
        while (!programmerError && next < input.tests.length) {
          const i = next++;
          taken[i] = true;
          try {
            await runOne(rb, i, input.tests[i]!);
          } catch (err) {
            recordProgrammerError(err);
          }
          finished[i] = true;
          tellFinished(i);
          // The test's verdict is on disk before this worker takes its next test.
          await live.update();
        }
      };
      await Promise.all(Array.from({ length: Math.min(shards, input.tests.length) }, worker));
      for (let i = next; i < input.tests.length; i++) {
        skip(i, input.tests[i]!, 'aborted');
        finished[i] = true;
        tellFinished(i);
      }
    } else {
      // An invalid run configuration: every test already has its `infra` result, and nothing ran.
      finished.fill(true);
    }
    await settleLateReleases(lateReleases);
    unsubscribe?.();
    // No write of the live summary after this: the final reports are the last thing written.
    await live.stop();

    const { reportRun: knownRun, results, notStarted, problems, skipped, budget } = snapshot();
    const cancelled = signal?.aborted ?? false;
    const reportRun = {
      ...knownRun,
      // What the run's exit code is unless writing these reports fails.
      exitCode: exitCodeFor({ tests: results, notStarted, cancelled, problems }, { strict: input.strict ?? false }),
    };
    const summary = runSummaryJson(reportRun);
    // A configuration error (exit 2 before any test asked for a device) writes nothing: an earlier
    // run's reports stay as they were, and no artifacts dir is created.
    const configFailed = !deviceAsked && reportRun.exitCode === EXIT_CONFIG;
    let reports: RunSuiteResult['reports'];
    if (!configFailed) {
      // A run that never asked for a device (cancelled before its first test, or with no test to
      // start) makes the directory its own here, the same way: the previous junit.xml and summary.md
      // go before anything of this run is written. A no-op for a run that did.
      await live.start();
      try {
        reports = await writeReports(input.artifactsDir, reportRun, input.reportOptions);
        say(() => `reports: wrote ${reports!.junit}, ${reports!.summary} and ${reports!.json} (state done, exit code ${reportRun.exitCode})`);
      } catch (err) {
        problems.push({ kind: 'reports', code: 'reports_write_failed', message: scrub(`writing reports to ${input.artifactsDir} failed: ${messageOf(err)}`) });
        say(() => `reports: writing to ${input.artifactsDir} failed: ${messageOf(err)}`);
      }
    } else {
      say(() => 'reports: none written (the configuration failed before any test asked for a device)');
    }

    if (programmerError) throw programmerError.error;
    // Skipped tests are not passed: by themselves they never change the exit code.
    const exitCode = exitCodeFor({ tests: results, notStarted, cancelled, problems }, { strict: input.strict ?? false });
    const devices: Record<string, TestDevice[]> = {};
    // A duplicate id never leased a device, so the first test of an id keeps its entry.
    for (const [i, test] of input.tests.entries()) if (lastDevices[i] && !Object.hasOwn(devices, test.id)) devices[test.id] = lastDevices[i];
    return { results, notStarted, skipped, problems, ...(reports ? { reports } : {}), configFailed, summary, devices, budget, cancelled, exitCode };
  } finally {
    signal?.removeEventListener('abort', onCallerAbort);
    // Also on a throw: no timer of the live summary outlives the run.
    void live.stop();
  }
}

/** A duration for a debug line: milliseconds under a second, else seconds to one decimal. */
function formatMs(ms: number): string {
  if (!Number.isFinite(ms)) return 'no limit';
  return ms < 1000 ? `${Math.max(0, Math.round(ms))}ms` : `${(ms / 1000).toFixed(1)}s`;
}
