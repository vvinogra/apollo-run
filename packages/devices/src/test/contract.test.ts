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

test('observe never returns a placeholder screenshot: missing screenshot throws', async () => {
  const { driver, rpc } = makeAndroid();
  await driver.start();
  rpc.on('getScreenshotAndHierarchy', () => ({ success: true, screenshot: '', hierarchy: '[]', screenWidth: 1, screenHeight: 1 }));
  await assert.rejects(driver.observe(), /no screenshot/);
  rpc.on('getScreenshotAndHierarchy', () => ({ success: false, message: 'UiAutomation not connected', screenWidth: 0, screenHeight: 0 }));
  await assert.rejects(driver.observe(), /UiAutomation not connected/);
  await driver.dispose();
});

test('observeAtQuality asks the driver for the same observation at the JPEG quality it is given (1 to 100); observe keeps the driver\'s own', async () => {
  for (const make of [makeAndroid, makeIos]) {
    const { driver, rpc } = make();
    await driver.start();
    const asked = (): unknown[] => rpc.calls.filter((c) => c.method === 'getScreenshotAndHierarchy').map((c) => c.req);
    const before = asked().length;
    const plain = await driver.observe();
    const smaller = await driver.observeAtQuality(40);
    await driver.observeAtQuality(0);
    await driver.observeAtQuality(250);
    await driver.observeAtQuality(40.6);
    await driver.observeAtQuality(Number.NaN);
    await driver.observe();
    assert.deepEqual(asked().slice(before), [{ quality: 80 }, { quality: 40 }, { quality: 1 }, { quality: 100 }, { quality: 41 }, { quality: 80 }, { quality: 80 }]);
    // The same observation in every other way: hierarchy, screen and foreground app.
    assert.deepEqual(smaller.hierarchy, plain.hierarchy);
    assert.deepEqual(smaller.screen, plain.screen);
    assert.equal(smaller.foregroundApp, plain.foregroundApp);
    await driver.dispose();
  }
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

test('a repeated tap is one request to a driver that repeats taps itself, on both platforms', async () => {
  for (const make of [makeAndroid, makeIos]) {
    const { driver, rpc } = make();
    rpc.on('getDriverInfo', () => ({ success: true, protocolVersion: 'apollo.driver/1', platform: '', osVersion: '', hierarchyReady: true, capabilities: ['tap_repeat'], deviceId: rpc.deviceId ?? '' }));
    await driver.start();
    await driver.perform({ type: 'tap', target: { x: 10.4, y: 20 }, repeat: 3 });
    await driver.perform({ type: 'tap', target: { x: 1, y: 2 } });
    const taps = rpc.calls.filter((c) => c.method === 'tap').map((c) => c.req);
    assert.deepEqual(taps, [{ point: { x: 10, y: 20 }, repeat: 3 }, { point: { x: 1, y: 2 } }]);
    await driver.dispose();
  }
});

test('a repeated tap reaches a driver without tap_repeat once for each tap, on both platforms', async () => {
  for (const make of [makeAndroid, makeIos]) {
    const { driver, rpc } = make();
    await driver.start();
    await driver.perform({ type: 'tap', target: { x: 10.4, y: 20 }, repeat: 3 });
    await driver.perform({ type: 'tap', target: { x: 1, y: 2 } });
    const taps = rpc.calls.filter((c) => c.method === 'tap').map((c) => c.req);
    assert.deepEqual(taps, [...Array(3).fill({ point: { x: 10, y: 20 } }), { point: { x: 1, y: 2 } }]);
    await driver.dispose();
  }
});

test('Android launch_app stops a running app first, so its process is new', async () => {
  const { driver, rpc, host } = makeAndroid();
  await driver.start();
  const order: string[] = [];
  rpc.on('launchApp', () => { order.push(...host.adbCommands().filter((c) => c.includes('com.example.app')), 'launchApp'); return { success: true }; });
  await driver.perform({ type: 'launch_app', appId: 'com.example.app' });
  assert.deepEqual(order, ['shell am force-stop com.example.app', 'launchApp']);
  await driver.dispose();
});

test('launch_app reports failure honestly when the app never reaches the foreground', async () => {
  const { driver, rpc, host } = makeAndroid();
  await driver.start();
  rpc.on('checkAppInForeground', () => ({ success: false, message: 'com.example.app not in foreground after 10s' }));
  await assert.rejects(driver.perform({ type: 'launch_app', appId: 'com.example.app', clearState: true, permissions: { camera: 'grant' } }), /not in foreground/);
  const cmds = host.adbCommands();
  assert.ok(cmds.includes('shell pm clear com.example.app'));
  const perms = rpc.calls.find((c) => c.method === 'setPermissions');
  assert.deepEqual(perms?.req, { packageName: 'com.example.app', permissions: { 'android.permission.CAMERA': 'allow' } });
  await driver.dispose();
});

test('state-changing actions are not replayed after a driver restart; reads are', async () => {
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
  assert.ok(a.includes('shell am force-stop com.example.app'));
  assert.ok(android.rpc.methods().includes('setLocale'));
  assert.ok(android.rpc.methods().includes('setPermissions'), 'Android permissions go through the driver, which verifies them');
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

test('iOS simulator: a photos grant is finished in the TCC database, and one that cannot be fails the action (appolo-n2y.85)', async () => {
  const { driver, host } = makeIos();
  await driver.start();
  let version2 = '1\n';
  host.hooks.push((c) => {
    if (c.file === 'sqlite3') return { code: 0, stdout: version2, stderr: '' };
    if (c.args[1] === 'getenv') return { code: 0, stdout: '/sim/data\n', stderr: '' };
    return undefined;
  });
  const sql = () => host.calls.filter((c) => c.file === 'sqlite3');
  const set = (permissions: Record<string, 'grant' | 'deny' | 'unset'>) => driver.perform({ type: 'set_permissions', appId: 'com.example.app', permissions });

  // Only a grant of photos needs it.
  await set({ camera: 'grant' });
  await set({ photos: 'deny' });
  await set({ photos: 'unset' });
  assert.equal(sql().length, 0);

  await set({ photos: 'grant' });
  const [file, script] = sql()[0]!.args.slice(-2);
  assert.equal(file, '/sim/data/Library/TCC/TCC.db');
  assert.match(script!, /^update access set auth_version = 2 where service = 'kTCCServicePhotos' and client = 'com\.example\.app' /);
  const simctl = host.simctlCommands();
  assert.ok(simctl.lastIndexOf('simctl privacy AAAA-BBBB grant photos com.example.app') >= 0);

  version2 = ''; // no such grant in the database
  await assert.rejects(set({ photos: 'grant' }),
    /set_permissions failed: photos: simctl reports it granted, but the app may still be asked \(the simulator's TCC database holds no such grant\): tap Allow Full Access/);
  await driver.dispose();
});

test('permissions: grant, deny and unset reach the Android driver expanded; iOS maps unset to simctl reset (appolo-9al.9)', async () => {
  const android = makeAndroid();
  const ios = makeIos();
  await android.driver.start();
  await ios.driver.start();
  const perms = { camera: 'grant', location: 'deny', microphone: 'unset' } as const;
  await android.driver.perform({ type: 'set_permissions', appId: 'com.example.app', permissions: perms });
  const req = android.rpc.calls.filter((c) => c.method === 'setPermissions').at(-1)?.req as { packageName: string; permissions: Record<string, string> };
  assert.equal(req.packageName, 'com.example.app');
  assert.deepEqual(req.permissions, {
    'android.permission.CAMERA': 'allow',
    'android.permission.ACCESS_FINE_LOCATION': 'deny',
    'android.permission.ACCESS_COARSE_LOCATION': 'deny',
    'android.permission.ACCESS_BACKGROUND_LOCATION': 'deny',
    'android.permission.RECORD_AUDIO': 'unset',
  });
  assert.ok(!android.host.adbCommands().some((c) => c.includes('pm grant') || c.includes('pm revoke')), 'no second, unverified host path');
  // A driver that could not apply them (e.g. unset before Android 11) fails the action.
  android.rpc.on('setPermissions', () => ({ success: false, message: 'android.permission.RECORD_AUDIO: unset needs Android 11 or newer' }));
  await assert.rejects(android.driver.perform({ type: 'set_permissions', appId: 'com.example.app', permissions: { microphone: 'unset' } }), /set_?[pP]ermissions failed: .*Android 11/);
  await assert.rejects(android.driver.perform({ type: 'set_permissions', appId: 'com.example.app', permissions: { teleport: 'grant' } }), /unknown permission teleport/);
  await assert.rejects(android.driver.perform({ type: 'set_permissions', appId: 'com.example.app', permissions: { 'android.permission.CAMERA;reboot': 'grant' } }), /unknown permission/);
  android.driver.setLockedPackage('com.other.app');
  await assert.rejects(android.driver.perform({ type: 'set_permissions', appId: 'com.example.app', permissions: { camera: 'grant' } }), /outside the locked app/);

  await ios.driver.perform({ type: 'set_permissions', appId: 'com.example.app', permissions: perms });
  const s = ios.host.simctlCommands();
  assert.ok(s.includes('simctl privacy AAAA-BBBB grant camera com.example.app'));
  assert.ok(s.includes('simctl privacy AAAA-BBBB revoke location-always com.example.app'));
  assert.ok(s.includes('simctl privacy AAAA-BBBB reset microphone com.example.app'));
  await android.driver.dispose();
  await ios.driver.dispose();
});

test('iOS runner that is up but never answers: the readiness error says so, with its output', async () => {
  const { driver, rpc, host } = makeIos({ readinessTimeoutMs: 200 });
  rpc.on('getHierarchy', () => {
    host.spawned.at(-1)?.stdout.write('Waiting for the test bundle to load\n');
    throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:47100'), { code: 14 });
  });
  await assert.rejects(driver.start(), (e: Error & { reason?: string }) => {
    assert.equal(e.reason, 'grpc_unreachable');
    assert.match(e.message, /ECONNREFUSED/);
    assert.match(e.message, /XCTest runner is still running, its recent output: .*Waiting for the test bundle to load/);
    return true;
  });
});
