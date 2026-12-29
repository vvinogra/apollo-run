import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import type { DeviceInfo, Driver } from '../types.js';
import { DeviceResetError } from '../types.js';
import { DeviceLock, LEASABLE_STATES, LocalDevicePool, PoolClosedError, leasable, processStartTime, removeIfContent, removeIfOwned, usableDevices } from '../pool.js';
// Every lock dir comes from testTempDir: several tests leave lock files behind on
// purpose (owned by a fake "other process", or by a child that was killed), so
// the dirs are removed after the file rather than relying on release().
import { testTempDir } from './helpers.js';

const devices: DeviceInfo[] = [
  { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'a', osVersion: '14', state: 'ready' },
  { id: 'emulator-5556', platform: 'android', kind: 'emulator', name: 'b', osVersion: '14', state: 'ready' },
  { id: 'SIM-1', platform: 'ios', kind: 'simulator', name: 'c', osVersion: '17', state: 'ready' },
];

function fakeDriver(device: DeviceInfo, log: string[]): Driver {
  return {
    device,
    observe: async () => { throw new Error('unused'); },
    waitForStable: async () => { throw new Error('unused'); },
    perform: async () => undefined,
    startRecording: async () => undefined,
    stopRecording: async () => undefined,
    dispose: async () => { log.push(`dispose ${device.id}`); },
  };
}

function makePool(lockDir = testTempDir('apollo-locks-')) {
  const log: string[] = [];
  const pool = new LocalDevicePool({
    lockDir, pollMs: 10,
    discover: async () => devices,
    createDriver: async (d) => fakeDriver(d, log),
  });
  return { pool, log, lockDir };
}

test('two shards ask for Android devices and two are free: each gets a different device', async () => {
  const { pool } = makePool();
  const [a, b] = await Promise.all([pool.acquire({ platform: 'android' }), pool.acquire({ platform: 'android' })]);
  assert.notEqual(a.device.id, b.device.id);
  assert.deepEqual(new Set(pool.leased()), new Set(['emulator-5554', 'emulator-5556']));
  await pool.release(a);
  await pool.release(b);
  assert.deepEqual(pool.leased(), []);
});

test('two runner processes (two pools sharing the lock dir) never share a device', async () => {
  const lockDir = testTempDir('apollo-locks-');
  const p1 = makePool(lockDir).pool;
  const p2 = makePool(lockDir).pool;
  const a = await p1.acquire({ platform: 'android' });
  const b = await p2.acquire({ platform: 'android' });
  assert.notEqual(a.device.id, b.device.id);
  await p1.release(a);
  await p2.release(b);
});

test('a third shard waits until a device is released', async () => {
  const { pool } = makePool();
  const a = await pool.acquire({ platform: 'android' });
  const b = await pool.acquire({ platform: 'android' });
  let got: Driver | undefined;
  const third = pool.acquire({ platform: 'android' }).then((d) => { got = d; return d; });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(got, undefined, 'still waiting');
  await pool.release(a);
  const c = await third;
  assert.equal(c.device.id, a.device.id);
  await pool.release(b);
  await pool.release(c);
});

test('lease is released when the test throws, and waiting can be aborted', async () => {
  const { pool, log } = makePool();
  await assert.rejects(pool.withDevice({ id: 'SIM-1' }, async () => { throw new Error('test failed'); }), /test failed/);
  assert.deepEqual(log, ['dispose SIM-1']);
  assert.deepEqual(pool.leased(), []);
  const held = await pool.acquire({ id: 'SIM-1' });
  const ac = new AbortController();
  const waiting = pool.acquire({ id: 'SIM-1' }, ac.signal);
  setTimeout(() => ac.abort(new Error('run cancelled')), 20);
  await assert.rejects(waiting, /run cancelled/);
  await pool.release(held);
  await assert.rejects(pool.acquire({ id: 'nope' }), /not found/);
});

