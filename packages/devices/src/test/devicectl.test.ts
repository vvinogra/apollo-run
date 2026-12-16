import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { RunOptions, RunResult } from '@apollo-run/security';
import { Devicectl, DevicectlError, assertUdid, deviceStateOf, isDevicectlMissing, notReadyReason, parseDevicectlDevices, type CoreDevice } from '../ios/devicectl.js';
import { discoverDevices, discoverIosDevices } from '../discovery.js';
import { Simctl } from '../ios/simctl.js';

const root = mkdtempSync(join(tmpdir(), 'apollo-devicectl-test-'));
after(() => rmSync(root, { recursive: true, force: true }));

interface Call { file: string; args: string[]; opts?: RunOptions }

/** A fake runner that writes `json` to the `--json-output` path, like devicectl. */
function fakeDevicectl(respond: (args: string[]) => { code?: number; json?: unknown; stderr?: string; noFile?: boolean }) {
  const calls: Call[] = [];
  const modes: number[] = [];
  const run = async (file: string, args: readonly string[], opts?: RunOptions): Promise<RunResult> => {
    calls.push({ file, args: [...args], opts });
    const out = args[args.indexOf('--json-output') + 1]!;
    modes.push(statSync(dirname(out)).mode & 0o777);
    const r = respond([...args]);
    if (!r.noFile) writeFileSync(out, JSON.stringify(r.json ?? { info: {}, result: {} }));
    return { code: r.code ?? 0, stdout: 'human text', stderr: r.stderr ?? '' };
  };
  const tempRoot = mkdtempSync(join(root, 'run-'));
  return { calls, modes, tempRoot, devicectl: new Devicectl({ run, tempRoot }) };
}

function device(over: { udid?: string; identifier?: string; name?: string; os?: string; reality?: string; platform?: string; pairing?: string; transport?: string | null; tunnel?: string; devMode?: string | null }): Record<string, unknown> {
  const conn: Record<string, unknown> = { pairingState: over.pairing ?? 'paired', tunnelState: over.tunnel ?? 'connected' };
  if (over.transport !== null) conn['transportType'] = over.transport ?? 'wired';
  const props: Record<string, unknown> = { name: over.name ?? 'Test iPhone', osVersionNumber: over.os ?? '18.2' };
  if (over.devMode !== null) props['developerModeStatus'] = over.devMode ?? 'enabled';
  return {
    identifier: over.identifier ?? 'A1B2C3D4-0000-1111-2222-333344445555',
    connectionProperties: conn,
    deviceProperties: props,
    hardwareProperties: { udid: over.udid ?? '00008110-001A2B3C4D5E801E', platform: over.platform ?? 'iOS', reality: over.reality ?? 'physical', marketingName: 'iPhone 16' },
  };
}

test('list devices: JSON goes through a private temp file that is removed afterwards', async () => {
  const { calls, modes, tempRoot, devicectl } = fakeDevicectl(() => ({ json: { result: { devices: [device({})] } } }));
  const devices = await devicectl.listDevices();
  assert.deepEqual(modes, [0o700]);
  assert.equal(calls[0]!.opts?.timeoutMs, 30_000);
  await devicectl.listDevices({ timeoutMs: undefined });
  assert.equal(calls[1]!.opts?.timeoutMs, 30_000, 'an explicit undefined keeps the default timeout');
  assert.equal(calls[0]!.file, 'xcrun');
  assert.deepEqual(calls[0]!.args.slice(0, 3), ['devicectl', 'list', 'devices']);
  assert.ok(calls[0]!.args.includes('--quiet'));
  const out = calls[0]!.args[calls[0]!.args.indexOf('--json-output') + 1]!;
  assert.ok(out.startsWith(tempRoot));
  assert.equal(existsSync(out), false);
  assert.deepEqual(readdirSync(tempRoot), []);
  assert.equal(devices.length, 1);
});

