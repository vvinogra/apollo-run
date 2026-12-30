// A listing told to the user finds out whether a local adb server opens its forwards elsewhere.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { Adb } from '../android/adb.js';
import { forwardsElsewhere } from '../android/tunnel.js';
import type { Runner } from '../core/process.js';
import { createDevicePool } from '../default-pool.js';
import { discoverAndroid } from '../discovery.js';
import { preferNear, shownDevice } from '../pool.js';
import { testTempDir } from './helpers.js';

/** A port of this computer that refuses a connection. */
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

interface Forward { serial: string; local: string; remote: string }

/**
 * An adb with one ready emulator. Its server is tunneled (it lists a forward, and nothing listens
 * here) unless `local`, when a forward really listens on this computer until it is removed.
 */
function fakeAdb(opts: { local?: boolean; devices?: string; forwards?: Forward[]; hook?: (args: string[]) => { code: number; stdout?: string } | undefined } = {}) {
  const forwards: Forward[] = [...(opts.forwards ?? [])];
  const calls: string[] = [];
  const servers = new Map<string, Server>();
  const run: Runner = async (_file, argv) => {
    const args = [...argv];
    let serial = '';
    while (args[0] === '-H' || args[0] === '-P' || args[0] === '-s') {
      const [flag, value] = args.splice(0, 2);
      if (flag === '-s') serial = value!;
    }
    calls.push(args.join(' '));
    const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
    const hooked = opts.hook?.(args);
    if (hooked) return { stdout: '', stderr: '', ...hooked };
    if (args[0] === 'devices') return ok(`List of devices attached\n${opts.devices ?? 'emulator-5554\tdevice model:Pixel'}\n\n`);
    if (args[0] === 'shell') return ok(args.join(' ').includes('sys.boot_completed') ? '1\n' : args.join(' ').includes('version.release') ? '14\n' : '\n');
    if (args[0] !== 'forward') return ok();
    if (args[1] === '--list') return ok(forwards.map((f) => `${f.serial} ${f.local} ${f.remote}\n`).join(''));
    if (args[1] === '--remove') {
      const at = forwards.findIndex((f) => f.local === args[2]);
      if (at >= 0) forwards.splice(at, 1);
      servers.get(args[2]!)?.close();
      servers.delete(args[2]!);
      return ok();
    }
    let port: number;
    if (opts.local) {
      const server = createServer((socket) => socket.destroy());
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      port = (server.address() as AddressInfo).port;
      servers.set(`tcp:${port}`, server);
    } else {
      port = await closedPort();
    }
    forwards.push({ serial, local: `tcp:${port}`, remote: args[2]! });
    return ok(`${port}\n`);
  };
  const adb = (env: NodeJS.ProcessEnv = {}): Adb => new Adb({ adbPath: 'adb', run, env });
  return { run, adb, forwards, calls, servers };
}

const probes = (calls: string[]): string[] => calls.filter((c) => c.startsWith('forward tcp:0 '));

test('tunneled adb server: a listing that asks marks its devices, and tells them as needs_action', async () => {
  const fake = fakeAdb();
  const [d] = await discoverAndroid(fake.adb(), undefined, { checkTunnel: true });
  assert.equal(d!.adbTunneled, true);
  assert.equal(d!.state, 'ready', 'the pool still sees it as it is');
  const shown = shownDevice(d!);
  assert.equal(shown.state, 'needs_action');
  assert.match(shown.stateReason ?? '', /tunnel.*cannot drive or record.*`adb forward`.*Run apollo-run there/s);
  assert.equal(probes(fake.calls).length, 1);
  assert.match(probes(fake.calls)[0]!, new RegExp(`^forward tcp:0 localabstract:apollo-probe-${process.pid}-[0-9a-f]+$`));
  assert.deepEqual(fake.forwards, [], 'the forward is removed');
});

test('a server on this computer is never taken for a tunneled one, and the forward is removed', async () => {
  const fake = fakeAdb({ local: true });
  // With the real probe, against a port that really listens.
  for (const env of [{}, { ADB_SERVER_SOCKET: 'tcp:localhost:5038' }, { ADB_SERVER_SOCKET: 'localfilesystem:/tmp/adb.sock' }, { ANDROID_ADB_SERVER_ADDRESS: '127.0.0.1' }]) {
    const [d] = await discoverAndroid(fake.adb(env), undefined, { checkTunnel: true });
    assert.equal(d!.adbTunneled, undefined, JSON.stringify(env));
    assert.equal(shownDevice(d!).state, 'ready');
  }
  assert.equal(probes(fake.calls).length, 4);
  assert.deepEqual(fake.forwards, []);
  assert.equal(fake.servers.size, 0);
});

