// Modified by apollo-run: IOSSimulatorSetup + IOSSimulator folded into one
// `Driver` adapter with the shared lifecycle (cleanup on success, failure and
// SIGINT), real-hierarchy readiness, no replay of state-changing actions after
// a driver restart, honest launch results, and
// appearance, locale and permission actions through simctl. Since review: the
// runner binds 127.0.0.1 and checks a per-session token, the host verifies the
// driver's udid after readiness and moves to another port on a mismatch, one
// readiness budget shared by both attempts, which does not count the launches,
// app ids re-sent after every (re)start and launch,
// and the runner is installed only with a pinned SHA-256.
//
// Licensed under the Apache License, Version 2.0.
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { readFile, stat } from 'node:fs/promises';
import { driverRoot } from '../core/driver-root.js';
import { InstallPolicy, assertDeepLink } from '@apollo-run/security';
import type { AppDataEntry, AppDataRead, AppPerf, BiometricResult, DriverAction, InstallAppOptions, InstalledApp, PerformResult, PermissionState, RecordingStop } from '../types.js';
import { iosListAppData, iosReadAppData } from './app-data.js';
import { AppDataError, DriverActionError, DriverNotReadyError, DriverStopError } from '../types.js';
import { GrpcDriverBase, type BaseDriverOptions, type Restore } from '../core/base-driver.js';
import { CaptureProcess, RecordingSlot, ScreenRecording } from '../core/capture.js';
import { DEFAULT_READINESS_TIMEOUT_MS, awaitDriverReady, readinessTimeoutFromEnv } from '../core/readiness.js';
import { PortAllocator, sharedPortAllocator } from '../core/ports.js';
import { KILL_WAIT_MS, attachRing, defaultSpawner, LineRing, type ChildHandle, type Spawner } from '../core/process.js';
import { assertAppId, assertCoordinates, assertLocale } from '../core/quote.js';
import { expectedChecksum, helperInstallFromEnv, installHelper, type HelperInstallOptions } from '../core/integrity.js';
import { GrpcDriverClient } from '../grpc/client.js';
import { apnsPayload, assertPushContent } from '../core/push.js';
import { ImageStage } from '../core/image.js';
import { Simctl, SIMCTL_PRIVACY } from './simctl.js';
import { AppMetadataError, readIosAppMetadata, validateIosApp } from './app-metadata.js';
import { blockedByDialog, clearLeftoverDialog, refusedByOldSpringBoard } from './leftover-dialog.js';
import { foregroundLookupOrder } from './springboard.js';
import { launchFailure, xctestOpenFailure } from './launch-failure.js';

export const IOS_DRIVER_RUNNER_BUNDLE_ID = 'app.apollo.iosUITests.xctrunner';
/**
 * The simulator runner's own id (build-drivers-ios.sh gives it): iPadOS remembers the window a bundle
 * id first had, and one that ran a runner without a launch screen keeps failing to start it until the
 * simulator is erased. A real device keeps `IOS_DRIVER_RUNNER_BUNDLE_ID`, which teams sign.
 */
export const IOS_SIMULATOR_RUNNER_BUNDLE_ID = 'app.apollo.iosUITests.simrunner.xctrunner';

/** The id the runner bundle carries: one built before the simulator had its own keeps the old one. */
function simulatorRunnerId(runnerApp: string): string {
  try {
    return readIosAppMetadata(runnerApp).bundleId === IOS_DRIVER_RUNNER_BUNDLE_ID ? IOS_DRIVER_RUNNER_BUNDLE_ID : IOS_SIMULATOR_RUNNER_BUNDLE_ID;
  } catch {
    return IOS_SIMULATOR_RUNNER_BUNDLE_ID;
  }
}

/** A DriverNotReadyError's own words, to say more after. */
const detailOf = (e: DriverNotReadyError): string => e.message.replace(/^driver not ready \([^)]*\): /, '');

export interface IosDriverArtifacts {
  runnerApp: string;
  /** Pinned tree SHA-256 of the runner bundle. Default: `apollo-checksums.json` next to it, or APOLLO_IOS_RUNNER_SHA256. */
  runnerSha256?: string;
}

/** Share of the readiness budget the first attempt may use; the restart gets the rest. */
// Half: a cold restart costs about as much as the first start (dex verification, first read).
const FIRST_ATTEMPT_SHARE = 1 / 2;
/**
 * XCTest gives up on a runner it cannot put in the background 30 s after it began, which is about
 * when the runner first prints: a first attempt cut sooner never hears why.
 */
const HEARS_XCTEST_GIVE_UP_MS = 35_000;
/**
 * Longest wait for `simctl launch` to bring the runner up, which the readiness budget does not count.
 * A simulator that has just booted on a slow host takes long over it (9 to 230 s on shared CI Macs),
 * and the runner then answers within seconds, so stopping and relaunching it there only loses time.
 */
