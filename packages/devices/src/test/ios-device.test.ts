import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { RunOptions, RunResult } from '@apollo-run/security';
import { SignalCleanup } from '../core/cleanup.js';
import { Devicectl } from '../ios/devicectl.js';
import { IOS_SYSTEM_APP_IDS, IosDeviceDriver, xcodebuildHint } from '../ios/IosDeviceDriver.js';
import { IOS_DRIVER_RUNNER_BUNDLE_ID } from '../ios/IosSimulatorDriver.js';
import { parsePlist, serializeXmlPlist, parseXmlPlist, type PlistValue } from '../core/plist.js';
import { rewriteXctestrun, testTargets, writeSessionXctestrun, XctestrunError } from '../ios/xctestrun.js';
import { DriverActionError, DriverNotReadyError, type DeviceInfo } from '../types.js';
import { FakeClock, FakeHost, FakeRpc, fakeSignals, IOS_HIERARCHY, testPorts } from '../testing/fakes.js';
import { makeBinaryPlist, makeXmlPlist } from './fixtures-zip-plist.js';
import { testTempDir } from './helpers.js';

const UDID = '00008110-001A2B3C4D5E801E';
const phone: DeviceInfo = { id: UDID, platform: 'ios', kind: 'physical', name: 'Test iPhone', osVersion: '18.2' };
const RUNNER_URL = 'file:///private/var/containers/Bundle/Application/R1/apollo-ios-test-Runner.app/';

const XCTESTRUN_V2 = {
  __xctestrun_metadata__: { FormatVersion: 2 },
  TestConfigurations: [{
    Name: 'Test Scheme Action',
    TestTargets: [{
      BlueprintName: 'apollo-ios-test',
      TestHostPath: '__TESTROOT__/Debug-iphoneos/apollo-ios-test-Runner.app',
      TestBundlePath: '__TESTHOST__/PlugIns/apollo-ios-test.xctest',
      UITargetAppPath: '__TESTROOT__/Debug-iphoneos/apollo-ios.app',
      DependentProductPaths: ['__TESTROOT__/Debug-iphoneos/apollo-ios.app', 'Debug-iphoneos/relative.app'],
      EnvironmentVariables: { OS_ACTIVITY_DT_MODE: 'YES' },
      TestingEnvironmentVariables: { DYLD_FRAMEWORK_PATH: '__TESTROOT__/Debug-iphoneos' },
    }],
  }],
};

/** Build products like `build-drivers-ios.sh --device` writes. */
function deviceArtifacts(xctestrun: PlistValue = XCTESTRUN_V2 as PlistValue): { xctestrun: string; runnerApp: string; products: string } {
  const products = testTempDir('apollo-devprod-');
  const runnerApp = join(products, 'Debug-iphoneos', 'apollo-ios-test-Runner.app');
  mkdirSync(runnerApp, { recursive: true });
  writeFileSync(join(runnerApp, 'Info.plist'), 'runner');
  const file = join(products, 'apollo-ios_iphoneos18.2-arm64.xctestrun');
  writeFileSync(file, serializeXmlPlist(xctestrun));
  return { xctestrun: file, runnerApp, products };
}

interface DevState { apps: { bundleIdentifier: string; url?: string }[]; systemApps?: { bundleIdentifier: string; url?: string }[]; processes: { processIdentifier: number; executable: string }[]; calls: string[][]; fail?: (args: string[]) => string | undefined }

function fakeDevicectl(state: DevState): Devicectl {
  const run = async (_f: string, args: readonly string[], _o?: RunOptions): Promise<RunResult> => {
    const a = [...args];
    const cut = a.indexOf('--json-output');
    const cmd = a.slice(1, cut);
    state.calls.push(cmd);
    const failure = state.fail?.(cmd);
    const out = a[cut + 1]!;
    if (failure) {
      writeFileSync(out, JSON.stringify({ error: { userInfo: { NSLocalizedDescription: failure } } }));
      return { code: 1, stdout: '', stderr: '' };
    }
    let result: unknown = {};
    if (cmd.includes('apps')) result = { apps: [...state.apps, ...(cmd.includes('--include-all-apps') ? state.systemApps ?? [] : [])] };
    else if (cmd.includes('processes')) result = { runningProcesses: state.processes };
    else if (cmd.includes('terminate')) {
      const pid = Number(cmd[cmd.indexOf('--pid') + 1]);
      state.processes = state.processes.filter((p) => p.processIdentifier !== pid);
    } else if (cmd[1] === 'install') {
      result = { installedApplications: [{ bundleID: 'com.example.app' }] };
      if (!state.apps.some((x) => x.bundleIdentifier === 'com.example.app')) state.apps.push({ bundleIdentifier: 'com.example.app' });
    } else if (cmd[1] === 'uninstall') state.apps = state.apps.filter((x) => x.bundleIdentifier !== cmd.at(-1));
    writeFileSync(out, JSON.stringify({ result }));
    return { code: 0, stdout: '', stderr: '' };
  };
  return new Devicectl({ run, tempRoot: testTempDir('apollo-devctl-') });
}

function makeDevice(opts: { artifacts?: ReturnType<typeof deviceArtifacts> & { runnerBundleId?: string }; state?: Partial<DevState>; rpc?: FakeRpc; readinessTimeoutMs?: number; fromEnv?: boolean; ports?: number[]; clock?: FakeClock; signals?: SignalCleanup } = {}) {
  const host = new FakeHost();
  const rpc = opts.rpc ?? new FakeRpc(IOS_HIERARCHY);
  rpc.deviceId ??= UDID;
  const state: DevState = { apps: [{ bundleIdentifier: IOS_DRIVER_RUNNER_BUNDLE_ID, url: RUNNER_URL }, { bundleIdentifier: 'com.apple.Preferences' }], processes: [], calls: [], ...opts.state };
  const art: ReturnType<typeof deviceArtifacts> & { runnerBundleId?: string } = opts.artifacts ?? deviceArtifacts();
  const sig = fakeSignals();
  const tempRoot = testTempDir('apollo-devtmp-');
  const devicePorts = [...(opts.ports ?? [23_456, 24_567, 25_678])];
  const driver = new IosDeviceDriver({
    device: phone, rpc, devicectl: fakeDevicectl(state), spawn: host.spawn, ports: testPorts(),
    artifacts: { xctestrun: art.xctestrun, runnerApp: art.runnerApp, ...(art.runnerBundleId ? { runnerBundleId: art.runnerBundleId } : {}) }, signals: opts.signals ?? sig.signals, tempRoot,
    // `fromEnv`: the budget the driver takes on its own, from the environment or its default.
    ...(opts.fromEnv ? {} : { readinessTimeoutMs: opts.readinessTimeoutMs ?? 2_000 }), readinessPollMs: 10,
    ...(opts.clock ? { clock: opts.clock } : {}),
    helperInstall: { allowUnverified: true },
    pickDevicePort: () => devicePorts.shift() ?? 29_999,
  });
  return { driver, host, rpc, state, art, tempRoot, sig };
}

const spawned = (host: FakeHost, file: string) => host.spawned.filter((c) => c.file === file);

