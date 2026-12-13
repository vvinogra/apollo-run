import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Adb, parseAdbDevices } from '../android/adb.js';
import { quoteDeviceArg, assertAppId } from '../core/quote.js';
import { discoverAndroid, discoverIos } from '../discovery.js';
import { Simctl } from '../ios/simctl.js';
import { FakeHost } from '../testing/fakes.js';

test('custom adb server host/port and serial are passed on every call (artemis #122)', async () => {
  const host = new FakeHost();
  const adb = new Adb({ adbPath: '/sdk/adb', run: host.run, env: { ANDROID_ADB_SERVER_PORT: '5099', ADB_SERVER_HOST: '10.0.0.2' } });
  await adb.forceStop('R58M', 'com.example.app');
  assert.deepEqual(host.calls[0]!.args, ['-H', '10.0.0.2', '-P', '5099', '-s', 'R58M', 'shell', 'am', 'force-stop', 'com.example.app']);
  assert.equal(host.calls[0]!.file, '/sdk/adb');
  assert.throws(() => new Adb({ serverPort: 70000 }), /invalid adb server port/);
});

test('device-shell arguments are quoted, so values cannot inject commands (artemis #55)', () => {
  assert.equal(quoteDeviceArg('com.example.app'), 'com.example.app');
  assert.equal(quoteDeviceArg('a;reboot'), "'a;reboot'");
  assert.equal(quoteDeviceArg("it's"), "'it'\\''s'");
  assert.equal(quoteDeviceArg(''), "''");
  assert.throws(() => quoteDeviceArg('a\nb'));
  assert.throws(() => assertAppId('com.x;rm'), /invalid app id/);
});

test('install failure printed with exit 0 is still a failure', async () => {
  const host = new FakeHost();
  host.hooks.push(() => ({ code: 0, stdout: 'Failure [INSTALL_FAILED_VERSION_DOWNGRADE]', stderr: '' }));
  const adb = new Adb({ adbPath: 'adb', run: host.run, env: {} });
  await assert.rejects(adb.install('s', '/x.apk'), /INSTALL_FAILED_VERSION_DOWNGRADE/);
});

test('discovery: adb devices and simctl list', async () => {
  assert.deepEqual(parseAdbDevices('List of devices attached\nemulator-5554\tdevice product:sdk model:Pixel_7 transport_id:3\nR58M\tunauthorized\n'), [
    { serial: 'emulator-5554', state: 'device', product: 'sdk', model: 'Pixel_7', transportId: '3' },
    { serial: 'R58M', state: 'unauthorized' },
  ]);
  const host = new FakeHost();
  const devices = await discoverAndroid(new Adb({ adbPath: 'adb', run: host.run, env: {} }));
  assert.deepEqual(devices, [{ id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel_7', osVersion: '14', state: 'ready' }]);
  const sim = new Simctl(async () => ({ code: 0, stderr: '', stdout: JSON.stringify({ devices: {
    'com.apple.CoreSimulator.SimRuntime.iOS-17-5': [{ udid: 'U1', name: 'iPhone 15', state: 'Booted', isAvailable: true }, { udid: 'U2', name: 'iPad', state: 'Shutdown', isAvailable: true }],
    'com.apple.CoreSimulator.SimRuntime.watchOS-10-0': [{ udid: 'W', name: 'Watch', state: 'Booted' }],
  } }) }));
  assert.deepEqual(await discoverIos(sim), [
    { id: 'U1', platform: 'ios', kind: 'simulator', name: 'iPhone 15', osVersion: '17.5', state: 'ready' },
    { id: 'U2', platform: 'ios', kind: 'simulator', name: 'iPad', osVersion: '17.5', state: 'shutdown' },
  ]);
  const missing = new Simctl(async () => { throw Object.assign(new Error('spawn xcrun ENOENT'), { code: 'ENOENT' }); });
  assert.deepEqual(await discoverIos(missing), []);
});
