import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import type { Driver, DriverAction } from '../types.js';
import { makeAndroid, makeIos } from './helpers.js';

/** Platform-neutral "agent" code: the only thing it knows is the Driver interface. */
async function agentStep(driver: Driver): Promise<{ roles: string[]; labels: (string | undefined)[]; foreground: string; stable: boolean }> {
  const obs = await driver.observe();
  const target = obs.hierarchy.find((n) => (n.text ?? n.label) === 'Sign in');
  assert.ok(target, 'agent finds the button by text/label');
  const c = { x: target.bounds.x + target.bounds.width / 2, y: target.bounds.y + target.bounds.height / 2 };
  const actions: DriverAction[] = [
    { type: 'tap', target: c },
    { type: 'input_text', text: 'hello', clear: true },
    { type: 'erase_text', count: 2 },
    { type: 'swipe', from: { x: 10, y: 500 }, to: { x: 10, y: 100 } },
    { type: 'drag', from: c, to: { x: 50, y: 50 } },
    { type: 'pinch', center: c, scale: 2 },
    { type: 'long_press', target: c },
    { type: 'back' },
    { type: 'hide_keyboard' },
    { type: 'rotate', orientation: 'landscape' },
  ];
  for (const a of actions) await driver.perform(a);
  const stable = await driver.waitForStable({ pollMs: 1, capMs: 200 });
  return { roles: obs.hierarchy.map((n) => n.role), labels: obs.hierarchy.map((n) => n.text ?? n.label), foreground: obs.foregroundApp, stable: stable.stable };
}

const GESTURE_RPCS = ['tap', 'enterText', 'eraseText', 'swipe', 'drag', 'pinch', 'longPress', 'back', 'hideKeyboard', 'setOrientation'];

test('same test on both: Android emulator and iOS simulator go through the same agent code path', async () => {
  const android = makeAndroid();
  const ios = makeIos();
  await android.driver.start();
  await ios.driver.start();
  const a = await agentStep(android.driver);
  const i = await agentStep(ios.driver);
  // Same RPC sequence for the same actions on both platforms.
  const gestures = (m: string[]) => m.filter((x) => GESTURE_RPCS.includes(x));
  assert.deepEqual(gestures(android.rpc.methods()), GESTURE_RPCS);
  assert.deepEqual(gestures(ios.rpc.methods()), GESTURE_RPCS);
  assert.equal(a.foreground, 'com.example.app');
  assert.equal(i.foreground, 'com.example.app');
  assert.equal(a.stable, true);
  assert.equal(i.stable, true);
  assert.deepEqual(a.roles, ['frame_layout', 'button']);
  assert.deepEqual(i.roles, ['application', 'button']);
  // Pinch carries the scale; erase carries the count.
  assert.deepEqual(android.rpc.calls.find((c) => c.method === 'pinch')?.req, { center: { x: 300, y: 250 }, scale: 2, durationMs: 400 });
  assert.deepEqual(ios.rpc.calls.find((c) => c.method === 'eraseText')?.req, { count: 2 });
  await android.driver.dispose();
  await ios.driver.dispose();
  assert.deepEqual(readdirSync(android.tempRoot), []);
  assert.deepEqual(readdirSync(ios.tempRoot), []);
});

test('observe never returns a placeholder screenshot (artemis 1x1 PNG): missing screenshot throws', async () => {
  const { driver, rpc } = makeAndroid();
  await driver.start();
  rpc.on('getScreenshotAndHierarchy', () => ({ success: true, screenshot: '', hierarchy: '[]', screenWidth: 1, screenHeight: 1 }));
  await assert.rejects(driver.observe(), /no screenshot/);
  rpc.on('getScreenshotAndHierarchy', () => ({ success: false, message: 'UiAutomation not connected', screenWidth: 0, screenHeight: 0 }));
  await assert.rejects(driver.observe(), /UiAutomation not connected/);
  await driver.dispose();
});

test('driver-reported failure is an error, never a silent success', async () => {
  const { driver, rpc } = makeIos();
  await driver.start();
  rpc.on('tap', () => ({ success: false, message: 'element not hittable', x: 0, y: 0 }));
  await assert.rejects(driver.perform({ type: 'tap', target: { x: 1, y: 1 } }), /tap failed: element not hittable/);
  await assert.rejects(driver.perform({ type: 'pinch', center: { x: 1, y: 1 }, scale: 0 }), /scale must be > 0/);
  await assert.rejects(driver.perform({ type: 'tap', target: { x: Number.NaN, y: 1 } }), /finite/);
  await driver.dispose();
});