test('the hardware UDID is the device id, not the CoreDevice identifier', () => {
  const [d] = parseDevicectlDevices({ devices: [device({ udid: '00008030-AAAA', identifier: 'UUID-DIFFERENT' })] });
  assert.equal(d!.udid, '00008030-AAAA');
  assert.equal(d!.identifier, 'UUID-DIFFERENT');
  assert.deepEqual(parseDevicectlDevices({ devices: [{ identifier: 'X', hardwareProperties: {} }, 'junk', null] }), []);
  assert.deepEqual(parseDevicectlDevices({}), []);
});

test('readiness: paired, wired, Developer Mode on, iOS 18+', () => {
  const state = (o: Parameters<typeof device>[0]): string => deviceStateOf(parseDevicectlDevices({ devices: [device(o)] })[0]!);
  assert.equal(state({}), 'ready');
  assert.equal(state({ tunnel: 'disconnected' }), 'ready', 'tunnel comes up on demand');
  assert.equal(state({ transport: 'localNetwork' }), 'needs_action', 'Wi-Fi only');
  assert.equal(state({ transport: null }), 'needs_action', 'not connected (left out by discovery)');
  assert.equal(state({ pairing: 'unpaired' }), 'unauthorized');
  assert.equal(state({ devMode: 'disabled' }), 'needs_action');
  assert.equal(state({ devMode: null, tunnel: 'disconnected' }), 'ready', 'Developer Mode not reported while the tunnel is down');
  assert.equal(state({ os: '17.5' }), 'unsupported', 'older than the runner: waiting cannot help');
  assert.equal(state({ os: '17.5', transport: 'localNetwork' }), 'unsupported');
  assert.equal(state({ os: '' }), 'offline');
  assert.equal(state({ os: '26.1' }), 'ready');
});

test('not-ready reasons tell the user what to do', () => {
  const d = (o: Parameters<typeof device>[0]): CoreDevice => parseDevicectlDevices({ devices: [device(o)] })[0]!;
  assert.equal(notReadyReason(d({})), undefined);
  assert.match(notReadyReason(d({ pairing: 'unpaired' }))!, /Trust/);
  assert.match(notReadyReason(d({ transport: 'localNetwork' }))!, /cable/);
  assert.match(notReadyReason(d({ devMode: 'disabled' }))!, /Developer Mode/);
  assert.match(notReadyReason(d({ os: '17.5' }))!, /17\.5.*18/);
  assert.match(notReadyReason(d({ os: '' }))!, /iOS version not reported yet/);
});

test('discovery lists only physical iOS devices with their state', async () => {
  const { devicectl } = fakeDevicectl(() => ({ json: { result: { devices: [
    device({ udid: 'U-READY', name: 'Ready Phone' }),
    device({ udid: 'U-WIFI', transport: 'localNetwork' }),
    device({ udid: 'U-WATCH', platform: 'watchOS' }),
    device({ udid: 'U-VIRT', reality: 'virtual' }),
    device({ udid: 'U-OLD', os: '16.7' }),
    device({ udid: 'U-GONE', transport: null }),
  ] } } }));
  assert.deepEqual(await discoverIosDevices(devicectl), [
    { id: 'U-READY', platform: 'ios', kind: 'physical', name: 'Ready Phone', osVersion: '18.2', state: 'ready' },
    { id: 'U-WIFI', platform: 'ios', kind: 'physical', name: 'Test iPhone', osVersion: '18.2', state: 'needs_action', stateReason: 'connected over localNetwork; connect it with a cable' },
    { id: 'U-OLD', platform: 'ios', kind: 'physical', name: 'Test iPhone', osVersion: '16.7', state: 'unsupported', stateReason: "iOS 16.7 is older than the runner's minimum, iOS 18" },
  ]);
});