test('driver creation failure releases the lease', async () => {
  const lockDir = testTempDir('apollo-locks-');
  let fail = true;
  const pool = new LocalDevicePool({
    lockDir, pollMs: 10, discover: async () => devices,
    createDriver: async (d) => { if (fail) throw new Error('driver not ready'); return fakeDriver(d, []); },
  });
  await assert.rejects(pool.acquire({ id: 'emulator-5554' }), /driver not ready/);
  assert.deepEqual(pool.leased(), []);
  fail = false;
  const d = await pool.acquire({ id: 'emulator-5554' });
  await pool.release(d);
});

test('startSignal bounds the creation of the driver instead of the signal of the wait', async () => {
  const lockDir = testTempDir('apollo-locks-');
  const waiting = new AbortController();
  let created: AbortSignal | undefined;
  let whileCreating = (): void => waiting.abort(new Error('waited too long'));
  const pool = new LocalDevicePool({
    lockDir, pollMs: 10,
    discover: async () => devices,
    createDriver: async (d, signal) => { created = signal; whileCreating(); signal!.throwIfAborted(); return fakeDriver(d, []); },
  });
  const held: string[] = [];
  const starting = new AbortController();
  const startSignal = (d: DeviceInfo): AbortSignal => { held.push(d.id); return starting.signal; };
  const driver = await pool.acquire({ id: 'SIM-1' }, waiting.signal, { startSignal });
  assert.deepEqual(held, ['SIM-1']);
  assert.equal(created!.aborted, false, 'the wait was over when the device was held');
  await pool.release(driver);
  whileCreating = () => starting.abort(new Error('the driver took too long'));
  await assert.rejects(pool.acquire({ id: 'SIM-1' }, new AbortController().signal, { startSignal }), /the driver took too long/);
  assert.deepEqual(pool.leased(), []);
  assert.ok(new DeviceLock('SIM-1', lockDir).tryAcquire(), 'the lock is released');
});

test('lock files: live owner blocks, dead owner is taken over, release only removes our own lock', () => {
  const lockDir = testTempDir('apollo-locks-');
  const l1 = new DeviceLock('emulator-5554', lockDir);
  assert.ok(l1.tryAcquire());
  const l2 = new DeviceLock('emulator-5554', lockDir);
  assert.equal(l2.tryAcquire(), false);
  l2.release(); // not ours: must not delete
  assert.ok(existsSync(l1.path));
  l1.release();
  assert.ok(!existsSync(l1.path));

  // Stale lock left by a crashed process on this host.
  writeFileSync(l1.path, JSON.stringify({ pid: 2 ** 22 + 12345, host: hostname(), token: 'old' }));
  assert.ok(l2.tryAcquire(), 'stale lock taken over');
  l2.release();

  // Lock owned by a live process (our parent).
  writeFileSync(l1.path, JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other' }));
  assert.equal(new DeviceLock('emulator-5554', lockDir).tryAcquire(), false);
});

const POOL_URL = new URL('../pool.js', import.meta.url).href;

/** Run `code` in a fresh node process (ESM); resolves to trimmed stdout. */
function runChild(code: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code, ...args], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (d: Buffer) => { out += d.toString(); });
    child.on('error', reject);
    child.on('close', () => resolve(out.trim()));
  });
}

test('cross-process stale-lock takeover race: at most one process ever holds the device', { timeout: 60_000 }, async () => {
  // Reviewer's lockrace: 12 processes see the same stale lock at the same moment.
  const code = `
    import { DeviceLock } from ${JSON.stringify(POOL_URL)};
    const [dir, startAt] = process.argv.slice(1);
    while (Date.now() < Number(startAt)) {}
    const ok = new DeviceLock('emulator-5554', dir).tryAcquire();
    console.log(ok ? 'GOT' : 'no');
    await new Promise((r) => setTimeout(r, 1500));`;
  for (let trial = 0; trial < 4; trial++) {
    const dir = testTempDir('apollo-lockrace-');
    writeFileSync(join(dir, 'emulator-5554.lock'), JSON.stringify({ pid: 2 ** 22 + 4242, host: hostname(), token: 'stale' }));
    const startAt = String(Date.now() + 800);
    const outs = await Promise.all(Array.from({ length: 12 }, () => runChild(code, [dir, startAt])));
    const winners = outs.filter((o) => o === 'GOT').length;
    assert.equal(winners, 1, `trial ${trial}: ${winners} processes held the lock`);
  }
});

