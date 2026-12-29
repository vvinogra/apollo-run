// A signal no longer kills the commands the drivers run (the cleanups need them), so a cancel has to
// end the ones an operation is waiting on: each gets the operation's abort signal.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { FakeHost, RunCall } from '../testing/fakes.js';
import { IOS_DRIVER_RUNNER_BUNDLE_ID } from '../ios/IosSimulatorDriver.js';
import { makeAndroid, makeIos, testTempDir } from './helpers.js';

/**
 * The first command matching `match` hangs, and cancels `abort` once it does. A command given the
 * signal is ended by that; one given none answers as usual, and `ended` stays false.
 */
function cancelDuring(host: FakeHost, abort: AbortController, match: (line: string, call: RunCall) => boolean): { ended: boolean; seen: boolean } {
  const state = { ended: false, seen: false };
  host.hooks.push((call) => {
    if (state.seen || !match(call.args.join(' '), call)) return undefined;
    state.seen = true;
    const signal = call.opts?.signal;
    if (!signal) return undefined;
    return new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => { state.ended = true; reject(new Error('aborted')); }, { once: true });
      abort.abort(new Error('cancelled'));
    });
  });
  return state;
}

function png(): string {
  const file = join(mkdtempSync(join(tmpdir(), 'apollo-cancel-')), 'qr.png');
  writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]));
  return realpathSync(file);
}

test('android: a cancel ends the forward listing a start waits on', async () => {
  const { driver, host } = makeAndroid();
  const abort = new AbortController();
  const listing = cancelDuring(host, abort, (line) => line.endsWith('forward --list'));
  await assert.rejects(driver.start(abort.signal));
  assert.deepEqual(listing, { seen: true, ended: true });
  await driver.dispose();
});

test('android: a cancel ends the SDK lookup of an image injection', async () => {
  const { driver, host } = makeAndroid();
  await driver.start();
  const abort = new AbortController();
  const lookup = cancelDuring(host, abort, (line) => line.endsWith('getprop ro.build.version.sdk'));
  await assert.rejects(driver.perform({ type: 'inject_image', path: png(), to: 'gallery' }, abort.signal));
  assert.deepEqual(lookup, { seen: true, ended: true });
  await driver.dispose();
});

test('android: clearing the log before a capture does not take a minute to give up', async () => {
  const { driver, host } = makeAndroid();
  await driver.start();
  await driver.startLogCapture(join(testTempDir('apollo-cancel-log-'), 'logcat.txt'));
  const clear = host.calls.find((c) => c.args.join(' ').endsWith('logcat -c'));
  assert.equal(clear?.opts?.timeoutMs, 15_000);
  await driver.dispose();
});

for (const [name, match] of [
  ['the old runner is stopped', (line: string) => line.includes(`terminate`) && line.endsWith(IOS_DRIVER_RUNNER_BUNDLE_ID)],
  ['the installed apps are listed', (line: string) => line.startsWith('simctl listapps')],
  ['the app list is converted', (_line: string, call: RunCall) => call.file === 'plutil'],
] as const) {
  test(`ios: a cancel ends a start that waits while ${name}`, async () => {
    const { driver, host } = makeIos();
    const abort = new AbortController();
    const command = cancelDuring(host, abort, match);
    await assert.rejects(driver.start(abort.signal));
    assert.deepEqual(command, { seen: true, ended: true });
    await driver.dispose();
  });
}

test('ios: a cancel ends a kill_app', async () => {
  const { driver, host } = makeIos();
  await driver.start();
  const abort = new AbortController();
  const terminate = cancelDuring(host, abort, (line) => line.startsWith('simctl terminate') && line.endsWith('com.example.app'));
  await assert.rejects(driver.perform({ type: 'kill_app', appId: 'com.example.app' }, abort.signal));
  assert.deepEqual(terminate, { seen: true, ended: true });
  await driver.dispose();
});

test('ios: a cancel ends the container lookup of an app data read', async () => {
  const { driver, host } = makeIos();
  await driver.start();
  const abort = new AbortController();
  const lookup = cancelDuring(host, abort, (line) => line.includes('get_app_container'));
  // Not "has no data container": the lookup was never answered.
  await assert.rejects(driver.readAppData('com.example.app', 'a.txt', { maxBytes: 10, signal: abort.signal }), /cancelled/);
  assert.deepEqual(lookup, { seen: true, ended: true });
  await driver.dispose();
});

for (const [name, match] of [
  ['the app is stopped', (line: string) => line.startsWith('simctl terminate') && line.endsWith('com.example.app')],
  ['its container is looked up', (line: string) => line.includes('get_app_container')],
] as const) {
  test(`ios: a cancel ends a clear-state launch that waits while ${name}`, async () => {
    const { driver, host } = makeIos();
    await driver.start();
    const abort = new AbortController();
    const command = cancelDuring(host, abort, match);
    await assert.rejects(driver.perform({ type: 'launch_app', appId: 'com.example.app', clearState: true }, abort.signal));
    assert.deepEqual(command, { seen: true, ended: true });
    await driver.dispose();
  });
}
