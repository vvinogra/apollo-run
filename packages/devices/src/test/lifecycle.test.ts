import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DriverNotReadyError } from '../types.js';
import { Adb } from '../android/adb.js';
import { PortAllocator } from '../core/ports.js';
import { CHECKSUM_MANIFEST, expectedChecksum, installHelper, sha256Artifact } from '../core/integrity.js';
import { InstallPolicy } from '@apollo-run/security';
import { ANDROID_HIERARCHY, FakeClock, FakeHost, FakeRpc, IOS_HIERARCHY } from '../testing/fakes.js';
import { artifactsDir, makeAndroid, makeIos, testTempDir } from './helpers.js';

const gone = (): Error => Object.assign(new Error('UNAVAILABLE'), { code: 14 });
const instrumentations = (host: FakeHost) => host.spawned.filter((c) => c.args.includes('instrument'));

// D4 -------------------------------------------------------------------------

test('a driver that dies after dispose is not restarted and leaks no process (reviewer disposerace)', async () => {
  const a = makeAndroid();
  await a.driver.start();
  let release!: () => void;
  a.rpc.on('tap', () => new Promise((_, reject) => { release = () => reject(gone()); }));
  const pending = a.driver.perform({ type: 'tap', target: { x: 1, y: 1 } }).then(() => 'ok', (e: Error) => e.message);
  await new Promise((r) => setTimeout(r, 10));
  const spawnedBefore = a.host.spawned.length;
  await a.driver.dispose();
  release(); // the driver died because dispose killed it
  assert.match(await pending, /disposed/);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(a.host.spawned.length, spawnedBefore, 'nothing spawned after dispose');
  assert.ok(a.host.spawned.every((c) => c.hasExited()), 'no live child');
  assert.equal(a.rpc.connected, null, 'not reconnected');
  assert.equal(a.host.forwards.size, 0);
});

test('concurrent reads that both see the driver die share one restart', async () => {
  const a = makeAndroid();
  await a.driver.start();
  const before = instrumentations(a.host).length;
  let failures = 2;
  a.rpc.on('getScreenshotAndHierarchy', () => {
    if (failures-- > 0) throw gone();
    return { success: true, screenshot: 'AQID', hierarchy: ANDROID_HIERARCHY, screenWidth: 1, screenHeight: 1 };
  });
  const [x, y] = await Promise.all([a.driver.observe(), a.driver.observe()]);
  assert.equal(x.hierarchy.length, 2);
  assert.equal(y.hierarchy.length, 2);
  assert.equal(instrumentations(a.host).length - before, 1, 'exactly one restart');
  await a.driver.dispose();
});

test('a restart whose device port is taken moves to another port; a later restart keeps the new one', async () => {
  const a = makeAndroid();
  await a.driver.start();
  const portOf = (c: { args: readonly string[] }) => c.args[c.args.indexOf('port') + 1];
  const first = portOf(instrumentations(a.host)[0]!);
  a.rpc.on('getHierarchy', () => {
    const all = instrumentations(a.host);
    const latest = all[all.length - 1]!;
    if (all.length === 2 && !latest.hasExited()) {
      latest.stdout.write('java.net.BindException: bind failed: EADDRINUSE (Address already in use)\n');
      setTimeout(() => latest.exit(1), 5);
    }
    if (all.length === 2) return { success: false, message: 'not ready', screenWidth: 0, screenHeight: 0 };
    return { success: true, hierarchy: ANDROID_HIERARCHY, screenWidth: 1, screenHeight: 1 };
  });
  let failures = 1;
  a.rpc.on('getScreenshotAndHierarchy', () => {
    if (failures-- > 0) throw gone();
    return { success: true, screenshot: 'AQID', hierarchy: ANDROID_HIERARCHY, screenWidth: 1, screenHeight: 1 };
  });
  await a.driver.observe();
  const [, onTaken, moved] = instrumentations(a.host);
  assert.equal(portOf(onTaken!), first, 'the restart tried the same port first');
  assert.notEqual(portOf(moved!), first, 'then moved');
  assert.deepEqual([...a.host.forwards], [`emulator-5554 tcp:${portOf(moved!)} tcp:${portOf(moved!)}`], 'only the new port is forwarded');
  failures = 1;
  await a.driver.observe();
  assert.equal(portOf(instrumentations(a.host)[3]!), portOf(moved!), 'a later restart keeps the port that works');
  await a.driver.dispose();
  assert.equal(a.host.forwards.size, 0);
});