export const IOS_LAUNCH_TIMEOUT_MS = 300_000;
/** Ports tried when the one we picked turns out to serve another session's runner. */
const PORT_ATTEMPTS = 3;
/** How long a stop waits, past the start's own wait, for `simctl` to say it records. */
const RECORDER_READY_AT_STOP_MS = 20_000;
/** How long `simctl` has to write the video out after SIGINT: over 5 s was seen on a shared CI Mac. */
const RECORDER_STOP_GRACE_MS = 30_000;
/** The longest a stopRecording of this driver takes, once its start has settled: what a caller must wait. */
export const IOS_RECORDING_STOP_MAX_MS = RECORDER_READY_AT_STOP_MS + RECORDER_STOP_GRACE_MS + KILL_WAIT_MS;

export interface IosSimulatorDriverOptions extends Omit<BaseDriverOptions, 'rpc'> {
  rpc?: BaseDriverOptions['rpc'];
  simctl?: Simctl;
  spawn?: Spawner;
  ports?: PortAllocator;
  artifacts?: IosDriverArtifacts;
  readinessTimeoutMs?: number;
  readinessPollMs?: number;
  /** Default: IOS_LAUNCH_TIMEOUT_MS, or the readiness budget if that is longer. */
  launchTimeoutMs?: number;
  /** Consent and checksum rules for installing the runner. Default: from the environment. */
  helperInstall?: HelperInstallOptions;
}

export function resolveIosArtifacts(env: NodeJS.ProcessEnv = process.env): IosDriverArtifacts {
  const root = driverRoot(import.meta.url);
  // The npm package `apollo-run` ships the simulator runner in drivers/ios/; a checkout builds it into derived data.
  const shipped = join(root, 'drivers/ios/apollo-ios-test-Runner.app');
  const runnerApp = env['APOLLO_IOS_RUNNER_APP']
    ?? (existsSync(shipped) ? shipped : join(root, 'drivers/ios/.derived-data/Build/Products/Debug-iphonesimulator/apollo-ios-test-Runner.app'));
  return { runnerApp, runnerSha256: expectedChecksum(runnerApp, env['APOLLO_IOS_RUNNER_SHA256'], { key: 'ios-runner' }) };
}

export class IosSimulatorDriver extends GrpcDriverBase {
  /** The simulator uses the host's network. */
  readonly unsupportedActions: readonly DriverAction['type'][] = ['set_network'];
  private readonly simctl: Simctl;
  private readonly spawn: Spawner;
  private readonly ports: PortAllocator;
  private images: ImageStage | null = null;
  private readonly artifacts: IosDriverArtifacts;
  private readonly readinessTimeoutMs: number;
  private readonly readinessPollMs: number;
  private readonly helperInstall: Required<HelperInstallOptions>;
  private runner: ChildHandle | null = null;
  private runnerLog = new LineRing(20);
  /** What XCTest last printed it could not open. Kept apart from the log, which a new runner replaces. */
  private openFailure: { appId: string; said: string } | undefined;
  /** When the current runner was launched, and when it was first seen running. */
  private launch: { startedAt: number; upAt: number | null } = { startedAt: 0, upAt: null };
  private readonly launchTimeoutMs: number;
  private port = 0;
  private readonly recording = new RecordingSlot();
  private logs: CaptureProcess | null = null;

  constructor(opts: IosSimulatorDriverOptions) {
    if (opts.device.platform !== 'ios') throw new TypeError('IosSimulatorDriver needs an ios device');
    if (opts.device.kind === 'physical') throw new TypeError('real iOS devices are not supported yet (simulator only)');
    super({ ...opts, rpc: opts.rpc ?? new GrpcDriverClient() });
    this.simctl = opts.simctl ?? new Simctl();
    this.spawn = this.ownSpawner(opts.spawn ?? defaultSpawner);
    this.ports = opts.ports ?? sharedPortAllocator();
    this.artifacts = opts.artifacts ?? resolveIosArtifacts();
    this.readinessTimeoutMs = opts.readinessTimeoutMs ?? readinessTimeoutFromEnv();
    this.readinessPollMs = opts.readinessPollMs ?? 500;
    this.launchTimeoutMs = opts.launchTimeoutMs ?? Math.max(IOS_LAUNCH_TIMEOUT_MS, this.readinessTimeoutMs);
    const env = helperInstallFromEnv();
    this.helperInstall = { allowUnverified: opts.helperInstall?.allowUnverified ?? env.allowUnverified };
  }

  private get udid(): string { return this.device.id; }
  private runnerId = IOS_SIMULATOR_RUNNER_BUNDLE_ID;

