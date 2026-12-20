/**
 * `apollo-run run`: parse its flags and run the tests. Loaded only when `run` is the command, so the
 * runner, the device drivers and the model clients cost `--version`, `--help` and usage errors nothing.
 */
import { SignalCleanup } from '@apollo-run/devices';
import path from 'node:path';
import { LastFailedError, MAX_SHARDS, readLastFailed, runFromOptions, type LastFailed, type RunFromOptions } from '@apollo-run/runner';
import { MAX_RETRIES } from '@apollo-run/spec';
import { parseAllowFlag } from './allow.js';
import { UsageError, parseFlags, usageError } from './args.js';
import type { CliDeps, CliPool } from './main.js';
import { createRunOutput, type DebugLog } from './output.js';
import { defaultCreatePool } from './pool.js';
import { RUN_FLAGS } from './run-flags.js';

/** The second Ctrl-C: 128 + SIGINT. */
export const EXIT_INTERRUPTED = 130;
/** On the second signal, how long the device pool gets to release its devices before the process exits. */
export const RELEASE_ON_EXIT_MS = 2_000;

/**
 * `apollo-run run`'s options: what runFromOptions takes (`paths` are the positionals), plus `--help`,
 * `--last-failed` (the CLI reads the previous summary and hands its tests to runFromOptions) and
 * `--debug` (the entry makes the debug log from it).
 */
export interface RunOptions extends Omit<RunFromOptions, 'lastFailed'> {
  paths: string[];
  help: boolean;
  /** `--last-failed`: only the tests that did not pass in the previous run. */
  lastFailed?: boolean;
  /** `--debug`: debug lines on stderr (APOLLO_DEBUG does the same). */
  debug?: boolean;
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

/** `--tag a,b --tag c`: every tag once, in order. An empty tag is a usage error. */
function tagList(flag: string, raw: readonly string[] | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const tags = raw.flatMap((v) => v.split(',')).map((t) => t.trim());
  if (tags.some((t) => t === '')) throw new UsageError(`--${flag} takes tag names, comma-separated; got "${raw.join('", "')}"`);
  return [...new Set(tags)];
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
  const nonEmpty = (flag: string, v: string | undefined): string | undefined => {
    if (v !== undefined && v.trim() === '') throw new UsageError(`--${flag} must not be empty`);
    return v;
  };
  const opts: RunOptions = {
    paths: positionals,
    profile: oneOf('profile', values.profile, ['flash', 'pro'] as const) ?? 'flash',
    strict: values.strict ?? false,
    artifacts: nonEmpty('artifacts', values.artifacts) ?? 'artifacts',
    cache: oneOf('cache', values.cache, ['replay', 'update', 'off'] as const) ?? 'replay',
    install: !values['no-install'],
    ...(values['capture-network'] ? { captureNetwork: true } : {}),
    recordVideo: values['record-video'] ?? false,
    ...(values['last-failed'] ? { lastFailed: true } : {}),
    ...(values.quiet ? { quiet: true } : {}),
    ...(values.debug ? { debug: true } : {}),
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
 * artifacts dir. Reads only; the caller reports a LastFailedError as a usage error.
 */
function previousRun(opts: RunOptions, cwd: string): Promise<LastFailed> {
  return readLastFailed(path.resolve(cwd, opts.artifacts), { strict: opts.strict, shown: path.join(opts.artifacts, 'summary.json') });
}

/**
 * Run the tests `opts` select: returns the exit code. Calls `deps.exit` on a second Ctrl-C only.
 * `debug` gets the run's debug lines (`--debug`, APOLLO_DEBUG).
 */
export async function runCommand(opts: RunOptions, deps: CliDeps, debug?: DebugLog): Promise<number> {
  const { env, cwd } = deps;
  const { lastFailed: wantsLastFailed, ...runOptions } = opts;
  let lastFailed: LastFailed | undefined;
  if (wantsLastFailed) {
    // Before anything else: a summary that cannot be used is a usage error, and nothing is written.
    try {
      lastFailed = await previousRun(opts, cwd);
    } catch (err) {
      if (!(err instanceof LastFailedError)) throw err;
      return usageError(deps.stderr, 'run', err.message);
    }
    debug?.(`last-failed: read ${lastFailed.from}: ${lastFailed.tests.length} of ${lastFailed.total} tests did not pass${lastFailed.unfinished ? '; that run did not end' : ''}`);
    if (lastFailed.tests.length === 0) {
      // Nothing to run is not an error, and the previous reports stay as they are.
      const flaky = opts.strict ? '' : ' (a flaky test counts as passed without --strict)';
      deps.stdout.write(
        `last-failed: nothing to run: ${lastFailed.total === 0 ? 'the previous run had no tests' : `no test of the previous run failed${flaky}`} (${lastFailed.from})\nexit code 0\n`,
      );
      return 0;
    }
  }
  // Progress lines and the status line; every write of the run goes through it, so the status line
  // is erased before a line is printed and never ends up inside one.
  const output = createRunOutput({ stdout: deps.stdout, stderr: deps.stderr, env, ...(opts.quiet ? { quiet: true } : {}), ...(debug ? { debug: true } : {}) });
  const { stdout, stderr } = output;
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
  let interrupts = 0;
  let exited = false;
  const exitOnce = (): void => {
    if (exited) return;
    exited = true;
    deps.exit(EXIT_INTERRUPTED);
  };
  const onSignal = (): void => {
    interrupts++;
    if (interrupts === 1) {
      // The pool's drivers stop on this signal too (driverSignals below): a step on a real device
      // does not finish, it is cut short as its device stops answering.
      stderr.write('\napollo-run: cancelling the run (stopping the devices, writing reports); press Ctrl-C again to exit now\n');
      controller.abort(new Error('cancelled by signal'));
    } else if (interrupts === 2) {
      stderr.write('\napollo-run: exiting now\n');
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
  deps.signals.on('SIGINT', onSignal);
  deps.signals.on('SIGTERM', onSignal);
  // The pool's drivers stop their recorders, port forwards and driver processes on the first signal
  // too, but never exit the process (the default SignalCleanup does, before any sink finished):
  // the cancel above drives the stop, and a second signal still exits at once.
  const driverSignals = new SignalCleanup(deps.signals, () => {});
  // Ref'd on purpose: the run's own timers may be unref'd, and the process must not exit mid-run.
  const keepAlive = setInterval(() => {}, 60_000);

  try {
    const result = await runFromOptions({ ...runOptions, ...(lastFailed ? { lastFailed } : {}) }, {
      cwd,
      env,
      home: deps.home,
      ...(deps.userConfigPath !== undefined ? { userConfigPath: deps.userConfigPath } : {}),
      stdout,
      stderr,
      // --platform: list only that platform's devices, so a broken simctl cannot fail an Android run.
      pool: () => (pool ??= createPool({ signals: driverSignals, ...(opts.platform ? { platform: opts.platform } : {}) })),
      ...(deps.llm ? { llm: deps.llm } : {}),
      ...(deps.testOptions ? { testOptions: deps.testOptions } : {}),
      ...(deps.networkCapture ? { networkCapture: deps.networkCapture } : {}),
      // summary.json is kept up to date while the run goes; an MCP run's is written once (runSuite).
      liveSummary: true,
      ...(deps.liveSummaryIntervalMs !== undefined ? { liveSummaryIntervalMs: deps.liveSummaryIntervalMs } : {}),
      ...(output.progress ? { progress: output.progress } : {}),
      ...(debug ? { debug } : {}),
      signal: controller.signal,
    });
    return result.exitCode;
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
  }
}