test('a restart whose forward is gone, its port now another device\'s, forwards another port (appolo-n2y.85)', async () => {
  const a = makeAndroid();
  await a.driver.start();
  const port = a.rpc.connected!.port;
  // The adb server restarted, which drops every forward, and another session forwarded the same port.
  const others = `emulator-5556 tcp:${port} tcp:${port}`;
  a.host.forwards.clear();
  a.host.forwards.add(others);
  const refuse = () => { if (a.rpc.connected?.port === port) throw Object.assign(new Error('UNAUTHENTICATED'), { code: 16 }); };
  a.rpc.on('getHierarchy', () => { refuse(); return { success: true, hierarchy: ANDROID_HIERARCHY, screenWidth: 1, screenHeight: 1 }; });
  a.rpc.on('getScreenshotAndHierarchy', () => { refuse(); return { success: true, screenshot: 'AQID', hierarchy: ANDROID_HIERARCHY, screenWidth: 1, screenHeight: 1 }; });
  await a.driver.observe();
  assert.notEqual(a.rpc.connected?.port, port);
  await a.driver.dispose();
  assert.deepEqual([...a.host.forwards], [others], 'the other session keeps its forward');
});

test('a call that started before a completed restart and fails late does not restart the new driver', async () => {
  const a = makeAndroid();
  await a.driver.start();
  const before = instrumentations(a.host).length;
  let n = 0;
  let failLate!: () => void;
  a.rpc.on('getScreenshotAndHierarchy', () => {
    n++;
    if (n === 1) throw gone(); // caller A: the driver died
    if (n === 2) return new Promise((_, reject) => { failLate = () => reject(gone()); }); // caller B: on the old driver
    return { success: true, screenshot: 'AQID', hierarchy: ANDROID_HIERARCHY, screenWidth: 1, screenHeight: 1 };
  });
  const pa = a.driver.observe();
  const pb = a.driver.observe();
  await pa; // A restarted the driver (generation 1) and retried
  assert.equal(instrumentations(a.host).length - before, 1);
  failLate(); // B's old connection now reports the death A already handled
  const b = await pb;
  assert.equal(b.hierarchy.length, 2);
  assert.equal(instrumentations(a.host).length - before, 1, 'no second restart for a stale failure');
  // A fresh failure on the new generation still restarts.
  let again = 1;
  a.rpc.on('getScreenshotAndHierarchy', () => {
    if (again-- > 0) throw gone();
    return { success: true, screenshot: 'AQID', hierarchy: ANDROID_HIERARCHY, screenWidth: 1, screenHeight: 1 };
  });
  await a.driver.observe();
  assert.equal(instrumentations(a.host).length - before, 2);
  await a.driver.dispose();
});

test('a lost device lease cancels in-flight calls, blocks restarts and fails later calls', async () => {
  const lease = new AbortController();
  const a = makeAndroid({ leaseSignal: lease.signal });
  await a.driver.start();
  const before = instrumentations(a.host).length;
  a.rpc.on('tap', (_req, opts) => new Promise((_, reject) => {
    opts?.signal?.addEventListener('abort', () => reject(gone()), { once: true });
  }));
  const pending = a.driver.perform({ type: 'tap', target: { x: 1, y: 1 } }).then(() => 'ok', (e: Error) => e.message);
  await new Promise((r) => setTimeout(r, 10));
  lease.abort(new Error('device lock lost'));
  assert.notEqual(await pending, 'ok');
  await assert.rejects(a.driver.observe(), (e: unknown) => e instanceof DriverNotReadyError && /lease .* lost/.test(e.message));
  assert.equal(instrumentations(a.host).length, before, 'no restart after the lease was lost');
  await a.driver.dispose();
});

