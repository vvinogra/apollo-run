// An Android driver whose `am instrument` is gone, or whose UiAutomation is dead, still answers and
// can change nothing: the restores need another one. And what a release has not done is told.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { SignalCleanup } from '../core/cleanup.js';
import { FakeHost } from '../testing/fakes.js';
import { makeAndroid } from './helpers.js';

const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
const DEAD = 'SetLocale failed: android.os.DeadSystemException';

/** A device whose stored locale follows what `setLocale` last wrote, and whose settings `put` writes. */
function device(signals?: SignalCleanup) {
  const host = new FakeHost();
  let locale = 'en-US';
  const settings = new Map([['user_rotation', '0'], ['accelerometer_rotation', '1']]);
  host.hooks.push((c) => {
    const words = c.args.slice(c.args.indexOf('shell') + 1);
    if (words.join(' ') === 'settings get system system_locales') return ok(`${locale}\n`);
    if (words[0] !== 'settings' || words[2] !== 'system' || !settings.has(words[3]!)) return undefined;
    if (words[1] === 'get') return ok(`${settings.get(words[3]!)}\n`);
    settings.set(words[3]!, words[4]!);
    return ok();
  });
  const { driver, rpc } = makeAndroid({ host, ...(signals ? { signals } : {}) });
  /** The driver's connection, by number, up to which it can change nothing. */
  const dead = { upTo: 0, hold: undefined as Promise<void> | undefined };
  rpc.on('setLocale', async (req) => {
    await dead.hold;
    if (rpc.connects <= dead.upTo) return { success: false, message: DEAD };
    locale = (req as { locale: string }).locale;
    return { success: true };
  });
  return { driver, host, rpc, dead, settings, locale: () => locale };
}

test('android: a driver whose instrumentation has exited is replaced before the restores, though it still answers', async () => {
  const d = device();
  await d.driver.start();
  await d.driver.perform({ type: 'set_locale', locale: 'de-DE' });
  d.dead.upTo = d.rpc.connects;
  d.host.spawned.find((c) => c.args.includes('instrument'))!.exit(137);
  await d.driver.dispose();
  assert.equal(d.locale(), 'en-US');
  assert.equal(d.rpc.connects, d.dead.upTo + 1);
});

test('android: a restore that fails because the UiAutomation connection is dead is made through a new driver', async () => {
  const d = device();
  await d.driver.start();
  await d.driver.perform({ type: 'set_locale', locale: 'de-DE' });
  d.dead.upTo = d.rpc.connects;
  await d.driver.dispose();
  assert.equal(d.locale(), 'en-US');
});

test('android: the rotation is put back again once the driver is stopped, which can undo it', async () => {
  const d = device();
  await d.driver.start();
  await d.driver.perform({ type: 'rotate', orientation: 'landscape' });
  // As the driver's UiAutomation does when it goes: auto-rotate off again.
  d.host.hooks.unshift((c) => {
    if (c.args.join(' ').includes('force-stop app.apollo.android')) d.settings.set('accelerometer_rotation', '0');
    return undefined;
  });
  await d.driver.dispose();
  assert.equal(d.settings.get('accelerometer_rotation'), '1');
});

test('android: a rotation setting that stays changed after that is said', async () => {
  const d = device();
  await d.driver.start();
  await d.driver.perform({ type: 'rotate', orientation: 'landscape' });
  d.host.hooks.unshift((c) => (c.args.join(' ').endsWith('settings get system accelerometer_rotation') ? ok('0\n') : undefined));
  await assert.rejects(d.driver.dispose(), /left changed: accelerometer_rotation is "0", it was 1/);
});

test('android: what a release has not put back or stopped is told, for a process about to exit', async () => {
  const signals = new SignalCleanup(new EventEmitter() as unknown as NodeJS.Process, () => {}, 10_000, () => {});
  const d = device(signals);
  await d.driver.start();
  await d.driver.perform({ type: 'set_locale', locale: 'de-DE' });
  let answer = (): void => {};
  d.dead.hold = new Promise<void>((resolve) => { answer = resolve; });
  const released = d.driver.dispose();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(signals.whatIsLeft(), [
    'emulator-5554: cleanup restore system locales: not finished',
    'emulator-5554: the driver on the device may still be running',
  ]);
  answer();
  await released;
  assert.deepEqual(signals.whatIsLeft(), []);
});

test('android: the radios and the rotation the driver can undo are told too, not only the restores', async () => {
  const signals = new SignalCleanup(new EventEmitter() as unknown as NodeJS.Process, () => {}, 10_000, () => {});
  const d = device(signals);
  await d.driver.start();
  assert.deepEqual(signals.whatIsLeft(), ['emulator-5554: the driver on the device may still be running']);
  await d.driver.perform({ type: 'set_network', mode: 'offline' });
  await d.driver.perform({ type: 'rotate', orientation: 'landscape' });
  assert.deepEqual([...signals.whatIsLeft()].sort(), [
    'emulator-5554: cleanup network: not finished',
    'emulator-5554: cleanup restore rotation: not finished',
    'emulator-5554: cleanup rotation, once the driver stopped: not finished',
    'emulator-5554: the driver on the device may still be running',
  ]);
  await d.driver.dispose();
  assert.deepEqual(signals.whatIsLeft(), []);
});

test('android: a permission the driver cannot read back is put back through a new driver', async () => {
  const d = device();
  d.host.hooks.push((c) => (c.args.join(' ').endsWith('dumpsys package com.example.app')
    ? ok('  Package [com.example.app] (abc):\n      runtime permissions:\n        android.permission.CAMERA: granted=true, flags=[ ]\n') : undefined));
  let camera = 'allow';
  d.rpc.on('setPermissions', (req) => {
    if (d.rpc.connects <= d.dead.upTo) return { success: false, message: 'SetPermissions failed: could not read the permissions of com.example.app back: dumpsys package did not list it' };
    camera = (req as { permissions: Record<string, string> }).permissions['android.permission.CAMERA']!;
    return { success: true };
  });
  await d.driver.start();
  await d.driver.perform({ type: 'set_permissions', appId: 'com.example.app', permissions: { camera: 'deny' } });
  d.dead.upTo = d.rpc.connects;
  await d.driver.dispose();
  assert.equal(camera, 'allow');
});
