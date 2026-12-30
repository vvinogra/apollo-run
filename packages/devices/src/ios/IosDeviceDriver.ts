/**
 * Real iPhone/iPad adapter. Same XCUITest runner and gRPC protocol as the
 * simulator; see docs/adr/0001-ios-real-device-transport.md and
 * openspec/changes/archive/2026-12-14-add-ios-real-devices/design.md.
 *
 * Setup:
 * 1. Consent and checksum for the runner (as for simulators).
 * 2. Stop runner processes left by an earlier session (devicectl).
 * 3. Write a per-session `.xctestrun` copy (mode 0600) with port, token and
 *    device id, start `xcodebuild test-without-building` with it, and forward
 *    a host loopback port to the runner's device port with `iproxy`.
 * 4. Wait for a real hierarchy read, check token and device id, send app ids.
 */
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { randomInt } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { driverRoot } from '../core/driver-root.js';
import { InstallPolicy, assertDeepLink } from '@apollo-run/security';
import type { DriverAction, InstallAppOptions, InstalledApp, PerformResult } from '../types.js';
import { DriverActionError, DriverNotReadyError } from '../types.js';
import { GrpcDriverBase, type BaseDriverOptions } from '../core/base-driver.js';
import { CaptureProcess } from '../core/capture.js';
import { awaitDriverReady, readinessTimeoutFromEnv } from '../core/readiness.js';
import { PortAllocator, sharedPortAllocator } from '../core/ports.js';
import { attachRing, defaultSpawner, LineRing, type ChildHandle, type Spawner } from '../core/process.js';
import { assertAppId, assertCoordinates, isAppId } from '../core/quote.js';
import { expectedChecksum, helperInstallFromEnv, installHelper, type HelperInstallOptions } from '../core/integrity.js';
import { GrpcDriverClient } from '../grpc/client.js';
import { Devicectl, assertUdid } from './devicectl.js';
import { AppMetadataError, validateIosApp } from './app-metadata.js';
import { testTargets, writeSessionXctestrun, XctestrunError } from './xctestrun.js';
import { launchFailure, xctestOpenFailure } from './launch-failure.js';
import { parsePlist, type PlistValue } from '../core/plist.js';
import { IOS_DRIVER_RUNNER_BUNDLE_ID } from './IosSimulatorDriver.js';

/** An installed app's bundle url from devicectl: `file:///…/Bundle/Application/<id>/<name>.app/`. */
const APP_BUNDLE_URL = /^file:\/\/\/.+\/Bundle\/Application\/[^/]+\/[^/]+\.app\/?$/;
/** Where the apps that are part of iOS are, one bundle each. */
const SYSTEM_APP_URL = /^file:\/\/\/Applications\/[^/]+\.app\/?$/;

export const DEFAULT_DEVICE_READINESS_TIMEOUT_MS = 120_000;
/** Device-side ports the runner may listen on; one is picked at random per start. */
export const DEVICE_PORT_RANGE = { start: 22_000, end: 31_999 } as const;

const FIRST_ATTEMPT_SHARE = 2 / 3;
/** Host ports tried when ours is taken by another process between allocation and iproxy's bind. */
const PORT_ATTEMPTS = 3;
/** Bound on each devicectl call made while cleaning up, so dispose and Ctrl-C stay quick. */
const CLEANUP_DEVICECTL_MS = 5_000;

export interface IosDeviceArtifacts {
  /** The `.xctestrun` written by `scripts/build-drivers-ios.sh --device`. */
  xctestrun: string;
  /** The signed runner bundle (`Debug-iphoneos/apollo-ios-test-Runner.app`) next to it. */
  runnerApp: string;
  /** SHA-256 of the runner bundle tree. Default: APOLLO_IOS_DEVICE_RUNNER_SHA256 or the sidecar manifest. */
  runnerSha256?: string;
  /**
   * Bundle id of the runner app. Default: `TestHostBundleIdentifier` from the
   * `.xctestrun` (it differs from the simulator's when the build used
   * APOLLO_IOS_BUNDLE_ID_PREFIX), else `app.apollo.iosUITests.xctrunner`.
   */
  runnerBundleId?: string;
}

