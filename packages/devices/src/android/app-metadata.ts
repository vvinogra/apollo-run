/**
 * Read and check an Android app's metadata before installing it, the Android
 * counterpart of ios/app-metadata.ts (asked for in finalrun issues #103 and
 * #112; written here, not ported): package name, versions, SDK levels, native
 * ABIs. `AndroidManifest.xml` is read from the APK with our zip reader and
 * binary XML reader, on any OS. A failed check throws `AppMetadataError`
 * naming every problem, before any device command runs.
 */
import { existsSync, statSync } from 'node:fs';
import type { DeviceInfo } from '../types.js';
import { AxmlError, axmlAttr, parseAxml, type AxmlValue } from '../core/axml.js';
import { withZip, ZipError } from '../core/zip.js';
import { assertAppId } from '../core/quote.js';
import { AppMetadataError } from '../ios/app-metadata.js';

export interface AndroidAppMetadata {
  packageName: string;
  /** android:versionCode (the lower 32 bits; versionCodeMajor is not read). */
  versionCode?: number;
  versionName?: string;
  /**
   * android:minSdkVersion; 1 when the manifest gives none, as Android assumes. Undefined when it is
   * a resource reference (not resolved here) or a preview codename: the API level is then not checked.
   */
  minSdk?: number;
  targetSdk?: number;
  /** Set when minSdkVersion is a preview codename (e.g. `VanillaIceCream`): installs only on that preview. */
  minSdkCodename?: string;
  /** ABIs with native code in the APK (`lib/<abi>/*.so`); empty when the app has none. */
  nativeAbis: string[];
  /** android:testOnly: `adb install` needs `-t`. */
  testOnly: boolean;
  debuggable: boolean;
  /** The `split` attribute: this APK is a split of another app, not installable alone. */
  splitName?: string;
  /**
   * The base APK of a split set that needs its splits (`isSplitRequired`, `requiredSplitTypes`
   * or the Play `com.android.vending.splits.required` meta-data): not installable alone.
   */
  requiresSplits: boolean;
}

/** Framework attribute ids (android.R.attr), stable even when attribute names are obfuscated. */
const ATTR = {
  versionCode: 0x0101021b,
  versionName: 0x0101021c,
  minSdkVersion: 0x0101020c,
  targetSdkVersion: 0x01010270,
  debuggable: 0x0101000f,
  testOnly: 0x01010272,
  isSplitRequired: 0x01010591,
  requiredSplitTypes: 0x0101064e,
  name: 0x01010003,
  value: 0x01010024,
} as const;

const MAX_MANIFEST = 8 * 1024 * 1024;
const NATIVE_LIB = /^lib\/([^/]+)\/[^/]+\.so$/;

const asInt = (v: AxmlValue | undefined): number | undefined => {
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && /^\d+$/.test(v)) return Number.parseInt(v, 10);
  return undefined;
};
const asString = (v: AxmlValue | undefined): string | undefined => (typeof v === 'string' && v !== '' ? v : typeof v === 'number' ? String(v) : undefined);

/** Read the metadata of an `.apk`. Throws `AppMetadataError` when the file is not an installable APK. */
export function readAndroidAppMetadata(path: string): AndroidAppMetadata {
  if (!existsSync(path)) throw new AppMetadataError(path, ['file not found']);
  if (statSync(path).isDirectory()) throw new AppMetadataError(path, ['a directory is not an APK']);
  let manifest: Buffer;
  let nativeAbis: string[];
  try {
    ({ manifest, nativeAbis } = withZip(path, (zip) => {
      const entries = zip.entries();
      const names = new Set(entries.map((e) => e.name));
      const manifests = entries.filter((e) => e.name === 'AndroidManifest.xml');
      // Android refuses archives with duplicate names; reading one of them would check the wrong file.
      if (manifests.length > 1) throw new AppMetadataError(path, ['not a valid APK: duplicate AndroidManifest.xml entries']);
      const entry = manifests[0];
      if (!entry) {
        if (names.has('BundleConfig.pb') || names.has('base/manifest/AndroidManifest.xml')) {
          throw new AppMetadataError(path, ['an .aab app bundle cannot be installed directly; build an APK (or universal APK with bundletool) instead']);
        }
        if (names.has('toc.pb')) {
          throw new AppMetadataError(path, ['an .apks split set cannot be installed directly; build a universal APK with bundletool instead']);
        }
        throw new AppMetadataError(path, ['not a valid APK: no AndroidManifest.xml in the archive']);
      }
      const abis = new Set<string>();
      for (const e of entries) {
        const m = NATIVE_LIB.exec(e.name);
        if (m) abis.add(m[1]!);
      }
      return { manifest: zip.extract(entry, MAX_MANIFEST), nativeAbis: [...abis].sort() };
    }));
  } catch (e) {
    if (e instanceof AppMetadataError) throw e;
    if (e instanceof ZipError || e instanceof RangeError) throw new AppMetadataError(path, [`not a valid APK: ${e.message}`]);
    throw e;
  }
  let root;
  try {
    root = parseAxml(manifest);
  } catch (e) {
    if (e instanceof AxmlError || e instanceof RangeError) throw new AppMetadataError(path, [`AndroidManifest.xml is not valid binary XML: ${e.message}`]);
    throw e;
  }
  if (root.name !== 'manifest') throw new AppMetadataError(path, [`AndroidManifest.xml starts with <${root.name}>, not <manifest>`]);
  const packageName = asString(axmlAttr(root, 'package'));
  if (!packageName) throw new AppMetadataError(path, ['AndroidManifest.xml has no package name']);
  const usesSdk = root.children.find((c) => c.name === 'uses-sdk');
  const app = root.children.find((c) => c.name === 'application');
  const minRaw = usesSdk ? axmlAttr(usesSdk, 'minSdkVersion', ATTR.minSdkVersion) : undefined;
  const minSdk = minRaw === undefined ? 1 : asInt(minRaw);
  const codename = minSdk === undefined && typeof minRaw === 'string' && minRaw !== '' ? minRaw : undefined;
  const code = asInt(axmlAttr(root, 'versionCode', ATTR.versionCode));
  const versionCode = code === undefined ? undefined : code >>> 0;
  const metaData = app ? app.children.filter((c) => c.name === 'meta-data') : [];
  const requiresSplits = (app ? axmlAttr(app, 'isSplitRequired', ATTR.isSplitRequired) === true : false)
    || asString(axmlAttr(root, 'requiredSplitTypes', ATTR.requiredSplitTypes)) !== undefined
    || metaData.some((m) => axmlAttr(m, 'name', ATTR.name) === 'com.android.vending.splits.required' && axmlAttr(m, 'value', ATTR.value) === true);
  const targetSdk = usesSdk ? asInt(axmlAttr(usesSdk, 'targetSdkVersion', ATTR.targetSdkVersion)) : undefined;
  const versionName = asString(axmlAttr(root, 'versionName', ATTR.versionName));
  const splitName = asString(axmlAttr(root, 'split'));
  return {
    packageName,
    ...(versionCode !== undefined ? { versionCode } : {}),
    ...(versionName !== undefined ? { versionName } : {}),
    ...(minSdk !== undefined ? { minSdk } : {}),
    ...(targetSdk !== undefined ? { targetSdk } : {}),
    ...(codename ? { minSdkCodename: codename } : {}),
    nativeAbis,
    testOnly: app ? axmlAttr(app, 'testOnly', ATTR.testOnly) === true : false,
    debuggable: app ? axmlAttr(app, 'debuggable', ATTR.debuggable) === true : false,
    ...(splitName !== undefined ? { splitName } : {}),
    requiresSplits,
  };
}

