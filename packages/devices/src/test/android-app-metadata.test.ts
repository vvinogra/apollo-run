// Android APK metadata: the binary XML reader and the checks before an install (appolo-a2g.4).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AxmlError, axmlAttr, parseAxml } from '../core/axml.js';
import { androidAppProblems, readAndroidAppMetadata, validateAndroidApp, type AndroidAppMetadata } from '../android/app-metadata.js';
import { AppMetadataError } from '../ios/app-metadata.js';
import { makeZip, type ZipInput } from './fixtures-zip-plist.js';
import { ANDROID_NS, makeAxml, manifest } from './fixtures-axml.js';
import { testTempDir } from './helpers.js';

function apk(files: ZipInput[]): string {
  const dir = testTempDir('appolo-apk-');
  const path = join(dir, 'app.apk');
  writeFileSync(path, makeZip(files));
  return path;
}

const withManifest = (m: Parameters<typeof manifest>[0], extra: ZipInput[] = [], utf8 = false): string =>
  apk([{ name: 'AndroidManifest.xml', data: makeAxml(manifest(m), { utf8 }), deflate: true }, { name: 'classes.dex', data: 'dex' }, ...extra]);

test('binary XML: element tree, typed values, UTF-8 and UTF-16 string pools', () => {
  for (const utf8 of [false, true]) {
    const root = parseAxml(makeAxml(manifest({ pkg: 'com.example.ünïcode', versionCode: 42, versionName: '1.2.3', minSdk: 24, targetSdk: 35, debuggable: true }), { utf8 }));
    assert.equal(root.name, 'manifest');
    assert.equal(axmlAttr(root, 'package'), 'com.example.ünïcode');
    assert.equal(axmlAttr(root, 'versionCode', 0x0101021b), 42);
    assert.deepEqual(root.children.map((c) => c.name), ['uses-sdk', 'application']);
    const app = root.children[1]!;
    assert.equal(axmlAttr(app, 'debuggable'), true);
    assert.deepEqual(axmlAttr(app, 'label'), { ref: 0x7f0e0001 });
    assert.equal(app.attributes[0]!.ns, ANDROID_NS);
    assert.equal(app.children[0]!.name, 'activity');
  }
});

test('binary XML: obfuscated attribute names are found by framework resource id', () => {
  const root = parseAxml(makeAxml(manifest({ versionCode: 7, minSdk: 26, obfuscated: true })));
  assert.equal(axmlAttr(root, 'versionCode'), undefined, 'the name is gone');
  assert.equal(axmlAttr(root, 'versionCode', 0x0101021b), 7);
  assert.equal(axmlAttr(root.children[0]!, 'minSdkVersion', 0x0101020c), 26);
});

test('binary XML: broken input throws AxmlError, never hangs or reads out of range', () => {
  const good = makeAxml(manifest({ versionCode: 1, minSdk: 21 }));
  assert.throws(() => parseAxml(Buffer.from('<manifest/>')), AxmlError);
  assert.throws(() => parseAxml(Buffer.alloc(0)), AxmlError);
  for (const cut of [4, 8, 20, 60, good.length - 30, good.length - 1]) {
    assert.throws(() => parseAxml(good.subarray(0, cut)), (e: Error) => e instanceof AxmlError || e instanceof RangeError, `cut at ${cut}`);
  }
  // A chunk claiming size 0 (would loop forever) and a string index past the pool.
  const zeroSize = Buffer.from(good); zeroSize.writeUInt32LE(0, 8 + 4);
  assert.throws(() => parseAxml(zeroSize), AxmlError);
  // Flip every byte once in a region: any error must be an AxmlError (or RangeError), never a crash of another kind.
  for (let i = 8; i < Math.min(good.length, 400); i += 3) {
    const b = Buffer.from(good); b[i] = b[i]! ^ 0xff;
    try { parseAxml(b); } catch (e) { assert.ok(e instanceof AxmlError || e instanceof RangeError, `byte ${i}: ${String(e)}`); }
  }
});

test('APK metadata: package, versions, SDK levels, flags and native ABIs', () => {
  const meta = readAndroidAppMetadata(withManifest({ pkg: 'com.example.shop', versionCode: 1203, versionName: '1.2.3', minSdk: 26, targetSdk: 35, testOnly: true }, [
    { name: 'lib/arm64-v8a/libnative.so', data: 'elf' }, { name: 'lib/x86_64/libnative.so', data: 'elf' }, { name: 'lib/README', data: 'x' },
  ]));
  assert.deepEqual(meta, {
    packageName: 'com.example.shop', versionCode: 1203, versionName: '1.2.3', minSdk: 26, targetSdk: 35,
    nativeAbis: ['arm64-v8a', 'x86_64'], testOnly: true, debuggable: false,
  } satisfies AndroidAppMetadata);
  const bare = readAndroidAppMetadata(withManifest({}, [], true));
  assert.equal(bare.minSdk, 1, 'no uses-sdk means API 1');
  assert.deepEqual(bare.nativeAbis, []);
  assert.equal(readAndroidAppMetadata(withManifest({ minSdk: 'VanillaIceCream' })).minSdkCodename, 'VanillaIceCream');
  assert.equal(readAndroidAppMetadata(withManifest({ split: 'config.xxhdpi' })).splitName, 'config.xxhdpi');
});

