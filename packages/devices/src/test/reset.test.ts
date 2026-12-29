import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DeviceInfo, DisposeOptions, Driver } from '../types.js';
import { DeviceResetError, DriverStopError } from '../types.js';
import { LocalDevicePool } from '../pool.js';
import { FakeClock, type FakeHost } from '../testing/fakes.js';
import { androidDevice, makeAndroid, makeIos, testTempDir } from './helpers.js';

// appolo-gmd.2: when the runner releases a device with `reset: true` (a driver call may still be
// running), the driver stops first and then the device is reset; a device whose reset failed is
// never leased again by that pool.

test('Android reset: driver stopped first, then the launched apps are force-stopped and Home is pressed', async () => {
  const { driver, host } = makeAndroid();
  await driver.start();
  await driver.perform({ type: 'launch_app', appId: 'com.example.app' });
  const before = host.adbCommands().length;
  await driver.dispose({ reset: true });
  const after = host.adbCommands().slice(before);
  const stopDriver = after.findIndex((c) => c === 'shell am force-stop app.apollo.android');
  const stopApp = after.indexOf('shell am force-stop com.example.app');
  const home = after.indexOf('shell input keyevent KEYCODE_HOME');
  assert.ok(stopDriver >= 0, `driver stopped: ${after.join(' | ')}`);
  assert.ok(stopApp > stopDriver, 'app stopped after the driver, so no stray call lands after the reset');
  assert.ok(home > stopApp);
});

test('Android dispose without reset leaves the apps alone', async () => {
  const { driver, host } = makeAndroid();
  await driver.start();
  await driver.perform({ type: 'launch_app', appId: 'com.example.app' });
  const before = host.adbCommands().length;
  await driver.dispose();
  const after = host.adbCommands().slice(before);
  assert.ok(!after.includes('shell am force-stop com.example.app'));
  assert.ok(!after.includes('shell input keyevent KEYCODE_HOME'));
});

test('a failed reset rejects with DeviceResetError; a lost lease is never reset nor blamed', async () => {
  const { driver, host } = makeAndroid();
  await driver.start();
  host.hooks.push(async (call) => (call.args.includes('KEYCODE_HOME') ? { code: 1, stdout: '', stderr: 'device offline' } : undefined));
  await assert.rejects(driver.dispose({ reset: true }), (e: unknown) => e instanceof DeviceResetError && /device offline/.test(e.message));
  // Disposed already: a second reset request cannot claim the device is clean.
  await assert.rejects(driver.dispose({ reset: true }), DeviceResetError);

  const lease = new AbortController();
  const lost = makeAndroid({ leaseSignal: lease.signal });
  await lost.driver.start();
  lease.abort(new Error('lock taken over'));
  const before = lost.host.adbCommands().length;
  await lost.driver.dispose({ reset: true });
  assert.ok(!lost.host.adbCommands().slice(before).includes('shell input keyevent KEYCODE_HOME'), 'someone else\'s device is not touched');
});

/** The cleanup error whose cause is a DriverStopError, from a dispose's DeviceResetError or AggregateError. */
function stopErrorIn(e: unknown): DriverStopError | undefined {
  const errors = e instanceof AggregateError ? e.errors : e instanceof Error && e.cause instanceof AggregateError ? e.cause.errors : [];
  return (errors as Error[]).map((x) => x.cause).find((c): c is DriverStopError => c instanceof DriverStopError);
}

test('Android: an instrumentation that does not stop turns a reset into DeviceResetError (quarantine); the device is not reset', async () => {
  const stuck = (host: FakeHost): void => {
    host.hooks.push((call) => (call.args.includes('pidof') && call.args.includes('app.apollo.android') ? { code: 0, stdout: '1234\n', stderr: '' } : undefined));
  };
  const { driver, host } = makeAndroid({ clock: new FakeClock() });
  await driver.start();
  await driver.perform({ type: 'launch_app', appId: 'com.example.app' });
  stuck(host);
  const before = host.adbCommands().length;
  await assert.rejects(driver.dispose({ reset: true }), (e: unknown) => {
    assert.ok(e instanceof DeviceResetError, String(e));
    assert.match(e.message, /^reset of emulator-5554 failed: the on-device driver did not stop: cleanup instrumentation: the instrumentation \(app\.apollo\.android\) was still running after 5000 ms$/);
    assert.ok(stopErrorIn(e), 'the stop error is in the cause');
    return true;
  });
  assert.ok(!host.adbCommands().slice(before).includes('shell input keyevent KEYCODE_HOME'), 'no reset is claimed on a device the driver may still drive');

  // adb cannot tell whether it stopped (the check itself fails): the same.
  const unsure = makeAndroid({ clock: new FakeClock() });
  await unsure.driver.start();
  unsure.host.hooks.push((call) => (call.args.includes('pidof') ? Promise.reject(new Error('adb timed out after 10000 ms')) : undefined));
  await assert.rejects(unsure.driver.dispose({ reset: true }), (e: unknown) => e instanceof DeviceResetError && /could not confirm the instrumentation stopped: adb timed out/.test(e.message));

  // Without a reset it is a cleanup error (AggregateError), not a quarantine.
  const plain = makeAndroid({ clock: new FakeClock() });
  await plain.driver.start();
  stuck(plain.host);
  await assert.rejects(plain.driver.dispose(), (e: unknown) => e instanceof AggregateError && !(e instanceof DeviceResetError) && stopErrorIn(e) !== undefined);
});

