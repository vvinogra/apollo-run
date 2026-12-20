import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { parseArgs } from 'node:util';
import type { StructuredLlm } from '@apollo-run/agent';
import { SignalCleanup, createDevicePool, type DevicePool } from '@apollo-run/devices';
import type { CostMeter, Env, ProvidersConfig } from '@apollo-run/providers';
import type { ReportServer, ServeReportOptions } from '@apollo-run/report-web';
import { MAX_SHARDS, runFromOptions, type DoctorOptions, type DoctorReport, type RunFromOptions, type RunFromOptionsDeps, type SuiteTestOptions } from '@apollo-run/runner';
import { MAX_RETRIES, type CompiledTest } from '@apollo-run/spec';
import { ALLOW_FLAG_NAMES, parseAllowFlag } from './allow.js';

export const EXIT_USAGE = 2;
/** The second Ctrl-C: 128 + SIGINT. */
export const EXIT_INTERRUPTED = 130;
/** On the second signal, how long the device pool gets to release its devices before the process exits. */
export const RELEASE_ON_EXIT_MS = 2_000;

export interface Output {
  write(text: string): unknown;
}

/** Where SIGINT/SIGTERM come from (process by default). */
export interface SignalSource {
  on(signal: 'SIGINT' | 'SIGTERM', listener: (signal: NodeJS.Signals) => void): unknown;
  off(signal: 'SIGINT' | 'SIGTERM', listener: (signal: NodeJS.Signals) => void): unknown;
}

/** A device pool; `releaseAll` (LocalDevicePool) is called when the run ends. */
export type CliPool = DevicePool & { releaseAll?(): Promise<void> };

export interface CliDeps {
  cwd: string;
  env: Env;
  /** Home directory, for the user-level config path and workspace discovery. Empty or relative: no user-level config. */
  home: string;
  /** The user-level models config. Default: `$XDG_CONFIG_HOME/apollo/config.yaml` or `~/.config/apollo/config.yaml`. */
  userConfigPath?: string;
  stdout: Output;
  stderr: Output;
  signals: SignalSource;
  /** Called on the second Ctrl-C only, and at most once. */
  exit(code: number): void;
  /**
   * Called once, when the run first needs the device pool: to list its devices before the first
   * lease (`--device` without `--platform`, or a test for one platform), else for the first lease.
   * `signals`: where the pool's drivers register their cleanup (createDevicePool `signals`). It
   * runs their cleanup on SIGINT/SIGTERM and never exits: the CLI's own handling cancels the run,
   * so each test's sink still finishes (a video that may show a secret is deleted, not left
   * behind) and the reports are written.
   */
  createPool(opts: { signals: SignalCleanup; platform?: 'android' | 'ios' }): CliPool;
  /** The model client for one test, charged to `meter`. Default: a real LlmClient over `config`. */
  llm?(config: ProvidersConfig, meter: CostMeter, test: CompiledTest): StructuredLlm;
  /** Extra runSuite test options (tests shorten grace periods). */
  testOptions?: Partial<SuiteTestOptions>;
  /** RunNetworkCapture options for `--capture-network` (tests: a fake mitmdump). */
  networkCapture?: RunFromOptionsDeps['networkCapture'];
  /**
   * `apollo-run mcp serve`: runs the MCP server on stdio, looking for the workspace from `cwd`. The
   * server owns the process from then on and exits it itself, so the default never resolves.
   */
  serveMcp?(cwd: string): Promise<number>;
  /** For `apollo-run mcp install`: the platform (VS Code's user dir) and the node binary the entry runs. */
  platform?: NodeJS.Platform;
  nodePath?: string;
  /** `apollo-run report`'s server. Default: serveReport from @apollo-run/report-web. */
  serveReport?: (opts: ServeReportOptions) => Promise<ReportServer>;
  /** `apollo-run doctor`'s checks. Default: runDoctor from @apollo-run/runner. */
  runDoctor?: (opts: DoctorOptions) => Promise<DoctorReport>;
  /** `apollo-run init`: which of several found app ids to use (an index). Default: ask on the terminal, if any. */
  chooseAppId?: (platform: 'android' | 'ios', candidates: readonly { id: string; source: string }[]) => Promise<number>;
}

function defaultDeps(): CliDeps {
  return {
    cwd: process.cwd(),
    env: process.env,
    home: homedir(),
    stdout: process.stdout,
    stderr: process.stderr,
    signals: process,
    exit: (code) => process.exit(code),
    createPool: ({ signals, platform }) => createDevicePool({ signals, ...(platform ? { platform } : {}) }),
    serveMcp: async (cwd) => {
      const { serveMcpProcess } = await import('@apollo-run/mcp');
      serveMcpProcess({ cwd });
      return new Promise<number>(() => {});
    },
    platform: process.platform,
    nodePath: process.execPath,
  };
}

