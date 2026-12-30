// What a session changes on a device is put back when its driver is disposed (restore-device-state).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { SignalCleanup } from '../core/cleanup.js';
import { FakeHost, type FakeRpc, type RunCall, testPorts } from '../testing/fakes.js';
import { androidDevice, iosDevice, makeAndroid, makeIos, testTempDir } from './helpers.js';

const UDID = iosDevice.id;
const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });

/** An Android host whose device answers the reads a restore needs; `answers` maps the command after `shell`. */
function androidHost(answers: Record<string, string>): FakeHost {
  const host = new FakeHost();
  host.hooks.push((c: RunCall) => {
    const at = c.args.indexOf('shell');
    const out = at < 0 ? undefined : answers[c.args.slice(at + 1).join(' ')];
    return out === undefined ? undefined : ok(out);
  });
  return host;
}

/** A simulator whose `simctl` answers `answers` (the words after `simctl`, without the udid). */
function iosHost(answers: Record<string, { code: number; stdout: string; stderr: string }>): FakeHost {
  const host = new FakeHost();
  host.hooks.push((c: RunCall) => (c.file === 'xcrun' ? answers[c.args.slice(1).filter((a) => a !== UDID).join(' ')] : undefined));
  return host;
}

const changes = (commands: string[], re: RegExp): string[] => commands.filter((c) => re.test(c));

test('android: the night mode from before the first change is put back on release', async () => {
  const { driver, host } = makeAndroid({ host: androidHost({ 'cmd uimode night': 'Night mode: auto\n' }) });
  await driver.start();
  await driver.perform({ type: 'set_appearance', mode: 'dark' });
  await driver.perform({ type: 'set_appearance', mode: 'light' });
  assert.equal(changes(host.adbCommands(), /^shell cmd uimode night auto$/).length, 0, 'nothing is restored during the session');
  await driver.dispose();
  assert.deepEqual(changes(host.adbCommands(), /^shell cmd uimode night/), [
    'shell cmd uimode night', 'shell cmd uimode night yes', 'shell cmd uimode night no', 'shell cmd uimode night auto',
  ]);
});

test('android: rotation settings are put back, and one that was never set is deleted', async () => {
  const { driver, host, rpc } = makeAndroid({ host: androidHost({
    'settings get system accelerometer_rotation': '1\n',
    'settings get system user_rotation': 'null\n',
  }) });
  await driver.start();
  await driver.perform({ type: 'rotate', orientation: 'landscape' });
  assert.equal(rpc.methods().filter((m) => m === 'setOrientation').length, 1);
  await driver.dispose();
  // Once through the living driver's session, and again once the driver is stopped.
  const put = ['shell settings delete system user_rotation', 'shell settings put system accelerometer_rotation 1'];
  assert.deepEqual(changes(host.adbCommands(), /^shell settings (put|delete)/), [...put, ...put]);
});

/** An Android driver whose stored locale list follows what `setLocale` last wrote. */
function localeDevice(stored: string) {
  const host = androidHost({});
  host.hooks.push((c) => (c.args.join(' ').endsWith('shell settings get system system_locales') ? ok(`${stored}\n`) : undefined));
  const android = makeAndroid({ host });
  android.rpc.on('setLocale', (req) => { stored = (req as { locale: string }).locale; return { success: true }; });
  return android;
}

test('android: the system locales from before the first change are set again', async () => {
  const { driver, rpc } = localeDevice('en-GB,uk-UA');
  await driver.start();
  await driver.perform({ type: 'set_locale', locale: 'de-DE' });
  await driver.perform({ type: 'set_locale', locale: 'fr-FR' });
  await driver.dispose();
  assert.deepEqual(rpc.calls.filter((c) => c.method === 'setLocale').map((c) => c.req), [
    { locale: 'de-DE' }, { locale: 'fr-FR' }, { locale: 'en-GB,uk-UA' },
  ]);
});

test('android: a locale change that did not go through leaves nothing to restore', async () => {
  const { driver, rpc } = localeDevice('en-US');
  rpc.on('setLocale', () => ({ success: false, message: 'SetLocale failed: blocked' }));
  await driver.start();
  await assert.rejects(driver.perform({ type: 'set_locale', locale: 'de-DE' }), /blocked/);
  await driver.dispose();
  assert.equal(rpc.calls.filter((c) => c.method === 'setLocale').length, 1);
});

test('android: with no stored locale list, the locale property is what is put back', async () => {
  const host = androidHost({ 'getprop persist.sys.locale': '\n', 'getprop ro.product.locale': 'en-US\n' });
  // Never stored until it is changed.
  let stored = 'null';
  host.hooks.push((c) => (c.args.join(' ').endsWith('shell settings get system system_locales') ? ok(`${stored}\n`) : undefined));
  const { driver, rpc } = makeAndroid({ host });
  rpc.on('setLocale', (req) => { stored = (req as { locale: string }).locale; return { success: true }; });
  await driver.start();
  await driver.perform({ type: 'set_locale', locale: 'de-DE' });
  await driver.dispose();
  assert.deepEqual(rpc.calls.filter((c) => c.method === 'setLocale').at(-1)!.req, { locale: 'en-US' });
});

