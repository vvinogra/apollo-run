// Unit tests of the default assertion runner: readings, stability, errors after a reading, text
// clipping, option validation, and the keep-alive handle on the real clock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import type { Driver, StableObservation, UiNode } from '@apollo-run/devices';
import type { Assertion } from '@apollo-run/spec';
import { assertionDiff, createAssertionRunner, type AssertionOutcome, type AssertionRunnerOptions } from './assertion-runner.js';
import type { Clock } from './budget.js';

/** Deterministic clock: timers fire only on `advance`. */
class FakeClock implements Clock {
  t = 0;
  private nextId = 1;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();
  now(): number { return this.t; }
  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.timers.set(id, { at: this.t + ms, fn });
    return id;
  }
  clearTimeout(handle: unknown): void { this.timers.delete(handle as number); }
  advance(ms: number): void {
    this.t += ms;
    for (const [id, tm] of [...this.timers].sort((a, b) => a[1].at - b[1].at)) {
      if (tm.at > this.t) break;
      this.timers.delete(id);
      tm.fn();
    }
  }
}

let nextIndex = 0;
const node = (text: string): UiNode => ({
  index: nextIndex++, role: 'text', text, bounds: { x: 0, y: 0, width: 100, height: 40 }, enabled: true, children: [],
});
const frame = (texts: string[], stable = true): StableObservation => ({
  screenshot: new Uint8Array(), hierarchy: texts.map(node), foregroundApp: 'com.example.app', takenAt: 0, stable, waitedMs: 0, polls: 1,
});

/** A driver whose n-th `waitForStable` (from 1) returns `screen(n)`, or throws what it throws. */
function fakeDriver(screen: (n: number) => StableObservation): { driver: Driver; calls: () => number } {
  let n = 0;
  const driver = { waitForStable: async () => screen(++n) } as unknown as Driver;
  return { driver, calls: () => n };
}

/** Run one assertion on a fake clock that advances 100 ms whenever the runner is idle. */
async function check(a: Assertion, driver: Driver, opts: AssertionRunnerOptions = {}, clock = new FakeClock()): Promise<AssertionOutcome> {
  const pending = createAssertionRunner({ timeoutMs: 1_000, ...opts })(a, {
    driver, clock, signal: new AbortController().signal, source: { file: 't.yaml', flows: [] },
  });
  let settled = false;
  void pending.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < 1_000 && !settled; i++) {
    await new Promise((r) => setImmediate(r));
    if (!settled) clock.advance(100);
  }
  return pending;
}

test('a pass on an unstable frame is accepted only after a confirming reading', async () => {
  // Unstable "Home", then the screen settles on "Loading", then "Home" for real.
  const d = fakeDriver((n) => (n === 1 ? frame(['Home'], false) : frame([n === 2 ? 'Loading' : 'Home'])));
  const r = await check({ visible: 'Home' }, d.driver);
  assert.deepEqual([r.passed, r.attempts], [true, 3]);
  // An unstable pass that never repeats fails.
  const d2 = fakeDriver((n) => (n === 1 ? frame(['Home'], false) : frame(['Loading'])));
  const r2 = await check({ visible: 'Home' }, d2.driver);
  assert.equal(r2.passed, false);
  assert.equal(r2.error, undefined);
});

test('a driver error after a good reading is error, noting the earlier readings', async () => {
  const d = fakeDriver((n) => { if (n > 1) throw new Error('gRPC unavailable'); return frame(['Loading']); });
  const r = await check({ visible: 'Home' }, d.driver);
  assert.equal(r.passed, false);
  assert.equal(r.error, true);
  assert.match(r.message, /^assertion could not be evaluated: observe failed: gRPC unavailable after \d+ ms \(\d+ attempts\) \(1 earlier reading succeeded\)$/);
  assert.equal(r.diff, undefined);
  // The same screen with a working driver is a plain failure with a diff.
  const ok = await check({ visible: 'Home' }, fakeDriver(() => frame(['Loading'])).driver);
  assert.deepEqual([ok.passed, ok.error, ok.diff?.actual], [false, undefined, 'not visible']);
});

test('an empty hierarchy is no reading: a screen that never loads is error', async () => {
  const r = await check({ not_visible: 'Error' }, fakeDriver(() => frame([])).driver);
  assert.equal(r.error, true);
  assert.match(r.message, /^assertion could not be evaluated: hierarchy empty after/);
  // Readings, then the hierarchy goes empty for the final attempt: no reading at the end, error.
  const d = fakeDriver((n) => frame(n < 3 ? ['Loading'] : []));
  const r2 = await check({ visible: 'Home' }, d.driver);
  assert.equal(r2.error, true);
  assert.match(r2.message, /\(2 earlier readings succeeded\)$/);
  // app_in_foreground does not read the hierarchy: an empty one is still a reading.
  const fg = await check({ app_in_foreground: 'com.example.app' }, fakeDriver(() => frame([])).driver);
  assert.equal(fg.passed, true);
  const fg2 = await check({ app_in_foreground: 'com.other' }, fakeDriver(() => frame([])).driver);
  assert.deepEqual([fg2.passed, fg2.error], [false, undefined]);
});

