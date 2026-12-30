/**
 * Readiness checks for this machine: host tools, devices, drivers, models and the workspace, each
 * with a status and a concrete fix. The MCP server's `diagnose_setup` tool and `apollo-run doctor` call
 * `runDoctor`. Nothing here changes the machine or a device: every host command is a
 * version or list call, run through the injected Runner (`@apollo-run/security` run by default:
 * argument arrays, no shell) with a timeout and the caller's signal; adb shell commands go through
 * the Adb class and its shell allowlist. The one program started is mitmdump, on 127.0.0.1 with a
 * private temp directory, and it is stopped and the directory removed at once. Results name
 * environment variables, never their values.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  Adb,
  defaultRunner,
  Devicectl,
  deviceStateOf,
  discoverAndroid,
  helperInstallFromEnv,
  isDevicectlMissing,
  notReadyReason,
  resolveAndroidArtifacts,
  resolveIosArtifacts,
  resolveIosDeviceArtifacts,
  Simctl,
  type DeviceInfo,
  type HelperInstallOptions,
  type Platform,
  type Runner,
} from '@apollo-run/devices';
import { MITMDUMP_INSTALL_HINT, preflightMitmdump, RunNetworkCapture } from '@apollo-run/network';
import { createLlmClient, type Env } from '@apollo-run/providers';
import type { RunResult } from '@apollo-run/security';
import { findWorkspace, listEnvNames, loadEnvFile, type Workspace } from '@apollo-run/spec';
import { ALLOW_NAMES, loadAllowConfig } from './allow.js';
import { tracedRunner, type DebugLog } from './debug.js';
import { LIMIT_KEYS, loadUserLimits } from './limits.js';
import { defaultUserConfigPath, loadModelsConfig } from './models-config.js';

export type DoctorStatus = 'ok' | 'warn' | 'fail' | 'skip';

export interface DoctorCheck {
  /** Stable id, e.g. `adb`, `android-devices`. */
  id: string;
  title: string;
  /** The platform the check is for; null when it matters for both. */
  platform: Platform | null;
  /** `fail`: tests cannot run as things are; `warn`: something optional or partial; `skip`: not applicable here. */
  status: DoctorStatus;
  /** What was found, in one or two sentences. */
  summary: string;
  /** What to do about it; null when there is nothing to do. */
  fix: string | null;
}

/**
 * The version of the doctor report's shape (`DoctorReport`, as `apollo-run doctor --json` prints it and
 * the MCP `diagnose_setup` tool returns it). Adding a field or a check keeps it; removing or renaming a
 * field, or changing its type or meaning, increases it (the rule of summary.json: docs/summary-json.md).
 */
export const DOCTOR_SCHEMA_VERSION = 1;

export interface DoctorReport {
  /** DOCTOR_SCHEMA_VERSION. The first key, so a reader can check it before anything else. */
  schemaVersion: typeof DOCTOR_SCHEMA_VERSION;
  checks: DoctorCheck[];
  /** No check failed. */
  ok: boolean;
  counts: Record<DoctorStatus, number>;
}

export interface DoctorOptions {
  /** Only the checks for this platform, plus the common ones. Default: both. */
  platform?: Platform;
  /** Where the workspace is searched from. */
  cwd: string;
  home?: string;
  /** The environment apollo runs in (keys, SDK paths). Only names are reported. */
  env: Env;
  /** The user-level config (models, limits:, allow:). Default: as `apollo-run run` finds it. */
  userConfigPath?: string;
  /** Runs every host command. Default: `@apollo-run/security` run. */
  run?: Runner;
  /** Default: `process.platform`. iOS checks need macOS. */
  hostPlatform?: NodeJS.Platform;
  /** Default: `process.versions.node`. */
  nodeVersion?: string;
  /**
   * Starts mitmdump and stops it again, as a run with `--capture-network` does before its first
   * test. Default: a real start, only with the default `run` (a caller's Runner starts no program).
   */
  mitmdumpStart?: (signal: AbortSignal | undefined) => Promise<void>;
  /** Checksum rule for the driver helpers. Default: from `env` (helperInstallFromEnv). */
  helperInstall?: HelperInstallOptions;
  /** Time limit of each host command. Default DOCTOR_COMMAND_TIMEOUT_MS. */
  timeoutMs?: number;
  /**
   * Time limit of the whole diagnosis. Default DOCTOR_DEADLINE_MS. Checks still running then are
   * cancelled and each unfinished group is reported as a `<group>-timed-out` check.
   */
  deadlineMs?: number;
  signal?: AbortSignal;
  /**
   * `apollo-run doctor --debug`: gets a line for the workspace and the models config the checks
   * loaded and for every host command they ran (its arguments, exit code and time, not its output).
   */
  debug?: DebugLog;
}

/** Time limit of each host command the checks run. */
export const DOCTOR_COMMAND_TIMEOUT_MS = 15_000;
/** Time limit of a whole diagnosis: what has finished by then is returned, the rest is reported as timed out. */
export const DOCTOR_DEADLINE_MS = 60_000;
/** The oldest Node.js apollo-run supports (package.json `engines`). */
export const MIN_NODE_VERSION = { major: 22, minor: 12 } as const;
/** The oldest Xcode the iOS driver builds with (scripts/build-drivers-ios.sh). */
export const MIN_XCODE_MAJOR = 16;

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const isMissing = (err: unknown): boolean => (err as NodeJS.ErrnoException)?.code === 'ENOENT';
const firstLine = (text: string): string => text.trim().split('\n')[0]?.trim() ?? '';
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const duration = (ms: number): string => (ms < 1000 ? `${ms} ms` : `${Math.round(ms / 1000)} s`);

const ADB_INSTALL =
  'Install the Android SDK platform-tools (Android Studio > Settings > Android SDK > SDK Tools, or `sdkmanager "platform-tools"`; ' +
  '`brew install --cask android-platform-tools` on macOS, `sudo apt install adb` on Debian/Ubuntu), then put platform-tools on PATH or set ANDROID_HOME to the SDK.';

/** A real start and stop of mitmdump, in a private directory that is removed again. */
async function startMitmdump(env: NodeJS.ProcessEnv, readyTimeoutMs: number, signal: AbortSignal | undefined): Promise<void> {
  const capture = await RunNetworkCapture.open({ env, capture: { readyTimeoutMs }, ...(signal ? { signal } : {}) });
  await capture.dispose();
}

