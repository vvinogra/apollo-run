import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { launchFailure, xctestOpenFailure, type LaunchRecovery } from '../ios/launch-failure.js';
import { DriverActionError } from '../types.js';
import { makeXmlPlist } from './fixtures-zip-plist.js';
import { makeIos, testTempDir } from './helpers.js';

const gone = (): Error => Object.assign(new Error('14 UNAVAILABLE: Connection dropped'), { code: 14 });
const late = (): Error => Object.assign(new Error('4 DEADLINE_EXCEEDED: Deadline exceeded after 60.002s'), { code: 4 });
const launch = (appId: string) => ({ type: 'launch_app', appId }) as const;
const runners = (spawned: { args: string[] }[]): number => spawned.filter((c) => c.args.includes('--console')).length;

test('iOS: launching an app that is not installed says so, not that the driver was lost', async () => {
  const { driver, rpc, host } = makeIos();
  await driver.start();
  rpc.on('launchApp', () => { throw gone(); });
  await assert.rejects(driver.perform(launch('com.example.missing')), { message: 'launchApp failed: com.example.missing is not installed on this device' });
  assert.equal(runners(host.spawned), 2, 'the runner that ended is replaced');
  // An installed app that took the runner with it keeps the message that says that.
  await assert.rejects(driver.perform(launch('com.example.app')), { message: /driver connection lost during the action/ });
  await driver.dispose();
});

test('iOS: a launch that does not come back stops the app and replaces the runner', async () => {
  const { driver, rpc, host } = makeIos();
  await driver.start();
  rpc.on('launchApp', () => { throw late(); });
  const before = host.calls.length;
  await assert.rejects(driver.perform(launch('com.example.app')), (e: Error) => {
    assert.ok(e instanceof DriverActionError, String(e));
    assert.equal(e.message, 'launchApp failed: com.example.app did not finish launching in time; it was stopped and the driver restarted');
    return true;
  });
  const after = host.calls.slice(before).map((c) => c.args.join(' '));
  const ended = after.findIndex((c) => c.startsWith('simctl terminate') && c.endsWith(' com.example.app'));
  const restarted = after.findIndex((c) => c.startsWith('simctl listapps'));
  assert.ok(ended >= 0 && ended < restarted, `the app is stopped before the new runner is up: ${after.join(' | ')}`);
  assert.equal(runners(host.spawned), 2);
  // The next action goes to the new runner.
  await driver.perform({ type: 'home' });
  await driver.dispose();
});

test('iOS: only a launch that did not come back is explained', async () => {
  const asked: string[] = [];
  const recovery: LaunchRecovery = {
    installedApps: async () => { asked.push('list'); return []; },
    endApp: async () => { asked.push('end'); },
    restartRunner: async () => { throw new Error('no runner came up'); },
    abandoned: () => { asked.push('abandoned'); },
  };
  const refused = new DriverActionError('launchApp', 'App failed to reach foreground state: 1');
  assert.equal(await launchFailure(refused, 'com.example.app', recovery, undefined), refused);
  // A call given up on is left to the driver to mend, behind it; one that was answered is not.
  const answered = new DriverActionError('launchApp', 'App failed to reach foreground state: 1');
  assert.equal(await launchFailure(answered, 'com.example.app', recovery, AbortSignal.abort()), answered);
  assert.deepEqual(asked, []);
  const cancelled = late();
  assert.equal(await launchFailure(cancelled, 'com.example.app', recovery, AbortSignal.abort()), cancelled);
  assert.deepEqual(asked.splice(0), ['abandoned']);
  // A list that says nothing is not "not installed".
  const lost = new DriverActionError('launchApp', 'driver connection lost during the action', { cause: gone() });
  assert.equal(await launchFailure(lost, 'com.example.app', recovery, undefined), lost);
  const stuck = await launchFailure(late(), 'com.example.app', recovery, undefined);
  assert.match((stuck as Error).message, /did not finish launching in time; the driver could not be restarted: no runner came up/);
  const kept = await launchFailure(late(), 'com.example.app', { ...recovery, endApp: async () => { throw new Error('no such process'); }, restartRunner: async () => {} }, undefined);
  assert.match((kept as Error).message, /the driver was restarted, but the app could not be stopped/);
});