test('a crash before the lock content is written cannot leave an empty lock forever', () => {
  const lockDir = testTempDir('apollo-locks-');
  const lock = new DeviceLock('emulator-5554', lockDir, { unreadableStaleMs: 5_000 });
  // What the old openSync('wx') + crash left behind: an empty lock file.
  writeFileSync(lock.path, '');
  assert.equal(lock.tryAcquire(), false, 'a fresh empty lock may still be mid-write');
  const old = new Date(Date.now() - 10_000);
  utimesSync(lock.path, old, old);
  assert.ok(lock.tryAcquire(), 'an empty lock older than 5 s is stale');
  // Written atomically: the lock is never visible without its owner.
  const owner = JSON.parse(readFileSync(lock.path, 'utf8')) as { pid: number; token: string };
  assert.equal(owner.pid, process.pid);
  assert.deepEqual(readdirSync(lockDir), ['emulator-5554.lock'], 'no temp or guard files left');
  lock.release();
});

test('a lock whose pid was reused by another process is stale (start time or heartbeat)', () => {
  const lockDir = testTempDir('apollo-locks-');
  const lock = new DeviceLock('emulator-5554', lockDir, { staleAfterMs: 1_000 });
  // Our parent is alive but did not take this lock: its start time differs, or its heartbeat is old.
  writeFileSync(lock.path, JSON.stringify({ pid: process.ppid, host: hostname(), token: 'reused', startTime: 'not-the-real-start', heartbeatMs: 100 }));
  if (processStartTime(process.ppid) !== undefined) {
    assert.ok(lock.tryAcquire(), 'start time mismatch: pid reused');
    lock.release();
    writeFileSync(lock.path, JSON.stringify({ pid: process.ppid, host: hostname(), token: 'reused', heartbeatMs: 100 }));
  }
  assert.equal(new DeviceLock('emulator-5554', lockDir, { staleAfterMs: 1_000 }).tryAcquire(), false, 'fresh heartbeat: still held');
  const old = new Date(Date.now() - 5_000);
  utimesSync(lock.path, old, old);
  assert.ok(lock.tryAcquire(), 'heartbeat older than staleAfterMs: pid reused');
  lock.release();
});

test('held locks are released when the process exits (Ctrl-C ends in process.exit)', async () => {
  const dir = testTempDir('apollo-lockexit-');
  const code = `
    import { DeviceLock } from ${JSON.stringify(POOL_URL)};
    const l = new DeviceLock('emulator-5554', process.argv[1]);
    console.log(l.tryAcquire() ? 'GOT' : 'no');
    process.on('SIGINT', () => process.exit(130));
    process.kill(process.pid, 'SIGINT');
    await new Promise((r) => setTimeout(r, 5000));`;
  assert.equal(await runChild(code, [dir]), 'GOT');
  assert.deepEqual(readdirSync(dir), [], 'lock removed on exit');
});

function poolWith(list: DeviceInfo[], extra: Partial<ConstructorParameters<typeof LocalDevicePool>[0]> = {}) {
  return new LocalDevicePool({
    lockDir: testTempDir('apollo-locks-'), pollMs: 10,
    discover: async () => list, createDriver: async (d) => fakeDriver(d, []), ...extra,
  });
}

test('acquire fails at once, with the reason, when matching devices exist but none can become usable', async () => {
  const started = Date.now();
  await assert.rejects(poolWith([{ id: 'sim-1', platform: 'ios', kind: 'simulator', name: 'x', osVersion: '18', state: 'shutdown' }]).acquire({ platform: 'ios' }), /sim-1 is shut down/);
  await assert.rejects(poolWith([{ id: 'R58M', platform: 'android', kind: 'physical', name: 'x', osVersion: '14', state: 'unauthorized' }]).acquire({ platform: 'android' }), /R58M is unauthorized/);
  assert.ok(Date.now() - started < 500);
});