export class UsageError extends Error {
  override readonly name = 'UsageError';
}

export const USAGE = `Usage: apollo-run <command> [options]

Commands:
  init             Start a workspace here: an env file for your app and a first smoke test
                   (see "apollo-run init --help")
  doctor           Check this machine (tools, devices, drivers, models, keys) and say how to fix
                   each problem (see "apollo-run doctor --help")
  run [paths...]   Run tests (files, directories or globs under the tests dir; none runs all)
  list [paths...]  List the tests and suites without running them (see "apollo-run list --help")
  devices          List the devices this machine can test on (see "apollo-run devices --help")
  report [dir]     Open a run's reports in the local viewer (default ./artifacts; see
                   "apollo-run report --help")
  mcp serve        Serve the MCP server on stdio (what a coding agent starts)
  mcp install      Add the MCP server to a coding agent's config: --client claude-code, codex,
                   cursor, vscode, windsurf or gemini (see "apollo-run mcp --help")
  mcp uninstall    Remove it again
  --version        Print the version

Run options:
  --profile flash|pro      Agent profile (default flash)
  --strict                 Flaky tests count as failed
  --retries <n>            Retry a failed test up to n times, at most 10 (overrides each test's retries; 0 disables)
  --shards <n>             Run up to n tests at once, each on its own device, 1 to 32 (default 1); one merged report
  --suite <name|file>      Run a suite: a name in the suites dir (smoke: .apollo/suites/smoke.yaml), or a
                           suite file path relative to the current directory (with a / or .yaml/.yml:
                           smoke.yaml is ./smoke.yaml); paths, --tag and --exclude-tag narrow it
  --tag <list>             Only tests with one of these tags, comma-separated (repeat to add)
  --exclude-tag <list>     Leave out tests with any of these tags, comma-separated (repeat to add); wins over --tag
  --artifacts <dir>        Reports and per-test artifacts (default ./artifacts)
  --env <name>             Env name or file (default: dev, or the only env)
  --max-cost-usd <usd>     Cap on each test's cost
  --max-run-cost-usd <usd> Cost limit for the whole run (default 20); reaching it stops the run (exit 4)
  --timeout-s <s>          Cap on each test's time limit
  --max-actions <n>        Cap on each test's actions (tapping a field and typing into it is one)
  --platform android|ios   Only use devices of this platform; tests for the other one are skipped
  --device <serial>        Use only this device (repeat to allow several: shards and multi-device tests
                           lease among them); without --platform, the run is planned for their platform
                           when they share one
  --models <file>          Models config (trusted unless inside the workspace or its git checkout)
  --cache replay|update|off  Replay cache mode (default replay). update: run every step live and
                           rewrite the cache of passing tests, dropping entries past their last step.
                           off: do not read or write the cache (.apollo/cache)
  --no-install             Do not install app_file on the leased devices (the app is already installed)
  --capture-network        Record each test's HTTP(S) traffic (Android) into a redacted network.har
                           in its artifacts; needs mitmdump 10.1 or newer (pipx install mitmproxy)
  --allow <list>           Let the agent do what it may not by default, comma-separated (repeat to add):
                           ${ALLOW_FLAG_NAMES}
  --record-video           Record each device's screen per test attempt, for the report viewer
  -h, --help               Show this help

Replay cache: by default steps of passing tests are recorded, and later runs replay them with no
model call. The cache is read only when the env file names the app build under test
(app_file.android / app_file.ios), whose sha256 pins every entry to that build; otherwise it is
only written.

App install: when the env file names the build for a platform (app_file.<platform>) and the
device's driver can install apps (Android emulators and devices, iOS simulators and devices),
apollo installs it once on each device the run leases (every role's device in a multi-device
test), before that device's first test. It refuses a build that does not fit the device, or whose app id is not app.<platform> when
the env file sets app.<platform>. "Once" assumes nothing else reinstalls or removes the app on the
device during the run: another apollo-run run on this host sharing the device, another job or a person
breaks it, and apollo does not check again. A failed install makes the tests leased on that device
infrastructure errors (exit 3), with one warning; the device stays in the pool, so a later test
that leases it fails right after the driver starts, without a second install, while other devices
go on. A driver that cannot install expects the app installed already.

Opt-ins (--allow): by default the agent may not clear the app's data (launch_app with clearState,
clear-state), change device-wide settings (rotate, location, appearance, locale, network:
device-settings), answer fingerprint or Face ID prompts (biometrics), open deep links (deep-links),
set permissions (set-permissions) or leave the app (leave-app); other-apps is for the MCP server's
host mode only (a session for another app). --allow grants them for the run, and so does an allow:
list in the user-level config ($XDG_CONFIG_HOME/apollo/config.yaml, default
~/.config/apollo/config.yaml); the two are merged. That list is also what the MCP server's runs and
host mode get. The workspace apollo.config.yaml arrives through pull requests and cannot grant
them: an allow: there, or in a user-level config inside the workspace, is ignored with a warning.
Replayed steps keep the default policy: a cached action that needs an opt-in runs live.

Device reset: a test that stopped part-way or may have left a driver call running (a timeout, a
cancel, a cost or action limit, any error, a teardown that stopped part-way) resets its device when
it gives it back: the driver stops, the apps the test launched are force-stopped and the device goes
to its home screen. A pass or a failed verdict (an assertion's or the agent's) leaves the device as
it is. A retry starts only after that reset. A device whose reset fails (or whose driver did not
stop) is quarantined: one warning names it, also in summary.json and junit.xml, and the run does
not lease it again; a test left with no device to run on is "not run: no device" (exit 3), naming
why the reset failed. A cleanup error alone is a warning; the device stays in use.

Video (--record-video): each attempt's screen is recorded from before its first step to after
its teardown, as video.mp4 (video-<role>.mp4 per role of a multi-device test) next to its
events.jsonl, and the report viewer plays it in step with the steps. Android records with scrcpy
(install it), iOS simulators with simctl; real iOS devices cannot record. A device that cannot
record, or a recorder that fails, is a warning: the test runs and is judged the same. A test
that uses secrets is not recorded (a warning), and like screenshots a video is left out once any
line of the attempt shows a secret; remembered values do not stop it. A recording is written as
a dot-file and renamed to video.mp4 only once kept.

Ctrl-C (or SIGTERM): the first cancels the run. The devices stop at once (their drivers and
recorders), so the step in progress is cut short; the reports are still written and the run
exits 4. A second Ctrl-C, or one while the devices are released at the end, exits 130.

Exit codes: 0 passed, 1 a test failed, 2 usage or config error (bad flag, test, env, suite or models file, or no
test matched), 3 a test errored (no device, a device, driver or install failed, a refused action),
4 stopped (the run cost limit, or Ctrl-C), 130 interrupted (a second Ctrl-C).
summary.json carries the same as "outcome" and "exitCode".
`;

