import { test } from 'node:test';
import assert from 'node:assert/strict';
import { systemClock, type Clock } from '../core/clock.js';
import { FakeClock } from '../testing/fakes.js';

const T0 = 1_700_000_000_000;
const turns = async (n: number): Promise<void> => {
  for (let i = 0; i < n; i++) await new Promise<void>((r) => setImmediate(r));
};

test('systemClock is frozen: no caller can replace its methods for everyone', () => {
  assert.ok(Object.isFrozen(systemClock));
  assert.throws(() => { (systemClock as { now: Clock['now'] }).now = () => 0; }, TypeError);
});

test('FakeClock: a sleep moves virtual time by exactly its length', async () => {
  const clock = new FakeClock();
  assert.equal(clock.now(), T0);
  await clock.sleep(250);
  assert.equal(clock.now(), T0 + 250);
  await clock.sleep(0);
  await clock.sleep(-5);
  assert.equal(clock.now(), T0 + 250, 'zero and negative sleeps do not move time');
  assert.equal(clock.pending, 0);
});

test('FakeClock: concurrent sleeps share one timeline instead of adding up', async () => {
  const clock = new FakeClock();
  const woke: [string, number][] = [];
  const nap = (name: string, ms: number) => clock.sleep(ms).then(() => { woke.push([name, clock.now() - T0]); });
  await Promise.all([nap('a', 100), nap('b', 100), nap('c', 30), nap('d', 60)]);
  assert.deepEqual(woke, [['c', 30], ['d', 60], ['a', 100], ['b', 100]]);
  assert.equal(clock.now(), T0 + 100);
});

test('FakeClock: a loop of short sleeps and one long sleep interleave on the timeline', async () => {
  const clock = new FakeClock();
  const ticks: number[] = [];
  const loop = (async () => { for (let i = 0; i < 5; i++) { await clock.sleep(10); ticks.push(clock.now() - T0); } })();
  let longWokeAt = -1;
  const long = clock.sleep(35).then(() => { longWokeAt = clock.now() - T0; });
  await Promise.all([loop, long]);
  assert.deepEqual(ticks, [10, 20, 30, 40, 50]);
  assert.equal(longWokeAt, 35);
  assert.equal(clock.now(), T0 + 50);
});

test('FakeClock: a sleep aborted by an earlier timeout ends at the timeout, not at its own end', async () => {
  const clock = new FakeClock();
  const deadline = clock.timeout(30);
  await assert.rejects(clock.sleep(100, deadline), { name: 'TimeoutError' });
  assert.equal(clock.now(), T0 + 30, 'did not overshoot the deadline');
  assert.equal(clock.pending, 0, 'the aborted sleep left no timer behind');
});

test('FakeClock: a sleep stops at every earlier timer on the way, firing it at its own time', async () => {
  const clock = new FakeClock();
  const fired: number[] = [];
  for (const ms of [40, 15]) clock.timeout(ms).addEventListener('abort', () => fired.push(clock.now() - T0));
  await clock.sleep(100);
  assert.deepEqual(fired, [15, 40]);
  assert.equal(clock.now(), T0 + 100);
});

test('FakeClock: an abort from another path ends the sleep at once with the reason', async () => {
  const clock = new FakeClock();
  const ac = new AbortController();
  const other = clock.sleep(40).then(() => ac.abort(new Error('stop')));
  await assert.rejects(clock.sleep(100, ac.signal), /stop/);
  await other;
  assert.equal(clock.now(), T0 + 40);
  assert.equal(clock.pending, 0);
  await assert.rejects(clock.sleep(10, ac.signal), /stop/, 'an aborted signal rejects before sleeping');
  assert.equal(clock.now(), T0 + 40, 'and does not move time');
});

test('FakeClock: a timeout alone does not move time; advance fires it', async () => {
  const clock = new FakeClock();
  const signal = clock.timeout(10);
  await turns(5);
  assert.equal(clock.now(), T0);
  assert.equal(signal.aborted, false);
  clock.advance(9);
  assert.equal(signal.aborted, false);
  clock.advance(1);
  assert.equal(signal.aborted, true);
  assert.equal((signal.reason as DOMException).name, 'TimeoutError');
  assert.equal(clock.timeout(0).aborted, true, 'a zero timeout is due at once');
});

test('FakeClock: advance fires timers in time order, each at its own time, and wakes sleeps', async () => {
  const clock = new FakeClock();
  const fired: number[] = [];
  for (const ms of [20, 5, 50]) clock.timeout(ms).addEventListener('abort', () => fired.push(clock.now() - T0));
  let woke = false;
  const nap = clock.sleep(30).then(() => { woke = true; });
  clock.advance(40);
  assert.deepEqual(fired, [5, 20]);
  assert.equal(clock.now(), T0 + 40);
  await nap;
  assert.ok(woke);
  assert.equal(clock.now(), T0 + 40, 'the woken sleep did not move time further');
  assert.equal(clock.pending, 1, 'the 50 ms timeout is still pending');
});