test('missing devicectl (no Xcode, or Xcode < 15) means no devices', async () => {
  const enoentRoot = mkdtempSync(join(root, 'enoent-'));
  const enoent = new Devicectl({ run: async () => { throw Object.assign(new Error('spawn xcrun ENOENT'), { code: 'ENOENT' }); }, tempRoot: enoentRoot });
  assert.deepEqual(await discoverIosDevices(enoent), []);
  assert.deepEqual(readdirSync(enoentRoot), [], 'temp dir removed when the runner throws');
  const clt = fakeDevicectl(() => ({ code: 1, noFile: true, stderr: 'xcrun: error: invalid active developer path (/Library/Developer/CommandLineTools)' }));
  assert.deepEqual(await discoverIosDevices(clt.devicectl), []);
  assert.ok(isDevicectlMissing(new DevicectlError('list devices', 'xcrun: error: unable to find utility "devicectl"', 1)));
  const old = fakeDevicectl(() => ({ code: 72, noFile: true, stderr: 'xcrun: error: unable to find utility "devicectl", not a developer tool or in PATH' }));
  assert.deepEqual(await discoverIosDevices(old.devicectl), []);
  assert.ok(isDevicectlMissing(new DevicectlError('list devices', 'x', 72)));
  assert.ok(!isDevicectlMissing(new DevicectlError('list devices', 'x', 1)));
});

test('other devicectl failures surface with devicectl\'s own message', async () => {
  const { devicectl, tempRoot } = fakeDevicectl(() => ({ code: 1, json: { error: { domain: 'com.apple.dt.CoreDeviceError', userInfo: { NSLocalizedDescription: { string: 'The device is locked.' } } } } }));
  await assert.rejects(discoverIosDevices(devicectl), (e: Error) => e instanceof DevicectlError && /The device is locked\./.test(e.message));
  assert.deepEqual(readdirSync(tempRoot), []);
  const plain = fakeDevicectl(() => ({ code: 1, json: { error: { userInfo: { NSLocalizedDescription: 'Plain text.' } } } }));
  await assert.rejects(plain.devicectl.listDevices(), /Plain text\./);
  const stderr = fakeDevicectl(() => ({ code: 3, noFile: true, stderr: 'boom' }));
  await assert.rejects(stderr.devicectl.listDevices(), /\(3\): boom/);
  const noJson = fakeDevicectl(() => ({ noFile: true }));
  await assert.rejects(noJson.devicectl.listDevices(), /no JSON result/);
});

test('discoverDevices includes physical iOS devices unless turned off, and survives devicectl failures', async () => {
  const sim = new Simctl(async () => ({ code: 0, stderr: '', stdout: JSON.stringify({ devices: {} }) }));
  const { devicectl, calls } = fakeDevicectl(() => ({ json: { result: { devices: [device({ udid: 'U1' })] } } }));
  assert.deepEqual(await discoverDevices({ android: false, ios: true, iosDevices: false, simctl: sim, devicectl }), []);
  assert.equal(calls.length, 0);
  const listed = await discoverDevices({ android: false, ios: true, simctl: sim, devicectl });
  assert.deepEqual(listed.map((d) => [d.id, d.kind]), [['U1', 'physical']]);
  const broken = fakeDevicectl(() => ({ code: 1, noFile: true, stderr: 'CoreDevice service timed out' }));
  const errors: unknown[] = [];
  assert.deepEqual(await discoverDevices({ android: false, ios: true, simctl: sim, devicectl: broken.devicectl, onIosDeviceError: (e) => errors.push(e) }), []);
  assert.match(String(errors[0]), /CoreDevice service timed out/);
});