const DUMP = `  Package [com.example.app] (abc):
    install permissions:
      android.permission.INTERNET: granted=true
    User 0:
      runtime permissions:
        android.permission.CAMERA: granted=true, flags=[ USER_SENSITIVE_WHEN_GRANTED]
        android.permission.RECORD_AUDIO: granted=false, flags=[ USER_SET|USER_SENSITIVE_WHEN_GRANTED]
        android.permission.READ_CONTACTS: granted=false, flags=[ USER_SENSITIVE_WHEN_GRANTED]
`;

test('android: permissions go back to granted, denied or never asked', async () => {
  const { driver, rpc } = makeAndroid({ host: androidHost({ 'dumpsys package com.example.app': DUMP, 'getprop ro.build.version.sdk': '34\n' }) });
  await driver.start();
  await driver.perform({ type: 'set_permissions', appId: 'com.example.app', permissions: { camera: 'deny', microphone: 'grant' } });
  // Contacts are first changed by a launch; the camera is not read a second time.
  await driver.perform({ type: 'launch_app', appId: 'com.example.app', permissions: { camera: 'grant', 'android.permission.READ_CONTACTS': 'grant' } });
  const before = rpc.calls.filter((c) => c.method === 'setPermissions').length;
  await driver.dispose();
  const restored = rpc.calls.filter((c) => c.method === 'setPermissions').slice(before)
    .map((c) => (c.req as { permissions: Record<string, string> }).permissions);
  assert.deepEqual(Object.assign({}, ...restored), {
    'android.permission.CAMERA': 'allow',
    'android.permission.RECORD_AUDIO': 'deny',
    'android.permission.READ_CONTACTS': 'unset',
  });
});

test('android: nothing is read or restored by a session that changes no setting', async () => {
  const { driver, host, rpc } = makeAndroid();
  await driver.start();
  await driver.perform({ type: 'tap', target: { x: 1, y: 1 } });
  await driver.dispose();
  assert.deepEqual(changes(host.adbCommands(), /uimode|settings|system_locales|dumpsys package/), []);
  assert.ok(!rpc.methods().includes('setLocale'));
});

test('a value that cannot be read does not stop the change, and release says it was left changed', async () => {
  const { driver, host } = makeAndroid({ host: androidHost({ 'cmd uimode night': 'garbage\n' }) });
  await driver.start();
  await driver.perform({ type: 'set_appearance', mode: 'dark' });
  assert.ok(host.adbCommands().includes('shell cmd uimode night yes'));
  await assert.rejects(driver.dispose(), /restore appearance: left changed/);
});

test('nothing is restored once the lease is lost: the device belongs to another session', async () => {
  const lease = new AbortController();
  const { driver, host } = makeAndroid({ host: androidHost({ 'cmd uimode night': 'Night mode: no\n' }), leaseSignal: lease.signal });
  await driver.start();
  await driver.perform({ type: 'set_appearance', mode: 'dark' });
  lease.abort(new Error('lease lost'));
  await driver.dispose();
  assert.ok(!host.adbCommands().includes('shell cmd uimode night no'));
});

test('ios simulator: appearance, location and permissions are put back on release', async () => {
  const { driver, host } = makeIos({ host: iosHost({ 'ui appearance': ok('light\n') }) });
  await driver.start();
  await driver.perform({ type: 'set_appearance', mode: 'dark' });
  await driver.perform({ type: 'set_location', lat: 50.45, lon: 30.52 });
  await driver.perform({ type: 'set_location', lat: 1, lon: 2 });
  await driver.perform({ type: 'set_permissions', appId: 'com.example.app', permissions: { camera: 'grant', photos: 'deny' } });
  const before = host.simctlCommands().length;
  await driver.dispose();
  const after = host.simctlCommands().slice(before).filter((c) => / (ui|location|privacy) /.test(c));
  assert.deepEqual(after.sort(), [
    `simctl location ${UDID} clear`,
    `simctl privacy ${UDID} reset camera com.example.app`,
    `simctl privacy ${UDID} reset photos com.example.app`,
    `simctl ui ${UDID} appearance light`,
  ]);
});

test('ios simulator: the language list and locale are written back, and apps launched in the new language are stopped', async () => {
  const { driver, host } = makeIos({ host: iosHost({
    'spawn defaults read -g AppleLanguages': ok('(\n    "en-UA",\n    uk\n)\n'),
    'spawn defaults read -g AppleLocale': { code: 1, stdout: '', stderr: 'The domain/default pair of (.GlobalPreferences, AppleLocale) does not exist\n' },
  }) });
  await driver.start();
  await driver.perform({ type: 'launch_app', appId: 'com.example.before' });
  await driver.perform({ type: 'set_locale', locale: 'de-DE' });
  await driver.perform({ type: 'launch_app', appId: 'com.example.app' });
  const before = host.simctlCommands().length;
  await driver.dispose();
  const after = host.simctlCommands().slice(before);
  assert.ok(after.includes(`simctl spawn ${UDID} defaults write -g AppleLanguages -array en-UA uk`));
  assert.ok(after.includes(`simctl spawn ${UDID} defaults delete -g AppleLocale`));
  assert.ok(after.includes(`simctl terminate ${UDID} com.example.app`));
  assert.ok(!after.includes(`simctl terminate ${UDID} com.example.before`), 'an app launched before the change kept its language');
});