/** An XCUITest runner's bundle id (`<prefix>.xctrunner`). Anything else is never installed, whitelisted or terminated as ours. */
export function isRunnerBundleId(id: string): boolean {
  return /^[A-Za-z][A-Za-z0-9-]*(\.[A-Za-z0-9-]+)*\.xctrunner$/.test(id);
}

/** The runner's bundle id as the build recorded it in the `.xctestrun`; undefined when it cannot be read. */
export function runnerBundleIdFromXctestrun(file: string): string | undefined {
  try {
    const doc = parsePlist(readFileSync(file)) as Record<string, PlistValue>;
    const id = testTargets(doc).map((t) => t['TestHostBundleIdentifier']).find((v): v is string => typeof v === 'string' && v.length > 0);
    return id && isRunnerBundleId(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

export interface IosDeviceDriverOptions extends Omit<BaseDriverOptions, 'rpc'> {
  rpc?: BaseDriverOptions['rpc'];
  devicectl?: Devicectl;
  spawn?: Spawner;
  ports?: PortAllocator;
  artifacts?: IosDeviceArtifacts;
  readinessTimeoutMs?: number;
  readinessPollMs?: number;
  helperInstall?: HelperInstallOptions;
  /** Executables; overridable for tests and unusual installs. */
  tools?: { xcodebuild?: string; iproxy?: string; idevicesyslog?: string };
  /** Device port picker. Default: random in DEVICE_PORT_RANGE. */
  pickDevicePort?: () => number;
}

/**
 * System apps a test can bring to the front (a deep link into Safari, Settings, a photo picked in
 * Photos). `devicectl device info apps` leaves system apps out, and the runner sees only the apps
 * it is told about: without these their screen reads as the home screen. Kept short, since the
 * runner asks each id in turn which one is in front.
 */
export const IOS_SYSTEM_APP_IDS: readonly string[] = [
  'com.apple.mobilesafari',
  'com.apple.Preferences',
  'com.apple.mobileslideshow',
  'com.apple.camera',
  'com.apple.MobileSMS',
  'com.apple.mobilemail',
  'com.apple.Maps',
  'com.apple.AppStore',
  'com.apple.DocumentsApp',
  'com.apple.mobilecal',
  'com.apple.MobileAddressBook',
  'com.apple.mobilephone',
  'com.apple.mobilenotes',
];

/** Locate the device build: APOLLO_IOS_DEVICE_XCTESTRUN, else the first `.xctestrun` in the device derived data. */
export function resolveIosDeviceArtifacts(env: NodeJS.ProcessEnv = process.env): IosDeviceArtifacts {
  const root = driverRoot(import.meta.url);
  const products = join(root, 'drivers/ios/.derived-data-device/Build/Products');
  let xctestrun = env['APOLLO_IOS_DEVICE_XCTESTRUN'];
  if (!xctestrun) {
    const found = existsSync(products) ? readdirSync(products).filter((f) => f.endsWith('.xctestrun')).sort() : [];
    xctestrun = join(products, found[0] ?? 'apollo-ios.xctestrun');
  }
  const runnerApp = join(dirname(xctestrun), 'Debug-iphoneos', 'apollo-ios-test-Runner.app');
  return { xctestrun, runnerApp, runnerSha256: expectedChecksum(runnerApp, env['APOLLO_IOS_DEVICE_RUNNER_SHA256']) };
}

/** Known xcodebuild failures on devices, mapped to what the user should do. `permanent`: a retry cannot help. */
const HINTS: { re: RegExp; hint: string; permanent: boolean }[] = [
  { re: /\b(device|iPhone|iPad) (is|was) (passcode )?locked\b|\bunlock (the|your) device\b|passcode protected/i,
    hint: 'unlock the device and keep it unlocked while tests run', permanent: true },
  { re: /has not been explicitly trusted|untrusted developer|Verify the Developer App certificate|invalid code signature|profile has not been/i,
    hint: 'trust the developer profile on the device: Settings > General > VPN & Device Management', permanent: true },
  { re: /Developer Disk Image|\bDDI\b|could not mount/i,
    hint: 'the Developer Disk Image is not mounted: open Xcode > Window > Devices and Simulators with the device connected', permanent: true },
  { re: /Developer Mode (is )?(disabled|off|not enabled)|enable Developer Mode/i,
    hint: 'turn on Developer Mode: Settings > Privacy & Security > Developer Mode', permanent: true },
  { re: /No signing certificate|requires a development team|provisioning profile|Code ?Sign(ing)? Error|errSecInternalComponent/i,
    hint: 'signing failed: rebuild the runner with APOLLO_IOS_TEAM_ID set (see docs/ios-real-devices.md)', permanent: true },
  { re: /Unable to find a destination|\bdevice is busy\b|still preparing|Preparing .* for development/i,
    hint: 'Xcode cannot use the device yet: wait until Xcode has finished preparing it', permanent: false },
  { re: /Failed to background test runner/i,
    hint: 'a system dialog may be open on the device: answer it, then start again', permanent: false },
];

/** A hint for the first known failure in xcodebuild's output, if any. */
export function xcodebuildHint(lines: readonly string[]): string | undefined {
  return matchHint(lines)?.hint;
}

function matchHint(lines: readonly string[]): (typeof HINTS)[number] | undefined {
  const text = lines.join('\n');
  return HINTS.find(({ re }) => re.test(text));
}

/** iproxy could not bind its host port (another process has it). */
const PORT_TAKEN = /address already in use|could not bind|bind\(\) failed|EADDRINUSE/i;

/** An error from startAndAwaitReady that a different host port may fix. */
class PortTakenError extends DriverNotReadyError {}

export class IosDeviceDriver extends GrpcDriverBase {
  /** See performOnHost and the base class: none of these has a way onto a real device. */
  readonly unsupportedActions: readonly DriverAction['type'][] = ['set_network', 'set_permissions', 'biometric'];
  private readonly devicectl: Devicectl;
  private readonly spawn: Spawner;
  private readonly ports: PortAllocator;
  private readonly artifacts: IosDeviceArtifacts;
  private readonly readinessTimeoutMs: number;
  private readonly readinessPollMs: number;
  private readonly helperInstall: Required<HelperInstallOptions>;
  private readonly tools: { xcodebuild: string; iproxy: string; idevicesyslog: string };
  private readonly pickDevicePort: () => number;
  private runnerBundleId = IOS_DRIVER_RUNNER_BUNDLE_ID;
  private xcodebuild: ChildHandle | null = null;
  private iproxy: ChildHandle | null = null;
  private xcodebuildLog = new LineRing(40);
  private openFailure: { appId: string; said: string } | undefined;
  private iproxyLog = new LineRing(10);
  private hostPort = 0;
  private devicePort = 0;
  private starts = 0;
  private logs: CaptureProcess | null = null;
  /** Apps installed from a file, by this driver or by an earlier lease's (adoptInstalledApp): bundle id -> file. */
  private readonly installed = new Map<string, string>();
  /** App ids this run named or launched, newest first: a store or TestFlight install may be in no list. */
  private expected: readonly string[] = [];
  /** The app ids of devicectl's last list. */
  private listed: readonly string[] = [];
  /** The simulated location of this session: it ends with the runner, so a new one is sent it again. */
  private location: { latitude: number; longitude: number } | undefined;

  constructor(opts: IosDeviceDriverOptions) {
    if (opts.device.platform !== 'ios' || opts.device.kind !== 'physical') throw new TypeError('IosDeviceDriver needs a physical iOS device');
    assertUdid(opts.device.id);
    super({ ...opts, rpc: opts.rpc ?? new GrpcDriverClient() });
    this.devicectl = opts.devicectl ?? new Devicectl();
    this.spawn = this.ownSpawner(opts.spawn ?? defaultSpawner);
    this.ports = opts.ports ?? sharedPortAllocator();
    this.artifacts = opts.artifacts ?? resolveIosDeviceArtifacts();
    const ownId = this.artifacts.runnerBundleId;
    if (ownId !== undefined && !isRunnerBundleId(ownId)) {
      throw new TypeError(`artifacts.runnerBundleId must be an XCUITest runner id ending in .xctrunner, got: ${ownId}`);
    }
    this.readinessTimeoutMs = opts.readinessTimeoutMs ?? readinessTimeoutFromEnv(process.env, DEFAULT_DEVICE_READINESS_TIMEOUT_MS);
    this.readinessPollMs = opts.readinessPollMs ?? 1_000;
    const env = helperInstallFromEnv();
    this.helperInstall = { allowUnverified: opts.helperInstall?.allowUnverified ?? env.allowUnverified };
    this.tools = { xcodebuild: 'xcodebuild', iproxy: 'iproxy', idevicesyslog: 'idevicesyslog', ...opts.tools };
    this.pickDevicePort = opts.pickDevicePort ?? (() => randomInt(DEVICE_PORT_RANGE.start, DEVICE_PORT_RANGE.end + 1));
  }

  private get udid(): string { return this.device.id; }

  protected async setup(signal: AbortSignal): Promise<void> {
    const { xctestrun, runnerApp } = this.artifacts;
    if (!existsSync(xctestrun) || !existsSync(runnerApp)) {
      throw new DriverNotReadyError('install_failed', `iOS device runner not found (${xctestrun}): build it with scripts/build-drivers-ios.sh --device or set APOLLO_IOS_DEVICE_XCTESTRUN`);
    }
    this.runnerBundleId = this.artifacts.runnerBundleId ?? runnerBundleIdFromXctestrun(xctestrun) ?? IOS_DRIVER_RUNNER_BUNDLE_ID;
    try {
      // xcodebuild installs the runner from the build products; this checks
      // consent and the runner's checksum before anything reaches the device.
      const installs = new InstallPolicy({ ownPackages: [this.runnerBundleId] });
      await installHelper(installs, { packageId: this.runnerBundleId, file: runnerApp, sha256: this.artifacts.runnerSha256 },
        this.helperInstall.allowUnverified, async () => undefined, signal);
    } catch (e) {
      if (signal.aborted) throw e;
      throw new DriverNotReadyError('install_failed', e instanceof Error ? e.message : String(e), { cause: e });
    }
    this.cleanup.add('port', () => this.ports.release(this.udid));
    this.cleanup.add('runner', () => this.stopRunner());
    this.cleanup.add('rpc', () => this.rpc.close());
    // Runs first on cleanup (LIFO): the session files hold the token.
    this.cleanup.add('session-files', () => this.removeSessionFiles());
    await this.startOnFreePort(signal);
  }

  /**
   * The host port is only probed; another process can bind it before iproxy does. Then iproxy
   * fails to bind, or our client reaches that process's forward and our token is rejected:
   * move to another port.
   */
  private async startOnFreePort(signal: AbortSignal): Promise<void> {
    const tried = new Set<number>();
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      this.hostPort = await this.ports.allocate(this.udid, { exclude: tried });
      tried.add(this.hostPort);
      try {
        await this.startAndAwaitReady(signal);
        return;
      } catch (e) {
        const portIssue = e instanceof PortTakenError || (e instanceof DriverNotReadyError && e.reason === 'identity_mismatch' && /rejected our session token/.test(e.message));
        if (!portIssue || attempt + 1 >= PORT_ATTEMPTS || signal.aborted) throw e;
        await this.stopRunner();
        await this.ports.release(this.udid);
      }
    }
  }

  /** Remove session copies (and, unless xcodebuild may still write them, result bundles). */
  private removeSessionFiles(opts: { results?: boolean } = {}): void {
    const dir = this.tempDir;
    if (!dir || !existsSync(dir)) return;
    const pattern = opts.results === false ? /^session-\d+\.xctestrun$/ : /^session-\d+\.xctestrun$|^result-\d+\.xcresult$/;
    for (const f of readdirSync(dir)) {
      if (pattern.test(f)) rmSync(join(dir, f), { recursive: true, force: true });
    }
  }

  /** Start runner and forward, wait for readiness (one restart within one deadline), then identity and app ids. */
  private async startAndAwaitReady(signal: AbortSignal): Promise<void> {
    const started = this.clock.now();
    const deadline = started + this.readinessTimeoutMs;
    let attempts = 1;
    await this.terminateLeftoverRunners(signal);
    this.startProcesses();
    try {
      await this.awaitReady(signal, Math.ceil(this.readinessTimeoutMs * FIRST_ATTEMPT_SHARE));
    } catch (e) {
      if (!(e instanceof DriverNotReadyError) || e instanceof PortTakenError || e.reason === 'aborted' || e.reason === 'identity_mismatch' || signal.aborted) throw e;
      // A locked device, an untrusted profile or a signing error will fail the same way again.
      if (matchHint(this.xcodebuildLog.recent(40))?.permanent) throw e;
      if (deadline - this.clock.now() <= 0) throw e;
      await this.stopRunner();
      signal.throwIfAborted();
      const remaining = deadline - this.clock.now();
      if (remaining <= 0) throw e;
      attempts = 2;
      this.startProcesses();
      await this.awaitReady(signal, remaining);
    }
    this.readiness = { ms: this.clock.now() - started, attempts };
    // xcodebuild has read the session copies by now (this one and any from an
    // earlier attempt); do not keep the token on disk longer than needed.
    this.removeSessionFiles({ results: false });
    await this.verifyDriverIdentity(signal);
    await this.syncAppIds(signal);
  }

  private startProcesses(): void {
    this.assertAlive();
    this.devicePort = this.pickDevicePort();
    const n = ++this.starts;
    const dir = this.tempDir!;
    const session = join(dir, `session-${n}.xctestrun`);
    try {
      writeSessionXctestrun(this.artifacts.xctestrun, session, {
        port: String(this.devicePort), apolloToken: this.sessionToken, apolloDeviceId: this.udid,
      });
    } catch (e) {
      if (e instanceof XctestrunError) throw new DriverNotReadyError('install_failed', e.message, { cause: e });
      throw e;
    }
    this.xcodebuildLog = new LineRing(40, undefined, (line) => { this.openFailure = xctestOpenFailure(line) ?? this.openFailure; });
    const xb = this.spawn(this.tools.xcodebuild, [
      'test-without-building', '-xctestrun', session, '-destination', `id=${this.udid}`,
      '-resultBundlePath', join(dir, `result-${n}.xcresult`),
    ], { env: process.env });
    attachRing(xb, this.xcodebuildLog);
    this.xcodebuild = xb;
    this.iproxyLog = new LineRing(10);
    const ip = this.spawn(this.tools.iproxy, ['-u', this.udid, '-s', '127.0.0.1', `${this.hostPort}:${this.devicePort}`], { env: process.env });
    attachRing(ip, this.iproxyLog);
    this.iproxy = ip;
    this.rpc.connect('127.0.0.1', this.hostPort, { token: this.sessionToken });
  }

  private awaitReady(signal: AbortSignal, timeoutMs: number): Promise<void> {
    const xb = this.xcodebuild;
    const ip = this.iproxy;
    return this.awaitReadyInner(signal, timeoutMs, xb, ip).catch((e: unknown) => {
      if (e instanceof DriverNotReadyError && e.reason === 'process_exited' && ip?.hasExited() && !xb?.hasExited() && PORT_TAKEN.test(this.iproxyLog.recent(10).join('\n'))) {
        throw new PortTakenError('process_exited', e.message, { cause: e });
      }
      throw e;
    });
  }

  private awaitReadyInner(signal: AbortSignal, timeoutMs: number, xb: ChildHandle | null, ip: ChildHandle | null): Promise<void> {
    return awaitDriverReady(this.rpc, {
      platform: 'ios', timeoutMs, budgetMs: this.readinessTimeoutMs, pollMs: this.readinessPollMs, signal,
      now: () => this.clock.now(), sleep: (ms, s) => this.clock.sleep(ms, s),
      processExited: () => {
        if (xb?.hasExited()) {
          const tail = this.xcodebuildLog.recent(8);
          const hint = xcodebuildHint(this.xcodebuildLog.recent(40));
          const why = xb.spawnError?.()?.message ?? `exit code ${String(xb.exitCode())}`;
          return `xcodebuild exited (${why}): ${tail.join(' | ') || 'no output'}${hint ? `. Hint: ${hint}` : ''}`;
        }
        if (ip?.hasExited()) {
          const why = ip.spawnError?.()?.message ?? `exit code ${String(ip.exitCode())}`;
          return `iproxy exited (${why}): ${this.iproxyLog.recent(5).join(' | ') || 'no output'}. Install libusbmuxd 2.0.2+ (brew install libimobiledevice)`;
        }
        return null;
      },
    });
  }

  /** Runner processes still on the device from an earlier session hold ports and confuse readiness: end them. */
  private async terminateLeftoverRunners(signal?: AbortSignal): Promise<void> {
    let apps;
    try {
      apps = await this.devicectl.listApps(this.udid, signal);
    } catch (e) {
      if (signal?.aborted) throw e;
      throw new DriverNotReadyError('grpc_unreachable', `cannot list apps on ${this.udid}: ${(e as Error).message}`, { cause: e });
    }
    const url = apps.find((a) => a.bundleId === this.runnerBundleId)?.url;
    // Use the url as a prefix only if it really names an installed app bundle.
    if (!url || !APP_BUNDLE_URL.test(url)) return;
    const prefix = url.endsWith('/') ? url : `${url}/`;
    const procs = await this.devicectl.listProcesses(this.udid, signal).catch(() => []);
    for (const p of procs) {
      if (p.executable.startsWith(prefix)) await this.devicectl.terminate(this.udid, p.pid, signal).catch(() => undefined);
    }
  }

  protected assertLaunchable(appId: string): void {
    assertAppId(appId);
  }

  /**
   * Reset after the runner stopped (appolo-gmd.2): end the processes of every app this session
   * launched (devicectl has no terminate-by-bundle-id, so the app's bundle url picks them out).
   */
  protected async resetDevice(apps: readonly string[], signal: AbortSignal): Promise<void> {
    if (apps.length === 0) return;
    for (const app of apps) assertAppId(app);
    await this.endProcessesOf(apps, signal);
  }

  /**
   * Returns the apps devicectl lists no bundle of: their processes cannot be told, so none was ended.
   * `system` looks for Apple's own too, to end one that hangs as it starts.
   */
  private async endProcessesOf(apps: readonly string[], signal: AbortSignal | undefined, opts: { system?: boolean } = {}): Promise<readonly string[]> {
    const unlisted: string[] = [];
    const all = !!opts.system && apps.some((app) => app.startsWith('com.apple.'));
    const installed = await this.devicectl.listApps(this.udid, signal, { all });
    const procs = await this.devicectl.listProcesses(this.udid, signal);
    for (const app of apps) {
      const url = installed.find((a) => a.bundleId === app)?.url;
      const bundle = url && (APP_BUNDLE_URL.test(url) || (all && app.startsWith('com.apple.') && SYSTEM_APP_URL.test(url)));
      if (!url || !bundle) { unlisted.push(app); continue; } // not installed, or Apple's own and not asked for
      const prefix = url.endsWith('/') ? url : `${url}/`;
      for (const p of procs) if (p.executable.startsWith(prefix)) await this.devicectl.terminate(this.udid, p.pid, signal);
    }
    return unlisted;
  }

  private async stopRunner(): Promise<void> {
    const xb = this.xcodebuild;
    const ip = this.iproxy;
    this.xcodebuild = null;
    this.iproxy = null;
    await Promise.all([xb ? this.endOwnProcess(xb, 5_000) : undefined, ip ? this.endOwnProcess(ip, 1_000) : undefined]);
    // Ending xcodebuild does not always end the runner on the device. After the
    // lease is lost another process may own the device and its runner: leave it.
    if (this.leaseLost()) return;
    await this.terminateLeftoverRunners(AbortSignal.timeout(CLEANUP_DEVICECTL_MS)).catch(() => undefined);
  }

  private leaseLost(): boolean {
    try {
      this.withLease();
      return false;
    } catch {
      return true;
    }
  }

  protected async restartDriver(signal: AbortSignal): Promise<void> {
    await this.stopRunner();
    // The port is picked again: another process may have taken ours once iproxy had gone.
    await this.ports.release(this.udid);
    await this.startOnFreePort(signal);
    await this.sendLocationAgain(signal);
  }

  private async sendLocationAgain(signal: AbortSignal): Promise<void> {
    if (!this.location || this.releasing) return;
    try {
      const res = await this.rpc.call('setLocation', this.location, { signal, timeoutMs: 30_000 });
      if (!res.success) throw new Error(res.message ?? 'driver reported failure');
    } catch (e) {
      // Left running, the new runner would serve the next steps from the real location: without it
      // they start another, which is sent the location again.
      await this.stopRunner();
      throw new DriverActionError('set_location', `the simulated location could not be set again on the restarted driver: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
    }
  }

  private async syncAppIds(signal?: AbortSignal): Promise<void> {
    try {
      this.listed = (await this.devicectl.listApps(this.udid, signal)).map((a) => a.bundleId);
    } catch (e) {
      throw new DriverActionError('updateAppIds', `listing installed apps failed: ${(e as Error).message}`, { cause: e });
    }
    await this.sendAppIds(signal);
  }

  /** Tell the runner which apps may be in front, the likeliest first. */
  private async sendAppIds(signal?: AbortSignal): Promise<void> {
    const ids = [...new Set([...this.expected, ...this.listed, ...IOS_SYSTEM_APP_IDS])];
    const res = await this.rpc.call('updateAppIds', { appIds: ids }, { signal, timeoutMs: 15_000 });
    if (!res.success) throw new DriverActionError('updateAppIds', res.message ?? 'driver reported failure');
  }

  /** Install the app under test after checking its metadata against this device. */
  async installApp(path: string, opts: InstallAppOptions = {}): Promise<InstalledApp> {
    const signal = this.withLease(opts.signal);
    this.assertAlive();
    let meta;
    try {
      meta = validateIosApp(path, this.device, { expectedBundleId: opts.expectedAppId });
    } catch (e) {
      if (e instanceof AppMetadataError) throw new DriverActionError('install_app', e.message, { cause: e });
      throw e;
    }
    const file = resolve(path);
    // A mend still ending an app or replacing the runner would hold up what follows.
    await this.mended(signal);
    this.assertAlive(); // released while waiting: nothing is installed then
    await this.deviceInstall(file, signal);
    this.installed.set(meta.bundleId, file);
    await this.syncAppIds(signal);
    return { appId: meta.bundleId, version: meta.version, build: meta.build };
  }

  /** Record an install an earlier lease's driver made from `path`, so clearState can reinstall it. No device command. */
  adoptInstalledApp(app: InstalledApp & { path: string }): void {
    assertAppId(app.appId);
    this.installed.set(app.appId, resolve(app.path));
  }

  private async deviceInstall(file: string, signal?: AbortSignal): Promise<void> {
    try {
      await this.devicectl.install(this.udid, file, signal);
    } catch (e) {
      if (signal?.aborted) throw e;
      throw new DriverActionError('install_app', (e as Error).message, { cause: e });
    }
  }

  async expectApps(appIds: readonly string[], signal?: AbortSignal): Promise<void> {
    // A hint, not an action: an id no app can have is left out rather than failing the run that named it.
    this.remember(appIds.filter(isAppId));
    await this.mended(signal);
    await this.sendAppIds(this.withLease(signal));
  }

  private remember(appIds: readonly string[]): void {
    this.expected = [...new Set([...appIds, ...this.expected])];
  }

  protected override launchError(e: unknown, appId: string, signal: AbortSignal | undefined): Promise<unknown> {
    // devicectl lists Apple's own apps only when asked to list all of them.
    const apple = appId.startsWith('com.apple.');
    return launchFailure(e, appId, {
      said: () => (this.openFailure?.appId === appId ? this.openFailure.said : undefined),
      installedApps: async () => {
        const ids = (await this.devicectl.listApps(this.udid, signal, { all: apple })).map((a) => a.bundleId);
        // It may still leave one of Apple's out: of those, only one it names says anything.
        return apple && !ids.includes(appId) ? [] : ids;
      },
      endApp: async () => {
        if ((await this.endProcessesOf([appId], signal, { system: true })).length > 0) throw new Error(`devicectl does not list ${appId}`);
      },
      restartRunner: () => this.restartOnce(signal),
      abandoned: () => this.mendAfterAbandonedLaunch(async (own) => { await this.endProcessesOf([appId], own, { system: true }); }),
    }, signal);
  }

  override async perform(action: DriverAction, signal?: AbortSignal): Promise<PerformResult | void> {
    if (action.type === 'launch_app') this.openFailure = undefined; // only what this launch prints
    const result = await super.perform(action, signal);
    if (action.type === 'set_location') this.location = { latitude: action.lat, longitude: action.lon };
    if (action.type === 'launch_app') {
      this.remember([action.appId]);
      await this.syncAppIds(this.withLease(signal));
    }
    return result;
  }

  private unsupported(action: string, why: string): never {
    throw new DriverActionError(action, `not supported on real iOS devices: ${why}`);
  }

  /** Device behaviour table: see design.md. `false` sends the action to the runner. */
  protected async performOnHost(action: DriverAction, signal?: AbortSignal): Promise<boolean> {
    switch (action.type) {
      case 'deep_link':
        assertDeepLink(action.url);
        return false;
      case 'kill_app':
        assertAppId(action.appId);
        return false;
      case 'set_permissions':
        this.unsupported('set_permissions', 'there is no simctl privacy on a device, and XCTest cannot grant or deny (its resetAuthorizationStatus could serve unset; not wired yet)');
        break;
      case 'set_location':
        // The runner sets XCUIDevice.location; bad coordinates never reach it. It ends with the runner.
        assertCoordinates(action.lat, action.lon);
        return false;
      // The runner keeps the values from before, over a restart too (SessionState.swift): it is always asked.
      case 'set_appearance':
        await this.restoreByDriver('appearance', async (s) => { await this.write('setAppearance', { appearance: 'APPEARANCE_UNSPECIFIED' }, s); });
        return false;
      case 'rotate':
        await this.restoreByDriver('orientation', async (s) => { await this.write('setOrientation', { orientation: 'ORIENTATION_UNSPECIFIED' }, s); });
        return false;
      case 'set_locale':
        // Only the runner's launch arguments change, and they end with it; the apps keep them.
        this.driverStopsApps = true; // those launched from now on: it is the runner that stops them
        await this.restoreLanguageOfApps(async (app, s) => { await this.write('killApp', { packageName: app }, s); });
        return false;
      case 'launch_app': {
        assertAppId(action.appId);
        if (action.permissions && Object.keys(action.permissions).length > 0) {
          this.unsupported('launch_app', 'permissions cannot be preset on a device; remove `permissions` or run on a simulator');
        }
        if (action.clearState) await this.clearState(action.appId, signal);
        return false;
      }
      default:
        return false;
    }
    return false;
  }

  /** A device has no data container to empty: uninstall and reinstall from the file this driver installed. */
  private async clearState(bundleId: string, signal?: AbortSignal): Promise<void> {
    const file = this.installed.get(bundleId);
    if (!file) {
      throw new DriverActionError('launch_app', `clearState for ${bundleId} on a real iOS device needs the app to be installed by apollo-run from a file in this run (set app_file.ios in the env), so it can be reinstalled`);
    }
    try {
      await this.devicectl.uninstall(this.udid, bundleId, signal);
    } catch (e) {
      if (signal?.aborted) throw e;
      throw new DriverActionError('launch_app', `clear state: uninstall failed: ${(e as Error).message}`, { cause: e });
    }
    await this.deviceInstall(file, signal);
  }

  startRecording(): Promise<void> {
    return Promise.reject(new DriverActionError('startRecording', 'not supported on real iOS devices: there is no supported screen capture path'));
  }

  async stopRecording(): Promise<void> { /* nothing to stop */ }

  async startLogCapture(path: string): Promise<void> {
    if (this.logs?.running) throw new DriverActionError('startLogCapture', 'log capture already running');
    this.assertAlive();
    const cap = new CaptureProcess(this.spawn, 'idevicesyslog');
    // Registered before the process exists, so dispose or Ctrl-C during start stops it.
    const unregister = this.cleanup.add('device-log', () => cap.stop().then(() => undefined));
    try {
      await cap.start(this.tools.idevicesyslog, ['-u', this.udid], { pipeStdoutTo: path });
    } catch (e) {
      unregister();
      const missing = /ENOENT/.test((e as Error).message);
      throw new DriverActionError('startLogCapture', missing
        ? 'idevicesyslog is not installed (brew install libimobiledevice)'
        : (e as Error).message, { cause: e });
    }
    this.logs = cap;
  }

  async stopLogCapture(): Promise<void> {
    if (!this.logs) return;
    this.logs = null;
    await this.cleanup.runOne('device-log');
  }
}
