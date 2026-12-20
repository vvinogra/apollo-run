/**
 * Read and check an iOS app's metadata before installing it (asked for in
 * finalrun issues #103 and #112; written here, not ported): bundle id, device
 * or simulator build, minimum OS. Works on any OS: `.ipa` archives are read with our zip reader, `Info.plist` with our
 * plist parser. A failed check throws `AppMetadataError` naming every problem,
 * before any device command runs.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { DeviceInfo } from '../types.js';
import { parsePlist, PlistError, type PlistValue } from '../core/plist.js';
import { withZip, ZipError } from '../core/zip.js';
import { assertAppId } from '../core/quote.js';

export interface IosAppMetadata {
  /** Where the metadata came from: an `.ipa` archive or an `.app` bundle directory. */
  format: 'ipa' | 'app';
  bundleId: string;
  /** CFBundleShortVersionString. */
  version?: string;
  /** CFBundleVersion. */
  build?: string;
  /** CFBundleExecutable: the app's process name (mitmdump's local capture mode targets it). */
  executable?: string;
  displayName?: string;
  /** MinimumOSVersion, e.g. `17.0`. */
  minimumOsVersion?: string;
  /** CFBundleSupportedPlatforms, e.g. `["iPhoneOS"]` or `["iPhoneSimulator"]`. */
  supportedPlatforms: string[];
  /** DTPlatformName from the build, e.g. `iphoneos` or `iphonesimulator`. */
  platformName?: string;
  /**
   * Which kind of target the build runs on, from the two fields above:
   * `iphoneos` (iPhone and iPad devices) or `iphonesimulator`; `other` for any
   * other platform (watchOS, tvOS, visionOS, Mac Catalyst, mixed); `unknown`
   * when the plist names no platform.
   */
  target: 'device' | 'simulator' | 'other' | 'unknown';
}

export class AppMetadataError extends Error {
  override readonly name = 'AppMetadataError';
  constructor(readonly file: string, readonly problems: readonly string[]) {
    super(`${basename(file)} cannot be installed: ${problems.join('; ')}`);
  }
}

const IPA_INFO_PLIST = /^Payload\/[^/]+\.app\/Info\.plist$/;
const MAX_INFO_PLIST = 4 * 1024 * 1024;

/** Read the metadata of an `.ipa` or an `.app` bundle. Throws `AppMetadataError` when the file is not a valid iOS app. */
export function readIosAppMetadata(path: string): IosAppMetadata {
  if (!existsSync(path)) throw new AppMetadataError(path, ['file not found']);
  let format: IosAppMetadata['format'];
  let plist: Buffer;
  try {
    if (statSync(path).isDirectory()) {
      if (!path.replace(/\/+$/, '').endsWith('.app')) throw new AppMetadataError(path, ['a directory must be an .app bundle']);
      format = 'app';
      const file = join(path, 'Info.plist');
      if (!existsSync(file)) throw new AppMetadataError(path, ['not a valid iOS app: Info.plist is missing']);
      if (statSync(file).size > MAX_INFO_PLIST) throw new AppMetadataError(path, ['Info.plist is too large']);
      plist = readFileSync(file);
    } else {
      format = 'ipa';
      plist = withZip(path, (zip) => {
        const matches = zip.entries().filter((e) => IPA_INFO_PLIST.test(e.name));
        if (matches.length !== 1) {
          throw new AppMetadataError(path, [matches.length === 0
            ? 'not a valid iOS app: no Payload/<name>.app/Info.plist in the archive'
            : `not a valid iOS app: ${matches.length} apps in Payload/`]);
        }
        return zip.extract(matches[0]!, MAX_INFO_PLIST);
      });
    }
  } catch (e) {
    if (e instanceof AppMetadataError) throw e;
    // RangeError: a read past a buffer that a bounds check missed; still a broken file.
    if (e instanceof ZipError || e instanceof RangeError) throw new AppMetadataError(path, [`not a valid iOS app: ${e.message}`]);
    throw e;
  }
  let info: PlistValue;
  try {
    info = parsePlist(plist);
  } catch (e) {
    if (e instanceof PlistError || e instanceof RangeError) throw new AppMetadataError(path, [`Info.plist is not a valid property list: ${e.message}`]);
    throw e;
  }
  if (!info || typeof info !== 'object' || Array.isArray(info) || info instanceof Date || Buffer.isBuffer(info)) {
    throw new AppMetadataError(path, ['Info.plist is not a dictionary']);
  }
  const dict = info as Record<string, PlistValue>;
  const str = (k: string): string | undefined => (typeof dict[k] === 'string' && dict[k] !== '' ? dict[k] : undefined);
  const bundleId = str('CFBundleIdentifier');
  if (!bundleId) throw new AppMetadataError(path, ['Info.plist has no CFBundleIdentifier']);
  const platforms = Array.isArray(dict['CFBundleSupportedPlatforms'])
    ? dict['CFBundleSupportedPlatforms'].filter((p): p is string => typeof p === 'string')
    : [];
  const platformName = str('DTPlatformName');
  return {
    format,
    bundleId,
    version: str('CFBundleShortVersionString'),
    build: str('CFBundleVersion'),
    ...(str('CFBundleExecutable') !== undefined ? { executable: str('CFBundleExecutable') } : {}),
    displayName: str('CFBundleDisplayName') ?? str('CFBundleName'),
    minimumOsVersion: str('MinimumOSVersion'),
    supportedPlatforms: platforms,
    platformName,
    target: targetOf(platforms, platformName),
  };
}

