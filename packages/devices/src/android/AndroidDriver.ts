// Derived from finalrun-agent (https://github.com/final-run/finalrun-agent), Apache-2.0.
// Modified by appolo-run: AndroidDeviceSetup + AndroidDevice folded into one
// `Driver` adapter. Fixes: same port on both sides of the forward and the
// forward verified after creation (#14/#52), cleanup registered before each
// resource exists and run on success, failure and SIGINT (#76/#142/#155),
// readiness only after a real hierarchy read with one instrumentation restart
// on a stale UiAutomation binding (#86/#142), polling instead of blind sleeps.
//
// Copyright 2025 FinalRun authors. Licensed under the Apache License, Version 2.0.
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DriverAction } from '../types.js';
import { DriverActionError, DriverNotReadyError } from '../types.js';
import { GrpcDriverBase, type BaseDriverOptions } from '../core/base-driver.js';
import { GrpcDriverClient } from '../grpc/client.js';
import { CaptureProcess } from '../core/capture.js';
import { awaitDriverReady, DEFAULT_READINESS_TIMEOUT_MS } from '../core/readiness.js';
import { PortAllocator, sharedPortAllocator } from '../core/ports.js';
import { defaultSpawner, LineRing, attachRing, stopChild, type ChildHandle, type Spawner } from '../core/process.js';
import { assertAppId, assertLocale, assertUrl } from '../core/quote.js';
import { Adb, ANDROID_KEYCODES, ANDROID_PERMISSIONS } from './adb.js';

export const ANDROID_DRIVER_PACKAGE = 'app.appolo.android';
export const ANDROID_TEST_PACKAGE = 'app.appolo.android.test';
const INSTRUMENTATION_CLASS = 'app.appolo.android.AppoloDriverTest#testDriver';
const RUNNER = `${ANDROID_TEST_PACKAGE}/androidx.test.runner.AndroidJUnitRunner`;

export interface AndroidDriverArtifacts { driverApk: string; testApk: string }

export interface AndroidDriverOptions extends Omit<BaseDriverOptions, 'rpc'> {
  rpc?: BaseDriverOptions['rpc'];
  adb?: Adb;
  spawn?: Spawner;
  ports?: PortAllocator;
  artifacts?: AndroidDriverArtifacts;
  readinessTimeoutMs?: number;
  readinessPollMs?: number;
}

export function resolveAndroidArtifacts(env: NodeJS.ProcessEnv = process.env): AndroidDriverArtifacts {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
  const out = join(root, 'drivers/android/app/build/outputs/apk');
  return {
    driverApk: env['APPOLO_ANDROID_DRIVER_APK'] ?? join(out, 'debug/app-debug.apk'),
    testApk: env['APPOLO_ANDROID_TEST_APK'] ?? join(out, 'androidTest/debug/app-debug-androidTest.apk'),
  };
}

export class AndroidDriver extends GrpcDriverBase {
  private readonly adb: Adb;
  private readonly spawn: Spawner;
  private readonly ports: PortAllocator;
  private readonly artifacts: AndroidDriverArtifacts;
  private readonly readinessTimeoutMs: number;
  private readonly readinessPollMs: number;
  private instrumentation: ChildHandle | null = null;
  private instrumentationLog = new LineRing(20);
  private port = 0;
  private recorder: CaptureProcess | null = null;
  private logs: CaptureProcess | null = null;

  constructor(opts: AndroidDriverOptions) {
    if (opts.device.platform !== 'android') throw new TypeError('AndroidDriver needs an android device');
    super({ ...opts, rpc: opts.rpc ?? new GrpcDriverClient() });
    this.adb = opts.adb ?? new Adb();
    this.spawn = opts.spawn ?? defaultSpawner;
    this.ports = opts.ports ?? sharedPortAllocator();
    this.artifacts = opts.artifacts ?? resolveAndroidArtifacts();
    this.readinessTimeoutMs = opts.readinessTimeoutMs ?? DEFAULT_READINESS_TIMEOUT_MS;
    this.readinessPollMs = opts.readinessPollMs ?? 500;
  }

  private get serial(): string { return this.device.id; }

