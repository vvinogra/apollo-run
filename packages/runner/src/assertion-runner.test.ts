// Unit tests of the default assertion runner: readings, stability, errors after a reading, text
// clipping, option validation, and the keep-alive handle on the real clock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import type { Driver, StableObservation, UiNode } from '@appolo/devices';
import type { Assertion } from '@appolo/spec';
import { createAssertionRunner, type AssertionOutcome, type AssertionRunnerOptions } from './assertion-runner.js';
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
async function check(a: Assertion, driver: Driver, opts: AssertionRunnerOptions = {}): Promise<AssertionOutcome> {
  const clock = new FakeClock();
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
  for (const o of [{ timeoutMs: -1 }, { timeoutMs: NaN }, { pollMs: Infinity }, { stableCapMs: -5 }]) {
    assert.throws(() => createAssertionRunner(o), RangeError, JSON.stringify(o));
  }
});

test('with the real clock, a ref\'d handle keeps the process alive while an assertion waits', () => {
  // A child process whose only pending work is the assertion's poll sleep on the (unref'd) real
  // clock and a driver that holds no handles. Without the keep-alive it would exit mid-wait.
  const runner = new URL('./assertion-runner.js', import.meta.url).href;
  const budget = new URL('./budget.js', import.meta.url).href;
  const script = `
    const { createAssertionRunner } = await import(${JSON.stringify(runner)});
    const { systemClock } = await import(${JSON.stringify(budget)});
    const frame = { screenshot: new Uint8Array(), foregroundApp: 'a', takenAt: 0, stable: true, waitedMs: 0, polls: 1,
      hierarchy: [{ index: 0, role: 'text', text: 'Loading', bounds: { x: 0, y: 0, width: 10, height: 10 }, enabled: true, children: [] }] };
    let calls = 0;
    const driver = { waitForStable: async () => { calls++; return frame; } };
    const r = await createAssertionRunner({ timeoutMs: 400, pollMs: 100 })({ visible: 'Home' },
      { driver, clock: systemClock, signal: new AbortController().signal, source: { file: 't', flows: [] } });
    console.log(JSON.stringify({ passed: r.passed, calls, active: process.getActiveResourcesInfo().filter((x) => x === 'Timeout').length }));
  `;
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(out.status, 0, `exit ${out.status}: ${out.stderr}`);
  const res = JSON.parse(out.stdout.trim()) as { passed: boolean; calls: number; active: number };
  assert.equal(res.passed, false);
  assert.ok(res.calls > 1, `polled ${res.calls} times`);
  assert.equal(res.active, 0, 'the keep-alive is cleared after the wait');
});
