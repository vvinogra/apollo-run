/**
 * `apollo-run run`: parse its flags and run the tests. Loaded only when `run` is the command, so the
 * runner, the device drivers and the model clients cost `--version`, `--help` and usage errors nothing.
 */
import { SignalCleanup } from '@apollo-run/devices';
import path from 'node:path';
import {
  ALLOW_NAMES,
  LastFailedError,
  MAX_SHARDS,
  codedError,
  dryRunFromOptions,
  emptyRunPlan,
  emptyRunResult,
  errorCodeEntry,
  problemExitCode,
  readLastFailed,
  reportLines,
  runFromOptions,
  runResultJson,
  type ErrorCode,
  type LastFailed,
  type RunFromOptions,
  type RunFromOptionsDeps,
  type RunProblem,
} from '@apollo-run/runner';
import { MAX_RETRIES } from '@apollo-run/spec';
import { parseAllowFlag } from './allow.js';
import { EXIT_USAGE, UsageError, codeLine, commandError, errorText, nonEmpty, parseFlags, tagList, type CodedShownError } from './args.js';
import type { CliDeps, CliPool, Output } from './main.js';
import { createRunOutput, type DebugLog } from './output.js';
import { defaultCreatePool } from './pool.js';
import { RUN_FLAGS } from './run-flags.js';
import { formatRunPlan } from './run-plan-text.js';

/** The second Ctrl-C: 128 + SIGINT. */
export const EXIT_INTERRUPTED = 130;
/** On the second signal, how long the device pool gets to release its devices before the process exits. */
export const RELEASE_ON_EXIT_MS = 2_000;

/**
 * `apollo-run run`'s options: what runFromOptions takes (`paths` are the positionals), plus `--help`,
 * `--last-failed` (the CLI reads the previous summary and hands its tests to runFromOptions),
 * `--debug` (the entry makes the debug log from it), `--json` and `--dry-run`.
 */
export interface RunOptions extends Omit<RunFromOptions, 'lastFailed'> {
  paths: string[];
  help: boolean;
  /** `--last-failed`: only the tests that did not pass in the previous run. */
  lastFailed?: boolean;
  /** `--debug`: debug lines on stderr (APOLLO_DEBUG does the same). */
  debug?: boolean;
  /**
   * `--json`: stdout carries exactly one JSON document, written when the command ends: the run's
   * result, or its plan with `--dry-run`. Everything a person reads goes to stderr.
   */
  json?: boolean;
  /** `--dry-run`: resolve the run and print its plan. Nothing is leased, installed, called or written. */
  dryRun?: boolean;
}

/** Plain decimals only: Number() would also take `0x10`, `1e-9`, `0b1`, ` 5 ` and `Infinity`. */
const DECIMAL = /^\d+(\.\d+)?$/;
const INTEGER = /^\d+$/;

function positiveNumber(flag: string, raw: string | undefined, integer = false): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!(integer ? INTEGER : DECIMAL).test(raw) || !Number.isFinite(n) || n <= 0 || (integer && !Number.isSafeInteger(n))) {
    throw new UsageError(`--${flag} must be a positive ${integer ? 'integer' : 'number'}, got "${raw}"`);
  }
  return n;
}

function retryCount(flag: string, raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!INTEGER.test(raw) || !Number.isSafeInteger(n) || n > MAX_RETRIES) {
    throw new UsageError(`--${flag} must be an integer from 0 to ${MAX_RETRIES}, got "${raw}"`);
  }
  return n;
}

/** Most tests one run drives at once (`--shards`). */
export { MAX_SHARDS };

function shardCount(flag: string, raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!INTEGER.test(raw) || !Number.isSafeInteger(n) || n < 1 || n > MAX_SHARDS) {
    throw new UsageError(`--${flag} must be an integer from 1 to ${MAX_SHARDS}, got "${raw}"`);
  }
  return n;
}

