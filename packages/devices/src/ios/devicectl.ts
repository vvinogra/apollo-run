/**
 * `xcrun devicectl` (Xcode 15+): list physical iOS devices and manage apps and
 * processes on them. See docs/adr/0001-ios-real-device-transport.md.
 *
 * devicectl prints human text on stdout; its machine-readable result goes to
 * the file named by `--json-output`. Each call writes that file into a fresh
 * private temp dir (mode 0700), reads it and removes the dir, whatever happens.
 * The JSON schema is not documented as stable, so parsers read only the fields
 * they need and treat anything missing as "not ready" rather than crashing.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { RunOptions } from '@apollo-run/security';
import type { DeviceInfo } from '../types.js';
import { defaultRunner, type Runner } from '../core/process.js';
import { assertAppId } from '../core/quote.js';

/** Lowest iOS major version the runner installs on (its IPHONEOS_DEPLOYMENT_TARGET). */
export const MIN_IOS_DEVICE_MAJOR = 18;

export interface CoreDevice {
  /** usbmux hardware UDID (e.g. `00008110-001A2B3C4D5E801E`): the id used everywhere on the host. */
  udid: string;
  /** CoreDevice identifier (a UUID); devicectl accepts it too, other tools do not. */
  identifier: string;
  name: string;
  osVersion: string;
  /** `physical` for real hardware. */
  reality: string;
  /** `iOS` (iPadOS reports iOS too), `watchOS`, `tvOS`, `xrOS`, ... */
  platform: string;
  pairingState: string;
  /** `wired` (USB) or `localNetwork`; absent when not connected. */
  transportType?: string;
  tunnelState?: string;
  developerModeStatus?: string;
}

export interface DeviceApp { bundleId: string; name?: string; /** `file://` URL of the bundle on the device. */ url?: string }
export interface DeviceProcess { pid: number; /** `file://` URL of the executable on the device. */ executable: string }

/** devicectl ran but failed; carries its error text, never the JSON file path. */
export class DevicectlError extends Error {
  override readonly name = 'DevicectlError';
  constructor(readonly command: string, message: string, readonly code: number) {
    super(`devicectl ${command} failed (${code}): ${message}`);
  }
}

/**
 * No usable devicectl: no xcrun (ENOENT), xcrun without devicectl (Xcode older
 * than 15: exit 72 "unable to find utility"), or no active developer directory
 * (Command Line Tools only).
 */
export function isDevicectlMissing(e: unknown): boolean {
  if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return true;
  return e instanceof DevicectlError && (e.code === 72 || /unable to find utility|invalid active developer path/i.test(e.message));
}

/** Hardware UDIDs and CoreDevice identifiers: letters, digits and dashes. Refuses anything devicectl could read as an option. */
export function assertUdid(udid: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/.test(udid)) throw new TypeError(`invalid device id: ${JSON.stringify(udid)}`);
  return udid;
}

export interface DevicectlOptions {
  run?: Runner;
  xcrun?: string;
  /** Where the per-call temp dirs go. Default: the OS temp dir. */
  tempRoot?: string;
}

export class Devicectl {
  private readonly runFn: Runner;
  private readonly xcrun: string;
  private readonly tempRoot: string;

  constructor(opts: DevicectlOptions = {}) {
    this.runFn = opts.run ?? defaultRunner;
    this.xcrun = opts.xcrun ?? 'xcrun';
    this.tempRoot = opts.tempRoot ?? tmpdir();
  }

