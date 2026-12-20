/**
 * The device pool `apollo-run run` and `apollo-run devices` use when none is injected. Its own
 * module, loaded on demand: @apollo-run/devices brings the driver clients with it.
 */
import { SignalCleanup, createDevicePool } from '@apollo-run/devices';
import type { CliPool } from './main.js';

export { SignalCleanup };

export function defaultCreatePool({ signals, platform }: { signals: SignalCleanup; platform?: 'android' | 'ios' }): CliPool {
  return createDevicePool({ signals, ...(platform ? { platform } : {}) });
}