test('setup: session .xctestrun with port, token and device id; xcodebuild and iproxy without secrets in argv', async () => {
  const { driver, host, rpc, tempRoot, art } = makeDevice();
  let session: PlistValue | undefined;
  let sessionMode = 0;
  rpc.on('getHierarchy', () => {
    if (!session) {
      const xb = spawned(host, 'xcodebuild')[0]!;
      const file = xb.args[xb.args.indexOf('-xctestrun') + 1]!;
      session = parsePlist(readFileSync(file));
      sessionMode = statSync(file).mode & 0o777;
    }
    return { success: true, hierarchy: IOS_HIERARCHY, screenWidth: 390, screenHeight: 844 };
  });
  await driver.start();
  const [xb] = spawned(host, 'xcodebuild');
  const [ip] = spawned(host, 'iproxy');
  assert.deepEqual(xb!.args.filter((a) => !a.includes('/')), ['test-without-building', '-xctestrun', '-destination', `id=${UDID}`, '-resultBundlePath']);
  assert.deepEqual(ip!.args, ['-u', UDID, '-s', '127.0.0.1', '50000:23456']);
  assert.ok(!existsSync(xb!.args[xb!.args.indexOf('-xctestrun') + 1]!), 'session copy with the token removed once the runner is up');
  assert.deepEqual(rpc.connected, { host: '127.0.0.1', port: 50_000 });
  for (const c of [xb!, ip!]) {
    assert.ok(!c.args.some((a) => a.includes(rpc.token!)), 'token not in argv');
    assert.ok(!Object.values(c.env ?? {}).includes(rpc.token!), 'token not in env');
  }
  assert.equal(sessionMode, 0o600);
  const [t] = testTargets(session as Record<string, PlistValue>);
  for (const key of ['EnvironmentVariables', 'TestingEnvironmentVariables']) {
    const env = t![key] as Record<string, string>;
    assert.equal(env['port'], '23456');
    assert.equal(env['apolloToken'], rpc.token);
    assert.equal(env['apolloDeviceId'], UDID);
  }
  assert.equal((t!['EnvironmentVariables'] as Record<string, string>)['OS_ACTIVITY_DT_MODE'], 'YES', 'existing variables kept');
  assert.equal(t!['TestHostPath'], join(art.products, 'Debug-iphoneos/apollo-ios-test-Runner.app'));
  // The runner learned the installed app ids from devicectl.
  // System apps, which devicectl leaves out, are added.
  assert.deepEqual(rpc.calls.find((c) => c.method === 'updateAppIds')?.req, { appIds: [...new Set([IOS_DRIVER_RUNNER_BUNDLE_ID, 'com.apple.Preferences', ...IOS_SYSTEM_APP_IDS])] });
  await driver.dispose();
  assert.ok(xb!.hasExited() && ip!.hasExited());
  assert.deepEqual(readdirSync(tempRoot), [], 'session copy with the token removed');
});

test('a runner left over from an earlier session is terminated before the new one starts and on cleanup', async () => {
  const { driver, state } = makeDevice({ state: { processes: [
    { processIdentifier: 401, executable: `${RUNNER_URL}apollo-ios-test-Runner` },
    { processIdentifier: 402, executable: 'file:///private/var/containers/Bundle/Application/X/Other.app/Other' },
    { processIdentifier: 403, executable: 'file:///private/var/containers/Bundle/Application/R1/apollo-ios-test-Runner.app.evil/x' },
  ] } });
  await driver.start();
  const terminates = state.calls.filter((c) => c.includes('terminate'));
  assert.deepEqual(terminates.map((c) => c.at(-1)), ['401']);
  const before = state.calls.length;
  state.processes.push({ processIdentifier: 777, executable: `${RUNNER_URL}apollo-ios-test-Runner` });
  await driver.dispose();
  assert.ok(state.calls.slice(before).some((c) => c.includes('terminate') && c.at(-1) === '777'));
});

test('xcodebuild exiting before readiness fails with process_exited, its output tail and a hint, and cleans up', async () => {
  const { driver, host, rpc, tempRoot } = makeDevice();
  rpc.on('getHierarchy', () => {
    for (const xb of spawned(host, 'xcodebuild')) {
      if (!xb.hasExited()) {
        xb.stderr.write('Testing failed:\n\tUnable to launch app.apollo.iosUITests.xctrunner because the device was locked.\n');
        setImmediate(() => xb.exit(65));
      }
    }
    throw Object.assign(new Error('Connection dropped'), { code: 14 });
  });
  await assert.rejects(driver.start(), (e: Error) => {
    assert.ok(e instanceof DriverNotReadyError, String(e));
    assert.equal(e.reason, 'process_exited');
    assert.match(e.message, /xcodebuild exited \(exit code 65\)/);
    assert.match(e.message, /device was locked/);
    assert.match(e.message, /Hint: unlock the device/);
    return true;
  });
  for (const c of [...spawned(host, 'xcodebuild'), ...spawned(host, 'iproxy')]) assert.ok(c.hasExited());
  assert.deepEqual(readdirSync(tempRoot), []);
});

test('iproxy exiting fails setup with a named cause and install hint', async () => {
  const { driver, host, rpc } = makeDevice();
  rpc.on('getHierarchy', () => {
    const ip = spawned(host, 'iproxy').at(-1)!;
    if (!ip.hasExited()) { ip.stderr.write('ERROR: could not bind 127.0.0.1:50000\n'); setImmediate(() => ip.exit(1)); }
    throw Object.assign(new Error('unavailable'), { code: 14 });
  });
  await assert.rejects(driver.start(), (e: Error) => e instanceof DriverNotReadyError && e.reason === 'process_exited' && /iproxy exited.*could not bind.*libusbmuxd/.test(e.message));
});

// Virtual time in the two tests that need a second attempt: on the wall clock a loaded machine
// spent the whole readiness budget before that attempt read the screen.
test('early EOF through the forward counts as not ready yet; a restart uses a fresh device port', async () => {
  const { driver, host, rpc } = makeDevice({ readinessTimeoutMs: 300, clock: new FakeClock() });
  let polls = 0;
  rpc.on('getHierarchy', () => {
    polls++;
    // The first xcodebuild never brings the runner up: iproxy accepts, then closes.
    if (spawned(host, 'xcodebuild').length < 2) throw Object.assign(new Error('Connection reset by peer'), { code: 14 });
    return { success: true, hierarchy: IOS_HIERARCHY, screenWidth: 390, screenHeight: 844 };
  });
  await driver.start();
  assert.ok(polls > 2);
  assert.deepEqual(spawned(host, 'iproxy').map((c) => c.args.at(-1)), ['50000:23456', '50000:24567']);
  assert.ok(spawned(host, 'xcodebuild')[0]!.hasExited(), 'first attempt stopped');
  await driver.dispose();
});

test('a runner that reports another device id is an identity mismatch', async () => {
  const rpc = new FakeRpc(IOS_HIERARCHY);
  rpc.deviceId = '00008030-OTHER';
  const { driver } = makeDevice({ rpc });
  await assert.rejects(driver.start(), (e: Error) => e instanceof DriverNotReadyError && e.reason === 'identity_mismatch');
});

test('a missing device build fails with install_failed before any device command', async () => {
  const art = deviceArtifacts();
  const { driver, state, host } = makeDevice({ artifacts: { ...art, xctestrun: join(art.products, 'missing.xctestrun') } });
  await assert.rejects(driver.start(), (e: Error) => e instanceof DriverNotReadyError && e.reason === 'install_failed' && /build-drivers-ios\.sh --device/.test(e.message));
  assert.equal(state.calls.length, 0);
  assert.equal(host.spawned.length, 0);
});

test('only physical iOS devices with a safe id are accepted', () => {
  const base = { rpc: new FakeRpc(IOS_HIERARCHY), devicectl: fakeDevicectl({ apps: [], processes: [], calls: [] }) };
  assert.throws(() => new IosDeviceDriver({ ...base, device: { ...phone, kind: 'simulator' } }), /physical iOS device/);
  assert.throws(() => new IosDeviceDriver({ ...base, device: { ...phone, id: '--evil' } }), /invalid device id/);
});