// D5 / D6 / D20 --------------------------------------------------------------

test('cross-process port race: a forward another runner already holds is never stolen (--no-rebind, next port)', async () => {
  const host = new FakeHost();
  // Two runner processes: separate allocators that both believe 50000 is free.
  const portsA = new PortAllocator({ start: 50_000, end: 50_010, isBindable: async () => true });
  const portsB = new PortAllocator({ start: 50_000, end: 50_010, isBindable: async () => true });
  const a = makeAndroid({ host, ports: portsA, device: { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'a', osVersion: '14' } });
  const b = makeAndroid({ host, ports: portsB, device: { id: 'emulator-5556', platform: 'android', kind: 'emulator', name: 'b', osVersion: '14' } });
  await a.driver.start();
  await b.driver.start();
  assert.equal(a.rpc.connected?.port, 50_000);
  assert.equal(b.rpc.connected?.port, 50_001, 'second runner moved to the next port');
  assert.deepEqual([...host.forwards].sort(), ['emulator-5554 tcp:50000 tcp:50000', 'emulator-5556 tcp:50001 tcp:50001']);
  assert.ok(host.adbCommands().some((c) => c.startsWith('forward --no-rebind tcp:50000')));
  await b.driver.dispose();
  assert.deepEqual([...host.forwards], ['emulator-5554 tcp:50000 tcp:50000'], "disposing B never removes A's forward");
  await a.driver.dispose();
});

test('identity: a driver reporting another device fails readiness with identity_mismatch', async () => {
  const rpc = new FakeRpc(ANDROID_HIERARCHY);
  rpc.deviceId = 'emulator-9999';
  const a = makeAndroid({ rpc });
  await assert.rejects(a.driver.start(), (e: unknown) => e instanceof DriverNotReadyError && e.reason === 'identity_mismatch' && /emulator-9999/.test(e.message));
  assert.equal(a.host.forwards.size, 0);
});

test('session token: passed to the Android instrumentation and the iOS runner, and sent on every call', async () => {
  const a = makeAndroid();
  const i = makeIos();
  await a.driver.start();
  await i.driver.start();
  const args = instrumentations(a.host)[0]!.args;
  const token = args[args.indexOf('token') + 1];
  assert.match(token ?? '', /^[0-9a-f]{48}$/);
  assert.equal(a.rpc.token, token);
  assert.equal(args[args.indexOf('deviceId') + 1], 'emulator-5554');
  const runner = i.host.spawned.find((c) => c.file === 'xcrun')!;
  assert.match(runner.env?.['SIMCTL_CHILD_apolloToken'] ?? '', /^[0-9a-f]{48}$/);
  assert.equal(i.rpc.token, runner.env?.['SIMCTL_CHILD_apolloToken']);
  assert.ok(!runner.args.some((x) => x === i.rpc.token), 'iOS token is not on the command line');
  assert.notEqual(a.rpc.token, i.rpc.token);
  await a.driver.dispose();
  await i.driver.dispose();
});

test('iOS: a port answered by another session (UNAUTHENTICATED) moves to the next port', async () => {
  const rpc = new FakeRpc(IOS_HIERARCHY);
  rpc.on('getHierarchy', () => {
    if (rpc.connected?.port === 50_000) throw Object.assign(new Error('UNAUTHENTICATED'), { code: 16 });
    return { success: true, hierarchy: IOS_HIERARCHY, screenWidth: 1, screenHeight: 1 };
  });
  const i = makeIos({ rpc });
  await i.driver.start();
  assert.equal(rpc.connected?.port, 50_001);
  assert.equal(i.ports.get('AAAA-BBBB'), 50_001);
  await i.driver.dispose();
});