  protected async setup(signal: AbortSignal): Promise<void> {
    if (!existsSync(this.artifacts.runnerApp)) {
      throw new DriverNotReadyError('install_failed', `iOS runner app not found: ${this.artifacts.runnerApp} (run scripts/build-drivers-ios.sh or set APOLLO_IOS_RUNNER_APP)`);
    }
    try {
      this.runnerId = simulatorRunnerId(this.artifacts.runnerApp);
      const installs = new InstallPolicy({ ownPackages: [this.runnerId] });
      await installHelper(installs, { packageId: this.runnerId, file: this.artifacts.runnerApp, sha256: this.artifacts.runnerSha256 },
        this.helperInstall.allowUnverified, async (f) => { await this.simctl.install(this.udid, f, signal); }, signal);
    } catch (e) {
      if (signal.aborted) throw e;
      throw new DriverNotReadyError('install_failed', e instanceof Error ? e.message : String(e), { cause: e });
    }
    this.cleanup.add('port', () => this.ports.release(this.udid));
    this.cleanup.add('runner', () => this.stopRunner({ strict: true }));
    this.cleanup.add('rpc', () => this.rpc.close());
    // A runner an older version left running is under the older id, which no launch here replaces.
    if (this.runnerId !== IOS_DRIVER_RUNNER_BUNDLE_ID) await this.simctl.terminate(this.udid, IOS_DRIVER_RUNNER_BUNDLE_ID, signal).catch(() => undefined);
    await this.startOnFreePort(signal);
  }

