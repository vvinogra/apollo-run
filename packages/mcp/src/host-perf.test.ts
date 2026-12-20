// perf: the session app's frame statistics and memory, reset, and iOS memory only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SHOP_APP, type FakeApp } from '@apollo-run/agent/testing';
import type { AppPerf } from '@apollo-run/devices';
import { acquire, call, refused, world, type Acted } from './test-support/host-world.js';

type Perf = { app: string; platform: string; frames: { totalFrames: number; jankyFrames: number; jankyPercent: number; p50Ms: number | null; p90Ms: number | null; p95Ms: number | null; p99Ms: number | null } | null; memory: { totalPssKb: number | null; rssKb: number | null } | null; since: string; warnings: string[] };

/** A fake gfxinfo: frames accumulate with every act; a reset zeroes them and moves Stats since. */
function fakePerf(): { decorate: (app: FakeApp) => void; frames: (n: number, janky: number) => void; restart: () => void; resets: () => number } {
  let total = 0;
  let janky = 0;
  let since = 1000;
  let resets = 0;
  return {
    decorate: (app) => {
      Object.assign(app, {
        appPerf: async (appId: string, opts: { reset?: boolean } = {}): Promise<AppPerf> => {
          assert.equal(appId, SHOP_APP);
          if (opts.reset) { total = 0; janky = 0; since += 1; resets++; }
          return {
            frames: { totalFrames: total, jankyFrames: janky, jankyPercent: total ? Math.round((janky / total) * 10000) / 100 : 0, p50Ms: total ? 8 : null, p90Ms: total ? 14 : null, p95Ms: total ? 21 : null, p99Ms: total ? 48 : null, statsSince: String(since) },
            memory: { totalPssKb: 98765, rssKb: 183456 },
            notes: [],
          };
        },
      });
    },
    frames: (n, j) => { total += n; janky += j; },
    restart: () => { total = 0; janky = 0; since += 100; },
    resets: () => resets,
  };
}

test('get_app_performance measures a scroll: reset, scroll, read the frames, janky share and memory', async (t) => {
  const perf = fakePerf();
  const w = await world(t, {}, { driver: perf.decorate });
  const session = await acquire(w);
  perf.frames(500, 40);
  const before = await call<Perf>(w, 'get_app_performance', { session });
  assert.equal(before.out.since, 'app_start');
  assert.equal(before.out.frames!.totalFrames, 500);
  const baseline = await call<Perf>(w, 'get_app_performance', { session, reset: true });
  assert.equal(perf.resets(), 1);
  assert.equal(baseline.out.since, 'reset');
  assert.equal(baseline.out.frames!.totalFrames, 0);
  await call<Acted>(w, 'act_on_device', { session, action: { type: 'swipe', direction: 'up' } });
  perf.frames(120, 6);
  const { out } = await call<Perf>(w, 'get_app_performance', { session });
  assert.equal(out.since, 'reset');
  assert.deepEqual(out.frames, { totalFrames: 120, jankyFrames: 6, jankyPercent: 5, p50Ms: 8, p90Ms: 14, p95Ms: 21, p99Ms: 48 });
  assert.deepEqual(out.memory, { totalPssKb: 98765, rssKb: 183456 });
  assert.equal(out.platform, 'android');
  perf.restart();
  perf.frames(10, 0);
  const restarted = await call<Perf>(w, 'get_app_performance', { session });
  assert.equal(restarted.out.since, 'app_start');
  assert.match(restarted.out.warnings.join('; '), /restarted since the last reset/);
});

test('get_app_performance on an iOS simulator: memory only, frames not available', async (t) => {
  const w = await world(t, { '.apollo/env/dev.yaml': `app:\n  ios: ${SHOP_APP}\n` }, {
    devices: [{ id: 'SIM-1', platform: 'ios', kind: 'simulator', name: 'iPhone 15', osVersion: '17.5', state: 'ready' }],
    driver: (app) => {
      Object.assign(app, {
        appPerf: async (): Promise<AppPerf> => ({ frames: null, memory: { totalPssKb: null, rssKb: 51234 }, notes: ['frame statistics are not available on iOS'] }),
      });
    },
  });
  const session = await acquire(w, { app: SHOP_APP, platform: 'ios' });
  const { out } = await call<Perf>(w, 'get_app_performance', { session });
  assert.equal(out.platform, 'ios');
  assert.equal(out.frames, null);
  assert.deepEqual(out.memory, { totalPssKb: null, rssKb: 51234 });
  assert.match(out.warnings.join('; '), /not available on iOS/);
});

test('get_app_performance on a driver without probes is refused as not supported', async (t) => {
  const w = await world(t);
  const session = await acquire(w);
  await refused(w, 'get_app_performance', { session }, /not supported on this device/);
});