/** A host command's outcome: its result, or why it could not run. */
type Ran = { ok: true; result: RunResult } | { ok: false; missing: boolean; error: string };

/** The kinds of iOS target: simulators and real devices need different runners, so each can run without the other. */
type IosTarget = 'simulator' | 'physical';

/** Checks that run one after another; the groups run at once. */
interface CheckGroup {
  id: string;
  title: string;
  platform: Platform | null;
  /** The group's checks so far, in order: what it reports if the deadline cuts it short. */
  checks: DoctorCheck[];
  finished: boolean;
  done: Promise<void>;
}

/**
 * For a server that counts as on another computer. `adb kill-server` is not advised there: it
 * stops whichever server the variables name, and no server can be started from here in its place.
 */
const REMOTE_ADB_FIX = 'Run apollo-run on that computer. If the server is on this one, name it `localhost`; to use devices here, unset ADB_SERVER_HOST, ANDROID_ADB_SERVER_ADDRESS and ADB_SERVER_SOCKET.';

/** What to do when a group of checks did not finish within the deadline. */
const TIMED_OUT_FIX: Record<string, string> = {
  android: 'Restart the adb server (`adb kill-server`, then `adb start-server`) and reconnect or restart the device that does not answer, then call diagnose again.',
  ios: 'Quit Simulator.app (or reboot the Mac if CoreSimulator does not answer), open Xcode once, then call diagnose again.',
};

/**
 * Run every check and return them in a fixed order. Never throws for a failed check (an abort of
 * `signal` rejects). Checks of one platform run one after another; the groups run at once. The
 * whole diagnosis is bounded by `deadlineMs`: then the commands still running are cancelled, what
 * finished is returned, and each unfinished group adds a `<group>-timed-out` check (for a
 * platform, one that keeps it from running).
 */
export async function runDoctor(opts: DoctorOptions): Promise<DoctorReport> {
  opts.signal?.throwIfAborted();
  const deadlineMs = opts.deadlineMs ?? DOCTOR_DEADLINE_MS;
  const deadline = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, deadline.signal]) : deadline.signal;
  const ctx = new Doctor({ ...opts, signal });
  const android = opts.platform !== 'ios';
  const ios = opts.platform !== 'android';
  const group = (id: string, title: string, platform: Platform | null, run: (out: DoctorCheck[]) => unknown): CheckGroup => {
    const g: CheckGroup = { id, title, platform, checks: [], finished: false, done: Promise.resolve() };
    g.done = Promise.resolve()
      .then(() => run(g.checks))
      .then(() => {
        g.finished = true;
      });
    return g;
  };
  const groups: CheckGroup[] = [
    group('node', 'Node.js', null, (out) => out.push(ctx.node())),
    group('workspace', 'Workspace', null, (out) => ctx.workspaceChecks(out)),
    group('models', 'Models', null, async (out) => out.push(await ctx.models())),
    group('user-config', 'User config', null, async (out) => out.push(await ctx.userConfig())),
    ...(android ? [group('android', 'Android', 'android', (out) => ctx.androidChecks(out))] : []),
    ...(ios ? [group('ios', 'iOS', 'ios', (out) => ctx.iosChecks(out))] : []),
    group('mitmdump', 'mitmdump', null, async (out) => out.push(await ctx.mitmdump())),
  ];
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  // Settles when the deadline passes (resolves) or the caller aborts (rejects), even if a command ignores its signal.
  const stop = new Promise<void>((resolve, reject) => {
    timer = setTimeout(() => {
      deadline.abort(new Error(`diagnose did not finish within ${duration(deadlineMs)}`));
      resolve();
    }, deadlineMs);
    onAbort = () => reject(opts.signal!.reason);
    opts.signal?.addEventListener('abort', onAbort, { once: true });
  });
  try {
    await Promise.race([
      Promise.all(
        groups.map((g) =>
          g.done.catch((err: unknown) => {
            // Cut short by the deadline: reported below. Anything else (the caller's abort) rejects.
            if (deadline.signal.aborted && !opts.signal?.aborted) return;
            throw err;
          }),
        ),
      ),
      stop,
    ]);
  } finally {
    clearTimeout(timer);
    if (onAbort) opts.signal?.removeEventListener('abort', onAbort);
  }
  opts.signal?.throwIfAborted();
  const checks: DoctorCheck[] = [];
  for (const g of groups) {
    // A snapshot: a group cut short may still push into its own list later.
    checks.push(...g.checks);
    if (g.finished) continue;
    const done = g.checks.map((c) => c.id);
    const timedOut: DoctorCheck = {
      id: `${g.id}-timed-out`,
      title: `${g.title} checks (time limit)`,
      platform: g.platform,
      status: g.platform ? ctx.severity(g.platform) : 'warn',
      summary:
        `timed out: the ${g.title} checks did not finish within ${duration(deadlineMs)} (a host command did not answer)` +
        (done.length ? `; finished before: ${done.join(', ')}` : '; none finished'),
      fix: (g.id === 'android' && ctx.remoteAdb() ? REMOTE_ADB_FIX : TIMED_OUT_FIX[g.id]) ?? 'Call diagnose again; if it times out again, run that tool by hand to see where it hangs.',
    };
    checks.push(g.platform ? ctx.blocker(timedOut) : timedOut);
  }
  ctx.settleDeviceSeverity(checks);
  const counts: Record<DoctorStatus, number> = { ok: 0, warn: 0, fail: 0, skip: 0 };
  for (const c of checks) counts[c.status]++;
  return { schemaVersion: DOCTOR_SCHEMA_VERSION, checks, ok: counts.fail === 0, counts };
}

class Doctor {
  readonly run: Runner;
  readonly env: Env;
  readonly timeoutMs: number;
  readonly mac: boolean;
  readonly helperInstall: Required<HelperInstallOptions>;
  /** Ready devices per platform, once their check ran (for settleDeviceSeverity). */
  readonly ready: Partial<Record<Platform, number>> = {};
  /** Checks whose status came from `severity`: what keeps a platform from running at all. */
  readonly blocking = new WeakSet<DoctorCheck>();
  /** Ready iOS devices per target kind, once their check ran. */
  readonly readyIos: Record<IosTarget, number> = { simulator: 0, physical: 0 };
  /** Blocking iOS checks that keep only one kind of target from running (no simulator booted, no simulator runner). */
  readonly blockingIos = new WeakMap<DoctorCheck, IosTarget>();
  /** The signed runner for real iOS devices is built (without it they cannot run; optional, so not a blocker). */
  deviceRunnerBuilt = false;

