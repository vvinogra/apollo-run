// Every adb apollo-run runs, or has run for it, is the same binary and asks the same server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { hostname, networkInterfaces } from 'node:os';
import { createServer, type AddressInfo } from 'node:net';
import { delimiter, join, relative } from 'node:path';
import { Adb, resolveAdbPath } from '../android/adb.js';
import { PortAllocator } from '../core/ports.js';
import { discoverAndroid } from '../discovery.js';
import { FakeHost } from '../testing/fakes.js';
import { makeAndroid, testTempDir } from './helpers.js';

const EXE = process.platform === 'win32' ? 'adb.exe' : 'adb';

/** A temp dir with a runnable `adb` in it. */
function withAdb(...sub: string[]): string {
  const dir = join(testTempDir('apollo-adb-bin-'), ...sub);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, EXE), '', { mode: 0o755 });
  return dir;
}

test('adb is named by its full path, wherever it is found', () => {
  const onPath = withAdb();
  const notRunnable = testTempDir('apollo-adb-plain-');
  writeFileSync(join(notRunnable, EXE), '', { mode: 0o644 });
  const aDirectory = testTempDir('apollo-adb-dir-');
  mkdirSync(join(aDirectory, EXE));
  const PATH = [join(onPath, 'missing'), aDirectory, ...(process.platform === 'win32' ? [] : [notRunnable]), onPath].join(delimiter);
  assert.equal(resolveAdbPath({ PATH }), join(onPath, EXE));
  // The SDK's still comes first, also when ANDROID_HOME is relative.
  const platformTools = withAdb('platform-tools');
  const sdk = join(platformTools, '..');
  assert.equal(resolveAdbPath({ ANDROID_HOME: relative(process.cwd(), sdk), PATH }), join(platformTools, EXE));
  // Not found anywhere: the bare name, so that running it says so.
  assert.equal(resolveAdbPath({ PATH: join(onPath, 'missing') }), 'adb');
  assert.equal(resolveAdbPath({}), 'adb');
});

test('on Windows the adb on PATH comes before one in the current directory', () => {
  const onPath = testTempDir('apollo-adb-win-');
  const here = testTempDir('apollo-adb-cwd-');
  for (const dir of [onPath, here]) writeFileSync(join(dir, 'adb.exe'), '', { mode: 0o755 });
  const before = process.cwd();
  process.chdir(here);
  try {
    assert.equal(resolveAdbPath({ PATH: onPath }, 'win32'), join(onPath, 'adb.exe'));
    // With none on PATH, the one a bare spawn would have run.
    assert.equal(resolveAdbPath({ PATH: join(onPath, 'missing') }, 'win32'), join(process.cwd(), 'adb.exe'));
  } finally {
    process.chdir(before);
  }
});

test('a program that runs adb itself is told the adb apollo-run runs', () => {
  const host = new FakeHost();
  const childEnv = new Adb({ adbPath: '/sdk/platform-tools/adb', run: host.run, env: { PATH: '/bin', ADB: '/old/adb' } }).childEnv();
  assert.deepEqual(childEnv, { PATH: '/bin', ADB: '/sdk/platform-tools/adb' });
});

test('every adb command gets the environment the server was judged by', async () => {
  const host = new FakeHost();
  const env = { ANDROID_ADB_SERVER_ADDRESS: '192.0.2.2' };
  await new Adb({ adbPath: 'adb', run: host.run, env }).forceStop('R58M', 'com.example.app');
  assert.equal(host.calls[0]!.opts?.env, env);
});