function targetOf(platforms: readonly string[], platformName: string | undefined): IosAppMetadata['target'] {
  const names = new Set([...platforms, ...(platformName ? [platformName] : [])].map((p) => p.toLowerCase()));
  if (names.size === 0) return 'unknown';
  if (names.size === 1 && names.has('iphoneos')) return 'device';
  if (names.size === 1 && names.has('iphonesimulator')) return 'simulator';
  return 'other';
}

/** Compare dotted version strings numerically (`17.10` > `17.9`). Missing parts count as 0. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split('.').map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }
  return 0;
}

export interface ValidateIosAppOptions {
  /** Refuse unless the file's bundle id is exactly this. */
  expectedBundleId?: string;
}

/**
 * Problems with installing `meta` (read from `file`) on `device`; empty when
 * it fits. An `.ipa` is a device archive, so it never fits a simulator.
 */
export function iosAppProblems(meta: IosAppMetadata, device: Pick<DeviceInfo, 'platform' | 'kind' | 'osVersion'>, opts: ValidateIosAppOptions = {}): string[] {
  const problems: string[] = [];
  if (device.platform !== 'ios') problems.push(`the target is an ${device.platform} device, not iOS`);
  const wantsSimulator = device.kind === 'simulator';
  if (meta.target === 'other') {
    const names = [...new Set([...meta.supportedPlatforms, ...(meta.platformName ? [meta.platformName] : [])])].join(', ');
    problems.push(`it is built for ${names}, not for iPhone or iPad (iphoneos or iphonesimulator)`);
  } else if (wantsSimulator && (meta.target === 'device' || meta.format === 'ipa')) {
    problems.push(meta.target === 'device'
      ? 'it is a device build (iphoneos); simulators need a build for iphonesimulator'
      : 'an .ipa is a device archive; simulators need the .app bundle built for iphonesimulator');
  } else if (!wantsSimulator && meta.target === 'simulator') {
    problems.push('it is a simulator build (iphonesimulator); real devices need a signed build for iphoneos');
  }
  if (meta.minimumOsVersion && device.osVersion && compareVersions(meta.minimumOsVersion, device.osVersion) > 0) {
    problems.push(`it needs iOS ${meta.minimumOsVersion} or newer, but the device runs iOS ${device.osVersion}`);
  }
  if (opts.expectedBundleId !== undefined && opts.expectedBundleId !== meta.bundleId) {
    problems.push(`its bundle id is ${meta.bundleId}, expected ${opts.expectedBundleId}`);
  }
  // Every later use of the id (launch, clearState's reinstall, adopting the install) checks it the
  // same way: a build whose id would fail there is refused here, before anything is installed.
  try {
    assertAppId(meta.bundleId);
  } catch {
    problems.push(`its bundle id ${JSON.stringify(meta.bundleId)} is not a valid app id (like com.example.app)`);
  }
  return problems;
}

/**
 * Read the file's metadata and throw `AppMetadataError` unless it can be
 * installed on `device`. This guards against mistakes (the wrong build, an
 * old device), not against an attacker: the file is read again by the install
 * tool, and only Info.plist is checked.
 */
export function validateIosApp(file: string, device: Pick<DeviceInfo, 'platform' | 'kind' | 'osVersion'>, opts: ValidateIosAppOptions = {}): IosAppMetadata {
  const meta = readIosAppMetadata(file);
  const problems = iosAppProblems(meta, device, opts);
  if (problems.length > 0) throw new AppMetadataError(file, problems);
  return meta;
}