test('leasable: exactly the states acquire leases or waits for; any other fails it at once', async () => {
  const states: NonNullable<DeviceInfo['state']>[] = ['ready', 'offline', 'unauthorized', 'booting', 'shutdown', 'unsupported', 'needs_action'];
  const outcomes: Record<string, string> = {};
  for (const state of states) {
    const device: DeviceInfo = { id: 'dev-1', platform: 'ios', kind: 'simulator', name: 'x', osVersion: '18', state };
    const pool = poolWith([device], { notReadyTimeoutMs: 50 });
    const outcome = await pool.acquire({ platform: 'ios' }).then(
      async (d) => { await pool.release(d); return 'leased'; },
      (e: unknown) => (/no usable ios device/.test((e as Error).message) ? 'failed at once' : 'waited'),
    );
    outcomes[state] = outcome;
    assert.equal(leasable(device), outcome !== 'failed at once', `${state}: ${outcome}`);
  }
  // LEASABLE_STATES is ready plus the states acquire waits for, so the two cannot drift apart.
  assert.deepEqual([...LEASABLE_STATES].sort(), ['booting', 'offline', 'ready']);
  assert.deepEqual(states.filter((s) => outcomes[s] === 'waited').sort(), [...LEASABLE_STATES].filter((s) => s !== 'ready').sort());
  assert.equal(outcomes['ready'], 'leased');
  assert.equal(leasable({}), true, 'no state is ready');
});

test('usableDevices: a device the pool quarantined after a failed reset is not usable, however ready discovery lists it', async () => {
  const list: DeviceInfo[] = [
    { id: 'emu-X', platform: 'android', kind: 'emulator', name: 'x', osVersion: '14', state: 'ready' },
    { id: 'emu-Y', platform: 'android', kind: 'emulator', name: 'y', osVersion: '14', state: 'ready' },
    { id: 'sim-1', platform: 'ios', kind: 'simulator', name: 'z', osVersion: '18', state: 'shutdown' },
  ];
  const pool = poolWith(list, {
    createDriver: async (d) => ({ ...fakeDriver(d, []), dispose: async (o?: { reset?: boolean }) => { if (o?.reset) throw new DeviceResetError(d.id, 'adb: device offline'); } }),
  });
  assert.deepEqual(usableDevices(list, pool).map((d) => d.id), ['emu-X', 'emu-Y']);
  const x = await pool.acquire({ id: 'emu-X' });
  await assert.rejects(pool.release(x, { reset: true }), DeviceResetError);
  assert.deepEqual([...pool.quarantinedDevices().keys()], ['emu-X']);
  assert.deepEqual(usableDevices(list, pool).map((d) => d.id), ['emu-Y'], 'the quarantined device is not usable');
  await assert.rejects(pool.acquire({ id: 'emu-X' }), /reset of emu-X failed: not leased again/);
  // A pool that quarantines nothing (no quarantinedDevices): only the state counts.
  assert.deepEqual(usableDevices(list, {}).map((d) => d.id), ['emu-X', 'emu-Y']);
});

test('acquire waits for a booting device, but only up to notReadyTimeoutMs', async () => {
  const booting: DeviceInfo = { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'x', osVersion: '14', state: 'booting' };
  const list = [booting];
  const pool = poolWith(list, { notReadyTimeoutMs: 2_000 });
  setTimeout(() => { list[0] = { ...booting, state: 'ready' }; }, 50);
  const d = await pool.acquire({ platform: 'android' });
  assert.equal(d.device.id, 'emulator-5554');
  await pool.release(d);
  const stuck = poolWith([booting], { notReadyTimeoutMs: 100 });
  await assert.rejects(stuck.acquire({ platform: 'android' }), /did not|became ready within|still booting/);
});