test('iOS: a runner that simctl cannot terminate turns a reset into DeviceResetError; without a reset it is a cleanup error', async () => {
  const failTerminate = (host: FakeHost): void => {
    host.hooks.unshift((call) => (call.args.includes('terminate') && call.args.includes('app.apollo.iosUITests.simrunner.xctrunner')
      ? { code: 1, stdout: '', stderr: 'CoreSimulatorService connection became invalid' } : undefined));
  };
  const { driver, host } = makeIos();
  await driver.start();
  await driver.perform({ type: 'launch_app', appId: 'com.example.app' }).catch(() => undefined);
  failTerminate(host);
  await assert.rejects(driver.dispose({ reset: true }), (e: unknown) => e instanceof DeviceResetError
    && /the on-device driver did not stop: cleanup runner: the XCTest runner did not stop: simctl terminate .* failed: CoreSimulatorService/.test(e.message));
  assert.ok(!host.simctlCommands().includes('simctl terminate AAAA-BBBB com.example.app'), 'the apps are not reset');

  const plain = makeIos();
  await plain.driver.start();
  failTerminate(plain.host);
  await assert.rejects(plain.driver.dispose(), (e: unknown) => e instanceof AggregateError && !(e instanceof DeviceResetError) && stopErrorIn(e) !== undefined);
});

test('pool: a driver that did not stop on a reset release is quarantined', async () => {
  const { driver, host } = makeAndroid({ clock: new FakeClock() });
  const pool = new LocalDevicePool({
    lockDir: testTempDir('apollo-locks-'), pollMs: 10,
    discover: async () => [{ ...androidDevice, state: 'ready' }],
    createDriver: async () => driver.start(),
  });
  const leased = await pool.acquire({ id: 'emulator-5554' });
  host.hooks.push((call) => (call.args.includes('pidof') && call.args.includes('app.apollo.android') ? { code: 0, stdout: '1234\n', stderr: '' } : undefined));
  await assert.rejects(pool.release(leased, { reset: true }), DeviceResetError);
  assert.match(pool.quarantinedDevices().get('emulator-5554') ?? '', /the on-device driver did not stop/);
});

test('iOS reset terminates the launched apps after the runner stopped', async () => {
  const { driver, host } = makeIos();
  await driver.start();
  await driver.perform({ type: 'launch_app', appId: 'com.example.app' }).catch(() => undefined);
  await driver.dispose({ reset: true });
  const s = host.simctlCommands();
  assert.ok(s.includes('simctl terminate AAAA-BBBB com.example.app'), s.join(' | '));
});

const devices: DeviceInfo[] = [
  { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'a', osVersion: '14', state: 'ready' },
  { id: 'emulator-5556', platform: 'android', kind: 'emulator', name: 'b', osVersion: '14', state: 'ready' },
];

function fakeDriver(device: DeviceInfo, log: string[], failReset: Set<string>, failCleanup: Set<string>): Driver {
  return {
    device,
    observe: async () => { throw new Error('unused'); },
    waitForStable: async () => { throw new Error('unused'); },
    perform: async () => undefined,
    startRecording: async () => undefined,
    stopRecording: async () => undefined,
    dispose: async (opts?: DisposeOptions) => {
      log.push(`dispose ${device.id}${opts?.reset ? ' reset' : ''}`);
      if (opts?.reset && failReset.has(device.id)) throw new DeviceResetError(device.id, 'adb: device offline');
      if (failCleanup.has(device.id)) throw new AggregateError([new Error('logcat would not stop')], 'dispose failed');
    },
  };
}

