/**
 * Readiness checks for this machine: host tools, devices, drivers, models and the workspace, each
 * with a status and a concrete fix. The MCP server's `diagnose` tool calls `runDoctor`, and a CLI
 * `appolo doctor` can too. Nothing here changes the machine or a device: every host command is a
 * version or list call, run through the injected Runner (`@appolo/security` run by default:
 * argument arrays, no shell) with a timeout and the caller's signal; adb shell commands go through
 * the Adb class and its shell allowlist. Results name environment variables, never their values.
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
} from '@appolo/devices';
import { MITMDUMP_INSTALL_HINT, preflightMitmdump } from '@appolo/network';
import { createLlmClient, type Env } from '@appolo/providers';
import type { RunResult } from '@appolo/security';
import { findWorkspace, listEnvNames, loadEnvFile, type Workspace } from '@appolo/spec';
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

export interface DoctorReport {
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
  /** The environment appolo runs in (keys, SDK paths, consent). Only names are reported. */
  env: Env;
  /** The user-level config (models). Default: as `appolo run` finds it. */
  userConfigPath?: string;
  /** Runs every host command. Default: `@appolo/security` run. */
  run?: Runner;
  /** Default: `process.platform`. iOS checks need macOS. */
  hostPlatform?: NodeJS.Platform;
  /** Default: `process.versions.node`. */
  nodeVersion?: string;
  /** Consent and checksum rules for the driver helpers. Default: from `env` (helperInstallFromEnv). */
  helperInstall?: HelperInstallOptions;
  /** Time limit of each host command. Default DOCTOR_COMMAND_TIMEOUT_MS. */
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** Time limit of each host command the checks run. */
export const DOCTOR_COMMAND_TIMEOUT_MS = 15_000;
/** The oldest Node.js appolo-run supports (package.json `engines`). */
export const MIN_NODE_VERSION = { major: 22, minor: 12 } as const;
/** The oldest Xcode the iOS driver builds with (scripts/build-drivers-ios.sh). */
export const MIN_XCODE_MAJOR = 16;

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const isMissing = (err: unknown): boolean => (err as NodeJS.ErrnoException)?.code === 'ENOENT';
const firstLine = (text: string): string => text.trim().split('\n')[0]?.trim() ?? '';
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

const ADB_INSTALL =
  'Install the Android SDK platform-tools (Android Studio > Settings > Android SDK > SDK Tools, or `sdkmanager "platform-tools"`; ' +
  '`brew install --cask android-platform-tools` on macOS, `sudo apt install adb` on Debian/Ubuntu), then put platform-tools on PATH or set ANDROID_HOME to the SDK.';

/** A host command's outcome: its result, or why it could not run. */
type Ran = { ok: true; result: RunResult } | { ok: false; missing: boolean; error: string };

/**
 * Run every check and return them in a fixed order. Never throws for a failed check (an abort of
 * `signal` rejects). Checks of one platform run one after another; the groups run at once.
 */
