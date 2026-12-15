import type { DeviceInfo, Driver } from './types.js';
import { AndroidDriver } from './android/AndroidDriver.js';
import { Adb } from './android/adb.js';
import { IosSimulatorDriver } from './ios/IosSimulatorDriver.js';
import { existsSync } from 'node:fs';
import { IosDeviceDriver, resolveIosDeviceArtifacts } from './ios/IosDeviceDriver.js';
import { discoverDevices } from './discovery.js';
import { LocalDevicePool, type DeviceLease } from './pool.js';
import type { HelperInstallOptions } from './core/integrity.js';
import type { SignalCleanup } from './core/cleanup.js';

export interface CreateDevicePoolOptions {
  adb?: Adb;
  lockDir?: string;
  /**
   * Consent and checksum rules for installing the driver helpers. Pass the
   * user's `allowHelperInstall` / `--allow-helper-install` as `consent`.
   * Default: APPOLO_ALLOW_HELPER_INSTALL / APPOLO_ALLOW_UNVERIFIED_HELPERS.
   */
  helperInstall?: HelperInstallOptions;
  /** List physical iOS devices. Default: only when the device runner build exists. */
  iosDevices?: boolean;
  /** How long to wait for a booting/offline device. Default 120 s. */
  notReadyTimeoutMs?: number;
  /** How long `releaseAll` waits for drivers still being created (LocalDevicePoolOptions.closeTimeoutMs). Default 5 s. */
  closeTimeoutMs?: number;
  /**
   * Where the drivers register their cleanup for SIGINT/SIGTERM. Default: sharedSignalCleanup(),
   * which exits the process once it cleaned up. A caller with its own orderly stop on a signal
   * (the CLI: cancel, finish each test's artifacts, write reports) passes one that does not exit.
   */
  signals?: SignalCleanup;
  /**
   * List only this platform's devices. With `android`, iOS discovery (simctl, devicectl) never
   * runs, so a CoreSimulator outage on a Mac cannot fail an Android-only run. Default: both.
   */
  platform?: 'android' | 'ios';
}

/** A pool over locally connected devices with the real adapters. */
export function createDevicePool(opts: CreateDevicePoolOptions = {}): LocalDevicePool {
  const adb = opts.adb ?? new Adb();
  return new LocalDevicePool({
    lockDir: opts.lockDir,
    notReadyTimeoutMs: opts.notReadyTimeoutMs,
    closeTimeoutMs: opts.closeTimeoutMs,
    // Physical iOS devices are listed only once the device runner is built: until
    // then they could never be used, and listing them would only slow acquires.
    discover: (signal) => discoverDevices({
      adb, signal,
      ...(opts.platform === 'android' ? { ios: false } : {}),
      ...(opts.platform === 'ios' ? { android: false } : {}),
      iosDevices: opts.iosDevices ?? existsSync(resolveIosDeviceArtifacts().xctestrun),
    }),
    createDriver: (device: DeviceInfo, signal: AbortSignal | undefined, lease: DeviceLease): Promise<Driver> => {
      const common = { device, helperInstall: opts.helperInstall, leaseSignal: lease.signal, ...(opts.signals ? { signals: opts.signals } : {}) };
      if (device.platform === 'android') return new AndroidDriver({ ...common, adb }).start(signal);
      if (device.kind === 'physical') return new IosDeviceDriver(common).start(signal);
      return new IosSimulatorDriver(common).start(signal);
    },
  });
}