test('iOS: a port another session took after the runner died is left for another one (appolo-n2y.85)', async () => {
  const rpc = new FakeRpc(IOS_HIERARCHY);
  let taken = false;
  // Whatever answers on a taken port refuses our token.
  const refuse = () => { if (taken && rpc.connected?.port === 50_000) throw Object.assign(new Error('UNAUTHENTICATED'), { code: 16 }); };
  rpc.on('getHierarchy', () => { refuse(); return { success: true, hierarchy: IOS_HIERARCHY, screenWidth: 1, screenHeight: 1 }; });
  rpc.on('getScreenshotAndHierarchy', () => { refuse(); return { success: true, screenshot: 'AQID', hierarchy: IOS_HIERARCHY, screenWidth: 1, screenHeight: 1 }; });
  const i = makeIos({ rpc });
  await i.driver.start();
  assert.equal(rpc.connected?.port, 50_000);
  taken = true;
  await i.driver.observe();
  assert.equal(rpc.connected?.port, 50_001);
  assert.equal(i.ports.get('AAAA-BBBB'), 50_001);
  await i.driver.dispose();
});

test('iOS: a wait for a stable screen restarts on a port another session took (appolo-n2y.85)', async () => {
  // Both ways of waiting: on the device in one call, and polled from the host.
  for (const capabilities of [['observe_when_stable'], []]) {
    const rpc = new FakeRpc(IOS_HIERARCHY);
    let taken = false;
    const refuse = () => { if (taken && rpc.connected?.port === 50_000) throw Object.assign(new Error('UNAUTHENTICATED'), { code: 16 }); };
    const frame = { success: true, screenshot: 'AQID', hierarchy: IOS_HIERARCHY, screenWidth: 1, screenHeight: 1 };
    rpc.on('getDriverInfo', () => { refuse(); return { success: true, protocolVersion: 'apollo.driver/1', platform: 'ios', osVersion: '', hierarchyReady: true, deviceId: 'AAAA-BBBB', capabilities }; });
    rpc.on('getHierarchy', () => { refuse(); return frame; });
    rpc.on('getRawScreenshot', () => { refuse(); return { success: true, screenshot: new Uint8Array([1]), screenWidth: 1, screenHeight: 1 }; });
    rpc.on('getScreenshotAndHierarchy', () => { refuse(); return frame; });
    rpc.on('observeWhenStable', () => { refuse(); return { observation: frame, stable: true, waitedMs: 1, polls: 2, hierarchyMs: 0 }; });
    const i = makeIos({ rpc });
    await i.driver.start();
    taken = true;
    const obs = await i.driver.waitForStable({ pollMs: 1, capMs: 1_000 });
    assert.equal(obs.stable, true);
    assert.equal(rpc.connected?.port, 50_001);
    await i.driver.dispose();
  }
});

test('iOS: an action refused by another session on a taken port fails, is not replayed, and the driver moves (appolo-n2y.85)', async () => {
  const rpc = new FakeRpc(IOS_HIERARCHY);
  let taken = false;
  const refuse = () => { if (taken && rpc.connected?.port === 50_000) throw Object.assign(new Error('UNAUTHENTICATED'), { code: 16 }); };
  rpc.on('getHierarchy', () => { refuse(); return { success: true, hierarchy: IOS_HIERARCHY, screenWidth: 1, screenHeight: 1 }; });
  rpc.on('tap', () => { refuse(); return { success: true, x: 1, y: 1 }; });
  const i = makeIos({ rpc });
  await i.driver.start();
  taken = true;
  await assert.rejects(i.driver.perform({ type: 'tap', target: { x: 1, y: 1 } }), /another session's driver answered on this driver's port, so the action did not run/);
  assert.equal(rpc.methods().filter((m) => m === 'tap').length, 1);
  assert.equal(rpc.connected?.port, 50_001);
  await i.driver.perform({ type: 'tap', target: { x: 1, y: 1 } });
  await i.driver.dispose();
});

// D10 ------------------------------------------------------------------------

