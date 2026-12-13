import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AdbShellPolicy, CommandNotAllowed, adbShellArgs, assertAllowedAdbShell, assertDeepLink, assertPackageName,
  isPackageName, quoteForDeviceShell,
} from './adb-policy.js';

const allowed: string[][] = [
  ['am', 'start', '-W', '-n', 'com.example.app/.MainActivity'],
  ['am', 'start', '-W', '-n', 'com.example.app/com.example.app.ui.Main', '-e', 'user', 'alice smith', '--ez', 'debug', 'true'],
  ['am', 'start', '-W', '-a', 'android.intent.action.VIEW', '-d', 'myapp://item/42?a=1&b=2'],
  ['am', 'force-stop', 'com.example.app'],
  ['am', 'broadcast', '-a', 'android.intent.action.AIRPLANE_MODE', '--ez', 'state', 'true'],
  ['pm', 'grant', 'com.example.app', 'android.permission.CAMERA'],
  ['pm', 'revoke', 'com.example.app', 'android.permission.ACCESS_FINE_LOCATION'],
  ['pm', 'clear', 'com.example.app'],
  ['pm', 'path', 'com.example.app'],
  ['pm', 'list', 'packages'],
  ['pm', 'list', 'packages', '-3'],
  ['input', 'keyevent', 'KEYCODE_BACK'],
  ['input', 'keyevent', '66'],
  ['input', 'text', 'hello world; $(id)'],
  ['input', 'tap', '100', '200'],
  ['input', 'swipe', '100', '800', '100', '200', '300'],
  ['settings', 'put', 'system', 'system_locales', 'de-DE'],
  ['settings', 'put', 'secure', 'ui_night_mode', '2'],
  ['settings', 'put', 'global', 'window_animation_scale', '0'],
  ['settings', 'put', 'global', 'animator_duration_scale', '0.5'],
  ['settings', 'get', 'system', 'user_rotation'],
  ['wm', 'size'], ['wm', 'size', '1080x1920'], ['wm', 'size', 'reset'], ['wm', 'density', '420'],
  ['getprop'], ['getprop', 'ro.build.version.sdk'],
  ['dumpsys', 'window', 'windows'], ['dumpsys', 'activity', 'top'], ['dumpsys', 'package', 'com.example.app'],
  ['screencap', '-p'],
  ['cmd', 'uimode', 'night', 'yes'], ['cmd', 'uimode', 'night', 'no'],
  ['monkey', '-p', 'com.example.app', '-c', 'android.intent.category.LAUNCHER', '1'],
  ['pidof', 'com.example.app'],
  ['svc', 'wifi', 'disable'],
];

test('allows the fixed set of device commands', () => {
  for (const a of allowed) assert.doesNotThrow(() => assertAllowedAdbShell(a), a.join(' '));
});

const denied: string[][] = [
  [],
  ['rm', '-rf', '/sdcard'],
  ['sh', '-c', 'id'],
  ['su'],
  ['monkey', '-p', 'com.app; rm -rf /', '-c', 'android.intent.category.LAUNCHER', '1'], // artemis #55
  ['am', 'force-stop', 'com.app && reboot'],
  ['am', 'force-stop', '$(id)'],
  ['am', 'start', '-a', 'android.intent.action.VIEW', '-d', 'https://x.test/a b'],
  ['am', 'start', '-a', 'android.intent.action.VIEW', '-d', "https://x.test/'$(id)'"],
  ['am', 'start', '-a', 'android.intent.action.VIEW', '-d', 'file:///data/data/x'],
  ['am', 'start', '-a', 'android.intent.action.VIEW'], // no target
  ['am', 'start', '-n', 'com.app/.Main', '--user', '0'],
  ['am', 'instrument', 'com.app'],
  ['pm', 'uninstall', 'com.example.app'],
  ['pm', 'install', '/sdcard/x.apk'],
  ['pm', 'grant', 'com.app', 'android.permission.CAMERA; id'],
  ['input', 'tap', '1', 'x'],
  ['input', 'tap', '1', '2', '3'],
  ['input', 'text', 'line1\nreboot'],
  ['input', 'keyevent', 'KEYCODE_BACK;id'],
  ['settings', 'put', 'secure', 'adb_enabled', '0'],
  ['settings', 'put', 'global', 'window_animation_scale', '1; reboot'],
  ['settings', 'put', 'system', 'toString', '1'],
  ['settings', 'delete', 'global', 'window_animation_scale'],
  ['wm', 'size', '1080x1920;id'],
  ['getprop', 'ro.x;id'],
  ['dumpsys'],
  ['dumpsys', 'package', '$(id)'],
  ['screencap', '-p', '/sdcard/x.png'],
  ['cmd', 'uimode', 'night', 'auto'],
  ['cmd', 'package', 'uninstall', 'dev.mobile.maestro'],
  ['input', 'text', 'a\0b'],
];