  /**
   * Start the runner on a free port. Simulators share the host's loopback, so another runner
   * process may have probed the same free port at the same moment. Its runner then answers on
   * that port and rejects our token: move to the next port.
   */
  private async startOnFreePort(signal: AbortSignal): Promise<void> {
    const tried = new Set<number>();
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      const port = await this.ports.allocate(this.udid, { exclude: tried });
      tried.add(port);
      this.port = port;
      this.assertAlive();
      this.rpc.connect('127.0.0.1', port, { token: this.sessionToken });
      try {
        await this.startAndAwaitReady(signal);
        return;
      } catch (e) {
        if (!(e instanceof DriverNotReadyError) || e.reason !== 'identity_mismatch' || attempt + 1 >= PORT_ATTEMPTS || signal.aborted) throw e;
        await this.stopRunner();
        await this.ports.release(this.udid);
      }
    }
  }

  /**
   * Launch the runner and wait for a real hierarchy read, with one restart on
   * failure. Both attempts share one readiness budget, which counts the time a
   * launched runner has had to answer, not the launches (`launchTimeoutMs` bounds
   * those), so this fails with a named cause. A system dialog that kept the
   * runner from starting is closed before the restart, and a launch that still
   * reached the old SpringBoard is made once more. Then the runner's
   * identity is checked and it is told the installed app ids.
   */
  private async startAndAwaitReady(signal: AbortSignal): Promise<void> {
    const started = this.clock.now();
    let attempts = 1;
    await this.simctl.terminate(this.udid, this.runnerId, signal).catch(() => undefined);
    signal.throwIfAborted();
    this.spawnRunner();
    try {
      const share = Math.ceil(this.readinessTimeoutMs * FIRST_ATTEMPT_SHARE);
      // A budget under the default is left in halves, so that the restart keeps its own.
      await this.awaitReady(signal, this.readinessTimeoutMs < DEFAULT_READINESS_TIMEOUT_MS ? share : Math.max(share, HEARS_XCTEST_GIVE_UP_MS));
    } catch (e) {
      if (!(e instanceof DriverNotReadyError) || e.reason === 'aborted' || e.reason === 'identity_mismatch' || signal.aborted) throw e;
      // A launch that never finished would only be waited for all over again.
      const { upAt } = this.launch;
      if (upAt === null && e.reason !== 'process_exited') throw e;
      const remaining = this.readinessTimeoutMs - (upAt === null ? 0 : this.clock.now() - upAt);
      if (remaining <= 0) throw e;
      const blocked = blockedByDialog(this.runnerLog.recent(20));
      // Said by this runner: the restart may be cut off before XCTest says it again.
      const hint = this.runnerExitHint();
      await this.stopRunner();
      signal.throwIfAborted();
      // If it cannot be closed, the restart is still worth a try: XCTest gets past some dialogs then.
      const restorePermissions = blocked
        ? await clearLeftoverDialog(this.simctl, this.udid, { signal, clock: this.clock }).catch(() => undefined) : undefined;
      attempts = 2;
      try {
        signal.throwIfAborted();
        const relaunched = this.clock.now();
        this.spawnRunner();
        await this.awaitReady(signal, remaining).catch(async (err: unknown) => {
          const left = remaining - (this.clock.now() - relaunched);
          if (!restorePermissions || left <= 0 || signal.aborted || !refusedByOldSpringBoard(this.runnerLog.recent(20))) throw err;
          await this.stopRunner();
          signal.throwIfAborted();
          attempts = 3;
          this.spawnRunner();
          await this.awaitReady(signal, left);
        });
      } catch (again) {
        if (!hint || !(again instanceof DriverNotReadyError) || again.reason === 'aborted' || again.message.includes(hint)) throw again;
        throw new DriverNotReadyError(again.reason, `${detailOf(again)}${hint}`, { cause: again });
      } finally {
        await restorePermissions?.();
      }
    }
    const { startedAt, upAt } = this.launch;
    this.readiness = { ms: this.clock.now() - started, attempts, ...(upAt === null ? {} : { launchMs: upAt - startedAt }) };
    await this.verifyDriverIdentity(signal);
    await this.syncAppIds(signal);
  }

  /** The runner needs the installed bundle ids to tell which app is in front; resent after every (re)start and launch. */
  private async syncAppIds(signal?: AbortSignal): Promise<void> {
    let ids: string[];
    try {
      ids = await this.simctl.listAppIds(this.udid, signal);
    } catch (e) {
      throw new DriverActionError('updateAppIds', `listing installed apps failed: ${(e as Error).message}`, { cause: e });
    }
    if (ids.length === 0) return;
    const res = await this.rpc.call('updateAppIds', { appIds: foregroundLookupOrder(ids) }, { signal, timeoutMs: 15_000 });
    if (!res.success) throw new DriverActionError('updateAppIds', res.message ?? 'driver reported failure');
  }

  /** Install the app under test after checking its metadata. */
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
    // A mend still ending an app or replacing the runner would hold up what follows.
    await this.mended(signal);
    this.assertAlive(); // released while waiting: nothing is installed then
    try {
      await this.simctl.install(this.udid, path, signal);
    } catch (e) {
      if (signal?.aborted) throw e;
      throw new DriverActionError('install_app', (e as Error).message, { cause: e });
    }
    // The runner tells apps apart by the installed ids; it must know the new one.
    await this.syncAppIds(signal);
    return { appId: meta.bundleId, version: meta.version, build: meta.build };
  }

  protected override launchError(e: unknown, appId: string, signal: AbortSignal | undefined): Promise<unknown> {
    return launchFailure(e, appId, {
      said: () => (this.openFailure?.appId === appId ? this.openFailure.said : undefined),
      installedApps: () => this.simctl.listAppIds(this.udid, signal),
      endApp: () => this.simctl.terminate(this.udid, appId),
      restartRunner: () => this.restartOnce(signal),
      abandoned: () => this.mendAfterAbandonedLaunch(() => this.simctl.terminate(this.udid, appId)),
    }, signal);
  }

  override async perform(action: DriverAction, signal?: AbortSignal): Promise<PerformResult | void> {
    if (action.type === 'launch_app') this.openFailure = undefined; // only what this launch prints
    const result = await super.perform(action, signal);
    // A launch can install or reveal apps the runner has not been told about.
    if (action.type === 'launch_app') await this.syncAppIds(signal);
    return result;
  }

  private async awaitReady(signal: AbortSignal, timeoutMs: number): Promise<void> {
    const child = this.runner;
    const launch = this.launch;
    try {
      await awaitDriverReady(this.rpc, {
        platform: 'ios', timeoutMs, budgetMs: this.readinessTimeoutMs, pollMs: this.readinessPollMs, signal,
        launch, launchTimeoutMs: this.launchTimeoutMs,
        now: () => this.clock.now(), sleep: (ms, s) => this.clock.sleep(ms, s),
        processExited: () => (child && child.hasExited()
          ? `XCTest runner exited (code ${String(child.exitCode())}): ${this.runnerLog.recent(5).join(' | ') || 'no output'}${this.runnerExitHint()}`
          : null),
      });
    } catch (e) {
      // A runner that is still up but never answered: say so, with what it printed, so a slow
      // launch can be told from a hung or crashed runner.
      if (e instanceof DriverNotReadyError && (e.reason === 'grpc_unreachable' || e.reason === 'hierarchy_unavailable')
        && child && !child.hasExited()) {
        throw new DriverNotReadyError(e.reason, `${detailOf(e)}; the XCTest runner is still running, its recent output: ${this.runnerLog.recent(5).join(' | ') || 'none'}`, { cause: e });
      }
      throw e;
    }
  }

  /**
   * XCTest could not put the runner in the background. A restart of the simulator closes what is left
   * open on it, a system dialog for one, and keeps its apps and data, so it comes first.
   */
  private runnerExitHint(): string {
    if (!blockedByDialog(this.runnerLog.recent(20))) return '';
    return `. Hint: shut the simulator down and boot it again (xcrun simctl shutdown ${this.udid}, then boot), as a system dialog left open can cause this; `
      + `if that does not help, erase it (xcrun simctl erase ${this.udid}, which deletes its apps and data) or use a new one`;
  }

  private spawnRunner(): void {
    this.assertAlive(); // never start a process once dispose began
    this.runnerLog = new LineRing(20, undefined, (line) => { this.openFailure = xctestOpenFailure(line) ?? this.openFailure; });
    // SIMCTL_CHILD_* reaches the runner without the prefix. The token is in the
    // environment, not the command line, so other users cannot read it from ps.
    const child = this.spawn('xcrun', ['simctl', 'launch', '--console', '--terminate-running-process', this.udid, this.runnerId], {
      env: { ...process.env, SIMCTL_CHILD_port: String(this.port), SIMCTL_CHILD_apolloToken: this.sessionToken },
    });
    // `simctl launch --console` prints nothing of its own until the runner exits, so the runner's
    // first output is the sign that it is running.
    const launch: { startedAt: number; upAt: number | null } = { startedAt: this.clock.now(), upAt: null };
    const up = (): void => { launch.upAt ??= this.clock.now(); };
    child.stdout?.once('data', up);
    child.stderr?.once('data', up);
    attachRing(child, this.runnerLog);
    this.launch = launch;
    this.runner = child;
  }

  /**
   * Stop the XCTest runner. `strict` (dispose): a failed `simctl terminate` (one that is not "not
   * running") is a DriverStopError, so a dispose with reset quarantines the device; otherwise
   * (a restart) it is ignored, as the next launch uses --terminate-running-process.
   */
  private async stopRunner(opts: { strict?: boolean } = {}): Promise<void> {
    const child = this.runner;
    this.runner = null;
    if (child) await this.endOwnProcess(child, 2_000);
    try {
      await this.simctl.terminate(this.udid, this.runnerId);
    } catch (e) {
      if (opts.strict) throw new DriverStopError(this.udid, `the XCTest runner did not stop: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
    }
  }

  protected async restartDriver(signal: AbortSignal): Promise<void> {
    await this.stopRunner();
    // The port is picked again: another process may have taken ours once the runner had gone.
    await this.ports.release(this.udid);
    await this.startOnFreePort(signal);
  }

  protected async performOnHost(action: DriverAction, signal?: AbortSignal): Promise<boolean> {
    const u = this.udid;
    switch (action.type) {
      case 'deep_link':
        assertDeepLink(action.url);
        await this.hostAction('deep_link', ['openurl', u, action.url], signal);
        return true;
      case 'set_location':
        assertCoordinates(action.lat, action.lon);
        // simctl cannot report a simulated location, so there is none to put back: it is cleared.
        await this.restoreAtDispose('location', async () => async (s) => { await this.simctl.checked(['location', u, 'clear'], { signal: s }); });
        await this.hostAction('set_location', ['location', u, 'set', `${action.lat},${action.lon}`], signal);
        return true;
      case 'set_appearance':
        await this.restoreAtDispose('appearance', () => this.readAppearance(signal), signal);
        await this.hostAction('set_appearance', ['ui', u, 'appearance', action.mode], signal);
        return true;
      case 'set_locale': {
        assertLocale(action.locale);
        await this.restoreAtDispose('language', () => this.readLanguage(signal), signal);
        await this.restoreLanguageOfApps((app) => this.simctl.terminate(u, app));
        const lang = action.locale.split(/[-_]/)[0]!;
        await this.hostAction('set_locale', ['spawn', u, 'defaults', 'write', '-g', 'AppleLanguages', '-array', action.locale.replace('_', '-'), lang], signal);
        await this.hostAction('set_locale', ['spawn', u, 'defaults', 'write', '-g', 'AppleLocale', '-string', action.locale.replace('-', '_')], signal);
        // The driver also passes -AppleLanguages/-AppleLocale to apps it launches next.
        return false;
      }
      case 'rotate':
        // The runner keeps the value from before, over a restart too (SessionState.swift): it is always asked.
        await this.restoreByDriver('orientation', async (s) => { await this.write('setOrientation', { orientation: 'ORIENTATION_UNSPECIFIED' }, s); });
        return false;
      case 'set_permissions':
        await this.applyPermissions(action.appId, action.permissions, signal);
        return true;
      case 'kill_app':
        assertAppId(action.appId);
        try { await this.simctl.terminate(u, action.appId, signal); } catch (e) { throw new DriverActionError('kill_app', (e as Error).message, { cause: e }); }
        return true;
      case 'biometric':
        await this.biometric(action.result, signal);
        return true;
      case 'inject_image': {
        if (action.to === 'camera') throw new DriverActionError('inject_image', 'the iOS simulator has no camera: use to: gallery and pick the image in the app');
        if (action.to !== 'gallery') throw new DriverActionError('inject_image', `unknown target ${JSON.stringify(action.to)}: camera or gallery`);
        this.assertAlive();
        if (!this.images) {
          const images = new ImageStage();
          this.images = images;
          this.cleanup.add('images', () => { images.dispose(); this.images = null; });
        }
        const image = this.images.stage('inject_image', action.path);
        await this.hostAction('inject_image', ['addmedia', u, image.path], signal);
        return true;
      }
      case 'send_push': {
        assertAppId(action.appId);
        assertPushContent(action);
        if (action.androidAction !== undefined) throw new DriverActionError('send_push', 'android_action applies to Android only');
        try {
          await this.simctl.checked(['push', u, action.appId, '-'], { signal, input: apnsPayload(action) });
        } catch (e) {
          throw new DriverActionError('send_push', (e as Error).message, { cause: e });
        }
        return true;
      }
      case 'launch_app':
        assertAppId(action.appId);
        if (action.clearState) await this.clearAppData(action.appId, signal);
        if (action.permissions) await this.applyPermissions(action.appId, action.permissions, signal);
        return false; // the driver launches through XCUIApplication and verifies it reached the foreground
      default:
        return false;
    }
  }

  /**
   * Face ID / Touch ID on the simulator through BiometricKit's Darwin notifications (what Xcode's
   * Features > Face ID menu posts), sent with `simctl spawn <udid> notifyutil`. A match or non-match
   * is posted for both Face ID (pearl) and Touch ID (fingerTouch): the simulator listens for its own.
   */
  private async biometric(result: BiometricResult, signal?: AbortSignal): Promise<void> {
    const notify = (args: string[]) => this.hostAction('biometric', ['spawn', this.udid, 'notifyutil', ...args], signal);
    if (result === 'enroll') {
      await this.restoreAtDispose('biometric enrollment', async () => {
        if (await this.biometricEnrolled(signal)) return async () => {};
        return async (s) => {
          await this.simctl.checked(['spawn', this.udid, 'notifyutil', '-s', 'com.apple.BiometricKit.enrollmentChanged', '0'], { signal: s });
          await this.simctl.checked(['spawn', this.udid, 'notifyutil', '-p', 'com.apple.BiometricKit.enrollmentChanged'], { signal: s });
        };
      }, signal);
      await notify(['-s', 'com.apple.BiometricKit.enrollmentChanged', '1']);
      await notify(['-p', 'com.apple.BiometricKit.enrollmentChanged']);
      return;
    }
    // A match on a simulator without enrolled biometrics does nothing: check first, like Android.
    if (!(await this.biometricEnrolled(signal))) {
      throw new DriverActionError('biometric', 'no Face ID / Touch ID is enrolled on this simulator: run `device: { biometric: enroll }` first');
    }
    const outcome = result === 'match' ? 'match' : 'nomatch';
    for (const kind of ['pearl', 'fingerTouch']) await notify(['-p', `com.apple.BiometricKit_Sim.${kind}.${outcome}`]);
  }

  private async biometricEnrolled(signal?: AbortSignal): Promise<boolean> {
    const state = await this.simctl.run(['spawn', this.udid, 'notifyutil', '-g', 'com.apple.BiometricKit.enrollmentChanged'], { signal });
    if (state.code !== 0) throw new DriverActionError('biometric', `cannot read biometric enrollment: ${state.stderr.trim().slice(0, 200)}`);
    return /\s1\s*$/.test(state.stdout);
  }

  private async readAppearance(signal?: AbortSignal): Promise<Restore> {
    const before = (await this.simctl.checked(['ui', this.udid, 'appearance'], { signal })).trim();
    if (before !== 'light' && before !== 'dark') throw new Error(`simctl reports the appearance as ${JSON.stringify(before)}`);
    return async (s) => { await this.simctl.checked(['ui', this.udid, 'appearance', before], { signal: s }); };
  }

  /** The simulator's preferred languages and locale, either of which may not be set at all. */
  private async readLanguage(signal?: AbortSignal): Promise<Restore> {
    const read = async (key: string): Promise<string | undefined> => {
      const r = await this.simctl.run(['spawn', this.udid, 'defaults', 'read', '-g', key], { signal });
      if (r.code === 0) return r.stdout.trim();
      if (/does not exist/.test(r.stderr)) return undefined;
      throw new Error(`defaults read ${key} failed: ${r.stderr.trim().slice(0, 200)}`);
    };
    const list = await read('AppleLanguages');
    const languages = list === undefined ? undefined : parseDefaultsArray(list);
    const locale = await read('AppleLocale');
    return async (s) => {
      const defaults = ['spawn', this.udid, 'defaults'];
      await this.simctl.checked([...defaults, ...(languages ? ['write', '-g', 'AppleLanguages', '-array', ...languages] : ['delete', '-g', 'AppleLanguages'])], { signal: s });
      await this.simctl.checked([...defaults, ...(locale !== undefined ? ['write', '-g', 'AppleLocale', '-string', locale] : ['delete', '-g', 'AppleLocale'])], { signal: s });
    };
  }

  /**
   * Network capture on the simulator: trust the capture CA (`simctl keychain add-root-cert`). The
   * simulator shares the host's network, so no proxy is set on the device. The certificate stays
   * in the simulator's keychain after the run (pass a per-run CA, whose key is deleted with the run).
   */
  async attachProxy(opts: { port: number; caCertPath?: string }, signal?: AbortSignal): Promise<void> {
    this.assertAlive();
    if (opts.caCertPath === undefined) return;
    const cert = opts.caCertPath;
    if (!isAbsolute(cert) || cert.startsWith('-')) throw new TypeError(`CA certificate path must be absolute: ${JSON.stringify(cert)}`);
    const st = await stat(cert).catch(() => undefined);
    if (!st?.isFile()) throw new Error(`CA certificate not found: ${cert}`);
    if (st.size > 64 * 1024) throw new Error(`CA certificate is larger than 64 KB: ${cert}`);
    const pem = await readFile(cert, 'utf8');
    // mitmproxy's confdir also holds mitmproxy-ca.pem, the key and the certificate together.
    if (/PRIVATE KEY/.test(pem)) throw new Error(`refusing ${cert}: it holds a private key; pass the certificate (mitmproxy-ca-cert.pem)`);
    if (!pem.includes('-----BEGIN CERTIFICATE-----')) throw new Error(`not a PEM certificate: ${cert}`);
    await this.hostAction('attach_proxy', ['keychain', this.udid, 'add-root-cert', cert], signal);
  }

  async detachProxy(): Promise<void> {}

  private async hostAction(name: string, args: string[], signal?: AbortSignal): Promise<void> {
    try {
      await this.simctl.checked(args, { signal });
    } catch (e) {
      throw new DriverActionError(name, (e as Error).message, { cause: e });
    }
  }

  /** The app's data container, or AppDataError not_found (not installed). */
  private async dataContainer(bundleId: string, signal?: AbortSignal): Promise<string> {
    assertAppId(bundleId);
    signal?.throwIfAborted();
    try {
      return await this.simctl.appDataContainer(this.udid, bundleId, signal);
    } catch (e) {
      signal?.throwIfAborted();
      throw new AppDataError('not_found', `${bundleId} has no data container on ${this.udid} (is it installed?)`, { cause: e });
    }
  }

  /** A path of the app's data container on this Mac (see Driver.listAppData). */
  async listAppData(appId: string, path: string, signal?: AbortSignal): Promise<AppDataEntry[]> {
    return iosListAppData(await this.dataContainer(appId, signal), path);
  }

  async readAppData(appId: string, path: string, opts: { maxBytes: number; signal?: AbortSignal }): Promise<AppDataRead> {
    return iosReadAppData(await this.dataContainer(appId, opts.signal), path, opts.maxBytes);
  }

  /** Memory only (the app process's RSS); the simulator has no frame statistics. */
  async appPerf(appId: string, opts: { reset?: boolean; signal?: AbortSignal } = {}): Promise<AppPerf> {
    assertAppId(appId);
    const notes = ['frame statistics are not available on iOS'];
    const rss = await this.simctl.appRssKb(this.udid, appId, opts.signal).catch((e: unknown) => {
      if (opts.signal?.aborted) throw e;
      notes.push(`memory could not be read: ${(e as Error).message.split('\n')[0]}`);
      return undefined;
    });
    if (rss === null) notes.push(`${appId} is not running`);
    let footprintKb: number | null = null;
    if (rss) {
      footprintKb = await this.simctl.footprintKb(rss.pid, opts.signal).catch((e: unknown) => {
        if (opts.signal?.aborted) throw e;
        return null;
      });
      notes.push(footprintKb !== null
        ? 'memory: footprintKb is the physical footprint (vmmap, as Xcode shows it); rssKb is the resident size, which overstates it (shared pages count)'
        : 'memory is the app process\'s resident size (RSS), which overstates its own use (shared pages count); vmmap could not read its footprint');
    }
    return { frames: null, memory: rss ? { totalPssKb: null, rssKb: rss.rssKb, footprintKb } : null, notes };
  }

  /** Empty the app's data container (Documents, Library, tmp) without reinstalling it. */
  private async clearAppData(bundleId: string, signal?: AbortSignal): Promise<void> {
    await this.simctl.terminate(this.udid, bundleId, signal).catch(() => undefined);
    signal?.throwIfAborted();
    let container: string;
    try {
      container = await this.simctl.appDataContainer(this.udid, bundleId, signal);
    } catch (e) {
      throw new DriverActionError('launch_app', `clear state: ${(e as Error).message}`, { cause: e });
    }
    for (const entry of readdirSync(container)) {
      if (entry.startsWith('.com.apple')) continue;
      rmSync(join(container, entry), { recursive: true, force: true });
    }
  }

  private async applyPermissions(appId: string, perms: Record<string, PermissionState>, signal?: AbortSignal): Promise<void> {
    assertAppId(appId);
    // All names are checked first, so a list with one that iOS does not have changes nothing.
    const unknown = Object.keys(perms).filter((name) => !SIMCTL_PRIVACY[name]);
    if (unknown.length) {
      throw new DriverActionError('set_permissions', `permission ${unknown.join(', ')} cannot be set on the iOS simulator: use ${Object.keys(SIMCTL_PRIVACY).sort().join(', ')}`);
    }
    const errors: string[] = [];
    for (const [name, state] of Object.entries(perms)) {
      const service = SIMCTL_PRIVACY[name]!;
      // `reset` returns the service to "not determined", so the app prompts again.
      const verb = state === 'grant' ? 'grant' : state === 'unset' ? 'reset' : 'revoke';
      // simctl cannot report a permission: what the session set goes back to "not determined".
      await this.restoreAtDispose(`permission ${name} of ${appId}`, async () => async (s) => {
        await this.simctl.checked(['privacy', this.udid, 'reset', service, appId], { signal: s });
      });
      const r = await this.simctl.run(['privacy', this.udid, verb, service, appId], { signal });
      if (r.code !== 0) errors.push(`${name}: ${r.stderr.trim().slice(0, 200)}`);
      else if (service === 'photos' && verb === 'grant') {
        await this.simctl.completePhotosGrant(this.udid, appId, signal).catch((e: unknown) => {
          if (signal?.aborted) throw e;
          errors.push(`${name}: simctl reports it granted, but the app may still be asked (${(e as Error).message}): `
            + 'tap Allow Full Access in a step instead (--allow set-permissions)');
        });
      }
    }
    if (errors.length) throw new DriverActionError('set_permissions', errors.join('; '));
  }

  protected assertLaunchable(appId: string): void {
    assertAppId(appId);
  }

  /**
   * Reset after the runner stopped (appolo-gmd.2): terminate every app this session launched.
   * Terminating the app in front returns the simulator to the home screen; simctl has no Home key.
   */
  protected async resetDevice(apps: readonly string[], signal: AbortSignal): Promise<void> {
    for (const app of apps) {
      signal.throwIfAborted();
      assertAppId(app);
      await this.simctl.terminate(this.udid, app, signal);
    }
  }

  /**
   * The recorder is known before its start settles: a stopRecording while it starts waits for the
   * start, then stops it. A startRecording while a stop is still finishing waits for that stop
   * before it launches a new recorder (RecordingSlot), and launches none when another stop, dispose
   * or a signal came meanwhile. stopRecording throws when the recorder did not stop cleanly (see
   * ScreenRecording): the file may be cut short or unplayable.
   *
   * A clean stop is exit code 0 on SIGINT: `xcrun simctl io recordVideo` finishes its file and
   * exits 0 (the smoke test checks it on the macOS job). Another code drops the video with a
   * `recording` warning, never keeps a broken one.
   */
  async startRecording(path: string): Promise<void> {
    await this.recording.start(() => {
      this.assertAlive(); // never launch a recorder once dispose or a signal's cleanup began
      // It records only once it says so; signalled before that, it dies without writing its file,
      // and on a loaded machine that takes seconds, as writing it out after SIGINT does.
      return new ScreenRecording({ spawn: this.spawn, label: 'simctl recordVideo', cleanup: this.cleanup, file: 'xcrun', args: ['simctl', 'io', this.udid, 'recordVideo', '--codec=h264', '--force', path], readyText: 'Recording started', readyAtStopMs: RECORDER_READY_AT_STOP_MS, stopGraceMs: RECORDER_STOP_GRACE_MS });
    });
  }

  stopRecording(): Promise<RecordingStop> {
    return this.recording.stop();
  }

  async startLogCapture(path: string): Promise<void> {
    if (this.logs?.running) throw new DriverActionError('startLogCapture', 'log capture already running');
    const cap = new CaptureProcess(this.spawn, 'simulator log stream');
    this.cleanup.add('sim-log', () => cap.stop().then(() => undefined));
    await cap.start('xcrun', ['simctl', 'spawn', this.udid, 'log', 'stream', '--style', 'compact', '--level', 'info'], { pipeStdoutTo: path });
    this.logs = cap;
  }

  async stopLogCapture(): Promise<void> {
    if (!this.logs) return;
    this.logs = null;
    await this.cleanup.runOne('sim-log');
  }
}

/** The items of a `defaults read` array: `(\n    "en-US",\n    uk\n)`. */
export function parseDefaultsArray(text: string): string[] {
  const items = /^\(([^()]*)\)$/.exec(text.trim())?.[1]?.split(',').map((item) => item.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean);
  if (!items?.length || !items.every((item) => /^[A-Za-z0-9_-]+$/.test(item))) throw new Error(`not a list of languages: ${text.slice(0, 200)}`);
  return items;
}