test('apps, processes, install, uninstall and terminate use argument arrays', async () => {
  const { devicectl, calls } = fakeDevicectl((args) => {
    if (args.includes('apps')) return { json: { result: { apps: [
      { bundleIdentifier: 'app.apollo.iosUITests.xctrunner', name: 'Runner', url: 'file:///private/var/containers/Bundle/Application/X/apollo-ios-test-Runner.app/' },
      { name: 'no id' },
    ] } } };
    if (args.includes('processes')) return { json: { result: { runningProcesses: [
      { processIdentifier: 412, executable: 'file:///private/var/containers/Bundle/Application/X/apollo-ios-test-Runner.app/apollo-ios-test-Runner' },
      { processIdentifier: -1, executable: 'file:///bad' },
      { processIdentifier: 7 },
    ] } } };
    if (args.includes('install')) return { json: { result: { installedApplications: [{ bundleID: 'com.example.app' }] } } };
    return {};
  });
  const u = '00008110-001A2B3C4D5E801E';
  assert.deepEqual(await devicectl.listApps(u), [{ bundleId: 'app.apollo.iosUITests.xctrunner', name: 'Runner', url: 'file:///private/var/containers/Bundle/Application/X/apollo-ios-test-Runner.app/' }]);
  assert.deepEqual(await devicectl.listProcesses(u), [{ pid: 412, executable: 'file:///private/var/containers/Bundle/Application/X/apollo-ios-test-Runner.app/apollo-ios-test-Runner' }]);
  assert.deepEqual(await devicectl.install(u, '/builds/My App.ipa'), ['com.example.app']);
  await devicectl.uninstall(u, 'com.example.app');
  await devicectl.terminate(u, 412);
  const strip = (a: string[]): string[] => a.slice(0, a.indexOf('--json-output'));
  assert.deepEqual(calls.map((c) => strip(c.args)), [
    ['devicectl', 'device', 'info', 'apps', '--device', u],
    ['devicectl', 'device', 'info', 'processes', '--device', u],
    ['devicectl', 'device', 'install', 'app', '--device', u, '/builds/My App.ipa'],
    ['devicectl', 'device', 'uninstall', 'app', '--device', u, 'com.example.app'],
    ['devicectl', 'device', 'process', 'terminate', '--device', u, '--pid', '412'],
  ]);
  await assert.rejects(devicectl.uninstall(u, 'com.x;rm'), /invalid app id/);
  await assert.rejects(devicectl.terminate(u, 0), /invalid pid/);
  await assert.rejects(devicectl.terminate(u, 1.5), /invalid pid/);
  // Values that devicectl could read as options are refused or made harmless.
  for (const bad of ['--timeout', '-q', '', 'a b', 'x;y']) {
    assert.throws(() => assertUdid(bad), /invalid device id/);
    await assert.rejects(devicectl.listApps(bad), /invalid device id/);
  }
  const before = calls.length;
  await devicectl.install(u, '-x.ipa');
  const installArgs = calls[before]!.args;
  const pathArg = installArgs[installArgs.indexOf('--json-output') - 1]!;
  assert.ok(pathArg.startsWith('/') && pathArg.endsWith('/-x.ipa'), pathArg);
});

test('an aborted call still removes its temp dir', async () => {
  const abortRoot = mkdtempSync(join(root, 'abort-'));
  const ac = new AbortController();
  const run = async (): Promise<RunResult> => { ac.abort(); throw Object.assign(new Error('aborted'), { name: 'AbortError' }); };
  await assert.rejects(new Devicectl({ run, tempRoot: abortRoot }).listApps('U1', ac.signal), /aborted/);
  assert.deepEqual(readdirSync(abortRoot), []);
});

test('devices with an id devicectl could misread are left out of discovery', async () => {
  const { devicectl } = fakeDevicectl(() => ({ json: { result: { devices: [device({ udid: '--evil' }), device({ udid: 'U-OK' })] } } }));
  assert.deepEqual((await discoverIosDevices(devicectl)).map((d) => d.id), ['U-OK']);
});

test('a timeout is a failure even if a result file exists', async () => {
  const runTimeout = async (_f: string, args: readonly string[]): Promise<RunResult> => {
    writeFileSync(args[args.indexOf('--json-output') + 1]!, JSON.stringify({ result: { devices: [] } }));
    return { code: 0, stdout: '', stderr: '', timedOut: true };
  };
  await assert.rejects(new Devicectl({ run: runTimeout, tempRoot: root }).listDevices(), /timed out/);
});