test('app ids: the named and launched ones first, then the listed apps, then the system apps devicectl leaves out', async () => {
  const { driver, rpc } = makeDevice();
  await driver.start();
  const sent = (): string[] => (rpc.calls.filter((c) => c.method === 'updateAppIds').at(-1)!.req as { appIds: string[] }).appIds;
  // A store install is in no list: the run names it (the env's app id).
  await driver.expectApps(['com.example.store']);
  assert.equal(sent()[0], 'com.example.store');
  await driver.perform({ type: 'launch_app', appId: 'com.example.app' });
  assert.deepEqual(sent().slice(0, 2), ['com.example.app', 'com.example.store']);
  for (const id of ['com.apple.mobilesafari', 'com.apple.Preferences', 'com.apple.mobileslideshow']) assert.ok(sent().includes(id), id);
  assert.equal(new Set(sent()).size, sent().length, 'no id is sent twice');
  // An id no app can have is left out, not sent and not an error: the run may never launch it.
  await driver.expectApps(['--evil']);
  assert.ok(!sent().includes('--evil'));
  await driver.dispose();
});

test('device behaviour table: runner RPCs, refusals, launch and app ids', async () => {
  const { driver, rpc, host } = makeDevice();
  await driver.start();
  const sent = (): string[] => rpc.methods();
  const n0 = sent().length;
  await driver.perform({ type: 'deep_link', url: 'myapp://home' });
  await driver.perform({ type: 'set_appearance', mode: 'dark' });
  await driver.perform({ type: 'set_locale', locale: 'de_DE' });
  await driver.perform({ type: 'kill_app', appId: 'com.example.app' });
  await driver.perform({ type: 'launch_app', appId: 'com.example.app' });
  await driver.perform({ type: 'set_location', lat: 52.52, lon: 13.405 });
  assert.deepEqual(sent().slice(n0), ['openDeepLink', 'setAppearance', 'setLocale', 'killApp', 'launchApp', 'updateAppIds', 'setLocation']);
  assert.deepEqual(rpc.calls.at(-1)!.req, { latitude: 52.52, longitude: 13.405 });
  for (const bad of [{ lat: 91, lon: 0 }, { lat: 0, lon: -181 }, { lat: Number.NaN, lon: 0 }]) {
    const before = sent().length;
    await assert.rejects(driver.perform({ type: 'set_location', ...bad }), (e: Error) => /set_location/.test(e.message));
    assert.equal(sent().length, before, 'bad coordinates never reach the runner');
  }
  // Nothing went to simctl on a device.
  assert.equal(host.simctlCommands().length, 0);
  const refused = async (action: Parameters<IosDeviceDriver['perform']>[0], re: RegExp): Promise<void> => {
    const before = sent().length;
    await assert.rejects(driver.perform(action), (e: Error) => e instanceof DriverActionError && /not supported on real iOS devices/.test(e.message) && re.test(e.message));
    assert.equal(sent().length, before, 'nothing sent to the runner');
  };
  await refused({ type: 'set_permissions', appId: 'com.example.app', permissions: { camera: 'grant' } }, /set_permissions/);
  await refused({ type: 'launch_app', appId: 'com.example.app', permissions: { camera: 'grant' } }, /permissions/);
  await assert.rejects(driver.perform({ type: 'deep_link', url: 'javascript:alert(1)' }));
  await assert.rejects(driver.startRecording(), (e: Error) => e instanceof DriverActionError && /not supported on real iOS devices/.test(e.message));
  await driver.stopRecording();
  await driver.dispose();
});

test('clearState reinstalls an app this driver installed, and fails for others', async () => {
  const { driver, state } = makeDevice();
  await driver.start();
  await assert.rejects(driver.perform({ type: 'launch_app', appId: 'com.example.app', clearState: true }),
    (e: Error) => e instanceof DriverActionError && /app_file\.ios/.test(e.message));
  const appDir = testTempDir('apollo-devapp-');
  const app = join(appDir, 'Example.app');
  mkdirSync(app);
  writeFileSync(join(app, 'Info.plist'), makeXmlPlist({ CFBundleIdentifier: 'com.example.app', CFBundleSupportedPlatforms: ['iPhoneOS'], DTPlatformName: 'iphoneos', MinimumOSVersion: '17.0', CFBundleShortVersionString: '1.0' }));
  assert.deepEqual(await driver.installApp(app, { expectedAppId: 'com.example.app' }), { appId: 'com.example.app', version: '1.0', build: undefined });
  assert.deepEqual(state.calls.find((c) => c[1] === 'install'), ['device', 'install', 'app', '--device', UDID, app]);
  const before = state.calls.length;
  await driver.perform({ type: 'launch_app', appId: 'com.example.app', clearState: true });
  assert.deepEqual(state.calls.slice(before).filter((c) => c[1] === 'install' || c[1] === 'uninstall').map((c) => c[1]), ['uninstall', 'install']);
  await driver.dispose();
});

test('a later lease\'s driver adopts an earlier install with no device command, then clearState reinstalls from its file', async () => {
  const appDir = testTempDir('apollo-devapp-');
  const app = join(appDir, 'Example.app');
  mkdirSync(app);
  writeFileSync(join(app, 'Info.plist'), makeXmlPlist({ CFBundleIdentifier: 'com.example.app', CFBundleSupportedPlatforms: ['iPhoneOS'], DTPlatformName: 'iphoneos', MinimumOSVersion: '17.0', CFBundleShortVersionString: '1.0' }));
  // First lease: its driver installs the app, then the lease ends.
  const first = makeDevice();
  await first.driver.start();
  await first.driver.installApp(app, { expectedAppId: 'com.example.app' });
  await first.driver.dispose();
  // Second lease of the same device: a new driver, which knows nothing of that install until it adopts it.
  const { driver, state } = makeDevice({ state: { apps: [{ bundleIdentifier: IOS_DRIVER_RUNNER_BUNDLE_ID, url: RUNNER_URL }, { bundleIdentifier: 'com.example.app' }] } });
  await driver.start();
  const before = state.calls.length;
  driver.adoptInstalledApp({ appId: 'com.example.app', path: app, version: '1.0' });
  assert.equal(state.calls.length, before, 'adopting runs no device command');
  assert.throws(() => driver.adoptInstalledApp({ appId: 'bad id;rm', path: app }), /invalid app id/);
  await driver.perform({ type: 'launch_app', appId: 'com.example.app', clearState: true });
  const changes = state.calls.slice(before).filter((c) => c[1] === 'install' || c[1] === 'uninstall');
  assert.deepEqual(changes, [['device', 'uninstall', 'app', '--device', UDID, 'com.example.app'], ['device', 'install', 'app', '--device', UDID, app]]);
  await driver.dispose();
});

test('installApp refuses a simulator build, a too-new app or an invalid bundle id before any device command', async () => {
  const { driver, state } = makeDevice();
  await driver.start();
  const dir = testTempDir('apollo-devapp-');
  const simApp = join(dir, 'Sim.app');
  mkdirSync(simApp);
  writeFileSync(join(simApp, 'Info.plist'), makeBinaryPlist({ CFBundleIdentifier: 'com.example.app', CFBundleSupportedPlatforms: ['iPhoneSimulator'], DTPlatformName: 'iphonesimulator' }));
  const newApp = join(dir, 'New.app');
  mkdirSync(newApp);
  writeFileSync(join(newApp, 'Info.plist'), makeBinaryPlist({ CFBundleIdentifier: 'com.example.app', CFBundleSupportedPlatforms: ['iPhoneOS'], MinimumOSVersion: '26.0' }));
  const before = state.calls.length;
  await assert.rejects(driver.installApp(simApp), (e: Error) => e instanceof DriverActionError && /simulator build/.test(e.message));
  await assert.rejects(driver.installApp(newApp), (e: Error) => e instanceof DriverActionError && /needs iOS 26\.0 or newer, but the device runs iOS 18\.2/.test(e.message));
  // A bundle id that launch_app, clearState or adoptInstalledApp would refuse is refused before the install.
  const badId = join(dir, 'BadId.app');
  mkdirSync(badId);
  writeFileSync(join(badId, 'Info.plist'), makeBinaryPlist({ CFBundleIdentifier: 'com.example.app;rm', CFBundleSupportedPlatforms: ['iPhoneOS'] }));
  await assert.rejects(driver.installApp(badId), (e: Error) => e instanceof DriverActionError && /bundle id "com\.example\.app;rm" is not a valid app id/.test(e.message));
  assert.equal(state.calls.length, before);
  await driver.dispose();
});

