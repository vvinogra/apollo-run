// Derived from finalrun-agent (https://github.com/final-run/finalrun-agent), Apache-2.0.
// Modified by appolo-run: IOSSimulatorSetup + IOSSimulator folded into one
// `Driver` adapter with the shared lifecycle (cleanup on success, failure and
// SIGINT), real-hierarchy readiness, no replay of state-changing actions after
// a driver restart (finalrun #167), honest launch results (artemis #234), and
// appearance, locale and permission actions through simctl.
//
// Copyright 2025 FinalRun authors. Licensed under the Apache License, Version 2.0.
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DriverAction } from '../types.js';
import { DriverActionError, DriverNotReadyError } from '../types.js';
import { GrpcDriverBase, type BaseDriverOptions } from '../core/base-driver.js';
import { CaptureProcess } from '../core/capture.js';
import { awaitDriverReady, DEFAULT_READINESS_TIMEOUT_MS } from '../core/readiness.js';
import { PortAllocator, sharedPortAllocator } from '../core/ports.js';
import { attachRing, defaultSpawner, LineRing, stopChild, type ChildHandle, type Spawner } from '../core/process.js';
import { assertAppId, assertLocale, assertUrl } from '../core/quote.js';
import { GrpcDriverClient } from '../grpc/client.js';
import { Simctl, SIMCTL_PRIVACY } from './simctl.js';

export const IOS_DRIVER_RUNNER_BUNDLE_ID = 'app.appolo.iosUITests.xctrunner';

export interface IosDriverArtifacts { runnerApp: string }

export interface IosSimulatorDriverOptions extends Omit<BaseDriverOptions, 'rpc'> {
  rpc?: BaseDriverOptions['rpc'];
  simctl?: Simctl;
  spawn?: Spawner;
  ports?: PortAllocator;
  artifacts?: IosDriverArtifacts;
  readinessTimeoutMs?: number;
  readinessPollMs?: number;
}

export function resolveIosArtifacts(env: NodeJS.ProcessEnv = process.env): IosDriverArtifacts {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
  return {
    runnerApp: env['APPOLO_IOS_RUNNER_APP'] ?? join(root, 'drivers/ios/.derived-data/Build/Products/Debug-iphonesimulator/appolo-ios-test-Runner.app'),
  };
}

export class IosSimulatorDriver extends GrpcDriverBase {
  private readonly simctl: Simctl;
  private readonly spawn: Spawner;
  private readonly ports: PortAllocator;
  private readonly artifacts: IosDriverArtifacts;
  private readonly readinessTimeoutMs: number;
  private readonly readinessPollMs: number;
  private runner: ChildHandle | null = null;
  private runnerLog = new LineRing(20);
  private port = 0;
  private recorder: CaptureProcess | null = null;
  private logs: CaptureProcess | null = null;

  constructor(opts: IosSimulatorDriverOptions) {
    if (opts.device.platform !== 'ios') throw new TypeError('IosSimulatorDriver needs an ios device');
    if (opts.device.kind === 'physical') throw new TypeError('real iOS devices are not supported yet (simulator only)');
    super({ ...opts, rpc: opts.rpc ?? new GrpcDriverClient() });
    this.simctl = opts.simctl ?? new Simctl();
    this.spawn = opts.spawn ?? defaultSpawner;
    this.ports = opts.ports ?? sharedPortAllocator();
    this.artifacts = opts.artifacts ?? resolveIosArtifacts();
    this.readinessTimeoutMs = opts.readinessTimeoutMs ?? DEFAULT_READINESS_TIMEOUT_MS;
    this.readinessPollMs = opts.readinessPollMs ?? 500;
  }

  private get udid(): string { return this.device.id; }

  protected async setup(signal: AbortSignal): Promise<void> {
    if (!existsSync(this.artifacts.runnerApp)) {
      throw new DriverNotReadyError('install_failed', `iOS runner app not found: ${this.artifacts.runnerApp} (run scripts/build-drivers-ios.sh or set APPOLO_IOS_RUNNER_APP)`);
    }
    try {
      await this.simctl.install(this.udid, this.artifacts.runnerApp, signal);
    } catch (e) {
      if (signal.aborted) throw e;
      throw new DriverNotReadyError('install_failed', e instanceof Error ? e.message : String(e), { cause: e });
    }
    const port = await this.ports.allocate(this.udid);
    this.port = port;
    this.cleanup.add('port', () => this.ports.release(this.udid));
    this.cleanup.add('runner', () => this.stopRunner());
    this.cleanup.add('rpc', () => this.rpc.close());
    signal.throwIfAborted();
    this.rpc.connect('127.0.0.1', port);
    await this.startAndAwaitReady(signal);
    // The driver needs the installed bundle ids to tell which app is in front.
    const ids = await this.simctl.listAppIds(this.udid).catch(() => [] as string[]);
    if (ids.length) await this.rpc.call('updateAppIds', { appIds: ids }, { signal });
  }

  private async startAndAwaitReady(signal: AbortSignal): Promise<void> {
    await this.simctl.terminate(this.udid, IOS_DRIVER_RUNNER_BUNDLE_ID).catch(() => undefined);
    this.spawnRunner();
    try {
      await this.awaitReady(signal);
    } catch (e) {
      if (!(e instanceof DriverNotReadyError) || e.reason === 'aborted' || signal.aborted) throw e;
      await this.stopRunner();
      signal.throwIfAborted();
      this.spawnRunner();
      await this.awaitReady(signal);
    }
  }