  constructor(readonly opts: DoctorOptions) {
    this.run = opts.debug ? tracedRunner(opts.run ?? defaultRunner, opts.debug, 'doctor ran') : (opts.run ?? defaultRunner);
    this.env = opts.env;
    this.timeoutMs = opts.timeoutMs ?? DOCTOR_COMMAND_TIMEOUT_MS;
    this.mac = (opts.hostPlatform ?? process.platform) === 'darwin';
    const fromEnv = helperInstallFromEnv(opts.env as NodeJS.ProcessEnv);
    this.helperInstall = { allowUnverified: opts.helperInstall?.allowUnverified ?? fromEnv.allowUnverified };
  }

  /** Run `file args` with the timeout; a missing program or a spawn error is not a throw. An abort is. */
  async exec(file: string, args: readonly string[]): Promise<Ran> {
    try {
      return { ok: true, result: await this.run(file, args, { timeoutMs: this.timeoutMs, ...(this.opts.signal ? { signal: this.opts.signal } : {}), maxOutputBytes: 1024 * 1024 }) };
    } catch (err) {
      this.opts.signal?.throwIfAborted();
      return { ok: false, missing: isMissing(err), error: messageOf(err) };
    }
  }

  /**
   * How bad it is that `platform` cannot run: a failure when it was asked for, or when it is the
   * only one this host can test (Android off macOS); else a warning, made a failure by
   * settleDeviceSeverity when no platform has a ready device.
   */
  severity(platform: Platform): DoctorStatus {
    return this.opts.platform === platform || (platform === 'android' && !this.mac) ? 'fail' : 'warn';
  }

  /**
   * `check`, remembered as one that keeps its platform from running (see settleDeviceSeverity), or
   * only one kind of iOS target (`target`).
   */
  blocker(check: DoctorCheck, target?: IosTarget): DoctorCheck {
    this.blocking.add(check);
    if (target) this.blockingIos.set(check, target);
    return check;
  }

  node(): DoctorCheck {
    const raw = this.opts.nodeVersion ?? process.versions.node;
    const [major = 0, minor = 0] = raw.split('.').map((n) => Number.parseInt(n, 10));
    const ok = major > MIN_NODE_VERSION.major || (major === MIN_NODE_VERSION.major && minor >= MIN_NODE_VERSION.minor);
    const want = `${MIN_NODE_VERSION.major}.${MIN_NODE_VERSION.minor}`;
    return {
      id: 'node',
      title: 'Node.js',
      platform: null,
      status: ok ? 'ok' : 'fail',
      summary: ok ? `Node.js ${raw}` : `Node.js ${raw} is older than ${want}, the oldest apollo-run supports`,
      fix: ok ? null : `Install Node.js ${want} or newer (https://nodejs.org, or \`nvm install 22\`), then reinstall (\`npm ci\`).`,
    };
  }

  /** The workspace and env file checks, pushed onto `checks` as they finish. */
  async workspaceChecks(checks: DoctorCheck[] = []): Promise<DoctorCheck[]> {
    const base = { id: 'workspace', title: 'Workspace config', platform: null };
    let ws: Workspace;
    try {
      ws = await findWorkspace(this.opts.cwd, this.opts.home !== undefined ? { home: this.opts.home } : {});
      this.opts.debug?.(`doctor: workspace ${ws.root} (tests ${ws.testsDir}, env ${ws.envDir}, config ${ws.configPath ?? 'none'}), found from ${this.opts.cwd}`);
    } catch (err) {
      const message = messageOf(err);
      this.opts.debug?.(`doctor: no workspace loaded from ${this.opts.cwd}: ${message}`);
      if (/No apollo workspace found/.test(message)) {
        checks.push({ ...base, status: 'warn', summary: message, fix: 'Create .apollo/ (tests go in .apollo/tests/) or apollo.config.yaml in the project root, or start apollo there.' });
        return checks;
      }
      checks.push({ ...base, status: 'fail', summary: `the workspace config does not parse: ${message}`, fix: 'Fix apollo.config.yaml as the message says (its `paths:` section).' });
      return checks;
    }
    checks.push(ws.configWarnings.length
      ? { ...base, status: 'warn', summary: `workspace at ${ws.root}; ${ws.configWarnings.join('; ')}`, fix: 'Rename or remove the sections apollo does not read.' }
      : { ...base, status: 'ok', summary: `workspace at ${ws.root}`, fix: null });
    let envs: { name: string; file: string }[] = [];
    try {
      envs = await listEnvNames(ws);
    } catch (err) {
      checks.push({ id: 'env-files', title: 'Env files', platform: null, status: 'fail', summary: messageOf(err), fix: 'Keep one file per env name in the env directory.' });
      return checks;
    }
    const broken: string[] = [];
    const missing: string[] = [];
    for (const { name, file } of envs) {
      try {
        const env = await loadEnvFile(file, { name, processEnv: this.env, cwd: ws.root });
        const unset = Object.keys(env.missingSecrets).sort();
        if (unset.length) missing.push(`${name}: ${unset.map((s) => `${s} (${env.secretRefs[s] ?? '?'})`).join(', ')}`);
      } catch (err) {
        broken.push(`${path.relative(ws.root, file)}: ${messageOf(err)}`);
      }
    }
    if (envs.length === 0) {
      checks.push({ id: 'env-files', title: 'Env files', platform: null, status: 'ok', summary: 'no env files (tests run without app ids, variables or secrets)', fix: null });
    } else if (broken.length) {
      checks.push({ id: 'env-files', title: 'Env files', platform: null, status: 'fail', summary: `${plural(broken.length, 'env file')} do not load: ${broken.join('; ')}`, fix: 'Fix the env files as the messages say.' });
    } else if (missing.length) {
      checks.push({
        id: 'env-files',
        title: 'Env files',
        platform: null,
        status: 'warn',
        summary: `secrets whose environment variable is not set (tests that use them fail): ${missing.join('; ')}`,
        fix: 'Export those environment variables where apollo runs (for the MCP server: its env in the host\'s MCP config).',
      });
    } else {
      checks.push({ id: 'env-files', title: 'Env files', platform: null, status: 'ok', summary: `${plural(envs.length, 'env')} load: ${envs.map((e) => e.name).join(', ')}`, fix: null });
    }
    return checks;
  }

