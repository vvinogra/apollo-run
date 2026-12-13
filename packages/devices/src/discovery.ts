import type { DeviceInfo } from './types.js';
import { Adb } from './android/adb.js';
import { Simctl } from './ios/simctl.js';

export interface DiscoveryOptions {
  adb?: Adb;
  simctl?: Simctl;
  /** Skip iOS discovery (default: skip when not on macOS). */
  ios?: boolean;
  android?: boolean;
  signal?: AbortSignal;
}

/**
 * List Android devices (adb) and booted/available iOS simulators (simctl).
 * A missing tool means "no devices on that platform", not an error; any other
 * failure is thrown so the user sees why discovery broke.
 */
export async function discoverDevices(opts: DiscoveryOptions = {}): Promise<DeviceInfo[]> {
  const out: DeviceInfo[] = [];
  if (opts.android !== false) out.push(...(await discoverAndroid(opts.adb ?? new Adb(), opts.signal)));
  if (opts.ios ?? process.platform === 'darwin') out.push(...(await discoverIos(opts.simctl ?? new Simctl(), opts.signal)));
  return out;
}

function isMissingTool(e: unknown): boolean {
  return (e as NodeJS.ErrnoException)?.code === 'ENOENT';
}

export async function discoverAndroid(adb: Adb, signal?: AbortSignal): Promise<DeviceInfo[]> {
  let list;
  try {
    list = await adb.devices({ signal, timeoutMs: 15_000 });
  } catch (e) {
    if (isMissingTool(e)) return [];
    throw e;
  }
  const out: DeviceInfo[] = [];
  for (const d of list) {
    const state: DeviceInfo['state'] = d.state === 'device' ? 'ready' : d.state === 'unauthorized' ? 'unauthorized' : 'offline';
    let osVersion = '';
    let name = d.model ?? d.serial;
    if (state === 'ready') {
      osVersion = await adb.getprop(d.serial, 'ro.build.version.release').catch(() => '');
      const avd = await adb.getprop(d.serial, 'ro.boot.qemu.avd_name').catch(() => '');
      if (avd) name = avd;
      const booted = await adb.getprop(d.serial, 'sys.boot_completed').catch(() => '');
      if (booted !== '1') out.push({ id: d.serial, platform: 'android', kind: kindOf(d.serial), name, osVersion, state: 'booting' });
      else out.push({ id: d.serial, platform: 'android', kind: kindOf(d.serial), name, osVersion, state });
      continue;
    }
    out.push({ id: d.serial, platform: 'android', kind: kindOf(d.serial), name, osVersion, state });
  }
  return out;
}

function kindOf(serial: string): DeviceInfo['kind'] {
  return serial.startsWith('emulator-') ? 'emulator' : 'physical';
}

export async function discoverIos(simctl: Simctl, signal?: AbortSignal): Promise<DeviceInfo[]> {
  let sims;
  try {
    sims = await simctl.list({ signal, timeoutMs: 30_000 });
  } catch (e) {
    if (isMissingTool(e)) return [];
    throw e;
  }
  return sims.filter((s) => s.isAvailable).map((s) => ({
    id: s.udid,
    platform: 'ios' as const,
    kind: 'simulator' as const,
    name: s.name,
    osVersion: s.osVersion,
    state: s.state === 'Booted' ? 'ready' as const : s.state === 'Booting' ? 'booting' as const : 'shutdown' as const,
  }));
}