test('a live owner with the same start time keeps the lock while stopped (SIGSTOP), however old its heartbeat', { skip: process.platform !== 'linux' }, async () => {
  const dir = testTempDir('apollo-lockstop-');
  const code = `
    import { DeviceLock } from ${JSON.stringify(POOL_URL)};
    const l = new DeviceLock('emulator-5554', process.argv[1], { heartbeatMs: 50 });
    console.log(l.tryAcquire() ? 'GOT' : 'no');
    setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code, dir], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    const first = await new Promise<string>((r) => child.stdout.once('data', (d: Buffer) => r(d.toString().trim())));
    assert.equal(first, 'GOT');
    const b = new DeviceLock('emulator-5554', dir, { staleAfterMs: 300 });
    assert.equal(b.tryAcquire(), false);
    process.kill(child.pid!, 'SIGSTOP');
    const old = new Date(Date.now() - 60_000);
    utimesSync(join(dir, 'emulator-5554.lock'), old, old); // missed heartbeats
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(b.tryAcquire(), false, 'stopped owner still holds the device');
  } finally {
    process.kill(child.pid!, 'SIGCONT');
    child.kill('SIGKILL');
  }
});

test('the holder notices a lost lock on its next heartbeat and aborts the lease', async () => {
  const lockDir = testTempDir('apollo-locks-');
  let lease: AbortSignal | undefined;
  const pool = new LocalDevicePool({
    lockDir, pollMs: 10, lock: { heartbeatMs: 20 },
    discover: async () => [devices[0]!],
    createDriver: async (d, _signal, l) => { lease = l.signal; return fakeDriver(d, []); },
  });
  const driver = await pool.acquire({ platform: 'android' });
  assert.equal(pool.leaseSignal(driver), lease);
  assert.equal(lease!.aborted, false);
  // Another runner took the lock over (e.g. after we missed heartbeats where start times are unknown).
  const path = join(lockDir, 'emulator-5554.lock');
  writeFileSync(path, JSON.stringify({ pid: process.ppid, host: hostname(), token: 'theirs' }));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(lease!.aborted, true);
  assert.equal((lease!.reason as Error).name, 'DeviceLockLostError');
  await pool.release(driver);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).token, 'theirs', 'release never deletes the new owner\'s lock');
});

test('a stale takeover guard is removed only if it is still the guard judged stale', () => {
  const lockDir = testTempDir('apollo-locks-');
  const lock = new DeviceLock('emulator-5554', lockDir, { takeoverStaleMs: 1_000 });
  writeFileSync(lock.path, JSON.stringify({ pid: process.ppid, host: hostname(), token: 'live' }));
  const guard = `${lock.path}.takeover`;
  writeFileSync(guard, JSON.stringify({ pid: 1, token: 'crashed' }));
  const old = new Date(Date.now() - 5_000);
  utimesSync(guard, old, old);
  assert.equal(lock.tryAcquire(), false);
  assert.ok(!existsSync(guard), 'a crashed guard is removed');

  // The primitives: what was judged stale (or ours) is removed; a guard that replaced it is kept.
  const fresh = JSON.stringify({ pid: 2, token: 'fresh' });
  writeFileSync(guard, fresh);
  removeIfContent(guard, JSON.stringify({ pid: 1, token: 'crashed' }));
  assert.equal(readFileSync(guard, 'utf8'), fresh, 'a newer guard is put back');
  removeIfOwned(guard, 'mine');
  assert.equal(readFileSync(guard, 'utf8'), fresh, 'someone else\'s guard is not ours to remove');
  removeIfOwned(guard, 'fresh');
  assert.ok(!existsSync(guard));
  assert.deepEqual(readdirSync(lockDir).filter((f) => f.endsWith('.rm')), [], 'no leftovers');
});

const android = devices.filter((d) => d.platform === 'android');

/** A pool whose waiters only wake on a release in this process (polling is effectively off). */
function gatedPool() {
  const lockDir = testTempDir('apollo-locks-');
  let calls = 0;
  let gate: Promise<void> | undefined;
  /** Per device id: createDriver waits for this before it returns. */
  const driverGates = new Map<string, Promise<void>>();
  const pool = new LocalDevicePool({
    lockDir, pollMs: 60_000,
    discover: async () => {
      calls++;
      if (gate) await gate;
      return devices;
    },
    createDriver: async (d) => {
      await driverGates.get(d.id);
      return fakeDriver(d, []);
    },
  });
  return { pool, lockDir, driverGates, calls: () => calls, setGate: (g: Promise<void> | undefined) => { gate = g; } };
}

/** Resolves to `p`'s value, or rejects if it takes longer than `ms`. */
function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} took over ${ms} ms`)), ms); });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