  /** The workspace of the cwd; undefined without one that loads (the workspace checks say why). */
  private async loadedWorkspace(): Promise<Workspace | undefined> {
    return findWorkspace(this.opts.cwd, this.opts.home !== undefined ? { home: this.opts.home } : {}).catch(() => undefined);
  }

  /** The `limits:` section and `allow:` list of the user-level config, read by the loaders a run uses. */
  async userConfig(): Promise<DoctorCheck> {
    const base = { id: 'user-config', title: 'User config (limits:, allow:)', platform: null };
    const workspace = await this.loadedWorkspace();
    const userConfigPath = this.opts.userConfigPath ?? defaultUserConfigPath(this.env, this.opts.home);
    const from = { cwd: this.opts.cwd, ...(this.opts.home !== undefined ? { home: this.opts.home } : {}) };
    const [limits, allow] = await Promise.allSettled([
      loadUserLimits(userConfigPath, workspace, from),
      loadAllowConfig({ ...(userConfigPath !== undefined ? { userConfigPath } : {}), ...(workspace ? { workspace } : {}), from }),
    ]);
    if (limits.status === 'rejected' || allow.status === 'rejected') {
      // A file that does not parse fails both readers with one message.
      const errors = new Set([limits, allow].flatMap((r) => (r.status === 'rejected' ? [messageOf(r.reason)] : [])));
      return {
        ...base,
        status: 'fail',
        summary: [...errors].join('; '),
        fix: `Fix ${userConfigPath} as the message says (limits: keys: ${LIMIT_KEYS.join(', ')}; allow: names: ${Object.keys(ALLOW_NAMES).join(', ')}).`,
      };
    }
    const ignored = [...limits.value.ignored, ...allow.value.ignored];
    const summary =
      `${Object.keys(limits.value.limits).length ? `limits: from ${limits.value.source}` : 'no limits: set'}; ` +
      `${allow.value.names.length ? `allow: ${allow.value.names.join(', ')}` : 'no allow: grants'}`;
    if (ignored.length) {
      return {
        ...base,
        status: 'warn',
        summary: `${summary}; ${ignored.join('; ')}`,
        fix: 'Put limits: and allow: in the user-level config, outside the workspace and its git checkout.',
      };
    }
    return { ...base, status: 'ok', summary, fix: null };
  }

  /** The models config, and whether each role's provider has its credentials (names only). */
  async models(): Promise<DoctorCheck> {
    const base = { id: 'models', title: 'Models and provider keys', platform: null };
    const workspace = await this.loadedWorkspace();
    const userConfigPath = this.opts.userConfigPath ?? defaultUserConfigPath(this.env, this.opts.home);
    let loaded: Awaited<ReturnType<typeof loadModelsConfig>>;
    try {
      // Without a workspace (none, or its config does not load), trust is judged from the cwd, as `apollo-run run` judges it.
      loaded = await loadModelsConfig({
        ...(userConfigPath !== undefined ? { userConfigPath } : {}),
        ...(workspace ? { workspace } : {}),
        env: this.env,
        cwd: this.opts.cwd,
        ...(this.opts.home !== undefined ? { home: this.opts.home } : {}),
      });
    } catch (err) {
      this.opts.debug?.(`doctor: the models config does not load (user-level config ${userConfigPath ?? 'none'}): ${messageOf(err)}`);
      return { ...base, status: 'fail', summary: `the models config does not load: ${messageOf(err)}`, fix: 'Fix the models config as the message says.' };
    }
    const where = loaded.source.file ? `${loaded.source.file} (${loaded.source.trusted ? 'trusted' : 'untrusted'})` : 'no config file';
    this.opts.debug?.(`doctor: models config ${loaded.source.file ? `${loaded.source.file} (${loaded.source.kind}, ${loaded.source.trusted ? 'trusted' : 'untrusted'})` : 'no config file'}; user-level config ${userConfigPath ?? 'none'}`);
    const warnings: string[] = [];
    const client = createLlmClient({ config: loaded.config, env: this.env, runtime: { warn: (m) => warnings.push(m) } });
    const byModel = new Map<string, string[]>();
    const problems: string[] = [];
    for (const role of ['planner', 'grounder', 'verifier'] as const) {
      try {
        const id = client.model(role).id;
        byModel.set(id, [...(byModel.get(id) ?? []), role]);
      } catch (err) {
        problems.push(`${role}: ${messageOf(err)}`);
      }
    }
    const roles = [...byModel].map(([id, rs]) => `${id} (${rs.join(', ')})`);
    if (problems.length && roles.length === 0 && problems.every((p) => /No model for role/.test(p))) {
      return {
        ...base,
        status: 'warn',
        summary: `no model is configured (${where}): apollo-run run needs one; the MCP server does not (the calling agent answers a run's questions, and drives a device itself)`,
        fix: 'Set models.default to provider/model in ~/.config/apollo/config.yaml (or APOLLO_MODEL) and export that provider\'s key, e.g. ANTHROPIC_API_KEY or OPENAI_API_KEY.',
      };
    }
    if (problems.length) {
      return {
        ...base,
        status: 'fail',
        summary: `models from ${where}: ${problems.join('; ')}`,
        fix: 'Export the named key variables where apollo runs (for the MCP server: its env in the host\'s MCP config), or change the models config. Without them, run_tests asks the agent that calls it instead of a model.',
      };
    }
    return { ...base, status: warnings.length ? 'warn' : 'ok', summary: `models from ${where}: ${roles.join(', ')}; credentials found${warnings.length ? `; ${warnings.join('; ')}` : ''}`, fix: warnings.length ? 'See the warnings.' : null };
  }