// On virtual time: on the wall clock a stall under load used up the budget
// before the restart, so the restart count depended on machine load.
test('readiness: both attempts share one deadline, so start fails within readinessTimeoutMs', async () => {
  const clock = new FakeClock();
  const a = makeAndroid({ readinessTimeoutMs: 600, clock });
  a.rpc.on('getHierarchy', () => ({ success: false, message: 'UiAutomation not connected', screenWidth: 0, screenHeight: 0 }));
  const started = clock.now();
  await assert.rejects(a.driver.start(), { reason: 'hierarchy_unavailable' });
  const took = clock.now() - started;
  assert.equal(instrumentations(a.host).length, 2, 'still restarts once');
  assert.ok(took <= 600, `failed after ${took} ms of virtual time, budget 600 ms (a fresh budget for the restart would take 1000 ms)`);
});

test('readiness on the wall clock: start still fails near readinessTimeoutMs', async () => {
  // Only a loose bound: whether the restart fits on a loaded machine is not checked here.
  const a = makeAndroid({ readinessTimeoutMs: 300 });
  a.rpc.on('getHierarchy', () => ({ success: false, message: 'UiAutomation not connected', screenWidth: 0, screenHeight: 0 }));
  const started = Date.now();
  await assert.rejects(a.driver.start(), { reason: 'hierarchy_unavailable' });
  const took = Date.now() - started;
  assert.ok(took < 5_000, `failed after ${took} ms, budget 300 ms`);
});

// D9 / D17 -------------------------------------------------------------------

test('iOS: app ids are resent after every restart and after launch_app, and a failure is reported', async () => {
  const i = makeIos();
  await i.driver.start();
  const count = () => i.rpc.methods().filter((m) => m === 'updateAppIds').length;
  assert.equal(count(), 1);
  let reads = 0;
  i.rpc.on('getScreenshotAndHierarchy', () => {
    if (reads++ === 0) throw gone();
    return { success: true, screenshot: 'AQID', hierarchy: IOS_HIERARCHY, screenWidth: 1, screenHeight: 1 };
  });
  await i.driver.observe();
  assert.equal(count(), 2, 'resent after the restart');
  await i.driver.perform({ type: 'launch_app', appId: 'com.example.app' });
  assert.equal(count(), 3, 'resent after launch');
  i.rpc.on('updateAppIds', () => ({ success: false, message: 'bad ids' }));
  await assert.rejects(i.driver.perform({ type: 'launch_app', appId: 'com.example.app' }), /updateAppIds failed: bad ids/);
  await i.driver.dispose();
});

test('iOS simulator: SpringBoard is asked last whether it is in front, so an app id that sorts after it is found', async () => {
  const i = makeIos();
  i.host.appIds = ['com.acme.shop', 'com.apple.springboard', 'com.example.shop'];
  await i.driver.start();
  const sent = i.rpc.calls.filter((c) => c.method === 'updateAppIds').at(-1)!;
  assert.deepEqual(sent.req, { appIds: ['com.acme.shop', 'com.example.shop', 'com.apple.springboard'] });
  await i.driver.dispose();
});

test('iOS set_location validates coordinates before calling simctl', async () => {
  const i = makeIos();
  await i.driver.start();
  const before = i.host.simctlCommands().length;
  await assert.rejects(i.driver.perform({ type: 'set_location', lat: Number.NaN, lon: 1 }), /finite/);
  await assert.rejects(i.driver.perform({ type: 'set_location', lat: 91, lon: 1 }), /out of range/);
  assert.equal(i.host.simctlCommands().length, before, 'nothing sent to simctl');
  await i.driver.perform({ type: 'set_location', lat: 52.5, lon: 13.4 });
  assert.ok(i.host.simctlCommands().includes('simctl location AAAA-BBBB set 52.5,13.4'));
  await i.driver.dispose();
});

// D7 / S1 --------------------------------------------------------------------