  /** Run `xcrun devicectl <args> --json-output <tmp> --quiet` and return the parsed JSON `result`. */
  async json(args: readonly string[], opts?: RunOptions): Promise<Record<string, unknown>> {
    const dir = mkdtempSync(join(this.tempRoot, 'apollo-devicectl-'));
    const out = join(dir, 'result.json');
    const command = args.slice(0, 3).join(' ');
    try {
      const r = await this.runFn(this.xcrun, ['devicectl', ...args, '--json-output', out, '--quiet'], { ...opts, timeoutMs: opts?.timeoutMs ?? 60_000 });
      let parsed: Record<string, unknown> | undefined;
      try { parsed = JSON.parse(readFileSync(out, 'utf8')) as Record<string, unknown>; } catch { parsed = undefined; }
      if (r.code !== 0 || r.timedOut) {
        const msg = errorMessage(parsed) ?? (r.timedOut ? 'timed out' : (r.stderr || r.stdout).trim().slice(0, 500));
        throw new DevicectlError(command, msg || 'no output', r.code);
      }
      if (!parsed) throw new DevicectlError(command, 'no JSON result was written', r.code);
      const result = parsed['result'];
      return result && typeof result === 'object' ? result as Record<string, unknown> : {};
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  async listDevices(opts?: RunOptions): Promise<CoreDevice[]> {
    return parseDevicectlDevices(await this.json(['list', 'devices'], { ...opts, timeoutMs: opts?.timeoutMs ?? 30_000 }));
  }

  /** Install an `.app` or `.ipa`. Returns the bundle ids devicectl reports as installed. */
  async install(udid: string, appPath: string, signal?: AbortSignal): Promise<string[]> {
    // An absolute path can never start with "-", so devicectl cannot read it as an option.
    const result = await this.json(['device', 'install', 'app', '--device', assertUdid(udid), resolve(appPath)], { signal, timeoutMs: 300_000 });
    return arrayOf(result['installedApplications']).map((a) => str(a['bundleID'])).filter((s): s is string => !!s);
  }

  async uninstall(udid: string, bundleId: string, signal?: AbortSignal): Promise<void> {
    assertAppId(bundleId);
    await this.json(['device', 'uninstall', 'app', '--device', assertUdid(udid), bundleId], { signal, timeoutMs: 120_000 });
  }

  /** The apps a developer installed; with `all`, Apple's own and the rest as well. */
  async listApps(udid: string, signal?: AbortSignal, opts: { all?: boolean } = {}): Promise<DeviceApp[]> {
    const result = await this.json(['device', 'info', 'apps', '--device', assertUdid(udid), ...(opts.all ? ['--include-all-apps'] : [])], { signal, timeoutMs: 60_000 });
    return parseDeviceApps(result);
  }

  async listProcesses(udid: string, signal?: AbortSignal): Promise<DeviceProcess[]> {
    const result = await this.json(['device', 'info', 'processes', '--device', assertUdid(udid)], { signal, timeoutMs: 60_000 });
    return parseDeviceProcesses(result);
  }

  async terminate(udid: string, pid: number, signal?: AbortSignal): Promise<void> {
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new TypeError(`invalid pid: ${pid}`);
    await this.json(['device', 'process', 'terminate', '--device', assertUdid(udid), '--pid', String(pid)], { signal, timeoutMs: 30_000 });
  }
}

function errorMessage(parsed: Record<string, unknown> | undefined): string | undefined {
  const err = parsed?.['error'];
  if (!err || typeof err !== 'object') return undefined;
  const e = err as Record<string, unknown>;
  const info = (e['userInfo'] && typeof e['userInfo'] === 'object' ? e['userInfo'] : {}) as Record<string, unknown>;
  const desc = info['NSLocalizedDescription'];
  const text = typeof desc === 'string' ? desc : typeof desc === 'object' && desc ? str((desc as Record<string, unknown>)['string']) : undefined;
  return text ?? str(e['domain']);
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
}

function arrayOf(v: unknown): Record<string, unknown>[] {
  return Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object') : [];
}

/** Devices from a `devicectl list devices` result. Entries without a hardware UDID are skipped. */
export function parseDevicectlDevices(result: Record<string, unknown>): CoreDevice[] {
  const out: CoreDevice[] = [];
  for (const d of arrayOf(result['devices'])) {
    const hw = obj(d['hardwareProperties']);
    const props = obj(d['deviceProperties']);
    const conn = obj(d['connectionProperties']);
    const udid = str(hw['udid']);
    if (!udid) continue;
    out.push({
      udid,
      identifier: str(d['identifier']) ?? '',
      name: str(props['name']) ?? str(hw['marketingName']) ?? udid,
      osVersion: str(props['osVersionNumber']) ?? '',
      reality: str(hw['reality']) ?? '',
      platform: str(hw['platform']) ?? '',
      pairingState: str(conn['pairingState']) ?? '',
      transportType: str(conn['transportType']),
      tunnelState: str(conn['tunnelState']),
      developerModeStatus: str(props['developerModeStatus']),
    });
  }
  return out;
}

export function parseDeviceApps(result: Record<string, unknown>): DeviceApp[] {
  return arrayOf(result['apps']).flatMap((a) => {
    const bundleId = str(a['bundleIdentifier']);
    return bundleId ? [{ bundleId, name: str(a['name']), url: str(a['url']) }] : [];
  });
}

export function parseDeviceProcesses(result: Record<string, unknown>): DeviceProcess[] {
  return arrayOf(result['runningProcesses']).flatMap((p) => {
    const pid = p['processIdentifier'];
    const executable = str(p['executable']);
    return typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0 && executable ? [{ pid, executable }] : [];
  });
}

/**
 * Pool state of a physical device: `ready` only when paired, on a cable
 * (usbmux: iproxy cannot reach a Wi-Fi-only device), Developer Mode not off and
 * the OS new enough for the runner. The tunnel state does not matter: devicectl
 * brings the tunnel up on demand. Wi-Fi only or Developer Mode `disabled` is
 * `needs_action` (a person must act, so it is not waited for). devicectl may
 * leave Developer Mode out while the tunnel is down, so only an explicit
 * `disabled` counts; if it is really off, xcodebuild fails at start with a hint.
 */
export function deviceStateOf(d: CoreDevice): NonNullable<DeviceInfo['state']> {
  if (d.pairingState !== 'paired') return 'unauthorized';
  const major = Number.parseInt(d.osVersion.split('.')[0] ?? '', 10);
  // Waiting cannot fix an old OS: not a transient state, so the pool fails fast.
  if (Number.isFinite(major) && major < MIN_IOS_DEVICE_MAJOR) return 'unsupported';
  // Neither fixes itself while we wait: a person has to plug in a cable or turn Developer Mode on.
  if (d.transportType !== 'wired') return 'needs_action';
  if (d.developerModeStatus === 'disabled') return 'needs_action';
  if (!Number.isFinite(major)) return 'offline';
  return 'ready';
}

/** Why a device is not ready, in words a user can act on; undefined when it is ready. */
export function notReadyReason(d: CoreDevice): string | undefined {
  if (d.pairingState !== 'paired') return 'not paired: unlock the device and tap Trust';
  if (!d.osVersion) return 'iOS version not reported yet; reconnect the device if this persists';
  const old = Number.parseInt(d.osVersion.split('.')[0] ?? '', 10);
  if (Number.isFinite(old) && old < MIN_IOS_DEVICE_MAJOR) return `iOS ${d.osVersion} is older than the runner's minimum, iOS ${MIN_IOS_DEVICE_MAJOR}`;
  if (d.transportType !== 'wired') return d.transportType ? `connected over ${d.transportType}; connect it with a cable` : 'not connected; connect it with a cable';
  if (d.developerModeStatus === 'disabled') return 'Developer Mode is off (Settings > Privacy & Security > Developer Mode)';
  const major = Number.parseInt(d.osVersion.split('.')[0] ?? '', 10);
  if (!Number.isFinite(major) || major < MIN_IOS_DEVICE_MAJOR) return `iOS ${d.osVersion || 'unknown'} is older than the runner's minimum, iOS ${MIN_IOS_DEVICE_MAJOR}`;
  return undefined;
}