test('launch_app reports failure honestly when the app never reaches the foreground (artemis #234)', async () => {
  const { driver, rpc, host } = makeAndroid();
  await driver.start();
  rpc.on('checkAppInForeground', () => ({ success: false, message: 'com.example.app not in foreground after 10s' }));
  await assert.rejects(driver.perform({ type: 'launch_app', appId: 'com.example.app', clearState: true, permissions: { camera: 'grant' } }), /not in foreground/);
  const cmds = host.adbCommands();
  assert.ok(cmds.includes('shell pm clear com.example.app'));
  assert.ok(cmds.includes('shell pm grant com.example.app android.permission.CAMERA'));
  await driver.dispose();
});

test('state-changing actions are not replayed after a driver restart; reads are (finalrun #167)', async () => {
  const { driver, rpc, host } = makeAndroid();
  await driver.start();
  const spawnsBefore = host.spawned.length;
  let taps = 0;
  rpc.on('tap', () => { taps++; throw Object.assign(new Error('UNAVAILABLE'), { code: 14 }); });
  await assert.rejects(driver.perform({ type: 'tap', target: { x: 1, y: 1 } }), /not replayed/);
  assert.equal(taps, 1, 'tap sent exactly once');
  assert.equal(host.spawned.length, spawnsBefore + 1, 'driver was restarted');
  let reads = 0;
  rpc.on('getScreenshotAndHierarchy', () => {
    reads++;
    if (reads === 1) throw Object.assign(new Error('UNAVAILABLE'), { code: 14 });
    return { success: true, screenshot: 'AQID', hierarchy: '[{"class":"x"}]', screenWidth: 1, screenHeight: 1 };
  });
  const obs = await driver.observe();
  assert.equal(reads, 2, 'read retried once after restart');
  assert.equal(obs.hierarchy.length, 1);
  await driver.dispose();
});

test('environment actions: Android uses adb (quoted), iOS uses simctl', async () => {
  const android = makeAndroid();
  const ios = makeIos();
  await android.driver.start();
  await ios.driver.start();
  for (const d of [android.driver, ios.driver]) {
    await d.perform({ type: 'set_appearance', mode: 'dark' });
    await d.perform({ type: 'set_locale', locale: 'de-DE' });
    await d.perform({ type: 'deep_link', url: 'myapp://open?x=1&y=2' });
    await d.perform({ type: 'set_permissions', appId: 'com.example.app', permissions: { location: 'grant' } });
    await d.perform({ type: 'kill_app', appId: 'com.example.app' });
  }
  const a = android.host.adbCommands();
  assert.ok(a.includes('shell cmd uimode night yes'));
  assert.ok(a.includes("shell am start -W -a android.intent.action.VIEW -d 'myapp://open?x=1&y=2'"), 'URL is quoted for the device shell');
  assert.ok(a.includes('shell pm grant com.example.app android.permission.ACCESS_FINE_LOCATION'));
  assert.ok(a.includes('shell am force-stop com.example.app'));
  assert.ok(android.rpc.methods().includes('setLocale'));
  const s = ios.host.simctlCommands();
  assert.ok(s.includes('simctl ui AAAA-BBBB appearance dark'));
  assert.ok(s.includes('simctl openurl AAAA-BBBB myapp://open?x=1&y=2'));
  assert.ok(s.includes('simctl privacy AAAA-BBBB grant location-always com.example.app'));
  assert.ok(s.includes('simctl spawn AAAA-BBBB defaults write -g AppleLanguages -array de-DE de'));
  assert.ok(s.includes('simctl terminate AAAA-BBBB com.example.app'));
  assert.ok(ios.rpc.methods().includes('setLocale'));
  await assert.rejects(android.driver.perform({ type: 'kill_app', appId: 'x; rm -rf /' }), /invalid package name/);
  await assert.rejects(ios.driver.perform({ type: 'set_locale', locale: 'de;reboot' }), /invalid locale/);
  await android.driver.dispose();
  await ios.driver.dispose();
});