test('ios simulator: an app that cannot be stopped does not leave the others in the new language', async () => {
  const { driver, host } = makeIos({ host: iosHost({ 'terminate com.example.one': { code: 1, stdout: '', stderr: 'timed out\n' } }) });
  await driver.start();
  await driver.perform({ type: 'set_locale', locale: 'de-DE' });
  await driver.perform({ type: 'launch_app', appId: 'com.example.one' });
  await driver.perform({ type: 'launch_app', appId: 'com.example.two' });
  await assert.rejects(driver.dispose(), /com\.example\.one: .*timed out/);
  assert.ok(host.simctlCommands().includes(`simctl terminate ${UDID} com.example.two`));
});

test('android: a custom night mode of an older release is put back', async () => {
  const { driver, host } = makeAndroid({ host: androidHost({ 'cmd uimode night': 'Night mode: custom\n' }) });
  await driver.start();
  await driver.perform({ type: 'set_appearance', mode: 'dark' });
  await driver.dispose();
  assert.equal(host.adbCommands().filter((c) => c === 'shell cmd uimode night custom').length, 1);
});

test('ios simulator: rotation is put back by the runner', async () => {
  const { driver, rpc } = makeIos();
  rpc.on('setOrientation', () => ({ success: true, orientation: 'Landscape' }));
  await driver.start();
  await driver.perform({ type: 'rotate', orientation: 'landscape' });
  await driver.perform({ type: 'rotate', orientation: 'portrait' });
  await driver.dispose();
  assert.deepEqual(rpc.calls.filter((c) => c.method === 'setOrientation').map((c) => (c.req as { orientation: string }).orientation),
    ['ORIENTATION_LANDSCAPE', 'ORIENTATION_PORTRAIT', 'ORIENTATION_UNSPECIFIED']);
});

test('ios simulator: a runner that restarted keeps the orientation from before, so release still asks for it', async () => {
  const { driver, rpc } = makeIos();
  await driver.start();
  await driver.perform({ type: 'rotate', orientation: 'landscape' });
  rpc.on('tap', () => { throw Object.assign(new Error('gone'), { code: 14 }); });
  await assert.rejects(driver.perform({ type: 'tap', target: { x: 1, y: 1 } }), /restarted/);
  await driver.dispose();
  assert.equal((rpc.calls.filter((c) => c.method === 'setOrientation').at(-1)?.req as { orientation: string }).orientation, 'ORIENTATION_UNSPECIFIED');
});

test('ios simulator: a runner that died before release is replaced, so the orientation is still put back', async () => {
  const { driver, rpc, host } = makeIos();
  await driver.start();
  await driver.perform({ type: 'rotate', orientation: 'landscape' });
  // Dead until a new one is connected.
  const connects = rpc.connects;
  const gone = (): void => { if (rpc.connects === connects) throw Object.assign(new Error('gone'), { code: 14 }); };
  rpc.on('getDriverInfo', () => { gone(); return { success: true, protocolVersion: 'apollo.driver/1', platform: '', osVersion: '', hierarchyReady: true, capabilities: [], deviceId: rpc.deviceId ?? UDID }; });
  rpc.on('setOrientation', () => { gone(); return { success: true, orientation: 'Portrait' }; });
  await driver.dispose();
  assert.equal(host.spawned.filter((c) => c.args.includes('--console')).length, 2);
});

test('ios simulator: a port another session took before release does not keep the orientation from being put back (appolo-n2y.85)', async () => {
  const { driver, rpc, host } = makeIos();
  await driver.start();
  await driver.perform({ type: 'rotate', orientation: 'landscape' });
  // Refused until a new one is connected: another session's driver answers on the port.
  const connects = rpc.connects;
  const refused = (): void => { if (rpc.connects === connects) throw Object.assign(new Error('UNAUTHENTICATED'), { code: 16 }); };
  rpc.on('getDriverInfo', () => { refused(); return { success: true, protocolVersion: 'apollo.driver/1', platform: '', osVersion: '', hierarchyReady: true, capabilities: [], deviceId: rpc.deviceId ?? UDID }; });
  rpc.on('setOrientation', () => { refused(); return { success: true, orientation: 'Portrait' }; });
  const orientations = (): number => rpc.calls.filter((c) => c.method === 'setOrientation').length;
  const before = orientations();
  await driver.dispose();
  assert.equal(host.spawned.filter((c) => c.args.includes('--console')).length, 2);
  assert.equal(orientations() - before, 1, 'the driver is replaced before the restore, not after it is refused');
});

test('ios simulator: release starts no driver when it has nothing to put back through one', async () => {
  const { driver, rpc, host } = makeIos();
  await driver.start();
  await driver.perform({ type: 'set_appearance', mode: 'dark' });
  const before = rpc.calls.length;
  await driver.dispose().catch(() => undefined);
  assert.deepEqual(rpc.calls.slice(before), []);
  assert.equal(host.spawned.filter((c) => c.args.includes('--console')).length, 1);
});

test('ios simulator: a Face ID enrollment the session made is undone, one that was there stays', async () => {
  for (const [state, undone] of [['0', true], ['1', false]] as const) {
    const { driver, host } = makeIos({ host: iosHost({
      'spawn notifyutil -g com.apple.BiometricKit.enrollmentChanged': ok(`com.apple.BiometricKit.enrollmentChanged ${state}\n`),
    }) });
    await driver.start();
    await driver.perform({ type: 'biometric', result: 'enroll' });
    const before = host.simctlCommands().length;
    await driver.dispose();
    const after = host.simctlCommands().slice(before).filter((c) => c.includes('notifyutil'));
    assert.deepEqual(after, undone ? [
      `simctl spawn ${UDID} notifyutil -s com.apple.BiometricKit.enrollmentChanged 0`,
      `simctl spawn ${UDID} notifyutil -p com.apple.BiometricKit.enrollmentChanged`,
    ] : []);
  }
});

