import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { resolveAdbPath } from '../android/adb.js';
import { AndroidDriver } from '../android/AndroidDriver.js';
import { IosSimulatorDriver } from '../ios/IosSimulatorDriver.js';
import { Simctl } from '../ios/simctl.js';
import type { DriverRpc } from '../grpc/messages.js';
import type { Driver } from '../types.js';
import { makeXmlPlist } from './fixtures-zip-plist.js';
import { testTempDir } from './helpers.js';
import { IOS_SCREENSHOT_MAX_LONG_EDGE, imageSize, iosScreenshotSize, type ImageSize } from './image-size.js';

/**
 * On-device smoke test. Skipped unless a device is named:
 *   APOLLO_SMOKE_ANDROID=emulator-5554 npm test -w @apollo-run/devices
 *   APOLLO_SMOKE_IOS=<simulator udid>  npm test -w @apollo-run/devices
 * Driver artifacts come from APOLLO_ANDROID_DRIVER_APK / APOLLO_ANDROID_TEST_APK
 * / APOLLO_IOS_RUNNER_APP or the default build output paths. Naming a device
 * installs the driver helpers on it; a dev build without
 * apollo-checksums.json also needs APOLLO_ALLOW_UNVERIFIED_HELPERS=1.
 */
async function smoke(driver: Driver, t: TestContext): Promise<ImageSize> {
  const obs = await driver.observe();
  assert.ok(obs.screenshot.length > 1000, 'real screenshot');
  assert.ok(obs.hierarchy.length > 0, 'real hierarchy');
  const shot = imageSize(obs.screenshot);
  assert.ok(shot, 'the screenshot is a PNG or JPEG with a readable size');
  // In the CI log: what one observation sends to a model and stores, and how long reading it takes.
  const reads = 5;
  const started = Date.now();
  let bytes = 0;
  for (let i = 0; i < reads; i++) bytes += (await driver.observe()).screenshot.length;
  t.diagnostic(`screenshot: ${shot.type} ${shot.width}x${shot.height} px for a ${obs.screen?.width}x${obs.screen?.height} screen, `
    + `${Math.round(bytes / reads)} bytes and ${Math.round((Date.now() - started) / reads)} ms per observe (mean of ${reads})`);
  await driver.perform({ type: 'home' });
  // Home (and on Android, Back) on the home screen change nothing on screen, and must still
  // succeed. iOS has no system Back: its driver reports failure without a navigation bar.
  await driver.perform({ type: 'home' });
  if (driver.device.platform === 'android') await driver.perform({ type: 'back' });
  // Swipe up from the lower middle of the home screen (opens the app drawer on Android); every
  // driver must implement it, so the agent can scroll.
  const screen = obs.screen ?? { width: 1080, height: 2400 };
  const x = Math.round(screen.width / 2);
  await driver.perform({ type: 'swipe', from: { x, y: Math.round(screen.height * 0.75) }, to: { x, y: Math.round(screen.height * 0.3) } });
  await driver.perform({ type: 'home' });
  const stable = await driver.waitForStable({ capMs: 5_000 });
  assert.equal(typeof stable.stable, 'boolean');
  t.diagnostic(`waitForStable: stable=${stable.stable} after ${stable.waitedMs} ms and ${stable.polls} screenshots`);
  // Whichever driver call an observation comes from, its screenshot has one size: the agent
  // compares the screenshots of two observations byte for byte (changed or not, stuck or not).
  assert.deepEqual(imageSize(stable.screenshot), shot, 'waitForStable and observe send screenshots of the same size');
  return shot;
}

/** The simulator's screen in pixels: the size of the screenshot `simctl` takes of it, which is never scaled. */
async function nativeSize(udid: string): Promise<ImageSize> {
  const file = join(testTempDir('apollo-native-shot-'), 'screen.png');
  await new Simctl().checked(['io', udid, 'screenshot', '--type=png', file], { timeoutMs: 30_000 });
  const size = imageSize(readFileSync(file));
  assert.ok(size, 'simctl wrote a PNG');
  return size;
}

const run = promisify(execFile);

/** What the runner logged of who takes keys, newest last. */
async function keyReasons(udid: string): Promise<string> {
  const { stdout } = await run('xcrun', ['simctl', 'spawn', udid, 'log', 'show', '--last', '2m', '--style', 'compact', '--predicate', 'process CONTAINS "apollo" AND eventMessage BEGINSWITH "keys:"'], { maxBuffer: 8 * 1024 * 1024 });
  return stdout.split('\n').filter((line) => line.includes('keys:')).slice(-12).join('\n');
}

