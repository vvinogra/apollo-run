// AndroidDriver.installApp: the APK is checked against the device before adb install runs (appolo-a2g.4).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { DriverActionError } from '../types.js';
import { FakeHost, stripAdbPrefix } from '../testing/fakes.js';
import { makeZip, type ZipInput } from './fixtures-zip-plist.js';
import { makeAxml, manifest } from './fixtures-axml.js';
import { makeAndroid, testTempDir } from './helpers.js';

function apk(m: Parameters<typeof manifest>[0], extra: ZipInput[] = []): string {
  const path = join(testTempDir('apollo-apk-'), 'shop.apk');
  writeFileSync(path, makeZip([{ name: 'AndroidManifest.xml', data: makeAxml(manifest(m)), deflate: true }, ...extra]));
  return path;
}

/** A fake device with this API level, ABI list and codename. */
function device(props: { sdk?: string; abilist?: string; codename?: string } = {}): FakeHost {
  const host = new FakeHost();
  const values: Record<string, string | undefined> = {
    'ro.build.version.sdk': props.sdk ?? '34',
    'ro.product.cpu.abilist': props.abilist ?? 'arm64-v8a,armeabi-v7a,armeabi',
    'ro.build.version.codename': props.codename ?? 'REL',
  };
  host.hooks.push((call) => {
    const rest = stripAdbPrefix(call.args).rest;
    if (rest[0] === 'shell' && rest[1] === 'getprop' && rest[2]! in values) return { code: 0, stdout: `${values[rest[2]!] ?? ''}\n`, stderr: '' };
    return undefined;
  });
  return host;
}

const installs = (host: FakeHost): string[] => host.adbCommands().filter((c) => c.startsWith('install ') && c.endsWith('shop.apk'));

test('installApp checks the APK, then runs adb install -r without granting permissions', async () => {
  const host = device();
  const { driver } = makeAndroid({ host });
  await driver.start();
  const file = apk({ pkg: 'com.example.shop', versionCode: 120, versionName: '1.2.0', minSdk: 26 }, [{ name: 'lib/arm64-v8a/libx.so', data: 'elf' }]);
  assert.deepEqual(await driver.installApp(file, { expectedAppId: 'com.example.shop' }), { appId: 'com.example.shop', version: '1.2.0', build: '120' });
  assert.deepEqual(installs(host), [`install -r ${file}`]);
  // testOnly builds need -t.
  await driver.installApp(apk({ pkg: 'com.example.shop', testOnly: true }));
  assert.match(installs(host).at(-1)!, /^install -r -t /);
  await driver.dispose();
});

test('installApp refuses an APK that does not fit the device, before adb install', async () => {
  const host = device({ sdk: '30', abilist: 'x86_64,x86' });
  const { driver } = makeAndroid({ host });
  await driver.start();
  const cases: [string, RegExp][] = [
    [apk({ pkg: 'com.example.shop', minSdk: 33 }), /needs Android API level 33 or newer, but the device has API level 30/],
    [apk({ pkg: 'com.example.shop' }, [{ name: 'lib/arm64-v8a/libx.so', data: 'elf' }]), /built for arm64-v8a, but the device supports x86_64, x86/],
    [apk({ pkg: 'com.example.shop', isSplitRequired: true }), /universal APK/],
    [apk({ pkg: 'com.example.other' }), /expected com\.example\.shop/],
  ];
  for (const [file, re] of cases) {
    await assert.rejects(driver.installApp(file, { expectedAppId: 'com.example.shop' }), (e: Error) => e instanceof DriverActionError && /install_app/.test(e.message) && re.test(e.message), String(re));
  }
  assert.deepEqual(installs(host), [], 'nothing was installed');
  await driver.dispose();
});

test('installApp: a preview build installs on that preview; a locked lease installs only its app; adb failures are named', async () => {
  const host = device({ sdk: '35', codename: 'Baklava' });
  const { driver } = makeAndroid({ host });
  await driver.start();
  await driver.installApp(apk({ pkg: 'com.example.shop', minSdk: 'Baklava' }));
  assert.equal(installs(host).length, 1);

  driver.setLockedPackage('com.example.locked');
  await assert.rejects(driver.installApp(apk({ pkg: 'com.example.shop' })), /outside the locked app com\.example\.locked/);
  assert.equal(installs(host).length, 1);
  driver.setLockedPackage('com.example.shop');
  await driver.installApp(apk({ pkg: 'com.example.shop' }));
  assert.equal(installs(host).length, 2, 'a locked lease installs its own app');
  driver.setLockedPackage(undefined);

  host.hooks.unshift((call) => (stripAdbPrefix(call.args).rest[0] === 'install' && String(call.args.at(-1)).endsWith('shop.apk')
    ? { code: 0, stdout: 'Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE]', stderr: '' } : undefined));
  await assert.rejects(driver.installApp(apk({ pkg: 'com.example.shop' })), (e: Error) => e instanceof DriverActionError && /INSTALL_FAILED_UPDATE_INCOMPATIBLE.*uninstall the app first/.test(e.message));
  host.hooks.shift();
  host.hooks.unshift((call) => (stripAdbPrefix(call.args).rest[0] === 'install' && String(call.args.at(-1)).endsWith('shop.apk')
    ? { code: 1, stdout: '', stderr: 'adb: device offline' } : undefined));
  await assert.rejects(driver.installApp(apk({ pkg: 'com.example.shop' })), (e: Error) => e instanceof DriverActionError && /device offline/.test(e.message));
  await driver.dispose();
  await assert.rejects(driver.installApp(apk({ pkg: 'com.example.shop' })), /disposed/);
});

test('installApp does not guess when the device does not report its API level or ABIs', async () => {
  const host = device({ sdk: '', abilist: '' });
  const { driver } = makeAndroid({ host });
  await driver.start();
  await driver.installApp(apk({ pkg: 'com.example.shop', minSdk: 99 }, [{ name: 'lib/mips/libx.so', data: 'elf' }]));
  assert.equal(installs(host).length, 1);
  await driver.dispose();
});

test('installApp: getprop errors skip that check; a preview build then names the unknown codename; paths are absolute', async () => {
  const host = new FakeHost();
  host.hooks.push((call) => {
    const rest = stripAdbPrefix(call.args).rest;
    return rest[0] === 'shell' && rest[1] === 'getprop' && rest[2]?.startsWith('ro.') ? { code: 1, stdout: '', stderr: 'error: closed' } : undefined;
  });
  const { driver } = makeAndroid({ host });
  await driver.start();
  await assert.rejects(driver.installApp(apk({ pkg: 'com.example.shop', minSdk: 'Baklava' })), /did not report its codename/);
  const file = apk({ pkg: 'com.example.shop', minSdk: 99 });
  const rel = relative(process.cwd(), file);
  await driver.installApp(rel);
  assert.deepEqual(installs(host), [`install -r ${file}`], 'resolved to an absolute path');
  await driver.dispose();
});

test('installApp: an abort during the install is rethrown as is, not wrapped', async () => {
  const host = device();
  const { driver } = makeAndroid({ host });
  await driver.start();
  const controller = new AbortController();
  host.hooks.unshift((call) => {
    if (stripAdbPrefix(call.args).rest[0] !== 'install' || !String(call.args.at(-1)).endsWith('shop.apk')) return undefined;
    controller.abort(new Error('stopped'));
    return { code: 1, stdout: '', stderr: 'killed' };
  });
  await assert.rejects(driver.installApp(apk({ pkg: 'com.example.shop' }), { signal: controller.signal }), (e: Error) => !(e instanceof DriverActionError));
  await driver.dispose();
});