test('iOS: a step before the launch that fails keeps its own error', async () => {
  const { driver, rpc, host } = makeIos();
  await driver.start();
  // An exit code of 1 or 4 from a host tool reads like a gRPC status.
  host.hooks.push((c) => {
    if (c.args.includes('get_app_container')) throw Object.assign(new Error('the container could not be read'), { code: 1 });
    return undefined;
  });
  const calls = rpc.calls.length;
  await assert.rejects(driver.perform({ ...launch('com.example.missing'), clearState: true }), /clear state: the container could not be read/);
  assert.ok(!rpc.calls.slice(calls).some((c) => c.method === 'launchApp'));
  assert.equal(runners(host.spawned), 1, 'no restart for it');
  await driver.dispose();
});

/** `launchApp` that is cancelled while it runs, as a launch that hangs is given up on. */
const cancelledLaunch = (abort: AbortController) => (_req: unknown, opts?: { signal?: AbortSignal | undefined }) => new Promise<never>((_, reject) => {
  opts?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('1 CANCELLED: Cancelled on client'), { code: 1 })), { once: true });
  abort.abort(new Error('cancelled'));
});

test('iOS: a launch the caller gave up on does not leave the runner held', async () => {
  const { driver, rpc, host } = makeIos();
  await driver.start();
  const abort = new AbortController();
  rpc.on('launchApp', cancelledLaunch(abort));
  // XCTest keeps the runner inside the launch: it answers nothing until another one is up.
  rpc.on('getDriverInfo', () => {
    if (runners(host.spawned) === 1) throw late();
    return { success: true, protocolVersion: 'apollo.driver/1', platform: 'ios', osVersion: '', hierarchyReady: true, capabilities: [], deviceId: rpc.deviceId ?? '' };
  });
  let servedBy = 0;
  rpc.on('home', () => { servedBy = runners(host.spawned); return { success: true }; });
  const before = host.calls.length;
  await assert.rejects(driver.perform(launch('com.example.app'), abort.signal));
  await driver.perform({ type: 'home' });
  assert.equal(servedBy, 2, 'the call after it waits for the new runner');
  assert.ok(host.calls.slice(before).some((c) => c.args.join(' ').startsWith('simctl terminate') && c.args.at(-1) === 'com.example.app'), 'the app is stopped');
  await driver.dispose();
});

test('iOS: an install after a launch the caller gave up on waits for the new runner', async () => {
  const { driver, rpc, host } = makeIos();
  await driver.start();
  const app = join(testTempDir('apollo-simapp-'), 'Example.app');
  mkdirSync(app);
  writeFileSync(join(app, 'Info.plist'), makeXmlPlist({ CFBundleIdentifier: 'com.example.app', CFBundleSupportedPlatforms: ['iPhoneSimulator'], DTPlatformName: 'iphonesimulator', MinimumOSVersion: '17.0', CFBundleShortVersionString: '1.0' }));
  const abort = new AbortController();
  rpc.on('launchApp', cancelledLaunch(abort));
  // XCTest keeps the runner inside the launch: it answers nothing until another one is up.
  const held = (): void => { if (runners(host.spawned) === 1) throw late(); };
  rpc.on('getDriverInfo', () => {
    held();
    return { success: true, protocolVersion: 'apollo.driver/1', platform: 'ios', osVersion: '', hierarchyReady: true, capabilities: [], deviceId: rpc.deviceId ?? '' };
  });
  rpc.on('updateAppIds', () => { held(); return { success: true }; });
  await assert.rejects(driver.perform(launch('com.example.app'), abort.signal));
  await driver.installApp(app);
  assert.equal(runners(host.spawned), 2);
  await driver.dispose();
});

test('iOS: a release while an install waits for a mend leaves nothing installed', async () => {
  const { driver, rpc, host } = makeIos();
  await driver.start();
  const app = join(testTempDir('apollo-simapp-'), 'Example.app');
  mkdirSync(app);
  writeFileSync(join(app, 'Info.plist'), makeXmlPlist({ CFBundleIdentifier: 'com.example.app', CFBundleSupportedPlatforms: ['iPhoneSimulator'], DTPlatformName: 'iphonesimulator', MinimumOSVersion: '17.0', CFBundleShortVersionString: '1.0' }));
  const abort = new AbortController();
  rpc.on('launchApp', cancelledLaunch(abort));
  rpc.on('getDriverInfo', () => { throw late(); });
  await assert.rejects(driver.perform(launch('com.example.app'), abort.signal));
  const installing = assert.rejects(driver.installApp(app), /disposed/);
  await driver.dispose();
  await installing;
  assert.deepEqual(host.calls.filter((c) => c.args.includes('install') && c.args.includes(app)), []);
});