test('APK metadata: not an APK, bundles and broken files are named', () => {
  const dir = testTempDir('appolo-apk-bad-');
  const reasons = (path: string): string => {
    try { readAndroidAppMetadata(path); } catch (e) { assert.ok(e instanceof AppMetadataError, String(e)); return e.message; }
    return 'no error';
  };
  assert.match(reasons(join(dir, 'missing.apk')), /file not found/);
  mkdirSync(join(dir, 'folder.apk'));
  assert.match(reasons(join(dir, 'folder.apk')), /directory is not an APK/);
  writeFileSync(join(dir, 'text.apk'), 'not a zip');
  assert.match(reasons(join(dir, 'text.apk')), /not a valid APK/);
  assert.match(reasons(apk([{ name: 'classes.dex', data: 'x' }])), /no AndroidManifest\.xml/);
  assert.match(reasons(apk([{ name: 'BundleConfig.pb', data: 'x' }, { name: 'base/manifest/AndroidManifest.xml', data: 'x' }])), /\.aab app bundle/);
  assert.match(reasons(apk([{ name: 'toc.pb', data: 'x' }, { name: 'splits/base-master.apk', data: 'x' }])), /\.apks split set/);
  assert.match(reasons(apk([{ name: 'AndroidManifest.xml', data: '<manifest package="x"/>' }])), /not valid binary XML/);
  assert.match(reasons(apk([{ name: 'AndroidManifest.xml', data: makeAxml({ name: 'resources' }) }])), /<resources>, not <manifest>/);
  assert.match(reasons(apk([{ name: 'AndroidManifest.xml', data: makeAxml({ name: 'manifest' }) }])), /no package name/);
});

const meta = (o: Partial<AndroidAppMetadata> = {}): AndroidAppMetadata => ({ packageName: 'com.example.app', minSdk: 24, nativeAbis: [], testOnly: false, debuggable: false, ...o });

test('APK checks: platform, API level, ABIs, package name and splits', () => {
  const phone = { platform: 'android' as const, apiLevel: 34, abis: ['arm64-v8a', 'armeabi-v7a', 'armeabi'] };
  assert.deepEqual(androidAppProblems(meta(), phone), []);
  assert.deepEqual(androidAppProblems(meta(), { platform: 'android' }), [], 'unknown API level and ABIs are not guessed');
  assert.match(androidAppProblems(meta(), { platform: 'ios' }).join(), /not Android/);
  assert.match(androidAppProblems(meta({ minSdk: 35 }), phone).join(), /needs Android API level 35 or newer, but the device has API level 34/);
  assert.deepEqual(androidAppProblems(meta({ minSdk: 34 }), phone), []);
  assert.match(androidAppProblems(meta({ minSdkCodename: 'Baklava' }), phone).join(), /preview SDK Baklava/);
  assert.match(androidAppProblems(meta({ nativeAbis: ['x86_64'] }), phone).join(), /built for x86_64, but the device supports arm64-v8a/);
  assert.deepEqual(androidAppProblems(meta({ nativeAbis: ['armeabi-v7a', 'x86'] }), phone), [], 'one shared ABI is enough');
  assert.match(androidAppProblems(meta(), phone, { expectedPackage: 'com.other' }).join(), /package name is com\.example\.app, expected com\.other/);
  assert.match(androidAppProblems(meta({ packageName: '--evil' }), phone).join(), /not a valid app id/);
  assert.match(androidAppProblems(meta({ splitName: 'config.arm64_v8a' }), phone).join(), /split APK/);
  // Every problem is listed, not just the first.
  assert.equal(androidAppProblems(meta({ minSdk: 99, nativeAbis: ['mips'] }), phone, { expectedPackage: 'x.y' }).length, 3);
});

test('validateAndroidApp throws one AppMetadataError naming every problem', () => {
  const path = withManifest({ pkg: 'com.example.app', minSdk: 33 }, [{ name: 'lib/x86/liba.so', data: 'elf' }]);
  assert.equal(validateAndroidApp(path, { platform: 'android', apiLevel: 33, abis: ['x86', 'x86_64'] }).packageName, 'com.example.app');
  assert.throws(() => validateAndroidApp(path, { platform: 'android', apiLevel: 30, abis: ['arm64-v8a'] }), (e: Error) =>
    e instanceof AppMetadataError && /app\.apk cannot be installed: it needs Android API level 33.*; its native code is built for x86/.test(e.message));
});