test('log capture uses idevicesyslog, and names it when missing', async () => {
  const { driver, host } = makeDevice();
  await driver.start();
  const logFile = join(testTempDir('apollo-devlog-'), 'device.log');
  await driver.startLogCapture(logFile);
  const cap = spawned(host, 'idevicesyslog')[0]!;
  assert.deepEqual(cap.args, ['-u', UDID]);
  cap.stdout.write('Dec 14 10:00:00 iPhone kernel: hello\n');
  await driver.stopLogCapture();
  assert.match(readFileSync(logFile, 'utf8'), /hello/);
  await driver.dispose();

  const missing = makeDevice();
  await missing.driver.start();
  missing.host.hooks.length = 0;
  const realSpawn = missing.host.spawn;
  (missing.host as { spawn: typeof realSpawn }).spawn = realSpawn;
  const d2 = missing.driver as unknown as { spawn: typeof realSpawn };
  d2.spawn = (file, args, o) => {
    const c = realSpawn(file, args, o);
    if (file === 'idevicesyslog') {
      (c as unknown as { spawnError: () => Error }).spawnError = () => Object.assign(new Error('spawn idevicesyslog ENOENT'), { code: 'ENOENT' });
      setImmediate(() => c.exit(-1));
    }
    return c;
  };
  await assert.rejects(missing.driver.startLogCapture(join(dirname(logFile), 'b.log')),
    (e: Error) => e instanceof DriverActionError && /idevicesyslog is not installed/.test(e.message));
  await missing.driver.dispose();
});

test('xcodebuild hints for known failures', () => {
  assert.match(xcodebuildHint(['Error: The device is locked.'])!, /unlock/);
  assert.match(xcodebuildHint(['The request to open "x" failed. Verify the Developer App certificate for your account is trusted on your device.'])!, /VPN & Device Management/);
  assert.match(xcodebuildHint(['Could not mount the Developer Disk Image'])!, /Developer Disk Image/);
  assert.match(xcodebuildHint(['error: Signing for "apollo-ios-test" requires a development team.'])!, /APOLLO_IOS_TEAM_ID/);
  assert.match(xcodebuildHint(['Developer Mode disabled'])!, /Developer Mode/);
  assert.match(xcodebuildHint(['Failed to initialize for UI testing: "Failed to background test runner within 30.0s."'])!, /system dialog/);
  assert.equal(xcodebuildHint(['** TEST EXECUTE FAILED **']), undefined);
  // Ordinary words do not trigger hints.
  for (const line of ['Adding test bundle to the device', 'Device unlocked', 'Feature not available in this build', 'Preparing to test']) {
    assert.equal(xcodebuildHint([line]), undefined, line);
  }
  assert.match(xcodebuildHint(['Preparing iPhone for development. Xcode will continue when iPhone is finished.'])!, /wait until Xcode/);
});

test('xctestrun rewrite: absolute paths, __TESTHOST__ kept, FormatVersion 1 and 2', () => {
  const products = '/abs/Build/Products';
  const v2 = structuredClone(XCTESTRUN_V2) as unknown as Record<string, PlistValue>;
  assert.equal(rewriteXctestrun(v2, products, { port: '1' }), 1);
  const t = testTargets(v2)[0]!;
  assert.equal(t['TestHostPath'], `${products}/Debug-iphoneos/apollo-ios-test-Runner.app`);
  assert.equal(t['TestBundlePath'], '__TESTHOST__/PlugIns/apollo-ios-test.xctest');
  assert.deepEqual(t['DependentProductPaths'], [`${products}/Debug-iphoneos/apollo-ios.app`, `${products}/Debug-iphoneos/relative.app`]);
  assert.equal((t['TestingEnvironmentVariables'] as Record<string, string>)['DYLD_FRAMEWORK_PATH'], `${products}/Debug-iphoneos`);
  assert.ok(!serializeXmlPlist(v2).includes('__TESTROOT__'));

  const v1: Record<string, PlistValue> = {
    'apollo-ios-test': { TestHostPath: '__TESTROOT__/Debug-iphoneos/R.app', TestBundlePath: '__TESTHOST__/PlugIns/T.xctest' },
    __xctestrun_metadata__: { FormatVersion: 1 },
  };
  assert.equal(rewriteXctestrun(v1, products, { apolloToken: 'secret' }), 1);
  const t1 = v1['apollo-ios-test'] as Record<string, PlistValue>;
  assert.equal(t1['TestHostPath'], `${products}/Debug-iphoneos/R.app`);
  assert.deepEqual(t1['EnvironmentVariables'], { apolloToken: 'secret' });

  assert.throws(() => rewriteXctestrun({ __xctestrun_metadata__: { FormatVersion: 3 } }, products, {}), XctestrunError);
  assert.throws(() => rewriteXctestrun({ __xctestrun_metadata__: { FormatVersion: 2 } }, products, {}), /no TestConfigurations/);
  assert.throws(() => rewriteXctestrun({ __xctestrun_metadata__: { FormatVersion: 1 } }, products, {}), /no test targets/);
});

test('session xctestrun: written 0600, never over an existing file, readable round trip', () => {
  const art = deviceArtifacts();
  const dest = join(testTempDir('apollo-sess-'), 's.xctestrun');
  writeSessionXctestrun(art.xctestrun, dest, { port: '9', apolloToken: 't<&>' });
  assert.equal(statSync(dest).mode & 0o777, 0o600);
  const t = testTargets(parseXmlPlist(readFileSync(dest, 'utf8')) as Record<string, PlistValue>)[0]!;
  assert.equal((t['EnvironmentVariables'] as Record<string, string>)['apolloToken'], 't<&>');
  assert.throws(() => writeSessionXctestrun(art.xctestrun, dest, {}), /EEXIST/);
  assert.throws(() => writeSessionXctestrun(join(art.products, 'nope.xctestrun'), `${dest}2`, {}), XctestrunError);
  assert.ok(!existsSync(`${dest}2`));
});

test('a permanent xcodebuild failure is not retried', async () => {
  const { driver, host, rpc } = makeDevice({ readinessTimeoutMs: 1_000 });
  rpc.on('getHierarchy', () => {
    const xb = spawned(host, 'xcodebuild').at(-1)!;
    if (!xb.hasExited()) { xb.stderr.write('error: Signing for "apollo-ios-test" requires a development team.\n'); setImmediate(() => xb.exit(65)); }
    throw Object.assign(new Error('unavailable'), { code: 14 });
  });
  await assert.rejects(driver.start(), (e: Error) => e instanceof DriverNotReadyError && /APOLLO_IOS_TEAM_ID/.test(e.message));
  assert.equal(spawned(host, 'xcodebuild').length, 1);
});