  private awaitReady(signal: AbortSignal): Promise<void> {
    const child = this.runner;
    return awaitDriverReady(this.rpc, {
      platform: 'ios', timeoutMs: this.readinessTimeoutMs, pollMs: this.readinessPollMs, signal,
      processExited: () => (child && child.hasExited()
        ? `XCTest runner exited (code ${String(child.exitCode())}): ${this.runnerLog.recent(5).join(' | ') || 'no output'}`
        : null),
    });
  }

  private spawnRunner(): void {
    this.runnerLog = new LineRing(20);
    const child = this.spawn('xcrun', ['simctl', 'launch', '--console', '--terminate-running-process', this.udid, IOS_DRIVER_RUNNER_BUNDLE_ID], {
      env: { ...process.env, SIMCTL_CHILD_port: String(this.port) },
    });
    attachRing(child, this.runnerLog);
    this.runner = child;
  }

  private async stopRunner(): Promise<void> {
    const child = this.runner;
    this.runner = null;
    if (child) await stopChild(child, { graceMs: 2_000 });
    await this.simctl.terminate(this.udid, IOS_DRIVER_RUNNER_BUNDLE_ID).catch(() => undefined);
  }

  protected async restartDriver(signal?: AbortSignal): Promise<void> {
    const controller = new AbortController();
    const onAbort = (): void => controller.abort(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      await this.stopRunner();
      this.rpc.connect('127.0.0.1', this.port);
      await this.startAndAwaitReady(controller.signal);
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  protected async performOnHost(action: DriverAction, signal?: AbortSignal): Promise<boolean> {
    const u = this.udid;
    switch (action.type) {
      case 'deep_link':
        assertUrl(action.url);
        await this.hostAction('deep_link', ['openurl', u, action.url], signal);
        return true;
      case 'set_location':
        await this.hostAction('set_location', ['location', u, 'set', `${action.lat},${action.lon}`], signal);
        return true;
      case 'set_appearance':
        await this.hostAction('set_appearance', ['ui', u, 'appearance', action.mode], signal);
        return true;
      case 'set_locale': {
        assertLocale(action.locale);
        const lang = action.locale.split(/[-_]/)[0]!;
        await this.hostAction('set_locale', ['spawn', u, 'defaults', 'write', '-g', 'AppleLanguages', '-array', action.locale.replace('_', '-'), lang], signal);
        await this.hostAction('set_locale', ['spawn', u, 'defaults', 'write', '-g', 'AppleLocale', '-string', action.locale.replace('-', '_')], signal);
        // The driver also passes -AppleLanguages/-AppleLocale to apps it launches next.
        return false;
      }
      case 'set_permissions':
        await this.applyPermissions(action.appId, action.permissions, signal);
        return true;
      case 'kill_app':
        assertAppId(action.appId);
        try { await this.simctl.terminate(u, action.appId); } catch (e) { throw new DriverActionError('kill_app', (e as Error).message, { cause: e }); }
        return true;
      case 'launch_app':
        assertAppId(action.appId);
        if (action.clearState) await this.clearAppData(action.appId);
        if (action.permissions) await this.applyPermissions(action.appId, action.permissions, signal);
        return false; // the driver launches through XCUIApplication and verifies it reached the foreground
      default:
        return false;
    }
  }

  private async hostAction(name: string, args: string[], signal?: AbortSignal): Promise<void> {
    try {
      await this.simctl.checked(args, { signal });
    } catch (e) {
      throw new DriverActionError(name, (e as Error).message, { cause: e });
    }
  }

  /** Empty the app's data container (Documents, Library, tmp) without reinstalling it. */
  private async clearAppData(bundleId: string): Promise<void> {
    await this.simctl.terminate(this.udid, bundleId).catch(() => undefined);
    let container: string;
    try {
      container = await this.simctl.appDataContainer(this.udid, bundleId);
    } catch (e) {
      throw new DriverActionError('launch_app', `clear state: ${(e as Error).message}`, { cause: e });
    }
    for (const entry of readdirSync(container)) {
      if (entry.startsWith('.com.apple')) continue;
      rmSync(join(container, entry), { recursive: true, force: true });
    }
  }

  private async applyPermissions(appId: string, perms: Record<string, 'grant' | 'deny'>, signal?: AbortSignal): Promise<void> {
    assertAppId(appId);
    const errors: string[] = [];
    for (const [name, state] of Object.entries(perms)) {
      const service = SIMCTL_PRIVACY[name];
      if (!service) { errors.push(`permission ${name} cannot be set on the iOS simulator`); continue; }
      const r = await this.simctl.run(['privacy', this.udid, state === 'grant' ? 'grant' : 'revoke', service, appId], { signal });
      if (r.code !== 0) errors.push(`${name}: ${r.stderr.trim().slice(0, 200)}`);
    }
    if (errors.length) throw new DriverActionError('set_permissions', errors.join('; '));
  }

  async startRecording(path: string): Promise<void> {
    if (this.recorder?.running) throw new DriverActionError('startRecording', 'a recording is already running');
    const rec = new CaptureProcess(this.spawn, 'simctl recordVideo');
    this.cleanup.add('recording', () => rec.stop().then(() => undefined));
    await rec.start('xcrun', ['simctl', 'io', this.udid, 'recordVideo', '--codec=h264', '--force', path]);
    this.recorder = rec;
  }

  async stopRecording(): Promise<void> {
    if (!this.recorder) return;
    this.recorder = null;
    await this.cleanup.runOne('recording');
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