  protected async setup(signal: AbortSignal): Promise<void> {
    for (const apk of [this.artifacts.driverApk, this.artifacts.testApk]) {
      if (!existsSync(apk)) throw new DriverNotReadyError('install_failed', `driver APK not found: ${apk} (run scripts/build-drivers-android.sh or set APPOLO_ANDROID_DRIVER_APK/APPOLO_ANDROID_TEST_APK)`);
    }
    await this.stopStaleDriver();
    try {
      await this.adb.install(this.serial, this.artifacts.driverApk, signal);
      await this.adb.install(this.serial, this.artifacts.testApk, signal);
    } catch (e) {
      if (signal.aborted) throw e;
      throw new DriverNotReadyError('install_failed', e instanceof Error ? e.message : String(e), { cause: e });
    }
    // Mock locations for SetLocation; failure here only affects that action.
    await this.adb.shell(this.serial, ['appops', 'set', ANDROID_DRIVER_PACKAGE, 'android:mock_location', 'allow']);

    const port = await this.ports.allocate(this.serial);
    this.port = port;
    this.cleanup.add('port', () => this.ports.release(this.serial));
    // Registered before the forward exists, so an abort mid-command still removes it.
    this.cleanup.add('adb-forward', () => this.adb.removeForward(this.serial, port));
    signal.throwIfAborted();
    await this.adb.forward(this.serial, port, port, signal);
    const forwards = await this.adb.listForwards(this.serial);
    if (!forwards.some((f) => f.local === `tcp:${port}` && f.remote === `tcp:${port}`)) {
      throw new DriverNotReadyError('grpc_unreachable', `adb forward tcp:${port} -> tcp:${port} is not in 'adb forward --list'`);
    }
    this.cleanup.add('instrumentation', async () => { await this.stopInstrumentation(); });
    this.cleanup.add('rpc', () => this.rpc.close());
    this.rpc.connect('127.0.0.1', port);
    await this.startAndAwaitReady(signal);
  }

  /** One restart on readiness failure: kill, force-stop, clear the test package, wait for the process to go. */
  private async startAndAwaitReady(signal: AbortSignal): Promise<void> {
    this.spawnInstrumentation();
    try {
      await this.awaitReady(signal);
      return;
    } catch (e) {
      if (!(e instanceof DriverNotReadyError) || e.reason === 'aborted' || signal.aborted) throw e;
      const gone = await this.stopInstrumentation();
      if (!gone) throw e; // a live old host still holds the stale binding; a second start would race it
      signal.throwIfAborted();
      this.spawnInstrumentation();
      await this.awaitReady(signal);
    }
  }

  private awaitReady(signal: AbortSignal): Promise<void> {
    const child = this.instrumentation;
    return awaitDriverReady(this.rpc, {
      platform: 'android',
      timeoutMs: this.readinessTimeoutMs,
      pollMs: this.readinessPollMs,
      signal,
      processExited: () => (child && child.hasExited()
        ? `instrumentation exited (code ${String(child.exitCode())}): ${this.instrumentationLog.recent(5).join(' | ') || 'no output'}`
        : null),
    });
  }

  private spawnInstrumentation(): void {
    this.instrumentationLog = new LineRing(20);
    const child = this.spawn(this.adb.path, [
      ...this.adb.prefix(this.serial), 'shell', 'am', 'instrument', '-w',
      '-e', 'port', String(this.port), '-e', 'class', INSTRUMENTATION_CLASS, RUNNER,
    ]);
    attachRing(child, this.instrumentationLog);
    this.instrumentation = child;
  }

  /** Stop the instrumentation host and wait until its process is really gone. */
  private async stopInstrumentation(): Promise<boolean> {
    const child = this.instrumentation;
    this.instrumentation = null;
    if (child) await stopChild(child, { graceMs: 2_000 });
    return this.stopStaleDriver();
  }

  private async stopStaleDriver(): Promise<boolean> {
    await this.adb.forceStop(this.serial, ANDROID_TEST_PACKAGE).catch(() => undefined);
    await this.adb.forceStop(this.serial, ANDROID_DRIVER_PACKAGE).catch(() => undefined);
    // Clearing the test package drops an AccessibilityManager binding held by its UID (stale UiAutomation, #86).
    await this.adb.clearData(this.serial, ANDROID_TEST_PACKAGE).catch(() => undefined);
    return this.adb.waitForProcessGone(this.serial, ANDROID_TEST_PACKAGE);
  }