test('host port taken by another process: iproxy bind failure or a foreign token rejection moves to another port', async () => {
  const bind = makeDevice();
  bind.rpc.on('getHierarchy', () => {
    const ip = spawned(bind.host, 'iproxy').at(-1)!;
    if (ip.args.at(-1)!.startsWith('50000:') && !ip.hasExited()) { ip.stderr.write('ERROR: Error creating socket: Address already in use\n'); setImmediate(() => ip.exit(1)); }
    if (ip.args.at(-1)!.startsWith('50000:')) throw Object.assign(new Error('unavailable'), { code: 14 });
    return { success: true, hierarchy: IOS_HIERARCHY, screenWidth: 390, screenHeight: 844 };
  });
  await bind.driver.start();
  assert.deepEqual(spawned(bind.host, 'iproxy').map((c) => c.args.at(-1)!.split(':')[0]), ['50000', '50001']);
  assert.deepEqual(bind.rpc.connected, { host: '127.0.0.1', port: 50_001 });
  await bind.driver.dispose();

  const foreign = makeDevice();
  foreign.rpc.on('getHierarchy', () => {
    if (foreign.rpc.connected?.port === 50_000) throw Object.assign(new Error('rejected'), { code: 16 });
    return { success: true, hierarchy: IOS_HIERARCHY, screenWidth: 390, screenHeight: 844 };
  });
  await foreign.driver.start();
  assert.deepEqual(foreign.rpc.connected, { host: '127.0.0.1', port: 50_001 });
  assert.ok(spawned(foreign.host, 'xcodebuild')[0]!.hasExited(), 'first attempt stopped');
  await foreign.driver.dispose();

  const always = makeDevice();
  always.rpc.on('getHierarchy', () => { throw Object.assign(new Error('rejected'), { code: 16 }); });
  await assert.rejects(always.driver.start(), (e: Error) => e instanceof DriverNotReadyError && e.reason === 'identity_mismatch');
  assert.equal(spawned(always.host, 'iproxy').length, 3, 'gives up after three ports');
});

test('host port taken after the start: the restart moves to another port (appolo-n2y.85)', async () => {
  const { driver, rpc } = makeDevice();
  let taken = false;
  const refuse = () => { if (taken && rpc.connected?.port === 50_000) throw Object.assign(new Error('rejected'), { code: 16 }); };
  rpc.on('getHierarchy', () => { refuse(); return { success: true, hierarchy: IOS_HIERARCHY, screenWidth: 390, screenHeight: 844 }; });
  rpc.on('getScreenshotAndHierarchy', () => { refuse(); return { success: true, screenshot: 'AQID', hierarchy: IOS_HIERARCHY, screenWidth: 390, screenHeight: 844 }; });
  await driver.start();
  taken = true;
  await driver.observe();
  assert.deepEqual(rpc.connected, { host: '127.0.0.1', port: 50_001 });
  await driver.dispose();
});

test('SIGINT or abort during readiness stops processes, releases the port and removes the token files', async () => {
  for (const how of ['sigint', 'abort'] as const) {
    const { driver, host, rpc, sig, tempRoot } = makeDevice({ readinessTimeoutMs: 60_000 });
    let up!: () => void;
    const waiting = new Promise<void>((r) => { up = r; });
    rpc.on('getHierarchy', async (_req, opts) => {
      up();
      await new Promise((r) => opts?.signal?.addEventListener('abort', r, { once: true }));
      throw new Error('cancelled');
    });
    const ac = new AbortController();
    const started = driver.start(ac.signal);
    await waiting;
    if (how === 'sigint') await sig.signals.handle('SIGINT');
    else ac.abort();
    await assert.rejects(started, { reason: 'aborted' });
    assert.ok(host.spawned.every((c) => c.hasExited()), how);
    assert.deepEqual(readdirSync(tempRoot), [], how);
  }
});

test('cleanup does not touch the device after the lease was lost, and ignores a bogus runner url', async () => {
  const lease = new AbortController();
  const host = new FakeHost();
  const state: DevState = { apps: [{ bundleIdentifier: IOS_DRIVER_RUNNER_BUNDLE_ID, url: RUNNER_URL }], processes: [{ processIdentifier: 9, executable: `${RUNNER_URL}x` }], calls: [] };
  const art = deviceArtifacts();
  const rpc = new FakeRpc(IOS_HIERARCHY);
  rpc.deviceId = UDID;
  const driver = new IosDeviceDriver({
    device: phone, rpc, devicectl: fakeDevicectl(state), spawn: host.spawn, ports: testPorts(), leaseSignal: lease.signal,
    artifacts: { xctestrun: art.xctestrun, runnerApp: art.runnerApp }, signals: fakeSignals().signals, tempRoot: testTempDir('apollo-devtmp-'),
    readinessTimeoutMs: 2_000, readinessPollMs: 10, helperInstall: { allowUnverified: true },
  });
  await driver.start();
  state.processes.push({ processIdentifier: 10, executable: `${RUNNER_URL}x` });
  lease.abort(new Error('lock stolen'));
  const before = state.calls.length;
  await driver.dispose();
  assert.deepEqual(state.calls.slice(before), [], 'no devicectl call after the lease was lost');

  const bogus = makeDevice({ state: { apps: [{ bundleIdentifier: IOS_DRIVER_RUNNER_BUNDLE_ID, url: 'file:///' }], processes: [{ processIdentifier: 1, executable: 'file:///sbin/launchd' }] } });
  await bogus.driver.start();
  assert.ok(!bogus.state.calls.some((c) => c.includes('terminate')));
  await bogus.driver.dispose();
});

test('the pool fails at once for a phone that is too old, naming the reason', async () => {
  const { LocalDevicePool } = await import('../pool.js');
  const old: DeviceInfo = { ...phone, osVersion: '17.5', state: 'unsupported', stateReason: "iOS 17.5 is older than the runner's minimum, iOS 18" };
  const pool = new LocalDevicePool({
    lockDir: testTempDir('apollo-locks-'), pollMs: 10, notReadyTimeoutMs: 60_000,
    discover: async () => [old],
    createDriver: async () => { throw new Error('must not be created'); },
  });
  const started = Date.now();
  await assert.rejects(pool.acquire({ platform: 'ios' }), /not supported \(iOS 17\.5 is older/);
  assert.ok(Date.now() - started < 5_000);
});

test('the pool fails at once for a Wi-Fi-only phone instead of waiting', async () => {
  const { LocalDevicePool } = await import('../pool.js');
  const wifi: DeviceInfo = { ...phone, state: 'needs_action', stateReason: 'connected over localNetwork; connect it with a cable' };
  const pool = new LocalDevicePool({
    lockDir: testTempDir('apollo-locks-'), pollMs: 10, notReadyTimeoutMs: 60_000,
    discover: async () => [wifi],
    createDriver: async () => { throw new Error('must not be created'); },
  });
  const started = Date.now();
  await assert.rejects(pool.acquire({ platform: 'ios' }), /needs action: connected over localNetwork; connect it with a cable/);
  assert.ok(Date.now() - started < 5_000);
});

test('an unpaired phone fails at once with the iOS reason, not the Android prompt', async () => {
  const { LocalDevicePool } = await import('../pool.js');
  const unpaired: DeviceInfo = { ...phone, state: 'unauthorized', stateReason: 'not paired: unlock the device and tap Trust' };
  const pool = new LocalDevicePool({
    lockDir: testTempDir('apollo-locks-'), pollMs: 10, notReadyTimeoutMs: 60_000,
    discover: async () => [unpaired, { ...unpaired, id: '00008110-000000000000000B', stateReason: undefined }],
    createDriver: async () => { throw new Error('must not be created'); },
  });
  await assert.rejects(pool.acquire({ platform: 'ios' }), (e: Error) =>
    /unauthorized \(not paired: unlock the device and tap Trust\)/.test(e.message)
    && /000B is unauthorized \(unlock the device and tap Trust\)/.test(e.message) && !/USB debugging/.test(e.message));
});

test('session copies from earlier attempts are removed once the runner is up', async () => {
  const { driver, host, rpc, tempRoot } = makeDevice({ readinessTimeoutMs: 300, clock: new FakeClock() });
  rpc.on('getHierarchy', () => {
    if (spawned(host, 'xcodebuild').length < 2) throw Object.assign(new Error('reset'), { code: 14 });
    return { success: true, hierarchy: IOS_HIERARCHY, screenWidth: 390, screenHeight: 844 };
  });
  await driver.start();
  const dir = readdirSync(tempRoot).map((d) => join(tempRoot, d))[0]!;
  assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith('.xctestrun')), []);
  await driver.dispose();
});