/** `apollo-run run`'s options: what runFromOptions takes (`paths` are the positionals), plus `--help`. */
export interface RunOptions extends RunFromOptions {
  paths: string[];
  help: boolean;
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

/** Parse `apollo-run run` arguments. Throws UsageError. */
export function parseRunArgs(args: readonly string[]): RunOptions {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      args: [...args],
      allowPositionals: true,
      strict: true,
      options: {
        profile: { type: 'string' },
        strict: { type: 'boolean' },
        retries: { type: 'string' },
        shards: { type: 'string' },
        suite: { type: 'string' },
        tag: { type: 'string', multiple: true },
        'exclude-tag': { type: 'string', multiple: true },
        artifacts: { type: 'string' },
        env: { type: 'string' },
        'max-cost-usd': { type: 'string' },
        'max-run-cost-usd': { type: 'string' },
        'timeout-s': { type: 'string' },
        'max-actions': { type: 'string' },
        platform: { type: 'string' },
        device: { type: 'string', multiple: true },
        models: { type: 'string' },
        cache: { type: 'string' },
        'no-install': { type: 'boolean' },
        'capture-network': { type: 'boolean' },
        allow: { type: 'string', multiple: true },
        'record-video': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    }));
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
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
 * This CLI's version: `../package.json` from `dist/` is packages/cli/package.json in a checkout and
 * the `apollo-run` package's own package.json once published (one bundled `dist/bin.js`).
 */
