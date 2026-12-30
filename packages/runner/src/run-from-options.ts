import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { Profile, StructuredLlm } from '@apollo-run/agent';
import { DeviceResetError, usableDevices, type DeviceFilter, type DeviceInfo, type DevicePool, type Driver } from '@apollo-run/devices';
import { ROLES, createLlmClient, resolveRoleModel, type CostMeter, type Env, type ProvidersConfig, shownBaseUrl } from '@apollo-run/providers';
import { RunNetworkCapture, NETWORK_HAR_FILE, preflightMitmdump, type RunNetworkCaptureOptions } from '@apollo-run/network';
import { FileReplayCache } from '@apollo-run/replay';
import {
  findWorkspace,
  loadSuite,
  planRun,
  printable,
  resolveEnv,
  stepWarnings,
  toPosix,
  type CompiledTest,
  type LoadedEnv,
  type Platform,
  type RunPlan,
  type SecretVault,
  type SkippedTest,
  type Workspace,
} from '@apollo-run/spec';
import { hashAppBuild } from './app-hash.js';
import { allowPolicy, loadAllowConfig, mergeAllow, type AllowName } from './allow.js';
import { loadUserLimits, lowerOf, type UserLimits } from './limits.js';
import { appInstaller } from './app-install.js';
import { withBuildAppIds } from './build-app-ids.js';
import type { RunBudgetConfig } from './budget.js';
import { formatBudgetSummary } from './budget-report.js';
import { debugEventLine, debugLine, type DebugLog } from './debug.js';
import { loaderError, type LoadStage } from './error-codes.js';
import type { RunProblem } from './exit-codes.js';
import type { LastFailed, LastFailedTest } from './last-failed.js';
import { defaultUserConfigPath, loadModelsConfig, type ModelsConfigSource } from './models-config.js';
import { progressReporter, type ProgressOutput } from './progress.js';
import { runSuite, type DriverLease, type ReleaseOutcome, type RunSkippedTest, type RunSuiteResult, type SuiteTestOptions } from './run-suite.js';
import type { ArtifactSink, LlmHooks, TestEvent, TestResult } from './run-test.js';
import { jsonlSink } from './sink.js';

/**
 * One run of a workspace's tests, as `apollo-run run` does it: find the workspace, plan the run, load
 * the models config (SECURITY.md, "LLM credentials"), wire the replay cache, lease devices from the
 * caller's pool (one per role for a multi-device test), install the env's app build on them, run
 * the suite, write the reports and the per-test events. The CLI and the MCP
 * server both call it, so a run from an agent is the same run as one from a terminal.
 *
 * A run whose configuration fails writes nothing (`configFailed`, exit code 2): no artifacts dir is
 * created, no report file is written or replaced and nothing is deleted, so an earlier run's reports
 * and artifacts stay as they were. Its problems go to `stderr`. Configuration is everything checked
 * here before the first test asks for a device: the workspace, the test selection and compilation
 * (paths, suite, tags, env), the models config, the user-level `limits:` and `allow:`, a selection
 * that leaves no test because of the command or the files, the `--capture-network` preconditions
 * (Android only, a usable mitmdump), and the settings runSuite checks first (shards, the run's
 * budget). Not configuration, so the reports are written: every selected test skipped because no
 * usable device of its platform is connected (`no-device`, exit 3), a cancel before the first test
 * (exit 4), and anything once a test has asked for a device.
 *
 * Text goes to `stdout` and `stderr` exactly as `apollo-run run` prints it (the models source, skipped
 * tests, cache warnings, the budget summary, problems, report paths, the exit code), every line
 * scrubbed with the run's vault. It never throws for a spec, config, device or report problem: those
 * are `problems` and exit code 2 or 3, as runSuite reports them; only a programmer error rejects.
 *
 * What a watcher gets while the run goes, each only when the caller asks for it:
 * - `deps.progress`: one line when the run starts its tests, when a test starts, when it is retried
 *   and when it finishes (progress.ts), each scrubbed. The CLI writes them to stderr. The MCP
 *   server passes none: its run log keeps the lines above and nothing per test, and `get_run`'s
 *   progress comes from `deps.observer` as before.
 * - `deps.debug`: a line for what was loaded and from where, the model of each role, the devices
 *   listed, each lease and release, each step, action, verdict and model call, each retry and each
 *   report write (debug.ts), each scrubbed and made one line. Never a prompt, an observation, a
 *   screenshot or a secret. Without it nothing is formatted.
 * - `opts.quiet` drops the informational lines printed before the tests (`models:`, `allow:`,
 *   `skipped <id>:`, the install notices, the `--last-failed` selection); warnings, problems, the
 *   budget summary, the report paths and the exit code are always printed.
 * - `deps.liveSummary`: `summary.json` in the artifacts dir is also written while the run goes
 *   (run-suite.ts). `apollo-run run` asks for it; the MCP server's runs write their reports once.
 *
 * `opts.lastFailed` (`--last-failed`): the run is planned as usual, then only the planned tests
 * that did not pass in the previous run (last-failed.ts) are kept. One of those that is gone (its
 * file is gone, or its file no longer has that id) is a warning; one the selection leaves out is
 * just not run. None left is a `spec` problem: a configuration error, so nothing is written.
 *
 * Which tests run on which platform:
 * - `--platform` plans the run for it: planRun skips a test whose `platforms:` (or a pinned role)
 *   exclude it, with its reason; the reports list it as skipped (type `platform`).
 * - `--device` without `--platform` plans the run for that device's platform, as the pool lists it,
 *   so a test for the other platform is skipped the same way. A device the pool does not list is
 *   not looked up further: its lease says `device <id> not found`.
 * - Neither: a test leases a device of its one platform (its single `platforms:` entry, or a role's),
 *   else any device (deviceNeeds). Before any lease the pool is listed once: a test that needs a
 *   platform the pool lists no usable device of is skipped like a `--platform` skip, with why,
 *   instead of failing with "no device". A device counts when an acquire would lease it or wait
 *   for it (`usableDevices`: ready, booting or offline, busy or not); a shut-down simulator or an
 *   unauthorized, needs-action or unsupported device does not, as an acquire fails on it at once,
 *   nor one the pool quarantined after a failed reset (a long-lived pool: the MCP server's). The
 *   reason names the devices and what to do (`sim-1 is shut down: boot it first`).
 *   A pool that cannot list skips nothing; its leases say what is wrong. The listing is cancelled
 *   with the run (`signal`): the run then ends cancelled, as when it is cancelled later.
 * - A run that has nothing left to run (every test skipped, or left out by tag filters) has a
 *   problem that says why: exit 3 when no usable device is connected, else 2 as an empty suite.
 */

/** Most tests one run drives at once (`--shards`). */
export const MAX_SHARDS = 32;

/** What to run and how: the options of `apollo-run run` (the CLI parses them from flags, the MCP server from tool arguments). */
export interface RunFromOptions {
  /** Test files, directories or globs under the tests dir; none runs every test (or the suite's). */
  paths: readonly string[];
  /** A suite name (`<suites dir>/<name>.yaml`) or file; `paths`, `tags` and `excludeTags` then narrow its tests. */
  suite?: string;
  /** Only tests with at least one of these tags (`--tag`); with a suite, a test must also match one of the suite's. */
  tags?: readonly string[];
  /** Leave out tests with any of these tags (`--exclude-tag`); wins over `tags`. */
  excludeTags?: readonly string[];
  profile: Profile;
  /** Flaky tests count as failed. */
  strict: boolean;
  /** `--verify-expected`: in flash, the verifier judges `expected_state` text too (RunTestInput). */
  verifyExpected?: boolean;
  /**
   * `--fail-on-no-device`: a test skipped because no usable device of its platform is connected makes
   * the run end 3. The other tests still run; a `--platform` skip never counts.
   */
  failOnNoDevice?: boolean;
  /** Overrides every test's own `retries`. */
  retries?: number;
  /** Tests run at once, each on its own leased device (1 to MAX_SHARDS). */
  shards?: number;
  /** Reports and per-test artifacts, resolved against `cwd`. Not created when the run's configuration fails. */
  artifacts: string;
  /** Env name or file. */
  env?: string;
  /** Cap on each test's cost. */
  maxCostUsd?: number;
  /** The run's cost limit (default `DEFAULT_BUDGETS.maxCostUsdPerRun`). */
  maxRunCostUsd?: number;
  timeoutS?: number;
  maxActions?: number;
  /** Only devices of this platform; planRun skips the tests for the other one. */
  platform?: 'android' | 'ios';
  /**
   * Only these devices (`--device`, repeatable). Without `platform`, the run is planned for their
   * platform when they share one (as the pool lists them). A multi-device test leases its roles
   * among them.
   */
  devices?: readonly string[];
  /** A models config file (trusted unless inside the workspace or its git checkout), resolved against `cwd`. */
  models?: string;
  /**
   * Replay cache: `replay` (default) replays cached steps and stores the steps of passing tests;
   * it reads only when the env's `app_file` gives the build for the platform (its sha256 is in the
   * key), else it only stores. `update` never reads, stores, and drops entries past a test's last
   * step. `off` neither reads nor writes.
   */
  cache: 'replay' | 'update' | 'off';
  /**
   * Install the env's `app_file` on each leased device whose driver can (Android and iOS
   * drivers), once per device per run, before that device's first test; false (`--no-install`)
   * expects the app installed already.
   */
  install: boolean;
  /**
   * `--capture-network`: record each test attempt's plain HTTP traffic through mitmdump into a
   * redacted `network.har` in its artifacts dir (Android devices only; HTTPS passes through
   * undecrypted, with a warning). mitmdump is checked and
   * its CA created before any device is leased: a missing or old mitmdump is a `config` problem,
   * no test runs and nothing is written (an earlier run's `network.har` files stay).
   */
  captureNetwork?: boolean;
  /**
   * The live agent's opt-ins the caller grants (`apollo-run run --allow`), merged with the user-level
   * config's `allow:` (loadAllowConfig). Only a trusted caller sets it: the MCP server never takes
   * it from tool input.
   */
  allow?: readonly AllowName[];
  /** `--record-video`: record each device's screen per attempt (runTest `recordVideo`). */
  recordVideo?: boolean;
  /** `--quiet`: leave out the informational lines printed before the tests. Warnings, problems and the result stay. */
  quiet?: boolean;
  /**
   * `--last-failed`: of the tests the other options select, run only those that did not pass in the
   * previous run (`readLastFailed` of the artifacts dir). The caller reads it, so that a missing or
   * invalid summary is its usage error and "every test passed" is its answer.
   */
  lastFailed?: LastFailed;
}

