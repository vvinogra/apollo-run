import { test } from 'node:test';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Adb } from '../android/adb.js';
import assert from 'node:assert/strict';
import { FINGER_HOLD_MS, fingerprintEnrolled, isWirelessAdbSerial } from '../android/AndroidDriver.js';
import { FakeClock, FakeHost } from '../testing/fakes.js';
import { DriverActionError, DriverNotReadyError } from '../types.js';
import { androidDevice, makeAndroid, makeIos, testTempDir } from './helpers.js';

const ENROLLED = 'Fingerprint Manager state:\n{"service":"Fingerprint Manager","prints":[{"id":0,"count":1,"accept":3,"reject":0,"acceptCrypto":0,"rejectCrypto":0,"lockout":0,"permanentLockout":0}]}';
const EMPTY = '{"service":"Fingerprint Manager","prints":[{"id":0,"count":0,"accept":0,"reject":0}]}';
/** Android 14 FingerprintProvider: extra keys, one JSON document per sensor. */
const A14 = 'Sensor: 0\n{"service":"Fingerprint Manager","isUdfps":false,"sensorId":0,"prints":[{"id":0,"count":1,"accept":0,"reject":0,"acceptCrypto":0,"rejectCrypto":0,"lockout":0,"permanentLockout":0}]}';
/** Only the work profile (user 10) has a finger. */
const WORK_ONLY = '{"prints":[{"id":0,"count":0},{"id":10,"count":2}]}';

/** A host whose `dumpsys fingerprint` answers `out` (exit `code`). */
function hostWithDumpsys(out: string, code = 0): FakeHost {
  const host = new FakeHost();
  host.hooks.push((c) => (c.args.includes('dumpsys') && c.args.includes('fingerprint') ? { code, stdout: out, stderr: '' } : undefined));
  return host;
}

test('fingerprint enrollment is read from dumpsys', () => {
  assert.equal(fingerprintEnrolled(ENROLLED), true);
  assert.equal(fingerprintEnrolled(EMPTY), false);
  assert.equal(fingerprintEnrolled(A14), true);
  assert.equal(fingerprintEnrolled(WORK_ONLY), false, 'a finger of another user does not count');
  assert.equal(fingerprintEnrolled(WORK_ONLY, 10), true);
  assert.equal(fingerprintEnrolled('{"other":{"count":5}}'), false, 'only prints entries count');
  assert.equal(fingerprintEnrolled(''), false);
});

test('android biometric: emulator console touch with the enrolled or an unknown finger, then remove', async () => {
  const { driver, host } = makeAndroid({ host: hostWithDumpsys(ENROLLED) });
  await driver.start();
  try {
    const before = host.calls.length;
    await driver.perform({ type: 'biometric', result: 'match' });
    await driver.perform({ type: 'biometric', result: 'no_match' });
    const cmds = host.calls.slice(before).map((c) => c.args.join(' '));
    assert.deepEqual(cmds, [
      '-s emulator-5554 shell dumpsys fingerprint',
      '-s emulator-5554 shell am get-current-user',
      '-s emulator-5554 emu finger touch 1',
      '-s emulator-5554 emu finger remove',
      '-s emulator-5554 shell dumpsys fingerprint',
      '-s emulator-5554 shell am get-current-user',
      '-s emulator-5554 emu finger touch 10',
      '-s emulator-5554 emu finger remove',
    ]);
    const n = host.calls.length;
    await driver.perform({ type: 'biometric', result: 'enroll' });
    assert.deepEqual(host.calls.slice(n).map((c) => c.args.join(' ')), ['-s emulator-5554 shell dumpsys fingerprint', '-s emulator-5554 shell am get-current-user'], 'enroll is a checked no-op');
  } finally {
    await driver.dispose();
  }
});

test('android biometric: the finger rests on the sensor before it is lifted, and the current user is checked', async () => {
  const host = hostWithDumpsys(WORK_ONLY);
  host.hooks.push((c) => (c.args.includes('get-current-user') ? { code: 0, stdout: '10\n', stderr: '' } : undefined));
  const clock = new FakeClock();
  const { driver } = makeAndroid({ host, clock });
  await driver.start();
  try {
    const t0 = clock.now();
    const run = driver.perform({ type: 'biometric', result: 'match' });
    await run;
    assert.ok(clock.now() - t0 >= FINGER_HOLD_MS, 'held for FINGER_HOLD_MS');
    assert.ok(host.adbCommands().includes('emu finger touch 1'), 'user 10 has a finger');
  } finally {
    await driver.dispose();
  }
});

test('android biometric fails loudly: nothing enrolled, no sensor, physical device, console KO', async () => {
  for (const [out, code, re] of [[EMPTY, 0, /no fingerprint is enrolled.*finger touch 1/], ["Can't find service: fingerprint", 0, /no fingerprint sensor/], ['', 1, /no fingerprint sensor/]] as const) {
    const { driver, host } = makeAndroid({ host: hostWithDumpsys(out, code) });
    await driver.start();
    try {
      for (const result of ['match', 'no_match', 'enroll'] as const) {
        await assert.rejects(driver.perform({ type: 'biometric', result }), (e: unknown) => e instanceof DriverActionError && re.test(e.message));
      }
      assert.ok(!host.adbCommands().some((c) => c.startsWith('emu')), 'no console command without an enrolled finger');
    } finally {
      await driver.dispose();
    }
  }
  const physical = makeAndroid({ host: hostWithDumpsys(ENROLLED), device: { ...androidDevice, id: 'R58M123', kind: 'physical' } });
  await physical.driver.start();
  try {
    await assert.rejects(physical.driver.perform({ type: 'biometric', result: 'match' }), /emulator-NNNN serial.*R58M123 is not one/);
  } finally {
    await physical.driver.dispose();
  }
  const ko = hostWithDumpsys(ENROLLED);
  ko.hooks.push((c) => (c.args.includes('emu') ? { code: 0, stdout: 'KO: unknown command\n', stderr: '' } : undefined));
  const k = makeAndroid({ host: ko });
  await k.driver.start();
  try {
    await assert.rejects(k.driver.perform({ type: 'biometric', result: 'match' }), (e: unknown) => e instanceof DriverActionError && /KO: unknown command/.test(e.message));
  } finally {
    await k.driver.dispose();
  }
});

