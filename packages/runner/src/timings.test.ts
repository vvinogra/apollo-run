import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addTiming, formatTimings, mergeTimings, type PhaseTimings } from './timings.js';

test('timings: sums each phase, counts capped settles, ignores other events and bad numbers', () => {
  const t: PhaseTimings = {};
  addTiming(t, { type: 'timing', phase: 'plan', ms: 4000 });
  addTiming(t, { type: 'timing', phase: 'plan', ms: 6000 });
  addTiming(t, { type: 'timing', phase: 'settle', ms: 900, settle: { waitedMs: 500, observeMs: 400, polls: 3, stable: true } });
  addTiming(t, { type: 'timing', phase: 'settle', ms: 5600, settle: { waitedMs: 5000, polls: 12, stable: false } });
  addTiming(t, { type: 'timing', phase: 'perform', ms: Number.NaN });
  addTiming(t, { type: 'secret-literal', secret: 'x' });
  assert.deepEqual(t, {
    plan: { count: 2, totalMs: 10_000, maxMs: 6000 },
    settle: { count: 2, totalMs: 6500, maxMs: 5600, capped: 1, waitedMs: 5500 },
  });
  const lines = formatTimings(t);
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /^plan +2 x {2}avg 5\.00 s {2}max 6\.00 s {2}total 10\.0 s$/);
  assert.match(lines[1]!, /^settle .*waiting 5\.50 s of it, 1 hit the cap$/);
});

test('timings: merged over tests; none at all is undefined', () => {
  assert.equal(mergeTimings([undefined, {}]), undefined);
  const merged = mergeTimings([
    { perform: { count: 1, totalMs: 50, maxMs: 50 } },
    { perform: { count: 2, totalMs: 300, maxMs: 200 }, settle: { count: 1, totalMs: 700, maxMs: 700, waitedMs: 300 } },
  ]);
  assert.deepEqual(merged, {
    perform: { count: 3, totalMs: 350, maxMs: 200 },
    settle: { count: 1, totalMs: 700, maxMs: 700, waitedMs: 300 },
  });
});