test('every adb shell command goes through the allowlist; a bad package is refused before anything runs', async () => {
  const host = new FakeHost();
  const adb = new Adb({ adbPath: 'adb', run: host.run, env: {} });
  await assert.rejects(adb.shell('s', ['rm', '-rf', '/sdcard']), { name: 'CommandNotAllowed' });
  await assert.rejects(adb.forceStop('s', 'com.app;reboot'), { name: 'CommandNotAllowed' });
  await assert.rejects(adb.clearData('s', 'com.app && id'), { name: 'CommandNotAllowed' });
  assert.equal(host.calls.length, 0, 'no adb process was started');
  const a = makeAndroid({ host });
  await a.driver.start();
  assert.ok(!host.adbCommands().some((c) => c.includes('appops')), 'starting leaves the mock location app-op alone');
  await assert.rejects(a.driver.perform({ type: 'deep_link', url: 'file:///data/data/x' }), { name: 'CommandNotAllowed' });
  await assert.rejects(a.driver.perform({ type: 'deep_link', url: 'javascript:alert(1)' }), { name: 'CommandNotAllowed' });
  await a.driver.dispose();
});

test('locked package: commands and deep links outside the app under test are refused', async () => {
  const a = makeAndroid();
  await a.driver.start();
  a.driver.setLockedPackage('com.example.app', { allowedSchemes: ['myapp'] });
  const before = a.host.calls.length;
  await assert.rejects(a.driver.perform({ type: 'kill_app', appId: 'com.android.settings' }), /outside the locked app/);
  await assert.rejects(a.driver.perform({ type: 'launch_app', appId: 'com.other.app' }), /outside the locked app/);
  await assert.rejects(a.driver.perform({ type: 'deep_link', url: 'market://details?id=x' }), /not allowed/);
  await assert.rejects(a.driver.perform({ type: 'deep_link', url: 'tel:123' }), /not allowed/);
  assert.equal(a.host.calls.length, before, 'nothing ran');
  await a.driver.perform({ type: 'deep_link', url: 'myapp://item/1' });
  assert.ok(a.host.adbCommands().includes("shell am start -W -a android.intent.action.VIEW -d myapp://item/1 -p com.example.app"), 'link pinned to the locked app');
  await a.driver.perform({ type: 'kill_app', appId: 'com.example.app' });
  a.driver.setLockedPackage(undefined);
  await a.driver.perform({ type: 'kill_app', appId: 'com.android.settings' });
  await a.driver.dispose(); // helper commands (force-stop of the driver) still work
});

function sha(text: string): string { return createHash('sha256').update(text).digest('hex'); }

test('helper install checks the pinned SHA-256; without one it needs an explicit unverified flag', async () => {
  const art = artifactsDir(); // files contain "apk"
  const noPin = makeAndroid({ helperInstall: { allowUnverified: false }, artifacts: { driverApk: art.driverApk, testApk: art.testApk } });
  await assert.rejects(noPin.driver.start(), (e: unknown) => e instanceof DriverNotReadyError && /no pinned SHA-256/.test(e.message));
  const wrong = makeAndroid({ helperInstall: {}, artifacts: { driverApk: art.driverApk, testApk: art.testApk, driverSha256: sha('other'), testSha256: sha('apk') } });
  await assert.rejects(wrong.driver.start(), (e: unknown) => e instanceof DriverNotReadyError && /SHA-256 mismatch/.test(e.message));
  assert.ok(!wrong.host.adbCommands().some((c) => c.startsWith('install')));
  // Pinned through the manifest the build script writes.
  writeFileSync(join(art.dir, CHECKSUM_MANIFEST), JSON.stringify({ 'driver.apk': sha('apk'), 'test.apk': sha('apk') }));
  assert.equal(expectedChecksum(art.driverApk), sha('apk'));
  const good = makeAndroid({ helperInstall: {}, artifacts: { driverApk: art.driverApk, testApk: art.testApk, driverSha256: expectedChecksum(art.driverApk), testSha256: expectedChecksum(art.testApk) } });
  await good.driver.start();
  assert.equal(good.host.adbCommands().filter((c) => c.startsWith('install')).length, 2);
  await good.driver.dispose();
});

