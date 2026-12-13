import { test } from 'node:test';
import assert from 'node:assert/strict';
import { centerOf, GroundingError, normalizedToPoint, resolveIndex } from '../grounding-converter.js';
import { node } from '../testing/support.js';

const phone = { width: 1080, height: 2400 };

test('normalised center maps to the screen center with one division (finalrun tapPercent /100 twice regression)', () => {
  // Dividing twice would give (0.54, 1.2) -> (1, 1): a tap in the top-left corner.
  assert.deepEqual(normalizedToPoint({ x: 500, y: 500 }, phone), { x: 540, y: 1200 });
  assert.deepEqual(normalizedToPoint({ x: 250, y: 750 }, phone), { x: 270, y: 1800 });
});

test('edges: 0 is the first pixel and 1000 the last pixel, never one past the edge', () => {
  assert.deepEqual(normalizedToPoint({ x: 0, y: 0 }, phone), { x: 0, y: 0 });
  assert.deepEqual(normalizedToPoint({ x: 1000, y: 1000 }, phone), { x: 1079, y: 2399 });
  assert.deepEqual(normalizedToPoint({ x: 999.9, y: 0.2 }, phone), { x: 1079, y: 0 });
});

test('rotation-free: a landscape screen scales x by its own width', () => {
  assert.deepEqual(normalizedToPoint({ x: 1000, y: 500 }, { width: 2400, height: 1080 }), { x: 2399, y: 540 });
  assert.deepEqual(normalizedToPoint({ x: 500, y: 1000 }, { width: 2400, height: 1080 }), { x: 1200, y: 1079 });
});

test('out-of-range or non-finite coordinates and bad screens are errors', () => {
  for (const p of [{ x: -1, y: 0 }, { x: 0, y: 1001 }, { x: Number.NaN, y: 5 }, { x: 5, y: Number.POSITIVE_INFINITY }]) {
    assert.throws(() => normalizedToPoint(p, phone), (e: unknown) => e instanceof GroundingError && e.code === 'out-of-range');
  }
  assert.throws(() => normalizedToPoint({ x: 1, y: 1 }, { width: 0, height: 100 }), (e: unknown) => e instanceof GroundingError && e.code === 'no-screen-size');
});

test('centerOf rounds the bounds center and rejects empty bounds', () => {
  assert.deepEqual(centerOf(node({ index: 1, bounds: { x: 10, y: 20, width: 101, height: 51 } })), { x: 61, y: 46 });
  assert.throws(() => centerOf(node({ index: 2, bounds: { x: 10, y: 20, width: 0, height: 5 } })), (e: unknown) => e instanceof GroundingError && e.code === 'no-bounds');
});

test('resolveIndex uses the node index, not the list position', () => {
  const a = node({ index: 40 });
  const listed = new Map([[40, a]]);
  assert.equal(resolveIndex(40, listed), a);
  assert.throws(() => resolveIndex(0, listed), /element index 0 is not on screen \(listed: 40-40\)/);
  assert.throws(() => resolveIndex(40.5, listed), GroundingError);
});
