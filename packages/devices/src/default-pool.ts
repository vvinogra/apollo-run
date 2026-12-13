import type { DeviceInfo, Driver } from './types.js';
import { AndroidDriver } from './android/AndroidDriver.js';
import { Adb } from './android/adb.js';
import { IosSimulatorDriver } from './ios/IosSimulatorDriver.js';
import { discoverDevices } from './discovery.js';
import { LocalDevicePool } from './pool.js';
import type { HelperInstallOptions } from './core/integrity.js';

export interface CreateDevicePoolOptions {
  adb?: Adb;
  lockDir?: string;
  /**
   * Consent and checksum rules for installing the driver helpers. Pass the
   * user's `allowHelperInstall` / `--allow-helper-install` as `consent`.
   * Default: APPOLO_ALLOW_HELPER_INSTALL / APPOLO_ALLOW_UNVERIFIED_HELPERS.
   */
  helperInstall?: HelperInstallOptions;
  /** How long to wait for a booting/offline device. Default 120 s. */
  notReadyTimeoutMs?: number;
}

/** A pool over locally connected devices with the real adapters. */
export function createDevicePool(opts: CreateDevicePoolOptions = {}): LocalDevicePool {
  const adb = opts.adb ?? new Adb();
  return new LocalDevicePool({
    lockDir: opts.lockDir,
    notReadyTimeoutMs: opts.notReadyTimeoutMs,
    discover: (signal) => discoverDevices({ adb, signal }),
    createDriver: (device: DeviceInfo, signal?: AbortSignal): Promise<Driver> =>
      device.platform === 'android'
        ? new AndroidDriver({ device, adb, helperInstall: opts.helperInstall }).start(signal)
        : new IosSimulatorDriver({ device, helperInstall: opts.helperInstall }).start(signal),
  });
}