export interface TextOutput {
  write(text: string): unknown;
}

/** Sees each test's events and result as its artifact sink gets them. A throw is ignored. */
export interface RunObserver {
  onEvent?(test: CompiledTest, event: TestEvent): void;
  onResult?(test: CompiledTest, result: TestResult): void;
}

export interface RunFromOptionsDeps {
  /** Where the workspace is searched from; relative paths (artifacts, env, models, suite) resolve here. */
  cwd: string;
  env: Env;
  /** Home directory, for the user-level config path and workspace discovery. Empty or relative: no user-level config. */
  home: string;
  /** The user-level models config. Default: `$XDG_CONFIG_HOME/apollo/config.yaml` or `~/.config/apollo/config.yaml`. */
  userConfigPath?: string;
  stdout: TextOutput;
  stderr: TextOutput;
  /**
   * The device pool, called each time a test needs a device, and before the first lease to list the
   * devices when the run has no platform (`--device` without `--platform`, or a test for one
   * platform). The caller owns it: each lease is released after its test, the pool itself is never
   * shut down here.
   */
  pool(): DevicePool;
  /** The model client for one test, charged to `meter`. Default: a real LlmClient over the models config. */
  llm?(config: ProvidersConfig, meter: CostMeter, test: CompiledTest, hooks: LlmHooks): StructuredLlm;
  /** Extra runSuite test options (tests shorten grace periods). */
  testOptions?: Partial<SuiteTestOptions>;
  /**
   * Cancels the run: the current step is cut short, later tests do not start, the reports are written.
   * It also cancels the device listing before the first lease (`DevicePool.list`).
   */
  signal?: AbortSignal;
  /** Called once the run is planned, before any test starts. A throw is a programmer error. */
  onPlan?(plan: RunPlan, workspace: Workspace): void;
  observer?: RunObserver;
  /**
   * RunNetworkCapture options for `captureNetwork` (tests: a fake mitmdump, a temp root, an exit
   * target). The run's signal and its graceful cancel are always its own: the capture is disposed
   * when the run ends, and its exit hook covers a forced exit.
   */
  networkCapture?: Omit<RunNetworkCaptureOptions, 'signal' | 'signalCleanup'>;
  /** Where the run's progress lines go (see the top of this file). Default: none are produced. */
  progress?: ProgressOutput;
  /** Gets each debug line, scrubbed and one line, without a prefix (see the top of this file). Default: none are produced. */
  debug?: DebugLog;
  /**
   * Keep `summary.json` up to date while the run goes (runSuite `liveSummary`). Default false.
   * `apollo-run run` passes true; the MCP server does not, so its runs write their reports once.
   */
  liveSummary?: boolean;
  /** Least time between two writes of `summary.json` while the run goes (runSuite `liveSummaryIntervalMs`; tests pass 0). */
  liveSummaryIntervalMs?: number;
  /**
   * Who prints how the run ended. Default (`'log'`, the MCP server's run log): runFromOptions writes
   * each problem as `problem (<kind>): <message>` to `stderr`, then the report paths, `run cancelled`
   * and `exit code <n>` to `stdout`. `'caller'`: it writes none of those, and the caller prints the
   * result its own way (`apollo-run run`: its error lines and next steps, or the JSON result). The
   * budget summary is written to `stdout` either way.
   */
  ending?: 'log' | 'caller';
}