/** The app in drivers/ios/smoke-app, built for a simulator on this machine: its path. */
async function smokeApp(): Promise<string> {
  const app = join(testTempDir('apollo-smoke-app-'), 'SmokeApp.app');
  mkdirSync(app);
  const source = fileURLToPath(new URL('../../../../drivers/ios/smoke-app/App.swift', import.meta.url));
  const target = `${process.arch === 'arm64' ? 'arm64' : 'x86_64'}-apple-ios17.0-simulator`;
  await run('xcrun', ['-sdk', 'iphonesimulator', 'swiftc', '-parse-as-library', '-target', target, '-o', join(app, 'SmokeApp'), source], { timeout: 600_000 });
  const plist = join(app, 'Info.plist');
  writeFileSync(plist, makeXmlPlist({
    CFBundleIdentifier: 'app.apollo.smokeapp', CFBundleExecutable: 'SmokeApp', CFBundleName: 'SmokeApp', CFBundlePackageType: 'APPL',
    CFBundleShortVersionString: '1.0', CFBundleVersion: '1', CFBundleSupportedPlatforms: ['iPhoneSimulator'],
    DTPlatformName: 'iphonesimulator', MinimumOSVersion: '17.0',
  }));
  // Without a launch screen the app runs in a smaller window.
  await run('plutil', ['-replace', 'UILaunchScreen', '-xml', '<dict/>', plist]);
  return app;
}
const adbShell = (serial: string, ...args: string[]) => run(resolveAdbPath(), ['-s', serial, 'shell', ...args], { timeout: 60_000 });

const android = process.env['APOLLO_SMOKE_ANDROID'];
test('smoke: Android emulator', { skip: !android && 'set APOLLO_SMOKE_ANDROID=<serial>' }, async (t) => {
  const driver = await new AndroidDriver({ device: { id: android!, platform: 'android', kind: 'emulator', name: android!, osVersion: '' }, helperInstall: {} }).start();
  try {
    await smoke(driver, t);
    // The host pings every 10 s while a call runs; a server that allows one ping in 5 minutes drops the call after 30 s.
    await t.test('a call the driver stays quiet on for over 30 s keeps its connection', async (quiet) => {
      // Two frames 40 s apart: the driver sends nothing until it has both. The notification shade opens
      // and shuts between them: the events once held the driver back far past its cap.
      const events = sleep(30_000).then(async () => {
        await adbShell(android!, 'cmd', 'statusbar', 'expand-notifications');
        await sleep(1_000);
        await adbShell(android!, 'cmd', 'statusbar', 'collapse');
      });
      const { waitedMs, totalMs, stable, polls } = await driver.waitForStable({ pollMs: 40_000, capMs: 45_000 });
      await events;
      // In the CI log: how much of the call was waiting for the screen, and what came after it.
      quiet.diagnostic(`waited ${waitedMs} ms of ${totalMs} ms, stable=${stable}, ${polls} screenshots`);
      // The whole call, not `waitedMs`: that leaves out the tree read when the screen settles.
      assert.ok((totalMs ?? 0) >= 35_000, `answered after ${totalMs} ms`);
      assert.ok((waitedMs ?? Infinity) <= 50_000, `waited ${waitedMs} ms with a cap of 45000 ms`);
      // Waited on the device, in one call: a driver that says it cannot is polled by the host instead.
      assert.ok((driver as unknown as { hasCapability(name: string): boolean }).hasCapability('observe_when_stable'));
    });
    /**
     * Drags the settings list slowly for [dragMs]: it reports that it scrolled all the while, so the
     * screen is never idle. `done` resolves when the drag ends.
     */
    const dragSettings = async (dragMs: number) => {
      // Settings is stopped first: left scrolled to its end, its list would not move and report nothing.
      await adbShell(android!, 'am', 'force-stop', 'com.android.settings');
      await adbShell(android!, 'am', 'start', '-W', '-a', 'android.settings.SETTINGS');
      const screen = (await driver.observe()).screen ?? { width: 1080, height: 2400 };
      const x = String(Math.round(screen.width / 2));
      const done = adbShell(android!, 'input', 'swipe', x, String(Math.round(screen.height * 0.75)), x, String(Math.round(screen.height * 0.25)), String(dragMs));
      // Time for adb to start the drag and the list to move: it takes a second or two on a slow emulator.
      await sleep(2_000);
      return { done };
    };

    await t.test('a screen that never stops reporting changes does not carry the wait past its cap', async (busy) => {
      const { done: drag } = await dragSettings(20_000);
      const { waitedMs, totalMs, stable, polls } = await driver.waitForStable({ capMs: 5_000 });
      busy.diagnostic(`waited ${waitedMs} ms of ${totalMs} ms, stable=${stable}, ${polls} screenshots`);
      // Room for the two reads of the elements on a slow emulator. Each once waited up to 10 s for the screen to be idle.
      assert.ok((totalMs ?? Infinity) <= 15_000, `answered after ${totalMs} ms with a cap of 5000 ms`);
      await drag;
      await driver.perform({ type: 'home' });
    });

    await t.test('a read of the elements of a screen that is never idle does not wait 10 s for it', async (busy) => {
      const { done } = await dragSettings(30_000);
      let dragging = true;
      const drag = done.then(() => { dragging = false; });
      const timed = async <T>(call: () => Promise<T>) => {
        const started = Date.now();
        return { result: await call(), ms: Date.now() - started };
      };
      const observed = await timed(() => driver.observe());
      // What the readiness check calls. No driver method reads the elements alone.
      const rpc = (driver as unknown as { rpc: DriverRpc }).rpc;
      const tree = await timed(() => rpc.call('getHierarchy', {}, { timeoutMs: 30_000 }));
      busy.diagnostic(`observe ${observed.ms} ms, getHierarchy ${tree.ms} ms`);
      assert.ok(dragging, 'the drag ended, and the screen may have gone idle, before both reads did');
      assert.ok(tree.result.success, tree.result.message);
      // A read of a busy screen waits its whole 2 s: a faster one means the drag moved nothing.
      assert.ok(Math.min(observed.ms, tree.ms) >= 1_500, `the screen was idle: read in ${observed.ms} ms and ${tree.ms} ms`);
      // Each read waits 2 s for an idle screen and then reads it. It once waited 10 s.
      assert.ok(observed.ms <= 8_000, `the observation took ${observed.ms} ms`);
      assert.ok(tree.ms <= 8_000, `the elements took ${tree.ms} ms`);
      await drag;
      await driver.perform({ type: 'home' });
    });

    await t.test('Home on a screen that is never idle does not wait 10 s for it', async (busy) => {
      const { done } = await dragSettings(30_000);
      let dragging = true;
      const drag = done.then(() => { dragging = false; });
      const started = Date.now();
      await driver.perform({ type: 'home' });
      const ms = Date.now() - started;
      busy.diagnostic(`home ${ms} ms`);
      assert.ok(dragging, 'the drag ended before Home did');
      // It waits 5 s for a quiet screen before the key: a faster one means the drag moved nothing.
      assert.ok(ms >= 4_000, `the screen was idle: Home took ${ms} ms`);
      assert.ok(ms <= 9_000, `Home took ${ms} ms`);
      await drag;
    });
  } finally {
    await driver.dispose();
  }
});