function makePool(failReset = new Set<string>(), failCleanup = new Set<string>()) {
  const log: string[] = [];
  const pool = new LocalDevicePool({
    lockDir: testTempDir('apollo-locks-'), pollMs: 10,
    discover: async () => devices,
    createDriver: async (d) => fakeDriver(d, log, failReset, failCleanup),
  });
  return { pool, log };
}

test('pool.release passes reset to the driver; a clean reset keeps the device in use', async () => {
  const { pool, log } = makePool();
  const a = await pool.acquire({ id: 'emulator-5554' });
  await pool.release(a, { reset: true });
  assert.deepEqual(log, ['dispose emulator-5554 reset']);
  const again = await pool.acquire({ id: 'emulator-5554' });
  await pool.release(again);
  assert.deepEqual(log.at(-1), 'dispose emulator-5554');
  assert.equal(pool.quarantinedDevices().size, 0);
});

test('pool: a device whose reset failed is quarantined; others are still leased', async () => {
  const { pool } = makePool(new Set(['emulator-5554']));
  const a = await pool.acquire({ id: 'emulator-5554' });
  await assert.rejects(pool.release(a, { reset: true }), (e: unknown) => e instanceof DeviceResetError && e.deviceId === 'emulator-5554');
  assert.deepEqual(pool.leased(), [], 'the lock is released anyway');
  assert.match(pool.quarantinedDevices().get('emulator-5554') ?? '', /device offline/);
  // The other device is handed out; the quarantined one never again.
  const b = await pool.acquire({ platform: 'android' });
  assert.equal(b.device.id, 'emulator-5556');
  await pool.release(b);
  await assert.rejects(pool.acquire({ id: 'emulator-5554' }), (e: unknown) => e instanceof DeviceResetError && /not leased again/.test(e.message));
  const c = await pool.acquire({ platform: 'android' });
  assert.equal(c.device.id, 'emulator-5556');
  await pool.release(c);
});

test('pool: a waiting acquire is not handed a device whose reset failed', async () => {
  const { pool } = makePool(new Set(['emulator-5554']));
  const a = await pool.acquire({ id: 'emulator-5554' });
  const b = await pool.acquire({ id: 'emulator-5556' });
  const waiting = pool.acquire({ platform: 'android' });
  await assert.rejects(pool.release(a, { reset: true }), DeviceResetError);
  await pool.release(b);
  const c = await waiting;
  assert.equal(c.device.id, 'emulator-5556');
  await pool.release(c);
});

test('pool: a cleanup error alone does not quarantine the device', async () => {
  const { pool } = makePool(new Set(), new Set(['emulator-5554']));
  const a = await pool.acquire({ id: 'emulator-5554' });
  await assert.rejects(pool.release(a, { reset: true }), (e: unknown) => e instanceof AggregateError && !(e instanceof DeviceResetError));
  assert.equal(pool.quarantinedDevices().size, 0);
});

test('Android: a launch the app lock refuses is not recorded, so reset never touches that app', async () => {
  const { driver, host } = makeAndroid();
  await driver.start();
  driver.setLockedPackage('com.example.app');
  await assert.rejects(driver.perform({ type: 'launch_app', appId: 'com.other.app' }));
  await assert.rejects(driver.perform({ type: 'launch_app', appId: 'not a package' }));
  const before = host.adbCommands().length;
  await driver.dispose({ reset: true });
  const after = host.adbCommands().slice(before);
  assert.ok(!after.some((c) => c.includes('com.other.app') || c.includes('not a package')), after.join(' | '));
  assert.ok(after.includes('shell input keyevent KEYCODE_HOME'));
});

test('a lease lost while the reset runs stops the reset without blaming the device', async () => {
  const lease = new AbortController();
  const { driver, host } = makeAndroid({ leaseSignal: lease.signal });
  await driver.start();
  await driver.perform({ type: 'launch_app', appId: 'com.example.app' });
  let hung = false;
  host.hooks.push((call) => {
    if (!call.args.includes('force-stop') || !call.args.includes('com.example.app')) return undefined;
    hung = true;
    const signal = call.opts?.signal;
    // Hangs until aborted, as a stuck adb would.
    return new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true }));
  });
  const disposing = driver.dispose({ reset: true });
  while (!hung) await new Promise((r) => setTimeout(r, 5));
  lease.abort(new Error('lock taken over'));
  await disposing; // resolves: the device is someone else's now, not dirty
  assert.ok(!host.adbCommands().includes('shell input keyevent KEYCODE_HOME'), 'nothing more was sent after the lease went');
});