const tick = (ms = 20): Promise<void> => new Promise((r) => setTimeout(r, ms));

test('waiting acquires get released devices oldest first, and a releasing worker cannot jump the queue', async () => {
  const { pool } = gatedPool();
  const a = await pool.acquire({ platform: 'android' });
  const b = await pool.acquire({ platform: 'android' });
  const order: string[] = [];
  const w1 = pool.acquire({ platform: 'android' }).then((d) => { order.push('w1'); return d; });
  await tick();
  const w2 = pool.acquire({ platform: 'android' }).then((d) => { order.push('w2'); return d; });
  await tick();
  await pool.release(a);
  const d1 = await w1;
  assert.equal(d1.device.id, a.device.id);
  assert.deepEqual(order, ['w1']);
  // The worker that held b releases it and asks again at once: w2 was waiting first.
  await pool.release(b);
  const again = pool.acquire({ platform: 'android' }).then((d) => { order.push('again'); return d; });
  const d2 = await w2;
  assert.equal(d2.device.id, b.device.id);
  await tick();
  assert.deepEqual(order, ['w1', 'w2'], 'the new acquire still waits');
  await pool.release(d1);
  const d3 = await again;
  assert.deepEqual(order, ['w1', 'w2', 'again']);
  await pool.release(d2);
  await pool.release(d3);
  assert.deepEqual(pool.leased(), []);
});

test('acquires share one discover() call in flight', async () => {
  const { pool, calls, setGate } = gatedPool();
  let open!: () => void;
  setGate(new Promise<void>((r) => { open = r; }));
  const all = Promise.all([pool.acquire({ platform: 'android' }), pool.acquire({ platform: 'android' }), pool.acquire({ id: 'SIM-1' })]);
  await tick();
  assert.equal(calls(), 1);
  setGate(undefined);
  open();
  const drivers = await all;
  assert.equal(new Set(drivers.map((d) => d.device.id)).size, 3);
  for (const d of drivers) await pool.release(d);
});

test('a waiting acquire aborted after a device was handed to it passes the device to the next waiter', async () => {
  const { pool, setGate } = gatedPool();
  const held = await Promise.all(android.map(() => pool.acquire({ platform: 'android' })));
  const ac = new AbortController();
  const w1 = pool.acquire({ platform: 'android' }, ac.signal);
  await tick();
  const w2 = pool.acquire({ platform: 'android' });
  await tick();
  // w1 is handed the device but is aborted while it re-discovers.
  let open!: () => void;
  setGate(new Promise<void>((r) => { open = r; }));
  await pool.release(held[0]!);
  await tick();
  ac.abort(new Error('run cancelled'));
  await assert.rejects(w1, /run cancelled/);
  setGate(undefined);
  open();
  const d = await w2;
  assert.equal(d.device.id, held[0]!.device.id);
  await pool.release(d);
  await pool.release(held[1]!);
  assert.deepEqual(pool.leased(), []);
});

test('an acquire creating a driver is out of the queue: a device freed meanwhile goes to the next waiter', async () => {
  const { pool, driverGates } = gatedPool();
  const [a, b] = await Promise.all(android.map(() => pool.acquire({ platform: 'android' })));
  const got: string[] = [];
  const w = pool.acquire({ platform: 'android' }).then((d) => { got.push(`w ${d.device.id}`); return d; });
  await tick();
  const w2 = pool.acquire({ platform: 'android' }).then((d) => { got.push(`w2 ${d.device.id}`); return d; });
  await tick();
  let open!: () => void;
  driverGates.set(b!.device.id, new Promise<void>((r) => { open = r; }));
  await pool.release(b!); // w takes b; its createDriver hangs
  await tick();
  await pool.release(a!); // a must go to w2 now, not be held for w
  const d2 = await within(w2, 1_000, 'w2 getting the freed device');
  assert.equal(d2.device.id, a!.device.id);
  assert.deepEqual(got, [`w2 ${a!.device.id}`]);
  open();
  const d1 = await w;
  assert.equal(d1.device.id, b!.device.id);
  await pool.release(d1);
  await pool.release(d2);
  assert.deepEqual(pool.leased(), []);
});