  /** The Android checks, pushed onto `checks` as they finish. */
  async androidChecks(checks: DoctorCheck[] = []): Promise<DoctorCheck[]> {
    let adbPath = '';
    let unusable = '';
    try {
      adbPath = new Adb({ env: this.env as NodeJS.ProcessEnv, run: this.run }).path;
    } catch (err) {
      // A server port that is not a number: no adb command can be made.
      unusable = messageOf(err);
    }
    const fix = 'Set ANDROID_ADB_SERVER_PORT to the port the adb server listens on (5037 unless you changed it), or unset it.';
    const adb = adbPath
      ? await this.adb(adbPath)
      : { check: this.blocker({ id: 'adb', title: 'adb', platform: 'android', status: this.severity('android'), summary: unusable, fix }), present: false };
    checks.push(adb.check, this.androidSdk());
    checks.push(adb.present ? await this.androidDevices(adbPath) : this.blocker({
      id: 'android-devices', title: 'Android devices', platform: 'android', status: this.severity('android'), summary: 'not checked: adb is not usable', fix: adb.check.fix,
    }));
    checks.push(this.androidDriver());
    checks.push(await this.scrcpy());
    return checks;
  }

  /** Whether adb's server counts as on another computer; false where no adb can be made. */
  remoteAdb(): boolean {
    try {
      return new Adb({ env: this.env as NodeJS.ProcessEnv, run: this.run }).remoteServer;
    } catch {
      return false;
    }
  }

  private restartAdbFix(): string {
    return this.remoteAdb() ? REMOTE_ADB_FIX : 'Restart the adb server: `adb kill-server`, then `adb start-server`.';
  }

  async adb(adbPath: string): Promise<{ check: DoctorCheck; present: boolean }> {
    const base = { id: 'adb', title: 'adb', platform: 'android' as const };
    const ran = await this.exec(adbPath, ['version']);
    if (!ran.ok) {
      return {
        check: this.blocker({ ...base, status: this.severity('android'), summary: ran.missing ? `adb was not found (${adbPath === 'adb' ? 'not on PATH, and ANDROID_HOME has no platform-tools' : adbPath})` : `adb could not run: ${ran.error}`, fix: ADB_INSTALL }),
        present: false,
      };
    }
    const r = ran.result;
    if (r.timedOut) {
      const summary = `\`adb version\` timed out after ${Math.round(this.timeoutMs / 1000)} s`;
      // `adb version` asks no server: a remote one is not why, and is not to be restarted.
      const fix = this.remoteAdb() ? 'Check that `adb version` answers in a terminal, and reinstall platform-tools if it does not.' : this.restartAdbFix();
      return { check: this.blocker({ ...base, status: this.severity('android'), summary, fix }), present: false };
    }
    if (r.code !== 0) {
      return { check: this.blocker({ ...base, status: this.severity('android'), summary: `\`adb version\` exited ${r.code}: ${firstLine(r.stderr || r.stdout)}`, fix: ADB_INSTALL }), present: false };
    }
    const version = /Android Debug Bridge version ([\d.]+)/.exec(r.stdout)?.[1];
    const platformTools = /^Version ([\w.-]+)/m.exec(r.stdout)?.[1];
    return { check: { ...base, status: 'ok', summary: `adb ${version ?? '(version unknown)'}${platformTools ? ` (platform-tools ${platformTools})` : ''} at ${adbPath}`, fix: null }, present: true };
  }

  androidSdk(): DoctorCheck {
    const base = { id: 'android-sdk', title: 'Android SDK and emulator', platform: 'android' as const };
    const name = this.env.ANDROID_HOME ? 'ANDROID_HOME' : this.env.ANDROID_SDK_ROOT ? 'ANDROID_SDK_ROOT' : undefined;
    const sdk = name ? this.env[name]! : undefined;
    if (!sdk) {
      return { ...base, status: 'warn', summary: 'ANDROID_HOME is not set: emulators and the SDK tools are not found', fix: 'Set ANDROID_HOME to the Android SDK (Android Studio > Settings > Android SDK shows its path, e.g. ~/Library/Android/sdk or ~/Android/Sdk).' };
    }
    if (!existsSync(sdk)) return { ...base, status: 'warn', summary: `${name} points at ${sdk}, which does not exist`, fix: `Set ${name} to the Android SDK directory.` };
    const emulator = path.join(sdk, 'emulator', process.platform === 'win32' ? 'emulator.exe' : 'emulator');
    if (!existsSync(emulator)) {
      return { ...base, status: 'warn', summary: `SDK at ${sdk} (${name}) has no emulator`, fix: 'Install the emulator: Android Studio > SDK Manager > SDK Tools > Android Emulator, or `sdkmanager "emulator"`; create a device in Device Manager.' };
    }
    return { ...base, status: 'ok', summary: `SDK at ${sdk} (${name}), emulator installed`, fix: null };
  }

  async androidDevices(adbPath: string): Promise<DoctorCheck> {
    const base = { id: 'android-devices', title: 'Android devices', platform: 'android' as const };
    let devices: DeviceInfo[];
    const adb = new Adb({ env: this.env as NodeJS.ProcessEnv, run: this.run, adbPath });
    try {
      devices = await discoverAndroid(adb, this.opts.signal, { timeoutMs: this.timeoutMs, checkTunnel: true });
    } catch (err) {
      this.opts.signal?.throwIfAborted();
      const where = adb.remoteHost !== undefined ? ` (adb's server counts as on another computer: ${adb.remoteHost})` : '';
      return this.blocker({ ...base, status: this.severity('android'), summary: `listing devices failed: ${messageOf(err).replace(/:?\s*$/, '')}${where}`, fix: this.restartAdbFix() });
    }
    // Its `adb forward` opens the driver's port over there.
    if (adb.remoteHost !== undefined) {
      const listed = devices.length ? `its ${plural(devices.length, 'device')} (${devices.map((d) => d.id).join(', ')})` : 'devices there';
      return this.blocker({
        ...base,
        status: this.severity('android'),
        summary: `adb's server counts as on another computer (${adb.remoteHost}): if it is one, Android tests cannot drive or record ${listed}, since \`adb forward\` opens the driver's port there`,
        fix: REMOTE_ADB_FIX,
      });
    }
    if (devices.some((d) => d.adbTunneled)) {
      return this.blocker({
        ...base,
        status: this.severity('android'),
        summary: `adb's server seems to be reached through a tunnel or a forwarded port: Android tests cannot drive or record its ${plural(devices.length, 'device')} (${devices.map((d) => d.id).join(', ')}), since \`adb forward\` opens the driver's port where the server runs`,
        fix: 'Run apollo-run where the adb server runs.',
      });
    }
    return this.deviceCheck(base, devices, {
      none: 'Start an emulator (Android Studio > Device Manager, or `emulator -list-avds` then `emulator -avd <name>`), or plug in a device with USB debugging on.',
      unauthorized: 'Unlock the device and accept "Allow USB debugging?"; if no prompt shows, run `adb kill-server`, replug it, or revoke USB debugging authorizations in Developer options.',
      offline: 'Reconnect the device or restart the emulator; `adb reconnect offline` often helps.',
    });
  }

