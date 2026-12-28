// Drives a fake clock for the runner's tests.
//
// The code under test does file work (mkdir, rm) between its timers, and a busy machine takes any
// number of turns of the event loop over it. So the driving never stops after a fixed number of
// turns: a timer set after the last one would never fire, and the test would wait for good, with no
// test timeout to end it. And the clock stands still while a file request is in flight: a slow disk
// must not run a test's timeouts out. Node lists those (mkdir, rm, open, stat, a write: not every
// read), which covers what the runner does between its timers.

/** A fake clock's hand: moving it fires the timers that came due. */
export interface AdvanceableClock {
  advance(ms: number): void;
}

/** How long, in real time, work may take to settle before driving it fails. */
const SETTLE_LIMIT_MS = 60_000;

const turn = (): Promise<void> => new Promise((r) => setImmediate(r));
const fileWorkPending = (): boolean => process.getActiveResourcesInfo().some((r) => r.startsWith('FSReq'));

/**
 * `pending`'s outcome, with `clock` advanced by `stepMs` on each turn of the event loop that finds
 * no file work in flight, until it settles. Fails after `limitMs` of real time.
 */
export async function driveClock<T>(clock: AdvanceableClock, pending: Promise<T>, stepMs: number, limitMs = SETTLE_LIMIT_MS): Promise<T> {
  let settled = false;
  const done = (): void => { settled = true; };
  void pending.then(done, done);
  const deadline = Date.now() + limitMs;
  while (!settled) {
    await turn();
    if (settled) break;
    if (Date.now() > deadline) throw new Error(`driveClock: the work had not settled after ${limitMs} ms`);
    if (!fileWorkPending()) clock.advance(stepMs);
  }
  return pending;
}

/** Turns of the event loop (never of a fake clock) until `met()`. Fails after `limitMs` of real time. */
export async function until(met: () => boolean, limitMs = SETTLE_LIMIT_MS): Promise<void> {
  const deadline = Date.now() + limitMs;
  while (!met()) {
    if (Date.now() > deadline) throw new Error(`until: the condition never held in ${limitMs} ms`);
    await turn();
  }
}