test('ios biometric: BiometricKit notifications through simctl spawn notifyutil', async () => {
  const { driver, host } = makeIos();
  let enrolled = false;
  host.hooks.push((c) => {
    if (c.file !== 'xcrun' || !c.args.includes('notifyutil')) return undefined;
    if (c.args.includes('-s')) enrolled = c.args.at(-1) === '1';
    if (c.args.includes('-g')) return { code: 0, stdout: `com.apple.BiometricKit.enrollmentChanged ${enrolled ? 1 : 0}\n`, stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  });
  await driver.start();
  try {
    await assert.rejects(driver.perform({ type: 'biometric', result: 'match' }), /no Face ID \/ Touch ID is enrolled/);
    const before = host.calls.length;
    await driver.perform({ type: 'biometric', result: 'enroll' });
    await driver.perform({ type: 'biometric', result: 'match' });
    await driver.perform({ type: 'biometric', result: 'no_match' });
    assert.deepEqual(host.calls.slice(before).filter((c) => c.file === 'xcrun').map((c) => c.args.join(' ')), [
      // Read before enrolling, so that release undoes only an enrollment this session made.
      'simctl spawn AAAA-BBBB notifyutil -g com.apple.BiometricKit.enrollmentChanged',
      'simctl spawn AAAA-BBBB notifyutil -s com.apple.BiometricKit.enrollmentChanged 1',
      'simctl spawn AAAA-BBBB notifyutil -p com.apple.BiometricKit.enrollmentChanged',
      'simctl spawn AAAA-BBBB notifyutil -g com.apple.BiometricKit.enrollmentChanged',
      'simctl spawn AAAA-BBBB notifyutil -p com.apple.BiometricKit_Sim.pearl.match',
      'simctl spawn AAAA-BBBB notifyutil -p com.apple.BiometricKit_Sim.fingerTouch.match',
      'simctl spawn AAAA-BBBB notifyutil -g com.apple.BiometricKit.enrollmentChanged',
      'simctl spawn AAAA-BBBB notifyutil -p com.apple.BiometricKit_Sim.pearl.nomatch',
      'simctl spawn AAAA-BBBB notifyutil -p com.apple.BiometricKit_Sim.fingerTouch.nomatch',
    ]);
    host.hooks.unshift((c) => (c.file === 'xcrun' && c.args.includes('notifyutil') ? { code: 1, stdout: '', stderr: 'Unable to lookup in current state: Shutdown' } : undefined));
    await assert.rejects(driver.perform({ type: 'biometric', result: 'match' }), (e: unknown) => e instanceof DriverActionError && /Shutdown/.test(e.message));
    host.hooks.shift(); // the simulator is back, so release can undo the enrollment
  } finally {
    await driver.dispose();
  }
});

test('android biometric: an abort during the hold still lifts the finger', async () => {
  const host = hostWithDumpsys(ENROLLED);
  const ac = new AbortController();
  host.hooks.push((c) => { if (c.args.join(' ').endsWith('finger touch 1')) setImmediate(() => ac.abort(new Error('cancelled'))); return undefined; });
  const { driver } = makeAndroid({ host });
  await driver.start();
  try {
    await assert.rejects(driver.perform({ type: 'biometric', result: 'match' }, ac.signal));
    assert.ok(host.adbCommands().includes('emu finger remove'), 'finger lifted after the abort');
  } finally {
    await driver.dispose();
  }
});

/** `cmd package query-receivers` output for one receiver of com.example.app (ResolveInfo dump). */
function receiverDump(exported: boolean): string {
  return ['Receiver #0:', '  priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=false',
    '  ActivityInfo:', '    name=com.example.app.debug.PushReceiver', '    packageName=com.example.app',
    `    enabled=true exported=${exported} directBootAware=false`, '    taskAffinity=null targetActivity=null persistableMode=PERSIST_ROOT_ONLY',
    '    ApplicationInfo:', '      packageName=com.example.app', '      enabled=true minSdkVersion=26 targetSdkVersion=34', ''].join('\n');
}

test('receiver dumps: several receivers, exported or not', async () => {
  const { receiverExports } = await import('../android/AndroidDriver.js');
  assert.deepEqual(receiverExports(receiverDump(true), 'com.example.app'), [true]);
  assert.deepEqual(receiverExports(receiverDump(false) + receiverDump(true).replace('Receiver #0', 'Receiver #1'), 'com.example.app'), [false, true]);
  assert.deepEqual(receiverExports('No receivers found\n', 'com.example.app'), []);
  assert.deepEqual(receiverExports(receiverDump(true), 'com.other.app'), []);
  assert.deepEqual(receiverExports(`2 receivers found:\n${receiverDump(true)}`, 'com.example.ap'), [], 'no prefix match');
  assert.deepEqual(receiverExports(receiverDump(true).replace('com.example.app/.debug.PushReceiver', ''), 'com.example.app'), [true], 'packageName= identifies the app');
});

test('android push: a shell notification, or a broadcast with extras to the app receiver', async () => {
  const host = new FakeHost();
  host.hooks.push((c) => (c.args.includes('broadcast') ? { code: 0, stdout: `Broadcasting: Intent { act=${c.args[c.args.indexOf('-a') + 1]} pkg=com.example.app }\nBroadcast completed: result=0\n`, stderr: '' } : undefined));
  host.hooks.push((c) => {
    if (!c.args.includes('query-receivers')) return undefined;
    const action = c.args[c.args.indexOf('-a') + 1]!;
    if (action.endsWith('NOBODY')) return { code: 0, stdout: 'No receivers found\n', stderr: '' };
    return { code: 0, stdout: receiverDump(!action.endsWith('PRIVATE')), stderr: '' };
  });
  const { driver } = makeAndroid({ host });
  await driver.start();
  try {
    await driver.perform({ type: 'send_push', appId: 'com.example.app', title: 'Sale', body: '50% off; $(reboot)' });
    await driver.perform({ type: 'send_push', appId: 'com.example.app', title: 'Order', body: 'Shipped', data: { order_id: '42' }, androidAction: 'com.example.app.DEBUG_PUSH' });
    const cmds = host.adbCommands();
    assert.ok(cmds.includes("shell cmd notification post -t Sale apollo '50% off; $(reboot)'"), cmds.join('\n'));
    assert.ok(cmds.includes('shell cmd package query-receivers -a com.example.app.DEBUG_PUSH -p com.example.app'));
    await assert.rejects(driver.perform({ type: 'send_push', appId: 'com.example.app', title: 'T', body: 'B', androidAction: 'com.example.app.PRIVATE' }), /is not exported/);
    assert.ok(cmds.includes('shell am broadcast -p com.example.app -a com.example.app.DEBUG_PUSH --es title Order --es body Shipped --es order_id 42'));
    await driver.perform({ type: 'send_push', appId: 'com.example.app', title: 'T', body: 'B', androidAction: 'com.example.app.SecurityErrorPush' });
    await assert.rejects(driver.perform({ type: 'send_push', appId: 'com.example.app', title: 'T', body: 'B', androidAction: 'com.example.app.NOBODY' }), /has no receiver for com\.example\.app\.NOBODY/);
    assert.ok(!host.adbCommands().some((c) => c.includes('NOBODY') && c.includes('broadcast')), 'nothing broadcast without a receiver');
    await driver.perform({ type: 'send_push', appId: 'com.example.app', title: 'T', body: 'B', data: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, ''])), androidAction: 'com.example.app.DEBUG_PUSH' });
    const n = host.calls.length;
    await assert.rejects(driver.perform({ type: 'send_push', appId: 'com.example.app', title: 'T', body: 'B', data: { k: 'v' } }), /data needs android_action/);
    await assert.rejects(driver.perform({ type: 'send_push', appId: 'com.example.app', title: '', body: 'B' }), /title must be one line/);
    await assert.rejects(driver.perform({ type: 'send_push', appId: 'com.example.app', title: 'T', body: 'a\nb' }), /body must be one line/);
    await assert.rejects(driver.perform({ type: 'send_push', appId: 'com.example.app', title: 'T', body: 'B', data: { aps: 'x' }, androidAction: 'com.example.app.P' }), /invalid data key/);
    await assert.rejects(driver.perform({ type: 'send_push', appId: 'com.example.app', title: 'T', body: 'B', androidAction: 'bad action' }), /invalid Android broadcast action/);
    await assert.rejects(driver.perform({ type: 'send_push', appId: 'x;rm', title: 'T', body: 'B' }), /invalid package name/);
    await assert.rejects(driver.perform({ type: 'send_push', appId: 'com.example.app', title: 'T', body: '-50% off' }), /cannot start its title or body with "-"/);
    await assert.rejects(driver.perform({ type: 'send_push', appId: 'com.example.app', title: 'T', body: 'B', data: Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`k${i}`, 'v'])), androidAction: 'com.example.app.DEBUG_PUSH' }), /at most 30 data entries/);
    assert.equal(host.calls.length, n, 'nothing ran for refused pushes');
    host.hooks.unshift((c) => (c.args.includes('notification') ? { code: 0, stdout: 'Unknown command: post\n', stderr: '' } : undefined));
    await assert.rejects(driver.perform({ type: 'send_push', appId: 'com.example.app', title: 'T', body: 'B' }), /Unknown command/, 'API < 29 says so with exit 0');
    host.hooks.unshift((c) => (c.args.includes('notification') ? { code: 255, stdout: '', stderr: 'java.lang.SecurityException: denied' } : undefined));
    await assert.rejects(driver.perform({ type: 'send_push', appId: 'com.example.app', title: 'T', body: 'B' }), /SecurityException/);
  } finally {
    await driver.dispose();
  }
});