test('a waiter that cannot take the device handed to it passes it on to the next waiter at once', async () => {
  const { pool, lockDir, setGate } = gatedPool();
  const [a, b] = await Promise.all(android.map(() => pool.acquire({ platform: 'android' })));
  const w1 = pool.acquire({ platform: 'android' });
  await tick();
  const w2 = pool.acquire({ platform: 'android' });
  await tick();
  const id = a!.device.id;
  let open1!: () => void;
  setGate(new Promise<void>((r) => { open1 = r; }));
  await pool.release(a!); // handed to w1, which re-discovers (gated)
  await tick();
  // Another process locks the device before w1 gets to it.
  const other = new DeviceLock(id, lockDir);
  assert.ok(other.tryAcquire());
  let open2!: () => void;
  setGate(new Promise<void>((r) => { open2 = r; }));
  open1();
  await tick(); // w1 fails to lock it and passes it to w2, which re-discovers (gated)
  other.release(); // the other process lets go (no in-process handoff)
  open2();
  setGate(undefined);
  const d = await within(w2, 1_000, 'w2 getting the passed-on device');
  assert.equal(d.device.id, id);
  await pool.release(b!); // w1 is still waiting; it gets b
  const d1 = await w1;
  assert.equal(d1.device.id, b!.device.id);
  await pool.release(d);
  await pool.release(d1);
  assert.deepEqual(pool.leased(), []);
});

test('releaseAll shuts the pool: waiting and new acquires fail and freed devices are not handed out', async () => {
  const { pool } = gatedPool();
  await Promise.all(android.map(() => pool.acquire({ platform: 'android' })));
  const w = pool.acquire({ platform: 'android' });
  await tick();
  await pool.releaseAll();
  await assert.rejects(w, PoolClosedError);
  assert.deepEqual(pool.leased(), []);
  await assert.rejects(pool.acquire({ platform: 'android' }), /shutting down/);
  assert.deepEqual(pool.leased(), []);
});

test('releaseAll waits for a release already under way', async () => {
  let finish = (): void => {};
  const held = new Promise<void>((resolve) => { finish = resolve; });
  const pool = new LocalDevicePool({
    lockDir: testTempDir('apollo-locks-'), pollMs: 10,
    discover: async () => devices,
    createDriver: async (d) => {
      const driver = fakeDriver(d, []);
      const dispose = driver.dispose.bind(driver);
      driver.dispose = async (opts) => { await held; await dispose(opts); };
      return driver;
    },
  });
  const releasing = pool.release(await pool.acquire({ platform: 'android' }));
  let shut = false;
  const closing = pool.releaseAll().then(() => { shut = true; });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(shut, false, 'the release is not done');
  finish();
  await Promise.all([releasing, closing]);
  assert.deepEqual(pool.leased(), []);
});

test('releaseAll aborts a driver being created and waits for it to give the device back', async () => {
  const lockDir = testTempDir('apollo-locks-');
  const log: string[] = [];
  let started!: () => void;
  const creating = new Promise<void>((r) => { started = r; });
  const pool = new LocalDevicePool({
    lockDir, pollMs: 10, discover: async () => devices,
    // Resolves only once its signal aborts (a driver that finishes its handshake on cancel).
    createDriver: (d, signal) => new Promise<Driver>((resolve) => {
      started();
      signal?.addEventListener('abort', () => resolve(fakeDriver(d, log)), { once: true });
    }),
  });
  const w = pool.acquire({ id: 'SIM-1' });
  await creating;
  await pool.releaseAll();
  // Settled before releaseAll returned: driver disposed, lease and lock freed.
  assert.deepEqual(log, ['dispose SIM-1']);
  assert.deepEqual(pool.leased(), []);
  assert.deepEqual(readdirSync(lockDir).filter((f) => f.includes('SIM-1')), []);
  await assert.rejects(w, PoolClosedError);
});

