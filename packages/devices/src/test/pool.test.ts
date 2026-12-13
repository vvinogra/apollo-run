import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DeviceInfo, Driver } from '../types.js';
import { DeviceLock, LocalDevicePool } from '../pool.js';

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

function makePool(lockDir = mkdtempSync(join(tmpdir(), 'appolo-locks-'))) {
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
  const lockDir = mkdtempSync(join(tmpdir(), 'appolo-locks-'));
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
  const lockDir = mkdtempSync(join(tmpdir(), 'appolo-locks-'));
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

test('lock files: live owner blocks, dead owner is taken over, release only removes our own lock', () => {
  const lockDir = mkdtempSync(join(tmpdir(), 'appolo-locks-'));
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
