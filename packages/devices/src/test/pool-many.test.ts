import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DeviceInfo, Driver } from '../types.js';
import { LocalDevicePool, PoolClosedError } from '../pool.js';
import { testTempDir } from './helpers.js';

const dev = (id: string, platform: 'android' | 'ios', state: DeviceInfo['state'] = 'ready'): DeviceInfo =>
  ({ id, platform, kind: platform === 'android' ? 'emulator' : 'simulator', name: id, osVersion: '1', state });

const A1 = dev('emulator-5554', 'android');
const A2 = dev('emulator-5556', 'android');
const I1 = dev('SIM-1', 'ios');

function fakeDriver(device: DeviceInfo, log: string[], disposeError?: Error): Driver {
  return {
    device,
    observe: async () => { throw new Error('unused'); },
    waitForStable: async () => { throw new Error('unused'); },
    perform: async () => undefined,
    startRecording: async () => undefined,
    stopRecording: async () => undefined,
    dispose: async () => {
      log.push(`dispose ${device.id}`);
      if (disposeError) throw disposeError;
    },
  };
}

interface Opts {
  notReadyTimeoutMs?: number;
  list?: DeviceInfo[];
  /** createDriver throws for these ids. */
  failCreate?: Set<string>;
  /** dispose throws for these ids. */
  failDispose?: Set<string>;
  /** createDriver waits for this gate per id. */
  gates?: Map<string, Promise<void>>;
  pollMs?: number;
}

function makePool(o: Opts = {}) {
  const log: string[] = [];
  let discovers = 0;
  const pool = new LocalDevicePool({
    lockDir: testTempDir('appolo-locks-'),
    // Waiters wake on a release in this process; polling only matters for other processes.
    pollMs: o.pollMs ?? 60_000,
    ...(o.notReadyTimeoutMs !== undefined ? { notReadyTimeoutMs: o.notReadyTimeoutMs } : {}),
    discover: async () => { discovers++; return o.list ?? [A1, A2, I1]; },
    createDriver: async (d) => {
      await o.gates?.get(d.id);
      if (o.failCreate?.has(d.id)) throw new Error(`cannot start ${d.id}`);
      log.push(`create ${d.id}`);
      return fakeDriver(d, log, o.failDispose?.has(d.id) ? new Error(`dispose ${d.id} failed`) : undefined);
    },
  });
  return { pool, log, discovers: () => discovers };
}

const tick = (ms = 20): Promise<void> => new Promise((r) => setTimeout(r, ms));