test('the other computer adb\'s server is on is named where adb goes by it', () => {
  const host = new FakeHost();
  const where = (env: NodeJS.ProcessEnv): string | undefined => new Adb({ adbPath: 'adb', run: host.run, env }).remoteHost;
  assert.equal(where({}), undefined);
  assert.equal(where({ ADB_SERVER_HOST: '192.0.2.2' }), '192.0.2.2');
  assert.equal(where({ ADB_SERVER_HOST: '127.0.0.1' }), undefined);
  assert.equal(where({ ANDROID_ADB_SERVER_ADDRESS: 'build.example' }), 'build.example');
  assert.equal(where({ ADB_SERVER_SOCKET: 'tcp:build.example:5037' }), 'build.example');
  assert.equal(where({ ADB_SERVER_SOCKET: 'tcp:[fd00::2]:5037' }), 'fd00::2');
  assert.equal(where({ ADB_SERVER_SOCKET: 'tcp:localhost:5037' }), undefined);
  assert.equal(where({ ADB_SERVER_SOCKET: 'tcp:5037' }), undefined);
  // A socket file is on this computer.
  assert.equal(where({ ADB_SERVER_SOCKET: 'localfilesystem:/tmp/adb.sock' }), undefined);
});

const adbFor = (host: FakeHost, env: NodeJS.ProcessEnv): Adb => new Adb({ adbPath: '/sdk/adb', run: host.run, env });