test('android push stays inside the locked app', async () => {
  const { driver } = makeAndroid();
  await driver.start();
  try {
    driver.setLockedPackage?.('com.example.app');
    await assert.rejects(driver.perform({ type: 'send_push', appId: 'com.other.app', title: 'T', body: 'B', androidAction: 'com.other.app.P' }), /outside the locked app/);
  } finally {
    await driver.dispose();
  }
});

test('ios push: simctl push with the APNs JSON on stdin, capped at 4 KB', async () => {
  const { driver, host } = makeIos();
  await driver.start();
  try {
    await driver.perform({ type: 'send_push', appId: 'com.example.app', title: 'Hi', body: 'Sale "today"', data: { deal: '7' } });
    const call = host.calls.filter((c) => c.file === 'xcrun').at(-1)!;
    assert.deepEqual(call.args, ['simctl', 'push', 'AAAA-BBBB', 'com.example.app', '-']);
    assert.deepEqual(JSON.parse(String(call.opts?.input)), { aps: { alert: { title: 'Hi', body: 'Sale "today"' }, sound: 'default' }, deal: '7' });
    const data = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`k${i}`, 'x'.repeat(1000)]));
    await assert.rejects(driver.perform({ type: 'send_push', appId: 'com.example.app', title: 'T', body: 'B', data }), /APNs allows 4096/);
    await assert.rejects(driver.perform({ type: 'send_push', appId: 'com.example.app', title: 'T', body: 'B', androidAction: 'com.example.app.P' }), /Android only/);
    host.hooks.push((c) => (c.args.includes('push') ? { code: 1, stdout: '', stderr: 'Invalid device: AAAA-BBBB' } : undefined));
    await assert.rejects(driver.perform({ type: 'send_push', appId: 'com.example.app', title: 'T', body: 'B' }), /Invalid device/);
  } finally {
    await driver.dispose();
  }
});

test('android network: offline parks the capture proxy, online restores it; presets go to the console', async () => {
  const host = new FakeHost();
  let proxy = '127.0.0.1:8080';
  host.hooks.push((c) => {
    const cmd = c.args.join(' ');
    if (cmd.endsWith('settings get global http_proxy')) return { code: 0, stdout: `${proxy}\n`, stderr: '' };
    const m = / settings put global http_proxy (\S+)$/.exec(cmd);
    if (m) { proxy = m[1]!; return { code: 0, stdout: '', stderr: '' }; }
    return undefined;
  });
  const { driver } = makeAndroid({ host });
  await driver.start();
  try {
    const n = host.calls.length;
    await driver.perform({ type: 'set_network', mode: 'offline' });
    assert.equal(proxy, ':0', 'a loopback capture proxy would reach the host over adb reverse');
    await driver.perform({ type: 'set_network', mode: 'online', speed: 'edge', delay: 'umts' });
    assert.equal(proxy, '127.0.0.1:8080');
    assert.deepEqual(host.calls.slice(n).map((c) => c.args.slice(2).join(' ')), [
      'shell settings get global http_proxy',
      'shell settings put global http_proxy :0',
      'shell svc wifi disable',
      'shell svc data disable',
      'shell settings get global http_proxy',
      'shell settings put global http_proxy 127.0.0.1:8080',
      'shell svc wifi enable',
      'shell svc data enable',
      'emu network speed edge',
      'emu network delay umts',
    ]);
    proxy = 'corp-proxy:3128';
    await driver.perform({ type: 'set_network', mode: 'offline' });
    assert.equal(proxy, 'corp-proxy:3128', 'only apollo\'s loopback proxy is touched');
    await assert.rejects(driver.perform({ type: 'set_network' }), /nothing to change/);
    await assert.rejects(driver.perform({ type: 'set_network', speed: 'warp' as never }), /unknown speed preset/);
  } finally {
    await driver.dispose();
  }
});