test('biometrics are refused on a physical iPhone, with nothing sent', async () => {
  const { driver, rpc } = makeDevice();
  await driver.start();
  try {
    const before = rpc.methods().length;
    await assert.rejects(driver.perform({ type: 'biometric', result: 'match' }), /biometrics are not supported on ios physical devices/);
    assert.equal(rpc.methods().length, before);
  } finally {
    await driver.dispose();
  }
});

test('a custom runner bundle id from the build is used to find leftover runners', async () => {
  const url = 'file:///private/var/containers/Bundle/Application/C1/apollo-ios-test-Runner.app/';
  const custom = structuredClone(XCTESTRUN_V2) as typeof XCTESTRUN_V2 & Record<string, unknown>;
  (custom.TestConfigurations[0]!.TestTargets[0] as Record<string, unknown>)['TestHostBundleIdentifier'] = 'com.example.qa.iosUITests.xctrunner';
  const { driver, state } = makeDevice({
    artifacts: deviceArtifacts(custom as unknown as PlistValue),
    state: {
      apps: [{ bundleIdentifier: IOS_DRIVER_RUNNER_BUNDLE_ID, url: RUNNER_URL }, { bundleIdentifier: 'com.example.qa.iosUITests.xctrunner', url }],
      processes: [{ processIdentifier: 51, executable: `${url}apollo-ios-test-Runner` }, { processIdentifier: 52, executable: `${RUNNER_URL}apollo-ios-test-Runner` }],
    },
  });
  await driver.start();
  assert.deepEqual(state.calls.filter((c) => c.includes('terminate')).map((c) => c.at(-1)), ['51']);
  await driver.dispose();
});

test('a runner bundle id option that is not an XCUITest runner id is refused', () => {
  assert.throws(() => makeDevice({ artifacts: { ...deviceArtifacts(), runnerBundleId: 'com.apple.Preferences' } }), /must be an XCUITest runner id/);
});

test('reset on a real device ends the processes of the apps the session launched (appolo-gmd.2)', async () => {
  const APP_URL = 'file:///private/var/containers/Bundle/Application/A1/Example.app/';
  const { driver, state } = makeDevice({
    state: {
      apps: [{ bundleIdentifier: IOS_DRIVER_RUNNER_BUNDLE_ID, url: RUNNER_URL }, { bundleIdentifier: 'com.example.app', url: APP_URL }],
    },
  });
  await driver.start();
  await driver.perform({ type: 'launch_app', appId: 'com.example.app' });
  state.processes = [
    { processIdentifier: 41, executable: `${APP_URL}Example` },
    { processIdentifier: 42, executable: 'file:///private/var/containers/Bundle/Application/B2/Other.app/Other' },
  ];
  await driver.dispose({ reset: true });
  assert.deepEqual(state.processes.map((p) => p.processIdentifier), [42], 'only the launched app was ended');
});

test('an app of Apple\'s on a real device is looked for among all apps: a hung one is stopped, a missing one not called installed', async () => {
  const lost = Object.assign(new Error('14 UNAVAILABLE: Connection dropped'), { code: 14 });
  const { driver, rpc, state } = makeDevice({
    state: { systemApps: [{ bundleIdentifier: 'com.apple.mobilesafari', url: 'file:///Applications/MobileSafari.app/' }] },
  });
  await driver.start();
  state.processes = [
    { processIdentifier: 51, executable: 'file:///Applications/MobileSafari.app/MobileSafari' },
    { processIdentifier: 52, executable: 'file:///Applications/Preferences.app/Preferences' },
  ];
  rpc.on('launchApp', () => { throw Object.assign(new Error('4 DEADLINE_EXCEEDED'), { code: 4 }); });
  await assert.rejects(driver.perform({ type: 'launch_app', appId: 'com.apple.mobilesafari' }), { message: /it was stopped and the driver restarted$/ });
  assert.deepEqual(state.processes.map((p) => p.processIdentifier), [52]);
  rpc.on('launchApp', () => { throw lost; });
  await assert.rejects(driver.perform({ type: 'launch_app', appId: 'com.apple.mobilesafari' }), { message: /driver connection lost during the action/ });
  await assert.rejects(driver.perform({ type: 'launch_app', appId: 'com.apple.Missing' }), { message: /com\.apple\.Missing could not be launched; it may not be installed/ });
  await driver.dispose();
});

test('a real device takes APOLLO_READINESS_TIMEOUT_MS as its budget, and names it when the runner is not ready', async () => {
  const before = process.env['APOLLO_READINESS_TIMEOUT_MS'];
  process.env['APOLLO_READINESS_TIMEOUT_MS'] = '900';
  try {
    const clock = new FakeClock();
    const { driver, rpc } = makeDevice({ fromEnv: true, clock });
    rpc.on('getHierarchy', () => ({ success: false, message: 'no window yet', hierarchy: '', screenWidth: 390, screenHeight: 844 }));
    const began = clock.now();
    await assert.rejects(driver.start(), { message: /\(set APOLLO_READINESS_TIMEOUT_MS above 900 to wait longer\): no window yet/ });
    assert.ok(clock.now() - began <= 1_000, `gave up after ${clock.now() - began} ms`);
  } finally {
    if (before === undefined) delete process.env['APOLLO_READINESS_TIMEOUT_MS'];
    else process.env['APOLLO_READINESS_TIMEOUT_MS'] = before;
  }
});

test('a runner replaced mid-session is still asked to put the appearance and orientation back', async () => {
  const { driver, rpc } = makeDevice({ state: { apps: [{ bundleIdentifier: IOS_DRIVER_RUNNER_BUNDLE_ID, url: RUNNER_URL }, { bundleIdentifier: 'com.example.app', url: 'file:///private/var/containers/Bundle/Application/B/Example.app/' }] } });
  rpc.on('setOrientation', () => ({ success: true, orientation: 'Landscape' }));
  await driver.start();
  await driver.perform({ type: 'set_appearance', mode: 'dark' });
  await driver.perform({ type: 'rotate', orientation: 'landscape' });
  rpc.on('launchApp', () => { throw Object.assign(new Error('4 DEADLINE_EXCEEDED'), { code: 4 }); });
  // devicectl lists no com.apple app: nothing of it can be stopped, and the message does not say it was.
  await assert.rejects(driver.perform({ type: 'launch_app', appId: 'com.apple.mobilesafari' }),
    { message: 'launchApp failed: com.apple.mobilesafari did not finish launching in time; the driver was restarted, but the app could not be stopped' });
  await assert.rejects(driver.perform({ type: 'launch_app', appId: 'com.example.app' }), { message: /it was stopped and the driver restarted$/ });
  const before = rpc.calls.length;
  await driver.dispose();
  const restores = rpc.calls.slice(before).filter((c) => c.method === 'setAppearance' || c.method === 'setOrientation').map((c) => Object.values(c.req as object)[0]);
  assert.deepEqual(restores, ['ORIENTATION_UNSPECIFIED', 'APPEARANCE_UNSPECIFIED']);
});

const lostDriver = (): Error => Object.assign(new Error('14 UNAVAILABLE: Connection dropped'), { code: 14 });

test('the simulated location is sent again to a runner that replaced the one it was set on', async () => {
  const { driver, rpc } = makeDevice();
  await driver.start();
  await driver.perform({ type: 'set_location', lat: 52.52, lon: 13.405 });
  let died = false;
  rpc.on('getScreenshotAndHierarchy', () => {
    if (!died) { died = true; throw lostDriver(); }
    return { success: true, screenshot: 'AQID', hierarchy: IOS_HIERARCHY, screenWidth: 390, screenHeight: 844 };
  });
  const from = rpc.calls.length;
  await driver.observe();
  const after = rpc.calls.slice(from);
  const sent = after.findIndex((c) => c.method === 'setLocation');
  assert.ok(sent > 0 && sent < after.length - 1, `before the read is repeated: ${after.map((c) => c.method).join(' ')}`);
  assert.deepEqual(after[sent]!.req, { latitude: 52.52, longitude: 13.405 });
  // A runner that does not take it is no runner to go on with.
  rpc.on('setLocation', () => ({ success: false, message: 'not authorized' }));
  died = false;
  await assert.rejects(driver.observe(), { message: 'set_location failed: the simulated location could not be set again on the restarted driver: not authorized' });
  await driver.dispose();
});