export interface RunFromOptionsResult extends RunSuiteResult {
  /** Undefined when no workspace was found (a `spec` problem). */
  workspace?: Workspace;
  /** Undefined when the run could not be planned (a `spec` problem). */
  plan?: RunPlan;
  /** Absolute. It does not exist when the run's configuration failed and it did not exist before. */
  artifactsDir: string;
  /** Masks the env's secret values (its vault), as every line written was. */
  scrub(text: string): string;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** One device a test leases, as runFromOptions leases it. */
export interface DeviceNeed {
  /** The device role, for a multi-device test. */
  role?: string;
  /** The platform the device must be; undefined: any platform. */
  platform?: Platform;
  /** Where `platform` comes from: the role's own, the run's platform, or the test's single `platforms:` entry. */
  from?: 'role' | 'run' | 'test';
}

/**
 * The devices `test` leases and the platform each must be: one per role of a multi-device test (the
 * role's platform, else `runPlatform`, else the test's single `platforms:` entry, else any), else
 * one (`runPlatform`, else that single entry, else any). A test never runs on a platform its
 * `platforms:` exclude. `runPlatform` is the run's (`--platform`, or the `--device`'s).
 */
export function deviceNeeds(test: Pick<CompiledTest, 'platforms' | 'devices'>, runPlatform?: Platform): DeviceNeed[] {
  const single = test.platforms?.length === 1 ? test.platforms[0] : undefined;
  const pick = (own: Platform | undefined): Omit<DeviceNeed, 'role'> => {
    if (own) return { platform: own, from: 'role' };
    if (runPlatform) return { platform: runPlatform, from: 'run' };
    return single ? { platform: single, from: 'test' } : {};
  };
  return test.devices ? test.devices.map((r) => ({ role: r.role, ...pick(r.platform) })) : [pick(undefined)];
}

/** A test skipped on a run without a platform, and the platforms it needs that have no usable device. */
interface NoDeviceSkip extends SkippedTest {
  missing: Platform[];
}

/** Most devices a no-device skip reason names; the others are counted (`and 2 more`). */
const MAX_NAMED_DEVICES = 3;

/** The first MAX_NAMED_DEVICES of `names`, the others counted. */
const someOf = (names: readonly string[]): string =>
  [...names.slice(0, MAX_NAMED_DEVICES), ...(names.length > MAX_NAMED_DEVICES ? [`and ${names.length - MAX_NAMED_DEVICES} more`] : [])].join(', ');

/** Longest discovery reason (`stateReason`) a skip reason quotes. */
const MAX_STATE_REASON = 100;

/** Whether `d` is not usable only for being behind an adb server elsewhere (`shownDevice`). */
const behindAdbElsewhere = (d: DeviceInfo): boolean => (d.remoteAdbHost !== undefined || d.adbTunneled === true) && d.state === 'needs_action';

/**
 * A device that cannot be leased, in a few words, and what to do about it: discovery's
 * `stateReason` (fixed strings in packages/devices, never the device's name), else a fixed hint.
 */
function unusable(d: DeviceInfo, quarantined: boolean): { what: string; hint?: string } {
  if (quarantined) return { what: 'is quarantined', hint: 'its reset failed; check it, then restart the server to use it again' };
  // One line, and short: the reason may quote what the device reports (its OS version). The one for
  // an adb server elsewhere (`shownDevice`) quotes at most that server's name and ends with what to do.
  const reason = d.stateReason?.replace(/[\p{Cc}\s]+/gu, ' ').trim().slice(0, behindAdbElsewhere(d) ? undefined : MAX_STATE_REASON) || undefined;
  switch (d.state) {
    case 'shutdown': return { what: 'is shut down', hint: reason ?? 'boot it first' };
    case 'unauthorized': return { what: 'is unauthorized', hint: reason ?? (d.platform === 'ios' ? 'unlock the device and tap Trust' : 'accept the USB debugging prompt on the device') };
    case 'needs_action': return { what: 'needs action', ...(reason ? { hint: reason } : {}) };
    case 'unsupported': return { what: 'is not supported', ...(reason ? { hint: reason } : {}) };
    default: return { what: `is ${String(d.state)}`, ...(reason ? { hint: reason } : {}) };
  }
}

/**
 * Why the pool lists no usable device of `p` (undefined: of any platform), and what to do: `listed`
 * are the devices it lists of `p` (none usable; `quarantined` ones it never leases again), `others` the platforms that have a
 * usable device. Each device (the first MAX_NAMED_DEVICES) is named by id with its state and, the
 * first time it comes up, its hint (`sim-1 is shut down: boot it first; sim-2 is shut down`).
 */
function noUsable(p: Platform | undefined, listed: readonly DeviceInfo[], quarantined: ReadonlyMap<string, string>, others: readonly Platform[]): string {
  // Every Android device comes from the one adb server: behind a remote one, another does not help.
  const more = p === 'android' && listed.length > 0 && listed.every(behindAdbElsewhere) ? '' : 'connect or boot one';
  const todo = [more, others.length === 1 ? `pass --platform ${others[0]} to run only the ${others[0]} tests` : ''].filter(Boolean).join(', or ');
  const device = p ? `${p} device` : 'device';
  if (listed.length === 0) return `no ${device} connected; ${todo}`;
  const hinted = new Set<string>();
  const named = listed.slice(0, MAX_NAMED_DEVICES).map((d) => {
    const { what, hint } = unusable(d, quarantined.has(d.id));
    const key = `${what}: ${hint ?? ''}`;
    const fresh = hint !== undefined && !hinted.has(key);
    hinted.add(key);
    return `${d.id} ${what}${fresh ? `: ${hint}` : ''}`;
  });
  if (listed.length > MAX_NAMED_DEVICES) named.push(`and ${listed.length - MAX_NAMED_DEVICES} more`);
  return `no usable ${device} (${named.join('; ')})${todo ? `; ${todo}` : ''}`;
}

/**
 * Why a test is skipped on a run without a platform: a device it needs must be of a platform the
 * pool lists no usable device of (`listed`: every device it lists; `quarantined`: those it never
 * leases again). Undefined when it can lease.
 */
function noDeviceSkip(test: CompiledTest, needs: readonly DeviceNeed[], listed: readonly DeviceInfo[], quarantined: ReadonlyMap<string, string>): NoDeviceSkip | undefined {
  const usable = new Set(usableDevices(listed, { quarantinedDevices: () => quarantined }).map((d) => d.platform));
  const short = needs.filter((n) => n.platform !== undefined && !usable.has(n.platform));
  if (!short.length) return undefined;
  const first = short[0]!;
  const p = first.platform!;
  const who = first.from === 'role' ? `device role "${first.role}" runs on ${p}` : `test runs on ${p} only`;
  const others = [...usable].filter((o) => o !== p);
  return {
    test,
    reason: `${who}; ${noUsable(p, listed.filter((d) => d.platform === p), quarantined, others)}`,
    missing: [...new Set(short.map((n) => n.platform!))],
  };
}

/** Whether a test can lease its devices now (`deviceCheck`). */
export interface DeviceCheck {
  usable: boolean;
  /** The usable devices that fit one of the test's needs. */
  ids: string[];
  /** Why not, and what to do; null when `usable`. */
  reason: string | null;
}

/**
 * A dry run's check of one test against the pool's listing: whether every device the test leases
 * (`deviceNeeds`, one per role) can be one of the usable devices listed, each role its own. `only`
 * is `--device`. It asks what an acquire would find, without acquiring: a device counts when a
 * lease would take it or wait for it (`usableDevices`).
 */
export function deviceCheck(test: Pick<CompiledTest, 'platforms' | 'devices'>, runPlatform: Platform | undefined, only: readonly string[] | undefined, listed: ListedDevices): DeviceCheck {
  const needs = deviceNeeds(test, runPlatform);
  const named = (d: DeviceInfo): boolean => !only?.length || only.includes(d.id);
  const usable = usableDevices(listed.devices, { quarantinedDevices: () => listed.quarantined }).filter(named);
  const fits = needs.map((n) => usable.filter((d) => !n.platform || d.platform === n.platform));
  // Each role its own device: a small matching, the needs with the fewest candidates first.
  const order = fits.map((_, i) => i).sort((a, b) => fits[a]!.length - fits[b]!.length);
  const taken = new Set<string>();
  const assign = (k: number): boolean => {
    if (k === order.length) return true;
    for (const d of fits[order[k]!]!) {
      if (taken.has(d.id)) continue;
      taken.add(d.id);
      if (assign(k + 1)) return true;
      taken.delete(d.id);
    }
    return false;
  };
  const ids = [...new Set(fits.flat().map((d) => d.id))];
  if (assign(0)) return { usable: true, ids, reason: null };
  const short = needs.findIndex((_, i) => fits[i]!.length === 0);
  if (short === -1) {
    return { usable: false, ids, reason: `the test leases ${needs.length} devices at once and only ${ids.length} usable ${ids.length === 1 ? 'one fits' : 'fit'}; connect or boot more` };
  }
  const need = needs[short]!;
  const who = need.role !== undefined ? `device role "${need.role}": ` : '';
  const ofPlatform = listed.devices.filter((d) => !need.platform || d.platform === need.platform);
  if (only?.length && !ofPlatform.some(named)) {
    return { usable: false, ids, reason: `${who}${only.length === 1 ? `device ${only[0]} is` : `none of the devices ${only.join(', ')} is`} not connected${need.platform ? ` as an ${need.platform} device` : ''}; "apollo-run devices" lists the ids` };
  }
  const others = need.platform ? [...new Set(usable.map((d) => d.platform))].filter((o) => o !== need.platform) : [];
  return { usable: false, ids, reason: `${who}${noUsable(need.platform, ofPlatform.filter(named), listed.quarantined, only?.length ? [] : others)}` };
}

/**
 * The problem of a run that has no test left to run (exit 2 or 3 by its kind): why. `platform` is
 * the run's, `noDevice` the tests skipped because no usable device of their platform is connected.
 */
function nothingToRun(plan: RunPlan, opts: RunFromOptions, platform: Platform | undefined, noDevice: readonly NoDeviceSkip[]): RunProblem {
  if (noDevice.length && noDevice.length === plan.skipped.length) {
    // Only the platforms with no usable device: a role on a platform that has one is not named.
    const platforms = [...new Set(noDevice.flatMap((s) => s.missing))];
    return {
      kind: 'no-device',
      code: 'no_usable_device',
      message: `no test ran: every selected test is for a platform with no usable device connected (${platforms.join(', ')}); `
        + 'connect or boot one (each skip reason says what to do with the devices that are connected)',
    };
  }
  if (plan.skipped.length) {
    const why = opts.platform ? ` (--platform ${platform})` : `, the platform of --device ${opts.devices?.join(', ')}`;
    return { kind: 'spec', code: 'no_test_matched', message: `no test ran: every selected test was skipped, as none runs on ${platform}${why}` };
  }
  const filters = [
    ...(opts.tags?.length ? [`--tag ${opts.tags.join(',')}`] : []),
    ...(opts.excludeTags?.length ? [`--exclude-tag ${opts.excludeTags.join(',')}`] : []),
    ...(plan.suite?.tags?.length || plan.suite?.exclude_tags?.length ? [`the tags of suite "${plan.suite.name}"`] : []),
  ];
  if (plan.excluded.length) {
    return { kind: 'spec', code: 'no_test_matched', message: `no test matches ${filters.join(' and ') || 'the tag filters'} (${plan.excluded.length} left out by tag filters)` };
  }
  return { kind: 'spec', code: 'no_test_matched', message: 'no test to run: the selection holds no test' };
}

/** Most tests a `--last-failed` warning names; the others are counted. */
const MAX_GONE_NAMED = 10;

/** A params row's test id without its row index: what the rows of one test share. */
const rowsOf = (id: string): string => id.replace(/\[\d+\]$/, '');

const sameRow = (a: Readonly<Record<string, string>>, b: Readonly<Record<string, string>>): boolean =>
  Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([k, v]) => b[k] === v);

interface KeptPlan {
  plan: RunPlan;
  /** How many of the previous run's tests have a test to run now. */
  covered: number;
  /** Tests of the previous run that no longer exist: the file is gone, or compiled without that id or row. */
  gone: string[];
  /** How many the selection leaves out (a tag filter, or a path or suite that does not name their file). */
  outside: number;
  /** Tests whose params row no longer has its values: the rows the previous run did not list run instead. */
  edited: string[];
  /** The tests that must run: they did not pass for another reason than a missing device. */
  required: ReadonlySet<CompiledTest>;
  /** Tests of the previous run that this run does not rerun (left out by the selection or the platform). */
  notRerun: LastFailedTest[];
}

/**
 * `--last-failed`: the plan with only the tests that did not pass in the previous run. A params
 * row is found by its values, not by its index, so rows that were reordered, added or removed do
 * not rerun another row. When several rows have them, the one at the same index is taken, else all.
 */