test('releaseAll turns a driver creation that rejects on abort into PoolClosedError', async () => {
  let started!: () => void;
  const creating = new Promise<void>((r) => { started = r; });
  const pool = new LocalDevicePool({
    lockDir: testTempDir('apollo-locks-'), pollMs: 10, discover: async () => devices,
    createDriver: (_d, signal) => new Promise<Driver>((_resolve, reject) => {
      started();
      signal?.addEventListener('abort', () => reject(new Error('handshake cancelled')), { once: true });
    }),
  });
  const w = pool.acquire({ id: 'SIM-1' });
  await creating;
  await pool.releaseAll();
  assert.deepEqual(pool.leased(), []);
  await assert.rejects(w, PoolClosedError);
});

test('releaseAll waits only up to closeTimeoutMs for a driver creation that ignores abort', async () => {
  const log: string[] = [];
  let open!: () => void;
  const gate = new Promise<void>((r) => { open = r; });
  let started!: () => void;
  const creating = new Promise<void>((r) => { started = r; });
  const pool = new LocalDevicePool({
    lockDir: testTempDir('apollo-locks-'), pollMs: 10, discover: async () => devices,
    closeTimeoutMs: 50,
    createDriver: async (d) => { started(); await gate; return fakeDriver(d, log); },
  });
  const w = pool.acquire({ id: 'SIM-1' });
  await creating;
  const t0 = Date.now();
  await pool.releaseAll();
  const took = Date.now() - t0;
  assert.ok(took >= 40 && took < 2_000, `releaseAll took ${took} ms`);
  assert.deepEqual(pool.leased(), ['SIM-1'], 'still creating after the cap');
  // When the creation finally finishes, the device is given back.
  open();
  await assert.rejects(w, PoolClosedError);
  assert.deepEqual(log, ['dispose SIM-1']);
  assert.deepEqual(pool.leased(), []);
});

test('a dispose error while giving back a driver created during shutdown does not replace PoolClosedError', async () => {
  let started!: () => void;
  const creating = new Promise<void>((r) => { started = r; });
  const pool = new LocalDevicePool({
    lockDir: testTempDir('apollo-locks-'), pollMs: 10, discover: async () => devices,
    createDriver: (d, signal) => new Promise<Driver>((resolve) => {
      started();
      signal?.addEventListener('abort', () => resolve({
        ...fakeDriver(d, []),
        dispose: async () => { throw new Error('dispose failed'); },
      }), { once: true });
    }),
  });
  const w = pool.acquire({ id: 'SIM-1' });
  await creating;
  await pool.releaseAll();
  await assert.rejects(w, PoolClosedError);
  assert.deepEqual(pool.leased(), []);
});

test('a device behind an adb server on another computer is leased only when no other matches', async () => {
  const far: DeviceInfo = { ...devices[0]!, remoteAdbHost: '192.0.2.2' };
  const sim = devices[2]!;
  const pool = poolWith([far, sim]);
  const first = await pool.acquire({});
  assert.equal(first.device.id, sim.id);
  // While the other is busy, it is waited for: the far one could not be driven.
  const second = pool.acquire({});
  await pool.release(first);
  assert.equal((await second).device.id, sim.id);
  // Asked for by platform or id, or with the other away, it is still leased: its name may reach this computer.
  const android = await pool.acquire({ platform: 'android' });
  assert.equal(android.device.id, far.id);
  await pool.releaseAll();
  for (const list of [[far], [far, { ...sim, state: 'shutdown' as const }]]) {
    const only = poolWith(list);
    assert.equal((await only.acquire({})).device.id, far.id);
    await only.releaseAll();
  }
  // Two roles of one test each get a device.
  const both = poolWith([far, sim]);
  const roles = await both.acquireMany([{}, {}]);
  assert.deepEqual(roles.map((d) => d.device.id).sort(), [sim.id, far.id].sort());
  await both.releaseAll();
  // The role with a platform is leased first, also when both are given the same --device list.
  const ids = [far.id, sim.id];
  const named = poolWith([far, sim]);
  const paired = await named.acquireMany([{ ids }, { ids, platform: 'ios' }]);
  assert.deepEqual(paired.map((d) => d.device.id), [far.id, sim.id]);
  await named.releaseAll();
});