test('network: physical, wireless-adb and iOS limits fail before any command', async () => {
  const usb = makeAndroid({ device: { ...androidDevice, id: 'R58M123', kind: 'physical' } });
  await usb.driver.start();
  try {
    await usb.driver.perform({ type: 'set_network', mode: 'offline' });
    assert.ok(usb.host.adbCommands().includes('shell svc wifi disable'), 'offline works on a USB device');
    await assert.rejects(usb.driver.perform({ type: 'set_network', speed: 'edge' }), /need an Android emulator/);
  } finally {
    await usb.driver.dispose();
  }
  const wifi = makeAndroid({ device: { ...androidDevice, id: '192.168.1.20:5555', kind: 'physical' } });
  await wifi.driver.start();
  try {
    await assert.rejects(wifi.driver.perform({ type: 'set_network', mode: 'offline' }), /reached over the network \(adb connect or wireless debugging\)(?!.*emulator-NNNN)/s);
    assert.ok(!wifi.host.adbCommands().some((c) => c.includes('svc')));
  } finally {
    await wifi.driver.dispose();
  }
  // An emulator has another way in: its own serial.
  const emu = makeAndroid({ device: { ...androidDevice, id: '127.0.0.1:5555', kind: 'emulator' } });
  await emu.driver.start();
  try {
    await assert.rejects(emu.driver.perform({ type: 'set_network', mode: 'offline' }), /reached over the network.*emulator-NNNN serial/s);
    assert.ok(!emu.host.adbCommands().some((c) => c.includes('svc')));
  } finally {
    await emu.driver.dispose();
  }
  const ios = makeIos();
  await ios.driver.start();
  try {
    await assert.rejects(ios.driver.perform({ type: 'set_network', mode: 'offline' }), /not supported on ios simulator/);
  } finally {
    await ios.driver.dispose();
  }
});

function proxyHost(initial: string): { host: FakeHost; proxy: () => string; set: (p: string) => void } {
  const host = new FakeHost();
  let proxy = initial;
  host.hooks.push((c) => {
    const cmd = c.args.join(' ');
    if (cmd.endsWith('settings get global http_proxy')) return { code: 0, stdout: `${proxy}\n`, stderr: '' };
    const m = / settings put global http_proxy (\S+)$/.exec(cmd);
    if (m) { proxy = m[1]!; return { code: 0, stdout: '', stderr: '' }; }
    return undefined;
  });
  return { host, proxy: () => proxy, set: (p) => { proxy = p; } };
}

test('android network: dispose undoes offline, the parked proxy and link presets', async () => {
  const { host, proxy } = proxyHost('127.0.0.1:8080');
  const { driver } = makeAndroid({ host });
  await driver.start();
  await driver.perform({ type: 'set_network', mode: 'offline', speed: 'edge', delay: 'gprs' });
  await driver.perform({ type: 'set_network', mode: 'offline' });
  assert.equal(proxy(), ':0');
  const n = host.calls.length;
  await driver.dispose();
  const after = host.adbCommands().slice(-(host.calls.length - n));
  for (const c of ['shell svc wifi enable', 'shell svc data enable', 'shell settings put global http_proxy 127.0.0.1:8080', 'emu network speed full', 'emu network delay none']) {
    assert.ok(after.includes(c), c);
  }
  assert.equal(proxy(), '127.0.0.1:8080', 'a second offline must not park :0 over the real proxy');
});

test('android network: back online with default presets leaves nothing to undo', async () => {
  const { host } = proxyHost('null');
  const { driver } = makeAndroid({ host });
  await driver.start();
  await driver.perform({ type: 'set_network', mode: 'online' });
  await driver.perform({ type: 'set_network', mode: 'offline', speed: 'lte' });
  await driver.perform({ type: 'set_network', mode: 'online', speed: 'full' });
  const n = host.calls.length;
  await driver.dispose();
  assert.ok(!host.calls.slice(n).some((c) => /svc|network speed/.test(c.args.join(' '))));
});

test('android network: a failed offline puts the radios and the proxy back', async () => {
  const { host, proxy } = proxyHost('127.0.0.1:8080');
  host.hooks.unshift((c) => (c.args.join(' ').endsWith('svc data disable') ? { code: 1, stdout: '', stderr: 'boom' } : undefined));
  const { driver } = makeAndroid({ host });
  await driver.start();
  try {
    await assert.rejects(driver.perform({ type: 'set_network', mode: 'offline' }), DriverActionError);
    assert.equal(proxy(), '127.0.0.1:8080');
    assert.ok(host.adbCommands().includes('shell svc wifi enable'));
  } finally {
    await driver.dispose();
  }
});

test('android network: online keeps a proxy that changed while offline', async () => {
  const { host, proxy, set } = proxyHost('127.0.0.1:8080');
  const { driver } = makeAndroid({ host });
  await driver.start();
  try {
    await driver.perform({ type: 'set_network', mode: 'offline' });
    set('127.0.0.1:9090');
    await driver.perform({ type: 'set_network', mode: 'online' });
    assert.equal(proxy(), '127.0.0.1:9090');
  } finally {
    await driver.dispose();
  }
});

test('android network: an emulator console KO is a driver action error; bad delay is refused', async () => {
  const host = new FakeHost();
  host.hooks.push((c) => (c.args.includes('emu') ? { code: 0, stdout: 'KO: bad\n', stderr: '' } : undefined));
  const { driver } = makeAndroid({ host });
  await driver.start();
  try {
    await assert.rejects(driver.perform({ type: 'set_network', speed: 'edge' }), DriverActionError);
    await assert.rejects(driver.perform({ type: 'set_network', delay: 'warp' as never }), /unknown delay preset/);
  } finally {
    // The reset to `speed full` hits the same KO and is reported, not swallowed.
    await assert.rejects(driver.dispose(), /cleanup network/);
  }
});