test('permission names: location_when_in_use and motion work on Android as they do on the iOS simulator', async () => {
  const { driver, rpc } = makeAndroid({ host: androidHost({}) });
  await driver.start();
  await driver.perform({ type: 'set_permissions', appId: 'com.example.app', permissions: { location_when_in_use: 'grant', motion: 'deny' } });
  const req = rpc.calls.filter((c) => c.method === 'setPermissions').at(-1)?.req as { permissions: Record<string, string> };
  assert.deepEqual(req.permissions, {
    'android.permission.ACCESS_FINE_LOCATION': 'allow',
    'android.permission.ACCESS_COARSE_LOCATION': 'allow',
    'android.permission.ACTIVITY_RECOGNITION': 'deny',
  });
  await assert.rejects(driver.perform({ type: 'set_permissions', appId: 'com.example.app', permissions: { siri: 'grant' } }),
    /unknown permission siri on Android: use bluetooth, calendar, .*location_when_in_use.*motion/);
  await driver.dispose();
});

test('permission names: one iOS does not have fails the whole list before anything changes', async () => {
  const { driver, host } = makeIos();
  await driver.start();
  await assert.rejects(driver.perform({ type: 'set_permissions', appId: 'com.example.app', permissions: { camera: 'grant', sms: 'grant' } }),
    /permission sms cannot be set on the iOS simulator: use calendar, camera, contacts, location, location_when_in_use/);
  assert.deepEqual(host.simctlCommands().filter((c) => c.includes(' privacy ')), []);
  await driver.dispose();
});

test('set_locale: iOS says that a running app keeps its language; Android changes it at once', async () => {
  const ios = makeIos({ host: iosHost({}) });
  await ios.driver.start();
  const result = await ios.driver.perform({ type: 'set_locale', locale: 'de-DE' });
  assert.match(result?.note ?? '', /an app that is already running keeps its language until it is launched again/);
  assert.equal(await ios.driver.perform({ type: 'home' }), undefined);
  await ios.driver.dispose();
  const android = makeAndroid({ host: androidHost({}) });
  await android.driver.start();
  assert.equal(await android.driver.perform({ type: 'set_locale', locale: 'de-DE' }), undefined);
  await android.driver.dispose();
});

/** An Android driver on a device whose mock location app-op follows what `appops set` last wrote. */
function mockLocationDevice(before: string, capabilities = ['reset_location'], uidMode?: string) {
  let mode = before;
  const host = androidHost({});
  host.hooks.push((c) => {
    const line = c.args.join(' ');
    const uidLine = uidMode === undefined ? '' : `Uid mode: MOCK_LOCATION: ${uidMode}\n`;
    // Without an entry of its own the package is in the op's default mode, which API 34 names.
    if (line.includes('appops get app.apollo.android android:mock_location')) return ok(uidLine + (mode === 'unset' ? 'No operations.\nDefault mode: deny\n' : mode === 'bare' ? 'No operations.\n' : `MOCK_LOCATION: ${mode}; time=+1s ago\n`));
    const set = /appops set app\.apollo\.android android:mock_location (\w+)$/.exec(line);
    if (!set) return undefined;
    mode = set[1]!;
    return ok();
  });
  const android = makeAndroid({ host });
  const rpc: FakeRpc = android.rpc;
  rpc.on('getDriverInfo', () => ({ success: true, protocolVersion: 'apollo.driver/1', platform: '', osVersion: '', hierarchyReady: true, capabilities, deviceId: androidDevice.id }));
  const resets: string[] = [];
  rpc.on('setLocation', (req) => {
    if ((req as { reset?: boolean }).reset) resets.push(mode);
    return { success: true };
  });
  return { ...android, mode: () => mode, resets };
}

test('android: a mocked location is reset on release, then the mock location app-op is put back', async () => {
  for (const [before, after] of [['deny', 'deny'], ['unset', 'deny'], ['bare', 'deny'], ['allow', 'allow']] as const) {
    const { driver, rpc, mode, resets } = mockLocationDevice(before);
    await driver.start();
    await driver.perform({ type: 'set_location', lat: 50.45, lon: 30.52 });
    await driver.perform({ type: 'set_location', lat: 1, lon: 2 });
    assert.deepEqual(resets, [], 'nothing is restored during the session');
    await driver.dispose();
    assert.deepEqual(rpc.calls.filter((c) => c.method === 'setLocation').map((c) => c.req), [
      { latitude: 50.45, longitude: 30.52 }, { latitude: 1, longitude: 2 }, { latitude: 0, longitude: 0, reset: true },
    ], before);
    // The provider can only be removed while the app-op allows it, so the app-op goes back last.
    assert.deepEqual(resets, ['allow'], before);
    assert.equal(mode(), after, before);
  }
});

