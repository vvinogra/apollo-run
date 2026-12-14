import { rmSync } from 'node:fs';
import path from 'node:path';
import type { Profile, StructuredLlm } from '@appolo/agent';
import { DeviceResetError, type DeviceFilter, type DevicePool, type Driver } from '@appolo/devices';
import { createLlmClient, resolveRoleModel, type CostMeter, type Env, type ProvidersConfig } from '@appolo/providers';
import { RunNetworkCapture, NETWORK_HAR_FILE, type RunNetworkCaptureOptions } from '@appolo/network';
import { FileReplayCache } from '@appolo/replay';
import { findWorkspace, planRun, toPosix, type CompiledTest, type RunPlan, type Workspace } from '@appolo/spec';
import { hashAppBuild } from './app-hash.js';
import { allowPolicy, loadAllowConfig, mergeAllow, type AllowName } from './allow.js';
import { appInstaller } from './app-install.js';
import { formatBudgetSummary } from './budget-report.js';
import type { RunProblem } from './exit-codes.js';
import { defaultUserConfigPath, loadModelsConfig } from './models-config.js';
import { runSuite, type DriverLease, type ReleaseOutcome, type RunSuiteResult, type SuiteTestOptions } from './run-suite.js';
import type { ArtifactSink, TestEvent, TestResult } from './run-test.js';
import { jsonlSink } from './sink.js';

/**
 * One run of a workspace's tests, as `appolo run` does it: find the workspace, plan the run, load
 * the models config (SECURITY.md, "LLM credentials"), wire the replay cache, lease devices from the
 * caller's pool (one per role for a multi-device test), install the env's app build on them, run
 * the suite, write the reports and the per-test events. The CLI and the MCP
 * server both call it, so a run from an agent is the same run as one from a terminal.
 *
 * Text goes to `stdout` and `stderr` exactly as `appolo run` prints it (the models source, skipped
 * tests, cache warnings, the budget summary, problems, report paths, the exit code), every line
 * scrubbed with the run's vault. It never throws for a spec, config, device or report problem: those
 * are `problems` and exit code 2, as runSuite reports them; only a programmer error rejects.
 */

/** Most tests one run drives at once (`--shards`). */
export const MAX_SHARDS = 32;

/** What to run and how: the options of `appolo run` (the CLI parses them from flags, the MCP server from tool arguments). */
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
  /** Overrides every test's own `retries`. */
  retries?: number;
  /** Tests run at once, each on its own leased device (1 to MAX_SHARDS). */
  shards?: number;
  /** Reports and per-test artifacts, resolved against `cwd`. */
  artifacts: string;
  /** Env name or file. */
  env?: string;
  /** Cap on each test's cost. */
  maxCostUsd?: number;
  /** The run's cost limit (default `DEFAULT_BUDGETS.maxCostUsdPerRun`). */
  maxRunCostUsd?: number;
  timeoutS?: number;
  maxActions?: number;
  platform?: 'android' | 'ios';
  device?: string;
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
   * `--capture-network`: record each test attempt's HTTP(S) traffic through mitmdump into a
   * redacted `network.har` in its artifacts dir (Android devices only). mitmdump is checked and
   * its CA created before any device is leased: a missing or old mitmdump is a `config` problem
   * and no test runs.
   */
  captureNetwork?: boolean;
  /**
   * The live agent's opt-ins the caller grants (`appolo run --allow`), merged with the user-level
   * config's `allow:` (loadAllowConfig). Only a trusted caller sets it: the MCP server never takes
   * it from tool input.
   */
  allow?: readonly AllowName[];
  /** `--record-video`: record each device's screen per attempt (runTest `recordVideo`). */
  recordVideo?: boolean;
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
  /** The user-level models config. Default: `$XDG_CONFIG_HOME/appolo/config.yaml` or `~/.config/appolo/config.yaml`. */
  userConfigPath?: string;
  stdout: TextOutput;
  stderr: TextOutput;
  /**
   * The device pool, called each time a test needs a device (first when the first test does). The
   * caller owns it: each lease is released after its test, the pool itself is never shut down here.
   */
  pool(): DevicePool;
  /** The model client for one test, charged to `meter`. Default: a real LlmClient over the models config. */
  llm?(config: ProvidersConfig, meter: CostMeter, test: CompiledTest): StructuredLlm;
  /** Extra runSuite test options (tests shorten grace periods). */
  testOptions?: Partial<SuiteTestOptions>;
  /** Cancels the run: the current step finishes, later tests do not start, the reports are written. */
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
}