const ios = process.env['APOLLO_SMOKE_IOS'];
test('smoke: iOS simulator', { skip: !ios && 'set APOLLO_SMOKE_IOS=<udid>' }, async (t) => {
  const started = Date.now();
  const driver = await new IosSimulatorDriver({ device: { id: ios!, platform: 'ios', kind: 'simulator', name: ios!, osVersion: '' }, helperInstall: {} }).start();
  // CI gives the runner a long readiness budget; print the real start time so a slowdown shows.
  const { ms, launchMs, attempts } = driver.readiness!;
  t.diagnostic(`iOS driver started in ${Math.round((Date.now() - started) / 1000)}s; `
    + `its runner answered ${(ms / 1000).toFixed(1)} s after it was launched (${((launchMs ?? 0) / 1000).toFixed(1)} s of that simctl launching it), `
    + `on attempt ${attempts} (installing it is not counted)`);
  try {
    const shot = await smoke(driver, t);
    // The driver scales what it sends (ScreenshotScaling.swift): the whole screen, at most 1568 px on the long edge.
    const native = await nativeSize(ios!);
    t.diagnostic(`the simulator's own screenshot is ${native.width}x${native.height} px; the driver sent ${shot.width}x${shot.height}`);
    assert.ok(Math.max(shot.width, shot.height) <= IOS_SCREENSHOT_MAX_LONG_EDGE);
    // XCTest's capture can be a pixel short of the screen on an edge (1178 x 2556 on an iPhone 16
    // simulator whose screen is 1179 x 2556), so the rule is checked for those sizes too.
    const expected = [0, 1].flatMap((dw) => [0, 1].map((dh) => iosScreenshotSize(native.width - dw, native.height - dh)));
    assert.ok(expected.some((e) => e.width === shot.width && e.height === shot.height),
      `the driver sent ${shot.width}x${shot.height}; for a ${native.width}x${native.height} screen the rule gives ${expected.map((e) => `${e.width}x${e.height}`).join(' or ')}`);
    // A recording stopped with SIGINT ends cleanly, so a test's video is kept: stopRecording throws when it does not.
    const video = join(testTempDir('apollo-smoke-video-'), 'video.mp4');
    const { width, height } = (await driver.observe()).screen!;
    await driver.startRecording(video);
    // The recorder writes a frame when the screen changes: page the home screen and back.
    for (const [from, to] of [[0.8, 0.2], [0.2, 0.8]] as const) {
      await driver.perform({ type: 'swipe', from: { x: Math.round(width * from), y: Math.round(height / 2) }, to: { x: Math.round(width * to), y: Math.round(height / 2) } });
    }
    await driver.stopRecording();
    assert.ok(statSync(video).size > 0, 'the recording was written');
    // Settings opens with no field focused: a key would go nowhere, and the driver says so.
    await driver.perform({ type: 'launch_app', appId: 'com.apple.Preferences' });
    await driver.waitForStable({ capMs: 5_000 });
    await assert.rejects(driver.perform({ type: 'press_key', key: 'delete' }), /no field has the keyboard/);
    await assert.rejects(driver.perform({ type: 'input_text', text: 'nowhere' }), /no field has the keyboard/);
    await assert.rejects(driver.perform({ type: 'erase_text', count: 2 }), /no field has the keyboard/);
    // About has no field to tap. A field an app hides looks the same from outside, so the keys are
    // sent, and the driver says it saw nothing take them.
    for (const label of ['General', 'About']) {
      const row = (await driver.waitForStable({ capMs: 5_000 })).hierarchy.find((n) => n.label === label || n.text === label);
      assert.ok(row, `Settings shows ${label}`);
      await driver.perform({ type: 'tap', target: { x: row.bounds.x + row.bounds.width / 2, y: row.bounds.y + row.bounds.height / 2 } });
    }
    await driver.waitForStable({ capMs: 5_000 });
    for (const action of [{ type: 'press_key', key: 'delete' }, { type: 'input_text', text: 'nowhere' }, { type: 'erase_text', count: 2 }] as const) {
      const said = await driver.perform(action);
      assert.match(said?.note ?? '', /no field that takes input, is to be seen/, action.type);
      // The mark a replay goes by: the runner's words are the ones the adapter knows.
      assert.equal(said?.unseen, true, action.type);
    }

    // A form of the repo's own (drivers/ios/smoke-app): a Done over the keyboard, and a Return that
    // moves on to a field that takes five characters.
    await driver.installApp(await smokeApp());
    await driver.perform({ type: 'launch_app', appId: 'app.apollo.smokeapp' });
    const user = (await driver.waitForStable({ capMs: 5_000 })).hierarchy.find((n) => n.id === 'user');
    assert.ok(user, 'the form shows its first field');
    await driver.perform({ type: 'tap', target: { x: user.bounds.x + user.bounds.width / 2, y: user.bounds.y + user.bounds.height / 2 } });
    const typing = (await driver.waitForStable({ capMs: 5_000 })).hierarchy;
    assert.equal(typing.filter((n) => n.role === 'button' && n.label === 'Done').length, 1, 'the keyboard bar\'s button');
    await assert.rejects(driver.perform({ type: 'input_text', text: 'ada\n1234567' }),
      /kept only the first 5 of the 7 characters typed \(of what followed a Return, a tab or a delete\)/);
    const seen = (await driver.waitForStable({ capMs: 5_000 })).hierarchy.find((n) => n.id === 'seen');
    assert.equal(seen?.label, 'user=ada pass=12345');

    // On the home screen nothing is there to take a key. Home returns once XCTest says the app has
    // left, and on a slow machine it can still say what that app had for a moment after.
    await driver.perform({ type: 'home' });
    const left = Date.now();
    let tries = 1;
    while (!(await driver.perform({ type: 'press_key', key: 'enter' }))?.unseen) {
      assert.ok(Date.now() - left < 20_000, 'keys on the home screen say nothing was seen to take them');
      tries += 1;
      await sleep(500);
    }
    if (tries > 1) t.diagnostic(`the note came on try ${tries}, ${Date.now() - left} ms after Home; ${await keyReasons(ios!)}`);
  } finally {
    await driver.dispose();
  }
});