test('android: a driver that died before release is replaced, so the mocked location is still removed', async () => {
  const { driver, rpc, resets, mode } = mockLocationDevice('deny');
  await driver.start();
  await driver.perform({ type: 'set_location', lat: 50.45, lon: 30.52 });
  // Dead until a new one is connected.
  const connects = rpc.connects;
  const gone = (): void => { if (rpc.connects === connects) throw Object.assign(new Error('gone'), { code: 14 }); };
  rpc.on('getDriverInfo', () => { gone(); return { success: true, protocolVersion: 'apollo.driver/1', platform: '', osVersion: '', hierarchyReady: true, capabilities: ['reset_location'], deviceId: androidDevice.id }; });
  rpc.on('setLocation', (req) => { gone(); if ((req as { reset?: boolean }).reset) resets.push(mode()); return { success: true }; });
  await driver.dispose();
  assert.deepEqual(resets, ['allow']);
  assert.equal(mode(), 'deny');
});

test('android: a uid-wide app-op mode that overrides the package\'s allow fails set_location', async () => {
  // A stored `default` overrides too: the emulator then ignores the mock without an error.
  for (const uid of ['ignore', 'default', 'foreground']) {
    const { driver, rpc, mode } = mockLocationDevice('deny', ['reset_location'], uid);
    await driver.start();
    await assert.rejects(driver.perform({ type: 'set_location', lat: 50.45, lon: 30.52 }), new RegExp(`could not be allowed to mock locations.*Uid mode: ${uid}.*appops reset app\\.apollo\\.android`, 's'));
    // Nothing was mocked: the release has only the app-op to put back, and reports no failure.
    await driver.dispose();
    assert.ok(!rpc.methods().includes('setLocation'), uid);
    assert.equal(mode(), 'deny', uid);
  }
});

test('android: a uid-wide mode of allow lets set_location through', async () => {
  const { driver, rpc } = mockLocationDevice('deny', ['reset_location'], 'allow');
  await driver.start();
  await driver.perform({ type: 'set_location', lat: 50.45, lon: 30.52 });
  await driver.dispose();
  assert.equal(rpc.methods().filter((m) => m === 'setLocation').length, 2);
});

test('android: a phone that refuses appops set reports no release failure, as nothing was changed', async () => {
  for (const before of ['deny', 'unset']) {
    const { driver, host } = mockLocationDevice(before);
    host.hooks.unshift((c) => (c.args.join(' ').includes('appops set') ? { code: 255, stdout: '', stderr: 'java.lang.SecurityException: uid 2000 does not have MANAGE_APP_OPS_MODES' } : undefined));
    await driver.start();
    await assert.rejects(driver.perform({ type: 'set_location', lat: 50.45, lon: 30.52 }), /could not be allowed to mock locations/);
    await driver.dispose();
  }
});

test('android: an appops read that fails at release still puts the app-op back', async () => {
  for (const [before, after] of [['deny', 'deny'], ['unset', 'deny'], ['bare', 'deny'], ['allow', 'allow']] as const) {
    const { driver, host, mode, resets } = mockLocationDevice(before);
    await driver.start();
    await driver.perform({ type: 'set_location', lat: 50.45, lon: 30.52 });
    // The read after the location was reset: the one that decides whether anything needs writing.
    host.hooks.unshift((c) => (resets.length > 0 && c.args.join(' ').includes('appops get') ? { code: 1, stdout: '', stderr: 'error: closed' } : undefined));
    await driver.dispose();
    assert.equal(mode(), after, before);
  }
});

test('android: a session that sets no location never touches the mock location app-op', async () => {
  const { driver, host } = makeAndroid();
  await driver.start();
  await driver.dispose();
  assert.deepEqual(changes(host.adbCommands(), /appops/), []);
});

test('android: a driver that cannot reset a mocked location is never sent the reset, and says so', async () => {
  const { driver, rpc, resets, mode } = mockLocationDevice('deny', []);
  await driver.start();
  await driver.perform({ type: 'set_location', lat: 50.45, lon: 30.52 });
  await assert.rejects(driver.dispose(), /mock location.*cannot reset/s);
  assert.equal(rpc.methods().filter((m) => m === 'setLocation').length, 1);
  assert.deepEqual(resets, []);
  assert.equal(mode(), 'deny', 'the app-op is put back all the same');
});

test('ios simulator: Ctrl-C replaces a runner that died before it puts the orientation back', async () => {
  const { driver, rpc, host, sig } = makeIos();
  await driver.start();
  await driver.perform({ type: 'rotate', orientation: 'landscape' });
  // Dead until a new one is connected.
  const connects = rpc.connects;
  const gone = (): void => { if (rpc.connects === connects) throw Object.assign(new Error('gone'), { code: 14 }); };
  rpc.on('getDriverInfo', () => { gone(); return { success: true, protocolVersion: 'apollo.driver/1', platform: '', osVersion: '', hierarchyReady: true, capabilities: [], deviceId: rpc.deviceId ?? UDID }; });
  rpc.on('setOrientation', () => { gone(); return { success: true, orientation: 'Portrait' }; });
  await sig.signals.handle('SIGINT');
  assert.equal((rpc.calls.filter((c) => c.method === 'setOrientation').at(-1)?.req as { orientation: string }).orientation, 'ORIENTATION_UNSPECIFIED');
  assert.equal(host.spawned.filter((c) => c.args.includes('--console')).length, 2);
  assert.ok(host.spawned.every((c) => c.hasExited()), 'the new runner is stopped too');
  // The release that follows may still reset the device.
  await driver.dispose({ reset: true });
});