/** What the APK checks need to know about the device: its API level and supported ABIs (`ro.product.cpu.abilist`). */
export interface AndroidTarget extends Pick<DeviceInfo, 'platform'> {
  apiLevel?: number;
  /** `ro.build.version.codename` on a preview build (`REL` on releases). */
  codename?: string;
  abis?: readonly string[];
}

export interface ValidateAndroidAppOptions {
  /** Refuse unless the file's package name is exactly this. */
  expectedPackage?: string;
}

/** Problems with installing `meta` on `device`; empty when it fits. */
export function androidAppProblems(meta: AndroidAppMetadata, device: AndroidTarget, opts: ValidateAndroidAppOptions = {}): string[] {
  const problems: string[] = [];
  if (device.platform !== 'android') problems.push(`the target is an ${device.platform} device, not Android`);
  if (meta.splitName) problems.push(`it is a split APK (${meta.splitName}) that only installs together with its base APK`);
  if (meta.requiresSplits) problems.push('it is the base APK of a split set and needs its split APKs; build a universal APK (bundletool --mode=universal) instead');
  if (meta.minSdkCodename) {
    if (device.codename !== meta.minSdkCodename) {
      const runs = device.codename === undefined ? ' (the device did not report its codename)'
        : device.codename !== 'REL' ? ` (the device runs ${device.codename})` : '';
      problems.push(`it is built against the preview SDK ${meta.minSdkCodename} and installs only on that preview${runs}`);
    }
  } else if (device.apiLevel !== undefined && meta.minSdk !== undefined && meta.minSdk > device.apiLevel) {
    problems.push(`it needs Android API level ${meta.minSdk} or newer, but the device has API level ${device.apiLevel}`);
  }
  if (meta.nativeAbis.length > 0 && device.abis && device.abis.length > 0 && !meta.nativeAbis.some((a) => device.abis!.includes(a))) {
    problems.push(`its native code is built for ${meta.nativeAbis.join(', ')}, but the device supports ${device.abis.join(', ')}`);
  }
  if (opts.expectedPackage !== undefined && opts.expectedPackage !== meta.packageName) {
    problems.push(`its package name is ${meta.packageName}, expected ${opts.expectedPackage}`);
  }
  // Every later use of the package name (launch, clear state, the package lock) checks it the same way.
  try {
    assertAppId(meta.packageName);
  } catch {
    problems.push(`its package name ${JSON.stringify(meta.packageName)} is not a valid app id (like com.example.app)`);
  }
  return problems;
}

/**
 * Read the APK's metadata and throw `AppMetadataError` unless it can be
 * installed on `device`. Guards against mistakes (the wrong build, an old
 * device), not an attacker: `adb install` reads the file again.
 */
export function validateAndroidApp(file: string, device: AndroidTarget, opts: ValidateAndroidAppOptions = {}): AndroidAppMetadata {
  const meta = readAndroidAppMetadata(file);
  const problems = androidAppProblems(meta, device, opts);
  if (problems.length > 0) throw new AppMetadataError(file, problems);
  return meta;
}