test('wireless adb serials include mDNS wireless-debugging names', () => {
  assert.ok(isWirelessAdbSerial('192.168.1.20:5555'));
  assert.ok(isWirelessAdbSerial('adb-R58M123-AbCdEf._adb-tls-connect._tcp'));
  assert.ok(isWirelessAdbSerial('adb-R58M123-AbCdEf._adb-tls-connect._tcp.'));
  assert.ok(!isWirelessAdbSerial('emulator-5554'));
  assert.ok(!isWirelessAdbSerial('R58M123'));
});

test('android network: dispose during an offline change waits for it and still brings the device back', async () => {
  const { host, proxy } = proxyHost('127.0.0.1:8080');
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let entered!: () => void;
  const inFlight = new Promise<void>((r) => { entered = r; });
  host.hooks.unshift(async (c) => {
    if (!c.args.join(' ').endsWith('svc wifi disable')) return undefined;
    entered();
    await gate;
    return { code: 0, stdout: '', stderr: '' };
  });
  const { driver } = makeAndroid({ host });
  await driver.start();
  const change = driver.perform({ type: 'set_network', mode: 'offline' });
  await inFlight;
  const disposing = driver.dispose();
  release();
  await change.catch(() => undefined);
  await disposing;
  const cmds = host.adbCommands();
  const last = (c: string) => cmds.lastIndexOf(c);
  assert.ok(last('shell svc wifi enable') > last('shell svc wifi disable'), 'the radio comes back after the in-flight disable');
  assert.equal(proxy(), '127.0.0.1:8080');
  await assert.rejects(driver.perform({ type: 'set_network', mode: 'offline' }));
});

test('android network: a failed proxy restore on dispose still turns the radios back on', async () => {
  const { host } = proxyHost('127.0.0.1:8080');
  const { driver } = makeAndroid({ host });
  await driver.start();
  await driver.perform({ type: 'set_network', mode: 'offline' });
  host.hooks.unshift((c) => (c.args.join(' ').endsWith('settings get global http_proxy') ? { code: 1, stdout: '', stderr: 'boom' } : undefined));
  const n = host.calls.length;
  await assert.rejects(driver.dispose(), /cleanup network/);
  const after = host.calls.slice(n).map((c) => c.args.slice(2).join(' '));
  assert.ok(after.includes('shell svc wifi enable') && after.includes('shell svc data enable'));
});

function imageDir(): { dir: string; png: string; jpg: string; text: string } {
  const dir = mkdtempSync(join(tmpdir(), 'apollo-inject-'));
  const png = join(dir, 'qr.png');
  writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]));
  const jpg = join(dir, 'photo.jpg');
  writeFileSync(jpg, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1]));
  const text = join(dir, 'notes.png');
  writeFileSync(text, 'not an image');
  return { dir: realpathSync(dir), png: realpathSync(png), jpg: realpathSync(jpg), text };
}

test('android camera: the emulator virtual scene shows the image; physical devices and remote adb are refused', async () => {
  const img = imageDir();
  const { driver, host } = makeAndroid();
  await driver.start();
  try {
    await driver.perform({ type: 'inject_image', path: img.png, to: 'camera' });
    assert.ok(host.adbCommands().some((c) => /^emu virtualscene-image wall \/\S+\/apollo-images-[^/]+\/apollo-[0-9a-f]{16}\.png$/.test(c)), 'the private copy, not the caller\'s file');
    await assert.rejects(driver.perform({ type: 'inject_image', path: img.text, to: 'camera' }), /not a PNG or JPEG/);
    await assert.rejects(driver.perform({ type: 'inject_image', path: 'qr.png', to: 'camera' }), /must be absolute/);
    assert.ok(!host.adbCommands().includes('emu virtualscene-image wall'), 'the image stays during the session');
  } finally {
    await driver.dispose();
  }
  assert.equal(host.adbCommands().filter((c) => c === 'emu virtualscene-image wall').length, 1, 'release puts the default image back');
  const unused = makeAndroid();
  await unused.driver.start();
  await unused.driver.dispose();
  assert.ok(!unused.host.adbCommands().some((c) => c.includes('virtualscene')), 'a session that shows no image leaves the camera alone');
  const phone = makeAndroid({ device: { ...androidDevice, id: 'R58M123', kind: 'physical' } });
  await phone.driver.start();
  try {
    await assert.rejects(phone.driver.perform({ type: 'inject_image', path: img.png, to: 'camera' }), /needs an Android emulator.*use to: gallery/);
  } finally {
    await phone.driver.dispose();
  }
  const remoteHost = new FakeHost();
  const remote = makeAndroid({ host: remoteHost, adb: new Adb({ adbPath: 'adb', run: remoteHost.run, env: { ADB_SERVER_HOST: '192.0.2.2' } }) });
  await remote.driver.start();
  try {
    await assert.rejects(remote.driver.perform({ type: 'inject_image', path: img.png, to: 'camera' }), /needs a local adb server/);
  } finally {
    await remote.driver.dispose();
    rmSync(img.dir, { recursive: true, force: true });
  }
});

function galleryHost(opts: { sdk?: string; scan?: { code: number; stdout: string }; indexAfter?: number } = {}): FakeHost {
  const host = new FakeHost();
  let queries = 0;
  host.hooks.push((c) => {
    const cmd = c.args.join(' ');
    if (cmd.endsWith('getprop ro.build.version.sdk')) return { code: 0, stdout: `${opts.sdk ?? '34'}\n`, stderr: '' };
    if (cmd.includes('scan_volume') && opts.scan) return { ...opts.scan, stderr: '' };
    const q = /(apollo-[0-9a-f]{16}\.(?:png|jpg))/.exec(cmd);
    if (q && cmd.includes('content query')) {
      queries++;
      const found = opts.indexAfter !== undefined && queries > opts.indexAfter;
      return { code: 0, stdout: found ? `Row: 0 _display_name=${q[1]}\n` : 'No result found.\n', stderr: '' };
    }
    return undefined;
  });
  return host;
}