test('ios simulator: where Ctrl-C ends the process, a slow restart of the runner does not hold back the cleanup', async (t) => {
  const exit = t.mock.method(process, 'exit', (() => {}) as never);
  const said: string[] = [];
  const signals = new SignalCleanup(new EventEmitter() as unknown as NodeJS.Process, undefined, 2_000, (m) => said.push(m));
  const { driver, rpc, tempRoot } = makeIos({ signals, readinessTimeoutMs: 8_000 });
  await driver.start();
  await driver.perform({ type: 'rotate', orientation: 'landscape' });
  // Dead, and the runner that would replace it never gets ready.
  const gone = (): never => { throw Object.assign(new Error('gone'), { code: 14 }); };
  rpc.on('getDriverInfo', gone);
  rpc.on('getHierarchy', gone);
  rpc.on('setOrientation', gone);
  await signals.handle('SIGINT');
  assert.deepEqual(readdirSync(tempRoot), [], 'cleaned up before the process exits');
  assert.equal(exit.mock.callCount(), 1);
  assert.match(said.join('\n'), /restore orientation/);
  await driver.dispose().catch(() => undefined);
});

test('ios simulator: Ctrl-C while a release is restoring waits for that restore before it stops the runner', async (t) => {
  t.mock.method(process, 'exit', (() => {}) as never);
  const signals = new SignalCleanup(new EventEmitter() as unknown as NodeJS.Process, undefined, 2_000, () => {});
  const { driver, rpc, host } = makeIos({ signals });
  await driver.start();
  await driver.perform({ type: 'rotate', orientation: 'landscape' });
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let asked!: () => void;
  const restoring = new Promise<void>((r) => { asked = r; });
  const terminated: boolean[] = [];
  const from = host.simctlCommands().length;
  rpc.on('setOrientation', async () => {
    asked();
    await held;
    terminated.push(host.simctlCommands().slice(from).some((c) => c.startsWith(`simctl terminate ${UDID}`)));
    return { success: true, orientation: 'Portrait' };
  });
  const disposing = driver.dispose();
  await restoring;
  const handled = signals.handle('SIGINT');
  await new Promise((r) => setTimeout(r, 50));
  release();
  await handled;
  await disposing;
  assert.deepEqual(terminated, [false]);
});

test('ios simulator: Ctrl-C releases what needs no driver while a dead runner is replaced, and a second one ends that wait', async () => {
  const said: string[] = [];
  const signals = new SignalCleanup(new EventEmitter() as unknown as NodeJS.Process, () => {}, 20_000, (m) => said.push(m));
  const { driver, rpc, host, tempRoot } = makeIos({ signals, readinessTimeoutMs: 6_000, host: iosHost({ 'ui appearance': ok('light\n') }) });
  await driver.start();
  await driver.perform({ type: 'set_appearance', mode: 'dark' });
  await driver.perform({ type: 'rotate', orientation: 'landscape' });
  // Dead, and the runner that would replace it never gets ready.
  const dead = (): never => { throw Object.assign(new Error('gone'), { code: 14 }); };
  for (const method of ['getDriverInfo', 'getHierarchy', 'setOrientation'] as const) rpc.on(method, dead);
  const handled = signals.handle('SIGINT');
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(host.simctlCommands().includes(`simctl ui ${UDID} appearance light`), 'what needs no driver is restored at once');
  const second = Date.now();
  signals.hurry();
  await handled;
  assert.ok(Date.now() - second < 2_000, 'the replacement is not waited for any more');
  assert.deepEqual(readdirSync(tempRoot), []);
  assert.ok(host.spawned.every((c) => c.hasExited()));
  assert.match(said.join('\n'), /restore orientation/);
  await driver.dispose().catch(() => undefined);
});

test('ios simulator: a restore that fails on Ctrl-C is reported once, by the release', async () => {
  // The release runs together with the signal's cleanup, or after it.
  for (const together of [true, false]) {
    const said: string[] = [];
    const signals = new SignalCleanup(new EventEmitter() as unknown as NodeJS.Process, () => {}, 10_000, (m) => said.push(m));
    const host = iosHost({ 'ui appearance': ok('light\n'), 'ui appearance light': { code: 1, stdout: '', stderr: 'no such luck' } });
    const { driver } = makeIos({ signals, host });
    await driver.start();
    await driver.perform({ type: 'set_appearance', mode: 'dark' });
    const handled = signals.handle('SIGINT');
    if (!together) await handled;
    await assert.rejects(driver.dispose(), /restore appearance: .*no such luck/s, `together: ${together}`);
    await handled;
    assert.deepEqual(said, [], `together: ${together}`);
  }
});

test('ios simulator: what Ctrl-C cannot clean up of a driver still starting is printed', async () => {
  const said: string[] = [];
  const signals = new SignalCleanup(new EventEmitter() as unknown as NodeJS.Process, () => {}, 10_000, (m) => said.push(m));
  const made = testPorts();
  const ports = { allocate: made.allocate.bind(made), release: async () => { throw new Error('the port stays taken'); } } as unknown as typeof made;
  const { driver, rpc } = makeIos({ signals, ports, readinessTimeoutMs: 6_000 });
  rpc.on('getHierarchy', () => { throw Object.assign(new Error('not yet'), { code: 14 }); });
  const started = assert.rejects(driver.start(), /cancelled|aborted/);
  await new Promise((r) => setTimeout(r, 200));
  await signals.handle('SIGINT');
  await started;
  assert.match(said.join('\n'), /cleanup port: the port stays taken/);
});

