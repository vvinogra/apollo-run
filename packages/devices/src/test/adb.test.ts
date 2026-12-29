import { test } from 'node:test';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { Adb, ANDROID_DRIVER_PACKAGE, parseAdbDevices } from '../android/adb.js';
import { quoteDeviceArg, assertAppId } from '../core/quote.js';
import { discoverAndroid, discoverIos } from '../discovery.js';
import { Simctl } from '../ios/simctl.js';
import { FakeHost } from '../testing/fakes.js';

test('custom adb server host/port and serial are passed on every call', async () => {
  const host = new FakeHost();
  const adb = new Adb({ adbPath: '/sdk/adb', run: host.run, env: { ANDROID_ADB_SERVER_PORT: '5099', ADB_SERVER_HOST: '192.0.2.2' } });
  await adb.forceStop('R58M', 'com.example.app');
  assert.deepEqual(host.calls[0]!.args, ['-H', '192.0.2.2', '-P', '5099', '-s', 'R58M', 'shell', 'am', 'force-stop', 'com.example.app']);
  assert.equal(host.calls[0]!.file, '/sdk/adb');
  assert.throws(() => new Adb({ serverPort: 70000 }), /invalid adb server port/);
});

test('device-shell arguments are quoted, so values cannot inject commands', () => {
  assert.equal(quoteDeviceArg('com.example.app'), 'com.example.app');
  assert.equal(quoteDeviceArg('a;reboot'), "'a;reboot'");
  assert.equal(quoteDeviceArg("it's"), "'it'\\''s'");
  assert.equal(quoteDeviceArg(''), "''");
  assert.throws(() => quoteDeviceArg('a\nb'));
  assert.throws(() => assertAppId('com.x;rm'), /invalid app id/);
});

test('install failure printed with exit 0 is still a failure', async () => {
  const host = new FakeHost();
  host.hooks.push(() => ({ code: 0, stdout: 'Failure [INSTALL_FAILED_VERSION_DOWNGRADE]', stderr: '' }));
  const adb = new Adb({ adbPath: 'adb', run: host.run, env: {} });
  await assert.rejects(adb.install('s', '/x.apk'), /INSTALL_FAILED_VERSION_DOWNGRADE/);
});

test('a helper signed with another key is uninstalled and installed again; other failures are not retried', async () => {
  const host = new FakeHost();
  let installs = 0;
  host.hooks.push(({ args }) => {
    if (!args.includes('install')) return undefined;
    installs++;
    return installs === 1 ? { code: 1, stdout: '', stderr: 'Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: signatures do not match]' } : undefined;
  });
  const adb = new Adb({ adbPath: 'adb', run: host.run, env: {} });
  await adb.installHelperApk('s', ANDROID_DRIVER_PACKAGE, '/x.apk');
  assert.equal(installs, 2);
  assert.ok(host.adbCommands().includes(`uninstall ${ANDROID_DRIVER_PACKAGE}`));
  await assert.rejects(adb.installHelperApk('s', 'com.example.app', '/x.apk'), /not an apollo helper package/);

  const other = new FakeHost();
  other.hooks.push(({ args }) => (args.includes('install') ? { code: 1, stdout: '', stderr: 'Failure [INSTALL_FAILED_INSUFFICIENT_STORAGE]' } : undefined));
  const adb2 = new Adb({ adbPath: 'adb', run: other.run, env: {} });
  await assert.rejects(adb2.installHelperApk('s', ANDROID_DRIVER_PACKAGE, '/x.apk'), /INSUFFICIENT_STORAGE/);
  assert.ok(!other.adbCommands().some((c) => c.startsWith('uninstall')));
});

