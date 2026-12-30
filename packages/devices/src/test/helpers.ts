import type { SignalCleanup } from '../core/cleanup.js';
import { after } from 'node:test';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Clock } from '../core/clock.js';
import type { DeviceInfo } from '../types.js';
import { AndroidDriver, type AndroidDriverArtifacts } from '../android/AndroidDriver.js';
import type { IosDriverArtifacts } from '../ios/IosSimulatorDriver.js';
import type { HelperInstallOptions } from '../core/integrity.js';
import type { PortAllocator } from '../core/ports.js';
import { Adb } from '../android/adb.js';
import { IosSimulatorDriver } from '../ios/IosSimulatorDriver.js';
import { Simctl } from '../ios/simctl.js';
import { ANDROID_HIERARCHY, FakeHost, FakeRpc, fakeSignals, IOS_HIERARCHY, testPorts } from '../testing/fakes.js';

export const androidDevice: DeviceInfo = { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel 7', osVersion: '14' };
export const iosDevice: DeviceInfo = { id: 'AAAA-BBBB', platform: 'ios', kind: 'simulator', name: 'iPhone 15', osVersion: '17.5' };

/** Temp dirs made by these helpers; removed once the test file has finished. */
const tempDirs: string[] = [];
after(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A fresh temp dir of its own, removed after the test file. */
export function testTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

export function artifactsDir(): { dir: string; driverApk: string; testApk: string; runnerApp: string } {
  const dir = testTempDir('apollo-artifacts-');
  const driverApk = join(dir, 'driver.apk');
  const testApk = join(dir, 'test.apk');
  const runnerApp = join(dir, 'Runner.app');
  writeFileSync(driverApk, 'apk');
  writeFileSync(testApk, 'apk');
  mkdirSync(runnerApp);
  return { dir, driverApk, testApk, runnerApp };
}

export interface MakeOptions {
  host?: FakeHost; rpc?: FakeRpc; readinessTimeoutMs?: number; tempRoot?: string; adb?: Adb;
  ports?: PortAllocator; device?: DeviceInfo; helperInstall?: HelperInstallOptions;
  artifacts?: AndroidDriverArtifacts; leaseSignal?: AbortSignal;
  /** iOS only: how long the runner's launch is waited for, and the wait between readiness polls. */
  launchTimeoutMs?: number; readinessPollMs?: number;
  /** Virtual time for readiness deadlines (see `FakeClock`). Default: wall clock. */
  clock?: Clock;
  /** A signal registry of the test's own in place of `sig.signals`. */
  signals?: SignalCleanup;
}

export function makeAndroid(opts: MakeOptions = {}) {
  const host = opts.host ?? new FakeHost();
  const rpc = opts.rpc ?? new FakeRpc(ANDROID_HIERARCHY);
  const sig = fakeSignals();
  const art = artifactsDir();
  const tempRoot = opts.tempRoot ?? testTempDir('apollo-tmproot-');
  const ports = opts.ports ?? testPorts();
  const device = opts.device ?? androidDevice;
  rpc.deviceId ??= device.id;
  const driver = new AndroidDriver({
    device, rpc, adb: opts.adb ?? new Adb({ adbPath: 'adb', run: host.run, env: {} }), spawn: host.spawn, ports,
    artifacts: opts.artifacts ?? { driverApk: art.driverApk, testApk: art.testApk }, signals: opts.signals ?? sig.signals, tempRoot,
    readinessTimeoutMs: opts.readinessTimeoutMs ?? 2_000, readinessPollMs: 10,
    helperInstall: opts.helperInstall ?? { allowUnverified: true },
    ...(opts.leaseSignal ? { leaseSignal: opts.leaseSignal } : {}),
    ...(opts.clock ? { clock: opts.clock } : {}),
  });
  return { driver, host, rpc, sig, tempRoot, ports };
}

export function makeIos(opts: Omit<MakeOptions, 'artifacts'> & { artifacts?: IosDriverArtifacts } = {}) {
  const host = opts.host ?? new FakeHost();
  const rpc = opts.rpc ?? new FakeRpc(IOS_HIERARCHY);
  const sig = fakeSignals();
  const art = artifactsDir();
  const tempRoot = opts.tempRoot ?? testTempDir('apollo-tmproot-');
  const ports = opts.ports ?? testPorts();
  const device = opts.device ?? iosDevice;
  rpc.deviceId ??= device.id;
  const driver = new IosSimulatorDriver({
    device, rpc, simctl: new Simctl(host.run), spawn: host.spawn, ports,
    artifacts: opts.artifacts ?? { runnerApp: art.runnerApp }, signals: opts.signals ?? sig.signals, tempRoot,
    readinessTimeoutMs: opts.readinessTimeoutMs ?? 2_000, readinessPollMs: opts.readinessPollMs ?? 10,
    helperInstall: opts.helperInstall ?? { allowUnverified: true },
    ...(opts.clock ? { clock: opts.clock } : {}),
    ...(opts.launchTimeoutMs === undefined ? {} : { launchTimeoutMs: opts.launchTimeoutMs }),
  });
  return { driver, host, rpc, sig, tempRoot, ports };
}