export function cliVersion(): string {
  try {
    const raw: unknown = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    const version = (raw as { version?: unknown }).version;
    return typeof version === 'string' && version ? version : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** The CLI entry: returns the exit code. Never calls process.exit, except through `deps.exit` on a second Ctrl-C. */
export async function main(argv: readonly string[], overrides: Partial<CliDeps> = {}): Promise<number> {
  const deps: CliDeps = { ...defaultDeps(), ...overrides };
  const [command, ...rest] = argv;
  if (command === undefined || command === '--help' || command === '-h' || command === 'help') {
    deps[command === undefined ? 'stderr' : 'stdout'].write(USAGE);
    return command === undefined ? EXIT_USAGE : 0;
  }
  if (command === '--version' || command === '-v' || command === 'version') {
    deps.stdout.write(`${cliVersion()}\n`);
    return 0;
  }
  if (command === 'mcp') {
    // Loaded on demand: `apollo-run run` does not need the MCP server and its SDK.
    const { CLI_BIN, mcpCommand } = await import('./mcp-command.js');
    return mcpCommand(rest, {
      cwd: deps.cwd,
      home: deps.home,
      env: deps.env,
      platform: deps.platform ?? process.platform,
      stdout: deps.stdout,
      stderr: deps.stderr,
      serveMcp: deps.serveMcp ?? (() => Promise.reject(new Error('apollo-run mcp serve: no server'))),
      nodePath: deps.nodePath ?? process.execPath,
      cliBin: CLI_BIN,
    });
  }
  if (command === 'report') {
    const { reportCommand } = await import('./report-command.js');
    return reportCommand(rest, {
      cwd: deps.cwd,
      stdout: deps.stdout,
      stderr: deps.stderr,
      signals: deps.signals,
      ...(deps.serveReport ? { serveReport: deps.serveReport } : {}),
    });
  }
  if (command === 'list') {
    const { listCommand } = await import('./list-command.js');
    return listCommand(rest, { cwd: deps.cwd, home: deps.home, stdout: deps.stdout, stderr: deps.stderr });
  }
  if (command === 'devices') {
    const { devicesCommand } = await import('./list-command.js');
    return devicesCommand(rest, {
      stdout: deps.stdout,
      stderr: deps.stderr,
      listDevices: async (platform) => {
        const pool = deps.createPool({ signals: new SignalCleanup(deps.signals, () => {}), ...(platform ? { platform } : {}) });
        try {
          return await pool.list();
        } finally {
          await pool.releaseAll?.();
        }
      },
    });
  }
  if (command === 'doctor' || command === 'init') {
    const common = {
      cwd: deps.cwd,
      home: deps.home,
      env: deps.env,
      ...(deps.userConfigPath !== undefined ? { userConfigPath: deps.userConfigPath } : {}),
      stdout: deps.stdout,
      stderr: deps.stderr,
    };
    if (command === 'init') {
      const { initCommand } = await import('./init-command.js');
      return initCommand(rest, { ...common, ...(deps.chooseAppId ? { choose: deps.chooseAppId } : {}) });
    }
    const { doctorCommand } = await import('./doctor-command.js');
    return doctorCommand(rest, { ...common, ...(deps.runDoctor ? { runDoctor: deps.runDoctor } : {}) });
  }
  if (command !== 'run') {
    deps.stderr.write(`apollo: unknown command "${command}"\n\n${USAGE}`);
    return EXIT_USAGE;
  }
  let opts: RunOptions;
  try {
    opts = parseRunArgs(rest);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    deps.stderr.write(`apollo-run run: ${err.message}\nRun "apollo-run --help" for usage.\n`);
    return EXIT_USAGE;
  }
  if (opts.help) {
    deps.stdout.write(USAGE);
    return 0;
  }
  return runCommand(opts, deps);
}

async function runCommand(opts: RunOptions, deps: CliDeps): Promise<number> {
  const { stdout, stderr, env, cwd } = deps;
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
      stderr.write('\napollo: cancelling the run (stopping the devices, writing reports); press Ctrl-C again to exit now\n');
      controller.abort(new Error('cancelled by signal'));
    } else if (interrupts === 2) {
      stderr.write('\napollo: exiting now\n');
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
    const result = await runFromOptions(opts, {
      cwd,
      env,
      home: deps.home,
      ...(deps.userConfigPath !== undefined ? { userConfigPath: deps.userConfigPath } : {}),
      stdout,
      stderr,
      // --platform: list only that platform's devices, so a broken simctl cannot fail an Android run.
      pool: () => (pool ??= deps.createPool({ signals: driverSignals, ...(opts.platform ? { platform: opts.platform } : {}) })),
      ...(deps.llm ? { llm: deps.llm } : {}),
      ...(deps.testOptions ? { testOptions: deps.testOptions } : {}),
      ...(deps.networkCapture ? { networkCapture: deps.networkCapture } : {}),
      signal: controller.signal,
    });
    return result.exitCode;
  } finally {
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
