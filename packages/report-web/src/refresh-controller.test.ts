// RefreshController (when the page loads its view again) with fake timers and a fake document:
// events close together make one load, a load the server could not answer is tried again later
// each time (a first load too, saying so), and an unfinished run is asked about again every minute
// while the tab is visible.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  MAX_RETRY_DELAY_MS,
  RECHECK_MS,
  REFRESH_DELAY_MS,
  RETRY_DELAY_MS,
  RefreshController,
} from './app/refresh-controller.js';

/** Fake time: timers run when the clock passes them. */
class Clock {
  now = 0;
  private next = 1;
  readonly timers = new Map<number, { at: number; fn: () => void }>();

  setTimeout = (fn: () => void, ms: number): unknown => {
    const id = this.next++;
    this.timers.set(id, { at: this.now + ms, fn });
    return id;
  };

  clearTimeout = (id: unknown): void => void this.timers.delete(id as number);

  /** Move the clock on by `ms`, running each timer due on the way, in order. */
  tick(ms: number): void {
    const end = this.now + ms;
    for (;;) {
      const due = [...this.timers.entries()].filter(([, t]) => t.at <= end).sort((x, y) => x[1].at - y[1].at)[0];
      if (!due) break;
      this.timers.delete(due[0]);
      this.now = due[1].at;
      due[1].fn();
    }
    this.now = end;
  }

  /** In how many ms each pending timer runs. */
  get pending(): number[] {
    return [...this.timers.values()].map((t) => t.at - this.now).sort((a, b) => a - b);
  }
}

class FakeDocument {
  visibilityState = 'visible';
  private readonly listeners = new Set<() => void>();
  addEventListener(_type: 'visibilitychange', l: () => void): void {
    this.listeners.add(l);
  }
  removeEventListener(_type: 'visibilitychange', l: () => void): void {
    this.listeners.delete(l);
  }
  set(state: 'visible' | 'hidden'): void {
    this.visibilityState = state;
    for (const l of [...this.listeners]) l();
  }
}

function page(): { clock: Clock; doc: FakeDocument; loads: number[]; rechecks: string[]; rc: RefreshController } {
  const clock = new Clock();
  const doc = new FakeDocument();
  const loads: number[] = [];
  const rechecks: string[] = [];
  const rc = new RefreshController(
    { document: doc, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout },
    { load: () => loads.push(clock.now), recheck: (runId) => rechecks.push(`${runId}@${clock.now}`) },
  );
  return { clock, doc, loads, rechecks, rc };
}

test('events close together make one load, REFRESH_DELAY_MS after the first', () => {
  const { clock, loads, rc } = page();
  rc.soon();
  clock.tick(100);
  rc.soon();
  rc.soon();
  clock.tick(REFRESH_DELAY_MS);
  assert.deepEqual(loads, [REFRESH_DELAY_MS]);
  rc.soon();
  clock.tick(REFRESH_DELAY_MS);
  assert.deepEqual(loads, [REFRESH_DELAY_MS, 300 + REFRESH_DELAY_MS]);
});

test('a first load answered 503 says it is retrying and is tried again later each time, up to MAX_RETRY_DELAY_MS; loaded, it starts over', () => {
  const { clock, loads, rc } = page();
  const delays: number[] = [];
  for (let i = 0; i < 6; i++) {
    // The first load (refresh false), then the retries (refresh true) while the page says it waits.
    const next = rc.failed(true, i > 0);
    assert.equal(next.show, 'retrying');
    assert.ok(next.show === 'retrying');
    delays.push(next.retryInMs);
    assert.deepEqual(clock.pending, [next.retryInMs], 'one load due');
    clock.tick(next.retryInMs);
  }
  assert.deepEqual(delays, [RETRY_DELAY_MS, 4000, 8000, 16_000, MAX_RETRY_DELAY_MS, MAX_RETRY_DELAY_MS]);
  assert.equal(loads.length, 6);
  // The server answers: the view is shown, and the next failure waits the shortest delay again;
  // a refresh of that view keeps it meanwhile.
  rc.loaded();
  assert.deepEqual(rc.failed(true, true), { show: 'keep', retryInMs: RETRY_DELAY_MS });
  // A new route (not a refresh) does not keep the old view.
  assert.deepEqual(rc.failed(true, false), { show: 'retrying', retryInMs: 4000 });
  // Not transient (a 4xx, a bad file): the error, and nothing is tried again.
  assert.deepEqual(rc.failed(false, true), { show: 'error' });
  assert.deepEqual(clock.pending, []);
});