export interface RunFromOptionsResult extends RunSuiteResult {
  /** Undefined when no workspace was found (a `spec` problem). */
  workspace?: Workspace;
  /** Undefined when the run could not be planned (a `spec` problem). */
  plan?: RunPlan;
  /** Absolute. */
  artifactsDir: string;
  /** Masks the env's secret values (its vault), as every line written was. */
  scrub(text: string): string;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Run the tests `opts` select. See the top of this file. */
export async function runFromOptions(opts: RunFromOptions, deps: RunFromOptionsDeps): Promise<RunFromOptionsResult> {
  const { stdout, stderr, env, cwd } = deps;
  const artifactsDir = path.resolve(cwd, opts.artifacts);
  const problems: RunProblem[] = [];

  let workspace: Workspace | undefined;
  let plan: RunPlan | undefined;
  try {
    workspace = await findWorkspace(cwd, { home: deps.home });
    plan = await planRun({
      workspace,
      selectors: opts.paths,
      ...(opts.suite !== undefined ? { suite: opts.suite } : {}),
      ...(opts.tags?.length ? { tags: opts.tags } : {}),
      ...(opts.excludeTags?.length ? { excludeTags: opts.excludeTags } : {}),
      ...(opts.env !== undefined ? { env: opts.env } : {}),
      ...(opts.platform ? { platform: opts.platform } : {}),
      cwd,
      processEnv: env,
    });
  } catch (err) {
    problems.push({ kind: 'spec', message: messageOf(err) });
  }

  let models: ProvidersConfig | undefined;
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
    const { source } = loaded;
    stdout.write(`models: ${source.file ? `${source.file} (${source.kind}, ${source.trusted ? 'trusted' : 'untrusted'})` : 'no config file'}\n`);
    // Fail before any device work when the real client has no model to call.
    if (!deps.llm) resolveRoleModel('planner', models, env);
  } catch (err) {
    problems.push({ kind: 'config', message: messageOf(err) });
  }

