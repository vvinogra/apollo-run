import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pollUntilStable, DEFAULT_STABLE_CAP_MS, DEFAULT_STABLE_POLL_MS } from '../core/stable.js';
import { FakeClock } from '../testing/fakes.js';
import { makeAndroid } from './helpers.js';

test('defaults: 300 ms poll, 5 s cap', () => {
  assert.equal(DEFAULT_STABLE_POLL_MS, 300);
  assert.equal(DEFAULT_STABLE_CAP_MS, 5_000);
});

// Virtual time: on the wall clock a stall under load overshot the last 10 ms
// poll, and waitedMs came back above the cap.
test('animation never stops: returns at the cap with stable=false', async () => {
  const clock = new FakeClock();
  let n = 0;
  const started = clock.now();
  const r = await pollUntilStable(async () => new Uint8Array([n++]), { pollMs: 10, capMs: 100 }, clock);
  assert.deepEqual(r, { stable: false, waitedMs: 100, polls: 11 }, 'one capture every 10 ms from 0 to 100 ms');
  assert.equal(clock.now() - started, 100, 'stopped at the cap');
});

test('two consecutive equal hashes: stable=true', async () => {
  const frames = [[1], [2], [3], [3]];
  let i = 0;
  const r = await pollUntilStable(async () => new Uint8Array(frames[Math.min(i++, frames.length - 1)]!), { pollMs: 1, capMs: 1_000 });
  assert.equal(r.stable, true);
  assert.equal(r.polls, 4);
});

test('abort stops the wait', async () => {
  const ac = new AbortController();
  setTimeout(() => ac.abort(new Error('stop')), 20);
  let n = 0;
  await assert.rejects(pollUntilStable(async () => new Uint8Array([n++]), { pollMs: 5, capMs: 10_000, signal: ac.signal }), /stop/);
});

test('driver.waitForStable reports stable=false on a changing screen and returns a full observation', async () => {
  const { driver, rpc } = makeAndroid();
  await driver.start();
  let n = 0;
  rpc.on('getRawScreenshot', () => ({ success: true, screenshot: new Uint8Array([n++]), screenWidth: 1, screenHeight: 1 }));
  const r = await driver.waitForStable({ pollMs: 5, capMs: 60 });
  assert.equal(r.stable, false);
  assert.equal(r.hierarchy.length, 2);
  assert.ok(r.screenshot.length > 0);
  await driver.dispose();
});

test('a hung screenshot cannot push the wait past the cap', async () => {
  const started = Date.now();
  let seen: number | undefined;
  const r = await pollUntilStable((_signal, timeoutMs) => { seen = timeoutMs; return new Promise<Uint8Array>(() => undefined); }, { pollMs: 5, capMs: 100 });
  assert.equal(r.stable, false);
  assert.ok(Date.now() - started < 600, `returned after ${Date.now() - started} ms`);
  assert.ok(seen !== undefined && seen <= 100, 'capture gets at most the time left');
});

test('driver.waitForStable does not restart the driver inside the cap', async () => {
  const { driver, rpc, host } = makeAndroid();
  await driver.start();
  const spawns = host.spawned.length;
  rpc.on('getRawScreenshot', () => { throw Object.assign(new Error('UNAVAILABLE'), { code: 14 }); });
  await assert.rejects(driver.waitForStable({ pollMs: 5, capMs: 100 }), /UNAVAILABLE/);
  assert.equal(host.spawned.length, spawns, 'no restart from inside waitForStable');
  await driver.dispose();
});

test('a driver with observe_when_stable settles on the device: one call, its frame and timings', async () => {
  const { driver, rpc } = makeAndroid();
  rpc.on('getDriverInfo', () => ({ success: true, protocolVersion: 'apollo.driver/1', platform: 'android', osVersion: '14', hierarchyReady: true, capabilities: ['observe_when_stable'], deviceId: rpc.deviceId ?? '' }));
  const shot = Buffer.from([9, 9, 9]).toString('base64');
  rpc.on('observeWhenStable', () => ({
    observation: { success: true, screenshot: shot, hierarchy: rpc.hierarchy, screenWidth: 1080, screenHeight: 2400, foregroundApp: 'com.example.app' },
    stable: true, waitedMs: 420, polls: 3, hierarchyMs: 80,
  }));
  await driver.start();
  try {
    const before = rpc.calls.length;
    const obs = await driver.waitForStable({ capMs: 2_000 });
    const methods = rpc.calls.slice(before).map((c) => c.method);
    assert.deepEqual(methods, ['observeWhenStable'], 'no screenshot polling over the wire');
    assert.deepEqual(rpc.calls.at(-1)?.req, { pollMs: 0, capMs: 2_000, quality: 80 });
    assert.deepEqual([...obs.screenshot], [9, 9, 9]);
    assert.equal(obs.stable, true);
    assert.equal(obs.waitedMs, 420);
    assert.equal(obs.polls, 3);
    assert.equal(obs.foregroundApp, 'com.example.app');
    assert.ok(typeof obs.totalMs === 'number' && typeof obs.observeMs === 'number');
  } finally {
    await driver.dispose();
  }
});

test('observe_when_stable: a failed observation is an error; UNIMPLEMENTED falls back to polling for good', async () => {
  const { driver, rpc } = makeAndroid();
  rpc.on('getDriverInfo', () => ({ success: true, protocolVersion: 'apollo.driver/1', platform: 'android', osVersion: '14', hierarchyReady: true, capabilities: ['observe_when_stable'], deviceId: rpc.deviceId ?? '' }));
  let unimplemented = false;
  rpc.on('observeWhenStable', () => {
    if (unimplemented) throw Object.assign(new Error('unimplemented'), { code: 12 });
    return { observation: { success: false, message: 'ObserveWhenStable failed: boom', screenWidth: 0, screenHeight: 0 }, stable: false, waitedMs: 0, polls: 0, hierarchyMs: 0 };
  });
  await driver.start();
  try {
    await assert.rejects(driver.waitForStable({ capMs: 100 }), /boom/);
    unimplemented = true;
    const first = await driver.waitForStable({ pollMs: 1, capMs: 200 });
    assert.equal(first.stable, true);
    const before = rpc.calls.length;
    await driver.waitForStable({ pollMs: 1, capMs: 200 });
    assert.ok(!rpc.calls.slice(before).some((c) => c.method === 'observeWhenStable'), 'not asked again');
  } finally {
    await driver.dispose();
  }
});