test('a retry replaces a load for events that was due sooner; events meanwhile do not bring it forward; loaded drops a retry, not a load for events', () => {
  const { clock, loads, rc } = page();
  rc.loaded();
  rc.soon();
  rc.failed(true, true);
  assert.deepEqual(clock.pending, [RETRY_DELAY_MS]);
  rc.soon();
  assert.deepEqual(clock.pending, [RETRY_DELAY_MS]);
  // Another load (a new route) succeeded meanwhile: the retry is not needed.
  rc.loaded();
  assert.deepEqual(clock.pending, []);
  rc.soon();
  rc.loaded();
  assert.deepEqual(clock.pending, [REFRESH_DELAY_MS]);
  clock.tick(REFRESH_DELAY_MS);
  assert.equal(loads.length, 1);
});

test('an unfinished run is asked about again every RECHECK_MS while the tab is visible, at once when it is shown again, and no more once the view moves on', () => {
  const { clock, doc, loads, rechecks, rc } = page();
  rc.loaded('nightly');
  clock.tick(RECHECK_MS - 1);
  assert.deepEqual(loads, []);
  clock.tick(1);
  // Its progress is dropped first, so the load asks /api/progress again.
  assert.deepEqual(rechecks, [`nightly@${RECHECK_MS}`]);
  assert.deepEqual(loads, [RECHECK_MS]);
  // Still unfinished: again a minute later. A load in between (for another reason) does not push it back.
  rc.loaded('nightly');
  clock.tick(30_000);
  rc.loaded('nightly');
  clock.tick(30_000);
  assert.deepEqual(loads, [RECHECK_MS, 2 * RECHECK_MS]);
  rc.loaded('nightly');
  // The server is busy at a recheck: the view stays, and is tried again until it loads.
  clock.tick(RECHECK_MS);
  assert.deepEqual(rc.failed(true, true), { show: 'keep', retryInMs: RETRY_DELAY_MS });
  clock.tick(RETRY_DELAY_MS);
  assert.equal(loads.length, 4);
  rc.loaded('nightly');
  // Hidden: nothing is asked.
  doc.set('hidden');
  clock.tick(10 * RECHECK_MS);
  assert.equal(loads.length, 4);
  // Shown again: asked at once (it may have been written to), then every minute.
  const shownAt = clock.now;
  doc.set('visible');
  clock.tick(0);
  assert.deepEqual(loads.slice(4), [shownAt]);
  rc.loaded('nightly');
  clock.tick(RECHECK_MS);
  assert.equal(loads.length, 6);
  // Written to again: the view follows the run (not unfinished), and the rechecks stop.
  rc.loaded(undefined);
  clock.tick(5 * RECHECK_MS);
  doc.set('hidden');
  doc.set('visible');
  clock.tick(0);
  assert.equal(loads.length, 6);
  // An unfinished run loaded in a hidden tab is first asked about when the tab is shown.
  doc.set('hidden');
  rc.loaded('other');
  clock.tick(5 * RECHECK_MS);
  assert.equal(loads.length, 6);
  doc.set('visible');
  clock.tick(0);
  assert.equal(loads.length, 7);
  assert.equal(rechecks.at(-1), `other@${clock.now}`);
  // An error view, and dispose(), stop it too.
  rc.loaded('other');
  rc.failed(false, true);
  clock.tick(5 * RECHECK_MS);
  assert.equal(loads.length, 7);
  rc.loaded('other');
  rc.dispose();
  clock.tick(5 * RECHECK_MS);
  doc.set('hidden');
  doc.set('visible');
  clock.tick(0);
  assert.equal(loads.length, 7);
});