  /** One device check: ready devices, and each problem with its fix. */
  deviceCheck(
    base: { id: string; title: string; platform: Platform },
    devices: DeviceInfo[],
    fixes: { none: string; unauthorized: string; offline: string; shutdown?: string },
    target?: IosTarget,
  ): DoctorCheck {
    const ready = devices.filter((d) => (d.state ?? 'ready') === 'ready');
    this.ready[base.platform] = (this.ready[base.platform] ?? 0) + ready.length;
    if (target) this.readyIos[target] += ready.length;
    const notReady = devices.filter((d) => (d.state ?? 'ready') !== 'ready');
    const describe = (d: DeviceInfo): string => `${d.id} (${d.name}${d.osVersion ? `, ${base.platform === 'ios' ? 'iOS' : 'Android'} ${d.osVersion}` : ''})`;
    const problems = notReady.map((d) => `${d.id} is ${d.state}${d.stateReason ? ` (${d.stateReason})` : ''}`);
    const fixFor = (d: DeviceInfo): string | undefined =>
      d.state === 'unauthorized' ? fixes.unauthorized : d.state === 'offline' ? fixes.offline : d.state === 'shutdown' ? fixes.shutdown : d.state === 'booting' ? 'Wait for it to finish booting.' : d.stateReason;
    const fix = [...new Set(notReady.map(fixFor).filter((f): f is string => !!f))].join(' ');
    if (ready.length === 0) {
      return this.blocker({
        ...base,
        status: this.severity(base.platform),
        summary: devices.length ? `no device is ready: ${problems.join('; ')}` : 'no device or emulator is connected',
        fix: fix || fixes.none,
      }, target);
    }
    return {
      ...base,
      status: problems.length ? 'warn' : 'ok',
      summary: `${plural(ready.length, 'device')} ready: ${ready.map(describe).join(', ')}${problems.length ? `; ${problems.join('; ')}` : ''}`,
      fix: problems.length ? fix || null : null,
    };
  }

  androidDriver(): DoctorCheck {
    const base = { id: 'android-driver', title: 'Android driver APKs', platform: 'android' as const };
    const a = resolveAndroidArtifacts(this.env as NodeJS.ProcessEnv);
    const absent = [a.driverApk, a.testApk].filter((f) => !existsSync(f));
    if (absent.length) {
      return this.blocker({
        ...base,
        status: this.severity('android'),
        summary: `driver APK not built: ${absent.map((f) => path.basename(f)).join(', ')} missing (${path.dirname(absent[0]!)})`,
        fix: 'Build it: `scripts/build-drivers-android.sh` in the apollo-run checkout (needs JDK 17 and the Android SDK), or set APOLLO_ANDROID_DRIVER_APK and APOLLO_ANDROID_TEST_APK.',
      });
    }
    return this.checksumCheck(base, [a.driverSha256, a.testSha256], 'scripts/build-drivers-android.sh', 'APOLLO_ANDROID_DRIVER_SHA256 and APOLLO_ANDROID_TEST_SHA256', `driver APKs built (${path.dirname(a.driverApk)})`);
  }

  /** A built helper is installable when its checksum is pinned, or unverified helpers are allowed. */
  checksumCheck(base: { id: string; title: string; platform: Platform }, sums: (string | undefined)[], script: string, vars: string, built: string, target?: IosTarget): DoctorCheck {
    if (sums.every((s) => !!s)) return { ...base, status: 'ok', summary: `${built}, checksums pinned`, fix: null };
    if (this.helperInstall.allowUnverified) {
      return { ...base, status: 'warn', summary: `${built}, no checksum pinned; installed unverified (APOLLO_ALLOW_UNVERIFIED_HELPERS)`, fix: `Rebuild with \`${script}\`, which writes the checksum manifest, to verify what is installed.` };
    }
    return this.blocker({
      ...base,
      status: this.severity(base.platform),
      summary: `${built}, but no checksum is pinned (apollo-checksums.json missing), so it is not installed`,
      fix: `Rebuild with \`${script}\` (it writes the manifest), set ${vars}, or allow unverified helpers with APOLLO_ALLOW_UNVERIFIED_HELPERS=1.`,
    }, target);
  }

  async scrcpy(): Promise<DoctorCheck> {
    const base = { id: 'scrcpy', title: 'scrcpy (Android video)', platform: 'android' as const };
    const fix = 'Install scrcpy for screen recordings of Android tests: `brew install scrcpy` (macOS), `sudo apt install scrcpy` (Debian/Ubuntu), or see https://github.com/Genymobile/scrcpy.';
    const ran = await this.exec('scrcpy', ['--version']);
    if (!ran.ok) return { ...base, status: 'warn', summary: ran.missing ? 'scrcpy was not found on PATH: Android tests run without video' : `scrcpy could not run: ${ran.error}`, fix };
    if (ran.result.timedOut) return { ...base, status: 'warn', summary: `\`scrcpy --version\` timed out after ${Math.round(this.timeoutMs / 1000)} s`, fix };
    if (ran.result.code !== 0) return { ...base, status: 'warn', summary: `\`scrcpy --version\` exited ${ran.result.code}: ${firstLine(ran.result.stderr || ran.result.stdout)}`, fix };
    return { ...base, status: 'ok', summary: firstLine(ran.result.stdout) || 'scrcpy present', fix: null };
  }

