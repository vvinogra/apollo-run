// Every adb apollo-run runs, or has run for it, is the same binary and asks the same server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { delimiter, join, relative } from 'node:path';
import { Adb, resolveAdbPath } from '../android/adb.js';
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

test('a program that runs adb itself is told the adb apollo-run runs', () => {
  const host = new FakeHost();
  const childEnv = new Adb({ adbPath: '/sdk/platform-tools/adb', run: host.run, env: { PATH: '/bin', ADB: '/old/adb' } }).childEnv();
  assert.deepEqual(childEnv, { PATH: '/bin', ADB: '/sdk/platform-tools/adb' });
});

test('every adb command gets the environment the server was judged by', async () => {
  const host = new FakeHost();
  const env = { ANDROID_ADB_SERVER_ADDRESS: '10.0.0.2' };
  await new Adb({ adbPath: 'adb', run: host.run, env }).forceStop('R58M', 'com.example.app');
  assert.equal(host.calls[0]!.opts?.env, env);
});

test('the other computer adb\'s server is on is named where adb goes by it', () => {
  const host = new FakeHost();
  const where = (env: NodeJS.ProcessEnv): string | undefined => new Adb({ adbPath: 'adb', run: host.run, env }).remoteHost;
  assert.equal(where({}), undefined);
  assert.equal(where({ ADB_SERVER_HOST: '10.0.0.2' }), '10.0.0.2');
  assert.equal(where({ ADB_SERVER_HOST: '127.0.0.1' }), undefined);
  assert.equal(where({ ANDROID_ADB_SERVER_ADDRESS: 'build.example' }), 'build.example');
  assert.equal(where({ ADB_SERVER_SOCKET: 'tcp:build.example:5037' }), 'build.example');
  assert.equal(where({ ADB_SERVER_SOCKET: 'tcp:[fd00::2]:5037' }), 'fd00::2');
  assert.equal(where({ ADB_SERVER_SOCKET: 'tcp:localhost:5037' }), undefined);
  assert.equal(where({ ADB_SERVER_SOCKET: 'tcp:5037' }), undefined);
  // No computer is named by this one; it still counts as remote (see remoteServer).
  assert.equal(where({ ADB_SERVER_SOCKET: 'localfilesystem:/tmp/adb.sock' }), undefined);
});

const adbFor = (host: FakeHost, env: NodeJS.ProcessEnv): Adb => new Adb({ adbPath: '/sdk/adb', run: host.run, env });

test('android: a driver that does not answer behind a server on another computer says why', async () => {
  const failing = async (env: NodeJS.ProcessEnv): Promise<{ message: string; reached: string | undefined }> => {
    const host = new FakeHost();
    const { driver, rpc } = makeAndroid({ host, adb: adbFor(host, env), readinessTimeoutMs: 100 });
    rpc.on('getHierarchy', () => { throw Object.assign(new Error('connect ECONNREFUSED'), { code: 14 }); });
    const error = await driver.start().then(() => assert.fail('it started'), (e: Error & { reason?: string }) => e);
    assert.equal(error.reason, 'grpc_unreachable');
    const reached = rpc.connected?.host;
    await driver.dispose();
    return { message: error.message, reached };
  };
  const remote = await failing({ ADB_SERVER_HOST: '10.0.0.2' });
  // Not refused up front, and not reached over the network: a tunnel or a name can make 127.0.0.1 right.
  assert.equal(remote.reached, '127.0.0.1');
  assert.match(remote.message, /ECONNREFUSED/);
  assert.match(remote.message, /adb's server is on another computer \(10\.0\.0\.2\).*`adb forward` opened the driver's port \(\d+\) there.*127\.0\.0\.1/);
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
  await new Promise((r) => setTimeout(r, 10));
  host.spawned.at(-1)!.stdout.write('ok');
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
    await driver.startRecording(join(testTempDir('apollo-rec-'), 'v.mp4'));
    await driver.stopRecording();
    const child = host.spawned.find((c) => c.file === 'scrcpy')!;
    return { args: child.args, env: child.env };
  } finally {
    await driver.dispose();
  }
}

test('android recording: scrcpy runs the adb apollo-run runs', async () => {
  const local = await scrcpy({ PATH: '/bin' });
  assert.equal(local.env?.['ADB'], '/sdk/adb');
  assert.deepEqual(local.args.filter((a) => a.startsWith('--tunnel')), []);
});

test('android recording: with adb\'s server on another computer, scrcpy tunnels to it by IPv4 address', async () => {
  const tunnel = async (env: NodeJS.ProcessEnv): Promise<string[]> => (await scrcpy(env)).args.filter((a) => a.startsWith('--tunnel'));
  assert.deepEqual(await tunnel({ ADB_SERVER_HOST: '10.0.0.2' }), ['--tunnel-host=10.0.0.2']);
  assert.deepEqual(await tunnel({ ADB_SERVER_SOCKET: 'tcp:10.0.0.9:5037' }), ['--tunnel-host=10.0.0.9']);
  // scrcpy takes no host names. This one is not in the list of names for this computer, and
  // resolves without a name server: 2130706433 is 127.0.0.1 written as one number.
  assert.deepEqual(await tunnel({ ADB_SERVER_HOST: '2130706433' }), ['--tunnel-host=127.0.0.1']);
});

test('android recording: a server scrcpy cannot reach fails the start and launches no recorder', async () => {
  const host = new FakeHost();
  const { driver } = makeAndroid({ host, adb: adbFor(host, { ADB_SERVER_HOST: 'fd00::2' }) });
  await driver.start();
  await assert.rejects(driver.startRecording(join(testTempDir('apollo-rec-'), 'v.mp4')), /scrcpy.*IPv4.*fd00::2/);
  assert.equal(host.spawned.some((c) => c.file === 'scrcpy'), false);
  await driver.dispose();
});