test('android gallery: a private copy is pushed under a content-hash name, scanned and confirmed indexed', async () => {
  const img = imageDir();
  const host = galleryHost({ indexAfter: 1 });
  const { driver } = makeAndroid({ host, clock: new FakeClock() });
  await driver.start();
  try {
    const n = host.calls.length;
    await driver.perform({ type: 'inject_image', path: img.jpg, to: 'gallery' });
    const cmds = host.calls.slice(n).map((c) => c.args.slice(2).join(' '));
    const push = /^push (\S+\/(apollo-[0-9a-f]{16}\.jpg)) \/sdcard\/Pictures\/apollo\/(apollo-[0-9a-f]{16}\.jpg)$/.exec(cmds[0]!);
    assert.ok(push, cmds[0]);
    assert.notEqual(push[1], img.jpg, 'the private copy is pushed, never the caller\'s file');
    assert.equal(push[2], push[3]);
    assert.ok(cmds.includes('shell content call --uri content://media --method scan_volume --arg external_primary'));
    assert.equal(cmds.filter((c) => c.includes('content query')).length, 2, 'polls until the provider lists the image');
  } finally {
    await driver.dispose();
    rmSync(img.dir, { recursive: true, force: true });
  }
});

test('android gallery: the images a session pushed are deleted on release, also one that was never indexed', async () => {
  const img = imageDir();
  for (const indexed of [true, false]) {
    const host = galleryHost(indexed ? { indexAfter: 0 } : { scan: { code: 1, stdout: '' } });
    const { driver } = makeAndroid({ host, clock: new FakeClock() });
    await driver.start();
    const push = async (): Promise<void> => driver.perform({ type: 'inject_image', path: img.jpg, to: 'gallery' }).then(() => undefined);
    if (indexed) { await push(); await push(); } else await assert.rejects(push(), DriverActionError);
    assert.deepEqual(host.adbCommands().filter((c) => /content delete|shell rm/.test(c)), [], 'nothing is deleted during the session');
    await driver.dispose();
    const gone = host.adbCommands().filter((c) => /content delete|shell rm/.test(c));
    assert.equal(gone.length, 2, gone.join('\n'));
    // Quoted for the device's shell, so the quotes of the SQL string reach `content` as they are.
    const pushed = /apollo-[0-9a-f]{16}\.jpg/.exec(gone[0]!)![0];
    assert.equal(gone[0], `shell content delete --uri content://media/external/images/media --where '_display_name='\\''${pushed}'\\'''`);
    assert.equal(gone[1], `shell rm -f /sdcard/Pictures/apollo/${pushed}`);
  }
  rmSync(img.dir, { recursive: true, force: true });
});

test('android gallery: a delete the media provider refuses is reported, on either stream, and the file is removed all the same', async () => {
  const img = imageDir();
  const refusal = 'Error while accessing provider:media\njava.lang.SecurityException: Permission Denial';
  for (const [stdout, stderr] of [['', refusal], [refusal, '']] as const) {
    const host = galleryHost({ indexAfter: 0 });
    host.hooks.push((c) => (c.args.join(' ').includes('content delete') ? { code: 0, stdout, stderr } : undefined));
    const { driver } = makeAndroid({ host, clock: new FakeClock() });
    await driver.start();
    await driver.perform({ type: 'inject_image', path: img.jpg, to: 'gallery' });
    await assert.rejects(driver.dispose(), /media provider refused to delete apollo-.*Permission Denial/s);
    assert.equal(host.adbCommands().filter((c) => c.startsWith('shell rm -f /sdcard/Pictures/apollo/')).length, 1);
  }
  rmSync(img.dir, { recursive: true, force: true });
});

test('android gallery: below API 29 the scan broadcast goes to the media provider', async () => {
  const img = imageDir();
  const host = galleryHost({ sdk: '28', indexAfter: 0 });
  const { driver } = makeAndroid({ host, clock: new FakeClock() });
  await driver.start();
  try {
    await driver.perform({ type: 'inject_image', path: img.png, to: 'gallery' });
    const cmds = host.adbCommands();
    assert.ok(cmds.some((c) => /^shell am broadcast -a android\.intent\.action\.MEDIA_SCANNER_SCAN_FILE -d file:\/\/\/sdcard\/Pictures\/apollo\/apollo-[0-9a-f]{16}\.png -p com\.android\.providers\.media$/.test(c)));
    assert.ok(!cmds.some((c) => c.includes('scan_volume')));
  } finally {
    await driver.dispose();
    rmSync(img.dir, { recursive: true, force: true });
  }
});

test('android gallery: a failed scan or an image never indexed is a driver action error', async () => {
  const img = imageDir();
  for (const host of [galleryHost({ scan: { code: 1, stdout: '' } }), galleryHost({ scan: { code: 0, stdout: 'Error while accessing provider:media' } }), galleryHost({})]) {
    const { driver } = makeAndroid({ host, clock: new FakeClock() });
    await driver.start();
    try {
      await assert.rejects(driver.perform({ type: 'inject_image', path: img.png, to: 'gallery' }), DriverActionError);
    } finally {
      await driver.dispose();
    }
  }
  const { driver } = makeAndroid({ clock: new FakeClock() });
  await driver.start();
  try {
    await assert.rejects(driver.perform({ type: 'inject_image', path: img.png, to: 'printer' as never }), /unknown target/);
    await assert.rejects(driver.perform({ type: 'inject_image', path: img.text, to: 'gallery' }), /not a PNG or JPEG/);
  } finally {
    await driver.dispose();
    rmSync(img.dir, { recursive: true, force: true });
  }
});

test('ios images: gallery through simctl addmedia; the simulator has no camera', async () => {
  const img = imageDir();
  const { driver, host } = makeIos();
  await driver.start();
  try {
    await driver.perform({ type: 'inject_image', path: img.png, to: 'gallery' });
    assert.ok(host.simctlCommands().some((c) => /^simctl addmedia AAAA-BBBB \/\S+\/apollo-[0-9a-f]{16}\.png$/.test(c)));
    await assert.rejects(driver.perform({ type: 'inject_image', path: img.png, to: 'camera' }), /no camera: use to: gallery/);
    await assert.rejects(driver.perform({ type: 'inject_image', path: img.text, to: 'gallery' }), /not a PNG or JPEG/);
  } finally {
    await driver.dispose();
    rmSync(img.dir, { recursive: true, force: true });
  }
});