// ---- A driver that dies or hangs while release is restoring ----

const runners = (host: FakeHost): number => host.spawned.filter((c) => c.args.includes('--console')).length;

/** Answers until `broke` is called, then throws `fault` until a new driver is connected. */
function breaking(rpc: FakeRpc, fault: () => Error, deviceId: string, capabilities: string[] = []) {
  const connects = rpc.connects;
  let broken = false;
  const check = (): void => { if (broken && rpc.connects === connects) throw fault(); };
  rpc.on('getDriverInfo', () => { check(); return { success: true, protocolVersion: 'apollo.driver/1', platform: '', osVersion: '', hierarchyReady: true, capabilities, deviceId }; });
  return (): void => { broken = true; check(); };
}

const gone = (): Error => Object.assign(new Error('14 UNAVAILABLE: Connection dropped'), { code: 14 });
const stuck = (): Error => Object.assign(new Error('4 DEADLINE_EXCEEDED'), { code: 4 });

test('ios simulator: a runner that dies or hangs while release is restoring is replaced, and the restore is made', async () => {
  for (const [name, fault] of [['dies', gone], ['hangs', stuck]] as const) {
    const { driver, rpc, host } = makeIos();
    await driver.start();
    await driver.perform({ type: 'rotate', orientation: 'landscape' });
    const broke = breaking(rpc, fault, UDID);
    const restored: string[] = [];
    rpc.on('setOrientation', (req) => {
      broke();
      restored.push((req as { orientation: string }).orientation);
      return { success: true, orientation: 'Portrait' };
    });
    await driver.dispose();
    assert.deepEqual(restored, ['ORIENTATION_UNSPECIFIED'], name);
    assert.equal(runners(host), 2, name);
  }
});

test('ios simulator: a restore that a living runner refuses is reported, and no second runner is started', async () => {
  const { driver, rpc, host } = makeIos();
  await driver.start();
  await driver.perform({ type: 'rotate', orientation: 'landscape' });
  const before = rpc.calls.length;
  rpc.on('setOrientation', () => ({ success: false, message: 'not supported', orientation: '' }));
  await assert.rejects(driver.dispose(), /restore orientation: .*not supported/);
  assert.equal(rpc.calls.slice(before).filter((c) => c.method === 'setOrientation').length, 1);
  assert.equal(runners(host), 1);
});

test('a second dispose leaves the runner up until the first has restored', async () => {
  const { driver, rpc, host } = makeIos();
  await driver.start();
  await driver.perform({ type: 'rotate', orientation: 'landscape' });
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  const terminated: boolean[] = [];
  const from = host.simctlCommands().length;
  rpc.on('setOrientation', async () => {
    await held;
    terminated.push(host.simctlCommands().slice(from).some((c) => c.startsWith(`simctl terminate ${UDID}`)));
    return { success: true, orientation: 'Portrait' };
  });
  const both = Promise.all([driver.dispose(), driver.dispose()]);
  await new Promise((r) => setTimeout(r, 20));
  release();
  await both;
  assert.deepEqual(terminated, [false]);
});

test('Ctrl-C in a host that goes on replaces a runner that dies while restoring', async () => {
  const { driver, rpc, host, sig } = makeIos();
  await driver.start();
  await driver.perform({ type: 'rotate', orientation: 'landscape' });
  const broke = breaking(rpc, gone, UDID);
  let restored = 0;
  rpc.on('setOrientation', () => { broke(); restored++; return { success: true, orientation: 'Portrait' }; });
  await sig.signals.handle('SIGINT');
  assert.equal(restored, 1);
  assert.equal(runners(host), 2);
  await driver.dispose();
});

test('android: a driver that dies while release is removing the mocked location is replaced, and it is removed', async () => {
  const { driver, rpc, mode } = mockLocationDevice('deny');
  await driver.start();
  await driver.perform({ type: 'set_location', lat: 50.45, lon: 30.52 });
  const broke = breaking(rpc, gone, androidDevice.id, ['reset_location']);
  const resets: string[] = [];
  rpc.on('setLocation', () => { broke(); resets.push(mode()); return { success: true }; });
  await driver.dispose();
  assert.deepEqual(resets, ['allow']);
  assert.equal(mode(), 'deny');
});

test('ios: a runner the cleanup has not reached yet is killed before a second signal ends the process', async () => {
  let release = (): void => {};
  const host = new FakeHost();
  const signals = new SignalCleanup(new EventEmitter() as unknown as NodeJS.Process, () => {}, 20_000, () => {});
  const { driver } = makeIos({ host, signals });
  await driver.start();
  await driver.perform({ type: 'set_appearance', mode: 'dark' });
  // Putting it back hangs, so the cleanup does not get to the runner.
  host.hooks.push(async (c: RunCall) => {
    if (c.args.includes('appearance') && c.args.includes('light')) await new Promise<void>((r) => { release = r; });
    return undefined;
  });
  const handled = signals.handle('SIGINT');
  await new Promise((r) => setTimeout(r, 50));
  const runners = host.spawned.filter((child) => child.args.includes('launch'));
  assert.equal(runners.length, 1);
  assert.equal(runners[0]!.hasExited(), false);
  signals.hurry();
  signals.killNow();
  assert.deepEqual(runners[0]!.signals, ['SIGKILL']);
  release();
  await handled;
  await driver.dispose();
});

