// Modified by apollo-run: every call goes through an injected runner with
// argument arrays, device-shell arguments are quoted, custom adb
// server host/port and serial are always passed, forwards are
// removed one by one instead of `--remove-all`, and command failures are
// reported, never treated as success. Every `adb shell`
// command goes through @apollo-run/security's AdbShellPolicy allowlist, forwards
// can be created with --no-rebind so a port held by another runner is never
// stolen.
//
// Licensed under the Apache License, Version 2.0.
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { hostname, networkInterfaces } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { AdbShellPolicy, androidMediaPath, assertPackageName, emuConsoleArgs, type RunOptions, type RunResult } from '@apollo-run/security';
import { defaultRunner, type Runner } from '../core/process.js';
import { systemClock, type Clock } from '../core/clock.js';
import { assertImageFile } from '../core/image.js';

/** The driver app; the instrumentation runs in this package's process. */
export const ANDROID_DRIVER_PACKAGE = 'app.apollo.android';
/** The instrumentation (test) APK. */
export const ANDROID_TEST_PACKAGE = 'app.apollo.android.test';
/** Our own helpers: always allowed by the shell policy, even when a test locks another app. */
export const ANDROID_HELPER_PACKAGES: readonly string[] = [ANDROID_DRIVER_PACKAGE, ANDROID_TEST_PACKAGE];

export interface AdbOptions {
  /** Path to adb. Default: see `resolveAdbPath`. */
  adbPath?: string;
  /** adb server host (`-H`). Default: $ADB_SERVER_HOST; unset: adb's own choice (see the constructor). */
  serverHost?: string;
  /** adb server port (`-P`). Default: $ANDROID_ADB_SERVER_PORT, unset = 5037. */
  serverPort?: number;
  run?: Runner;
  env?: NodeJS.ProcessEnv;
  /** Allowlist for `adb shell`. Default: unlocked, with apollo's helper packages. */
  policy?: AdbShellPolicy;
}

export interface AdbDevice { serial: string; state: string; model?: string; product?: string; transportId?: string }

/**
 * $ANDROID_HOME/platform-tools/adb, else $ANDROID_SDK_ROOT's, else the `adb` on PATH; always by
 * its full path, so that every program told it (scrcpy) runs that same file. `adb` when none is
 * found.
 */
export function resolveAdbPath(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const exe = platform === 'win32' ? 'adb.exe' : 'adb';
  for (const root of [env['ANDROID_HOME'], env['ANDROID_SDK_ROOT']]) {
    if (!root) continue;
    const p = join(root, 'platform-tools', exe);
    if (existsSync(p)) return resolve(p);
  }
  return onPath(exe, env, platform) ?? 'adb';
}

/** The file of `name` on PATH. On Windows the current directory is looked in too, but last: a file there must not take the place of PATH's. */
function onPath(name: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  const path = env['PATH'] ?? env['Path'];
  if (path === undefined) return undefined;
  for (const dir of [...path.split(delimiter), ...(platform === 'win32' ? ['.'] : [])]) {
    const file = resolve(dir || '.', name);
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch {
      // Not here, or not runnable.
    }
  }
  return undefined;
}

/** An activity a task holds, from `dumpsys activity activities`. */
export interface TaskActivity {
  user: number;
  pkg: string;
  task: number;
}

export class Adb {
  readonly path: string;
  readonly policy: AdbShellPolicy;
  private readonly serverArgs: string[];
  private readonly runFn: Runner;
  /** `childEnv()` without the adb path. */
  private readonly serverEnv: NodeJS.ProcessEnv;