test('pinned hashes compiled into the package take precedence over the sidecar manifest', () => {
  const art = artifactsDir();
  writeFileSync(join(art.dir, CHECKSUM_MANIFEST), JSON.stringify({ 'driver.apk': sha('tampered') }));
  // An attacker who replaced the APK also rewrote the manifest next to it; the pinned hash wins.
  assert.equal(expectedChecksum(art.driverApk, undefined, { key: 'android-driver', pinned: { 'android-driver': sha('apk') } }), sha('apk'));
  assert.equal(expectedChecksum(art.driverApk, undefined, { key: 'android-driver', pinned: {} }), sha('tampered'), 'dev build: sidecar only');
  assert.equal(expectedChecksum(art.driverApk, sha('env').toUpperCase(), { key: 'android-driver', pinned: { 'android-driver': sha('apk') } }), sha('env'), 'explicit env value first');
});

test('the helper installed is a private copy of what was hashed (no swap between check and install)', async () => {
  const dir = testTempDir('apollo-toctou-');
  const apk = join(dir, 'driver.apk');
  writeFileSync(apk, 'apk');
  const policy = new InstallPolicy({ ownPackages: ['dev.apollo.driver'] });
  let installed = '';
  await installHelper(policy, { packageId: 'dev.apollo.driver', file: apk, sha256: sha('apk') }, false, async (f) => {
    assert.notEqual(f, apk, 'installs a copy, not the original path');
    writeFileSync(apk, 'evil'); // swapped right after the check
    installed = readFileSync(f, 'utf8');
  });
  assert.equal(installed, 'apk', 'the verified bytes were installed');
  // Bundles too, and symlinks (not covered by the tree hash) are not copied.
  const app = join(dir, 'Runner.app');
  mkdirSync(app);
  writeFileSync(join(app, 'Info.plist'), 'plist');
  symlinkSync('/etc/hostname', join(app, 'link'));
  const tree = await sha256Artifact(app);
  let copied: string[] = [];
  await installHelper(new InstallPolicy({ ownPackages: ['dev.apollo.runner'] }), { packageId: 'dev.apollo.runner', file: app, sha256: tree }, false, async (f) => {
    assert.notEqual(f, app);
    copied = readdirSync(f);
  });
  assert.deepEqual(copied, ['Info.plist']);
  await assert.rejects(installHelper(policy, { packageId: 'dev.apollo.driver', file: apk, sha256: sha('apk') }, false, async () => undefined), (e: Error) => e.message.includes(apk) && /mismatch/.test(e.message));
});

test('iOS runner bundle is checked with the tree hash the build script writes', async () => {
  const dir = testTempDir('apollo-runner-');
  const app = join(dir, 'Runner.app');
  mkdirSync(join(app, 'Frameworks'), { recursive: true });
  writeFileSync(join(app, 'Info.plist'), 'plist');
  writeFileSync(join(app, 'Frameworks', 'x.dylib'), 'lib');
  const expected = sha(`${sha('lib')}  Frameworks/x.dylib\n${sha('plist')}  Info.plist\n`);
  assert.equal(await sha256Artifact(app), expected);
  const bad = makeIos({ helperInstall: {}, artifacts: { runnerApp: app, runnerSha256: sha('x') } });
  await assert.rejects(bad.driver.start(), /SHA-256 mismatch/);
  const ok = makeIos({ helperInstall: {}, artifacts: { runnerApp: app, runnerSha256: expected } });
  await ok.driver.start();
  assert.ok(ok.host.simctlCommands().some((c) => c.startsWith('simctl install AAAA-BBBB')));
  await ok.driver.dispose();
});