export async function runDoctor(opts: DoctorOptions): Promise<DoctorReport> {
  const ctx = new Doctor(opts);
  const android = opts.platform !== 'ios';
  const ios = opts.platform !== 'android';
  const groups: Promise<DoctorCheck[]>[] = [
    Promise.resolve([ctx.node()]),
    ctx.workspaceChecks(),
    ctx.models().then((c) => [c]),
    Promise.resolve([ctx.consent()]),
    ...(android ? [ctx.androidChecks()] : []),
    ...(ios ? [ctx.iosChecks()] : []),
    ctx.mitmdump().then((c) => [c]),
  ];
  const checks = (await Promise.all(groups)).flat();
  opts.signal?.throwIfAborted();
  ctx.settleDeviceSeverity(checks);
  const counts: Record<DoctorStatus, number> = { ok: 0, warn: 0, fail: 0, skip: 0 };
  for (const c of checks) counts[c.status]++;
  return { checks, ok: counts.fail === 0, counts };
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

  constructor(readonly opts: DoctorOptions) {
    this.run = opts.run ?? defaultRunner;
    this.env = opts.env;
    this.timeoutMs = opts.timeoutMs ?? DOCTOR_COMMAND_TIMEOUT_MS;
    this.mac = (opts.hostPlatform ?? process.platform) === 'darwin';
    const fromEnv = helperInstallFromEnv(opts.env as NodeJS.ProcessEnv);
    this.helperInstall = { consent: opts.helperInstall?.consent ?? fromEnv.consent, allowUnverified: opts.helperInstall?.allowUnverified ?? fromEnv.allowUnverified };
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

  /** `check`, remembered as one that keeps its platform from running (see settleDeviceSeverity). */
  blocker(check: DoctorCheck): DoctorCheck {
    this.blocking.add(check);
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
      summary: ok ? `Node.js ${raw}` : `Node.js ${raw} is older than ${want}, the oldest appolo-run supports`,
      fix: ok ? null : `Install Node.js ${want} or newer (https://nodejs.org, or \`nvm install 22\`), then reinstall (\`npm ci\`).`,
    };
  }

  async workspaceChecks(): Promise<DoctorCheck[]> {
    const base = { id: 'workspace', title: 'Workspace config', platform: null };
    let ws: Workspace;
    try {
      ws = await findWorkspace(this.opts.cwd, this.opts.home !== undefined ? { home: this.opts.home } : {});
    } catch (err) {
      const message = messageOf(err);
      if (/No appolo workspace found/.test(message)) {
        return [{ ...base, status: 'warn', summary: message, fix: 'Create .appolo/ (tests go in .appolo/tests/) or appolo.config.yaml in the project root, or start appolo there.' }];
      }
      return [{ ...base, status: 'fail', summary: `the workspace config does not parse: ${message}`, fix: 'Fix appolo.config.yaml as the message says (its `paths:` section).' }];
    }
    const checks: DoctorCheck[] = [{ ...base, status: 'ok', summary: `workspace at ${ws.root}`, fix: null }];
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
        fix: 'Export those environment variables where appolo runs (for the MCP server: its env in the host\'s MCP config).',
      });
    } else {
      checks.push({ id: 'env-files', title: 'Env files', platform: null, status: 'ok', summary: `${plural(envs.length, 'env')} load: ${envs.map((e) => e.name).join(', ')}`, fix: null });
    }
    return checks;
  }

  /** The models config, and whether each role's provider has its credentials (names only). */
  async models(): Promise<DoctorCheck> {
    const base = { id: 'models', title: 'Models and provider keys', platform: null };
    let workspace: Workspace | undefined;
    try {
      workspace = await findWorkspace(this.opts.cwd, this.opts.home !== undefined ? { home: this.opts.home } : {});
    } catch {
      workspace = undefined;
    }
    const userConfigPath = this.opts.userConfigPath ?? defaultUserConfigPath(this.env, this.opts.home);
    let loaded: Awaited<ReturnType<typeof loadModelsConfig>>;
    try {
      loaded = await loadModelsConfig({ ...(userConfigPath !== undefined ? { userConfigPath } : {}), ...(workspace ? { workspace } : {}), env: this.env, cwd: this.opts.cwd });
    } catch (err) {
      return { ...base, status: 'fail', summary: `the models config does not load: ${messageOf(err)}`, fix: 'Fix the models config as the message says.' };
    }
    const where = loaded.source.file ? `${loaded.source.file} (${loaded.source.trusted ? 'trusted' : 'untrusted'})` : 'no config file';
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
        summary: `no model is configured (${where}): runs (run_test, appolo run) need one; host-agent observe and act do not`,
        fix: 'Set models.default to provider/model in ~/.config/appolo/config.yaml (or APPOLO_MODEL) and export that provider\'s key, e.g. ANTHROPIC_API_KEY or OPENAI_API_KEY.',
      };
    }
    if (problems.length) {
      return {
        ...base,
        status: 'fail',
        summary: `models from ${where}: ${problems.join('; ')}`,
        fix: 'Export the named key variables where appolo runs (for the MCP server: its env in the host\'s MCP config), or change the models config.',
      };
    }
    return { ...base, status: warnings.length ? 'warn' : 'ok', summary: `models from ${where}: ${roles.join(', ')}; credentials found${warnings.length ? `; ${warnings.join('; ')}` : ''}`, fix: warnings.length ? 'See the warnings.' : null };
  }

  /** Drivers are installed on each leased device, which needs the user's consent. */
  consent(): DoctorCheck {
    const base = { id: 'helper-consent', title: 'Driver install consent', platform: null };
    if (this.helperInstall.consent) return { ...base, status: 'ok', summary: 'the on-device driver may be installed (APPOLO_ALLOW_HELPER_INSTALL)', fix: null };
    return {
      ...base,
      status: 'fail',
      summary: 'the on-device driver is installed on every leased device, and no consent was given: no device can be driven',
      fix: 'Set APPOLO_ALLOW_HELPER_INSTALL=1 in the environment appolo runs in (for the MCP server: its env in the host\'s MCP config).',
    };
  }

  async androidChecks(): Promise<DoctorCheck[]> {
    const adbPath = new Adb({ env: this.env as NodeJS.ProcessEnv, run: this.run }).path;
    const adb = await this.adb(adbPath);
    const checks = [adb.check, this.androidSdk()];
    checks.push(adb.present ? await this.androidDevices(adbPath) : this.blocker({
      id: 'android-devices', title: 'Android devices', platform: 'android', status: this.severity('android'), summary: 'not checked: adb is not usable', fix: adb.check.fix,
    }));
    checks.push(this.androidDriver(), await this.scrcpy());
    return checks;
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
      return { check: this.blocker({ ...base, status: this.severity('android'), summary, fix: 'Restart the adb server: `adb kill-server`, then `adb start-server`.' }), present: false };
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
    try {
      const adb = new Adb({ env: this.env as NodeJS.ProcessEnv, run: this.run, adbPath });
      devices = await discoverAndroid(adb, this.opts.signal);
    } catch (err) {
      this.opts.signal?.throwIfAborted();
      return this.blocker({ ...base, status: this.severity('android'), summary: `listing devices failed: ${messageOf(err)}`, fix: 'Restart the adb server: `adb kill-server`, then `adb start-server`.' });
    }
    return this.deviceCheck(base, devices, {
      none: 'Start an emulator (Android Studio > Device Manager, or `emulator -list-avds` then `emulator -avd <name>`), or plug in a device with USB debugging on.',
      unauthorized: 'Unlock the device and accept "Allow USB debugging?"; if no prompt shows, run `adb kill-server`, replug it, or revoke USB debugging authorizations in Developer options.',
      offline: 'Reconnect the device or restart the emulator; `adb reconnect offline` often helps.',
    });
  }

  /** One device check: ready devices, and each problem with its fix. */
  deviceCheck(base: { id: string; title: string; platform: Platform }, devices: DeviceInfo[], fixes: { none: string; unauthorized: string; offline: string; shutdown?: string }): DoctorCheck {
    const ready = devices.filter((d) => (d.state ?? 'ready') === 'ready');
    this.ready[base.platform] = (this.ready[base.platform] ?? 0) + ready.length;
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
      });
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
        fix: 'Build it: `scripts/build-drivers-android.sh` in the appolo-run checkout (needs JDK 17 and the Android SDK), or set APPOLO_ANDROID_DRIVER_APK and APPOLO_ANDROID_TEST_APK.',
      });
    }
    return this.checksumCheck(base, [a.driverSha256, a.testSha256], 'scripts/build-drivers-android.sh', 'APPOLO_ANDROID_DRIVER_SHA256 and APPOLO_ANDROID_TEST_SHA256', `driver APKs built (${path.dirname(a.driverApk)})`);
  }

  /** A built helper is installable when its checksum is pinned, or unverified helpers are allowed. */
  checksumCheck(base: { id: string; title: string; platform: Platform }, sums: (string | undefined)[], script: string, vars: string, built: string): DoctorCheck {
    if (sums.every((s) => !!s)) return { ...base, status: 'ok', summary: `${built}, checksums pinned`, fix: null };
    if (this.helperInstall.allowUnverified) {
      return { ...base, status: 'warn', summary: `${built}, no checksum pinned; installed unverified (APPOLO_ALLOW_UNVERIFIED_HELPERS)`, fix: `Rebuild with \`${script}\`, which writes the checksum manifest, to verify what is installed.` };
    }
    return this.blocker({
      ...base,
      status: this.severity(base.platform),
      summary: `${built}, but no checksum is pinned (appolo-checksums.json missing), so it is not installed`,
      fix: `Rebuild with \`${script}\` (it writes the manifest), set ${vars}, or allow unverified helpers with APPOLO_ALLOW_UNVERIFIED_HELPERS=1.`,
    });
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

  async iosChecks(): Promise<DoctorCheck[]> {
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
      return ids.map(([id, title], i) => ({
        id,
        title,
        platform: 'ios' as const,
        status: asked && i === 0 ? ('fail' as const) : ('skip' as const),
        summary: i === 0 ? 'iOS testing needs macOS with Xcode; this host is not a Mac' : 'needs macOS',
        fix: asked && i === 0 ? 'Run appolo on a Mac with Xcode for iOS simulators and devices; Android works here.' : null,
      }));
    }
    const xcode = await this.xcode();
    if (this.blocking.has(xcode)) {
      const unchecked = ids.slice(1, 3).map(([id, title]) => this.blocker({ id, title, platform: 'ios', status: this.severity('ios'), summary: 'not checked: Xcode is not usable', fix: xcode.fix }));
      return [xcode, ...unchecked, this.iosRunner(), this.iosDeviceRunner()];
    }
    return [xcode, await this.simulators(), await this.iosDevices(), this.iosRunner(), this.iosDeviceRunner()];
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
      return this.blocker({ ...base, status: this.severity('ios'), summary: `\`xcrun simctl list\` failed: ${messageOf(err)}`, fix: 'Open Xcode once to finish its setup (`sudo xcodebuild -runFirstLaunch`), then retry.' });
    }
    const available = sims.filter((s) => s.isAvailable);
    if (available.length === 0) {
      return this.blocker({ ...base, status: this.severity('ios'), summary: 'no iOS simulator is installed', fix: 'Install an iOS simulator runtime: Xcode > Settings > Components (or `xcodebuild -downloadPlatform iOS`).' });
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
      });
    }
    return this.deviceCheck(base, booted, { none: '', unauthorized: '', offline: '' });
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
    const check = this.deviceCheck(base, devices, { none: '', unauthorized: 'Unlock the device and tap Trust.', offline: 'Reconnect the device.' });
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
        fix: 'Build it on this Mac: `scripts/build-drivers-ios.sh` in the appolo-run checkout (Xcode 16+, protoc and the Swift gRPC plugins; see the script), or set APPOLO_IOS_RUNNER_APP.',
      });
    }
    return this.checksumCheck(base, [a.runnerSha256], 'scripts/build-drivers-ios.sh', 'APPOLO_IOS_RUNNER_SHA256', 'runner built');
  }

  iosDeviceRunner(): DoctorCheck {
    const base = { id: 'ios-device-runner', title: 'iOS device runner (signed)', platform: 'ios' as const };
    const a = resolveIosDeviceArtifacts(this.env as NodeJS.ProcessEnv);
    if (existsSync(a.xctestrun)) return { ...base, status: 'ok', summary: `signed runner built (${path.basename(a.xctestrun)})`, fix: null };
    const team = this.env.APPOLO_IOS_TEAM_ID
      ? 'APPOLO_IOS_TEAM_ID is set'
      : 'APPOLO_IOS_TEAM_ID is not set (your 10-character Apple team id, see docs/ios-real-devices.md)';
    return {
      ...base,
      status: 'warn',
      summary: `no signed runner for real devices (optional; simulators do not need it); ${team}`,
      fix: 'For real devices: `APPOLO_IOS_TEAM_ID=<team id> scripts/build-drivers-ios.sh --device` (signing stays with you; nothing is stored in the repo).',
    };
  }

  async mitmdump(): Promise<DoctorCheck> {
    const base = { id: 'mitmdump', title: 'mitmdump (network capture)', platform: null };
    try {
      const v = await preflightMitmdump({ run: this.run, timeoutMs: this.timeoutMs, ...(this.opts.signal ? { signal: this.opts.signal } : {}) });
      return { ...base, status: 'ok', summary: `mitmdump ${v.major}.${v.minor}.${v.patch}`, fix: null };
    } catch (err) {
      this.opts.signal?.throwIfAborted();
      const message = messageOf(err).replace(` ${MITMDUMP_INSTALL_HINT}`, '');
      return { ...base, status: 'warn', summary: `${message} (optional: only tests that capture network traffic need it)`, fix: MITMDUMP_INSTALL_HINT };
    }
  }

  /**
   * Without a platform asked for, what keeps one platform from running is a warning (the other may
   * be the one in use), unless no platform has a ready device: then nothing can run, and every
   * such warning is a failure.
   */
  settleDeviceSeverity(checks: DoctorCheck[]): void {
    if (this.opts.platform) return;
    if (Object.values(this.ready).some((n) => (n ?? 0) > 0)) return;
    for (const c of checks) if (this.blocking.has(c) && c.status === 'warn') c.status = 'fail';
  }
}
