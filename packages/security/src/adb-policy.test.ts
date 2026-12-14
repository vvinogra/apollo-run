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
  ['svc', 'data', 'enable'],
  ['dumpsys', 'fingerprint'],
  ['am', 'get-current-user'],
  ['cmd', 'package', 'query-receivers', '-a', 'com.example.app.DEBUG_PUSH', '-p', 'com.example.app'],
  ['cmd', 'notification', 'post', '-t', 'Sale today', 'appolo', 'Everything is 50% off; $(id)'],
  ['am', 'broadcast', '-p', 'com.example.app', '-a', 'com.example.app.DEBUG_PUSH'],
  ['am', 'broadcast', '-p', 'com.example.app', '-a', 'com.example.app.DEBUG_PUSH', '--es', 'title', 'Hi there', '--es', 'body', '', '--es', 'deal.id', '42'],
  ['am', 'broadcast', '-a', 'android.intent.action.MEDIA_SCANNER_SCAN_FILE', '-d', 'file:///sdcard/Pictures/appolo/qr-1.png', '-p', 'com.android.providers.media.module'],
  ['settings', 'put', 'global', 'http_proxy', '127.0.0.1:65535'],
  ['content', 'call', '--uri', 'content://media', '--method', 'scan_volume', '--arg', 'external_primary'],
  ['content', 'query', '--uri', 'content://media/external/images/media', '--projection', '_display_name', '--where', "_display_name='appolo-0123456789abcdef.png'"],
  ['settings', 'put', 'global', 'http_proxy', '127.0.0.1:8080'],
  ['settings', 'put', 'global', 'http_proxy', ':0'],
  ['settings', 'get', 'global', 'http_proxy'],
];

test('allows the fixed set of device commands', () => {
  for (const a of allowed) assert.doesNotThrow(() => assertAllowedAdbShell(a), a.join(' '));
});