  protected async restartDriver(signal?: AbortSignal): Promise<void> {
    const controller = new AbortController();
    const onAbort = (): void => controller.abort(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      await this.stopInstrumentation();
      this.rpc.connect('127.0.0.1', this.port);
      await this.startAndAwaitReady(controller.signal);
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  protected async performOnHost(action: DriverAction, signal?: AbortSignal): Promise<boolean> {
    const s = this.serial;
    switch (action.type) {
      case 'deep_link': {
        assertUrl(action.url);
        const r = await this.adb.shell(s, ['am', 'start', '-W', '-a', 'android.intent.action.VIEW', '-d', action.url], { signal });
        if (r.code !== 0 || /Error:|Exception/.test(r.stdout + r.stderr)) throw new DriverActionError('deep_link', (r.stdout + r.stderr).trim().slice(0, 500));
        return true;
      }
      case 'press_key': {
        const code = ANDROID_KEYCODES[action.key.toLowerCase().replace(/[\s-]/g, '_')];
        if (!code) throw new DriverActionError('press_key', `key not supported on Android: ${action.key}`);
        await this.adb.shellChecked(s, ['input', 'keyevent', code], { signal });
        return true;
      }
      case 'set_appearance':
        await this.adb.shellChecked(s, ['cmd', 'uimode', 'night', action.mode === 'dark' ? 'yes' : 'no'], { signal });
        return true;
      case 'set_locale':
        assertLocale(action.locale);
        return false; // the driver changes the configuration through UiAutomation's shell identity
      case 'set_permissions':
        await this.applyPermissions(action.appId, action.permissions, signal);
        return true;
      case 'kill_app':
        assertAppId(action.appId);
        await this.adb.forceStop(s, action.appId);
        return true;
      case 'launch_app':
        assertAppId(action.appId);
        if (action.clearState) {
          try { await this.adb.clearData(s, action.appId); } catch (e) { throw new DriverActionError('launch_app', `clear state: ${(e as Error).message}`, { cause: e }); }
        }
        if (action.permissions) await this.applyPermissions(action.appId, action.permissions, signal);
        await this.write('launchApp', {
          appUpload: { packageName: action.appId }, allowAllPermissions: false,
          arguments: Object.fromEntries(Object.entries(action.args ?? {}).map(([k, v]) => [k, { type: 'string', value: v }])),
          permissions: {}, shouldUninstallBeforeLaunch: false,
        }, signal, 60_000);
        // Report launch failures honestly (artemis #234): the app must actually be in front.
        await this.write('checkAppInForeground', { packageName: action.appId, timeoutSeconds: 10 }, signal, 20_000);
        return true;
      default:
        return false;
    }
  }

  private async applyPermissions(appId: string, perms: Record<string, 'grant' | 'deny'>, signal?: AbortSignal): Promise<void> {
    assertAppId(appId);
    const errors: string[] = [];
    for (const [name, state] of Object.entries(perms)) {
      const targets = ANDROID_PERMISSIONS[name] ?? (name.startsWith('android.permission.') ? [name] : undefined);
      if (!targets) { errors.push(`unknown permission ${name}`); continue; }
      for (const perm of targets) {
        const r = await this.adb.shell(this.serial, ['pm', state === 'grant' ? 'grant' : 'revoke', appId, perm], { signal });
        const text = r.stdout + r.stderr;
        if (r.code === 0 && !/Exception|Error/.test(text)) continue;
        if (/has not requested permission|Unknown permission|not a changeable permission type/i.test(text)) continue;
        errors.push(`${perm}: ${text.trim().slice(0, 200)}`);
      }
    }
    if (errors.length) throw new DriverActionError('set_permissions', errors.join('; '));
  }

  async startRecording(path: string): Promise<void> {
    if (this.recorder?.running) throw new DriverActionError('startRecording', 'a recording is already running');
    const rec = new CaptureProcess(this.spawn, 'scrcpy recording');
    this.cleanup.add('recording', () => rec.stop().then(() => undefined));
    await rec.start('scrcpy', ['--serial', this.serial, '--no-window', '--no-playback', '--no-control', '--no-audio', '--record', path, '--record-format', 'mp4']);
    this.recorder = rec;
  }

  async stopRecording(): Promise<void> {
    if (!this.recorder) return;
    this.recorder = null;
    await this.cleanup.runOne('recording');
  }

  async startLogCapture(path: string): Promise<void> {
    if (this.logs?.running) throw new DriverActionError('startLogCapture', 'log capture already running');
    const cap = new CaptureProcess(this.spawn, 'logcat');
    this.cleanup.add('logcat', () => cap.stop().then(() => undefined));
    await this.adb.run(this.serial, ['logcat', '-c']);
    await cap.start(this.adb.path, [...this.adb.prefix(this.serial), 'logcat', '-v', 'threadtime'], { pipeStdoutTo: path });
    this.logs = cap;
  }

  async stopLogCapture(): Promise<void> {
    if (!this.logs) return;
    this.logs = null;
    await this.cleanup.runOne('logcat');
  }
}