function keepLastFailed(plan: RunPlan, workspace: Workspace, last: LastFailed): KeptPlan {
  const planned = [...plan.selected, ...plan.skipped.map((s) => s.test), ...plan.excluded];
  const byId = new Map(planned.map((t) => [t.id, t]));
  const compiledFiles = new Set(planned.map((t) => path.resolve(t.file)));
  const listed = last.rows ?? last.tests.flatMap((t) => (t.params ? [{ id: t.id, params: t.params }] : []));
  const want = new Set<CompiledTest>();
  const required = new Set<CompiledTest>();
  const notRerun: LastFailedTest[] = [];
  const running = new Set(plan.selected);
  const gone: string[] = [];
  const edited: string[] = [];
  let covered = 0;
  let outside = 0;
  for (const t of last.tests) {
    let found: CompiledTest[];
    if (t.params) {
      const values = t.params;
      const base = rowsOf(t.id);
      const rows = planned.filter((c) => c.params !== undefined && rowsOf(c.id) === base);
      const same = rows.filter((c) => sameRow(c.params!, values));
      const atIndex = same.find((c) => c.id === t.id);
      found = atIndex ? [atIndex] : same;
      if (!found.length) {
        found = rows.filter((c) => !listed.some((l) => rowsOf(l.id) === base && sameRow(l.params, c.params!)));
        if (found.length) edited.push(t.id);
      }
    } else {
      const exact = byId.get(t.id);
      found = exact ? [exact] : [];
    }
    if (found.length) {
      for (const c of found) {
        want.add(c);
        if (!t.noDevice) required.add(c);
      }
      if (found.every((c) => plan.excluded.includes(c))) outside++;
      else covered++;
      // Left out by the tags, or skipped for --platform: it still has not passed.
      if (!found.some((c) => running.has(c))) notRerun.push(t);
      continue;
    }
    const stem = path.join(workspace.testsDir, ...rowsOf(t.id).split('/'));
    const files = t.file !== null ? [path.resolve(workspace.root, t.file)] : [`${stem}.yaml`, `${stem}.yml`];
    if (files.some((f) => compiledFiles.has(f)) || !files.some((f) => existsSync(f))) gone.push(t.id);
    else {
      outside++;
      notRerun.push(t);
    }
  }
  return {
    plan: { ...plan, selected: plan.selected.filter((t) => want.has(t)), skipped: plan.skipped.filter((s) => want.has(s.test)) },
    covered,
    gone,
    outside,
    edited,
    required,
    notRerun,
  };
}

/** The devices a pool listed, and those it never leases again. */
export interface ListedDevices {
  devices: DeviceInfo[];
  quarantined: ReadonlyMap<string, string>;
}

/**
 * Everything a run resolves before its first test asks for a device (`resolveRun`): what
 * `runFromOptions` goes on to run, and what a dry run prints as its plan (dry-run.ts).
 */
export interface ResolvedRun {
  /** Absolute. Not created here. */
  artifactsDir: string;
  /** Undefined when no workspace was found. */
  workspace?: Workspace;
  /** The plan after `--last-failed` and the tests skipped for lack of a device. Undefined when the run could not be planned. */
  plan?: RunPlan;
  /** The run's platform: `--platform`, else the `--device`'s. */
  platform?: Platform;
  /** Undefined when the models config did not load. */
  models?: ProvidersConfig;
  modelsSource?: ModelsConfigSource;
  /** The limits in effect over each test's own: the flags', lowered to the user config's `limits:`. */
  caps: { maxCostUsd?: number; timeoutS?: number; maxActions?: number; maxRunCostUsd?: number };
  /** The same as runSuite's budget config. */
  budget: RunBudgetConfig;
  /** The opt-ins granted: `--allow` and the user config's `allow:`. */
  allow: AllowName[];
  /** The tests the run starts: the plan's selection, or none when there is a problem. */
  tests: readonly CompiledTest[];
  /** `--last-failed`: what the previous run left failed and this run does not rerun. */
  notRerun: readonly LastFailedTest[];
  /** The run's problems so far; with any of kind `spec` or `config`, nothing runs. */
  problems: RunProblem[];
  /** `--fail-on-no-device`'s problem, also in `problems`. */
  noDeviceFailure?: RunProblem;
  /** The devices the pool listed, when it was asked and could. */
  listed?: ListedDevices;
  /** Why the pool could not list its devices, when it was asked and could not. */
  listError?: string;
  /** `--capture-network`, in a run: the capture, opened. A dry run only checks mitmdump. */
  capture?: RunNetworkCapture;
  /**
   * Writes the step warnings of `tests` for the platforms `on`, each one once a run. Returns those
   * of them that the platform added, for the reports.
   */
  warnSteps(tests: readonly CompiledTest[], on: Parameters<typeof stepWarnings>[2]): { testId: string; message: string }[];
  /** What `warnSteps` returned for the run's platform. */
  planWarnings: readonly { testId: string; message: string }[];
  /** Masks the env's secrets (its vault). */
  scrub(text: string): string;
  /** A debug line (scrubbed, held until the env is loaded); undefined without `deps.debug`. */
  debug?: DebugLog;
  /** An informational line on stdout: left out with `--quiet`, and in a dry run (its plan says it). */
  info(text: string): void;
}

/** How `resolveRun` is asked. */
export interface ResolveOptions {
  /**
   * A dry run: no informational line is printed (the plan lists what they say); the devices are
   * listed in every case, so the plan can say for each test whether one is usable now (a run lists
   * them only when a test needs one platform); and `--capture-network` only checks that mitmdump
   * is there and new enough, without starting it (starting it creates the run's CA directory).
   */
  dryRun?: boolean;
}

/**
 * Everything a run does before its first test asks for a device: find the workspace, load the env
 * and the suite, plan the run, apply `--last-failed`, load the models config, skip the tests whose
 * platform has no usable device, read the user-level `limits:` and `allow:`, and check the
 * `--capture-network` precondition. It writes nothing to disk and leases nothing. Both
 * `runFromOptions` and a dry run call it, so a dry run reports the problems a run would.
 *
 * Each problem gets its code here (error-codes.ts). The loader throws plain errors, so the stage
 * that failed names the code (`loaderErrorCode`).
 */
