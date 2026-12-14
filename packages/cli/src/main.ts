import { homedir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import type { Profile, StructuredLlm } from '@appolo/agent';
import { createDevicePool, type DeviceFilter, type DevicePool, type Driver } from '@appolo/devices';
import { createLlmClient, resolveRoleModel, type CostMeter, type Env, type ProvidersConfig } from '@appolo/providers';
import {
  FileReplayCache,
  formatBudgetSummary,
  runSuite,
  type DriverLease,
  type RunBudgetConfig,
  type RunProblem,
  type SuiteTestOptions,
} from '@appolo/runner';
import { MAX_RETRIES, findWorkspace, planRun, toPosix, type CompiledTest, type RunPlan, type Workspace } from '@appolo/spec';
import { hashAppBuild } from './app-hash.js';
import { appInstaller } from './app-install.js';
import { defaultUserConfigPath, loadModelsConfig } from './models-config.js';
import { RunNetworkCapture, type RunNetworkCaptureOptions } from './network.js';
import { jsonlSink } from './sink.js';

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
  on(signal: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
  off(signal: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
}

/** A device pool; `releaseAll` (LocalDevicePool) is called when the run ends. */
export type CliPool = DevicePool & { releaseAll?(): Promise<void> };

export interface CliDeps {
  cwd: string;
  env: Env;
  /** Home directory, for the user-level config path and workspace discovery. Empty or relative: no user-level config. */
  home: string;
  /** The user-level models config. Default: `$XDG_CONFIG_HOME/appolo/config.yaml` or `~/.config/appolo/config.yaml`. */
  userConfigPath?: string;
  stdout: Output;
  stderr: Output;
  signals: SignalSource;
  /** Called on the second Ctrl-C only, and at most once. */
  exit(code: number): void;
  /** Called once, when the first test needs a device. */
  createPool(): CliPool;
  /** The model client for one test, charged to `meter`. Default: a real LlmClient over `config`. */
  llm?(config: ProvidersConfig, meter: CostMeter, test: CompiledTest): StructuredLlm;
  /** `--capture-network`: mitmdump command and test hooks (default: `mitmdump` on PATH). */
  networkCapture?: Omit<RunNetworkCaptureOptions, 'signal'>;
  /** Extra runSuite test options (tests shorten grace periods). */
  testOptions?: Partial<SuiteTestOptions>;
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
    createPool: () => createDevicePool(),
  };
}

export class UsageError extends Error {
  override readonly name = 'UsageError';
}

export const USAGE = `Usage: appolo <command> [options]

Commands:
  run [paths...]   Run tests (files, directories or globs under the tests dir; none runs all)

Run options:
  --profile flash|pro      Agent profile (default flash)
  --strict                 Flaky tests count as failed
  --retries <n>            Retry a failed test up to n times, at most 10 (overrides each test's retries; 0 disables)
  --shards <n>             Run up to n tests at once, each on its own device, 1 to 32 (default 1); one merged report
  --artifacts <dir>        Reports and per-test artifacts (default ./artifacts)
  --env <name>             Env name or file (default: dev, or the only env)
  --max-cost-usd <usd>     Cap on each test's cost
  --max-run-cost-usd <usd> Cost limit for the whole run (default 20); reaching it stops the run (exit 2)
  --timeout-s <s>          Cap on each test's time limit
  --max-actions <n>        Cap on each test's device actions
  --platform android|ios   Only use devices of this platform
  --device <serial>        Use this device
  --models <file>          Models config (trusted unless inside the workspace)
  --no-cache               Do not read or write the replay cache (.appolo/cache)
  --update-cache           Run every step live (no replay); rewrite the replay cache of passing tests,
                           dropping entries past their last step
  --no-install             Do not install app_file on the leased devices (the app is already installed)
  --capture-network        Record each test's HTTP(S) traffic through mitmdump (mitmproxy 10.1+) into a
                           redacted network.har next to its events (Android devices)
  -h, --help               Show this help

Replay cache: by default steps of passing tests are recorded, and later runs replay them with no
model call. The cache is read only when the env file names the app build under test
(app_file.android / app_file.ios), whose sha256 pins every entry to that build; otherwise it is
only written.

App install: when the env file names the build for a platform (app_file.<platform>) and the
device's driver can install apps (iOS simulators and devices), appolo installs it once on each
device the run leases (every role's device in a multi-device test), before that device's first
test. It refuses a build that does not fit the device, or whose app id is not app.<platform> when
the env file sets app.<platform>. "Once" assumes nothing else reinstalls or removes the app on the
device during the run: another appolo run on this host sharing the device, another job or a person
breaks it, and appolo does not check again. A failed install makes the tests leased on that device
infrastructure errors (exit 2), with one warning; the device stays in the pool, so a later test
that leases it fails right after the driver starts, without a second install, while other devices
go on. Drivers that cannot install (Android) expect the app installed already (adb install).

Network capture: with --capture-network each test's device traffic goes through its own mitmdump
on 127.0.0.1 (adb reverse), and the HAR is redacted (auth headers, cookies, tokens, the env's
secret values) before it is written. HTTPS needs the app to trust user CAs (a debug build's
network_security_config) and the device to trust the run's mitmproxy CA. A missing or old
mitmdump fails the run before its first test; an incomplete capture is a run problem (exit 2).

Exit codes: 0 passed, 1 a test failed, 2 config or infrastructure error, 130 interrupted.
`;

export interface RunOptions {
  paths: string[];
  profile: Profile;
  strict: boolean;
  /** `--retries`: overrides every test's own `retries`. */
  retries?: number;
  /** `--shards`: tests run at once, each on its own leased device. */
  shards?: number;
  artifacts: string;
  env?: string;
  maxCostUsd?: number;
  /** `--max-run-cost-usd`: the run's cost limit (default `DEFAULT_BUDGETS.maxCostUsdPerRun`). */
  maxRunCostUsd?: number;
  timeoutS?: number;
  maxActions?: number;
  platform?: 'android' | 'ios';
  device?: string;
  models?: string;
  /**
   * Replay cache: `replay` (default) replays cached steps and stores the steps of passing tests;
   * it reads only when the env's `app_file` gives the build for the platform (its sha256 is in the
   * key), else it only stores. `update` (`--update-cache`) never reads, stores, and drops entries
   * past a test's last step. `off` (`--no-cache`) neither reads nor writes.
   */
  cache: 'replay' | 'update' | 'off';
  /** Install the env's `app_file` on each leased device whose driver can (default); `--no-install` turns it off. */
  install: boolean;
  /** `--capture-network`: a redacted HAR per test. */
  captureNetwork: boolean;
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

function retryCount(flag: string, raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!INTEGER.test(raw) || !Number.isSafeInteger(n) || n > MAX_RETRIES) {
    throw new UsageError(`--${flag} must be an integer from 0 to ${MAX_RETRIES}, got "${raw}"`);
  }
  return n;
}

/** Most tests one run drives at once (`--shards`). */
export const MAX_SHARDS = 32;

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

/** Parse `appolo run` arguments. Throws UsageError. */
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
        artifacts: { type: 'string' },
        env: { type: 'string' },
        'max-cost-usd': { type: 'string' },
        'max-run-cost-usd': { type: 'string' },
        'timeout-s': { type: 'string' },
        'max-actions': { type: 'string' },
        platform: { type: 'string' },
        device: { type: 'string' },
        models: { type: 'string' },
        'no-cache': { type: 'boolean' },
        'update-cache': { type: 'boolean' },
        'no-install': { type: 'boolean' },
        'capture-network': { type: 'boolean' },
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
  if (values['no-cache'] && values['update-cache']) throw new UsageError('--no-cache and --update-cache cannot be used together');
  const opts: RunOptions = {
    paths: positionals,
    profile: oneOf('profile', values.profile, ['flash', 'pro'] as const) ?? 'flash',
    strict: values.strict ?? false,
    artifacts: nonEmpty('artifacts', values.artifacts) ?? 'artifacts',
    cache: values['no-cache'] ? 'off' : values['update-cache'] ? 'update' : 'replay',
    install: !values['no-install'],
    captureNetwork: values['capture-network'] ?? false,
    help: values.help ?? false,
  };
  const env = nonEmpty('env', values.env);
  const maxCostUsd = positiveNumber('max-cost-usd', values['max-cost-usd']);
  const maxRunCostUsd = positiveNumber('max-run-cost-usd', values['max-run-cost-usd']);
  const timeoutS = positiveNumber('timeout-s', values['timeout-s']);
  const maxActions = positiveNumber('max-actions', values['max-actions'], true);
  const retries = retryCount('retries', values.retries);
  const shards = shardCount('shards', values.shards);
  const platform = oneOf('platform', values.platform, ['android', 'ios'] as const);
  const device = nonEmpty('device', values.device);
  const models = nonEmpty('models', values.models);
  return {
    ...opts,
    ...(env !== undefined ? { env } : {}),
    ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
    ...(maxRunCostUsd !== undefined ? { maxRunCostUsd } : {}),
    ...(timeoutS !== undefined ? { timeoutS } : {}),
    ...(maxActions !== undefined ? { maxActions } : {}),
    ...(retries !== undefined ? { retries } : {}),
    ...(shards !== undefined ? { shards } : {}),
    ...(platform ? { platform } : {}),
    ...(device !== undefined ? { device } : {}),
    ...(models !== undefined ? { models } : {}),
  };
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The CLI entry: returns the exit code. Never calls process.exit, except through `deps.exit` on a second Ctrl-C. */
export async function main(argv: readonly string[], overrides: Partial<CliDeps> = {}): Promise<number> {
  const deps: CliDeps = { ...defaultDeps(), ...overrides };
  const [command, ...rest] = argv;
  if (command === undefined || command === '--help' || command === '-h' || command === 'help') {
    deps[command === undefined ? 'stderr' : 'stdout'].write(USAGE);
    return command === undefined ? EXIT_USAGE : 0;
  }
  if (command !== 'run') {
    deps.stderr.write(`appolo: unknown command "${command}"\n\n${USAGE}`);
    return EXIT_USAGE;
  }
  let opts: RunOptions;
  try {
    opts = parseRunArgs(rest);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    deps.stderr.write(`appolo run: ${err.message}\nRun "appolo --help" for usage.\n`);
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
  const artifactsDir = path.resolve(cwd, opts.artifacts);
  const problems: RunProblem[] = [];
  const controller = new AbortController();

  let pool: CliPool | undefined;
  let network: RunNetworkCapture | undefined;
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
      stderr.write('\nappolo: cancelling the run (finishing the current step, writing reports); press Ctrl-C again to exit now\n');
      controller.abort(new Error('cancelled by signal'));
    } else if (interrupts === 2) {
      stderr.write('\nappolo: exiting now\n');
      // Best effort: give the pool up to RELEASE_ON_EXIT_MS to free its devices, then exit.
      // A further signal exits at once; exitOnce keeps deps.exit to a single call.
      // releaseOnce runs releaseAll on a later tick, so a synchronous throw becomes a rejection.
      // The capture's mitmdumps and CA key go too (bounded by the same wait).
      const closeNetwork = network ? network.dispose().catch(() => undefined) : Promise.resolve();
      if (!pool?.releaseAll && !network) return exitOnce();
      const timer = setTimeout(exitOnce, RELEASE_ON_EXIT_MS);
      void Promise.all([releaseOnce(), closeNetwork]).then(() => {
        clearTimeout(timer);
        exitOnce();
      });
    } else {
      exitOnce();
    }
  };
  deps.signals.on('SIGINT', onSignal);
  deps.signals.on('SIGTERM', onSignal);
  // Ref'd on purpose: the run's own timers may be unref'd, and the process must not exit mid-run.
  const keepAlive = setInterval(() => {}, 60_000);

  try {
    let workspace: Workspace | undefined;
    let plan: RunPlan | undefined;
    try {
      workspace = await findWorkspace(cwd, { home: deps.home });
      plan = await planRun({
        workspace,
        selectors: opts.paths,
        ...(opts.env !== undefined ? { env: opts.env } : {}),
        ...(opts.platform ? { platform: opts.platform } : {}),
        cwd,
        processEnv: env,
      });
    } catch (err) {
      problems.push({ kind: 'spec', message: messageOf(err) });
    }

    let models: ProvidersConfig | undefined;
    try {
      const userConfigPath = deps.userConfigPath ?? defaultUserConfigPath(env, deps.home);
      const loaded = await loadModelsConfig({
        ...(opts.models !== undefined ? { flagPath: opts.models } : {}),
        ...(userConfigPath !== undefined ? { userConfigPath } : {}),
        ...(workspace ? { workspace } : {}),
        env,
        cwd,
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
    for (const s of plan?.skipped ?? []) stdout.write(scrub(`skipped ${s.test.id}: ${s.reason}\n`));

    const app = plan?.env.app ?? {};
    const appIds = opts.platform ? [app[opts.platform]] : [app.android, app.ios];
    const ids = [...new Set(appIds.filter((a): a is string => !!a))];
    const budget: RunBudgetConfig = {
      caps: {
        ...(opts.maxCostUsd !== undefined ? { maxCostUsd: opts.maxCostUsd } : {}),
        ...(opts.timeoutS !== undefined ? { timeoutS: opts.timeoutS } : {}),
        ...(opts.maxActions !== undefined ? { maxActionsPerTest: opts.maxActions } : {}),
      },
      ...(opts.maxRunCostUsd !== undefined ? { maxCostUsdPerRun: opts.maxRunCostUsd } : {}),
    };
    const filter: DeviceFilter = {
      ...(opts.platform ? { platform: opts.platform } : {}),
      ...(opts.device !== undefined ? { id: opts.device } : {}),
    };
    const config = models;
    const llm = (meter: CostMeter, test: CompiledTest): StructuredLlm =>
      deps.llm ? deps.llm(config!, meter, test) : createLlmClient({ config: config!, env, meter });

    // The replay cache lives in the workspace; its redactor is the run's vault, so no secret value reaches disk.
    // Both the store's and the recorder's warnings go to stderr, scrubbed.
    const cacheWarn = (m: string): void => { stderr.write(`warning: ${scrub(m)}\n`); };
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
    // second install; the pool may hand the device to the next test again (it has no way to skip it).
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

    /**
     * A multi-device test: one device per role, all or none (`acquireMany`). A role's platform is
     * its own, else `--platform`, else the test's single `platforms:` entry, else any. Each role
     * gets the app id of its leased device's platform. No build is hashed: the replay cache is
     * off for multi-device tests. The build is installed on every role's device, as for one device
     * (once per device per run, before the test's budget starts); a failed install on any of them
     * makes the test an infra error. `--device` picks one device, so it cannot serve several roles.
     */
    const leaseRoles = async (p: CliPool, test: CompiledTest, signal?: AbortSignal): Promise<DriverLease> => {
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
      const drivers = await p.acquireMany(filters, signal);
      const releaseAll = async (): Promise<void> => {
        const out = await Promise.allSettled(drivers.map((d) => p.release(d)));
        const failed = out.flatMap((o, i) => (o.status === 'rejected' ? [`${roles[i]!.role} (${drivers[i]!.device.id}): ${messageOf(o.reason)}`] : []));
        if (failed.length) throw new Error(failed.join('; '));
      };
      if (installer) {
        // Every device installs at once; each settles before the lease is given back on a failure.
        const installs = await Promise.allSettled(drivers.map((d) => installer.ensure(d, signal)));
        const failed = installs.find((o): o is PromiseRejectedResult => o.status === 'rejected');
        if (failed) {
          // runSuite releases only the leases it gets: give the devices back here.
          await releaseAll().catch((releaseErr: unknown) => {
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
          // TODO(reset): as for one device, releasing disposes each driver session but does not reset the device.
          release: releaseAll,
        };
      } catch (err) {
        await releaseAll().catch(() => {});
        throw err;
      }
    };

    // Network capture: mitmdump is checked (and its CA made) once, before any test or device work.
    if (opts.captureNetwork && !problems.length && plan && config && plan.selected.length) {
      try {
        // No process-wide signal handler: the first Ctrl-C cancels gracefully (each test still finishes
        // its capture), the second disposes the capture below before exiting.
        network = await RunNetworkCapture.open({ signalCleanup: null, ...deps.networkCapture, signal: controller.signal });
      } catch (err) {
        if (!controller.signal.aborted) problems.push({ kind: 'config', message: scrub(messageOf(err)) });
      }
    }
    const captureNetwork = network;

    // With a spec or config problem nothing runs; runSuite still writes the reports.
    const tests = problems.length || !plan || !config ? [] : plan.selected;
    const result = await runSuite({
      suiteName: workspace ? path.basename(workspace.root) : 'appolo',
      tests,
      acquireDriver: async (test, signal): Promise<DriverLease> => {
        pool ??= deps.createPool();
        const p = pool;
        if (test.devices) return leaseRoles(p, test, signal);
        const driver = await p.acquire(filter, signal);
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
          // TODO(reset): DevicePool has no reset/discard yet. Releasing disposes the driver session
          // (LocalDevicePool.release), so a stray call cannot reach the next test through it, but the
          // device itself is not reset when `reset` is true.
          release: async () => {
            await p.release(driver);
          },
        };
      },
      llm,
      budget,
      signal: controller.signal,
      artifactsDir,
      sink: (_test, dir) => jsonlSink(dir, { scrub, relativeTo: cwd }),
      ...(captureNetwork ? { networkCapture: (_test: CompiledTest, dir: string) => captureNetwork.hook(dir) } : {}),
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
        ...deps.testOptions,
      },
    });

    stdout.write(`${formatBudgetSummary(result.budget)}\n`);
    for (const p of result.problems) stderr.write(`problem (${p.kind}): ${scrub(p.message)}\n`);
    if (result.reports) {
      stdout.write(`reports:\n  ${result.reports.junit}\n  ${result.reports.summary}\n  ${result.reports.json}\n`);
    }
    if (result.cancelled) stdout.write('run cancelled\n');
    stdout.write(`exit code ${result.exitCode}\n`);
    return result.exitCode;
  } finally {
    clearInterval(keepAlive);
    deps.signals.off('SIGINT', onSignal);
    deps.signals.off('SIGTERM', onSignal);
    await releaseOnce();
    await network?.dispose().catch(() => undefined);
  }
}