test('every iOS session installs the host\'s runner before launching it, so a simulator with an older runner gets the current one', async () => {
  // There is no "is the installed runner current?" check to get wrong: the host's own bundle is
  // installed over whatever the simulator has, every time a session starts.
  const host = new FakeHost();
  const launches = (): number => host.spawned.filter((c) => c.args.includes('launch')).length;
  const launchesAtInstall: number[] = [];
  host.hooks.push((call) => {
    if (call.file === 'xcrun' && call.args[1] === 'install') launchesAtInstall.push(launches());
    return undefined;
  });
  for (const session of [1, 2]) {
    const before = launches();
    const { driver } = makeIos({ host });
    await driver.start();
    assert.equal(launchesAtInstall.length, session, `session ${session} installed the runner once`);
    assert.equal(launchesAtInstall[session - 1], before, `session ${session} installed it before launching it`);
    assert.ok(launches() > before, `session ${session} launched the runner`);
    await driver.dispose();
  }
  const installs = host.simctlCommands().filter((c) => c.startsWith('simctl install AAAA-BBBB '));
  assert.equal(installs.length, 2);
  assert.ok(installs.every((c) => c.endsWith('Runner.app')));
});

test('Android set_location: out-of-range or non-finite coordinates never reach the driver', async () => {
  const a = makeAndroid();
  await a.driver.start();
  const sent = (): number => a.rpc.methods().filter((m) => m === 'setLocation').length;
  await assert.rejects(a.driver.perform({ type: 'set_location', lat: 91, lon: 1 }), /out of range/);
  await assert.rejects(a.driver.perform({ type: 'set_location', lat: 1, lon: Number.POSITIVE_INFINITY }), /finite/);
  assert.equal(sent(), 0);
  await a.driver.perform({ type: 'set_location', lat: 52.5, lon: 13.4 });
  assert.equal(sent(), 1);
  await a.driver.dispose();
});

test('Android set_location fails when the driver may not mock locations: Android would drop it without an error', async () => {
  const host = new FakeHost();
  let mode = 'allow';
  let settable = false;
  host.hooks.push((call) => {
    const line = call.args.join(' ');
    if (line.includes('appops get app.apollo.android android:mock_location')) return { code: 0, stdout: `MOCK_LOCATION: ${mode}; time=+1s ago\n`, stderr: '' };
    if (line.includes('appops set app.apollo.android android:mock_location allow')) {
      if (!settable) return { code: 255, stdout: '', stderr: 'java.lang.SecurityException: uid 2000 does not have android.permission.MANAGE_APP_OPS_MODES' };
      mode = 'allow';
      return { code: 0, stdout: '', stderr: '' };
    }
    return undefined;
  });
  const a = makeAndroid({ host });
  await a.driver.start();
  const sent = (): number => a.rpc.methods().filter((m) => m === 'setLocation').length;
  mode = 'ignore';
  await assert.rejects(a.driver.perform({ type: 'set_location', lat: 52.5, lon: 13.4 }),
    (e: Error) => e.name === 'DriverActionError' && /could not be allowed to mock locations.*MANAGE_APP_OPS_MODES/s.test(e.message));
  assert.equal(sent(), 0, 'nothing sent to the driver');
  // Where the shell can set it, it is put back and the location goes through.
  settable = true;
  await a.driver.perform({ type: 'set_location', lat: 52.5, lon: 13.4 });
  assert.equal(sent(), 1);
  await a.driver.dispose();
});

test('Android: a text no field was seen to hold is noted, and does not mark the action unseen', async () => {
  const { driver, rpc } = makeAndroid();
  await driver.start();
  const message = 'no field was seen to hold the text as typed: check that the input had an effect';
  rpc.on('enterText', () => ({ success: true, message }));
  // Not `unseen`: a game or a terminal takes text this way, and a replay must not miss each time.
  assert.deepEqual(await driver.perform({ type: 'input_text', text: 'abc' }), { note: message });
  rpc.on('enterText', () => ({ success: true, message: '' }));
  assert.equal(await driver.perform({ type: 'input_text', text: 'abc' }), undefined);
  // What the driver says about another action is still not for the caller.
  rpc.on('eraseText', () => ({ success: true, message }));
  assert.equal(await driver.perform({ type: 'erase_text', count: 1 }), undefined);
  await driver.dispose();
});
