import type { DeviceInfo } from './types.js';
import { Adb } from './android/adb.js';
import { forwardsElsewhere } from './android/tunnel.js';
import { Simctl } from './ios/simctl.js';
import { Devicectl, deviceStateOf, isDevicectlMissing, notReadyReason } from './ios/devicectl.js';

export interface DiscoveryOptions {
  adb?: Adb;
  simctl?: Simctl;
  devicectl?: Devicectl;
  /** Skip iOS discovery (default: skip when not on macOS). */
  ios?: boolean;
  android?: boolean;
  /** Also list physical iOS devices with devicectl (only where iOS discovery runs). Default true. */
  iosDevices?: boolean;
  /**
   * Called when physical iOS discovery fails for a reason other than a missing
   * devicectl. Those devices are then left out, so a stuck CoreDevice service
   * does not break Android or simulator runs. Default: a process warning.
   */
  onIosDeviceError?: (e: unknown) => void;
  signal?: AbortSignal;
  /** `discoverAndroid`'s `checkTunnel`. */
  checkTunnel?: boolean;
}

/**
 * List Android devices (adb) and booted/available iOS simulators (simctl).
 * A missing tool means "no devices on that platform", not an error; any other
 * failure is thrown so the user sees why discovery broke.
 */
export async function discoverDevices(opts: DiscoveryOptions = {}): Promise<DeviceInfo[]> {
  const out: DeviceInfo[] = [];
  if (opts.android !== false) out.push(...(await discoverAndroid(opts.adb ?? new Adb(), opts.signal, { checkTunnel: opts.checkTunnel ?? false })));
  if (opts.ios ?? process.platform === 'darwin') {
    out.push(...(await discoverIos(opts.simctl ?? new Simctl(), opts.signal)));
    if (opts.iosDevices !== false) {
      try {
        out.push(...(await discoverIosDevices(opts.devicectl ?? new Devicectl(), opts.signal)));
      } catch (e) {
        if (opts.signal?.aborted) throw e;
        (opts.onIosDeviceError ?? warnOnce)(e);
      }
    }
  }
  return out;
}

let warned = false;
/** Discovery runs on every acquire poll: warn about a broken devicectl once per process. */
function warnOnce(err: unknown): void {
  if (warned) return;
  warned = true;
  process.emitWarning(`physical iOS devices not listed: ${err instanceof Error ? err.message : String(err)}`);
}

function isMissingTool(e: unknown): boolean {
  return (e as NodeJS.ErrnoException)?.code === 'ENOENT';
}

/**
 * Android devices from `adb devices -l`; each ready one's OS version, AVD name and boot state from
 * getprop. `signal` cancels every adb call (an abort rejects); `timeoutMs` bounds each of them
 * (default: 15 s for the listing, 10 s per getprop).
 *
 * `checkTunnel`, for telling a user of the devices, marks them `adbTunneled` when the server, which
 * counts as local, opens its forwards elsewhere (`forwardsElsewhere`): a forward is made on the
 * first ready device and removed again. A run's own listings leave it out.
 */
export async function discoverAndroid(
  adb: Adb,
  signal?: AbortSignal,
  opts: { timeoutMs?: number; checkTunnel?: boolean; isListening?: (port: number) => Promise<boolean> } = {},
): Promise<DeviceInfo[]> {
  let list;
  try {
    list = await adb.devices({ signal, timeoutMs: opts.timeoutMs ?? 15_000 });
  } catch (e) {
    if (isMissingTool(e)) return [];
    throw e;
  }
  const propOpts = { ...(signal ? { signal } : {}), timeoutMs: Math.min(opts.timeoutMs ?? 10_000, 10_000) };
  // A property that cannot be read is left empty; an abort is not swallowed.
  const prop = (serial: string, key: string): Promise<string> =>
    adb.getprop(serial, key, propOpts).catch((e: unknown) => {
      if (signal?.aborted) throw e;
      return '';
    });
  const out: DeviceInfo[] = [];
  const far = adb.remoteHost !== undefined ? { remoteAdbHost: adb.remoteHost } : {};
  // A server that counts as remote is told of as one already. The check runs beside the getprops,
  // so it adds next to nothing to the listing's time.
  const probed = opts.checkTunnel && adb.remoteHost === undefined ? list.find((d) => d.state === 'device') : undefined;
  const tunneled = probed
    ? forwardsElsewhere(adb, probed.serial, {
        ...(opts.isListening ? { isListening: opts.isListening } : {}),
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      })
    : Promise.resolve(false);
  try {
    for (const d of list) {
      const state: DeviceInfo['state'] = d.state === 'device' ? 'ready' : d.state === 'unauthorized' ? 'unauthorized' : 'offline';
      let osVersion = '';
      let name = d.model ?? d.serial;
      if (state === 'ready') {
        osVersion = await prop(d.serial, 'ro.build.version.release');
        const avd = await prop(d.serial, 'ro.boot.qemu.avd_name');
        if (avd) name = avd;
        // An emulator attached with `adb connect` has an ip:port serial: its own properties say what it is.
        let kind = kindOf(d.serial);
        if (kind === 'physical' && ((await prop(d.serial, 'ro.boot.qemu')) === '1' || (await prop(d.serial, 'ro.kernel.qemu')) === '1')) kind = 'emulator';
        const booted = await prop(d.serial, 'sys.boot_completed');
        out.push({ id: d.serial, platform: 'android', kind, name, osVersion, state: booted === '1' ? state : 'booting', ...far });
        continue;
      }
      out.push({ id: d.serial, platform: 'android', kind: kindOf(d.serial), name, osVersion, state, ...far });
    }
  } finally {
    await tunneled; // also when the listing is cancelled: the check removes its forward
  }
  return (await tunneled) ? out.map((d) => ({ ...d, adbTunneled: true })) : out;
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

/**
 * Physical iOS/iPadOS devices from `devicectl list devices`, with the hardware
 * UDID as id. Missing devicectl (no Xcode, or Xcode older than 15) means no
 * devices, not an error.
 */
export async function discoverIosDevices(devicectl: Devicectl, signal?: AbortSignal): Promise<DeviceInfo[]> {
  let devices;
  try {
    devices = await devicectl.listDevices({ signal, timeoutMs: 30_000 });
  } catch (e) {
    if (isDevicectlMissing(e)) return [];
    throw e;
  }
  // Devices paired once but not connected now have no transport: leave them out, so a
  // phone in a drawer does not make iOS acquires wait for it.
  return devices
    .filter((d) => d.reality === 'physical' && d.platform === 'iOS' && d.transportType !== undefined && /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/.test(d.udid))
    .map((d) => {
      const state = deviceStateOf(d);
      const reason = notReadyReason(d);
      return { id: d.udid, platform: 'ios' as const, kind: 'physical' as const, name: d.name, osVersion: d.osVersion, state, ...(state !== 'ready' && reason ? { stateReason: reason } : {}) };
    });
}
