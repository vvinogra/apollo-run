import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fingerprintEnrolled } from '../android/AndroidDriver.js';
import { DriverActionError } from '../types.js';
import { FakeHost } from '../testing/fakes.js';
import { androidDevice, makeAndroid, makeIos } from './helpers.js';

const ENROLLED = 'Fingerprint Manager state:\n{"service":"Fingerprint Manager","prints":[{"id":0,"count":1,"accept":3,"reject":0,"acceptCrypto":0,"rejectCrypto":0,"lockout":0,"permanentLockout":0}]}';
const EMPTY = '{"service":"Fingerprint Manager","prints":[{"id":0,"count":0,"accept":0,"reject":0}]}';

/** A host whose `dumpsys fingerprint` answers `out` (exit `code`). */
function hostWithDumpsys(out: string, code = 0): FakeHost {
  const host = new FakeHost();
  host.hooks.push((c) => (c.args.includes('dumpsys') && c.args.includes('fingerprint') ? { code, stdout: out, stderr: '' } : undefined));
  return host;
}

test('fingerprint enrollment is read from dumpsys', () => {
  assert.equal(fingerprintEnrolled(ENROLLED), true);
  assert.equal(fingerprintEnrolled(EMPTY), false);
  assert.equal(fingerprintEnrolled('{"prints":[{"id":0,"count":0},{"id":10,"count":2}]}'), true, 'any user counts');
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
      '-s emulator-5554 emu finger touch 1',
      '-s emulator-5554 emu finger remove',
      '-s emulator-5554 shell dumpsys fingerprint',
      '-s emulator-5554 emu finger touch 2',
      '-s emulator-5554 emu finger remove',
    ]);
    const n = host.calls.length;
    await driver.perform({ type: 'biometric', result: 'enroll' });
    assert.deepEqual(host.calls.slice(n).map((c) => c.args.join(' ')), ['-s emulator-5554 shell dumpsys fingerprint'], 'enroll is a checked no-op');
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
    await assert.rejects(physical.driver.perform({ type: 'biometric', result: 'match' }), /needs an Android emulator; R58M123 is a physical device/);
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
  await driver.start();
  try {
    const before = host.calls.length;
    await driver.perform({ type: 'biometric', result: 'enroll' });
    await driver.perform({ type: 'biometric', result: 'match' });
    await driver.perform({ type: 'biometric', result: 'no_match' });
    assert.deepEqual(host.calls.slice(before).filter((c) => c.file === 'xcrun').map((c) => c.args.join(' ')), [
      'simctl spawn AAAA-BBBB notifyutil -s com.apple.BiometricKit.enrollmentChanged 1',
      'simctl spawn AAAA-BBBB notifyutil -p com.apple.BiometricKit.enrollmentChanged',
      'simctl spawn AAAA-BBBB notifyutil -p com.apple.BiometricKit_Sim.pearl.match',
      'simctl spawn AAAA-BBBB notifyutil -p com.apple.BiometricKit_Sim.fingerTouch.match',
      'simctl spawn AAAA-BBBB notifyutil -p com.apple.BiometricKit_Sim.pearl.nomatch',
      'simctl spawn AAAA-BBBB notifyutil -p com.apple.BiometricKit_Sim.fingerTouch.nomatch',
    ]);
    host.hooks.push((c) => (c.file === 'xcrun' && c.args.includes('notifyutil') ? { code: 1, stdout: '', stderr: 'Unable to lookup in current state: Shutdown' } : undefined));
    await assert.rejects(driver.perform({ type: 'biometric', result: 'match' }), (e: unknown) => e instanceof DriverActionError && /Shutdown/.test(e.message));
  } finally {
    await driver.dispose();
  }
});