test('a recorder and a log stream are killed before a second signal ends the process', async () => {
  for (const make of [() => makeAndroid(), () => makeIos()]) {
    const { driver, host, sig } = make();
    const dir = testTempDir('apollo-captured-');
    await driver.start();
    await driver.startRecording(join(dir, 'screen.mp4'));
    await driver.startLogCapture(join(dir, 'device.log'));
    sig.signals.killNow();
    assert.deepEqual(host.spawned.filter((child) => !child.hasExited()).map((child) => child.args.join(' ')), [], driver.device.platform);
    await driver.dispose().catch(() => undefined);
  }
});

// ---- The locale and permissions are changed by the driver, so their restores need it ----

/**
 * An Android session that rotated and changed the locale or the camera permission, and with `mocked`
 * a location too, under a registry like the run's: a signal does not end the process.
 */
async function changedSession(change: 'locale' | 'permission', mocked: boolean) {
  const said: string[] = [];
  const signals = new SignalCleanup(new EventEmitter() as unknown as NodeJS.Process, () => {}, 20_000, (m) => said.push(m));
  let value = change === 'locale' ? 'en-US' : 'allow';
  const host = androidHost({
    'dumpsys package com.example.app': DUMP,
    'settings get system user_rotation': '0\n',
    'settings get system accelerometer_rotation': '1\n',
  });
  host.hooks.push((c) => (c.args.join(' ').endsWith('shell settings get system system_locales') ? ok(`${change === 'locale' ? value : 'en-US'}\n`) : undefined));
  const { driver, rpc } = makeAndroid({ host, signals });
  /** Set by a test: what every driver call below does before it answers. */
  const before: { call?: (method: string) => Promise<void> } = {};
  for (const method of ['getDriverInfo', 'setLocale', 'setPermissions', 'setLocation'] as const) {
    rpc.on(method, async (req) => {
      await before.call?.(method);
      if (method === 'getDriverInfo') return { success: true, capabilities: ['reset_location'], deviceId: androidDevice.id };
      if (method === 'setLocale') value = (req as { locale: string }).locale;
      if (method === 'setPermissions') value = (req as { permissions: Record<string, string> }).permissions['android.permission.CAMERA']!;
      return { success: true };
    });
  }
  await driver.start();
  await driver.perform({ type: 'rotate', orientation: 'landscape' });
  await driver.perform(change === 'locale'
    ? { type: 'set_locale', locale: 'de-DE' }
    : { type: 'set_permissions', appId: 'com.example.app', permissions: { camera: 'deny' } });
  if (mocked) await driver.perform({ type: 'set_location', lat: 1, lon: 2 });
  const stops = (): number => host.adbCommands().filter((c) => c.includes('force-stop app.apollo.android')).length;
  const atStart = stops();
  return {
    driver, rpc, host, signals, said, before,
    method: change === 'locale' ? 'setLocale' : 'setPermissions',
    value: () => value,
    stopped: () => stops() > atStart,
  };
}

for (const change of ['locale', 'permission'] as const) {
  for (const mocked of [false, true]) {
    const beside = `${mocked ? 'with' : 'without'} a mocked location`;

    test(`android: Ctrl-C with a dead driver still puts the ${change} back, ${beside}`, async () => {
      const s = await changedSession(change, mocked);
      // Dead until the host has connected to another driver.
      const next = s.rpc.connects + 1;
      s.before.call = async () => { if (s.rpc.connects < next) throw Object.assign(new Error('gone'), { code: 14 }); };
      await s.signals.handle('SIGINT');
      await s.driver.dispose();
      assert.equal(s.value(), change === 'locale' ? 'en-US' : 'allow');
      assert.deepEqual(s.said, []);
    });

    test(`android: a second Ctrl-C ends the wait for a ${change} a hung driver does not put back, ${beside}`, async () => {
      const s = await changedSession(change, mocked);
      let answer = (): void => {};
      const held = new Promise<void>((resolve) => { answer = resolve; });
      s.before.call = async (method) => { if (method === s.method) await held; };
      const handled = s.signals.handle('SIGINT');
      await new Promise((r) => setTimeout(r, 100));
      s.signals.hurry();
      const second = Date.now();
      await handled;
      assert.ok(Date.now() - second < 2_500, 'the hung driver is not waited for');
      assert.ok(s.stopped(), 'the driver is stopped');
      assert.equal(s.host.forwards.size, 0);
      assert.ok(s.host.adbCommands().includes('shell settings put system accelerometer_rotation 1'), 'the rotation is put back');
      assert.match(s.said.join('\n'), change === 'locale' ? /restore system locales/ : /restore permissions of com\.example\.app/);
      answer();
      await s.driver.dispose().catch(() => undefined);
    });
  }

  test(`android: one Ctrl-C with a mocked location puts the ${change} back before the driver is stopped`, async () => {
    const s = await changedSession(change, true);
    let stoppedUnderIt: boolean | undefined;
    s.before.call = async (method) => {
      if (method !== s.method) return;
      await new Promise((r) => setTimeout(r, 100));
      stoppedUnderIt = s.stopped();
    };
    const handled = s.signals.handle('SIGINT');
    await s.driver.dispose();
    await handled;
    assert.equal(stoppedUnderIt, false);
  });
}