test('discovery: adb devices and simctl list', async () => {
  assert.deepEqual(parseAdbDevices('List of devices attached\nemulator-5554\tdevice product:sdk model:Pixel_7 transport_id:3\nR58M\tunauthorized\n'), [
    { serial: 'emulator-5554', state: 'device', product: 'sdk', model: 'Pixel_7', transportId: '3' },
    { serial: 'R58M', state: 'unauthorized' },
  ]);
  const host = new FakeHost();
  const devices = await discoverAndroid(new Adb({ adbPath: 'adb', run: host.run, env: {} }));
  assert.deepEqual(devices, [{ id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel_7', osVersion: '14', state: 'ready' }]);
  const sim = new Simctl(async () => ({ code: 0, stderr: '', stdout: JSON.stringify({ devices: {
    'com.apple.CoreSimulator.SimRuntime.iOS-17-5': [{ udid: 'U1', name: 'iPhone 15', state: 'Booted', isAvailable: true }, { udid: 'U2', name: 'iPad', state: 'Shutdown', isAvailable: true }],
    'com.apple.CoreSimulator.SimRuntime.watchOS-10-0': [{ udid: 'W', name: 'Watch', state: 'Booted' }],
  } }) }));
  assert.deepEqual(await discoverIos(sim), [
    { id: 'U1', platform: 'ios', kind: 'simulator', name: 'iPhone 15', osVersion: '17.5', state: 'ready' },
    { id: 'U2', platform: 'ios', kind: 'simulator', name: 'iPad', osVersion: '17.5', state: 'shutdown' },
  ]);
  const missing = new Simctl(async () => { throw Object.assign(new Error('spawn xcrun ENOENT'), { code: 'ENOENT' }); });
  assert.deepEqual(await discoverIos(missing), []);
});

test('an emulator attached with adb connect is labelled an emulator, not a physical device', async () => {
  const host = new FakeHost();
  const props: Record<string, Record<string, string>> = {
    '127.0.0.1:5555': { 'ro.boot.qemu': '1' },
    '10.0.0.7:5555': { 'ro.kernel.qemu': '1' },
    '10.0.0.8:5555': {},
  };
  host.hooks.push((c) => {
    if (c.args.join(' ') === 'devices -l') return { code: 0, stderr: '', stdout: `List of devices attached\n${Object.keys(props).map((s) => `${s} device transport_id:1`).join('\n')}\n` };
    const at = c.args.indexOf('getprop');
    return at < 0 ? undefined : { code: 0, stderr: '', stdout: `${props[c.args[1]!]?.[c.args[at + 1]!] ?? (c.args[at + 1] === 'sys.boot_completed' ? '1' : '')}\n` };
  });
  const devices = await discoverAndroid(new Adb({ adbPath: 'adb', run: host.run, env: {} }));
  assert.deepEqual(devices.map((d) => [d.id, d.kind]), [['127.0.0.1:5555', 'emulator'], ['10.0.0.7:5555', 'emulator'], ['10.0.0.8:5555', 'physical']]);
});

test('emulator console commands pass the console allowlist and report KO answers', async () => {
  const host = new FakeHost();
  const adb = new Adb({ adbPath: 'adb', run: host.run, env: {} });
  await adb.emu('emulator-5554', ['finger', 'touch', '1']);
  assert.deepEqual(host.calls.at(-1)!.args, ['-s', 'emulator-5554', 'emu', 'finger', 'touch', '1']);
  await assert.rejects(adb.emu('emulator-5554', ['kill']), /command not allowed/);
  await assert.rejects(adb.emu('R58M', ['finger', 'touch', '1']), /need an emulator/);
  host.hooks.push(() => ({ code: 0, stdout: 'KO: bad file\n', stderr: '' }));
  await assert.rejects(adb.emu('emulator-5554', ['virtualscene-image', 'wall', '/tmp/x.png']), /KO: bad file/);
});

test('media push and reverse forwards use fixed argument shapes', async () => {
  const host = new FakeHost();
  const adb = new Adb({ adbPath: 'adb', run: host.run, env: {} });
  const dir = mkdtempSync(join(tmpdir(), 'apollo-adb-'));
  try {
    const png = join(dir, 'qr code.png');
    writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]));
    const fakePng = join(dir, 'credentials.png');
    writeFileSync(fakePng, '[default]\naws_secret_access_key=x\n');
    assert.equal(await adb.pushMedia('S', png, 'qr.png'), '/sdcard/Pictures/apollo/qr.png');
    assert.deepEqual(host.calls.at(-1)!.args, ['-s', 'S', 'push', realpathSync(png), '/sdcard/Pictures/apollo/qr.png']);
    const before = host.calls.length;
    await assert.rejects(adb.pushMedia('S', png, '../x.png'), /invalid media file name/);
    await assert.rejects(adb.pushMedia('S', fakePng, 'x.png'), /not a PNG or JPEG/);
    await assert.rejects(adb.pushMedia('S', 'rel.png', 'x.png'), /must be absolute/);
    await assert.rejects(adb.pushMedia('S', join(dir, 'missing.png'), 'x.png'), /not found/);
    await assert.rejects(adb.pushMedia('S', dir, 'x.png'), /not a regular file/);
    assert.equal(host.calls.length, before, 'nothing ran for refused files');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  await adb.reverse('S', 8080);
  assert.deepEqual(host.calls.at(-1)!.args, ['-s', 'S', 'reverse', 'tcp:8080', 'tcp:8080']);
  let printed = '41000\n';
  host.hooks.unshift((c) => (c.args.includes('tcp:0') ? { code: 0, stdout: printed, stderr: '' } : undefined));
  assert.equal(await adb.forwardAnyPort('S', 3000), 41000);
  assert.deepEqual(host.calls.at(-1)!.args, ['-s', 'S', 'forward', 'tcp:0', 'tcp:3000']);
  for (printed of ['', '0\n', '70000\n', 'error\n']) await assert.rejects(adb.forwardAnyPort('S', 3000), /did not print the port/);
  await assert.rejects(adb.forwardAnyPort('S', 0), /invalid port/);
  // The second reverse names the same host port while the first goes, or the adb server can abort.
  const before = host.calls.length;
  await adb.removeReverse('S', 8080);
  assert.deepEqual(host.calls.slice(before).map((c) => c.args), [
    ['-s', 'S', 'reverse', 'localabstract:apollo-keep-8080', 'tcp:8080'],
    ['-s', 'S', 'reverse', '--remove', 'tcp:8080'],
    ['-s', 'S', 'reverse', '--remove', 'localabstract:apollo-keep-8080'],
  ]);
  // The host port may differ from the device's: that is the one to keep allowed.
  const other = host.calls.length;
  await adb.removeReverse('S', 8080, undefined, 9090);
  assert.deepEqual(host.calls[other]!.args, ['-s', 'S', 'reverse', 'localabstract:apollo-keep-8080', 'tcp:9090']);
  await assert.rejects(adb.reverse('S', 0), /invalid port/);
  host.hooks.unshift((c) => (c.args.join(' ') === '-s L reverse --list' ? { code: 0, stdout: 'UsbFfs tcp:7777 tcp:7777\nhost-19 tcp:3000 tcp:8081\n(reverse) localabstract:x tcp:5000\n\n', stderr: '' } : undefined));
  assert.deepEqual(await adb.reverses('L'), [{ device: 7777, host: 7777 }, { device: 3000, host: 8081 }]);
  assert.equal(await adb.hasReverse('L', 7777), true);
  assert.equal(await adb.hasReverse('L', 3000), false);
  host.hooks.push((c) => (c.args.includes('reverse') ? { code: 1, stdout: '', stderr: 'error: closed' } : undefined));
  const failing = host.calls.length;
  await assert.rejects(adb.removeReverse('S', 8080), /closed/);
  assert.ok(!host.calls.slice(failing).some((c) => c.args.join(' ') === '-s S reverse --remove localabstract:apollo-keep-8080'), 'a failed removal keeps the second reverse');
  host.hooks.push((c) => (c.args.includes('emu') ? { code: 1, stdout: '', stderr: 'error: no emulator' } : undefined));
  await assert.rejects(adb.emu('emulator-5554', ['network', 'status']), /no emulator/);
  assert.equal(adb.remoteServer, false);
  assert.equal(new Adb({ adbPath: 'adb', run: host.run, env: { ADB_SERVER_HOST: '192.0.2.2' } }).remoteServer, true);
  assert.equal(new Adb({ adbPath: 'adb', run: host.run, env: { ADB_SERVER_HOST: '127.0.0.1' } }).remoteServer, false);
  assert.equal(new Adb({ adbPath: 'adb', run: host.run, env: { ADB_SERVER_SOCKET: 'tcp:10.0.0.2:5037' } }).remoteServer, true);
  assert.equal(new Adb({ adbPath: 'adb', run: host.run, env: { ADB_SERVER_SOCKET: 'tcp:localhost:5037' } }).remoteServer, false);
  // adb's own variable for the host, as adb picks it: -H and ADB_SERVER_SOCKET win over it, -P does
  // not, and -P makes adb pass the socket over.
  const elsewhere = (env: NodeJS.ProcessEnv): boolean => new Adb({ adbPath: 'adb', run: host.run, env }).remoteServer;
  const address = { ANDROID_ADB_SERVER_ADDRESS: '192.0.2.2' };
  assert.equal(elsewhere(address), true);
  assert.equal(elsewhere({ ANDROID_ADB_SERVER_ADDRESS: '127.0.0.1' }), false);
  assert.equal(elsewhere({ ANDROID_ADB_SERVER_ADDRESS: 'localhost' }), false);
  assert.equal(elsewhere({ ANDROID_ADB_SERVER_ADDRESS: '0.0.0.0' }), false, 'what a server listening on every interface is told reaches this computer');
  assert.equal(elsewhere({ ...address, ANDROID_ADB_SERVER_PORT: '5038' }), true);
  assert.equal(elsewhere({ ...address, ADB_SERVER_SOCKET: 'tcp:localhost:5037' }), false);
  assert.equal(elsewhere({ ...address, ADB_SERVER_SOCKET: 'tcp:localhost:5037', ANDROID_ADB_SERVER_PORT: '5038' }), true);
  assert.equal(elsewhere({ ...address, ADB_SERVER_HOST: '127.0.0.1' }), false);
  // -H or -P make adb pass ADB_SERVER_SOCKET over, so the socket says nothing about where it goes.
  const socket = { ADB_SERVER_SOCKET: 'tcp:10.0.0.2:5037' };
  assert.equal(elsewhere({ ...socket, ANDROID_ADB_SERVER_PORT: '5038' }), false);
  assert.equal(elsewhere({ ADB_SERVER_SOCKET: 'localfilesystem:/tmp/adb.sock', ANDROID_ADB_SERVER_PORT: '5038' }), false);
  assert.equal(elsewhere({ ...socket, ADB_SERVER_HOST: '127.0.0.1' }), false);
  assert.equal(elsewhere({ ...socket, ADB_SERVER_HOST: '192.0.2.3' }), true);
  assert.equal(elsewhere({ ...socket, ...address, ANDROID_ADB_SERVER_PORT: '5038' }), true);
  assert.equal(elsewhere({ ADB_SERVER_SOCKET: 'tcp:0.0.0.0:5037' }), false, '0.0.0.0 reaches this computer, as a socket too');
});