  /** The iOS checks, pushed onto `checks` as they finish. */
  async iosChecks(checks: DoctorCheck[] = []): Promise<DoctorCheck[]> {
    const ids: [string, string][] = [
      ['xcode', 'Xcode'],
      ['ios-simulators', 'iOS simulators'],
      ['ios-devices', 'iOS devices (devicectl)'],
      ['ios-runner', 'iOS simulator runner'],
      ['ios-device-runner', 'iOS device runner (signed)'],
    ];
    if (!this.mac) {
      // Mac-only: skipped here, and a failure only when iOS was asked for.
      const asked = this.opts.platform === 'ios';
      checks.push(...ids.map(([id, title], i) => ({
        id,
        title,
        platform: 'ios' as const,
        status: asked && i === 0 ? ('fail' as const) : ('skip' as const),
        summary: i === 0 ? 'iOS testing needs macOS with Xcode; this host is not a Mac' : 'needs macOS',
        fix: asked && i === 0 ? 'Run apollo on a Mac with Xcode for iOS simulators and devices; Android works here.' : null,
      })));
      return checks;
    }
    const xcode = await this.xcode();
    checks.push(xcode);
    if (this.blocking.has(xcode)) {
      checks.push(...ids.slice(1, 3).map(([id, title]) => this.blocker({ id, title, platform: 'ios', status: this.severity('ios'), summary: 'not checked: Xcode is not usable', fix: xcode.fix })));
    } else {
      checks.push(await this.simulators());
      checks.push(await this.iosDevices());
    }
    checks.push(this.iosRunner(), this.iosDeviceRunner());
    return checks;
  }

  async xcode(): Promise<DoctorCheck> {
    const base = { id: 'xcode', title: 'Xcode', platform: 'ios' as const };
    const install = 'Install Xcode from the App Store, then `sudo xcode-select -s /Applications/Xcode.app/Contents/Developer` and `sudo xcodebuild -runFirstLaunch`.';
    const ran = await this.exec('xcodebuild', ['-version']);
    if (!ran.ok) return this.blocker({ ...base, status: this.severity('ios'), summary: ran.missing ? 'xcodebuild was not found: Xcode is not installed' : `xcodebuild could not run: ${ran.error}`, fix: install });
    const r = ran.result;
    if (r.timedOut) {
      const summary = `\`xcodebuild -version\` timed out after ${Math.round(this.timeoutMs / 1000)} s`;
      return this.blocker({ ...base, status: this.severity('ios'), summary, fix: 'Open Xcode once to finish its setup (`sudo xcodebuild -runFirstLaunch`).' });
    }
    const out = `${r.stdout}\n${r.stderr}`;
    if (r.code !== 0) {
      const fix = /command line tools instance/i.test(out)
        ? 'xcode-select points at the Command Line Tools: `sudo xcode-select -s /Applications/Xcode.app/Contents/Developer`.'
        : /license/i.test(out)
          ? 'Accept the Xcode license: `sudo xcodebuild -license accept`.'
          : install;
      return this.blocker({ ...base, status: this.severity('ios'), summary: `\`xcodebuild -version\` exited ${r.code}: ${firstLine(r.stderr || r.stdout)}`, fix });
    }
    const version = /Xcode (\d+)(\.[\d.]+)?/.exec(out);
    const major = version ? Number(version[1]) : undefined;
    if (major !== undefined && major < MIN_XCODE_MAJOR) {
      return { ...base, status: 'warn', summary: `Xcode ${version![1]}${version![2] ?? ''}: the iOS driver builds with Xcode ${MIN_XCODE_MAJOR} or newer`, fix: `Update Xcode to ${MIN_XCODE_MAJOR} or newer.` };
    }
    return { ...base, status: 'ok', summary: firstLine(out) || 'Xcode present', fix: null };
  }

  async simulators(): Promise<DoctorCheck> {
    const base = { id: 'ios-simulators', title: 'iOS simulators', platform: 'ios' as const };
    let sims;
    try {
      sims = await new Simctl(this.run).list({ timeoutMs: this.timeoutMs, ...(this.opts.signal ? { signal: this.opts.signal } : {}) });
    } catch (err) {
      this.opts.signal?.throwIfAborted();
      return this.blocker({ ...base, status: this.severity('ios'), summary: `\`xcrun simctl list\` failed: ${messageOf(err)}`, fix: 'Open Xcode once to finish its setup (`sudo xcodebuild -runFirstLaunch`), then retry.' }, 'simulator');
    }
    const available = sims.filter((s) => s.isAvailable);
    if (available.length === 0) {
      return this.blocker({ ...base, status: this.severity('ios'), summary: 'no iOS simulator is installed', fix: 'Install an iOS simulator runtime: Xcode > Settings > Components (or `xcodebuild -downloadPlatform iOS`).' }, 'simulator');
    }
    const devices: DeviceInfo[] = available.map((s) => ({
      id: s.udid,
      platform: 'ios',
      kind: 'simulator',
      name: s.name,
      osVersion: s.osVersion,
      state: s.state === 'Booted' ? 'ready' : s.state === 'Booting' ? 'booting' : 'shutdown',
    }));
    const booted = devices.filter((d) => d.state === 'ready');
    const sample = available.find((s) => /iPhone/.test(s.name)) ?? available[0]!;
    if (booted.length === 0) {
      return this.blocker({
        ...base,
        status: this.severity('ios'),
        summary: `none of the ${plural(available.length, 'simulator')} is booted`,
        fix: `Boot one: \`xcrun simctl boot ${sample.udid}\` (${sample.name}), or open Simulator.app.`,
      }, 'simulator');
    }
    return this.deviceCheck(base, booted, { none: '', unauthorized: '', offline: '' }, 'simulator');
  }