  constructor(private readonly opts: AdbOptions = {}) {
    this.policy = opts.policy ?? new AdbShellPolicy({ helperPackages: ANDROID_HELPER_PACKAGES });
    const env = opts.env ?? process.env;
    this.path = opts.adbPath ?? resolveAdbPath(env);
    this.runFn = opts.run ?? defaultRunner;
    const host = opts.serverHost ?? env['ADB_SERVER_HOST'];
    const portSaid = env['ANDROID_ADB_SERVER_PORT'];
    const portRaw = opts.serverPort ?? (portSaid ? Number(portSaid) : undefined);
    if (portRaw !== undefined && (!Number.isInteger(portRaw) || portRaw <= 0 || portRaw > 65535)) {
      const what = opts.serverPort === undefined ? `ANDROID_ADB_SERVER_PORT is ${JSON.stringify(portSaid)}` : String(portRaw);
      throw new TypeError(`invalid adb server port: ${what}`);
    }
    this.serverArgs = [...(host ? ['-H', host] : []), ...(portRaw !== undefined ? ['-P', String(portRaw)] : [])];
    // -H and -P said with adb's own variables, without the socket they make adb pass over.
    const child: NodeJS.ProcessEnv = { ...env, ...(host ? { ANDROID_ADB_SERVER_ADDRESS: host } : {}), ...(portRaw !== undefined ? { ANDROID_ADB_SERVER_PORT: String(portRaw) } : {}) };
    if (this.serverArgs.length > 0) delete child['ADB_SERVER_SOCKET'];
    this.serverEnv = child;
    const socket = env['ADB_SERVER_SOCKET'];
    // As adb picks its server: ADB_SERVER_SOCKET names it unless -H or -P is given, which make adb
    // pass the socket over; otherwise -H does, else ANDROID_ADB_SERVER_ADDRESS, else it is local.
    if (socket && !host && portRaw === undefined) {
      // `tcp:port`, `tcp:host:port`, `tcp:[v6]:port`, or a Unix socket, which is on this computer;
      // any other shape (`vsock:`) counts as remote.
      const tcp = /^tcp:(?:(\[[^\]]+\]|[^:[\]]+):)?\d+$/.exec(socket);
      const unix = /^(localfilesystem|local|localabstract|localreserved):./.test(socket);
      this.remote = !unix && (!tcp || (tcp[1] !== undefined && !isThisComputer(tcp[1])));
      this.remoteHost = this.remote ? (tcp?.[1]?.replace(/^\[|\]$/g, '') ?? socket) : undefined;
    } else {
      const name = host || env['ANDROID_ADB_SERVER_ADDRESS'];
      this.remote = !!name && !isThisComputer(name);
      this.remoteHost = this.remote ? name : undefined;
    }
  }

  private readonly remote: boolean;
  /**
   * The other computer the server is on (see `remoteServer`), where the ports `adb forward` opens
   * are, or the socket where that names none (`vsock:`). Undefined for a server on this computer.
   */
  readonly remoteHost: string | undefined;

  /**
   * The environment given to adb itself, so that it goes by what `path` and `remoteServer` were
   * judged by; undefined to inherit this process's.
   */
  get env(): NodeJS.ProcessEnv | undefined {
    return this.opts.env;
  }

  /** The same adb (path, server, runner) with another shell policy, e.g. one locked to the app under test. */
  withPolicy(policy: AdbShellPolicy): Adb {
    return new Adb({ ...this.opts, policy });
  }

  /**
   * The environment for a program that runs adb itself (scrcpy): it runs this adb (`ADB`), and that
   * adb asks the same server.
   */
  childEnv(): NodeJS.ProcessEnv {
    return { ...this.serverEnv, ADB: this.path };
  }

  /** Arguments that prefix every command: server and, when given, the serial. */
  prefix(serial?: string): string[] {
    return [...this.serverArgs, ...(serial ? ['-s', serial] : [])];
  }

  async run(serial: string | undefined, args: readonly string[], opts?: RunOptions): Promise<RunResult> {
    const all: RunOptions = { timeoutMs: 60_000, ...(this.env ? { env: this.env } : {}), ...opts };
    const r = await this.runFn(this.path, [...this.prefix(serial), ...args], all);
    if (!r.timedOut) return r;
    // Said first in stderr: every error of a command takes its reason from there.
    const said = `timed out after ${(all.timeoutMs ?? 0) / 1000} s`;
    return { ...r, stderr: r.stderr.trim() ? `${said}: ${r.stderr.trim()}` : said };
  }

  async checked(serial: string | undefined, args: readonly string[], opts?: RunOptions): Promise<string> {
    const r = await this.run(serial, args, opts);
    if (r.code !== 0) throw new Error(`adb ${args.slice(0, 3).join(' ')} failed (${r.code}): ${(r.stderr || r.stdout).trim().slice(0, 500)}`);
    return r.stdout;
  }

  /**
   * `adb shell` after the policy allowlist; each argument is quoted for the
   * device's sh. A command off the allowlist rejects with CommandNotAllowed
   * before anything runs.
   */
  async shell(serial: string, argv: readonly string[], opts?: RunOptions): Promise<RunResult> {
    return this.run(serial, this.policy.shellArgs(argv), opts);
  }

  /** Full argument list for spawning a long-lived `adb shell` command (checked by the policy). */
  shellSpawnArgs(serial: string, argv: readonly string[]): string[] {
    return [...this.prefix(serial), ...this.policy.shellArgs(argv)];
  }

  /**
   * Full argument list for spawning `adb exec-out <argv>` (checked by the policy, quoted for the
   * device's sh like `shell`): raw, binary-safe stdout, e.g. a file `run-as ... cat` prints.
   */
  execOutSpawnArgs(serial: string, argv: readonly string[]): string[] {
    return [...this.prefix(serial), 'exec-out', ...this.policy.shellArgs(argv).slice(1)];
  }

  async shellChecked(serial: string, argv: readonly string[], opts?: RunOptions): Promise<string> {
    const r = await this.shell(serial, argv, opts);
    if (r.code !== 0) throw new Error(`adb shell ${argv.slice(0, 3).join(' ')} failed (${r.code}): ${(r.stderr || r.stdout).trim().slice(0, 500)}`);
    return r.stdout;
  }

  /**
   * True when commands go to an adb server on another host (a non-loopback `-H` or
   * `ANDROID_ADB_SERVER_ADDRESS`, or an inherited `ADB_SERVER_SOCKET` that is neither a loopback
   * `tcp:` address nor a Unix socket, each where adb goes by it): host paths are not the server's.
   */
  get remoteServer(): boolean {
    return this.remote;
  }

  /**
   * An emulator console command (`adb -s emulator-N emu ...`) after the console allowlist
   * (`emuConsoleArgs`). The console answers "KO: ..." on failure, sometimes with exit code 0.
   */
  async emu(serial: string, argv: readonly string[], opts?: RunOptions): Promise<string> {
    const r = await this.run(serial, emuConsoleArgs(serial, argv), { timeoutMs: 15_000, ...opts });
    const out = (r.stdout + r.stderr).trim();
    if (r.code !== 0 || /^KO\b/m.test(out)) throw new Error(`adb emu ${argv.slice(0, 2).join(' ')} failed (${r.code}): ${out.slice(0, 500)}`);
    return r.stdout;
  }

  /**
   * Push a local PNG/JPEG into apollo's photo-library folder; returns the device path. The file is
   * checked first (absolute, real image bytes, at most 10 MB), so nothing else reaches shared storage.
   */
  async pushMedia(serial: string, localPath: string, fileName: string, signal?: AbortSignal): Promise<string> {
    const dest = androidMediaPath(fileName);
    const image = assertImageFile('pushMedia', localPath);
    await this.checked(serial, ['push', image.path, dest], { signal, timeoutMs: 60_000 });
    return dest;
  }

  /** Reverse-forward a device port to the same host loopback port (network capture). */
  async reverse(serial: string, port: number, signal?: AbortSignal): Promise<void> {
    assertPort(port);
    await this.checked(serial, ['reverse', `tcp:${port}`, `tcp:${port}`], { signal, timeoutMs: 15_000 });
  }

  /**
   * Remove one reverse forward, from the device's `port` to `hostPort` (the same one, as `reverse`
   * makes it). A missing one is fine.
   *
   * The adb server stops allowing the device to connect to the host port as soon as it reads the
   * request, before the device has closed its listener. A connection made in between aborts the
   * whole server (`handle_packet disallowed connect`, seen here as "protocol fault"), and with it
   * every forward and reverse of every device. So a second reverse, which nothing connects to,
   * names the same host port until the first is gone.
   */
  async removeReverse(serial: string, port: number, signal?: AbortSignal, hostPort = port): Promise<void> {
    assertPort(port);
    assertPort(hostPort);
    const keeper = `localabstract:apollo-keep-${port}`;
    const kept = await this.run(serial, ['reverse', keeper, `tcp:${hostPort}`], { signal, timeoutMs: 15_000 }).catch(() => undefined);
    const r = await this.run(serial, ['reverse', '--remove', `tcp:${port}`], { signal, timeoutMs: 15_000 });
    if (r.code !== 0 && !/not found|no devices|offline/i.test(r.stderr + r.stdout)) {
      // The listener may still be there: leave the second reverse, so that it cannot abort the server.
      throw new Error(`adb reverse --remove tcp:${port} failed: ${r.stderr.trim()}`);
    }
    // Not on `signal`: the first is gone, so this is only clean-up. A failure leaves a harmless entry.
    if (kept?.code === 0) await this.run(serial, ['reverse', '--remove', keeper], { timeoutMs: 15_000 }).catch(() => undefined);
  }

  async devices(opts?: RunOptions): Promise<AdbDevice[]> {
    return parseAdbDevices(await this.checked(undefined, ['devices', '-l'], opts));
  }

  /** One system property; `opts` may shorten the 10 s timeout and cancel it. */
  async getprop(serial: string, key: string, opts?: Pick<RunOptions, 'signal' | 'timeoutMs'>): Promise<string> {
    return (await this.shellChecked(serial, ['getprop', key], { timeoutMs: 10_000, ...opts })).trim();
  }

  /**
   * Forward a host port to the device. With `noRebind`, adb refuses a local
   * port that already has a forward (another runner's), instead of silently
   * moving it to this device.
   */
  async forward(serial: string, localPort: number, remotePort: number, signal?: AbortSignal, opts: { noRebind?: boolean } = {}): Promise<void> {
    await this.checked(serial, ['forward', ...(opts.noRebind ? ['--no-rebind'] : []), `tcp:${localPort}`, `tcp:${remotePort}`], { signal, timeoutMs: 15_000 });
  }

  /**
   * Forward a free port, adb's choice (on the server's computer), to the device's TCP port or
   * socket `to`, and return it: how network capture reaches a server on the device, and how a
   * tunneled adb server is found out. Not cancellable, so that the port adb chose is always known
   * and can be removed.
   */
  async forwardAnyPort(serial: string, to: number | `localabstract:${string}`, timeoutMs = 15_000): Promise<number> {
    if (typeof to === 'number') assertPort(to);
    const remote = typeof to === 'number' ? `tcp:${to}` : to;
    const out = (await this.checked(serial, ['forward', 'tcp:0', remote], { timeoutMs })).trim();
    if (!/^\d+$/.test(out) || Number(out) === 0 || Number(out) > 65535) throw new Error(`adb forward tcp:0 ${remote} did not print the port it chose: ${JSON.stringify(out.slice(0, 100))}`);
    return Number(out);
  }

  /** Remove one forward. Missing forwards are fine; other failures are reported. */
  async removeForward(serial: string, localPort: number, timeoutMs = 15_000): Promise<void> {
    const r = await this.run(serial, ['forward', '--remove', `tcp:${localPort}`], { timeoutMs });
    if (r.code !== 0 && !/not found|no devices|offline/i.test(r.stderr + r.stdout)) {
      throw new Error(`adb forward --remove tcp:${localPort} failed: ${r.stderr.trim()}`);
    }
  }

  /** The TCP forwards of `adb reverse --list` on this device: a `device` port to this computer's `host` port. */
  async reverses(serial: string, signal?: AbortSignal): Promise<{ device: number; host: number }[]> {
    const out = await this.checked(serial, ['reverse', '--list'], { signal, timeoutMs: 15_000 });
    return out.split('\n').flatMap((l) => {
      const m = /(?:^|\s)tcp:(\d+)\s+tcp:(\d+)$/.exec(l.trimEnd());
      return m ? [{ device: Number(m[1]), host: Number(m[2]) }] : [];
    });
  }

  /** Whether `adb reverse --list` on this device holds `tcp:<port> tcp:<port>`. */
  async hasReverse(serial: string, port: number, signal?: AbortSignal): Promise<boolean> {
    assertPort(port);
    return (await this.reverses(serial, signal)).some((r) => r.device === port && r.host === port);
  }

  async listForwards(serial?: string, signal?: AbortSignal): Promise<{ serial: string; local: string; remote: string }[]> {
    const out = await this.checked(serial, ['forward', '--list'], { signal, timeoutMs: 15_000 });
    return out.split('\n').map((l) => l.trim().split(/\s+/)).filter((p) => p.length === 3)
      .map(([s, local, remote]) => ({ serial: s!, local: local!, remote: remote! }))
      .filter((f) => !serial || f.serial === serial);
  }

  async install(serial: string, apkPath: string, signal?: AbortSignal): Promise<void> {
    const r = await this.run(serial, ['install', '-r', '-g', apkPath], { signal, timeoutMs: 180_000 });
    // Old adb versions exit 0 on failure and print "Failure [...]".
    if (r.code !== 0 || /Failure \[/.test(r.stdout)) {
      throw new Error(`adb install ${apkPath} failed: ${(r.stdout + r.stderr).trim().slice(0, 500)}`);
    }
  }

  /**
   * Install one of apollo's own helper APKs. A copy signed with another key (each driver build has
   * its own debug key, so another release or a local build) cannot be updated in place
   * (INSTALL_FAILED_UPDATE_INCOMPATIBLE): that helper is uninstalled and the install retried once.
   * Only the helper packages are ever uninstalled; they hold no user data.
   */
  async installHelperApk(serial: string, packageId: string, apkPath: string, signal?: AbortSignal): Promise<void> {
    if (!ANDROID_HELPER_PACKAGES.includes(packageId)) throw new Error(`not an apollo helper package: ${packageId}`);
    try {
      await this.install(serial, apkPath, signal);
    } catch (e) {
      if (signal?.aborted || !(e instanceof Error) || !/INSTALL_FAILED_UPDATE_INCOMPATIBLE/.test(e.message)) throw e;
      const r = await this.run(serial, ['uninstall', packageId], { signal, timeoutMs: 60_000 });
      if (r.code !== 0 || /Failure/.test(r.stdout)) {
        throw new Error(`${e.message}; uninstalling the old ${packageId} (signed with another key) failed: ${(r.stdout + r.stderr).trim().slice(0, 300)}`, { cause: e });
      }
      await this.install(serial, apkPath, signal);
    }
  }

  /**
   * Install the app under test: `-r` keeps its data on reinstall; `-t` only for a `testOnly` build.
   * No `-g`: runtime permissions stay as the app would get them, so tests can exercise the prompts.
   */
  async installApp(serial: string, apkPath: string, opts: { testOnly?: boolean } = {}, signal?: AbortSignal): Promise<void> {
    const r = await this.run(serial, ['install', '-r', ...(opts.testOnly ? ['-t'] : []), apkPath], { signal, timeoutMs: 300_000 });
    if (r.code !== 0 || /Failure \[/.test(r.stdout)) {
      const out = (r.stdout + r.stderr).trim().slice(0, 500);
      const hint = /INSTALL_FAILED_(VERSION_DOWNGRADE|UPDATE_INCOMPATIBLE)/.test(out)
        ? ' (a newer build or one signed with another key is installed: uninstall the app first)' : '';
      throw new Error(`adb install ${apkPath} failed: ${out}${hint}`);
    }
  }

  async forceStop(serial: string, pkg: string, signal?: AbortSignal): Promise<void> {
    assertPackageName(pkg);
    await this.shellChecked(serial, ['am', 'force-stop', pkg], { timeoutMs: 15_000, signal });
  }

  async clearData(serial: string, pkg: string, signal?: AbortSignal): Promise<void> {
    assertPackageName(pkg);
    const out = await this.shellChecked(serial, ['pm', 'clear', pkg], { timeoutMs: 30_000, signal });
    if (!/Success/.test(out)) throw new Error(`pm clear ${pkg} failed: ${out.trim()}`);
  }

  async isRunning(serial: string, pkg: string, signal?: AbortSignal): Promise<boolean> {
    assertPackageName(pkg);
    const r = await this.shell(serial, ['pidof', pkg], { timeoutMs: 10_000, signal });
    return r.code === 0 && r.stdout.trim().length > 0;
  }

  /** Poll until the package has no process (no blind sleep). Returns false at the cap or on abort. */
  async waitForProcessGone(serial: string, pkg: string, capMs = 5_000, pollMs = 250, signal?: AbortSignal, clock: Clock = systemClock): Promise<boolean> {
    const started = clock.now();
    for (;;) {
      if (signal?.aborted) return false;
      try {
        if (!(await this.isRunning(serial, pkg, signal))) return true;
      } catch (e) {
        if (signal?.aborted) return false;
        throw e;
      }
      if (clock.now() - started >= capMs) return false;
      await clock.sleep(Math.min(pollMs, Math.max(0, capMs - (clock.now() - started))), signal).catch(() => undefined);
    }
  }

  /**
   * The activities the tasks hold, or null when the device cannot list them. Only a task's own
   * `Hist` entries count: other lines of the dump can still name an activity that is gone.
   */
  async taskActivities(serial: string, signal?: AbortSignal): Promise<TaskActivity[] | null> {
    try {
      const r = await this.shell(serial, ['dumpsys', 'activity', 'activities'], { timeoutMs: 10_000, signal });
      if (r.code !== 0) return null;
      return [...r.stdout.matchAll(/Hist\s+#\d+: ActivityRecord\{\S+ u(\d+) ([^/\s]+)\/\S+ t(\d+)/g)]
        .map((m) => ({ user: Number(m[1]), pkg: m[2]!, task: Number(m[3]) }));
    } catch {
      return null;
    }
  }

  /**
   * Poll until the tasks hold no activity that `held` picks: `am force-stop` and `pm clear` return
   * while a screen they close is still closing. Returns false at the cap, on abort, or when the
   * device cannot list its activities.
   */
  async waitForActivitiesGone(serial: string, held: (activity: TaskActivity) => boolean, capMs = 10_000, pollMs = 100, signal?: AbortSignal, clock: Clock = systemClock): Promise<boolean> {
    const started = clock.now();
    for (;;) {
      if (signal?.aborted) return false;
      const activities = await this.taskActivities(serial, signal);
      if (!activities) return false;
      if (!activities.some(held)) return true;
      if (clock.now() - started >= capMs) return false;
      await clock.sleep(Math.min(pollMs, Math.max(0, capMs - (clock.now() - started))), signal).catch(() => undefined);
    }
  }

  /**
   * The activity manager's "Force stopping" lines for a package, or null when the log cannot be
   * read. Each carries its time, so a line that was not there before is a new force-stop.
   */
  async forceStopLines(serial: string, pkg: string, signal?: AbortSignal): Promise<string[] | null> {
    assertPackageName(pkg);
    try {
      const r = await this.run(serial, ['logcat', '-d', '-b', 'system', '-v', 'threadtime', '-s', 'ActivityManager:I'], { timeoutMs: 10_000, signal });
      if (r.code !== 0) return null;
      return r.stdout.split('\n').map((l) => l.trimEnd()).filter((l) => l.includes(`Force stopping ${pkg} appid=`));
    } catch {
      return null;
    }
  }

  /**
   * `pm clear` returns while a force-stop it queued ("clearApplicationUserData") may still be
   * waiting to run, and only the log says when it does: poll for its line, not one of `before`.
   * Returns false at the cap, on abort, or when the log cannot tell: it is unreadable, or lacks
   * the line `pm clear` writes before it returns.
   */
  async waitForClearForceStop(serial: string, pkg: string, before: readonly string[], capMs = 5_000, pollMs = 100, signal?: AbortSignal, clock: Clock = systemClock): Promise<boolean> {
    const seen = new Set(before);
    const started = clock.now();
    for (;;) {
      if (signal?.aborted) return false;
      const added = (await this.forceStopLines(serial, pkg, signal))?.filter((l) => !seen.has(l));
      if (!added?.length) return false;
      if (added.some((l) => l.endsWith(': clearApplicationUserData'))) return true;
      if (clock.now() - started >= capMs) return false;
      await clock.sleep(Math.min(pollMs, Math.max(0, capMs - (clock.now() - started))), signal).catch(() => undefined);
    }
  }
}

function assertPort(port: number): void {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new TypeError(`invalid port: ${String(port)}`);
}

export function parseAdbDevices(out: string): AdbDevice[] {
  const devices: AdbDevice[] = [];
  for (const line of out.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('List of devices') || trimmed.startsWith('*')) continue;
    const [serial, state, ...rest] = trimmed.split(/\s+/);
    if (!serial || !state) continue;
    const d: AdbDevice = { serial, state };
    for (const kv of rest) {
      const [k, v] = kv.split(':');
      if (k === 'model' && v) d.model = v;
      if (k === 'product' && v) d.product = v;
      if (k === 'transport_id' && v) d.transportId = v;
    }
    devices.push(d);
  }
  return devices;
}

/** Portable permission names -> Android runtime permissions. */
export const ANDROID_PERMISSIONS: Record<string, string[]> = {
  location: ['android.permission.ACCESS_FINE_LOCATION', 'android.permission.ACCESS_COARSE_LOCATION', 'android.permission.ACCESS_BACKGROUND_LOCATION'],
  location_when_in_use: ['android.permission.ACCESS_FINE_LOCATION', 'android.permission.ACCESS_COARSE_LOCATION'],
  motion: ['android.permission.ACTIVITY_RECOGNITION'],
  camera: ['android.permission.CAMERA'],
  contacts: ['android.permission.READ_CONTACTS', 'android.permission.WRITE_CONTACTS'],
  phone: ['android.permission.CALL_PHONE', 'android.permission.ANSWER_PHONE_CALLS'],
  microphone: ['android.permission.RECORD_AUDIO'],
  bluetooth: ['android.permission.BLUETOOTH_CONNECT', 'android.permission.BLUETOOTH_SCAN'],
  storage: ['android.permission.WRITE_EXTERNAL_STORAGE', 'android.permission.READ_EXTERNAL_STORAGE'],
  notifications: ['android.permission.POST_NOTIFICATIONS'],
  medialibrary: ['android.permission.READ_MEDIA_AUDIO', 'android.permission.READ_MEDIA_IMAGES', 'android.permission.READ_MEDIA_VIDEO'],
  photos: ['android.permission.READ_MEDIA_IMAGES', 'android.permission.READ_MEDIA_VIDEO'],
  calendar: ['android.permission.WRITE_CALENDAR', 'android.permission.READ_CALENDAR'],
  sms: ['android.permission.READ_SMS', 'android.permission.RECEIVE_SMS', 'android.permission.SEND_SMS'],
};

export const ANDROID_KEYCODES: Record<string, string> = {
  enter: 'KEYCODE_ENTER', return: 'KEYCODE_ENTER', backspace: 'KEYCODE_DEL', delete: 'KEYCODE_DEL',
  back: 'KEYCODE_BACK', home: 'KEYCODE_HOME', lock: 'KEYCODE_POWER', power: 'KEYCODE_POWER',
  volume_up: 'KEYCODE_VOLUME_UP', volume_down: 'KEYCODE_VOLUME_DOWN', escape: 'KEYCODE_ESCAPE',
  tab: 'KEYCODE_TAB', up: 'KEYCODE_DPAD_UP', down: 'KEYCODE_DPAD_DOWN', left: 'KEYCODE_DPAD_LEFT',
  right: 'KEYCODE_DPAD_RIGHT', center: 'KEYCODE_DPAD_CENTER', menu: 'KEYCODE_MENU', search: 'KEYCODE_SEARCH',
  play_pause: 'KEYCODE_MEDIA_PLAY_PAUSE', app_switch: 'KEYCODE_APP_SWITCH',
};

/**
 * Whether `h`, a host as adb is given it, is this computer: loopback however it is written, this
 * computer's host name or one of its addresses. Only the exact host name, since a name made from it
 * can be another computer's (in WSL, `<name>.local` is Windows); a name is not looked up.
 */
function isThisComputer(h: string): boolean {
  const name = canonicalHost(h);
  if (name === undefined) return false;
  // Connecting to 0.0.0.0 reaches this computer.
  if (name === 'localhost' || name === '[::1]' || name === '0.0.0.0' || /^127(\.\d+){3}$/.test(name)) return true;
  return ownHosts().some((own) => canonicalHost(own) === name);
}

/** `h` written one way; undefined when it is no host, or more than one. */
function canonicalHost(h: string): string | undefined {
  if (/[\s/\\?#@]/.test(h)) return undefined;
  try {
    // The URL parser writes each address one way: 127.1 and 2130706433 as 127.0.0.1, and IPv6 short.
    return new URL(`http://${h.includes(':') && !h.startsWith('[') ? `[${h}]` : h}`).hostname.replace(/\.$/, '');
  } catch {
    return undefined;
  }
}

/** This computer's host name and addresses; none where the system does not tell them. */
function ownHosts(): string[] {
  try {
    return [hostname(), ...Object.values(networkInterfaces()).flatMap((list) => list ?? []).map((a) => a.address)];
  } catch {
    return [];
  }
}