test('a changed language alone starts no runner at release; an app launched after it does', async () => {
  for (const launches of [false, true]) {
    const { driver, rpc, host } = makeDevice();
    await driver.start();
    await driver.perform({ type: 'set_locale', locale: 'de_DE' });
    if (launches) await driver.perform({ type: 'launch_app', appId: 'com.example.app' });
    const before = spawned(host, 'xcodebuild').length;
    let dead = true;
    rpc.on('getDriverInfo', () => {
      if (dead) { dead = false; throw lostDriver(); }
      return { success: true, protocolVersion: 'apollo.driver/1', platform: 'ios', osVersion: '', hierarchyReady: true, capabilities: [], deviceId: UDID };
    });
    const from = rpc.calls.length;
    await driver.dispose();
    assert.equal(spawned(host, 'xcodebuild').length - before, launches ? 1 : 0, `launched after it: ${launches}`);
    assert.equal(rpc.calls.slice(from).some((c) => c.method === 'killApp'), launches);
  }
});

test('Ctrl-C replaces a dead runner to stop the apps launched in a changed language, and sends no location', async () => {
  const { driver, rpc, host, sig } = makeDevice();
  await driver.start();
  await driver.perform({ type: 'set_locale', locale: 'de_DE' });
  await driver.perform({ type: 'launch_app', appId: 'com.example.app' });
  await driver.perform({ type: 'set_location', lat: 52.52, lon: 13.405 });
  const before = spawned(host, 'xcodebuild').length;
  let dead = true;
  rpc.on('getDriverInfo', () => {
    if (dead) { dead = false; throw lostDriver(); }
    return { success: true, protocolVersion: 'apollo.driver/1', platform: 'ios', osVersion: '', hierarchyReady: true, capabilities: [], deviceId: UDID };
  });
  const from = rpc.calls.length;
  await sig.signals.handle('SIGINT');
  assert.equal(spawned(host, 'xcodebuild').length - before, 1);
  assert.ok(rpc.calls.slice(from).some((c) => c.method === 'killApp'));
  assert.ok(!rpc.calls.slice(from).some((c) => c.method === 'setLocation'), 'the runner that only restores is not sent the location');
  await driver.dispose();
});

test('a runner that is hung at release is replaced, so that the restores are made', async () => {
  const { driver, rpc, host } = makeDevice();
  await driver.start();
  await driver.perform({ type: 'set_appearance', mode: 'dark' });
  const hung = (): boolean => spawned(host, 'xcodebuild').length === 1;
  rpc.on('getDriverInfo', () => {
    if (hung()) throw Object.assign(new Error('4 DEADLINE_EXCEEDED'), { code: 4 });
    return { success: true, protocolVersion: 'apollo.driver/1', platform: 'ios', osVersion: '', hierarchyReady: true, capabilities: [], deviceId: UDID };
  });
  rpc.on('setAppearance', () => {
    if (hung()) throw Object.assign(new Error('4 DEADLINE_EXCEEDED'), { code: 4 });
    return { success: true };
  });
  await driver.dispose();
  assert.equal(spawned(host, 'xcodebuild').length, 2);
});

test('what the iOS driver says about a text that did not arrive is passed on', async () => {
  const { driver, rpc } = makeDevice();
  await driver.start();
  rpc.on('enterText', () => ({ success: true, message: 'the field reads as it did before typing' }));
  assert.deepEqual(await driver.perform({ type: 'input_text', text: 'abc' }), { note: 'the field reads as it did before typing' });
  let limit = 0;
  rpc.on('enterText', (_req, opts) => { limit = opts?.timeoutMs ?? 0; return { success: true }; });
  assert.equal(await driver.perform({ type: 'input_text', text: 'abc' }), undefined);
  assert.ok(limit >= 60_000, `a very deep screen takes seconds to read, several times over: ${limit}`);
  await driver.dispose();
});

test('what the iOS driver says about a key or a counted erase that nothing was seen to take is passed on', async () => {
  const { driver, rpc } = makeDevice();
  await driver.start();
  const message = 'no keyboard, and no field that takes input, is to be seen: check that the input had an effect';
  for (const [method, action] of [['pressKey', { type: 'press_key', key: 'delete' }], ['eraseText', { type: 'erase_text', count: 2 }]] as const) {
    rpc.on(method, () => ({ success: true, message }));
    // Marked, so that a replay, which looks at nothing, does not count the action as done.
    assert.deepEqual(await driver.perform(action), { note: message, unseen: true }, method);
    rpc.on(method, () => ({ success: true }));
    assert.equal(await driver.perform(action), undefined, method);
  }
  rpc.on('enterText', () => ({ success: true, message }));
  assert.deepEqual(await driver.perform({ type: 'input_text', text: 'abc' }), { note: message, unseen: true });
  await driver.dispose();
});

test('a screen the driver read only in part is marked so', async () => {
  const { driver, rpc } = makeDevice();
  await driver.start();
  const reply = { success: true, screenshot: 'AQID', hierarchy: IOS_HIERARCHY, screenWidth: 390, screenHeight: 844 };
  rpc.on('getScreenshotAndHierarchy', () => ({ ...reply, hierarchyTruncated: true }));
  assert.equal((await driver.observe()).hierarchyTruncated, true);
  rpc.on('getScreenshotAndHierarchy', () => ({ ...reply, hierarchyTruncated: false }));
  assert.equal('hierarchyTruncated' in await driver.observe(), false);
  await driver.dispose();
});

test('a runner that dies while release stops the apps launched in a changed language is replaced', async () => {
  const { driver, rpc, host } = makeDevice();
  await driver.start();
  await driver.perform({ type: 'set_locale', locale: 'de_DE' });
  await driver.perform({ type: 'launch_app', appId: 'com.example.app' });
  const before = spawned(host, 'xcodebuild').length;
  const connects = rpc.connects;
  let broken = false;
  const check = (): void => { if (broken && rpc.connects === connects) throw lostDriver(); };
  rpc.on('getDriverInfo', () => { check(); return { success: true, protocolVersion: 'apollo.driver/1', platform: 'ios', osVersion: '', hierarchyReady: true, capabilities: [], deviceId: UDID }; });
  const killed: string[] = [];
  rpc.on('killApp', (req) => {
    broken = true;
    check();
    killed.push((req as { packageName: string }).packageName);
    return { success: true };
  });
  await driver.dispose();
  assert.deepEqual(killed, ['com.example.app']);
  assert.equal(spawned(host, 'xcodebuild').length - before, 1);
});

test('a runner that cannot be replaced at release is tried once, however many restores need it', async () => {
  const started: number[] = [];
  for (const actions of [['rotate'], ['rotate', 'appearance']] as const) {
    const { driver, rpc, host } = makeDevice();
    rpc.on('setOrientation', () => ({ success: true, orientation: 'Landscape' }));
    await driver.start();
    for (const action of actions) await driver.perform(action === 'rotate' ? { type: 'rotate', orientation: 'landscape' } : { type: 'set_appearance', mode: 'dark' });
    const before = spawned(host, 'xcodebuild').length;
    let broken = false;
    const lose = (): never => { broken = true; throw lostDriver(); };
    // Every runner started from then on is lost too.
    rpc.on('getDriverInfo', () => (broken ? lose() : { success: true, protocolVersion: 'apollo.driver/1', platform: 'ios', osVersion: '', hierarchyReady: true, capabilities: [], deviceId: UDID }));
    rpc.on('setOrientation', lose);
    rpc.on('setAppearance', lose);
    await assert.rejects(driver.dispose(), /restore orientation: /);
    started.push(spawned(host, 'xcodebuild').length - before);
  }
  assert.ok(started[0]! > 0, 'it was tried');
  assert.equal(started[1], started[0]);
});