test('the tunnel check says no in every doubt', async () => {
  const cases: [string, Parameters<typeof fakeAdb>[0], ((port: number) => Promise<boolean>)?][] = [
    ['adb refuses the forward', { hook: (a) => (a[1] === 'tcp:0' ? { code: 1 } : undefined) }],
    // A server restarted meanwhile, or `adb forward --remove-all`, lists it no longer.
    ['the server no longer lists the forward', { hook: (a) => (a[1] === '--list' ? { code: 0, stdout: '' } : undefined) }],
    ['the list cannot be read', { hook: (a) => (a[1] === '--list' ? { code: 1 } : undefined) }],
    ['a port that answers', {}, async () => true],
  ];
  for (const [why, opts, isListening] of cases) {
    const fake = fakeAdb(opts);
    assert.equal(await forwardsElsewhere(fake.adb(), 'emulator-5554', isListening ? { isListening } : {}), false, why);
    if (opts?.hook === undefined) assert.deepEqual(fake.forwards, [], why);
    else if (why !== 'adb refuses the forward') assert.ok(fake.calls.some((c) => c.startsWith('forward --remove tcp:')), `${why}: removed by the port adb printed`);
  }
});

test('a forward whose port adb did not print is found by its name and removed', async () => {
  const fake = fakeAdb();
  const adb = new Adb({ adbPath: 'adb', env: {}, run: async (file, args, opts) => {
    const r = await fake.run(file, args, opts);
    return args.includes('tcp:0') ? { ...r, stdout: 'garbled\n' } : r;
  } });
  assert.equal(await forwardsElsewhere(adb, 'emulator-5554'), false);
  assert.deepEqual(fake.forwards, []);
});

test('a check removes what a killed process left, and no other forward', async () => {
  const gone = spawnSync(process.execPath, ['-e', '']).pid!;
  const left = (remote: string, port: number): Forward => ({ serial: 'emulator-5554', local: `tcp:${port}`, remote });
  const others = [left(`localabstract:apollo-probe-${process.ppid}-0a1b2c3d`, 40_001), left('tcp:8000', 40_002), left('localabstract:scrcpy', 40_003)];
  const fake = fakeAdb({ local: true, forwards: [left(`localabstract:apollo-probe-${gone}-0a1b2c3d`, 40_000), ...others] });
  await discoverAndroid(fake.adb(), undefined, { checkTunnel: true });
  assert.deepEqual(fake.forwards, others);
});

test('a check removes its own process\'s forward that was made too late, not one still under way', async () => {
  const late: Forward = { serial: 'emulator-5554', local: 'tcp:40004', remote: `localabstract:apollo-probe-${process.pid}-0a1b2c3d` };
  const fake = fakeAdb({ local: true, forwards: [late] });
  let release = (): void => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  // The first check stays under way while the second one runs, and finds its forward still there.
  const first = forwardsElsewhere(fake.adb(), 'emulator-5554', { isListening: async () => (await held, true) });
  try {
    while (fake.forwards.length < 2) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(await forwardsElsewhere(fake.adb(), 'emulator-5554'), false);
    assert.equal(fake.forwards.length, 1, 'the late one is gone, the one under way is not');
    assert.notEqual(fake.forwards[0]!.local, late.local);
  } finally {
    release(); // else a failure here leaves the first check, and the test file, waiting
  }
  assert.equal(await first, false);
  assert.deepEqual(fake.forwards, []);
});

test('the tunnel check runs only when asked, on a ready device of a server that counts as local', async () => {
  const unasked = fakeAdb();
  await discoverAndroid(unasked.adb());
  const remote = fakeAdb();
  const [far] = await discoverAndroid(remote.adb({ ADB_SERVER_HOST: '192.0.2.2' }), undefined, { checkTunnel: true });
  assert.equal(far!.adbTunneled, undefined);
  const notReady = fakeAdb({ devices: 'emulator-5554\toffline\nR58M\tunauthorized' });
  await discoverAndroid(notReady.adb(), undefined, { checkTunnel: true });
  for (const fake of [unasked, remote, notReady]) assert.deepEqual(fake.calls.filter((c) => c.startsWith('forward')), []);
});

test('the pool lists with the tunnel check only when asked', async () => {
  const fake = fakeAdb();
  const pool = createDevicePool({ adb: fake.adb(), platform: 'android', lockDir: testTempDir('apollo-tunnel-locks-') });
  assert.equal((await pool.list())[0]!.adbTunneled, undefined);
  assert.equal(probes(fake.calls).length, 0);
  assert.equal((await pool.list(undefined, { checkTunnel: true }))[0]!.adbTunneled, true);
  assert.deepEqual(fake.forwards, []);
});

test('a listing that is cancelled meanwhile still removes its forward', async () => {
  const stop = new AbortController();
  const fake = fakeAdb({ hook: (a) => {
    if (a[0] !== 'shell') return undefined;
    stop.abort(new Error('stop'));
    return { code: 1 };
  } });
  await assert.rejects(discoverAndroid(fake.adb(), stop.signal, { checkTunnel: true }));
  assert.deepEqual(fake.forwards, []);
});

test('preferNear: a device behind a remote server only when there is no other', () => {
  const near: { id: string; remoteAdbHost?: string } = { id: 'a' };
  const far = { id: 'b', remoteAdbHost: '192.0.2.2' };
  assert.deepEqual(preferNear([far, near]), [near]);
  assert.deepEqual(preferNear([far]), [far]);
  assert.deepEqual(preferNear([]), []);
});