function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} took over ${ms} ms`)), ms); });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

const ids = (ds: Driver[]): string[] => ds.map((d) => d.device.id);

test('acquireMany leases one device per filter, in filter order', async () => {
  const { pool } = makePool();
  const ds = await pool.acquireMany([{ platform: 'ios' }, { platform: 'android' }, { platform: 'android' }]);
  assert.deepEqual(ids(ds), ['SIM-1', 'emulator-5554', 'emulator-5556']);
  assert.deepEqual(pool.leased().sort(), ['SIM-1', 'emulator-5554', 'emulator-5556']);
  for (const d of ds) await pool.release(d);
  assert.deepEqual(pool.leased(), []);
});

test('acquireMany with no filters leases nothing', async () => {
  const { pool, discovers } = makePool();
  assert.deepEqual(await pool.acquireMany([]), []);
  assert.equal(discovers(), 0);
});

test('a filter without a platform does not take the only device another filter can use', async () => {
  const { pool } = makePool({ list: [A1, I1] });
  // Discovery order puts the Android device first; the unpinned role is leased last.
  const ds = await pool.acquireMany([{}, { platform: 'android' }]);
  assert.deepEqual(ids(ds), ['SIM-1', 'emulator-5554']);
});

test('a filter with an id is leased before platform filters', async () => {
  const { pool } = makePool({ list: [A1, A2] });
  const ds = await pool.acquireMany([{ platform: 'android' }, { id: 'emulator-5554' }]);
  assert.deepEqual(ids(ds), ['emulator-5556', 'emulator-5554']);
});

test('not enough devices connected: fails at once, leasing nothing, and says what is missing', async () => {
  const { pool, log } = makePool({ list: [A1, I1] });
  await assert.rejects(
    pool.acquireMany([{ platform: 'android' }, { platform: 'android' }]),
    /cannot lease 2 devices at once: needs 2 android devices, 1 usable connected \(2 usable devices connected in all\)/,
  );
  await assert.rejects(pool.acquireMany([{ id: 'nope' }]), /needs 1 device nope, 0 usable connected/);
  // Matching, not counting: two unpinned roles plus an iOS role need three devices.
  await assert.rejects(pool.acquireMany([{}, {}, { platform: 'ios' }]), /cannot lease 3 devices at once/);
  assert.deepEqual(log, []);
  assert.deepEqual(pool.leased(), []);
});

test('unauthorized and shut down devices do not count; booting ones do', async () => {
  const booting = dev('emulator-5556', 'android', 'booting');
  const { pool } = makePool({ list: [A1, dev('emulator-5558', 'android', 'unauthorized'), dev('SIM-2', 'ios', 'shutdown')] });
  await assert.rejects(pool.acquireMany([{ platform: 'android' }, { platform: 'android' }]), /1 usable connected/);
  const ok = makePool({ list: [A1, booting] });
  const ctrl = new AbortController();
  // The booting device never becomes ready here: the acquire waits for it, so abort it.
  const pending = ok.pool.acquireMany([{ platform: 'android' }, { platform: 'android' }], ctrl.signal);
  await tick();
  assert.deepEqual(ok.pool.leased(), ['emulator-5554']);
  ctrl.abort(new Error('stop'));
  await assert.rejects(pending, /stop/);
  assert.deepEqual(ok.pool.leased(), [], 'the leased device is released on abort');
});

test('a driver that fails to start part-way releases the devices already leased', async () => {
  const { pool, log } = makePool({ failCreate: new Set(['emulator-5556']) });
  await assert.rejects(pool.acquireMany([{ platform: 'android' }, { platform: 'android' }]), /cannot start emulator-5556/);
  assert.deepEqual(pool.leased(), []);
  assert.deepEqual(log, ['create emulator-5554', 'dispose emulator-5554']);
});

test('every leased device is released even if one release throws; the original error wins', async () => {
  // Ids are leased first, so the iOS role fails last, after both Android devices are leased.
  const { pool, log } = makePool({ failCreate: new Set(['SIM-1']), failDispose: new Set(['emulator-5554']) });
  await assert.rejects(
    pool.acquireMany([{ platform: 'ios' }, { id: 'emulator-5554' }, { id: 'emulator-5556' }]),
    /cannot start SIM-1/,
  );
  assert.deepEqual(pool.leased(), []);
  assert.deepEqual(log.filter((l) => l.startsWith('dispose')).sort(), ['dispose emulator-5554', 'dispose emulator-5556']);
});

test('two multi-device acquires that need the same two devices do not deadlock: the second waits for the first', async () => {
  const { pool } = makePool({ list: [A1, A2] });
  // A single acquire holds one device, so the first acquireMany waits holding the other.
  const single = await pool.acquire({ platform: 'android' });
  const first = pool.acquireMany([{ platform: 'android' }, { platform: 'android' }]);
  const second = pool.acquireMany([{ platform: 'android' }, { platform: 'android' }]);
  await tick();
  assert.equal(pool.leased().length, 2, 'single + first part-way; second holds nothing');
  await pool.release(single);
  const got1 = await within(first, 2_000, 'first acquireMany');
  assert.equal(got1.length, 2);
  await tick();
  assert.equal(pool.leased().length, 2, 'second is still waiting, holding nothing');
  for (const d of got1) await pool.release(d);
  const got2 = await within(second, 2_000, 'second acquireMany');
  assert.deepEqual(ids(got2).sort(), ['emulator-5554', 'emulator-5556']);
  for (const d of got2) await pool.release(d);
});

test('an acquireMany aborted while queued behind another lets the next one run', async () => {
  const { pool } = makePool({ list: [A1, A2] });
  const held = await pool.acquireMany([{ platform: 'android' }, { platform: 'android' }]);
  const blocker = pool.acquireMany([{ platform: 'android' }]);
  const ctrl = new AbortController();
  const aborted = pool.acquireMany([{ platform: 'android' }], ctrl.signal);
  const third = pool.acquireMany([{ platform: 'android' }]);
  await tick();
  ctrl.abort(new Error('cancelled'));
  await assert.rejects(within(aborted, 1_000, 'aborted acquireMany'), /cancelled/);
  for (const d of held) await pool.release(d);
  const [b] = await within(blocker, 2_000, 'blocker');
  const [t] = await within(third, 2_000, 'third');
  assert.notEqual(b!.device.id, t!.device.id);
  await pool.release(b!);
  await pool.release(t!);
  assert.deepEqual(pool.leased(), []);
});

test('an aborted signal or a closed pool rejects before anything is leased', async () => {
  const { pool } = makePool();
  const ctrl = new AbortController();
  ctrl.abort(new Error('already'));
  await assert.rejects(pool.acquireMany([{}], ctrl.signal), /already/);
  await pool.releaseAll();
  await assert.rejects(pool.acquireMany([{}]), PoolClosedError);
  assert.deepEqual(pool.leased(), []);
});

test('releaseAll while an acquireMany waits part-way: it rejects and holds nothing', async () => {
  const { pool } = makePool({ list: [A1, A2] });
  const single = await pool.acquire({ platform: 'android' });
  const pending = pool.acquireMany([{ platform: 'android' }, { platform: 'android' }]);
  await tick();
  await pool.releaseAll();
  await assert.rejects(within(pending, 2_000, 'acquireMany'), PoolClosedError);
  assert.deepEqual(pool.leased(), []);
  void single;
});

test('a device that stays offline: the not-ready timeout still fires, and the device already leased is released', async () => {
  const { pool, log } = makePool({ list: [A1, dev('emulator-5556', 'android', 'offline')], notReadyTimeoutMs: 100, pollMs: 20 });
  await assert.rejects(
    within(pool.acquireMany([{ platform: 'android' }, { platform: 'android' }]), 2_000, 'acquireMany'),
    /no android device became ready within/,
  );
  assert.deepEqual(pool.leased(), []);
  assert.deepEqual(log, ['create emulator-5554', 'dispose emulator-5554']);
});

test('an empty id is no id: it is not leased first', async () => {
  const { pool } = makePool({ list: [A1, I1] });
  const ds = await pool.acquireMany([{ id: '' }, { platform: 'android' }]);
  assert.deepEqual(ids(ds), ['SIM-1', 'emulator-5554']);
});