  async iosDevices(): Promise<DoctorCheck> {
    const base = { id: 'ios-devices', title: 'iOS devices (devicectl)', platform: 'ios' as const };
    let found;
    try {
      found = await new Devicectl({ run: this.run }).listDevices({ timeoutMs: this.timeoutMs, ...(this.opts.signal ? { signal: this.opts.signal } : {}) });
    } catch (err) {
      this.opts.signal?.throwIfAborted();
      if (isDevicectlMissing(err)) return { ...base, status: 'warn', summary: 'devicectl was not found: real iOS devices need Xcode 15 or newer', fix: 'Update Xcode to use real devices; simulators work without it.' };
      return { ...base, status: 'warn', summary: `\`xcrun devicectl list devices\` failed: ${messageOf(err)}`, fix: 'Reconnect the device, or restart the CoreDevice service by rebooting the Mac.' };
    }
    const physical = found.filter((d) => d.reality === 'physical' && d.platform === 'iOS' && d.transportType !== undefined);
    if (physical.length === 0) return { ...base, status: 'ok', summary: 'no real device connected (optional: simulators are enough)', fix: null };
    const devices: DeviceInfo[] = physical.map((d) => {
      const state = deviceStateOf(d);
      const reason = notReadyReason(d);
      return { id: d.udid, platform: 'ios', kind: 'physical', name: d.name, osVersion: d.osVersion, state, ...(state !== 'ready' && reason ? { stateReason: reason } : {}) };
    });
    const check = this.deviceCheck(base, devices, { none: '', unauthorized: 'Unlock the device and tap Trust.', offline: 'Reconnect the device.' }, 'physical');
    // A real device is optional: one that is not ready is a warning, never the platform's failure.
    return check.status === 'fail' ? { ...check, status: 'warn' } : check;
  }

  iosRunner(): DoctorCheck {
    const base = { id: 'ios-runner', title: 'iOS simulator runner', platform: 'ios' as const };
    const a = resolveIosArtifacts(this.env as NodeJS.ProcessEnv);
    if (!existsSync(a.runnerApp)) {
      return this.blocker({
        ...base,
        status: this.severity('ios'),
        summary: `the XCUITest runner is not built (${path.basename(a.runnerApp)} missing)`,
        fix: 'Build it on this Mac: `scripts/build-drivers-ios.sh` in the apollo-run checkout (Xcode 16+, protoc and the Swift gRPC plugins; see the script), or set APOLLO_IOS_RUNNER_APP.',
      }, 'simulator');
    }
    return this.checksumCheck(base, [a.runnerSha256], 'scripts/build-drivers-ios.sh', 'APOLLO_IOS_RUNNER_SHA256', 'runner built', 'simulator');
  }

  iosDeviceRunner(): DoctorCheck {
    const base = { id: 'ios-device-runner', title: 'iOS device runner (signed)', platform: 'ios' as const };
    const a = resolveIosDeviceArtifacts(this.env as NodeJS.ProcessEnv);
    if (existsSync(a.xctestrun)) {
      this.deviceRunnerBuilt = true;
      return { ...base, status: 'ok', summary: `signed runner built (${path.basename(a.xctestrun)})`, fix: null };
    }
    const team = this.env.APOLLO_IOS_TEAM_ID
      ? 'APOLLO_IOS_TEAM_ID is set'
      : 'APOLLO_IOS_TEAM_ID is not set (your 10-character Apple team id, see docs/ios-real-devices.md)';
    return {
      ...base,
      status: 'warn',
      summary: `no signed runner for real devices (optional; simulators do not need it); ${team}`,
      fix: 'For real devices: `APOLLO_IOS_TEAM_ID=<team id> scripts/build-drivers-ios.sh --device` (signing stays with you; nothing is stored in the repo).',
    };
  }

  async mitmdump(): Promise<DoctorCheck> {
    const base = { id: 'mitmdump', title: 'mitmdump (network capture)', platform: null };
    const optional = '(optional: only tests that capture network traffic need it)';
    let version: string;
    try {
      const v = await preflightMitmdump({ run: this.run, timeoutMs: this.timeoutMs, ...(this.opts.signal ? { signal: this.opts.signal } : {}) });
      version = `${v.major}.${v.minor}.${v.patch}`;
    } catch (err) {
      this.opts.signal?.throwIfAborted();
      const message = messageOf(err).replace(` ${MITMDUMP_INSTALL_HINT}`, '');
      return { ...base, status: 'warn', summary: `${message} ${optional}`, fix: MITMDUMP_INSTALL_HINT };
    }
    // A version says nothing about whether it runs: start it as a run would.
    const start = this.opts.mitmdumpStart
      ?? (this.opts.run ? undefined : (signal: AbortSignal | undefined) => startMitmdump(this.env as NodeJS.ProcessEnv, this.timeoutMs, signal));
    try {
      await start?.(this.opts.signal);
    } catch (err) {
      this.opts.signal?.throwIfAborted();
      const why = firstLine(messageOf(err).replace(` ${MITMDUMP_INSTALL_HINT}`, ''));
      return { ...base, status: 'warn', summary: `mitmdump ${version} is installed but does not start: ${why} ${optional}`, fix: `Run \`mitmdump\` in a terminal to see why. ${MITMDUMP_INSTALL_HINT}` };
    }
    return { ...base, status: 'ok', summary: `mitmdump ${version}`, fix: null };
  }

  /**
   * Without a platform asked for, what keeps one platform from running is a warning (the other may
   * be the one in use), unless no platform is usable: then nothing can run, and every such warning
   * is a failure. A platform is usable when it has a ready device and none of its blocking checks
   * (no driver build, no adb, a check that timed out, ...) is in `checks`. iOS is usable when one
   * kind of target is: a booted simulator and the simulator runner, or a ready real device and the
   * signed device runner; then what blocks only the other kind is a warning, also when iOS was asked
   * for (a real iPhone with its runner needs no simulator).
   */
  settleDeviceSeverity(checks: DoctorCheck[]): void {
    const blocks = (c: DoctorCheck, p: Platform, target?: IosTarget): boolean => {
      if (c.platform !== p || !this.blocking.has(c)) return false;
      const only = this.blockingIos.get(c);
      return target === undefined || only === undefined || only === target;
    };
    const targetUsable = (t: IosTarget): boolean =>
      this.readyIos[t] > 0 && (t !== 'physical' || this.deviceRunnerBuilt) && !checks.some((c) => blocks(c, 'ios', t));
    const usable = (p: Platform): boolean =>
      p === 'ios' ? targetUsable('simulator') || targetUsable('physical') : (this.ready[p] ?? 0) > 0 && !checks.some((c) => blocks(c, p));
    if (usable('ios')) {
      for (const c of checks) if (this.blockingIos.has(c) && c.status === 'fail') c.status = 'warn';
    }
    if (this.opts.platform) return;
    if ((['android', 'ios'] as const).some(usable)) return;
    for (const c of checks) if (this.blocking.has(c) && c.status === 'warn') c.status = 'fail';
  }
}