test('everything else throws CommandNotAllowed', () => {
  for (const a of denied) assert.throws(() => assertAllowedAdbShell(a), CommandNotAllowed, JSON.stringify(a));
});

test('package names follow the Java package grammar', () => {
  assert.ok(isPackageName('com.example.app'));
  assert.ok(isPackageName('org.x_y.App2'));
  for (const bad of ['com', 'com.', '.com.x', '1com.x', 'com.1x', 'com.app; rm -rf /', 'com.app/x', 'com..x', '']) {
    assert.equal(isPackageName(bad), false, bad);
  }
  assert.throws(() => assertPackageName('com.app; rm -rf /'), CommandNotAllowed);
});

test('deep links reject whitespace, quotes, shell metacharacters and local schemes', () => {
  assert.equal(assertDeepLink('https://example.com/p?q=1&r=2#frag'), 'https://example.com/p?q=1&r=2#frag');
  for (const bad of ['no-scheme', 'https://x/`id`', 'https://x/$HOME', 'https://x/a|b', 'https://x/a"b', 'https://x/a\tb',
    'javascript:alert(1)', 'file:///etc/passwd', 'content://x/y', '']) {
    assert.throws(() => assertDeepLink(bad), CommandNotAllowed, bad);
  }
});

test('locked package keeps the agent inside the app under test (artemis #259)', () => {
  const p = new AdbShellPolicy({ lockedPackage: 'com.example.app' });
  assert.doesNotThrow(() => p.check(['am', 'force-stop', 'com.example.app']));
  assert.doesNotThrow(() => p.check(['pm', 'list', 'packages']));
  assert.throws(() => p.check(['am', 'force-stop', 'com.android.settings']), CommandNotAllowed);
  assert.throws(() => p.check(['am', 'start', '-n', 'com.android.settings/.Settings']), CommandNotAllowed);
  assert.throws(() => p.check(['pm', 'clear', 'com.other.app']), CommandNotAllowed);
  assert.throws(() => new AdbShellPolicy({ lockedPackage: 'bad name' }), CommandNotAllowed);
});

test('adbShellArgs validates and quotes each word for the device shell', () => {
  assert.deepEqual(adbShellArgs(['am', 'force-stop', 'com.example.app']), ['shell', 'am', 'force-stop', 'com.example.app']);
  assert.deepEqual(adbShellArgs(['input', 'text', "it's $(id)"]), ['shell', 'input', 'text', `'it'\\''s $(id)'`]);
  assert.equal(quoteForDeviceShell('myapp://x?a=1&b=2'), `'myapp://x?a=1&b=2'`);
  assert.throws(() => adbShellArgs(['reboot']), CommandNotAllowed);
});

test('quoted words survive a real POSIX shell as one literal argument', { skip: process.platform === 'win32' }, async () => {
  // Simulate the device side: sh -c "<joined words>" then print argv.
  const { run } = await import('./process.js');
  const words = ['printf', '%s\\n', "it's $(id) `id`; & | > x"];
  const joined = words.map(quoteForDeviceShell).join(' ');
  // eslint-disable-next-line no-restricted-syntax -- deliberately simulates the device-side sh that adb shell uses
  const r = await run('sh', ['-c', joined]);
  assert.equal(r.stdout, "it's $(id) `id`; & | > x\n");
});