test('android capture proxy: stale loopback proxy cleared, reverse + proxy set, undone by detach', async () => {
  const { host, proxy } = proxyHost('127.0.0.1:7777');
  host.hooks.unshift((c) => (c.args.join(' ').endsWith('reverse --list') ? { code: 0, stdout: 'UsbFfs tcp:7777 tcp:7777\n', stderr: '' } : undefined));
  const { driver } = makeAndroid({ host });
  await driver.start();
  try {
    const n = host.calls.length;
    await driver.attachProxy({ port: 8080 });
    assert.deepEqual(host.calls.slice(n).map((c) => c.args.slice(2).join(' ')), [
      'shell settings get global http_proxy',
      'reverse --list',
      'shell settings put global http_proxy :0',
      'reverse localabstract:apollo-keep-7777 tcp:7777',
      'reverse --remove tcp:7777',
      'reverse --remove localabstract:apollo-keep-7777',
      'reverse tcp:8080 tcp:8080',
      'shell settings put global http_proxy 127.0.0.1:8080',
    ]);
    assert.equal(proxy(), '127.0.0.1:8080');
    await assert.rejects(driver.attachProxy({ port: 9090 }), /already attached/);
    await driver.detachProxy();
    assert.equal(proxy(), ':0');
    assert.ok(host.adbCommands().includes('reverse --remove tcp:8080'));
    await driver.detachProxy();
  } finally {
    await driver.dispose();
  }
});

test('android capture proxy: the reversed ports are all that adb reverse forwards', async () => {
  const { host } = proxyHost(':0');
  host.hooks.unshift((c) => (c.args.join(' ').endsWith('reverse --list') ? { code: 0, stdout: 'UsbFfs tcp:7777 tcp:7777\nUsbFfs tcp:3000 tcp:8081\n', stderr: '' } : undefined));
  const { driver } = makeAndroid({ host });
  await driver.start();
  try {
    assert.deepEqual([...await driver.reversedPorts()], [[7777, 7777], [3000, 8081]]);
  } finally {
    await driver.dispose();
  }
});

test('android capture proxy: forwards to the device are made while it is attached and removed with it', async () => {
  const { host } = proxyHost(':0');
  let local = 41000;
  host.hooks.unshift((c) => (c.args.includes('forward') && c.args.includes('tcp:0') ? { code: 0, stdout: `${++local}\n`, stderr: '' } : undefined));
  const { driver } = makeAndroid({ host });
  await driver.start();
  const removed = (port: number): boolean => host.adbCommands().includes(`forward --remove tcp:${port}`);
  try {
    await assert.rejects(driver.forwardToDevice!(3000), /no capture proxy is attached/);
    await driver.attachProxy({ port: 8080 });
    assert.equal(await driver.forwardToDevice!(3000), 41001);
    assert.equal(await driver.forwardToDevice!(3001), 41002);
    assert.ok(host.adbCommands().includes('forward tcp:0 tcp:3000'));
    await driver.detachProxy();
    assert.ok(removed(41001) && removed(41002));
    await assert.rejects(driver.forwardToDevice!(3000), /no capture proxy is attached/);
    await driver.attachProxy({ port: 8081 });
    await driver.forwardToDevice!(3000);
  } finally {
    await driver.dispose();
  }
  assert.ok(removed(41003), 'dispose removes those of a proxy still attached');
});

test('android capture proxy: no forwards to the device with an adb server on another host', () => {
  const host = new FakeHost();
  const { driver } = makeAndroid({ host, adb: new Adb({ adbPath: 'adb', run: host.run, env: { ADB_SERVER_HOST: '192.0.2.2' } }) });
  assert.equal(driver.forwardToDevice, undefined);
  assert.equal(driver.remoteAdbServer, true, 'so a capture can say the device\'s own localhost is out of reach');
  const named = makeAndroid({ host, adb: new Adb({ adbPath: 'adb', run: host.run, env: { ANDROID_ADB_SERVER_ADDRESS: '192.0.2.2' } }) });
  assert.equal(named.driver.forwardToDevice, undefined, 'a forward would open on the other computer');
  assert.equal(named.driver.remoteAdbServer, true);
  assert.equal(makeAndroid({ host: new FakeHost() }).driver.remoteAdbServer, undefined);
});

