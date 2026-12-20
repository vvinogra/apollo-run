/**
 * The device pool `apollo-run run` and `apollo-run devices` use when none is injected. Its own
 * module, loaded on demand: @apollo-run/devices brings the driver clients with it.
 */
import { Adb, SignalCleanup, createDevicePool, defaultRunner, type Runner } from '@apollo-run/devices';
import type { CliPool } from './main.js';

export { SignalCleanup, defaultRunner };

/**
 * `adbRun`: runs the pool's adb commands instead of the default runner (`apollo-run devices --debug`
 * passes one that logs each command of the listing). A run never passes it: what a test types goes
 * through adb.
 */
export function defaultCreatePool({ signals, platform, adbRun }: { signals: SignalCleanup; platform?: 'android' | 'ios'; adbRun?: Runner }): CliPool {
  return createDevicePool({ signals, ...(platform ? { platform } : {}), ...(adbRun ? { adb: new Adb({ run: adbRun }) } : {}) });
}
