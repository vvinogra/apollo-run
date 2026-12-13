import type { DeviceInfo, Driver } from './types.js';
import { AndroidDriver } from './android/AndroidDriver.js';
import { Adb } from './android/adb.js';
import { IosSimulatorDriver } from './ios/IosSimulatorDriver.js';
import { discoverDevices } from './discovery.js';
import { LocalDevicePool } from './pool.js';

/** A pool over locally connected devices with the real adapters. */
export function createDevicePool(opts: { adb?: Adb; lockDir?: string } = {}): LocalDevicePool {
  const adb = opts.adb ?? new Adb();
  return new LocalDevicePool({
    lockDir: opts.lockDir,
    discover: (signal) => discoverDevices({ adb, signal }),
    createDriver: (device: DeviceInfo, signal?: AbortSignal): Promise<Driver> =>
      device.platform === 'android'
        ? new AndroidDriver({ device, adb }).start(signal)
        : new IosSimulatorDriver({ device }).start(signal),
  });
}