test('android recording: scrcpy gets the adb server that -H and -P give adb, through variables adb reads', async () => {
  const scrcpyEnv = async (env: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv | undefined> => {
    const host = new FakeHost();
    const { driver } = makeAndroid({ host, adb: new Adb({ adbPath: 'adb', run: host.run, env }) });
    const video = join(testTempDir('apollo-rec-'), 'v.mp4');
    await driver.startRecording(video);
    writeFileSync(video, 'video'); // else a recording through a server elsewhere reports it wrote none
    await driver.stopRecording();
    await driver.dispose();
    return host.spawned.find((c) => c.file === 'scrcpy')!.env;
  };
  const socket = { ADB_SERVER_SOCKET: 'tcp:10.0.0.9:5037', PATH: '/bin' };
  // scrcpy runs adb without flags: the socket adb passes over for -P must not reach it.
  assert.deepEqual(await scrcpyEnv({ ...socket, ANDROID_ADB_SERVER_PORT: '5038' }), { PATH: '/bin', ANDROID_ADB_SERVER_PORT: '5038', ADB: 'adb' });
  // ADB_SERVER_HOST is apollo-run's variable, so scrcpy's adb is told in its own.
  assert.deepEqual(await scrcpyEnv({ ...socket, ADB_SERVER_HOST: '192.0.2.2' }), { PATH: '/bin', ADB_SERVER_HOST: '192.0.2.2', ANDROID_ADB_SERVER_ADDRESS: '192.0.2.2', ADB: 'adb' });
  // Neither -H nor -P: the environment says the same to both, socket and all.
  assert.deepEqual(await scrcpyEnv(socket), { ...socket, ADB: 'adb' });
});

test('android capture proxy: dispose resets it; detaching while offline keeps the device unproxied when it comes back', async () => {
  const { host, proxy } = proxyHost(':0');
  const { driver } = makeAndroid({ host });
  await driver.start();
  await driver.attachProxy({ port: 8080 });
  await driver.perform({ type: 'set_network', mode: 'offline' });
  assert.equal(proxy(), ':0', 'offline parks the capture proxy');
  await driver.detachProxy();
  await driver.perform({ type: 'set_network', mode: 'online' });
  assert.equal(proxy(), ':0', 'a detached proxy is not restored');
  await driver.attachProxy({ port: 8081 });
  await driver.dispose();
  assert.equal(proxy(), ':0');
  assert.ok(host.adbCommands().includes('reverse --remove tcp:8081'));
  await assert.rejects(driver.attachProxy({ port: 8082 }));
});

test('ios simulator capture: the CA becomes a trusted root; nothing else changes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apollo-ca-'));
  const cert = join(dir, 'mitmproxy-ca-cert.pem');
  writeFileSync(cert, '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n');
  const keyed = join(dir, 'mitmproxy-ca.pem');
  // Built at run time so the repo's signing-material check does not see a key header here.
  const keyHeader = ['PRIVATE', 'KEY'].join(' ');
  writeFileSync(keyed, `-----BEGIN ${keyHeader}-----\nx\n-----END ${keyHeader}-----\n-----BEGIN CERTIFICATE-----\nMIIB\n`);
  const { driver, host } = makeIos();
  await driver.start();
  try {
    await driver.attachProxy!({ port: 8080, caCertPath: cert });
    assert.ok(host.simctlCommands().includes(`simctl keychain AAAA-BBBB add-root-cert ${cert}`));
    await assert.rejects(driver.attachProxy!({ port: 8080, caCertPath: join(dir, 'missing.pem') }), /not found/);
    await assert.rejects(driver.attachProxy!({ port: 8080, caCertPath: 'rel.pem' }), /absolute/);
    await assert.rejects(driver.attachProxy!({ port: 8080, caCertPath: keyed }), /private key/);
    await assert.rejects(driver.attachProxy!({ port: 8080, caCertPath: dir }), /not found/);
    const n = host.calls.length;
    await driver.attachProxy!({ port: 8080 });
    assert.equal(host.calls.length, n, 'no certificate, nothing to do');
  } finally {
    await driver.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('android capture proxy: a loopback proxy without its reverse is not ours and is left alone', async () => {
  const { host, proxy } = proxyHost('127.0.0.1:8888');
  const { driver } = makeAndroid({ host });
  await driver.start();
  try {
    await driver.attachProxy({ port: 8080 });
    assert.ok(!host.adbCommands().includes('reverse --remove tcp:8888'));
    assert.equal(proxy(), '127.0.0.1:8080');
  } finally {
    await driver.dispose();
  }
});

test('android capture proxy: a failed attach puts everything back and can be retried', async () => {
  const { host, proxy } = proxyHost(':0');
  let fail = true;
  host.hooks.unshift((c) => (fail && c.args.join(' ').endsWith('reverse tcp:8080 tcp:8080') ? { code: 1, stdout: '', stderr: 'boom' } : undefined));
  const { driver } = makeAndroid({ host });
  await driver.start();
  try {
    await assert.rejects(driver.attachProxy({ port: 8080 }), /boom|failed/);
    assert.equal(proxy(), ':0');
    fail = false;
    await driver.attachProxy({ port: 8080 });
    assert.equal(proxy(), '127.0.0.1:8080');
  } finally {
    await driver.dispose();
  }
  assert.equal(proxy(), ':0');
});

test('android capture proxy: both cleanup orders with offline leave the device online and unproxied', async () => {
  for (const order of ['attach-first', 'offline-first'] as const) {
    const { host, proxy } = proxyHost(':0');
    const { driver } = makeAndroid({ host });
    await driver.start();
    if (order === 'attach-first') {
      await driver.attachProxy({ port: 8080 });
      await driver.perform({ type: 'set_network', mode: 'offline' });
    } else {
      await driver.perform({ type: 'set_network', mode: 'offline' });
      await driver.attachProxy({ port: 8080 });
    }
    await driver.dispose();
    const cmds = host.adbCommands();
    assert.equal(proxy(), ':0', order);
    assert.ok(cmds.lastIndexOf('shell svc wifi enable') > cmds.lastIndexOf('shell svc wifi disable'), order);
    assert.ok(cmds.includes('reverse --remove tcp:8080'), order);
  }
});

test('android capture proxy: dispose during an attach waits for it and still resets the device', async () => {
  const { host, proxy } = proxyHost(':0');
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let entered!: () => void;
  const inFlight = new Promise<void>((r) => { entered = r; });
  host.hooks.unshift(async (c) => {
    if (!c.args.join(' ').endsWith('reverse tcp:8080 tcp:8080')) return undefined;
    entered();
    await gate;
    return { code: 0, stdout: '', stderr: '' };
  });
  const { driver } = makeAndroid({ host });
  await driver.start();
  const attach = driver.attachProxy({ port: 8080 });
  await inFlight;
  const disposing = driver.dispose();
  release();
  await attach.catch(() => undefined);
  await disposing;
  assert.equal(proxy(), ':0', 'never left pointing at a dead proxy');
  assert.ok(host.adbCommands().includes('reverse --remove tcp:8080'));
});

test('android capture proxy: detach and going offline at the same time never leave a dead proxy behind', async () => {
  const { host, proxy } = proxyHost(':0');
  const { driver } = makeAndroid({ host });
  await driver.start();
  await driver.attachProxy({ port: 8080 });
  await Promise.all([driver.perform({ type: 'set_network', mode: 'offline' }), driver.detachProxy()]);
  await driver.perform({ type: 'set_network', mode: 'online' });
  assert.equal(proxy(), ':0');
  await driver.dispose();
  assert.equal(proxy(), ':0');
});

test('android capture proxy: attaching while offline keeps the device offline until it comes back online', async () => {
  for (const initial of [':0', 'null', 'corp-proxy:3128']) await offlineAttach(initial);
});

async function offlineAttach(initial: string): Promise<void> {
  const { host, proxy } = proxyHost(initial);
  const { driver } = makeAndroid({ host });
  await driver.start();
  try {
    await driver.perform({ type: 'set_network', mode: 'offline' });
    await driver.attachProxy({ port: 8080 });
    assert.notEqual(proxy(), '127.0.0.1:8080', 'offline stays offline');
    assert.ok(host.adbCommands().includes('reverse tcp:8080 tcp:8080'));
    await driver.perform({ type: 'set_network', mode: 'online' });
    assert.equal(proxy(), '127.0.0.1:8080', initial);
  } finally {
    await driver.dispose();
  }
  assert.equal(proxy(), ':0');
}

test('android network: a change after dispose is a not-ready error, not an action failure', async () => {
  const { driver } = makeAndroid();
  await driver.start();
  await driver.dispose();
  await assert.rejects(driver.perform({ type: 'set_network', mode: 'offline' }), (e: unknown) => e instanceof DriverNotReadyError);
});

test('parsePidof: the process ids of pidof output, nothing else', async () => {
  const { parsePidof } = await import('../android/AndroidDriver.js');
  assert.deepEqual(parsePidof('4242 5151\n'), [4242, 5151]);
  assert.deepEqual(parsePidof(''), []);
  assert.deepEqual(parsePidof('pidof: not found'), []);
});
