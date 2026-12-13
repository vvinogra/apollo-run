import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pollUntilStable, DEFAULT_STABLE_CAP_MS, DEFAULT_STABLE_POLL_MS } from '../core/stable.js';
import { makeAndroid } from './helpers.js';

test('defaults: 300 ms poll, 5 s cap', () => {
  assert.equal(DEFAULT_STABLE_POLL_MS, 300);
  assert.equal(DEFAULT_STABLE_CAP_MS, 5_000);
});

test('animation never stops: returns at the cap with stable=false', async () => {
  let n = 0;
  const started = Date.now();
  const r = await pollUntilStable(async () => new Uint8Array([n++]), { pollMs: 10, capMs: 100 });
  assert.equal(r.stable, false);
  assert.ok(r.waitedMs <= 100 && Date.now() - started < 1_000);
  assert.ok(r.polls >= 5);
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