test('quoted node text in diffs is clipped to 200 characters with "…"', async () => {
  const long = 'x'.repeat(300);
  const driver = { waitForStable: async () => ({ ...frame([]), hierarchy: [{ ...node(long), id: 'msg' }] }) } as unknown as Driver;
  const r = await check({ text_equals: { target: 'id:msg', value: 'hi' } }, driver);
  assert.equal(r.diff?.actual, `text "${'x'.repeat(200)}…"`);
  assert.ok(!r.message.includes('x'.repeat(201)));
});

test('createAssertionRunner rejects bad durations with a RangeError', () => {
  for (const o of [{ timeoutMs: 0 }, { timeoutMs: -1 }, { timeoutMs: NaN }, { pollMs: Infinity }, { stableCapMs: -5 }, { stableMarginMs: -1 }, { finalReadingMs: -1 }]) {
    assert.throws(() => createAssertionRunner(o), RangeError, JSON.stringify(o));
  }
  assert.doesNotThrow(() => createAssertionRunner({ timeoutMs: 1, pollMs: 0, stableCapMs: 0, stableMarginMs: 0, finalReadingMs: 0 }));
});

test('a pass still unconfirmed at the deadline is error, not a failure with a contradictory diff', async () => {
  // Loading until the last reading, which shows Home on a frame that was not stable.
  const d = fakeDriver((n) => (n < 5 ? frame(['Loading']) : frame(['Home'], false)));
  const r = await check({ visible: 'Home' }, d.driver);
  assert.equal(d.calls(), 5); // at 0, 300, 600, 900 and 1000
  assert.deepEqual([r.passed, r.error, r.diff], [false, true, undefined]);
  assert.match(r.message, /^assertion could not be evaluated: could not confirm on a stable frame: "Home" is visible \(1 match\) once on a frame that was not stable, not yet confirmed after 1000 ms/);
  // not_visible: absent only on the reading at the deadline.
  const d2 = fakeDriver((n) => frame(n < 5 ? ['Error'] : ['Home']));
  const r2 = await check({ not_visible: 'Error' }, d2.driver);
  assert.deepEqual([r2.passed, r2.error, r2.diff], [false, true, undefined]);
  assert.match(r2.message, /^assertion could not be evaluated: could not confirm with a second reading: "Error" is not visible once, not yet confirmed/);
});

/**
 * A screen that never stops animating: `waitForStable` takes its whole `capMs` on the clock and
 * returns stable:false (aborted only by its signal, like a real driver).
 */
function animatingDriver(clock: FakeClock, texts: string[]): { driver: Driver; caps: number[] } {
  const caps: number[] = [];
  const driver = {
    waitForStable: ({ capMs = 5_000, signal }: { capMs?: number; signal?: AbortSignal } = {}) => new Promise<StableObservation>((resolve, reject) => {
      caps.push(capMs);
      const done = (): void => resolve({ ...frame(texts, false), waitedMs: capMs });
      if (capMs === 0) return done();
      const h = clock.setTimeout(() => { signal?.removeEventListener('abort', onAbort); done(); }, capMs);
      const onAbort = (): void => { clock.clearTimeout(h); reject(signal!.reason); };
      signal?.addEventListener('abort', onAbort, { once: true });
    }),
  } as unknown as Driver;
  return { driver, caps };
}

test('an animating screen whose assertion holds passes on a short timeout: waitForStable is capped to the time left', async () => {
  for (const timeoutMs of [1_000, 2_300]) {
    const clock = new FakeClock();
    const { driver, caps } = animatingDriver(clock, ['Home']);
    const r = await check({ visible: 'Home' }, driver, { timeoutMs }, clock);
    assert.equal(r.error, undefined, `${timeoutMs}: ${r.message}`);
    assert.equal(r.passed, true, `${timeoutMs}: ${r.message}`);
    assert.equal(r.attempts, 2);
    // capMs = max(0, min(1000, time left - 250 ms margin)); never more than the time left.
    assert.deepEqual(caps, timeoutMs === 1_000 ? [750, 0] : [1_000, 750], String(timeoutMs));
    assert.ok(clock.t <= timeoutMs + 300, `${timeoutMs}: done at ${clock.t}`);
  }
  // And one where it does not hold is a plain failure with a diff, not an error.
  const clock = new FakeClock();
  const r = await check({ visible: 'Home' }, animatingDriver(clock, ['Loading']).driver, { timeoutMs: 2_300 }, clock);
  assert.deepEqual([r.passed, r.error, r.diff?.actual], [false, undefined, 'not visible']);
});

