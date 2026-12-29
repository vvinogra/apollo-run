// Modified by apollo-run: AndroidDeviceSetup + AndroidDevice folded into one
// `Driver` adapter. Fixes: same port on both sides of the forward and the
// forward verified after creation, cleanup registered before each
// resource exists and run on success, failure and SIGINT,
// readiness only after a real hierarchy read with one instrumentation restart
// on a stale UiAutomation binding, polling instead of blind sleeps.
// Since review: forwards with --no-rebind and a per-session token checked by
// the driver, driver identity verified after readiness, one shared readiness
// deadline, helper installs need a pinned SHA-256, and every
// device command goes through the @apollo-run/security shell allowlist.
//
// Licensed under the Apache License, Version 2.0.
import { existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { driverRoot } from '../core/driver-root.js';
import {
  APOLLO_INSTRUMENTATION_CLASS, APOLLO_INSTRUMENTATION_RUNNER, AdbShellPolicy, InstallPolicy,
  EMULATOR_DELAY_PRESETS, EMULATOR_SPEED_PRESETS, androidMediaPath, assertDeepLink, assertPackageName, assertVirtualSceneImagePath,
  isEmulatorSerial, rerunningSignalled, type RunResult,
} from '@apollo-run/security';
import type { AppDataEntry, AppDataRead, AppPerf, BiometricResult, DriverAction, InstallAppOptions, InstalledApp, PermissionState, RecordingStop } from '../types.js';
import { androidAppPerf, androidListAppData, androidReadAppData } from './app-data.js';
import { validateAndroidApp } from './app-metadata.js';
import { AppMetadataError } from '../ios/app-metadata.js';
import { assertPushContent } from '../core/push.js';
import { ImageStage } from '../core/image.js';
import { DriverActionError, DriverNotReadyError, DriverStopError } from '../types.js';
import { GrpcDriverBase, RESET_LOCATION, toProtoArguments, toProtoPermissions, type BaseDriverOptions, type Restore } from '../core/base-driver.js';
import { GrpcDriverClient } from '../grpc/client.js';
import { CaptureProcess, RecordingSlot, ScreenRecording } from '../core/capture.js';
import { awaitDriverReady, readinessTimeoutFromEnv } from '../core/readiness.js';
import { PortAllocator, sharedPortAllocator } from '../core/ports.js';
import { defaultSpawner, LineRing, attachRing, type ChildHandle, type Spawner } from '../core/process.js';
import { assertCoordinates, assertLocale } from '../core/quote.js';
import { expectedChecksum, helperInstallFromEnv, installHelper, type HelperInstallOptions } from '../core/integrity.js';
import { Adb, ANDROID_DRIVER_PACKAGE, ANDROID_HELPER_PACKAGES, ANDROID_KEYCODES, ANDROID_PERMISSIONS, ANDROID_TEST_PACKAGE, type TaskActivity } from './adb.js';

export { ANDROID_DRIVER_PACKAGE, ANDROID_TEST_PACKAGE };

/** The emulator console reaches an emulator only by the serial it was started with. */
const needsEmulator = (what: string, serial: string): string =>
  `${what} an Android emulator reached by its own emulator-NNNN serial; ${serial} is not one`;

/** Share of the readiness budget the first attempt may use; the restart gets the rest. */
// Half: a cold restart costs about as much as the first start (dex verification, first read).
const FIRST_ATTEMPT_SHARE = 1 / 2;
/** Ports tried for the adb forward before giving up. */
const FORWARD_ATTEMPTS = 5;
/** Ports tried when the instrumentation cannot bind its device port (something on the device holds it). */
const DEVICE_PORT_ATTEMPTS = 3;
/** The instrumentation's gRPC server could not bind the device port. */
const DEVICE_PORT_TAKEN = /EADDRINUSE|BindException|Address already in use|IoBridge\.bind/i;

/** An error from startAndAwaitReady that a different port may fix. */
class DevicePortTakenError extends DriverNotReadyError {}
/** A fully qualified Android permission, passed through as is. */
const ANDROID_PERMISSION_NAME = /^android\.permission\.[A-Z][A-Z0-9_]*$/;
/** Keys after which Android may drop input that is still going on 500 ms later (see AppSwitchGuard.kt). */
const APP_SWITCH_KEYCODES: ReadonlySet<string> = new Set(['KEYCODE_HOME', 'KEYCODE_APP_SWITCH']);
/** The 500 ms, plus the time a busy device takes to notice. */
const APP_SWITCH_CLEAR_MS = 600;

export interface AndroidDriverArtifacts {
  driverApk: string;
  testApk: string;
  /** Pinned SHA-256 of each APK. Default: `apollo-checksums.json` next to the APK, or APOLLO_ANDROID_*_SHA256. */
  driverSha256?: string;
  testSha256?: string;
}

export interface AndroidDriverOptions extends Omit<BaseDriverOptions, 'rpc'> {
  rpc?: BaseDriverOptions['rpc'];
  adb?: Adb;
  spawn?: Spawner;
  ports?: PortAllocator;
  artifacts?: AndroidDriverArtifacts;
  readinessTimeoutMs?: number;
  readinessPollMs?: number;
  /** Consent and checksum rules for installing the driver APKs. Default: from the environment. */
  helperInstall?: HelperInstallOptions;
  /** Lock device commands to this app from the start (see `setLockedPackage`). */
  lockedPackage?: string;
  /** The locked app's own deep-link schemes (besides http/https). */
  allowedSchemes?: readonly string[];
}

export function resolveAndroidArtifacts(env: NodeJS.ProcessEnv = process.env): AndroidDriverArtifacts {
  const here = dirname(fileURLToPath(import.meta.url));
  // The npm package `apollo-run` ships the APKs in drivers/android/, next to dist/ (bin.js and its chunks).
  const packaged = resolve(here, '../drivers/android');
  const shipped = existsSync(join(packaged, 'app-debug.apk'));
  const out = join(driverRoot(import.meta.url), 'drivers/android/app/build/outputs/apk');
  const driverApk = env['APOLLO_ANDROID_DRIVER_APK'] ?? (shipped ? join(packaged, 'app-debug.apk') : join(out, 'debug/app-debug.apk'));
  const testApk = env['APOLLO_ANDROID_TEST_APK'] ?? (shipped ? join(packaged, 'app-debug-androidTest.apk') : join(out, 'androidTest/debug/app-debug-androidTest.apk'));
  return {
    driverApk,
    testApk,
    driverSha256: expectedChecksum(driverApk, env['APOLLO_ANDROID_DRIVER_SHA256'], { key: 'android-driver' }),
    testSha256: expectedChecksum(testApk, env['APOLLO_ANDROID_TEST_SHA256'], { key: 'android-test' }),
  };
}

/** The cleanup entry that puts the rotation back again after the instrumentation's. */
const ROTATION_ONCE_STOPPED = 'rotation, once the driver stopped';

export class AndroidDriver extends GrpcDriverBase {
  /**
   * Fingerprint simulation is an emulator console command. Over a network serial (`adb connect`,
   * wireless debugging) there is no network switch to offer: going offline would cut the connection.
   */
  readonly unsupportedActions: readonly DriverAction['type'][];
  private readonly baseAdb: Adb;
  private adb: Adb;
  private readonly spawn: Spawner;
  private readonly ports: PortAllocator;
  private readonly artifacts: AndroidDriverArtifacts;
  private readonly readinessTimeoutMs: number;
  private readonly readinessPollMs: number;
  private readonly helperInstall: Required<HelperInstallOptions>;
  private instrumentation: ChildHandle | null = null;
  /** Set by the first rotation: puts the rotation settings back again and checks them. */
  private rotationOnceStopped?: (signal: AbortSignal) => Promise<void>;
  private instrumentationLog = new LineRing(80);
  private port = 0;
  /** The local port whose forward this driver created (or may have, if aborted mid-command). */
  private forwardedPort: number | null = null;
  private readonly recording = new RecordingSlot();
  /** The file of the latest recording, for stopRecording to look for. */
  private recordingPath: string | null = null;
  private logs: CaptureProcess | null = null;
  /** The capture proxy cleared by `set_network offline`, restored by `online`. */
  private parkedProxy: string | null = null;
  private network: { offline: boolean; speed?: string; delay?: string } = { offline: false };
  private dropNetworkCleanup: (() => void) | null = null;
  private networkOp: Promise<void> = Promise.resolve();
  private images: ImageStage | null = null;
  private proxyPort: number | null = null;
  /** A `set_location` went to the driver: its release takes the mock provider away. */
  private locationMocked = false;
  private dropProxyCleanup: (() => void) | null = null;
  /** Ports of this computer forwarded to the device for the capture proxy (`forwardToDevice`). */
  private readonly captureForwards = new Set<number>();
  /** `Driver.remoteAdbServer`. */
  readonly remoteAdbServer?: boolean;
  /** `Driver.forwardToDevice`; absent with an adb server on another host, where the forward would open. */
  readonly forwardToDevice?: (devicePort: number) => Promise<number>;

  constructor(opts: AndroidDriverOptions) {
    if (opts.device.platform !== 'android') throw new TypeError('AndroidDriver needs an android device');
    super({ ...opts, rpc: opts.rpc ?? new GrpcDriverClient() });
    this.unsupportedActions = [
      ...(isWirelessAdbSerial(opts.device.id) ? ['set_network' as const] : []),
      ...(isEmulatorSerial(opts.device.id) ? [] : ['biometric' as const]),
    ];
    this.baseAdb = opts.adb ?? new Adb();
    this.adb = this.baseAdb;
    if (this.baseAdb.remoteServer) this.remoteAdbServer = true;
    else this.forwardToDevice = (devicePort) => this.forwardForProxy(devicePort);
    this.spawn = this.ownSpawner(opts.spawn ?? defaultSpawner);
    this.ports = opts.ports ?? sharedPortAllocator();
    this.artifacts = opts.artifacts ?? resolveAndroidArtifacts();
    this.readinessTimeoutMs = opts.readinessTimeoutMs ?? readinessTimeoutFromEnv();
    this.readinessPollMs = opts.readinessPollMs ?? 500;
    this.helperInstall = { ...helperInstallFromEnv(), ...stripUndefined(opts.helperInstall ?? {}) };
    if (opts.lockedPackage !== undefined || opts.allowedSchemes !== undefined) this.setLockedPackage(opts.lockedPackage, { allowedSchemes: opts.allowedSchemes });
  }

  private get serial(): string { return this.device.id; }

  /** `<app> <permission>` pairs whose state from before this session is already kept. */
  private readonly keptPermissions = new Set<string>();

  /** The app every device command is locked to, if any. */
  get lockedPackage(): string | undefined { return this.adb.policy.lockedPackage; }

  /**
   * Keep device commands inside one app for the rest of this lease:
   * adb shell commands on other packages and deep links that are not
   * pinned to it are refused. `undefined` lifts the lock.
   */
  setLockedPackage(appId: string | undefined, opts: { allowedSchemes?: readonly string[] } = {}): void {
    const policy = new AdbShellPolicy({ helperPackages: ANDROID_HELPER_PACKAGES, lockedPackage: appId, allowedSchemes: opts.allowedSchemes });
    this.adb = this.baseAdb.withPolicy(policy);
  }

  /**
   * Install the app under test after checking the APK against this device (API level, ABIs,
   * preview codename, package name, split APKs): a file that does not fit is refused before
   * `adb install` runs. A locked lease only installs its own app.
   */
  async installApp(path: string, opts: InstallAppOptions = {}): Promise<InstalledApp> {
    const signal = this.withLease(opts.signal);
    this.assertAlive();
    const s = this.serial;
    // A property the device does not report is not guessed: that check is skipped (or, for a
    // preview build, the refusal says the codename is unknown).
    const prop = (key: string): Promise<string | undefined> => this.adb.getprop(s, key, signal ? { signal } : undefined).then((v) => v || undefined, () => undefined);
    const [sdk, abilist, codename] = await Promise.all([prop('ro.build.version.sdk'), prop('ro.product.cpu.abilist'), prop('ro.build.version.codename')]);
    signal?.throwIfAborted();
    const apiLevel = sdk !== undefined && /^\d+$/.test(sdk) ? Number.parseInt(sdk, 10) : undefined;
    let meta;
    try {
      meta = validateAndroidApp(path, {
        platform: this.device.platform,
        ...(apiLevel !== undefined ? { apiLevel } : {}),
        ...(abilist ? { abis: abilist.split(',').map((a) => a.trim()).filter(Boolean) } : {}),
        ...(codename ? { codename } : {}),
      }, opts.expectedAppId !== undefined ? { expectedPackage: opts.expectedAppId } : {});
    } catch (e) {
      if (e instanceof AppMetadataError) throw new DriverActionError('install_app', e.message, { cause: e });
      throw e;
    }
    this.assertInsideLock('install_app', meta.packageName);
    this.assertAlive();
    try {
      await this.adb.installApp(s, resolve(path), { testOnly: meta.testOnly }, signal);
    } catch (e) {
      if (signal?.aborted) throw e;
      throw new DriverActionError('install_app', (e as Error).message, { cause: e });
    }
    return {
      appId: meta.packageName,
      ...(meta.versionName !== undefined ? { version: meta.versionName } : {}),
      ...(meta.versionCode !== undefined ? { build: String(meta.versionCode) } : {}),
    };
  }

  private assertInsideLock(action: string, appId: string): void {
    const locked = this.lockedPackage;
    if (locked && appId !== locked) throw new DriverActionError(action, `${appId} is outside the locked app ${locked}`);
  }

  protected async setup(signal: AbortSignal): Promise<void> {
    for (const apk of [this.artifacts.driverApk, this.artifacts.testApk]) {
      if (!existsSync(apk)) throw new DriverNotReadyError('install_failed', `driver APK not found: ${apk} (run scripts/build-drivers-android.sh or set APOLLO_ANDROID_DRIVER_APK/APOLLO_ANDROID_TEST_APK)`);
    }
    await this.stopStaleDriver(5_000, signal);
    const installs = new InstallPolicy({ ownPackages: ANDROID_HELPER_PACKAGES });
    try {
      for (const [packageId, file, sha256] of [
        [ANDROID_DRIVER_PACKAGE, this.artifacts.driverApk, this.artifacts.driverSha256],
        [ANDROID_TEST_PACKAGE, this.artifacts.testApk, this.artifacts.testSha256],
      ] as const) {
        await installHelper(installs, { packageId, file, sha256 }, this.helperInstall.allowUnverified,
          (f) => this.adb.installHelperApk(this.serial, packageId, f, signal), signal);
      }
    } catch (e) {
      if (signal.aborted) throw e;
      throw new DriverNotReadyError('install_failed', e instanceof Error ? e.message : String(e), { cause: e });
    }
    this.cleanup.add('port', () => this.ports.release(this.serial));
    // Registered before any forward exists, so an abort mid-command still removes it.
    this.cleanup.add('adb-forward', async () => {
      const port = this.forwardedPort;
      this.forwardedPort = null;
      if (port !== null) await this.adb.removeForward(this.serial, port);
    });
    // The driver's UiAutomation puts back the rotation it found as it goes, which can undo the restore
    // made while it lived. Added before the instrumentation's entry, so it runs after that one.
    this.cleanup.add(ROTATION_ONCE_STOPPED, async () => {
      if (!this.leaseSignal?.aborted) await this.rotationOnceStopped?.(AbortSignal.timeout(10_000));
    });
    // Not confirmed gone (still running, or adb could not tell): a dispose with reset quarantines the device.
    this.cleanup.add('instrumentation', async () => {
      let gone: boolean;
      try {
        gone = await this.stopInstrumentation(5_000);
      } catch (e) {
        throw new DriverStopError(this.serial, `could not confirm the instrumentation stopped: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
      }
      if (!gone) throw new DriverStopError(this.serial, `the instrumentation (${ANDROID_DRIVER_PACKAGE}) was still running after 5000 ms`);
    });
    this.cleanup.add('rpc', () => this.rpc.close());
    await this.startOnFreePort(signal, false);
  }

  /**
   * Start the instrumentation and wait for it. The port is free on the host, but something on the
   * device may still hold it (an earlier driver's socket, another app): the instrumentation then
   * exits on bind, and this moves to another port, up to DEVICE_PORT_ATTEMPTS ports in all.
   * `keepPort` starts on the port already forwarded (a restart) instead of forwarding a new one.
   */
  private async startOnFreePort(signal: AbortSignal, keepPort: boolean): Promise<void> {
    const tried = new Set<number>();
    for (let attempt = 0; ; attempt++) {
      // Reuse the port only while it is still this driver's forward and allocation: an earlier
      // restart that moved port and then failed may have given it up.
      let reuse = keepPort && attempt === 0 && this.forwardedPort === this.port && this.ports.get(this.serial) === this.port;
      // An adb server that restarted has dropped the forward, and the port may since have gone to another
      // session: theirs is not to be used, or removed at dispose. A list that cannot be read says nothing.
      if (reuse) {
        const held = await this.adb.listForwards(this.serial, signal).catch(() => undefined);
        if (held && !held.some((f) => f.local === `tcp:${this.port}`)) {
          this.forwardedPort = null;
          reuse = false;
        }
      }
      if (!reuse) this.port = await this.forwardFreePort(signal, tried);
      tried.add(this.port);
      this.assertAlive();
      this.rpc.connect('127.0.0.1', this.port, { token: this.sessionToken });
      try {
        await this.startAndAwaitReady(signal);
        return;
      } catch (e) {
        if (!(e instanceof DevicePortTakenError) || attempt + 1 >= DEVICE_PORT_ATTEMPTS || signal.aborted) throw await this.whereThePortIs(e, signal);
        // A live old host would race the next start for UiAutomation.
        if (!(await this.stopInstrumentation(5_000, signal))) throw e;
        const port = this.forwardedPort;
        if (port !== null) {
          // Not removed: it stays this driver's forward, and the adb-forward cleanup removes it at dispose.
          const removed = await this.adb.removeForward(this.serial, port).then(() => true, () => false);
          if (!removed) throw e;
          this.forwardedPort = null;
        }
        await this.ports.release(this.serial);
      }
    }
  }

  /**
   * Allocate a port and forward it with `--no-rebind`. Another runner process
   * may have probed the same free port at the same moment; adb then refuses
   * our forward instead of moving theirs to this device, and we try the next
   * port. The forward is also checked in `adb forward --list`.
   */
  private async forwardFreePort(signal: AbortSignal, exclude: ReadonlySet<number> = new Set()): Promise<number> {
    const tried = new Set<number>(exclude);
    let lastError: unknown;
    for (let attempt = 0; attempt < FORWARD_ATTEMPTS; attempt++) {
      signal.throwIfAborted();
      const port = await this.ports.allocate(this.serial, { exclude: tried });
      tried.add(port);
      this.forwardedPort = port;
      try {
        await this.adb.forward(this.serial, port, port, signal, { noRebind: true });
      } catch (e) {
        if (signal.aborted) throw e; // unknown whether adb created it: the disposer removes it
        this.forwardedPort = null; // refused: the forward (if any) is not ours
        await this.ports.release(this.serial);
        lastError = e;
        continue;
      }
      const forwards = await this.adb.listForwards(this.serial, signal);
      if (!forwards.some((f) => f.local === `tcp:${port}` && f.remote === `tcp:${port}`)) {
        throw new DriverNotReadyError('grpc_unreachable', `adb forward tcp:${port} -> tcp:${port} is not in 'adb forward --list'`);
      }
      return port;
    }
    throw new DriverNotReadyError('grpc_unreachable', `no free port for adb forward after ${FORWARD_ATTEMPTS} attempts: ${lastError instanceof Error ? lastError.message : String(lastError)}`, { cause: lastError });
  }

  /** How to name adb's server when it counts as on another computer. */
  private get elsewhere(): string {
    return `adb's server counts as on another computer${this.adb.remoteHost ? ` (${this.adb.remoteHost})` : ''}`;
  }

  /**
   * A driver nothing answers for, with its forwarded port on another computer: say so. What to do
   * comes first: progress lines and summary.md show only the start of a message.
   */
  private async whereThePortIs(e: unknown, signal?: AbortSignal): Promise<unknown> {
    if (!(e instanceof DriverNotReadyError) || e.reason !== 'grpc_unreachable') return e;
    let why: string;
    if (this.adb.remoteServer) {
      why = `run apollo-run where the adb server runs, as it counts as on another computer${this.adb.remoteHost ? ` (${this.adb.remoteHost})` : ''}. If it is one, \`adb forward\` opened the driver's port (${this.port}) there, and apollo-run connects to 127.0.0.1.`;
    } else if (await this.forwardOpenedElsewhere(signal)) {
      why = `adb's server seems to be reached through a tunnel: run apollo-run where the adb server runs. It lists the forward of port ${this.port}, but nothing listens on it on this computer, so the server is reached from another computer, a container or a VM, and \`adb forward\` opens the driver's port over there.`;
    } else {
      return e;
    }
    return new DriverNotReadyError(e.reason, `${why} ${e.message.replace(/^driver not ready \(\w+\): /, '')}`, { cause: e });
  }

  /**
   * Whether a server that counts as local holds this driver's forward elsewhere: it lists the
   * forward, which makes a server on this computer listen here, yet nothing does.
   */
  private async forwardOpenedElsewhere(signal?: AbortSignal): Promise<boolean> {
    if (await this.ports.isListening(this.port)) return false;
    const held = await this.adb.listForwards(this.serial, signal).catch(() => []);
    return held.some((f) => f.local === `tcp:${this.port}`);
  }

  /**
   * Start the instrumentation and wait for a real hierarchy read, with one
   * restart (kill, force-stop, clear the test package, wait for the process to
   * go) on failure. Both attempts share one readiness deadline, so this fails
   * within `readinessTimeoutMs` with a named cause. Then checks the driver's
   * identity.
   */
  private async startAndAwaitReady(signal: AbortSignal): Promise<void> {
    const started = this.clock.now();
    const deadline = started + this.readinessTimeoutMs;
    let attempts = 1;
    this.spawnInstrumentation();
    try {
      await this.awaitReady(signal, Math.ceil(this.readinessTimeoutMs * FIRST_ATTEMPT_SHARE));
    } catch (e) {
      if (!(e instanceof DriverNotReadyError) || e instanceof DevicePortTakenError || e.reason === 'aborted' || e.reason === 'identity_mismatch' || signal.aborted) throw e;
      const left = deadline - this.clock.now();
      if (left <= 0) throw e;
      const gone = await this.stopInstrumentation(left, AbortSignal.any([signal, this.clock.timeout(left)]));
      if (!gone) throw e; // a live old host still holds the stale binding; a second start would race it
      signal.throwIfAborted();
      const remaining = deadline - this.clock.now();
      if (remaining <= 0) throw e;
      attempts = 2;
      this.spawnInstrumentation();
      await this.awaitReady(signal, remaining);
    }
    this.readiness = { ms: this.clock.now() - started, attempts };
    await this.verifyDriverIdentity(signal);
  }

  private awaitReady(signal: AbortSignal, timeoutMs: number): Promise<void> {
    return this.awaitReadyInner(signal, timeoutMs).catch((e: unknown) => {
      // The whole log, not the message's last lines: the bind error sits above JUnit's failure tail.
      if (e instanceof DriverNotReadyError && e.reason === 'process_exited' && DEVICE_PORT_TAKEN.test(this.instrumentationLog.recent().join('\n'))) {
        throw new DevicePortTakenError('process_exited', e.message, { cause: e });
      }
      throw e;
    });
  }

  private awaitReadyInner(signal: AbortSignal, timeoutMs: number): Promise<void> {
    const child = this.instrumentation;
    return awaitDriverReady(this.rpc, {
      platform: 'android',
      timeoutMs,
      budgetMs: this.readinessTimeoutMs,
      pollMs: this.readinessPollMs,
      signal,
      now: () => this.clock.now(),
      sleep: (ms, s) => this.clock.sleep(ms, s),
      processExited: () => (child && child.hasExited()
        ? `instrumentation exited (code ${String(child.exitCode())}): ${this.instrumentationLog.recent(5).join(' | ') || 'no output'}`
        : null),
    });
  }

  private spawnInstrumentation(): void {
    const args = this.adb.shellSpawnArgs(this.serial, [
      'am', 'instrument', '-w',
      '-e', 'port', String(this.port),
      '-e', 'token', this.sessionToken,
      '-e', 'deviceId', this.serial,
      '-e', 'class', APOLLO_INSTRUMENTATION_CLASS, APOLLO_INSTRUMENTATION_RUNNER,
    ]);
    this.assertAlive(); // never start a process once dispose began
    this.instrumentationLog = new LineRing(80);
    const child = this.spawn(this.adb.path, args, { env: this.adb.env });
    attachRing(child, this.instrumentationLog);
    this.instrumentation = child;
  }

  /** Stop the instrumentation host and wait (at most `capMs`) until its process is really gone. */
  private async stopInstrumentation(capMs: number, signal?: AbortSignal): Promise<boolean> {
    const child = this.instrumentation;
    this.instrumentation = null;
    if (child) await this.endOwnProcess(child, Math.min(2_000, Math.max(100, capMs / 2)));
    return this.stopStaleDriver(capMs, signal);
  }

  private async stopStaleDriver(capMs: number, signal?: AbortSignal): Promise<boolean> {
    await this.adb.forceStop(this.serial, ANDROID_TEST_PACKAGE, signal).catch(() => undefined);
    await this.adb.forceStop(this.serial, ANDROID_DRIVER_PACKAGE, signal).catch(() => undefined);
    // Clearing the test package drops an AccessibilityManager binding held by its UID (stale UiAutomation).
    await this.adb.clearData(this.serial, ANDROID_TEST_PACKAGE, signal).catch(() => undefined);
    // The instrumentation runs in the target package's process (app.apollo.android), not in the test package's.
    return this.adb.waitForProcessGone(this.serial, ANDROID_DRIVER_PACKAGE, Math.min(5_000, capMs), 250, signal, this.clock);
  }

  protected override putsBack(name: string): boolean {
    // The proxy and the radios are settings of the device too. The late rotation step has nothing to
    // put back unless the session rotated.
    return super.putsBack(name) || name === 'network' || name === 'network-proxy' || (name === ROTATION_ONCE_STOPPED && !!this.rotationOnceStopped);
  }

  /**
   * `am instrument -w` holds the UiAutomation the driver acts through: once it has exited, or the
   * device says that connection is dead, the driver still answers and can change nothing.
   */
  protected override lostTheDevice(failure?: unknown): boolean {
    // The second message is the driver's own, for a read-back that came back empty.
    return this.instrumentation?.hasExited() === true || /Dead(System|Object)Exception|could not read the permissions of /.test(failure instanceof Error ? failure.message : '');
  }

  protected async restartDriver(signal: AbortSignal): Promise<void> {
    // A live old host would race the new one for UiAutomation.
    if (!(await this.stopInstrumentation(5_000, signal))) {
      throw new DriverStopError(this.serial, `the instrumentation (${ANDROID_DRIVER_PACKAGE}) was still running after 5000 ms`);
    }
    await this.startOnFreePort(signal, true);
  }

  private async allowMockLocation(signal?: AbortSignal): Promise<RunResult> {
    return this.adb.shell(this.serial, ['appops', 'set', ANDROID_DRIVER_PACKAGE, 'android:mock_location', 'allow'], { signal });
  }

  /** Why the driver may not mock locations, or undefined when it may. */
  private async mockLocationRefusal(signal?: AbortSignal): Promise<string | undefined> {
    const r = await this.adb.shell(this.serial, ['appops', 'get', ANDROID_DRIVER_PACKAGE, 'android:mock_location'], { signal });
    // A uid-wide mode, when there is one, overrides the package's: also a stored `default`.
    const uid = /^\s*Uid mode: MOCK_LOCATION: (\w+)/m.exec(r.stdout)?.[1];
    if (uid !== undefined) {
      return uid === 'allow' ? undefined : `a uid-wide app-op overrides it (Uid mode: ${uid}; clear it with \`adb shell appops reset ${ANDROID_DRIVER_PACKAGE}\`)`;
    }
    return /^\s*MOCK_LOCATION: allow\b/m.test(r.stdout) ? undefined : '`appops get` still does not report allow';
  }

  /**
   * Android ignores the mock calls of an app whose mock location app-op is `ignore` or `default`
   * without an error, so the app-op is read back before each location is set.
   */
  private async assertMockLocationAllowed(signal?: AbortSignal): Promise<void> {
    if ((await this.mockLocationRefusal(signal)) === undefined) return;
    const set = await this.allowMockLocation(signal);
    const refusal = await this.mockLocationRefusal(signal);
    if (refusal === undefined) return;
    const why = (set.stderr || set.stdout).trim().slice(0, 500) || refusal;
    throw new DriverActionError('set_location', `the driver could not be allowed to mock locations: ${why} (on some phones, also turn on "USB debugging (Security settings)" in Developer options)`);
  }

  /**
   * The mock location from before the session: the driver takes its mock provider away, then the
   * app-op goes back to what it was. In that order, as Android ignores the removal without it.
   */
  private async readMockLocation(signal?: AbortSignal): Promise<Restore> {
    const mode = async (adb: Adb, sig?: AbortSignal): Promise<string> => {
      const out = await adb.shellChecked(this.serial, ['appops', 'get', ANDROID_DRIVER_PACKAGE, 'android:mock_location'], { signal: sig });
      // No entry for the package ("No operations.", or only a uid-wide mode): it is in the op's own
      // default, deny, which is not the mode `default`. Android also drops an entry set back to it.
      return /^\s*MOCK_LOCATION: (allow|deny|ignore|default|foreground)\b/m.exec(out)?.[1] ?? 'deny';
    };
    const before = await mode(this.adb, signal);
    return async (s) => {
      try {
        if (!this.locationMocked) return;
        if (!this.hasCapability(RESET_LOCATION)) throw new Error('left mocked: the installed on-device driver cannot reset a mocked location (rebuild it)');
        await this.assertMockLocationAllowed(s);
        await this.write('setLocation', { latitude: 0, longitude: 0, reset: true }, s);
      } finally {
        // Written only when it changed: a phone that refuses `appops set` has nothing to put back.
        // A read that fails does not say it is unchanged, so then it is written too.
        if (await mode(this.baseAdb, s).catch(() => undefined) !== before) await this.baseAdb.shellChecked(this.serial, ['appops', 'set', ANDROID_DRIVER_PACKAGE, 'android:mock_location', before], { signal: s });
      }
    };
  }

  /**
   * `pm clear` removes the app's tasks, and Android then kills every process the package has
   * ("remove task"): once their screens are gone, or 1 s later. It also returns while a force-stop
   * of its own may still be queued. Either would take what is launched next, so wait for both.
   */
  private async clearAppState(appId: string, signal?: AbortSignal): Promise<void> {
    const s = this.serial;
    // User 0 is the one `pm clear` clears.
    const ofApp = (a: TaskActivity): boolean => a.user === 0 && a.pkg === appId;
    const tasks = new Set((await this.adb.taskActivities(s, signal))?.filter(ofApp).map((a) => a.task));
    // Its own screens first: one that loses its process while it closes leaves the 1 s timer running.
    await this.adb.forceStop(s, appId, signal);
    await this.adb.waitForActivitiesGone(s, ofApp, undefined, undefined, signal, this.clock);
    const stops = await this.adb.forceStopLines(s, appId, signal);
    await this.adb.clearData(s, appId, signal);
    // The queued force-stop removes a screen started before it, even of an app that was closed.
    if (stops && await this.adb.waitForClearForceStop(s, appId, stops, undefined, undefined, signal, this.clock)) {
      // Its line is written as it starts. This one needs the same lock, so returns once it is done.
      await this.adb.forceStop(s, appId, signal);
    }
    // Its task can hold another app's screen (a permission dialog, a picker), which only this closes.
    if (tasks.size > 0) await this.adb.waitForActivitiesGone(s, (a) => tasks.has(a.task), undefined, undefined, signal, this.clock);
  }

  protected async performOnHost(action: DriverAction, signal?: AbortSignal): Promise<boolean> {
    const s = this.serial;
    switch (action.type) {
      case 'deep_link': {
        assertDeepLink(action.url);
        // Under a lock the intent is pinned to the locked app (the policy enforces it).
        const locked = this.lockedPackage;
        const r = await this.adb.shell(s, ['am', 'start', '-W', '-a', 'android.intent.action.VIEW', '-d', action.url, ...(locked ? ['-p', locked] : [])], { signal });
        if (r.code !== 0 || /Error:|Exception/.test(r.stdout + r.stderr)) throw new DriverActionError('deep_link', (r.stdout + r.stderr).trim().slice(0, 500));
        return true;
      }
      case 'press_key': {
        const code = ANDROID_KEYCODES[action.key.toLowerCase().replace(/[\s-]/g, '_')];
        if (!code) throw new DriverActionError('press_key', `key not supported on Android: ${action.key}`);
        await this.adb.shellChecked(s, ['input', 'keyevent', code], { signal });
        // The on-device driver does not see this key, so it cannot keep the next gesture clear of it.
        if (APP_SWITCH_KEYCODES.has(code)) await this.clock.sleep(APP_SWITCH_CLEAR_MS, signal);
        return true;
      }
      case 'set_appearance':
        await this.restoreAtDispose('appearance', () => this.readNightMode(signal), signal);
        await this.adb.shellChecked(s, ['cmd', 'uimode', 'night', action.mode === 'dark' ? 'yes' : 'no'], { signal });
        return true;
      case 'set_location':
        assertCoordinates(action.lat, action.lon);
        await this.restoreAtDispose('mock location', () => this.readMockLocation(signal), signal, true);
        await this.assertMockLocationAllowed(signal);
        this.locationMocked = true;
        this.restoresNeedDriver = true; // it is the driver that takes the mock provider away
        return false; // the driver mocks the GPS provider
      case 'set_locale':
        assertLocale(action.locale);
        await this.restoreAtDispose('system locales', () => this.readLocales(signal), signal, true);
        return false; // the driver changes the configuration through UiAutomation's shell identity
      case 'rotate':
        await this.restoreAtDispose('rotation', () => this.readRotation(signal), signal);
        return false;
      case 'set_permissions':
        await this.applyPermissions(action.appId, action.permissions, signal);
        return true;
      case 'kill_app':
        assertPackageName(action.appId);
        await this.adb.forceStop(s, action.appId, signal);
        return true;
      case 'biometric':
        await this.biometric(action.result, signal);
        return true;
      case 'send_push':
        await this.sendPush(action, signal);
        return true;
      case 'set_network':
        await this.setNetwork(action, signal);
        return true;
      case 'inject_image':
        await this.injectImage(action, signal);
        return true;
      case 'launch_app':
        assertPackageName(action.appId);
        this.assertInsideLock('launch_app', action.appId);
        if (action.clearState) {
          try {
            await this.clearAppState(action.appId, signal);
          } catch (e) { throw new DriverActionError('launch_app', `clear state: ${(e as Error).message}`, { cause: e }); }
        } else {
          // Launch means a new process: the launch intent alone clears the app's screens but brings
          // back a running process with everything it holds in memory. (Clearing the data stops it too.)
          await this.adb.forceStop(s, action.appId, signal);
        }
        if (action.permissions) await this.applyPermissions(action.appId, action.permissions, signal);
        await this.write('launchApp', {
          appUpload: { packageName: action.appId }, allowAllPermissions: false,
          arguments: toProtoArguments(action.args),
          permissions: {}, shouldUninstallBeforeLaunch: false,
        }, signal, 60_000);
        // Report launch failures honestly: the app must actually be in front.
        await this.write('checkAppInForeground', { packageName: action.appId, timeoutSeconds: 10 }, signal, 20_000);
        return true;
      default:
        return false;
    }
  }

  /**
   * Fingerprint on the emulator through its console: `finger touch 1` (the enrolled finger) for a
   * match, `finger touch 10` (never enrolled by the docs' setup) for a non-match, then, after a
   * short hold (newer HALs sample the finger state), `finger remove`. A touch with no finger
   * enrolled for the current user does nothing on the device, so that is checked first.
   */
  private async biometric(result: BiometricResult, signal?: AbortSignal): Promise<void> {
    const s = this.serial;
    if (!isEmulatorSerial(s)) throw new DriverActionError('biometric', needsEmulator('fingerprint simulation needs', s));
    const r = await this.adb.shell(s, ['dumpsys', 'fingerprint'], { signal, timeoutMs: 15_000 });
    const out = r.stdout + r.stderr;
    if (r.code !== 0 || /Can't find service|service not found/i.test(out)) {
      throw new DriverActionError('biometric', `this emulator has no fingerprint sensor (dumpsys fingerprint: ${out.trim().slice(0, 200) || `exit ${r.code}`})`);
    }
    const user = await this.adb.shell(s, ['am', 'get-current-user'], { signal, timeoutMs: 15_000 });
    const userId = user.code === 0 && /^\d+$/.test(user.stdout.trim()) ? Number(user.stdout.trim()) : 0;
    if (!fingerprintEnrolled(out, userId)) throw new DriverActionError('biometric', ANDROID_ENROLL_HINT);
    if (result === 'enroll') return; // finger 1 is enrolled already
    try {
      await this.adb.emu(s, ['finger', 'touch', result === 'match' ? '1' : '10'], { signal });
      try {
        await this.clock.sleep(FINGER_HOLD_MS, signal);
      } finally {
        // Lift the finger even when aborted mid-hold, so the sensor is not left pressed.
        await this.adb.emu(s, ['finger', 'remove']);
      }
    } catch (e) {
      throw new DriverActionError('biometric', (e as Error).message, { cause: e });
    }
  }

  /**
   * `camera`: `adb emu virtualscene-image wall <path>` (emulator only; the emulator reads the path
   * on the adb server's host, so a remote adb server is refused). `gallery`: push the image to
   * `/sdcard/Pictures/apollo/` under a content-hash name and have the media provider scan it.
   */
  private async injectImage(a: Extract<DriverAction, { type: 'inject_image' }>, signal?: AbortSignal): Promise<void> {
    const s = this.serial;
    if (a.to !== 'camera' && a.to !== 'gallery') throw new DriverActionError('inject_image', `unknown target ${JSON.stringify(a.to)}: camera or gallery`);
    if (a.to === 'camera') {
      if (!isEmulatorSerial(s)) throw new DriverActionError('inject_image', `${needsEmulator('camera injection needs', s)} (use to: gallery)`);
      if (this.adb.remoteServer) throw new DriverActionError('inject_image', 'camera injection needs a local adb server: the emulator reads the image path on its own host');
    }
    const image = this.stageImage(a.path);
    try {
      if (a.to === 'camera') {
        const shown = assertVirtualSceneImagePath(image.path);
        // With no path the console puts the default image back (not one set before this session).
        await this.restoreAtDispose('virtual scene camera image', async () => async (sig) => { await this.baseAdb.emu(s, ['virtualscene-image', 'wall'], { signal: sig }); });
        await this.adb.emu(s, ['virtualscene-image', 'wall', shown], { signal });
        return;
      }
      // Registered before the push, so a push that fails half way is cleaned up too.
      await this.restoreAtDispose(`gallery image ${image.name}`, async () => (sig) => this.removeFromGallery(image.name, sig));
      const dest = await this.adb.pushMedia(s, image.path, image.name, signal);
      const sdk = Number.parseInt(await this.adb.getprop(s, 'ro.build.version.sdk', { signal }), 10);
      if (Number.isFinite(sdk) && sdk < 29) {
        await this.adb.shellChecked(s, ['am', 'broadcast', '-a', 'android.intent.action.MEDIA_SCANNER_SCAN_FILE', '-d', `file://${dest}`, '-p', 'com.android.providers.media'], { signal });
      } else {
        const scan = await this.adb.shell(s, ['content', 'call', '--uri', 'content://media', '--method', 'scan_volume', '--arg', 'external_primary'], { signal });
        if (scan.code !== 0 || /Exception|Error/.test(scan.stdout + scan.stderr)) {
          throw new Error(`media scan failed (${scan.code}): ${(scan.stderr || scan.stdout).trim().slice(0, 300)}`);
        }
      }
      // Neither the scan call nor the broadcast reports the result: wait until the provider lists it.
      const deadline = this.clock.now() + GALLERY_INDEX_TIMEOUT_MS;
      for (;;) {
        const q = await this.adb.shell(s, ['content', 'query', '--uri', 'content://media/external/images/media', '--projection', '_display_name', '--where', `_display_name='${image.name}'`], { signal });
        if (q.code === 0 && q.stdout.includes(`_display_name=${image.name}`)) return;
        if (this.clock.now() >= deadline) throw new Error(`${image.name} was pushed but the media provider did not index it within ${GALLERY_INDEX_TIMEOUT_MS / 1000} s`);
        await this.clock.sleep(250, signal);
      }
    } catch (e) {
      if (signal?.aborted) throw e;
      throw new DriverActionError('inject_image', (e as Error).message, { cause: e });
    }
  }

  /** Take an image this session pushed out of the gallery again, so later tests do not see it. */
  private async removeFromGallery(name: string, signal: AbortSignal): Promise<void> {
    // The library entry first (it takes the file with it), then the file, for one never indexed.
    try {
      const r = await this.baseAdb.shell(this.serial, ['content', 'delete', '--uri', 'content://media/external/images/media', '--where', `_display_name='${name}'`], { signal });
      // `content` reports a refusal of the provider on stderr or stdout, also with exit code 0.
      const said = `${r.stderr}\n${r.stdout}`.trim();
      if (r.code !== 0 || /Exception|Error/.test(said)) throw new Error(`the media provider refused to delete ${name}: ${said.slice(0, 300)}`);
    } finally {
      await this.baseAdb.shellChecked(this.serial, ['rm', '-f', androidMediaPath(name)], { signal });
    }
  }

  /** A private, checked copy of the image (see ImageStage); the directory goes with the driver. */
  private stageImage(file: string): { path: string; name: string } {
    this.assertAlive();
    if (!this.images) {
      const images = new ImageStage();
      this.images = images;
      this.cleanup.add('images', () => { images.dispose(); this.images = null; });
    }
    return this.images.stage('inject_image', file);
  }


  /**
   * Offline: a loopback capture proxy (reached over `adb reverse`, which survives the radios going
   * down) is cleared so the app really is offline, then `svc wifi disable` and `svc data disable`.
   * Online restores the proxy first, so no request slips past capture, then the radios. Speed and
   * delay presets go to the emulator console. Going offline is refused over a network connection,
   * where it would cut this very connection. A cleanup entry undoes every change when the driver is
   * disposed, so the next lease never inherits an offline device.
   */
  private async setNetwork(a: Extract<DriverAction, { type: 'set_network' }>, signal?: AbortSignal): Promise<void> {
    const s = this.serial;
    if (a.mode === undefined && a.speed === undefined && a.delay === undefined) throw new DriverActionError('set_network', 'nothing to change: give mode, speed or delay');
    if (a.speed !== undefined && !(EMULATOR_SPEED_PRESETS as readonly string[]).includes(a.speed)) throw new DriverActionError('set_network', `unknown speed preset ${JSON.stringify(a.speed)}`);
    if (a.delay !== undefined && !(EMULATOR_DELAY_PRESETS as readonly string[]).includes(a.delay)) throw new DriverActionError('set_network', `unknown delay preset ${JSON.stringify(a.delay)}`);
    if ((a.speed !== undefined || a.delay !== undefined) && !isEmulatorSerial(s)) {
      throw new DriverActionError('set_network', needsEmulator('speed and delay presets need', s));
    }
    if (a.mode === 'offline' && isWirelessAdbSerial(s)) {
      const instead = this.device.kind === 'emulator' ? '; use the emulator\'s own emulator-NNNN serial' : '';
      throw new DriverActionError('set_network', `${s} is reached over the network (adb connect or wireless debugging): turning the network off would disconnect it${instead}`);
    }
    // Dispose aborts the lifetime first: an in-flight change then rolls itself back, and the
    // cleanup entry waits for it before undoing anything, so the two never interleave.
    let aborted = (): boolean => false;
    try {
      await this.inNetworkChain(signal, (sig) => { aborted = () => sig.aborted; return this.applyNetwork(a, sig); });
    } catch (e) {
      // A lost lease or a dispose stays a not-ready error, never the app's fault.
      if (aborted() || signal?.aborted || e instanceof DriverNotReadyError) throw e;
      throw new DriverActionError('set_network', (e as Error).message, { cause: e });
    }
  }

  private async applyNetwork(a: Extract<DriverAction, { type: 'set_network' }>, signal: AbortSignal): Promise<void> {
    const s = this.serial;
    if (a.mode === 'offline') {
      this.trackNetwork({ offline: true });
      try {
        await this.goOffline(signal);
      } catch (e) {
        // goOffline rolled the radios back: the device is online (its cleanup entry stays, harmlessly).
        this.network.offline = false;
        throw e;
      }
    } else if (a.mode === 'online') {
      await this.goOnline({ signal });
      this.trackNetwork({ offline: false });
    }
    if (a.speed !== undefined) {
      this.trackNetwork({ speed: a.speed });
      await this.adb.emu(s, ['network', 'speed', a.speed], { signal });
    }
    if (a.delay !== undefined) {
      this.trackNetwork({ delay: a.delay });
      await this.adb.emu(s, ['network', 'delay', a.delay], { signal });
    }
  }

  /**
   * Network capture (see `Driver.attachProxy`). Runs in turn with set_network (one chain), on the
   * caller's signal and the driver's lifetime, so dispose or SIGINT stops it and its cleanup waits
   * for it. A loopback `http_proxy` already on the device (or parked by offline) whose matching
   * `adb reverse` exists is a leftover of a crashed run: both are cleared first. A failed attach
   * puts everything back.
   *
   * `opts.caCertPath` is not used: adb cannot install a certificate an app trusts (user
   * certificates need the app's network security config, system ones root). The capture therefore
   * passes TLS through undecrypted, or the app's HTTPS would fail while the proxy is set.
   */
  async attachProxy(opts: { port: number; caCertPath?: string }, signal?: AbortSignal): Promise<void> {
    const port = opts.port;
    if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new TypeError(`invalid proxy port: ${String(port)}`);
    await this.inNetworkChain(signal, async (sig) => {
      if (this.proxyPort !== null) throw new Error(`a capture proxy is already attached on port ${this.proxyPort}`);
      const s = this.serial;
      const current = (await this.adb.shellChecked(s, ['settings', 'get', 'global', 'http_proxy'], { signal: sig })).trim();
      const stale = /^127\.0\.0\.1:(\d+)$/.exec(this.parkedProxy ?? current);
      if (stale && Number(stale[1]) > 0 && Number(stale[1]) <= 65535 && await this.adb.hasReverse(s, Number(stale[1]), sig).catch(() => false)) {
        if (current !== ':0') await this.adb.shellChecked(s, ['settings', 'put', 'global', 'http_proxy', ':0'], { signal: sig });
        await this.adb.removeReverse(s, Number(stale[1]), sig);
        this.parkedProxy = null;
      }
      this.assertAlive();
      this.proxyPort = port;
      this.dropProxyCleanup = this.cleanup.add('network-proxy', async () => {
        this.dropProxyCleanup = null;
        // Dispose: wait for an attach or network change in flight (it stops on the lifetime signal).
        await this.networkOp;
        await this.resetProxy(port);
      });
      try {
        await this.adb.reverse(s, port, sig);
        // Offline: keep the device offline; going online puts the proxy in place.
        if (this.network.offline) {
          // Parked proxies come back only over `:0` (see restoreProxy), so make sure that is what the device holds.
          if ((await this.adb.shellChecked(s, ['settings', 'get', 'global', 'http_proxy'], { signal: sig })).trim() !== ':0') {
            await this.adb.shellChecked(s, ['settings', 'put', 'global', 'http_proxy', ':0'], { signal: sig });
          }
          this.parkedProxy = `127.0.0.1:${port}`;
        }
        else await this.adb.shellChecked(s, ['settings', 'put', 'global', 'http_proxy', `127.0.0.1:${port}`], { signal: sig });
      } catch (e) {
        // Dispose has started: its own entry resets the device and dispose waits for it.
        if (this.lifetime.signal.aborted) throw e;
        if (this.dropProxyCleanup) {
          this.dropProxyCleanup();
          this.dropProxyCleanup = null;
          await rerunningSignalled(() => this.resetProxy(port)).catch(() => undefined);
        }
        this.proxyPort = null;
        throw e;
      }
    });
  }

  async reversedPorts(signal?: AbortSignal): Promise<ReadonlyMap<number, number>> {
    const reverses = await this.adb.reverses(this.serial, signal);
    return new Map(reverses.map((r) => [r.device, r.host]));
  }

  /** In the network chain, so that no forward is made once the proxy's reset has removed them. */
  private async forwardForProxy(devicePort: number): Promise<number> {
    return this.inNetworkChain(undefined, async () => {
      if (this.proxyPort === null) throw new Error('no capture proxy is attached');
      const local = await this.adb.forwardAnyPort(this.serial, devicePort);
      this.captureForwards.add(local);
      return local;
    });
  }

  async detachProxy(): Promise<void> {
    await this.inNetworkChain(undefined, async () => {
      const port = this.proxyPort;
      if (port === null || !this.dropProxyCleanup) return;
      // The entry stays until the reset succeeds, so dispose retries a failed one.
      await rerunningSignalled(() => this.resetProxy(port));
      this.dropProxyCleanup?.();
      this.dropProxyCleanup = null;
    }, { whileShuttingDown: true });
  }

  /** `http_proxy :0`, the reverse and the proxy's forwards removed; a proxy parked by offline is dropped too. */
  private async resetProxy(port: number): Promise<void> {
    this.parkedProxy = null;
    const errors: unknown[] = [];
    await this.adb.shellChecked(this.serial, ['settings', 'put', 'global', 'http_proxy', ':0'], { timeoutMs: 10_000 }).catch((e) => errors.push(e));
    await this.adb.removeReverse(this.serial, port).catch((e) => errors.push(e));
    for (const local of [...this.captureForwards]) {
      // One left behind only keeps a port of this computer open to the device: the proxy is reset all the same.
      await this.adb.removeForward(this.serial, local).then(() => this.captureForwards.delete(local), () => undefined);
    }
    if (errors.length) throw errors[0];
    this.proxyPort = null;
  }

  /**
   * Run a network change after the previous one settles, on `signal` plus the driver's lifetime.
   * Every proxy and network change goes through here, so they never interleave.
   */
  private inNetworkChain<T>(signal: AbortSignal | undefined, fn: (sig: AbortSignal) => Promise<T>, opts: { whileShuttingDown?: boolean } = {}): Promise<T> {
    if (!opts.whileShuttingDown) this.assertAlive();
    const sig = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal;
    const op = this.networkOp.then(() => {
      if (!opts.whileShuttingDown) this.assertAlive();
      return fn(opts.whileShuttingDown ? (signal ?? new AbortController().signal) : sig);
    });
    this.networkOp = op.then(() => undefined, () => undefined);
    return op;
  }

  /** Park a loopback proxy, then turn the radios off; on any failure put back what was changed. */
  private async goOffline(signal?: AbortSignal): Promise<void> {
    const s = this.serial;
    const disabled: string[] = [];
    let parkedNow = false;
    try {
      if (this.parkedProxy === null) {
        const proxy = (await this.adb.shellChecked(s, ['settings', 'get', 'global', 'http_proxy'], { signal })).trim();
        if (/^127\.0\.0\.1:\d+$/.test(proxy)) {
          this.parkedProxy = proxy;
          parkedNow = true;
          await this.adb.shellChecked(s, ['settings', 'put', 'global', 'http_proxy', ':0'], { signal });
        }
      }
      for (const radio of ['wifi', 'data']) {
        disabled.push(radio);
        await this.adb.shellChecked(s, ['svc', radio, 'disable'], { signal });
      }
    } catch (e) {
      // Best effort and without the (possibly aborted) signal: leave the device as it was.
      for (const radio of disabled) await this.adb.shellChecked(s, ['svc', radio, 'enable'], { timeoutMs: 10_000 }).catch(() => undefined);
      if (parkedNow) await this.restoreProxy({ timeoutMs: 10_000 }).catch(() => undefined);
      throw e;
    }
  }

  /** Proxy first, so nothing bypasses capture while the radios come back. */
  private async goOnline(opts: { signal?: AbortSignal; timeoutMs?: number }): Promise<void> {
    await this.restoreProxy(opts);
    for (const radio of ['wifi', 'data']) await this.adb.shellChecked(this.serial, ['svc', radio, 'enable'], opts);
  }

  /** Put the parked proxy back only if nothing changed it since (capture may have stopped or moved). */
  private async restoreProxy(opts: { signal?: AbortSignal; timeoutMs?: number }): Promise<void> {
    const parked = this.parkedProxy;
    if (parked === null) return;
    const now = (await this.adb.shellChecked(this.serial, ['settings', 'get', 'global', 'http_proxy'], opts)).trim();
    // Only the value this driver wrote; anything else means capture moved or was removed.
    if (now === ':0') {
      await this.adb.shellChecked(this.serial, ['settings', 'put', 'global', 'http_proxy', parked], opts);
    }
    this.parkedProxy = null;
  }

  /**
   * Record a network change and keep one cleanup entry while anything differs from the default
   * (online, speed full, delay none). The entry is registered before the change is made.
   */
  private trackNetwork(change: { offline?: boolean; speed?: string; delay?: string }): void {
    Object.assign(this.network, change);
    const dirty = this.network.offline || this.parkedProxy !== null
      || (this.network.speed !== undefined && this.network.speed !== 'full')
      || (this.network.delay !== undefined && this.network.delay !== 'none');
    if (dirty && !this.dropNetworkCleanup) {
      this.dropNetworkCleanup = this.cleanup.add('network', async () => {
        this.dropNetworkCleanup = null;
        await this.networkOp;
        const opts = { timeoutMs: 10_000 };
        const errors: unknown[] = [];
        // Each step on its own: a failed proxy restore must not keep the radios off.
        await this.restoreProxy(opts).catch((e) => errors.push(e));
        this.parkedProxy = null;
        for (const radio of ['wifi', 'data']) await this.adb.shellChecked(this.serial, ['svc', radio, 'enable'], opts).catch((e) => errors.push(e));
        if (this.network.speed !== undefined && this.network.speed !== 'full') await this.adb.emu(this.serial, ['network', 'speed', 'full'], opts).catch((e) => errors.push(e));
        if (this.network.delay !== undefined && this.network.delay !== 'none') await this.adb.emu(this.serial, ['network', 'delay', 'none'], opts).catch((e) => errors.push(e));
        this.network = { offline: false };
        if (errors.length > 0) throw errors[0];
      });
    } else if (!dirty && this.dropNetworkCleanup) {
      this.dropNetworkCleanup();
      this.dropNetworkCleanup = null;
    }
  }

  /**
   * With `androidAction`: `am broadcast -p <app> -a <action> --es title .. --es body .. --es k v`
   * to the app's exported receiver (the policy keeps it inside the locked app). Without it: a
   * notification posted by the shell, `cmd notification post -t <title> apollo <body>`.
   */
  private async sendPush(p: Extract<DriverAction, { type: 'send_push' }>, signal?: AbortSignal): Promise<void> {
    assertPackageName(p.appId);
    this.assertInsideLock('send_push', p.appId);
    assertPushContent(p);
    let r;
    if (p.androidAction) {
      // `am broadcast` reports result=0 whether or not anything received it, and the system drops a
      // broadcast to a non-exported receiver at delivery: check for an exported receiver first.
      const q = await this.adb.shell(this.serial, ['cmd', 'package', 'query-receivers', '-a', p.androidAction, '-p', p.appId], { signal });
      const receivers = q.code === 0 ? receiverExports(q.stdout, p.appId) : [];
      if (!receivers.includes(true)) {
        throw new DriverActionError('send_push', receivers.length
          ? `${p.appId}'s receiver for ${p.androidAction} is not exported, so the shell cannot reach it: set android:exported="true" on the debug receiver`
          : `${p.appId} has no receiver for ${p.androidAction}: add an exported debug receiver for that action`);
      }
      const extras = Object.entries({ title: p.title, body: p.body, ...(p.data ?? {}) }).flatMap(([k, v]) => ['--es', k, v]);
      r = await this.adb.shell(this.serial, ['am', 'broadcast', '-p', p.appId, '-a', p.androidAction, ...extras], { signal });
    } else {
      if (p.data && Object.keys(p.data).length) {
        throw new DriverActionError('send_push', 'data needs android_action: a notification posted by the shell cannot carry data to the app');
      }
      if (p.title.startsWith('-') || p.body.startsWith('-')) {
        throw new DriverActionError('send_push', 'a shell-posted notification cannot start its title or body with "-" (cmd would read it as an option); use android_action');
      }
      r = await this.adb.shell(this.serial, ['cmd', 'notification', 'post', '-t', p.title, 'apollo', p.body], { signal });
    }
    // The `Broadcasting: Intent { act=... }` echo names the action, which may itself contain "Error".
    const out = (r.stdout + r.stderr).split('\n').filter((l) => !l.startsWith('Broadcasting:')).join('\n').trim();
    // `cmd notification post` needs API 29+; older releases print "Unknown command" and exit 0.
    if (r.code !== 0 || /\bException\b|^Error|Unknown command|^usage:/im.test(out)) throw new DriverActionError('send_push', out.slice(0, 500) || `exit ${r.code}`);
  }

  /**
   * Set runtime permissions through the driver's SetPermissions RPC (appolo-9al.9), which runs
   * `pm grant` / `pm revoke` / `pm clear-permission-flags` with the shell identity and then reads
   * the result back from `dumpsys package`, so a permission that did not change fails the action.
   * The host checks the app lock and expands portable names (`camera`, `location`) to Android
   * permissions; the app's undeclared permissions are skipped by the driver.
   */
  private async applyPermissions(appId: string, perms: Record<string, PermissionState>, signal?: AbortSignal): Promise<void> {
    assertPackageName(appId);
    this.assertInsideLock('set_permissions', appId);
    const errors: string[] = [];
    const expanded: Record<string, PermissionState> = {};
    for (const [name, state] of Object.entries(perms)) {
      const targets = ANDROID_PERMISSIONS[name] ?? (ANDROID_PERMISSION_NAME.test(name) ? [name] : undefined);
      if (!targets) {
        errors.push(`unknown permission ${name} on Android: use ${Object.keys(ANDROID_PERMISSIONS).sort().join(', ')}, or a full name such as android.permission.CAMERA`);
        continue;
      }
      for (const perm of targets) expanded[perm] = state;
    }
    if (errors.length) throw new DriverActionError('set_permissions', errors.join('; '));
    if (Object.keys(expanded).length === 0) return;
    await this.keepPermissions(appId, Object.keys(expanded), signal);
    await this.write('setPermissions', { packageName: appId, permissions: toProtoPermissions(expanded) }, signal, 30_000);
  }

  private async readNightMode(signal?: AbortSignal): Promise<Restore> {
    const out = await this.adb.shellChecked(this.serial, ['cmd', 'uimode', 'night'], { signal });
    const mode = /Night mode:\s*(yes|no|auto|custom_schedule|custom_bedtime|custom)\b/.exec(out)?.[1];
    if (!mode) throw new Error(`cmd uimode reports ${JSON.stringify(out.trim().slice(0, 100))}`);
    return async (s) => { await this.baseAdb.shellChecked(this.serial, ['cmd', 'uimode', 'night', mode], { signal: s }); };
  }

  /** Auto-rotate and the user's rotation; rotating through UiAutomation changes both. */
  private async readRotation(signal?: AbortSignal): Promise<Restore> {
    const before: [string, string][] = [];
    // Restored in this order: turning auto-rotate back on comes last.
    for (const key of ['user_rotation', 'accelerometer_rotation']) {
      const value = (await this.adb.shellChecked(this.serial, ['settings', 'get', 'system', key], { signal })).trim();
      if (value !== 'null' && !/^[0-3]$/.test(value)) throw new Error(`setting ${key} is ${JSON.stringify(value.slice(0, 100))}`);
      before.push([key, value]);
    }
    const restore = async (s: AbortSignal): Promise<void> => {
      for (const [key, value] of before) {
        await this.baseAdb.shellChecked(this.serial, value === 'null' ? ['settings', 'delete', 'system', key] : ['settings', 'put', 'system', key, value], { signal: s });
      }
    };
    this.rotationOnceStopped = async (s) => {
      await restore(s);
      // Read back auto-rotate, and the user's rotation where that is what holds the screen.
      const held = new Map(before).get('accelerometer_rotation') === '0';
      for (const [key, value] of before) {
        if (value === 'null' || (key === 'user_rotation' && !held)) continue;
        const now = (await this.baseAdb.shellChecked(this.serial, ['settings', 'get', 'system', key], { signal: s })).trim();
        if (now !== value) throw new Error(`left changed: ${key} is ${JSON.stringify(now.slice(0, 100))}, it was ${value}`);
      }
    };
    return restore;
  }

  /** The system's locale list. Put back through the driver: writing the setting alone changes nothing. */
  private async readLocales(signal?: AbortSignal): Promise<Restore> {
    const stored = async (adb: Adb, s?: AbortSignal): Promise<string> =>
      (await adb.shellChecked(this.serial, ['settings', 'get', 'system', 'system_locales'], { signal: s })).trim();
    const before = await stored(this.adb, signal);
    const locales = (before !== 'null' && before)
      || await this.adb.getprop(this.serial, 'persist.sys.locale', { signal })
      || await this.adb.getprop(this.serial, 'ro.product.locale', { signal });
    if (!locales) throw new Error('the device reports no locale');
    this.restoresNeedDriver = true; // it is the driver that sets the locale
    return async (s) => {
      // The change may have failed, or set what was there already: then nothing is written.
      if (await stored(this.baseAdb, s) === before) return;
      await this.write('setLocale', { locale: locales }, s);
    };
  }

  /** Before the first change of each permission of an app: its grant and whether the user chose it. */
  private async keepPermissions(appId: string, permissions: string[], signal?: AbortSignal): Promise<void> {
    const fresh = permissions.filter((p) => !this.keptPermissions.has(`${appId} ${p}`));
    if (fresh.length === 0) return;
    await this.restoreAtDispose(`permissions of ${appId} (${fresh.join(', ')})`, () => this.readPermissions(appId, fresh, signal), signal, true);
    for (const p of fresh) this.keptPermissions.add(`${appId} ${p}`);
  }

  private async readPermissions(appId: string, permissions: string[], signal?: AbortSignal): Promise<Restore> {
    // Read with the base policy: the lock guards what a test may do, and this only reads.
    const dump = await this.baseAdb.shellChecked(this.serial, ['dumpsys', 'package', appId], { signal });
    const now = runtimePermissions(dump);
    const before: Record<string, PermissionState> = {};
    let sdk: number | undefined;
    for (const permission of permissions) {
      const state = now.get(permission);
      if (!state) continue; // not requested by the app: the driver sets nothing
      if (state.granted) before[permission] = 'grant';
      else if (state.flags.includes('USER_SET') || state.flags.includes('USER_FIXED')) before[permission] = 'deny';
      else {
        sdk ??= Number(await this.baseAdb.getprop(this.serial, 'ro.build.version.sdk', { signal }));
        // Clearing the user's choice needs Android 11; older ones only revoke.
        before[permission] = sdk >= 30 ? 'unset' : 'deny';
      }
    }
    if (Object.keys(before).length > 0) this.restoresNeedDriver = true; // it is the driver that sets them
    return async (s) => {
      if (Object.keys(before).length === 0) return;
      await this.write('setPermissions', { packageName: appId, permissions: toProtoPermissions(before) }, s);
    };
  }

  protected assertLaunchable(appId: string): void {
    assertPackageName(appId);
    this.assertInsideLock('launch_app', appId);
  }

  /**
   * Reset after the driver stopped (appolo-gmd.2): force-stop every app this session launched and
   * press Home. Uses the base policy, not the app lock: the lock guards what a test may do, and a
   * reset only stops apps the session itself started.
   */
  protected async resetDevice(apps: readonly string[], signal: AbortSignal): Promise<void> {
    for (const app of apps) {
      assertPackageName(app);
      await this.baseAdb.forceStop(this.serial, app, signal);
    }
    await this.baseAdb.shellChecked(this.serial, ['input', 'keyevent', 'KEYCODE_HOME'], { timeoutMs: 15_000, signal });
  }

  /**
   * The recorder is known before its start settles: a stopRecording while it starts waits for the
   * start, then stops it. A startRecording while a stop is still finishing waits for that stop
   * before it launches a new recorder (RecordingSlot), and launches none when another stop, dispose
   * or a signal came meanwhile. stopRecording throws when the recorder did not stop cleanly (see
   * ScreenRecording): the file may be cut short or unplayable. With adb's server elsewhere, both
   * say so, and a stop also throws when there is no video (see whyNoVideo).
   */
  async startRecording(path: string): Promise<void> {
    let launched = false;
    try {
      await this.recording.start(() => {
        this.assertAlive(); // never launch a recorder once dispose or a signal's cleanup began
        this.recordingPath = path;
        launched = true;
        return new ScreenRecording({ spawn: this.spawn, label: 'scrcpy recording', cleanup: this.cleanup, file: 'scrcpy', args: ['--serial', this.serial, '--no-window', '--no-playback', '--no-control', '--no-audio', '--record', path, '--record-format', 'mp4'], env: this.adb.childEnv() });
      });
    } catch (e) {
      throw launched ? this.whyNoVideo('startRecording', e) : e;
    }
  }

  async stopRecording(): Promise<RecordingStop> {
    const path = this.recordingPath;
    this.recordingPath = null;
    let stop: RecordingStop;
    try {
      stop = await this.recording.stop();
    } catch (e) {
      throw this.whyNoVideo('stopRecording', e);
    }
    // Stopped before it gave up on a server elsewhere, scrcpy exits 0 having written nothing.
    if (this.adb.remoteServer && path !== null && stop.stopSentAt !== undefined && !statSync(path, { throwIfNoEntry: false })?.size) {
      throw this.whyNoVideo('stopRecording', new Error('scrcpy recording wrote no video'));
    }
    return stop;
  }

  /**
   * A recorder's error, with why a server elsewhere leaves no video: scrcpy listens here, and what
   * `adb reverse` gives the device ends on the server's computer. Not refused up front: the server
   * may only be named as if it were elsewhere.
   */
  private whyNoVideo(action: 'startRecording' | 'stopRecording', e: unknown): unknown {
    const said = (e instanceof Error ? e.message : String(e)).replace(/^\w+Recording failed: /, '');
    // A recorder that never ran (no scrcpy) has nothing to do with the server.
    if (!this.adb.remoteServer || /\bspawn \S+ (ENOENT|EACCES)\b/.test(said)) return e;
    return new DriverActionError(action, `${said}. ${this.elsewhere}: if it is one, scrcpy waits on this computer for the device, whose connection ends on that one, so no video can come back. Run apollo-run on that computer to record`, { cause: e });
  }

  async startLogCapture(path: string): Promise<void> {
    if (this.logs?.running) throw new DriverActionError('startLogCapture', 'log capture already running');
    const cap = new CaptureProcess(this.spawn, 'logcat');
    this.cleanup.add('logcat', () => cap.stop().then(() => undefined));
    await this.adb.run(this.serial, ['logcat', '-c'], { timeoutMs: 15_000 });
    await cap.start(this.adb.path, [...this.adb.prefix(this.serial), 'logcat', '-v', 'threadtime'], { pipeStdoutTo: path, env: this.adb.env });
    this.logs = cap;
  }

  async stopLogCapture(): Promise<void> {
    if (!this.logs) return;
    this.logs = null;
    await this.cleanup.runOne('logcat');
  }

  /** `pidof <appId>`: its process ids, empty when it is not running (pidof exits 1). */
  async appProcessIds(appId: string, signal?: AbortSignal): Promise<number[]> {
    const r = await this.adb.shell(this.serial, ['pidof', appId], { signal, timeoutMs: 10_000 });
    if (r.code !== 0) return [];
    return parsePidof(r.stdout);
  }

  /** `run-as <appId> ls -la <path>`: a debuggable build's own data (see Driver.listAppData). */
  listAppData(appId: string, path: string, signal?: AbortSignal): Promise<AppDataEntry[]> {
    return androidListAppData(this.adb, this.serial, appId, path, signal);
  }

  /** `run-as <appId> cat <path>` over `adb exec-out`, binary-safe, at most `maxBytes`. */
  readAppData(appId: string, path: string, opts: { maxBytes: number; signal?: AbortSignal }): Promise<AppDataRead> {
    return androidReadAppData(this.adb, this.spawn, this.serial, appId, path, opts.maxBytes, opts.signal);
  }

  /** `dumpsys gfxinfo` (after `gfxinfo reset` when asked) and `dumpsys meminfo` of `appId`. */
  appPerf(appId: string, opts: { reset?: boolean; signal?: AbortSignal } = {}): Promise<AppPerf> {
    return androidAppPerf(this.adb, this.serial, appId, opts);
  }
}

/** The process ids in `pidof` output (space-separated decimal ids); anything else is ignored. */
export function parsePidof(out: string): number[] {
  return out.trim().split(/\s+/).filter((t) => /^\d{1,9}$/.test(t)).map(Number);
}

/**
 * The `exported` flag of each of `appId`'s receivers in `cmd package query-receivers` output
 * (one ResolveInfo dump per receiver, starting "Receiver #n:" or "ResolveInfo"; its ActivityInfo
 * holds the component name and `exported=true|false`).
 */
export function receiverExports(out: string, appId: string): boolean[] {
  return out.split(/^(?=\s*(?:Receiver #\d+:|ResolveInfo\{))/m)
    // The dump names the app as `packageName=<app>` (ActivityInfo) and/or in `<app>/.Receiver`.
    .filter((block) => block.includes(`${appId}/`) || new RegExp(`\\bpackageName=${appId.replace(/\./g, '\\.')}\\s`).test(block))
    .map((block) => /\bexported=true\b/.test(block));
}

export const ANDROID_ENROLL_HINT = 'no fingerprint is enrolled on this emulator: set a screen lock PIN and enroll finger 1 '
  + '(Settings > Security > Fingerprint; touch the sensor with `adb -s <serial> emu finger touch 1` when asked), '
  + 'then save the AVD snapshot';

/** How long the simulated finger rests on the sensor before it is lifted. */
/** How long a pushed image may take to show up in the media provider after the scan. */
export const GALLERY_INDEX_TIMEOUT_MS = 5_000;

export const FINGER_HOLD_MS = 300;

/**
 * Whether `dumpsys fingerprint` shows a finger enrolled for `userId`. Android 9+ prints JSON stats
 * whose `prints` entries carry the user id as `"id"` and the enrolled count as `"count"` (Android
 * 14 adds keys such as `"sensorId"`; several sensors give several JSON documents). Older releases
 * without JSON stats are treated as enrolled only when they list a "Fingerprint{" entry.
 */
export function fingerprintEnrolled(dumpsys: string, userId = 0): boolean {
  const entries: { id?: unknown; count?: unknown }[] = [];
  for (const m of dumpsys.matchAll(/"prints"\s*:\s*\[([^\]]*)\]/g)) {
    for (const obj of m[1]!.matchAll(/\{[^{}]*\}/g)) {
      try { entries.push(JSON.parse(obj[0]) as { id?: unknown; count?: unknown }); } catch { /* not JSON: ignore */ }
    }
  }
  if (entries.length) return entries.some((e) => e.id === userId && typeof e.count === 'number' && e.count > 0);
  return /\bFingerprint\{/.test(dumpsys);
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/**
 * A serial reached over the network rather than USB: `host:port` from `adb connect`, or an
 * Android 11+ wireless-debugging serial found over mDNS (`adb-<id>-<rand>._adb-tls-connect._tcp`).
 */
export function isWirelessAdbSerial(serial: string): boolean {
  return /:\d+$/.test(serial) || /\._adb(-tls-connect)?\._tcp\.?$/.test(serial);
}

/** Runtime permissions as `dumpsys package` lists them: `NAME: granted=false, flags=[ USER_SET|USER_FIXED]`. */
export function runtimePermissions(dump: string): Map<string, { granted: boolean; flags: string[] }> {
  const out = new Map<string, { granted: boolean; flags: string[] }>();
  let runtime = false;
  for (const line of dump.split('\n')) {
    const text = line.trim();
    if (text.endsWith('permissions:')) { runtime = text === 'runtime permissions:'; continue; }
    const m = runtime ? /^([A-Za-z0-9_.]+): granted=(true|false)(?:, flags=\[\s*([^\]]*)\])?/.exec(text) : null;
    // The first user listed is the one `pm` changes by default.
    if (m && !out.has(m[1]!)) out.set(m[1]!, { granted: m[2] === 'true', flags: (m[3] ?? '').split('|').map((f) => f.trim()).filter(Boolean) });
  }
  return out;
}