const denied: string[][] = [
  [],
  ['dumpsys', 'fingerprint', '--proto'],
  ['cmd', 'notification', 'post', '-t', 'T', 'other', 'body'],
  ['cmd', 'notification', 'post', '-t', 'T', 'appolo', '--help'],
  ['cmd', 'notification', 'post', '-t', 'line\nbreak', 'appolo', 'b'],
  ['cmd', 'notification', 'post', '-t', 'T', 'appolo', 'x'.repeat(1025)],
  ['am', 'broadcast', '-a', 'com.example.app.DEBUG_PUSH'], // no -p: any receiver could get it
  ['am', 'broadcast', '-p', 'bad name', '-a', 'com.example.app.DEBUG_PUSH'],
  ['am', 'broadcast', '-p', 'com.example.app', '-a', 'com.example.app.DEBUG_PUSH', '--es', 'k'],
  ['am', 'broadcast', '-p', 'com.example.app', '-a', 'com.example.app.DEBUG_PUSH', '--ei', 'k', '1'],
  ['am', 'broadcast', '-p', 'com.example.app', '-a', 'com.example.app.DEBUG_PUSH', '--es', 'k', 'a\nb'],
  ['am', 'broadcast', '-a', 'android.intent.action.MEDIA_SCANNER_SCAN_FILE', '-d', 'file:///sdcard/Download/x.png'],
  ['am', 'broadcast', '-a', 'android.intent.action.MEDIA_SCANNER_SCAN_FILE', '-d', 'file:///sdcard/Pictures/appolo/../x.png'],
  ['am', 'broadcast', '-a', 'android.intent.action.MEDIA_SCANNER_SCAN_FILE', '-d', 'file:///sdcard/Pictures/appolo/x.sh'],
  ['content', 'call', '--uri', 'content://media', '--method', 'delete', '--arg', 'external_primary'],
  ['content', 'query', '--uri', 'content://media'],
  ['content', 'query', '--uri', 'content://media/external/images/media', '--projection', '_display_name', '--where', "_display_name='x.png' OR 1=1"],
  ['content', 'query', '--uri', 'content://media/external/images/media', '--projection', '_display_name', '--where', "_display_name='a'||'b.png'"],
  ['content', 'query', '--uri', 'content://media/external/images/media', '--projection', '_display_name', '--where', "_display_name='x.sh'"],
  ['content', 'query', '--uri', 'content://media/external/file', '--projection', '_display_name', '--where', "_display_name='x.png'"],
  ['content', 'query', '--uri', 'content://media/external/images/media', '--projection', '_data', '--where', "_display_name='x.png'"],
  ['settings', 'put', 'global', 'http_proxy', '10.0.2.2:8080'],
  ['settings', 'put', 'global', 'http_proxy', 'evil.example:80'],
  ['settings', 'put', 'global', 'http_proxy', '127.0.0.1:0'],
  ['settings', 'put', 'global', 'http_proxy', '127.0.0.1:65536'],
  ['settings', 'put', 'global', 'http_proxy', '127.0.0.1:99999'],
  ['am', 'broadcast', '-a', 'android.intent.action.MEDIA_SCANNER_SCAN_FILE', '-d', 'file:///sdcard/Pictures/appolo/qr-1.png'],
  ['am', 'broadcast', '-a', 'android.intent.action.MEDIA_SCANNER_SCAN_FILE', '-d', 'file:///sdcard/Pictures/appolo/qr-1.png', '-p', 'com.evil.app'],
  ['cmd', 'notification', 'post', '-t', 'T', 'appolo', 'a\u0085b'],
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
  ['pm', 'grant', 'com.example.app', 'android.permission.CAMERA'], // the driver RPC does this, verified
  ['pm', 'revoke', 'com.example.app', 'android.permission.ACCESS_FINE_LOCATION'],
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

test('locked package: deep links must be pinned to the locked app and use an allowed scheme', () => {
  const p = new AdbShellPolicy({ lockedPackage: 'com.mine.app', allowedSchemes: ['mineapp'] });
  // Reviewer proof cases: each opened another app or the dialer/store.
  for (const bad of [
    ['am', 'start', '-d', 'otherapp://x'],
    ['am', 'start', '-a', 'android.intent.action.VIEW', '-d', 'https://evil.example/x'],
    ['am', 'start', '-d', 'tel:123'],
    ['am', 'start', '-n', 'com.mine.app/.A', '-d', 'market://details?id=x'],
    ['am', 'start', '-p', 'com.mine.app', '-d', 'intent://x#Intent,component=com.other/.A,end'],
    ['am', 'start', '-p', 'com.mine.app', '-d', 'sms:123'],
    ['am', 'start', '-p', 'com.mine.app', '-d', 'otherapp://x'],
    ['am', 'start', '-p', 'com.mine.app', '-n', 'com.other.app/.A', '-d', 'https://x'],
  ]) assert.throws(() => p.check(bad), CommandNotAllowed, bad.join(' '));
  for (const good of [
    ['am', 'start', '-W', '-a', 'android.intent.action.VIEW', '-d', 'https://example.com/x', '-p', 'com.mine.app'],
    ['am', 'start', '-n', 'com.mine.app/.Main', '-d', 'mineapp://item/1'],
    ['am', 'start', '-n', 'com.mine.app/.Main'],
  ]) assert.doesNotThrow(() => p.check(good), good.join(' '));
  // Unlocked policy keeps the plain scheme blocklist only.
  assert.doesNotThrow(() => assertAllowedAdbShell(['am', 'start', '-d', 'otherapp://x']));
  // Schemes that leave the app cannot be allow-listed.
  for (const s of ['intent', 'market', 'tel', 'file', 'javascript', 'bad scheme']) {
    assert.throws(() => new AdbShellPolicy({ lockedPackage: 'com.mine.app', allowedSchemes: [s] }), CommandNotAllowed, s);
  }
});

test('helper packages stay usable under a lock; withLock keeps helpers and schemes', () => {
  const base = new AdbShellPolicy({ helperPackages: ['app.appolo.android', 'app.appolo.android.test'], allowedSchemes: ['mineapp'] });
  const p = base.withLock('com.mine.app');
  assert.equal(p.lockedPackage, 'com.mine.app');
  assert.doesNotThrow(() => p.check(['am', 'force-stop', 'app.appolo.android.test']));
  assert.doesNotThrow(() => p.check(['pidof', 'app.appolo.android']));
  assert.doesNotThrow(() => p.check(['am', 'start', '-p', 'com.mine.app', '-d', 'mineapp://x']));
  assert.throws(() => p.check(['am', 'force-stop', 'com.other.app']), CommandNotAllowed);
  assert.equal(p.withLock(undefined).lockedPackage, undefined);
});

test('the exact appops and am instrument shapes the Android driver uses are allowed, nothing looser', () => {
  const instrument = ['am', 'instrument', '-w', '-e', 'port', '47100', '-e', 'token', 'a'.repeat(48), '-e', 'deviceId', 'emulator-5554',
    '-e', 'class', 'app.appolo.android.AppoloDriverTest#testDriver', 'app.appolo.android.test/androidx.test.runner.AndroidJUnitRunner'];
  assert.doesNotThrow(() => assertAllowedAdbShell(instrument));
  assert.doesNotThrow(() => assertAllowedAdbShell(['appops', 'set', 'app.appolo.android', 'android:mock_location', 'allow']));
  const variants: string[][] = [
    instrument.slice(0, -1),
    [...instrument.slice(0, -1), 'com.evil/androidx.test.runner.AndroidJUnitRunner'],
    instrument.map((w) => (w === '47100' ? '0' : w)),
    instrument.map((w) => (w === 'emulator-5554' ? 'x;reboot' : w)),
    instrument.map((w) => (w.startsWith('aaaa') ? 'not-hex' : w)),
    instrument.map((w) => (w.includes('#testDriver') ? 'com.evil.Test' : w)),
    ['appops', 'set', 'app.appolo.android', 'android:camera', 'allow'],
    ['appops', 'set', 'app.appolo.android;id', 'android:mock_location', 'allow'],
    ['appops', 'reset'],
  ];
  for (const v of variants) assert.throws(() => assertAllowedAdbShell(v), CommandNotAllowed, v.join(' '));
});

test('input text: text starting with "-" is refused so `input` cannot read it as an option (appolo-hs2.9)', () => {
  for (const t of ['-5', '--help', '-h', '- x']) {
    assert.throws(() => assertAllowedAdbShell(['input', 'text', t]), (e: unknown) =>
      e instanceof CommandNotAllowed && /EnterText/.test(e.message), t);
  }
  assert.doesNotThrow(() => assertAllowedAdbShell(['input', 'text', 'hello']));
  assert.doesNotThrow(() => assertAllowedAdbShell(['input', 'text', 'a-5']));
});

test('input text: spaces are quoted once for the device shell, never re-encoded as %s', () => {
  assert.deepEqual(adbShellArgs(['input', 'text', 'hello world']), ['shell', 'input', 'text', `'hello world'`]);
  assert.deepEqual(adbShellArgs(['input', 'text', 'hello%sworld']), ['shell', 'input', 'text', 'hello%sworld']);
});

test('app broadcasts are checked against the lock', () => {
  const p = new AdbShellPolicy({ lockedPackage: 'com.example.app' });
  assert.doesNotThrow(() => p.check(['am', 'broadcast', '-p', 'com.example.app', '-a', 'com.example.app.DEBUG_PUSH']));
  assert.throws(() => p.check(['am', 'broadcast', '-p', 'com.other.app', '-a', 'com.other.app.DEBUG_PUSH']), /outside the locked app/);
  const withHelper = new AdbShellPolicy({ lockedPackage: 'com.example.app', helperPackages: ['app.appolo.android'] });
  assert.doesNotThrow(() => withHelper.check(['am', 'broadcast', '-p', 'app.appolo.android', '-a', 'app.appolo.android.PING']));
});

test('media paths stay in the appolo folder', async () => {
  const { androidMediaPath } = await import('./adb-policy.js');
  assert.equal(androidMediaPath('qr.png'), '/sdcard/Pictures/appolo/qr.png');
  for (const bad of ['../qr.png', 'a/b.png', 'qr.sh', '.hidden.png', 'q r.png', '']) assert.throws(() => androidMediaPath(bad), CommandNotAllowed, bad);
});
