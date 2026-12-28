// The fake clock's driver of the runner's tests: it may not give up before the work it drives is
// done, run the clock on while files are being worked on, or wait for good.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { driveClock, until } from './testing/drive-clock.js';

/** A clock that only counts: `due(ms)` resolves once it was advanced that far from now. */
function countingClock() {
  let now = 0;
  const waiting: { at: number; fire: () => void }[] = [];
  return {
    get advanced(): number { return now; },
    advance(ms: number): void {
      now += ms;
      for (const w of waiting.splice(0)) (w.at <= now ? w.fire : () => waiting.push(w))();
    },
    due(ms: number): Promise<void> {
      return new Promise<void>((fire) => { waiting.push({ at: now + ms, fire }); });
    },
  };
}

test('a timer set long after the driving began still fires', async () => {
  const clock = countingClock();
  const pending = (async () => {
    // What a slow mkdir does: thousands of turns of the event loop before the timer is set.
    await new Promise((r) => setTimeout(r, 500));
    await clock.due(100);
    return 'done';
  })();
  assert.equal(await driveClock(clock, pending, 50), 'done');
});

test('the clock stands still while file work is in flight', { skip: process.platform === 'win32' }, async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-drive-clock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // Opening a FIFO to read stays in flight until a writer comes.
  const fifo = path.join(dir, 'fifo');
  execFileSync('mkfifo', [fifo]);
  const clock = countingClock();
  let advancedWhileOpening: number | undefined;
  let writer: number | undefined;
  const opening = open(fifo, 'r');
  setTimeout(() => {
    advancedWhileOpening = clock.advanced;
    writer = openSync(fifo, 'w');
  }, 200);
  await (await driveClock(clock, opening, 50)).close();
  closeSync(writer!);
  assert.equal(advancedWhileOpening, 0);
});

test('work that never settles, and a condition that never holds, fail instead of hanging', async () => {
  await assert.rejects(driveClock(countingClock(), new Promise(() => {}), 10, 50), /had not settled after 50 ms/);
  await assert.rejects(until(() => false, 50), /never held in 50 ms/);
});