test('a failing assertion on a driver whose capture takes 300 ms is failed with a diff, not error', async () => {
  // The poll that lands on the deadline has ~0 ms left; it must still get time for a capture.
  const slowDriver = (clock: FakeClock): Driver => ({
    waitForStable: ({ signal }: { signal?: AbortSignal } = {}) => new Promise<StableObservation>((resolve, reject) => {
      const h = clock.setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(frame(['Loading'])); }, 300);
      const onAbort = (): void => { clock.clearTimeout(h); reject(signal!.reason); };
      signal?.addEventListener('abort', onAbort, { once: true });
    }),
  } as unknown as Driver);
  const clock = new FakeClock();
  const r = await check({ visible: 'Home' }, slowDriver(clock), { timeoutMs: 1_000 }, clock);
  assert.equal(r.error, undefined, r.message);
  assert.equal(r.passed, false);
  assert.deepEqual(r.diff, { selector: 'Home', expected: 'visible', actual: 'not visible' });
  assert.ok(clock.t <= 2_000, `done at ${clock.t}`);
  // With no floor the last capture is cut to 0 ms and the test is error.
  const clock0 = new FakeClock();
  const r0 = await check({ visible: 'Home' }, slowDriver(clock0), { timeoutMs: 1_000, finalReadingMs: 0 }, clock0);
  assert.equal(r0.error, true);
  assert.match(r0.message, /earlier readings? succeeded/);
});

test('with a real clock, a ref\'d handle keeps the process alive while an assertion waits', () => {
  // A child process whose only pending work is the assertion's poll sleep on the (unref'd) real
  // clock and a driver that holds no handles. Without the keep-alive it would exit mid-wait. The
  // clock is a wrapper around systemClock, not systemClock itself: the `real` marker decides.
  const runner = new URL('./assertion-runner.js', import.meta.url).href;
  const budget = new URL('./budget.js', import.meta.url).href;
  const script = `
    const { createAssertionRunner } = await import(${JSON.stringify(runner)});
    const { systemClock } = await import(${JSON.stringify(budget)});
    const clock = { ...systemClock, now: () => systemClock.now() };
    if (clock === systemClock || clock.real !== true) throw new Error('expected a distinct real clock');
    const frame = { screenshot: new Uint8Array(), foregroundApp: 'a', takenAt: 0, stable: true, waitedMs: 0, polls: 1,
      hierarchy: [{ index: 0, role: 'text', text: 'Loading', bounds: { x: 0, y: 0, width: 10, height: 10 }, enabled: true, children: [] }] };
    let calls = 0;
    const driver = { waitForStable: async () => { calls++; return frame; } };
    const r = await createAssertionRunner({ timeoutMs: 400, pollMs: 100 })({ visible: 'Home' },
      { driver, clock, signal: new AbortController().signal, source: { file: 't', flows: [] } });
    console.log(JSON.stringify({ passed: r.passed, calls, active: process.getActiveResourcesInfo().filter((x) => x === 'Timeout').length }));
  `;
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(out.status, 0, `exit ${out.status}: ${out.stderr}`);
  const res = JSON.parse(out.stdout.trim()) as { passed: boolean; calls: number; active: number };
  assert.equal(res.passed, false);
  assert.ok(res.calls > 1, `polled ${res.calls} times`);
  assert.equal(res.active, 0, 'the keep-alive is cleared after the wait');
});

test('assertionDiff says what was expected and read for the control state and per-platform asserts', () => {
  const box = { index: 0, role: 'checkbox', label: 'News', checked: true, enabled: false, bounds: { x: 0, y: 0, width: 100, height: 40 }, children: [] } satisfies UiNode;
  const seen = { screenshot: new Uint8Array(), hierarchy: [box], foregroundApp: 'com.a', takenAt: 0, screen: { width: 1080, height: 2400 } };
  assert.deepEqual(assertionDiff({ unchecked: 'News' }, seen), { selector: 'News', expected: 'unchecked', actual: 'checked' });
  assert.deepEqual(assertionDiff({ enabled: 'News' }, seen), { selector: 'News', expected: 'enabled', actual: 'disabled' });
  assert.deepEqual(assertionDiff({ disabled: 'News' }, seen), { selector: 'News', expected: 'disabled', actual: 'disabled' });
  assert.deepEqual(assertionDiff({ app_in_foreground: { android: 'com.a', ios: 'com.b' } }, seen, undefined, 'ios'), { expected: 'foreground app "com.b"', actual: 'foreground app "com.a"' });
});