test('iOS: a cancelled launch that the runner came out of restarts nothing', async () => {
  const { driver, rpc, host } = makeIos();
  await driver.start();
  const abort = new AbortController();
  rpc.on('launchApp', cancelledLaunch(abort));
  const before = host.calls.length;
  await assert.rejects(driver.perform(launch('com.example.app'), abort.signal));
  await driver.perform({ type: 'home' });
  assert.equal(runners(host.spawned), 1);
  assert.ok(!host.calls.slice(before).some((c) => c.args.includes('terminate')), 'the app is left running');
  await driver.dispose();
});

test('iOS: a launch given up on while another is being mended starts no second mend', async () => {
  const { driver, rpc, host } = makeIos();
  await driver.start();
  const first = new AbortController();
  rpc.on('launchApp', cancelledLaunch(first));
  let release = (): void => {};
  const held = new Promise<void>((done) => { release = done; });
  rpc.on('getDriverInfo', async () => {
    if (runners(host.spawned) === 1) { await held; throw late(); }
    return { success: true, protocolVersion: 'apollo.driver/1', platform: 'ios', osVersion: '', hierarchyReady: true, capabilities: [], deviceId: rpc.deviceId ?? '' };
  });
  const before = host.calls.length;
  await assert.rejects(driver.perform(launch('com.example.app'), first.signal));
  // The second one never reaches the runner: it is given up on while it waits for the mend.
  const second = new AbortController();
  const waiting = driver.perform(launch('com.example.other'), second.signal);
  setTimeout(() => second.abort(new Error('cancelled')), 20);
  await assert.rejects(waiting);
  release();
  await driver.perform({ type: 'home' });
  const ended = host.calls.slice(before).filter((c) => c.args.includes('terminate')).map((c) => c.args.at(-1));
  // The runner's own app is stopped by its restart; of the two launched, only the one that was sent.
  assert.deepEqual(ended.filter((id) => id?.startsWith('com.example.')), ['com.example.app']);
  assert.equal(runners(host.spawned), 2);
  await driver.dispose();
});

test('iOS: an app of Apple\'s that no list can name is said to be perhaps not installed', async () => {
  const recovery: LaunchRecovery = {
    installedApps: async () => [], endApp: async () => {}, restartRunner: async () => {}, abandoned: () => {},
  };
  const lost = new DriverActionError('launchApp', 'driver connection lost during the action', { cause: gone() });
  const said = await launchFailure(lost, 'com.apple.Missing', recovery, undefined);
  assert.equal((said as Error).message, 'launchApp failed: com.apple.Missing could not be launched; it may not be installed (the driver connection was lost)');
  // Where the list does name Apple's apps, one that is in it keeps the message that says what happened.
  assert.equal(await launchFailure(lost, 'com.apple.Preferences', { ...recovery, installedApps: async () => ['com.apple.Preferences'] }, undefined), lost);
});

// As the runner prints it, seen on an iOS 26.1 simulator with an app whose library is missing.
const XCTEST_SAID = '<unknown>:0: error: -[apollo_ios_test.ApolloDriverTest testDriver] : Failed to launch com.example.app: '
  + 'The request to open "com.example.app" failed. The process did launch, but has since exited or crashed.';

test('iOS: what XCTest said of an app it could not open is read from the runner\'s output', () => {
  assert.deepEqual(xctestOpenFailure(XCTEST_SAID), {
    appId: 'com.example.app',
    said: 'The request to open "com.example.app" failed. The process did launch, but has since exited or crashed.',
  });
  assert.equal(xctestOpenFailure('t =     2.40s Open com.example.app'), undefined);
});

test('iOS: a failed launch of an installed app says why XCTest said it failed', async () => {
  const { driver, rpc, host } = makeIos();
  await driver.start();
  rpc.on('launchApp', () => {
    // The runner prints the reason and ends; the call only sees the connection drop.
    host.spawned.filter((c) => c.args.includes('--console')).at(-1)!.stderr.write(`${XCTEST_SAID}\n`);
    throw gone();
  });
  await assert.rejects(driver.perform(launch('com.example.app')), {
    message: 'launchApp failed: com.example.app could not be launched: The request to open "com.example.app" failed. '
      + 'The process did launch, but has since exited or crashed. (the driver connection was lost)',
  });
  // What an earlier launch printed is not said of a later one.
  rpc.on('launchApp', () => { throw gone(); });
  await assert.rejects(driver.perform(launch('com.example.app')), { message: /driver connection lost during the action/ });
  await driver.dispose();
});