export async function resolveRun(opts: RunFromOptions, deps: RunFromOptionsDeps, mode: ResolveOptions = {}): Promise<ResolvedRun> {
  const { stdout, stderr, env, cwd } = deps;
  const artifactsDir = path.resolve(cwd, opts.artifacts);
  const problems: RunProblem[] = [];
  // The env's vault, once the run is planned: every line written from then on is scrubbed with it.
  // eslint-disable-next-line prefer-const -- `scrub` is used before the plan (and so the vault) is known
  let vault: SecretVault | undefined;
  const scrub = (text: string): string => (vault ? vault.scrub(text) : text);
  /** An informational line: left out with `--quiet`, and in a dry run. */
  const info = (text: string): void => {
    if (!opts.quiet && !mode.dryRun) stdout.write(text);
  };
  const emitDebug = (message: string): void => {
    try {
      deps.debug!(debugLine(scrub(message)));
    } catch {
      // A debug log never changes the run.
    }
  };
  // The debug lines written before the env file is loaded (the options, the workspace): they are
  // held until it is, so that they go through the vault's scrubber like every later line.
  let heldDebug: string[] | undefined = [];
  /** A debug line, scrubbed and made one line; undefined without `--debug`, so nothing is formatted. */
  const debug: DebugLog | undefined = deps.debug
    ? (message) => {
      if (heldDebug) heldDebug.push(message);
      else emitDebug(message);
    }
    : undefined;
  /** The env's vault is known (or the env did not load, and there is none): write what was held. */
  const releaseDebug = (): void => {
    const held = heldDebug ?? [];
    heldDebug = undefined;
    if (deps.debug) for (const message of held) emitDebug(message);
  };
  debug?.(`run: from ${cwd}, artifacts in ${artifactsDir}${mode.dryRun ? ' (dry run: nothing is leased or written)' : ''}`);
  debug?.(`run: options ${JSON.stringify({ ...opts, ...(opts.lastFailed ? { lastFailed: `${opts.lastFailed.tests.length} tests from ${opts.lastFailed.from}` } : {}) })}`);

  /**
   * The devices the pool lists, and those it quarantined (a long-lived pool, the MCP server's, never
   * leases again a device whose reset failed in an earlier run); undefined when it cannot list them
   * (each lease then says why; `listError` keeps the reason) or the run was cancelled meanwhile (the
   * listing is cancelled with it; runSuite then ends the run as cancelled, starting no test). Listed
   * once, however often it is asked.
   */
  let listing: Promise<ListedDevices | undefined> | undefined;
  let listError: string | undefined;
  const listDevices = (): Promise<ListedDevices | undefined> => {
    listing ??= (async () => {
      if (deps.signal?.aborted) return undefined;
      try {
        const pool = deps.pool();
        debug?.('devices: listing the devices of the pool');
        // A dry run tells the user what a run would get, so it also looks for a tunneled adb server.
        const devices = await pool.list(deps.signal, mode.dryRun ? { checkTunnel: true } : undefined);
        debug?.(`devices: ${devices.length} listed${devices.length ? `: ${devices.slice(0, 12).map((d) => `${d.id} (${d.platform} ${d.kind}, ${d.state ?? 'ready'})`).join(', ')}${devices.length > 12 ? ', ...' : ''}` : ''}`);
        return { devices, quarantined: new Map(pool.quarantinedDevices?.() ?? []) };
      } catch (err) {
        debug?.(`devices: the pool could not list its devices: ${messageOf(err)}`);
        if (!deps.signal?.aborted) listError = messageOf(err);
        return undefined;
      }
    })();
    return listing;
  };

  /** A problem of loading the tests: its code is the stage's, or what the loader's message tells apart. */
  const loadProblem = (stage: LoadStage, err: unknown): void => {
    const { code, message } = loaderError(stage, err);
    problems.push({ kind: 'spec', code, message });
  };

  let workspace: Workspace | undefined;
  let plan: RunPlan | undefined;
  /** Why an app id could not be read from its build (printed once the run's scrubber exists). */
  let buildNotes: string[] = [];
  // The run's platform: --platform, else the --device's (see the top of this file).
  let platform = opts.platform;
  try {
    workspace = await findWorkspace(cwd, { home: deps.home });
    debug?.(`workspace: ${workspace.root} (tests ${workspace.testsDir}, env ${workspace.envDir}, config ${workspace.configPath ?? 'none'})`);
    for (const warning of workspace.configWarnings) stderr.write(`warning: ${warning}\n`);
  } catch (err) {
    loadProblem('workspace', err);
  }
  if (workspace) {
    if (!platform && opts.devices?.length) {
      const listed = (await listDevices())?.devices ?? [];
      const platforms = new Set(opts.devices.map((id) => listed.find((d) => d.id === id)?.platform));
      // One platform for every device named (and every one listed): the run's. Mixed: none.
      if (platforms.size === 1) platform = [...platforms][0];
      debug?.(`platform: ${platform ?? 'none'} (from --device ${opts.devices.join(', ')})`);
    } else if (platform) {
      debug?.(`platform: ${platform} (from --platform)`);
    }
    // In stages, the order planRun itself loads in: the env, the suite, then the tests. The stage
    // that fails names the problem's code.
    let loadedEnv: LoadedEnv | undefined;
    let stage: LoadStage = 'env';
    try {
      loadedEnv = await resolveEnv(workspace, opts.env, { cwd, processEnv: env });
      stage = 'suite';
      if (opts.suite !== undefined) await loadSuite(workspace, opts.suite, cwd);
      stage = 'plan';
      plan = await planRun({
        workspace,
        selectors: opts.paths,
        ...(opts.suite !== undefined ? { suite: opts.suite } : {}),
        ...(opts.tags?.length ? { tags: opts.tags } : {}),
        ...(opts.excludeTags?.length ? { excludeTags: opts.excludeTags } : {}),
        env: loadedEnv,
        ...(platform ? { platform } : {}),
        cwd,
        processEnv: env,
      });
      // An env file that names a build but no app id takes the id from the build (only the run's
      // platform's build when the run has one).
      const built = withBuildAppIds(plan.env, platform ? [platform] : undefined);
      buildNotes = built.notes;
      plan = { ...plan, env: built.env };
    } catch (err) {
      plan = undefined;
      loadProblem(stage, err);
    }
  }
  vault = plan?.env.vault;
  releaseDebug();
  if (plan) {
    const e = plan.env;
    debug?.(`env: ${e.name}${e.file ? ` from ${e.file}` : ' (no env file)'}; app ids ${JSON.stringify(e.app)}; app_file ${JSON.stringify(e.appFile ?? {})}; `
      + `${Object.keys(e.variables).length} variables, ${Object.keys(e.secretRefs).length} secrets declared`);
    debug?.(`plan: ${plan.selected.length} selected, ${plan.skipped.length} skipped for the platform, ${plan.excluded.length} left out by tags, from ${plan.files.length} files${plan.suite ? ` (suite ${plan.suite.name})` : ''}`);
  }

  // --last-failed: of the planned tests, only those that did not pass in the previous run.
  let required: ReadonlySet<CompiledTest> = new Set();
  let notRerun: readonly LastFailedTest[] = [];
  if (plan && workspace && opts.lastFailed) {
    const last = opts.lastFailed;
    const kept = keepLastFailed(plan, workspace, last);
    plan = kept.plan;
    required = kept.required;
    notRerun = kept.notRerun;
    for (const id of kept.edited.slice(0, MAX_GONE_NAMED)) {
      stderr.write(`warning: ${scrub(`--last-failed: no row of ${id} has the values it had in the previous run; running the rows that run did not have`)}\n`);
    }
    if (kept.edited.length > MAX_GONE_NAMED) stderr.write(`warning: --last-failed: ${kept.edited.length - MAX_GONE_NAMED} more params rows changed since the previous run\n`);
    for (const id of kept.gone.slice(0, MAX_GONE_NAMED)) {
      stderr.write(`warning: ${scrub(`--last-failed: test ${id} did not pass in the previous run and no longer exists; it is left out`)}\n`);
    }
    if (kept.gone.length > MAX_GONE_NAMED) stderr.write(`warning: --last-failed: ${kept.gone.length - MAX_GONE_NAMED} more tests of the previous run no longer exist\n`);
    const running = plan.selected.length + plan.skipped.length;
    const notes = [
      ...(running > kept.covered ? [`${running - kept.covered} more params rows run for edited or identical ones`] : []),
      ...(kept.outside ? [`${kept.outside} left out by the selection`] : []),
      ...(kept.gone.length ? [`${kept.gone.length} no longer exist`] : []),
      ...(last.unfinished ? ['that run did not finish'] : []),
    ];
    // With none left the problem below says it all.
    if (running > 0) info(scrub(`last-failed: ${kept.covered} of the ${last.tests.length} tests that did not pass in the previous run (${last.from})${notes.length ? `; ${notes.join('; ')}` : ''}\n`));
    debug?.(`last-failed: ${last.tests.length} of ${last.total} tests did not pass in ${last.from}: ${last.tests.slice(0, 20).map((t) => `${t.id} (${t.status}${t.type ? ` ${t.type}` : ''})`).join(', ')}`);
    if (running === 0) {
      problems.push({
        kind: 'spec',
        code: 'no_test_matched',
        message: `--last-failed: none of the ${last.tests.length} tests that did not pass in the previous run (${last.from}) is left to run: `
          + `${[...(kept.outside ? [`${kept.outside} left out by the selection (paths, --suite, --tag, --exclude-tag)`] : []), ...(kept.gone.length ? [`${kept.gone.length} no longer exist`] : [])].join(', ')}`,
      });
    }
  }

  let models: ProvidersConfig | undefined;
  let modelsSource: ModelsConfigSource | undefined;
  const userConfigPath = deps.userConfigPath ?? defaultUserConfigPath(env, deps.home);
  try {
    const loaded = await loadModelsConfig({
      ...(opts.models !== undefined ? { flagPath: opts.models } : {}),
      ...(userConfigPath !== undefined ? { userConfigPath } : {}),
      ...(workspace ? { workspace } : {}),
      env,
      cwd,
      ...(deps.home !== undefined ? { home: deps.home } : {}),
    });
    models = loaded.config;
    modelsSource = loaded.source;
    const { source } = loaded;
    info(`models: ${source.file ? `${source.file} (${source.kind}, ${source.trusted ? 'trusted' : 'untrusted'})` : 'no config file'}\n`);
    if (models.batchActions > 1) info(`batch actions: up to ${models.batchActions} per planner turn (experimental)\n`);
    if (debug) {
      debug(`models config: ${source.file ? `${source.file} (${source.kind}, ${source.trusted ? 'trusted' : 'untrusted'})` : 'no config file'}; user-level config ${userConfigPath ?? 'none'}`);
      for (const role of ROLES) {
        try {
          const m = resolveRoleModel(role, models, env);
          debug(`model for ${role}: ${m.id} (provider ${m.provider}, timeout ${m.timeoutMs}ms${m.baseUrl ? `, base url ${shownBaseUrl(m.baseUrl)}` : ''})`);
        } catch (err) {
          debug(`model for ${role}: none (${messageOf(err)})`);
        }
      }
    }
  } catch (err) {
    problems.push({ kind: 'config', code: 'models_config_invalid', message: messageOf(err) });
  }
  // Fail before any device work when the real client has no model to call.
  if (models && !deps.llm) {
    try {
      resolveRoleModel('planner', models, env);
      if (opts.verifyExpected) resolveRoleModel('verifier', models, env);
    } catch (err) {
      const message = messageOf(err);
      problems.push({ kind: 'config', code: /^No model for role /.test(message) ? 'model_not_configured' : 'models_config_invalid', message });
    }
  }

  // No run platform: a test for a platform the pool lists no usable device of is skipped like a
  // --platform skip. The pool is listed once, before any lease, and only when a test needs one
  // platform. A --device the pool does not list keeps its "not found" lease error instead.
  let noDevice: NoDeviceSkip[] = [];
  if (plan && !platform && !opts.devices?.length && !problems.length) {
    const selected = plan.selected.map((test) => ({ test, needs: deviceNeeds(test) }));
    const listed = selected.some(({ needs }) => needs.some((n) => n.platform)) ? await listDevices() : undefined;
    if (listed && !deps.signal?.aborted) {
      // A test --last-failed must run is not skipped: its lease fails, so the run does not pass without it.
      noDevice = selected.flatMap(({ test, needs }) => (required.has(test) ? [] : noDeviceSkip(test, needs, listed.devices, listed.quarantined) ?? []));
      const skip = new Set(noDevice.map((s) => s.test));
      const skipped = noDevice.map(({ test, reason }): RunSkippedTest => ({ test, reason, noDevice: true }));
      if (noDevice.length) plan = { ...plan, selected: plan.selected.filter((t) => !skip.has(t)), skipped: [...plan.skipped, ...skipped] };
    }
  }
  // A dry run says for each test it would start whether a device is usable now: it lists the
  // devices also when a run would leave that to the first lease.
  if (mode.dryRun && plan?.selected.length && !problems.length) await listDevices();

  for (const note of buildNotes) stderr.write(`warning: ${scrub(note)}\n`);
  // Before anything runs, and in a dry run: steps that will pass but do less than they read like.
  // Each line is printed once, and reported for every test it is true of, once: without a run
  // platform, the refused steps are known only test by test.
  const printed = new Set<string>();
  const reported = new Set<string>();
  const warnSteps = (tests: readonly CompiledTest[], on: Parameters<typeof stepWarnings>[2]): { testId: string; message: string }[] => {
    const added: { testId: string; message: string }[] = [];
    if (!workspace) return added;
    for (const t of tests) {
      // What is said of the test on any platform is in the reports already, as `load_warning` or,
      // for a push the app never got, `push_not_delivered`: only what the platform adds is returned.
      const onAny = new Set(stepWarnings([t], workspace.root).map((w) => `${w.file}: ${w.message}`));
      for (const w of stepWarnings([t], workspace.root, on)) {
        const message = `${w.file}: ${w.message}`;
        const line = `warning: ${scrub(printable(message))}\n`;
        if (!printed.has(line)) {
          printed.add(line);
          stderr.write(line);
        }
        const key = JSON.stringify([t.id, message]);
        if (onAny.has(message) || reported.has(key)) continue;
        reported.add(key);
        added.push({ testId: t.id, message });
      }
    }
    return added;
  };
  const planWarnings = plan ? warnSteps(plan.selected, platform) : [];
  if (plan && workspace) deps.onPlan?.(plan, workspace);
  for (const s of plan?.skipped ?? []) info(scrub(`skipped ${s.test.id}: ${s.reason}\n`));

  // The user-level config's limits: (never the workspace's): ceilings a flag or argument may only lower.
  let limits: UserLimits = {};
  try {
    const loaded = await loadUserLimits(userConfigPath, workspace, { cwd, ...(deps.home !== undefined ? { home: deps.home } : {}) },
      opts.models !== undefined ? path.resolve(cwd, opts.models) : undefined);
    for (const m of loaded.ignored) stderr.write(`warning: ${scrub(m)}\n`);
    limits = loaded.limits;
    debug?.(`limits: ${JSON.stringify(limits)} from ${loaded.source}`);
  } catch (err) {
    problems.push({ kind: 'config', code: 'user_config_invalid', message: messageOf(err) });
  }
  const maxCostUsd = lowerOf(opts.maxCostUsd, limits.maxCostUsd);
  const timeoutS = lowerOf(opts.timeoutS, limits.timeoutS);
  const maxActions = lowerOf(opts.maxActions, limits.maxActions);
  const maxRunCostUsd = lowerOf(opts.maxRunCostUsd, limits.maxRunCostUsd);
  debug?.(`limits in effect over each test's own: ${JSON.stringify({ maxCostUsd, timeoutS, maxActions, maxRunCostUsd })} (unset: the test's or the default)`);

  // The live agent's opt-ins: the caller's (--allow) and the user-level config's allow: (never the workspace's).
  let allow: AllowName[] = [...(opts.allow ?? [])];
  try {
    const fromConfig = await loadAllowConfig({
      ...(userConfigPath !== undefined ? { userConfigPath } : {}),
      ...(opts.models !== undefined ? { flagPath: path.resolve(cwd, opts.models) } : {}),
      ...(workspace ? { workspace } : {}),
      from: { cwd, ...(deps.home !== undefined ? { home: deps.home } : {}) },
    });
    for (const m of fromConfig.ignored) stderr.write(`warning: ${scrub(m)}\n`);
    debug?.(`allow: --allow [${(opts.allow ?? []).join(', ')}], user-level config [${fromConfig.names.join(', ')}]${fromConfig.ignored.length ? `, ${fromConfig.ignored.length} ignored` : ''}`);
    allow = mergeAllow(allow, fromConfig.names);
  } catch (err) {
    problems.push({ kind: 'config', code: 'user_config_invalid', message: messageOf(err) });
  }
  if (allow.length) info(`allow: ${allow.join(', ')}\n`);

  // With a spec or config problem nothing runs, and runSuite writes nothing (a configuration error).
  let tests = problems.length || !plan || !models ? [] : plan.selected;
  // Nothing left to run: a problem that says why (no-device 3, spec 2).
  if (plan && models && !problems.length && tests.length === 0) problems.push(nothingToRun(plan, opts, platform, noDevice));
  // A run without a platform can put a test on an iOS device, where nothing is captured and a test
  // with no Android device ends as an error: said before the run, not only by each error.
  const iosWithoutCapture = async (): Promise<string | undefined> => {
    if (platform) return undefined;
    const found = await listDevices();
    const iosUsable = found !== undefined && usableDevices(found.devices, { quarantinedDevices: () => found.quarantined }).some((d) => d.platform === 'ios');
    const ids = tests.filter((test) => deviceNeeds(test).some((n) => n.platform === 'ios' || (n.platform === undefined && iosUsable))).map((test) => test.id);
    if (!ids.length) return undefined;
    return `--capture-network records Android devices only, and a test with no Android device ends as an error: ${ids.length} selected test${ids.length === 1 ? ' needs or may get' : 's need or may get'} an iOS device (${someOf(ids)}); --platform android leaves iOS out`;
  };
  // Opened before any lease: a missing mitmdump fails the run before a device is touched, and the
  // run's CA exists before shards start at once.
  let capture: RunNetworkCapture | undefined;
  if (opts.captureNetwork && tests.length) {
    let ready = false;
    if (platform === 'ios') {
      problems.push({ kind: 'config', code: 'network_capture_unavailable', message: '--capture-network works on Android devices only: it cannot record what an iOS device sends' });
    } else {
      try {
        if (mode.dryRun) {
          const nc = deps.networkCapture;
          await preflightMitmdump({
            ...(nc?.command !== undefined ? { command: nc.command } : {}),
            ...(nc?.commandArgs ? { commandArgs: nc.commandArgs } : {}),
            ...(deps.signal ? { signal: deps.signal } : {}),
          });
        } else {
          capture = await RunNetworkCapture.open({
            ...deps.networkCapture,
            env: deps.networkCapture?.env ?? env,
            signalCleanup: null,
            ...(deps.signal ? { signal: deps.signal } : {}),
            warn: (message) => stderr.write(`warning: --capture-network: ${message}\n`),
          });
          stderr.write('warning: --capture-network does not record HTTPS on Android: apps do not trust the capture\'s certificate, so HTTPS passes through undecrypted and only plain HTTP is in network.har\n');
        }
        ready = true;
      } catch (err) {
        // A cancel during the check is the run's cancel (runSuite reports it), not a config problem.
        const cancelled = deps.signal?.aborted && (err === deps.signal.reason || (err instanceof Error && err.name === 'AbortError'));
        if (!cancelled) problems.push({ kind: 'config', code: 'network_capture_unavailable', message: messageOf(err).split('\n')[0]! });
      }
    }
    // A cancel keeps the selection: runSuite reports its tests as not started.
    if (!ready && !(deps.signal?.aborted && !problems.length)) tests = [];
    const warning = ready ? await iosWithoutCapture() : undefined;
    if (warning) stderr.write(`warning: ${scrub(warning)}\n`);
  }

  // The tests that have a device still run: the problem only makes the run end 3.
  let noDeviceFailure: RunProblem | undefined;
  if (opts.failOnNoDevice && noDevice.length && tests.length) {
    const platforms = [...new Set(noDevice.flatMap((s) => s.missing))];
    noDeviceFailure = {
      kind: 'no-device',
      code: 'no_usable_device',
      message: `${noDevice.length} of the selected tests ${noDevice.length === 1 ? 'was' : 'were'} skipped, with no usable device connected (${platforms.join(', ')}): --fail-on-no-device fails the run for that`,
    };
    problems.push(noDeviceFailure);
  }

  const listed = listing ? await listing : undefined;
  return {
    artifactsDir,
    ...(workspace ? { workspace } : {}),
    ...(plan ? { plan } : {}),
    ...(platform ? { platform } : {}),
    ...(models ? { models } : {}),
    ...(modelsSource ? { modelsSource } : {}),
    caps: {
      ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
      ...(timeoutS !== undefined ? { timeoutS } : {}),
      ...(maxActions !== undefined ? { maxActions } : {}),
      ...(maxRunCostUsd !== undefined ? { maxRunCostUsd } : {}),
    },
    budget: {
      caps: {
        ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
        ...(timeoutS !== undefined ? { timeoutS } : {}),
        ...(maxActions !== undefined ? { maxActionsPerTest: maxActions } : {}),
      },
      ...(maxRunCostUsd !== undefined ? { maxCostUsdPerRun: maxRunCostUsd } : {}),
    },
    allow,
    tests,
    notRerun,
    problems,
    ...(noDeviceFailure ? { noDeviceFailure } : {}),
    ...(listed ? { listed } : {}),
    ...(listError !== undefined ? { listError } : {}),
    ...(capture ? { capture } : {}),
    warnSteps,
    planWarnings,
    scrub,
    ...(debug ? { debug } : {}),
    info,
  };
}