  const vault = plan?.env.vault;
  const scrub = (text: string): string => (vault ? vault.scrub(text) : text);
  if (plan && workspace) deps.onPlan?.(plan, workspace);
  for (const s of plan?.skipped ?? []) stdout.write(scrub(`skipped ${s.test.id}: ${s.reason}\n`));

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
    allow = mergeAllow(allow, fromConfig.names);
  } catch (err) {
    problems.push({ kind: 'config', message: messageOf(err) });
  }
  if (allow.length) stdout.write(`allow: ${allow.join(', ')}\n`);

  const app = plan?.env.app ?? {};
  const appIds = opts.platform ? [app[opts.platform]] : [app.android, app.ios];
  const ids = [...new Set(appIds.filter((a): a is string => !!a))];
  const filter: DeviceFilter = {
    ...(opts.platform ? { platform: opts.platform } : {}),
    ...(opts.device !== undefined ? { id: opts.device } : {}),
  };
  const config = models;
  const llm = (meter: CostMeter, test: CompiledTest): StructuredLlm =>
    deps.llm ? deps.llm(config!, meter, test) : createLlmClient({ config: config!, env, meter });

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
      info: (m) => { stdout.write(`${m}\n`); },
    })
    : undefined;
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
   * The quarantine lasts for this pool: a later `appolo run` (another process) may lease the device.
   */
  const giveBack = async (p: DevicePool, driver: Driver, reset: boolean, testId: string, who = driver.device.id): Promise<ReleaseOutcome> => {
    try {
      await p.release(driver, { reset });
      return {};
    } catch (err) {
      if (err instanceof DeviceResetError) {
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
   * its own, else `--platform`, else the test's single `platforms:` entry, else any. Each role
   * gets the app id of its leased device's platform. No build is hashed: the replay cache is
   * off for multi-device tests. The build is installed on every role's device, as for one device
   * (once per device per run, before the test's budget starts); a failed install on any of them
   * makes the test an infra error. `--device` picks one device, so it cannot serve several roles.
   */
  const leaseRoles = async (p: DevicePool, test: CompiledTest, signal?: AbortSignal): Promise<DriverLease> => {
    const roles = test.devices!;
    if (opts.device !== undefined) {
      throw new Error(`--device selects one device, but test ${test.id} declares devices: (${roles.map((r) => r.role).join(', ')}); run it without --device`);
    }
    if (!p.acquireMany) throw new Error('this device pool cannot lease several devices for one test');
    const single = test.platforms?.length === 1 ? test.platforms[0] : undefined;
    const filters: DeviceFilter[] = roles.map((r) => {
      const platform = r.platform ?? opts.platform ?? single;
      return platform ? { platform } : {};
    });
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
      const devices: Record<string, { driver: Driver; platform: 'android' | 'ios'; appIds?: string[] }> = {};
      for (const [i, r] of roles.entries()) {
        const driver = drivers[i]!;
        const platform = driver.device.platform;
        const own = app[platform];
        devices[r.role] = { driver, platform, ...(own ? { appIds: [own] } : {}) };
      }
      return {
        driver: drivers[0]!,
        platform: drivers[0]!.device.platform,
        devices,
        release: ({ reset }) => releaseAll(reset),
      };
    } catch (err) {
      await releaseAll(false).catch(() => {});
      throw err;
    }
  };

  const observer = deps.observer;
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
    if (!observer && !opts.recordVideo) return events;
    return {
      ...events,
      onEvent: (event) => {
        quietly(() => observer?.onEvent?.(test, event));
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

  // With a spec or config problem nothing runs; runSuite still writes the reports.
  let tests = problems.length || !plan || !config ? [] : plan.selected;
  // Opened before any lease: a missing mitmdump fails the run before a device is touched, and the
  // run's CA exists before shards start at once.
  let capture: RunNetworkCapture | undefined;
  if (opts.captureNetwork && tests.length) {
    if (opts.platform === 'ios') {
      problems.push({ kind: 'config', message: '--capture-network works on Android devices only (an iOS simulator shares the host\'s network)' });
    } else {
      try {
        capture = await RunNetworkCapture.open({
          ...deps.networkCapture,
          env: deps.networkCapture?.env ?? env,
          signalCleanup: null,
          ...(deps.signal ? { signal: deps.signal } : {}),
        });
      } catch (err) {
        // A cancel during the check is the run's cancel (runSuite reports it), not a config problem.
        const cancelled = deps.signal?.aborted && (err === deps.signal.reason || (err instanceof Error && err.name === 'AbortError'));
        if (!cancelled) problems.push({ kind: 'config', message: messageOf(err).split('\n')[0]! });
      }
    }
    // A cancel keeps the selection: runSuite reports its tests as not started.
    if (!capture && !(deps.signal?.aborted && !problems.length)) tests = [];
  }
  const result = await runSuite({
    suiteName: workspace ? path.basename(workspace.root) : 'appolo',
    tests,
    // Tests skipped for --platform: in the reports as skipped, with their reason; never in the exit code.
    ...(plan?.skipped.length ? { skipped: plan.skipped } : {}),
    acquireDriver: async (test, signal): Promise<DriverLease> => {
      const p = deps.pool();
      if (test.devices) return leaseRoles(p, test, signal);
      // With no --platform, a test whose `platforms:` lists one platform leases only a device of it,
      // as a role does: it never runs on a platform it excludes. (With --platform, planRun skipped it.)
      const single = test.platforms?.length === 1 ? test.platforms[0] : undefined;
      const driver = await p.acquire(!opts.platform && single ? { ...filter, platform: single } : filter, signal)
        .catch((err: unknown) => { throw leaseError(err); });
      // Hash this platform's build and install it before the test (and its budget) starts.
      // pinBuild never rejects; a failed install makes this test an infra error.
      try {
        if (cache) await pinBuild(driver.device.platform);
        await installer?.ensure(driver, signal);
      } catch (err) {
        // runSuite releases only the leases it gets: give the device back here.
        await p.release(driver).catch((releaseErr: unknown) => {
          stderr.write(`warning: ${scrub(`releasing ${driver.device.id} after its install failed: ${messageOf(releaseErr)}`)}\n`);
        });
        throw err;
      }
      return {
        driver,
        platform: driver.device.platform,
        release: ({ reset }) => giveBack(p, driver, reset, test.id),
      };
    },
    llm,
    budget: {
      caps: {
        ...(opts.maxCostUsd !== undefined ? { maxCostUsd: opts.maxCostUsd } : {}),
        ...(opts.timeoutS !== undefined ? { timeoutS: opts.timeoutS } : {}),
        ...(opts.maxActions !== undefined ? { maxActionsPerTest: opts.maxActions } : {}),
      },
      ...(opts.maxRunCostUsd !== undefined ? { maxCostUsdPerRun: opts.maxRunCostUsd } : {}),
    },
    ...(deps.signal ? { signal: deps.signal } : {}),
    artifactsDir,
    sink,
    strict: opts.strict,
    ...(opts.retries !== undefined ? { retries: opts.retries } : {}),
    ...(opts.shards !== undefined ? { shards: opts.shards } : {}),
    problems,
    ...(workspace ? { filePathPrefix: toPosix(path.relative(workspace.root, workspace.testsDir)) } : {}),
    testOptions: {
      profile: opts.profile,
      ...(vault ? { vault } : {}),
      ...(plan?.env.inboxes && Object.keys(plan.env.inboxes).length ? { inboxes: plan.env.inboxes } : {}),
      ...(ids.length ? { appIds: ids } : {}),
      ...(cache ? { cache } : {}),
      ...(allow.length ? { allow: allowPolicy(allow) } : {}),
      ...(opts.recordVideo ? { recordVideo: true } : {}),
      ...deps.testOptions,
    },
    ...(capture ? { networkCapture: (_test: CompiledTest, dir: string) => capture.hook(dir) } : {}),
  // The capture is disposed however the run ends; a forced exit is left to its exit hook.
  }).finally(() => capture?.dispose().catch((err: unknown) => {
    stderr.write(`warning: ${scrub(`network capture cleanup: ${messageOf(err).split('\n')[0]!}`)}\n`);
  }));

  stdout.write(`${formatBudgetSummary(result.budget)}\n`);
  // Warnings (a quarantined device) were printed as they happened; they are in the reports too.
  for (const p of result.problems) if (!p.warning) stderr.write(`problem (${p.kind}): ${scrub(p.message)}\n`);
  if (result.reports) {
    stdout.write(`reports:\n  ${result.reports.junit}\n  ${result.reports.summary}\n  ${result.reports.json}\n`);
  }
  if (result.cancelled) stdout.write('run cancelled\n');
  stdout.write(`exit code ${result.exitCode}\n`);
  return { ...result, ...(workspace ? { workspace } : {}), ...(plan ? { plan } : {}), artifactsDir, scrub };
}

function quietly(fn: () => void): void {
  try {
    fn();
  } catch {
    // An observer never changes the run.
  }
}