function oneOf<T extends string>(flag: string, raw: string | undefined, allowed: readonly T[]): T | undefined {
  if (raw === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(raw)) throw new UsageError(`--${flag} must be one of ${allowed.join(', ')}, got "${raw}"`);
  return raw as T;
}

/** Parse `apollo-run run` arguments. Throws UsageError, with a message fit to print after `apollo-run run: `. */
export function parseRunArgs(args: readonly string[]): RunOptions {
  const { values, positionals } = parseFlags({ args: [...args], options: RUN_FLAGS, allowPositionals: true, strict: true });
  const opts: RunOptions = {
    paths: positionals,
    profile: oneOf('profile', values.profile, ['flash', 'pro'] as const) ?? 'flash',
    strict: values.strict ?? false,
    ...(values['verify-expected'] ? { verifyExpected: true } : {}),
    ...(values['fail-on-no-device'] ? { failOnNoDevice: true } : {}),
    artifacts: nonEmpty('artifacts', values.artifacts) ?? 'artifacts',
    cache: oneOf('cache', values.cache, ['replay', 'update', 'off'] as const) ?? 'replay',
    install: !values['no-install'],
    ...(values['capture-network'] ? { captureNetwork: true } : {}),
    recordVideo: values['record-video'] ?? false,
    ...(values['last-failed'] ? { lastFailed: true } : {}),
    ...(values.quiet ? { quiet: true } : {}),
    ...(values.debug ? { debug: true } : {}),
    ...(values.json ? { json: true } : {}),
    ...(values['dry-run'] ? { dryRun: true } : {}),
    help: values.help ?? false,
  };
  const suite = nonEmpty('suite', values.suite);
  const tags = tagList('tag', values.tag);
  const excludeTags = tagList('exclude-tag', values['exclude-tag']);
  const env = nonEmpty('env', values.env);
  const maxCostUsd = positiveNumber('max-cost-usd', values['max-cost-usd']);
  const maxRunCostUsd = positiveNumber('max-run-cost-usd', values['max-run-cost-usd']);
  const timeoutS = positiveNumber('timeout-s', values['timeout-s']);
  const maxActions = positiveNumber('max-actions', values['max-actions'], true);
  const retries = retryCount('retries', values.retries);
  const shards = shardCount('shards', values.shards);
  const platform = oneOf('platform', values.platform, ['android', 'ios'] as const);
  const devices = values.device?.map((d) => nonEmpty('device', d) as string);
  if (devices && new Set(devices).size !== devices.length) throw new UsageError('--device names the same device twice');
  const models = nonEmpty('models', values.models);
  let allow;
  try {
    allow = parseAllowFlag(values.allow);
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
  return {
    ...opts,
    ...(suite !== undefined ? { suite } : {}),
    ...(tags ? { tags } : {}),
    ...(excludeTags ? { excludeTags } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
    ...(maxRunCostUsd !== undefined ? { maxRunCostUsd } : {}),
    ...(timeoutS !== undefined ? { timeoutS } : {}),
    ...(maxActions !== undefined ? { maxActions } : {}),
    ...(retries !== undefined ? { retries } : {}),
    ...(shards !== undefined ? { shards } : {}),
    ...(platform ? { platform } : {}),
    ...(devices?.length ? { devices } : {}),
    ...(models !== undefined ? { models } : {}),
    ...(allow ? { allow } : {}),
  };
}

/**
 * `--last-failed`: the tests of the previous run that did not pass, from summary.json in the
 * artifacts dir. Reads only; the caller reports a LastFailedError as the error `no_previous_run`.
 */
function previousRun(opts: RunOptions, cwd: string): Promise<LastFailed> {
  return readLastFailed(path.resolve(cwd, opts.artifacts), { strict: opts.strict, shown: path.join(opts.artifacts, 'summary.json') });
}

/** A document as `--json` prints it. */
const jsonText = (document: unknown): string => `${JSON.stringify(document, null, 2)}\n`;

/** A problem as a run's result or plan lists it: an error with its code, and whether it is only a warning. */
type ListedProblem = CodedShownError & { warning: boolean };

/**
 * A terminal that hung up fails every later write to it with EIO. A pipe fails with EPIPE once its
 * reader is gone: the signal that stops a run ends the reader too (`| tee`), or the reader has seen
 * enough (`| head`). With no listener either one would end the process, in the middle of releasing
 * the devices. `readerGone` is called on each EPIPE.
 */
function outliveLostOutput(stream: Output, readerGone: () => void): void {
  stream.on?.('error', (error) => {
    if (error.code === 'EIO') return;
    if (error.code !== 'EPIPE') throw error;
    readerGone();
  });
}

/**
 * Run the tests `opts` select, or with `--dry-run` print the plan of that run: returns the exit
 * code. Calls `deps.exit` on a second Ctrl-C only. `debug` gets the run's debug lines (`--debug`,
 * APOLLO_DEBUG).
 *
 * What is printed, and where (openspec/specs/ci-reporting and cli-setup):
 * - Without `--json`: the informational lines, the budget summary and the report paths (or the
 *   plan) on stdout; progress lines, warnings, errors and the next steps on stderr.
 * - With `--json`: stdout gets exactly one JSON document, written last: the run's result, the plan,
 *   or the error document when there is no run to report. Every line above goes to stderr.
 * An error is `apollo-run run: <message>` and its hint on the next line; the exit code is the
 * process's, never a line of text.
 */
export async function runCommand(opts: RunOptions, deps: CliDeps, debug?: DebugLog): Promise<number> {
  const { env, cwd } = deps;
  const { lastFailed: wantsLastFailed, json, dryRun, ...runOptions } = opts;
  /** Where the one JSON document goes; undefined without `--json`. */
  const jsonOut = json ? deps.stdout : undefined;
  /** Where the lines a run prints on stdout go: stderr with `--json`. */
  const text = json ? deps.stderr : deps.stdout;
  let lastFailed: LastFailed | undefined;
  if (wantsLastFailed) {
    // Before anything else: a summary that cannot be used is an error, and nothing is written.
    try {
      lastFailed = await previousRun(opts, cwd);
    } catch (err) {
      if (!(err instanceof LastFailedError)) throw err;
      return commandError({ stderr: deps.stderr, json: jsonOut, debug }, 'run', codedError('no_previous_run', err.message, err.hint), EXIT_USAGE);
    }
    debug?.(`last-failed: read ${lastFailed.from}: ${lastFailed.tests.length} of ${lastFailed.total} tests did not pass${lastFailed.unfinished ? '; that run did not end' : ''}`);
    if (lastFailed.tests.length === 0) {
      // Nothing to run is not an error, and the previous reports stay as they are.
      const flaky = opts.strict ? '' : ' (a flaky test counts as passed without --strict)';
      const message = `nothing to run: ${lastFailed.total === 0 ? 'the previous run had no tests' : `no test of the previous run failed${flaky}`} (${lastFailed.from})`;
      text.write(`last-failed: ${message}\n`);
      jsonOut?.write(jsonText(
        dryRun
          ? emptyRunPlan({ ...runOptions, lastFailed }, { message, cwd }).plan
          : emptyRunResult({ message, artifactsDir: path.resolve(cwd, opts.artifacts), cwd }),
      ));
      return 0;
    }
  }
  // Progress lines and the status line; every write of the run goes through it, so the status line
  // is erased before a line is printed and never ends up inside one.
  const output = createRunOutput({ stdout: text, stderr: deps.stderr, env, ...(opts.quiet ? { quiet: true } : {}), ...(debug ? { debug: true } : {}) });
  const { stdout, stderr } = output;
  // Names only the MCP server's host mode reads: given to a run, they grant nothing.
  const hostOnly = (opts.allow ?? []).filter((name) => ALLOW_NAMES[name] === null);
  if (hostOnly.length) stderr.write(`warning: --allow ${hostOnly.join(', ')} changes nothing in a run: only the MCP server's host mode reads it\n`);
  const createPool = deps.createPool ?? defaultCreatePool;
  const controller = new AbortController();

  let pool: CliPool | undefined;
  // One releaseAll per run: started by a second signal or by the finally block, reused by the other.
  let releasing: Promise<void> | undefined;
  const releaseOnce = (): Promise<void> => {
    releasing ??= Promise.resolve()
      .then(() => pool?.releaseAll?.())
      .catch(() => {});
    return releasing;
  };
  // The pool's drivers stop their recorders, port forwards and driver processes on the first signal
  // too, but never exit the process (the default SignalCleanup does, before any sink finished):
  // the run's own cancel drives the stop, and a second signal still exits at once.
  const driverSignals = new SignalCleanup(deps.signals, () => {}, undefined, (message) => stderr.write(`warning: ${message}\n`));
  let interrupts = 0;
  let exited = false;
  const exitOnce = (): void => {
    if (exited) return;
    exited = true;
    // What a release above did not get to put back or stop stays that way: say what.
    for (const line of driverSignals.whatIsLeft()) stderr.write(`warning: ${line}\n`);
    // What the drivers run and the release above did not get to end.
    driverSignals.killNow();
    deps.exit(EXIT_INTERRUPTED);
  };
  const onSignal = (signal: NodeJS.Signals): void => {
    // SIGHUP is the terminal closing, which the shell and then the kernel can both send: a repeat is
    // not a second Ctrl-C.
    if (signal === 'SIGHUP' && interrupts > 0) return;
    interrupts++;
    if (interrupts === 1) {
      // The pool's drivers stop on this signal too (driverSignals below): a step on a real device
      // does not finish, it is cut short as its device stops answering.
      stderr.write(dryRun
        ? '\napollo-run: cancelling the dry run; press Ctrl-C again to exit now\n'
        : '\napollo-run: cancelling the run (stopping the devices, writing reports); press Ctrl-C again to exit now\n');
      controller.abort(new Error('cancelled by signal'));
      // The drivers' own cleanup listens for SIGINT and SIGTERM only.
      if (signal === 'SIGHUP') void driverSignals.handle(signal);
    } else if (interrupts === 2) {
      stderr.write('\napollo-run: exiting now\n');
      // The drivers stop waiting for their on-device driver, so that the rest is released in time.
      driverSignals.hurry();
      // Best effort: give the pool up to RELEASE_ON_EXIT_MS to free its devices, then exit.
      // A further signal exits at once; exitOnce keeps deps.exit to a single call.
      // releaseOnce runs releaseAll on a later tick, so a synchronous throw becomes a rejection.
      if (!pool?.releaseAll) return exitOnce();
      const timer = setTimeout(exitOnce, RELEASE_ON_EXIT_MS);
      void releaseOnce().then(() => {
        clearTimeout(timer);
        exitOnce();
      });
    } else {
      exitOnce();
    }
  };
  // A reader that left: cancelled as by a first Ctrl-C, so nothing is spent on output nobody reads.
  // It is not a signal, so one that follows still counts as the first. After a signal, or once the
  // run is over, there is nothing left to cancel.
  const readerGone = (): void => {
    if (interrupts > 0 || controller.signal.aborted) return;
    // Aborted first: a write to a lost stream fails too and calls this again.
    controller.abort(new Error('cancelled: the reader of the output is gone'));
    stderr.write(`\napollo-run: the reader of its output is gone; cancelling the ${dryRun ? 'dry run' : 'run'} (stopping the devices, writing reports)\n`);
  };
  outliveLostOutput(deps.stdout, readerGone);
  outliveLostOutput(deps.stderr, readerGone);
  deps.signals.on('SIGINT', onSignal);
  deps.signals.on('SIGTERM', onSignal);
  deps.signals.on('SIGHUP', onSignal);
  // Ref'd on purpose: the run's own timers may be unref'd, and the process must not exit mid-run.
  const keepAlive = setInterval(() => {}, 60_000);

  /**
   * The end of the command on stderr: each problem that is not a warning as an error (a warning
   * was written when it happened), and with `--debug` a line that names each one's code.
   */
  const reportProblems = (problems: readonly ListedProblem[], exitCodeOf: (index: number) => number | null): void => {
    if (debug) problems.forEach((p, i) => debug(`${codeLine(p, exitCodeOf(i))}: ${p.message}`));
    const text = errorText('run', problems.filter((p) => !p.warning));
    if (text) stderr.write(text);
  };

  const options: RunFromOptions = { ...runOptions, ...(lastFailed ? { lastFailed } : {}) };
  const runDeps: RunFromOptionsDeps = {
    cwd,
    env,
    home: deps.home,
    ...(deps.userConfigPath !== undefined ? { userConfigPath: deps.userConfigPath } : {}),
    stdout,
    stderr,
    // --platform: list only that platform's devices, so a broken simctl cannot fail an Android run.
    pool: () => (pool ??= createPool({ signals: driverSignals, ...(opts.platform ? { platform: opts.platform } : {}) })),
    ...(deps.llm ? { llm: deps.llm } : {}),
    ...(deps.networkCapture ? { networkCapture: deps.networkCapture } : {}),
    ...(debug ? { debug } : {}),
    signal: controller.signal,
  };
  let exitCode: number;
  /** The one JSON document of `--json`: written last, once the devices are released. */
  let printed: string | undefined;
  try {
    if (dryRun) {
      // The run's own code up to its first device request (dryRunFromOptions): the pool is listed, never leased.
      const dry = await dryRunFromOptions(options, runDeps);
      const { plan } = dry;
      exitCode = dry.exitCode;
      if (jsonOut) printed = jsonText(plan);
      else stdout.write(formatRunPlan(plan));
      // The codes' own exit codes: a dry run has none of the problems whose code a run decides later.
      reportProblems(plan.problems, (i) => errorCodeEntry(plan.problems[i]!.code as ErrorCode).exitCode);
    } else {
      const result = await runFromOptions(options, {
        ...runDeps,
        ...(deps.testOptions ? { testOptions: deps.testOptions } : {}),
        // summary.json is kept up to date while the run goes; an MCP run's is written once (runSuite).
        liveSummary: true,
        ...(deps.liveSummaryIntervalMs !== undefined ? { liveSummaryIntervalMs: deps.liveSummaryIntervalMs } : {}),
        ...(output.progress ? { progress: output.progress } : {}),
        // The run's end is printed here, in the CLI's form; the MCP server keeps the run log's.
        ending: 'caller',
      });
      exitCode = result.exitCode;
      // The result `--json` prints; the text below is a view of it (its problems, its next steps).
      const doc = runResultJson(result, { cwd, strict: opts.strict });
      if (jsonOut) printed = jsonText(doc);
      const reports = reportLines(result);
      if (reports) stdout.write(reports);
      // The run's own problems first, then why a stopped run stopped (the result adds those).
      const own: readonly RunProblem[] = result.problems;
      reportProblems(doc.problems, (i) => {
        const p = own[i];
        return p ? (p.warning ? null : p.exitCode ?? problemExitCode(p.kind)) : errorCodeEntry(doc.problems[i]!.code as ErrorCode).exitCode;
      });
      // Where to look next, after a run that did not pass and wrote its reports.
      if (!opts.quiet) for (const line of doc.next) stderr.write(`${line}\n`);
    }
  } finally {
    output.close();
    clearInterval(keepAlive);
    // The run is over: a signal while the devices are released exits (as a second one does) instead
    // of cancelling. onSignal stays installed until the release is done: the drivers' SignalCleanup
    // is still listening then, and it never exits the process.
    interrupts = Math.max(interrupts, 1);
    await releaseOnce();
    deps.signals.off('SIGINT', onSignal);
    deps.signals.off('SIGTERM', onSignal);
    deps.signals.off('SIGHUP', onSignal);
  }
  if (printed !== undefined) deps.stdout.write(printed);
  return exitCode;
}