test('android: a driver that does not answer behind a server on another computer says why', async () => {
  const failing = async (env: NodeJS.ProcessEnv): Promise<{ message: string; reached: string | undefined }> => {
    const host = new FakeHost();
    const { driver, rpc } = makeAndroid({ host, adb: adbFor(host, env), readinessTimeoutMs: 100 });
    let reached: string | undefined;
    rpc.on('getHierarchy', () => { reached = rpc.connected?.host; throw Object.assign(new Error('connect ECONNREFUSED'), { code: 14 }); });
    const error = await driver.start().then(() => assert.fail('it started'), (e: Error & { reason?: string }) => e);
    assert.equal(error.reason, 'grpc_unreachable');
    await driver.dispose();
    return { message: error.message, reached };
  };
  const remote = await failing({ ADB_SERVER_HOST: '192.0.2.2' });
  // Not refused up front, and not reached over the network: a tunnel or a name can make 127.0.0.1 right.
  assert.equal(remote.reached, '127.0.0.1');
  assert.match(remote.message, /ECONNREFUSED/);
  assert.match(remote.message, /run apollo-run where the adb server runs, as it counts as on another computer \(192\.0\.2\.2\)\. If it is one, `adb forward` opened the driver's port \(\d+\) there.*127\.0\.0\.1/);
  assert.match(cut(remote.message), /run apollo-run where the adb server runs/);
  assert.doesNotMatch((await failing({})).message, /another computer/);
});

test('android: the long-running adb commands get the same environment', async () => {
  const host = new FakeHost();
  const env = { ANDROID_ADB_SERVER_ADDRESS: '127.0.0.1' };
  const { driver } = makeAndroid({ host, adb: adbFor(host, env) });
  await driver.start();
  await driver.startLogCapture(join(testTempDir('apollo-log-'), 'logcat.txt'));
  host.hooks.push((c) => {
    const line = c.args.join(' ');
    if (line.includes('ls -lad a.txt')) return { code: 0, stdout: '-rw-rw---- 1 u0_a1 u0_a1 2 2024-05-01 12:02 a.txt\n', stderr: '' };
    return undefined;
  });
  const read = driver.readAppData('com.example.app', 'a.txt', { maxBytes: 2 });
  const reading = () => host.spawned.find((c) => c.args.includes('exec-out'));
  for (let i = 0; i < 2_000 && !reading(); i++) await new Promise((r) => setTimeout(r, 5));
  reading()!.stdout.write('ok');
  await read;
  const started = host.spawned.filter((c) => c.file === '/sdk/adb');
  assert.deepEqual(started.map((c) => c.args.find((a) => a === 'shell' || a === 'logcat' || a === 'exec-out')), ['shell', 'logcat', 'exec-out']);
  for (const child of started) assert.equal(child.env, env);
  await driver.stopLogCapture();
  await driver.dispose();
});

/** The scrcpy a recording starts, with `env` as apollo-run's environment. */
async function scrcpy(env: NodeJS.ProcessEnv): Promise<{ args: readonly string[]; env: NodeJS.ProcessEnv | undefined }> {
  const host = new FakeHost();
  const { driver } = makeAndroid({ host, adb: adbFor(host, env) });
  await driver.start();
  try {
    const video = join(testTempDir('apollo-rec-'), 'v.mp4');
    await driver.startRecording(video);
    writeFileSync(video, 'video');
    await driver.stopRecording();
    const child = host.spawned.find((c) => c.file === 'scrcpy')!;
    return { args: child.args, env: child.env };
  } finally {
    await driver.dispose();
  }
}

test('android recording: scrcpy runs the adb apollo-run runs, and is asked for no tunnel elsewhere', async () => {
  for (const env of [{ PATH: '/bin' }, { ADB_SERVER_HOST: '192.0.2.2' }, { ADB_SERVER_SOCKET: 'tcp:10.0.0.9:5037' }]) {
    const started = await scrcpy(env);
    assert.equal(started.env?.['ADB'], '/sdk/adb');
    assert.deepEqual(started.args.filter((a) => a.startsWith('--tunnel')), []);
  }
});

/** The error of a recording whose scrcpy does `ends`, or undefined when both calls resolve. */
async function failure(env: NodeJS.ProcessEnv, ends: 'not installed' | 'at once' | 'later' | 'nothing written' | 'video'): Promise<string | undefined> {
  const host = new FakeHost();
  const { driver } = makeAndroid({ host, adb: adbFor(host, env) });
  await driver.start();
  try {
    const video = join(testTempDir('apollo-rec-'), 'v.mp4');
    const child = () => host.spawned.find((c) => c.file === 'scrcpy')!;
    const starting = driver.startRecording(video);
    if (ends === 'at once') setTimeout(() => { child().stderr.write('ERROR: Server connection failed\n'); child().exit(1); }, 20);
    if (ends === 'not installed') setTimeout(() => { Object.assign(child(), { spawnError: () => new Error('spawn scrcpy ENOENT') }); child().exit(-1); }, 20);
    await starting;
    if (ends === 'later') child().exit(1);
    if (ends === 'video') writeFileSync(video, 'video');
    await driver.stopRecording();
    return undefined;
  } catch (e) {
    return (e as Error).message;
  } finally {
    await driver.dispose();
  }
}

test('android recording: a failure behind a server on another computer says why no video can come back', async () => {
  const remote = { ADB_SERVER_HOST: '192.0.2.2' };
  const why = /adb's server counts as on another computer \(192\.0\.2\.2\).*Run apollo-run on that computer/;
  const atOnce = await failure(remote, 'at once');
  assert.match(atOnce!, /exited during startup.*Server connection failed/);
  assert.match(atOnce!, why);
  const later = await failure(remote, 'later');
  assert.match(later!, /^stopRecording failed: scrcpy recording did not stop cleanly/);
  assert.match(later!, why);
  // Stopped before scrcpy gave up: it exits 0 and has written nothing.
  const early = await failure(remote, 'nothing written');
  assert.match(early!, /^stopRecording failed: scrcpy recording wrote no video/);
  assert.match(early!, why);
  assert.equal(await failure(remote, 'video'), undefined);
  // A recorder that never ran has nothing to do with the server.
  assert.match((await failure(remote, 'not installed'))!, /spawn scrcpy ENOENT$/);
  // record_screen appends its own clause after a `;`.
  for (const message of [atOnce, later, early]) assert.doesNotMatch(message!, /\.$/);
  // On this computer, nothing changes.
  assert.doesNotMatch((await failure({}, 'later'))!, /another computer/);
  assert.equal(await failure({}, 'nothing written'), undefined);
});

const HERE = ['localhost', 'LOCALHOST', 'localhost.', '127.0.0.1', '127.1', '127.0.0.2', '127.255.255.254', '2130706433', '0x7f.0.0.1', '::1', '[::1]', '0:0:0:0:0:0:0:1', '0.0.0.0'];
const ELSEWHERE = ['192.0.2.2', 'build.example', 'localhost.example.com', '127.example.com', '127.0.0.1.nip.io', '128.0.0.1', '10.127.0.1', '::2', 'fd00::2', '[fd00::2]', 'localhost:5037', '127.0.0.1/x', 'x@127.0.0.1', 'localhost#x'];

/** `name` as a socket names it: an IPv6 address in brackets. */
const socketFor = (name: string): string => `tcp:${name.includes(':') && !name.startsWith('[') ? `[${name}]` : name}:5037`;

test('every way of writing this computer counts as this computer, however adb is told it', () => {
  const host = new FakeHost();
  const make = (env: NodeJS.ProcessEnv, serverHost?: string): Adb => new Adb({ adbPath: 'adb', run: host.run, env, ...(serverHost ? { serverHost } : {}) });
  for (const name of HERE) {
    const told = [make({ ANDROID_ADB_SERVER_ADDRESS: name }), make({ ADB_SERVER_HOST: name }), make({}, name), make({ ADB_SERVER_SOCKET: socketFor(name) })];
    assert.deepEqual(told.map((a) => a.remoteServer), [false, false, false, false], name);
    assert.deepEqual(told.map((a) => a.remoteHost), [undefined, undefined, undefined, undefined], name);
  }
  for (const name of ELSEWHERE) {
    assert.equal(make({ ANDROID_ADB_SERVER_ADDRESS: name }).remoteServer, true, name);
    assert.equal(make({}, name).remoteServer, true, name);
  }
  assert.equal(make({ ADB_SERVER_SOCKET: 'tcp:build.example:5037' }).remoteServer, true);
  assert.equal(make({ ADB_SERVER_SOCKET: 'tcp:[fd00::2]:5037' }).remoteServer, true);
  // Where no computer is named, the socket is, so that it is never "()".
  for (const socket of ['tcp:[]:5037', 'vsock:2:5037']) assert.equal(make({ ADB_SERVER_SOCKET: socket }).remoteHost, socket);
});

test('android: a server named 127.1 is used as a local one', () => {
  const host = new FakeHost();
  const { driver } = makeAndroid({ host, adb: adbFor(host, { ANDROID_ADB_SERVER_ADDRESS: '127.1' }) });
  assert.notEqual(driver.remoteAdbServer, true);
  assert.equal(typeof driver.forwardToDevice, 'function');
});

test('a server on a socket file is on this computer', () => {
  const host = new FakeHost();
  for (const socket of ['localfilesystem:/tmp/adb.sock', 'local:/tmp/adb.sock', 'localabstract:adb', 'localreserved:adb']) {
    const adb = adbFor(host, { ADB_SERVER_SOCKET: socket });
    assert.equal(adb.remoteServer, false, socket);
    const { driver } = makeAndroid({ host, adb });
    assert.notEqual(driver.remoteAdbServer, true, socket);
    assert.equal(typeof driver.forwardToDevice, 'function', socket);
  }
  // vsock reaches another machine, and a socket of no known shape is not taken for this one.
  for (const socket of ['vsock:2:5037', 'something:else', 'tcp:[]:5037']) assert.equal(adbFor(host, { ADB_SERVER_SOCKET: socket }).remoteServer, true, socket);
});

test('android: devices of a server on another computer say which computer', async () => {
  const host = new FakeHost();
  host.hooks.push((c) => (c.args.includes('devices') ? { code: 0, stdout: 'List of devices attached\nemulator-5554\tdevice\nR58M\tunauthorized\n', stderr: '' } : undefined));
  const far = await discoverAndroid(adbFor(host, { ANDROID_ADB_SERVER_ADDRESS: '192.0.2.2' }));
  assert.deepEqual(far.map((d) => d.remoteAdbHost), ['192.0.2.2', '192.0.2.2']);
  for (const env of [{}, { ADB_SERVER_SOCKET: 'localfilesystem:/tmp/adb.sock' }]) {
    assert.ok((await discoverAndroid(adbFor(host, env))).every((d) => !('remoteAdbHost' in d)), JSON.stringify(env));
  }
});

test('android: an adb command that timed out says so', async () => {
  const host = new FakeHost();
  host.hooks.push(() => ({ code: -1, stdout: '', stderr: '', timedOut: true }));
  const adb = adbFor(host, { ANDROID_ADB_SERVER_ADDRESS: '192.0.2.1' });
  await assert.rejects(adb.devices({ timeoutMs: 10_000 }), /adb devices -l failed \(-1\): timed out after 10 s/);
  await assert.rejects(adb.shellChecked('emulator-5554', ['getprop', 'ro.x']), /adb shell getprop ro\.x failed \(-1\): timed out after 60 s/);
  await assert.rejects(adb.install('emulator-5554', '/tmp/a.apk'), /adb install \/tmp\/a\.apk failed: timed out after 180 s/);
});

/** A test's message as its progress line and summary.md show it. */
const cut = (message: string): string => `not run: no device: ${message}`.slice(0, 199);

test('android: a driver that does not answer behind a tunneled adb server says why', async () => {
  // A tunneled server counts as local. It lists the forward, yet nothing listens on that port here.
  const failing = async (env: NodeJS.ProcessEnv, listening: boolean, lost = false): Promise<string> => {
    const host = new FakeHost();
    const ports = new PortAllocator({ start: 50_000, end: 50_010, isBindable: async () => true, isListening: async () => listening });
    const { driver, rpc } = makeAndroid({ host, adb: adbFor(host, env), ports, readinessTimeoutMs: 100 });
    let asked = false;
    // A server that was restarted meanwhile no longer lists the forward.
    host.hooks.push((c) => (lost && asked && c.args.includes('--list') ? { code: 0, stdout: '', stderr: '' } : undefined));
    rpc.on('getHierarchy', () => { asked = true; throw Object.assign(new Error('connect ECONNREFUSED'), { code: 14 }); });
    const error = await driver.start().then(() => assert.fail('it started'), (e: Error & { reason?: string }) => e);
    assert.equal(error.reason, 'grpc_unreachable');
    await driver.dispose();
    return error.message;
  };
  for (const env of [{}, { ADB_SERVER_SOCKET: 'tcp:localhost:5038' }, { ADB_SERVER_SOCKET: 'localfilesystem:/tmp/adb.sock' }]) {
    const tunneled = await failing(env, false);
    assert.match(tunneled, /tunnel: run apollo-run where the adb server runs\..*lists the forward of port \d+.*nothing listens.*ECONNREFUSED/s);
    assert.match(cut(tunneled), /tunnel: run apollo-run where the adb server runs/);
    assert.doesNotMatch(await failing(env, true), /tunnel/);
    assert.doesNotMatch(await failing(env, false, true), /tunnel/);
  }
});

test('the port allocator sees what listens on this computer', async () => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const ports = new PortAllocator();
  assert.equal(await ports.isListening(port), true);
  await new Promise((resolve) => server.close(resolve));
  assert.equal(await ports.isListening(port), false);
});