/** Run the tests `opts` select. See the top of this file. */
export async function runFromOptions(opts: RunFromOptions, deps: RunFromOptionsDeps): Promise<RunFromOptionsResult> {
  const { stdout, stderr, env, cwd } = deps;
  const resolved = await resolveRun(opts, deps);
  const { artifactsDir, workspace, plan, platform, models, allow, tests, notRerun, problems, capture, warnSteps, planWarnings, scrub, debug, info } = resolved;
  const vault = plan?.env.vault;

  const app = plan?.env.app ?? {};
  // The app a leased device is tested with: its platform's, never the other platform's.
  const appIdsOn = (on: 'android' | 'ios'): string[] => (app[on] ? [app[on]] : []);
  const config = models;
  const llm = (meter: CostMeter, test: CompiledTest, hooks: LlmHooks): StructuredLlm =>
    deps.llm ? deps.llm(config!, meter, test, hooks) : createLlmClient({ config: config!, env, meter });

  // The replay cache lives in the workspace; its redactor is the run's vault, so no secret value reaches disk.
  // Both the store's and the recorder's warnings go to stderr, scrubbed.
  const warn = (m: string): void => { stderr.write(`warning: ${scrub(m)}\n`); };
  const cacheWarn = warn;
  // The cache is read only for a platform whose build file (the env's app_file) was hashed: its
  // sha256 is in every key, so a new build misses (an installed app's version is not used: the
  // hash already tells builds apart). Each platform's build is hashed on first use (when a test
  // leases a device of that platform, before its budget starts), once: a platform no test runs on
  // is never hashed nor warned about.
  const appBinaryHash: Partial<Record<'android' | 'ios', string>> = {};
  const pinned = new Map<'android' | 'ios', Promise<void>>();
  const pinBuild = (p: 'android' | 'ios'): Promise<void> => {
    let pending = pinned.get(p);
    if (!pending) {
      pending = (async () => {
        const file = plan?.env.appFile?.[p];
        let why: string | undefined;
        if (!file) why = `no app_file.${p}`;
        else {
          try {
            appBinaryHash[p] = await hashAppBuild(file);
            debug?.(`replay cache: ${p} build ${file} has sha256 ${appBinaryHash[p].slice(0, 16)}`);
          } catch (err) {
            why = `app_file.${p} could not be read: ${messageOf(err)}`;
          }
        }
        if (why !== undefined && opts.cache === 'replay') {
          cacheWarn(`replay cache: not read for ${p} (${why}); steps are still recorded, but steps recorded without app_file`
            + ` are not reused once app_file.${p} is set. Set app_file.${p} in the env file to the app build under test`
            + ' (.apk, .ipa or .app) so cached steps replay only on the build they were recorded on.');
        }
      })();
      pinned.set(p, pending);
    }
    return pending;
  };
  // The env's build is installed on each leased device whose driver can install (once per device,
  // before its first test's budget starts; a later lease's new driver adopts that install); a
  // failure makes the tests on that device infra errors. A device whose install failed is still
  // released after each such lease: the pool cannot set a device aside for the rest of the run, and
  // holding its lease would leave the other tests waiting forever when it is the only device. So a
  // later lease of it still gets a new, started driver from the pool, then fails here without a
  // second install; the pool may hand the device to the next test again (it sets a device aside
  // only when its reset fails).
  const installer = opts.install
    ? appInstaller({
      appFile: plan?.env.appFile ?? {},
      appIds: app,
      scrub,
      warn: (m) => { stderr.write(`warning: ${m}\n`); },
      info: (m) => { info(`${m}\n`); },
    })
    : undefined;
  debug?.(`replay cache: ${workspace && opts.cache !== 'off' ? `mode ${opts.cache}, in ${workspace.root}` : 'off'}; app install: ${opts.install ? 'on' : 'off (--no-install)'}`);
  const cache = workspace && opts.cache !== 'off'
    ? {
      // Entries with no build hash are never read (requireAppBinaryHash): no "unversioned" warning.
      store: new FileReplayCache(workspace.root, { redact: scrub, warn: cacheWarn, warnUnversioned: false }),
      mode: opts.cache,
      warn: cacheWarn,
      appBinaryHash,
      requireAppBinaryHash: true,
    }
    : undefined;

  /** Devices whose reset failed in this run, with why: the pool does not lease them again (appolo-gmd.2). */
  const quarantined = new Map<string, string>();
  /**
   * Give a leased device back, resetting it when runSuite asks (a driver call may still be running,
   * or the test stopped part-way). A failed reset (DeviceResetError, also when the on-device driver
   * did not stop) quarantines the device: the pool does not lease it again; the warning is also
   * returned, so runSuite records it as a `device` warning of the test in summary.json and JUnit.
   * A cleanup-only error (AggregateError: the driver stopped, a log capture or forward did not)
   * leaves it usable: a stderr warning only. The run goes on either way; any other error is
   * rethrown (runSuite makes it a `device` problem). `who` names the device in the warning.
   * The quarantine lasts for this pool: a later `apollo-run run` (another process) may lease the device.
   */
  const giveBack = async (p: DevicePool, driver: Driver, reset: boolean, testId: string, who = driver.device.id): Promise<ReleaseOutcome> => {
    try {
      await p.release(driver, { reset });
      return {};
    } catch (err) {
      if (err instanceof DeviceResetError) {
        // What cleanup could not do comes as the cause. The reset's reason says one of them, a driver
        // that did not stop, and that one is not said twice.
        const rest = err.cause instanceof AggregateError ? err.cause.errors.map(messageOf).filter((m) => !err.message.includes(m)) : [];
        if (rest.length > 0) warn(`releasing device ${who} after test ${testId}: ${rest.join('; ')}`);
        quarantined.set(driver.device.id, err.message);
        const message = `device ${who} is quarantined after test ${testId}, later tests do not use it: ${err.message}`;
        warn(message);
        return { warnings: [message] };
      }
      if (err instanceof AggregateError) {
        warn(`releasing device ${who} after test ${testId}: ${err.message}`);
        return {};
      }
      throw err;
    }
  };
  /**
   * An acquire that found only quarantined devices rejects with DeviceResetError: say so, with why
   * each reset failed (the test is then "not run: no device: every matching device is quarantined: ...").
   */
  const leaseError = (err: unknown): unknown => {
    if (!(err instanceof DeviceResetError)) return err;
    const why = err.deviceId.split(', ').map((id) => quarantined.get(id));
    const reasons = why.every((w) => w !== undefined) ? why.join('; ') : err.message;
    return new Error(`every matching device is quarantined: ${reasons}`, { cause: err });
  };

  /**
   * A multi-device test: one device per role, all or none (`acquireMany`). A role's platform is
   * its own, else the run's, else the test's single `platforms:` entry, else any (deviceNeeds). Each role
   * gets the app id of its leased device's platform. No build is hashed: the replay cache is
   * off for multi-device tests. The build is installed on every role's device, as for one device
   * (once per device per run, before the test's budget starts); a failed install on any of them
   * makes the test an infra error. With `--device`, each role leases one of the devices named.
   */
  const leaseRoles = async (p: DevicePool, test: CompiledTest, signal?: AbortSignal): Promise<DriverLease> => {
    const roles = test.devices!;
    if (opts.devices?.length && opts.devices.length < roles.length) {
      throw new Error(
        `test ${test.id} declares ${roles.length} devices (${roles.map((r) => r.role).join(', ')}), but --device names ${opts.devices.length}; name one --device per role, or none`,
      );
    }
    if (!p.acquireMany) throw new Error('this device pool cannot lease several devices for one test');
    const filters: DeviceFilter[] = deviceNeeds(test, platform).map((n) => ({ ...(n.platform ? { platform: n.platform } : {}), ...(opts.devices?.length ? { ids: opts.devices } : {}) }));
    debug?.(`lease: test ${test.id} needs ${roles.length} devices: ${roles.map((r, i) => `${r.role} ${JSON.stringify(filters[i])}`).join(', ')}`);
    const drivers = await p.acquireMany(filters, signal).catch((err: unknown) => { throw leaseError(err); });
    // Every device is released (and, with `reset`, reset), even if one of them fails.
    const releaseAll = async (reset: boolean): Promise<ReleaseOutcome> => {
      const out = await Promise.allSettled(drivers.map((d, i) => giveBack(p, d, reset, test.id, `${roles[i]!.role} (${d.device.id})`)));
      const failed = out.flatMap((o, i) => (o.status === 'rejected' ? [`${roles[i]!.role} (${drivers[i]!.device.id}): ${messageOf(o.reason)}`] : []));
      if (failed.length) throw new Error(failed.join('; '));
      return { warnings: out.flatMap((o) => (o.status === 'fulfilled' ? o.value.warnings ?? [] : [])) };
    };
    if (installer) {
      // Every device installs at once; each settles before the lease is given back on a failure.
      const installs = await Promise.allSettled(drivers.map((d) => installer.ensure(d, signal)));
      const failed = installs.find((o): o is PromiseRejectedResult => o.status === 'rejected');
      if (failed) {
        // runSuite releases only the leases it gets: give the devices back here.
        await releaseAll(false).catch((releaseErr: unknown) => {
          stderr.write(`warning: ${scrub(`releasing the devices of ${test.id} after an install failed: ${messageOf(releaseErr)}`)}\n`);
        });
        throw failed.reason;
      }
    }
    try {
      const devices: Record<string, { driver: Driver; platform: 'android' | 'ios'; appIds: string[] }> = {};
      for (const [i, r] of roles.entries()) {
        const driver = drivers[i]!;
        const platform = driver.device.platform;
        devices[r.role] = { driver, platform, appIds: appIdsOn(platform) };
      }
      return {
        driver: drivers[0]!,
        platform: drivers[0]!.device.platform,
        appIds: appIdsOn(drivers[0]!.device.platform),
        devices,
        release: ({ reset }) => releaseAll(reset),
      };
    } catch (err) {
      await releaseAll(false).catch(() => {});
      throw err;
    }
  };

  const observer = deps.observer;
  const reporter = deps.progress ? progressReporter(deps.progress, scrub) : undefined;
  // The status line follows each test's steps: only a caller that draws one asks for it.
  const steps = reporter && deps.progress?.status ? reporter : undefined;
  const sink = (test: CompiledTest, dir: string): ArtifactSink => {
    // A HAR left in this dir by an earlier run must not pass for this attempt's: it goes, and the
    // reports list the HAR only when this attempt's result says it wrote one.
    if (opts.captureNetwork) rmSync(path.join(dir, NETWORK_HAR_FILE), { force: true, recursive: true });
    const events = jsonlSink(dir, {
      scrub,
      relativeTo: cwd,
      // A video file the sink could not rename or delete is a warning on stderr.
      warn: (m) => { stderr.write(`warning: ${scrub(`${test.id}: ${m}`)}\n`); },
      ...(opts.captureNetwork ? { resultArtifacts: (r: TestResult) => (r.network?.har ? [path.join(dir, r.network.har)] : []) } : {}),
    });
    debug?.(`test ${test.id}: events and artifacts in ${dir}`);
    if (!observer && !opts.recordVideo && !debug && !steps) return events;
    return {
      ...events,
      onEvent: (event) => {
        quietly(() => observer?.onEvent?.(test, event));
        if (debug) {
          const line = debugEventLine(test, event);
          if (line !== undefined) debug(`test ${test.id}: ${line}`);
        }
        if (steps && event.type === 'step-start') quietly(() => steps.stepStarted(test, event.index, event.text));
        events.onEvent?.(event);
        // A recording warning (a device that cannot record, a recorder that failed, a test that uses secrets) also goes to stderr.
        if (opts.recordVideo && event.type === 'recording') stderr.write(`warning: ${scrub(`${test.id}: ${event.message}`)}\n`);
      },
      finish: async (result, saved) => {
        try {
          await events.finish(result, saved);
        } finally {
          quietly(() => observer?.onResult?.(test, result));
        }
      },
      artifacts: () => events.artifacts?.() ?? [],
    };
  };

  const leaseTest = async (test: CompiledTest, signal: AbortSignal | undefined): Promise<DriverLease> => {
    const p = deps.pool();
    if (test.devices) return leaseRoles(p, test, signal);
    // A test whose `platforms:` lists one platform leases only a device of it, as a role does: it
    // never runs on a platform it excludes. (With a run platform, planRun skipped it.)
    const need = deviceNeeds(test, platform)[0]!;
    const filter: DeviceFilter = {
      ...(need.platform ? { platform: need.platform } : {}),
      ...(opts.devices?.length ? { ids: opts.devices } : {}),
    };
    debug?.(`lease: test ${test.id} needs a device matching ${JSON.stringify(filter)}`);
    const driver = await p.acquire(filter, signal).catch((err: unknown) => { throw leaseError(err); });
    debug?.(`lease: test ${test.id} leased ${driver.device.id} (${driver.device.platform} ${driver.device.kind}, ${driver.device.name}, OS ${driver.device.osVersion}); its driver is started`);
    // Hash this platform's build and install it before the test (and its budget) starts.
    // pinBuild never rejects; a failed install makes this test an infra error.
    try {
      if (cache) await pinBuild(driver.device.platform);
      await installer?.ensure(driver, signal);
    } catch (err) {
      debug?.(`lease: preparing ${driver.device.id} for test ${test.id} failed: ${messageOf(err)}`);
      // runSuite releases only the leases it gets: give the device back here.
      await p.release(driver).catch((releaseErr: unknown) => {
        stderr.write(`warning: ${scrub(`releasing ${driver.device.id} after its install failed: ${messageOf(releaseErr)}`)}\n`);
      });
      throw err;
    }
    return {
      driver,
      platform: driver.device.platform,
      appIds: appIdsOn(driver.device.platform),
      release: ({ reset }) => giveBack(p, driver, reset, test.id),
    };
  };

  const result = await runSuite({
    suiteName: workspace ? path.basename(workspace.root) : 'apollo',
    ...(plan?.suite ? { suite: { name: plan.suite.name, ...(plan.suite.description !== undefined ? { description: plan.suite.description } : {}) } } : {}),
    tests,
    // Tests skipped for the platform (the run's, or one no device is connected for): in the reports
    // as skipped, with their reason; never in the exit code.
    ...(plan?.skipped.length ? { skipped: plan.skipped } : {}),
    ...(notRerun.length ? { notRerun } : {}),
    acquireDriver: async (test, signal): Promise<DriverLease> => {
      const lease = await leaseTest(test, signal);
      // Without a run platform, what each step runs on is known only now.
      if (platform) return lease;
      const refused = warnSteps([test], (role) => {
        const device = role === undefined ? lease : lease.devices?.[role];
        return device?.platform ?? device?.driver.device?.platform;
      });
      return refused.length ? { ...lease, stepWarnings: refused.map((w) => w.message) } : lease;
    },
    llm,
    budget: resolved.budget,
    ...(deps.signal ? { signal: deps.signal } : {}),
    artifactsDir,
    sink,
    strict: opts.strict,
    ...(opts.retries !== undefined ? { retries: opts.retries } : {}),
    ...(opts.shards !== undefined ? { shards: opts.shards } : {}),
    // The load warnings join only here, past everything a problem would stop: in the reports, never
    // in the exit code.
    problems: [
      ...problems,
      ...tests.flatMap((t) => (t.warnings ?? []).map(({ source, message }): RunProblem => ({
        kind: 'spec', code: 'load_warning', testId: t.id, warning: true,
        message: `${workspace ? toPosix(path.relative(workspace.root, source.file)) : source.file}: ${source.line === undefined ? '' : `line ${source.line}: `}${message}`,
      }))),
      ...planWarnings.map((w): RunProblem => ({ kind: 'spec', code: 'load_warning', warning: true, testId: w.testId, message: scrub(w.message) })),
    ],
    ...(workspace ? { filePathPrefix: toPosix(path.relative(workspace.root, workspace.testsDir)) } : {}),
    testOptions: {
      profile: opts.profile,
      ...(opts.verifyExpected ? { verifyExpected: true } : {}),
      ...(vault ? { vault } : {}),
      ...(plan?.env.inboxes && Object.keys(plan.env.inboxes).length ? { inboxes: plan.env.inboxes } : {}),
      ...(cache ? { cache } : {}),
      ...(allow.length ? { allow: allowPolicy(allow) } : {}),
      ...(models && models.batchActions > 1 ? { maxBatch: models.batchActions } : {}),
      ...(opts.recordVideo ? { recordVideo: true } : {}),
      ...deps.testOptions,
    },
    ...(capture ? { networkCapture: (_test: CompiledTest, dir: string) => capture.hook(dir) } : {}),
    ...(reporter ? { progress: reporter } : {}),
    ...(debug ? { debug } : {}),
    ...(deps.liveSummary ? { liveSummary: true } : {}),
    ...(deps.liveSummaryIntervalMs !== undefined ? { liveSummaryIntervalMs: deps.liveSummaryIntervalMs } : {}),
  // The capture is disposed however the run ends; a forced exit is left to its exit hook.
  }).finally(() => capture?.dispose().catch((err: unknown) => {
    stderr.write(`warning: ${scrub(`network capture cleanup: ${messageOf(err).split('\n')[0]!}`)}\n`);
  }));

  stdout.write(`${formatBudgetSummary(result.budget)}\n`);
  // Not after a cancel: a test cut off before its app did anything has an empty capture too.
  if (capture && !result.cancelled) {
    const silent = [...new Set(result.results.filter((r) => r.network?.total === 0 && r.network.problem === undefined).map((r) => r.testId))];
    if (silent.length) stderr.write(`warning: ${scrub(`--capture-network recorded no finished request for ${someOf(silent)}: HTTPS is never recorded, nor is a request not answered when its test ended, and an app that ignores the system proxy (Dart/Flutter HttpClient does) is not seen at all, so an empty network.har does not mean the app sent nothing`)}\n`);
  }
  // A failed teardown changes no verdict, so it is said here, whoever prints the run's end.
  for (const p of result.problems) if (p.kind === 'teardown') stderr.write(`warning: ${scrub(p.message)}\n`);
  if (deps.ending !== 'caller') {
    // The run log's form (the MCP server's `get_run` log). Warnings (a quarantined device) were
    // printed as they happened; they are in the reports too.
    for (const p of result.problems) if (!p.warning) stderr.write(`problem (${p.kind}): ${scrub(p.message)}\n`);
    stdout.write(reportLines(result));
    if (result.cancelled) stdout.write('run cancelled\n');
    stdout.write(`exit code ${result.exitCode}\n`);
  }
  debug?.(`run: ended with exit code ${result.exitCode}${result.cancelled ? ' (cancelled)' : ''}, ${result.problems.length} problems`);
  return { ...result, ...(workspace ? { workspace } : {}), ...(plan ? { plan } : {}), artifactsDir, scrub };
}

/**
 * Where a run's reports are, as `apollo-run run` and the run log print it: the three paths, or that
 * there are none because the run did not start. Empty when writing them failed (a problem says so).
 */
export function reportLines(result: Pick<RunSuiteResult, 'reports' | 'configFailed'>): string {
  if (result.reports) return `reports:\n  ${result.reports.junit}\n  ${result.reports.summary}\n  ${result.reports.json}\n`;
  // Said in so many words: files of an earlier run may still be in the artifacts dir.
  return result.configFailed ? 'reports: none (the run did not start, so nothing was written)\n' : '';
}

function quietly(fn: () => void): void {
  try {
    fn();
  } catch {
    // An observer never changes the run.
  }
}