test('a second Ctrl-C ends the wait for a runner that hangs, releases the rest and says what stayed changed', async () => {
  type Hang = 'getDriverInfo' | 'setOrientation' | 'setAppearance';
  const cases: { name: string; hung: Hang[]; fails?: boolean; releasing?: boolean; said: RegExp[] }[] = [
    { name: 'nothing answers', hung: ['getDriverInfo', 'setOrientation', 'setAppearance'], said: [/restore orientation: left changed/, /restore appearance: left changed/] },
    { name: 'the first restore hangs', hung: ['setOrientation', 'setAppearance'], said: [/restore orientation: not finished/, /restore appearance: left changed/] },
    { name: 'the second hangs after the first failed', hung: ['setAppearance'], fails: true, said: [/restore orientation: .*no such luck/, /restore appearance: not finished/] },
    { name: 'a release is restoring', hung: ['setOrientation', 'setAppearance'], releasing: true, said: [/restore orientation: not finished/, /restore appearance: left changed/] },
  ];
  for (const c of cases) {
    const said: string[] = [];
    const signals = new SignalCleanup(new EventEmitter() as unknown as NodeJS.Process, () => {}, 20_000, (m) => said.push(m));
    const { driver, rpc, host, tempRoot } = makeDevice({ signals });
    // A hung call ends only when the connection is dropped, as the runner's stop does.
    const waiting: ((e: Error) => void)[] = [];
    const hang = () => new Promise<never>((_, reject) => { waiting.push(reject); });
    const close = rpc.close.bind(rpc);
    rpc.close = () => { close(); for (const reject of waiting.splice(0)) reject(Object.assign(new Error('dropped'), { code: 14 })); };
    await driver.start();
    await driver.perform({ type: 'set_appearance', mode: 'dark' });
    await driver.perform({ type: 'rotate', orientation: 'landscape' });
    const before = rpc.calls.length;
    if (c.fails) rpc.on('setOrientation', () => { throw new Error('no such luck'); });
    for (const method of c.hung) rpc.on(method, hang);
    const released = c.releasing ? driver.dispose().catch(() => undefined) : undefined;
    let handled: Promise<void> | undefined;
    if (!c.releasing) handled = signals.handle('SIGINT');
    await new Promise((r) => setTimeout(r, 50));
    signals.hurry();
    handled ??= signals.handle('SIGINT');
    let timer: NodeJS.Timeout | undefined;
    const ended = await Promise.race([handled.then(() => 'ended'), new Promise((r) => { timer = setTimeout(r, 1_800, 'still waiting'); })]);
    clearTimeout(timer);
    assert.equal(ended, 'ended', c.name);
    for (const expected of c.said) assert.match(said.join('\n'), expected, c.name);
    // One signal can be what hurries a cleanup (the MCP server after stdin closed): none is counted.
    assert.doesNotMatch(said.join('\n'), /second signal/, c.name);
    // Nothing more is tried on a driver that was given up.
    const tried = rpc.calls.slice(before).filter((call) => call.method === 'setAppearance').length;
    assert.equal(tried, c.said.some((e) => e.source.includes('appearance: left changed')) ? 0 : 1, c.name);
    assert.deepEqual(readdirSync(tempRoot), [], c.name);
    assert.ok(host.spawned.every((child) => child.hasExited()), c.name);
    await (released ?? driver.dispose().catch(() => undefined));
  }
});

test('a restore about to finish is not cut by a second Ctrl-C', async () => {
  const said: string[] = [];
  const signals = new SignalCleanup(new EventEmitter() as unknown as NodeJS.Process, () => {}, 20_000, (m) => said.push(m));
  const { driver, rpc } = makeDevice({ signals });
  await driver.start();
  await driver.perform({ type: 'set_appearance', mode: 'dark' });
  await driver.perform({ type: 'rotate', orientation: 'landscape' });
  const before = rpc.calls.length;
  rpc.on('setOrientation', () => new Promise((r) => setTimeout(r, 200, { success: true, orientation: 'Portrait' })));
  signals.hurry();
  await signals.handle('SIGINT');
  assert.deepEqual(rpc.calls.slice(before).map((c) => c.method).filter((m) => m.startsWith('set')), ['setOrientation', 'setAppearance']);
  assert.deepEqual(said, []);
  await driver.dispose();
});

test('a second Ctrl-C kills a runner that ignores SIGTERM before the process exits', async () => {
  const signals = new SignalCleanup(new EventEmitter() as unknown as NodeJS.Process, () => {}, 20_000, () => {});
  const { driver, host, state } = makeDevice({ signals });
  await driver.start();
  for (const child of host.spawned) child.ignoresSigterm = true;
  state.processes = [{ processIdentifier: 777, executable: RUNNER_URL + 'apollo-ios-test-Runner' }];
  const handled = signals.handle('SIGINT');
  await new Promise((r) => setTimeout(r, 50));
  signals.hurry();
  let timer: NodeJS.Timeout | undefined;
  const ended = await Promise.race([handled.then(() => 'ended'), new Promise((r) => { timer = setTimeout(r, 1_500, 'still waiting'); })]);
  clearTimeout(timer);
  assert.equal(ended, 'ended');
  for (const child of host.spawned) assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL'], child.file);
  assert.ok(state.calls.some((c) => c.includes('terminate') && c.at(-1) === '777'), 'the runner on the phone is ended too');
  await driver.dispose().catch(() => undefined);
});

test('the log stream of a phone is killed before a second signal ends the process', async () => {
  const { driver, host, sig, tempRoot } = makeDevice();
  await driver.start();
  await driver.startLogCapture(join(tempRoot, 'device.log'));
  sig.signals.killNow();
  assert.deepEqual(host.spawned.filter((child) => !child.hasExited()).map((child) => child.file), []);
  await driver.dispose().catch(() => undefined);
});

test('an install after a launch the caller gave up on waits for the new runner', async () => {
  const { driver, rpc, host } = makeDevice();
  await driver.start();
  const app = join(testTempDir('apollo-devapp-'), 'Example.app');
  mkdirSync(app);
  writeFileSync(join(app, 'Info.plist'), makeXmlPlist({ CFBundleIdentifier: 'com.example.app', CFBundleSupportedPlatforms: ['iPhoneOS'], DTPlatformName: 'iphoneos', MinimumOSVersion: '17.0', CFBundleShortVersionString: '1.0' }));
  const runners = spawned(host, 'xcodebuild').length;
  const abort = new AbortController();
  rpc.on('launchApp', (_req, opts) => new Promise<never>((_, reject) => {
    opts?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('1 CANCELLED: Cancelled on client'), { code: 1 })), { once: true });
    abort.abort(new Error('cancelled'));
  }));
  // XCTest keeps the runner inside the launch: it answers nothing until another one is up.
  const held = (): void => { if (spawned(host, 'xcodebuild').length === runners) throw Object.assign(new Error('4 DEADLINE_EXCEEDED'), { code: 4 }); };
  rpc.on('getDriverInfo', () => { held(); return { success: true, protocolVersion: 'apollo.driver/1', platform: 'ios', osVersion: '', hierarchyReady: true, capabilities: [], deviceId: UDID }; });
  rpc.on('updateAppIds', () => { held(); return { success: true }; });
  await assert.rejects(driver.perform({ type: 'launch_app', appId: 'com.example.app' }, abort.signal));
  await driver.installApp(app);
  assert.equal(spawned(host, 'xcodebuild').length, runners + 1);
  await driver.dispose();
});