test('this computer\'s own host name and addresses count as this computer', () => {
  const host = new FakeHost();
  const make = (env: NodeJS.ProcessEnv): Adb => new Adb({ adbPath: 'adb', run: host.run, env });
  // A link-local address cannot be connected to without its zone.
  const own = Object.values(networkInterfaces()).flatMap((list) => list ?? []).map((a) => a.address).filter((a) => !a.startsWith('fe80'));
  for (const name of [hostname(), hostname().toUpperCase(), `${hostname()}.`, ...own]) {
    for (const env of [{ ADB_SERVER_HOST: name }, { ANDROID_ADB_SERVER_ADDRESS: name }, { ADB_SERVER_SOCKET: socketFor(name) }]) {
      assert.equal(make(env).remoteServer, false, JSON.stringify(env));
      assert.equal(make(env).remoteHost, undefined, JSON.stringify(env));
    }
  }
  // Another computer stays one, also under a name made from ours: WSL reaches Windows as <name>.local.
  const short = hostname().replace(/\.local\.?$/, '');
  const near = [`x${hostname()}`, `${hostname()}.example.com`, ...(short === hostname() ? [`${hostname()}.local`] : [])];
  for (const name of near) assert.equal(make({ ADB_SERVER_HOST: name }).remoteServer, true, name);
});
