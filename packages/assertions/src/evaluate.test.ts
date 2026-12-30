import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseHierarchy, type Driver, type Observation, type UiNode } from '@apollo-run/devices';
import type { Assertion } from '@apollo-run/spec';
import { evaluateAssertion, waitForAssertion, type Observer, readText } from './evaluate.js';
import { SelectorSyntaxError } from './selector.js';
import { node } from './test-helpers.js';

const obs = (hierarchy: UiNode[], foregroundApp = 'com.example.app'): Observation => ({
  screenshot: new Uint8Array(), hierarchy, foregroundApp, takenAt: 0, screen: { width: 1080, height: 2400 },
});

const screen = obs([
  node({ text: 'Home' }),
  node({ id: 'total', text: ' $42.00 ' }),
  node({ id: 'remember', label: 'Remember me', role: 'checkbox', checked: true }),
  node({ id: 'news', label: 'Newsletter', role: 'checkbox', checked: false }),
  node({ id: 'terms', label: 'Terms', role: 'checkbox' }),
]);

const cases: Array<[string, Assertion, boolean, RegExp]> = [
  ['visible passes', { visible: 'Home' }, true, /is visible \(1 match\)/],
  ['visible fails', { visible: 'Login' }, false, /"Login" is not visible/],
  ['not_visible passes', { not_visible: 'Login' }, true, /is not visible/],
  ['not_visible fails', { not_visible: 'Home' }, false, /"Home" is visible/],
  ['text_equals passes (trimmed)', { text_equals: { target: 'id:total', value: '$42.00' } }, true, /has text/],
  ['text_equals fails with actual text', { text_equals: { target: 'id:total', value: '$41.00' } }, false, /has text "\$42\.00", expected "\$41\.00"/],
  ['text_equals fails when target missing', { text_equals: { target: 'id:nope', value: 'x' } }, false, /not visible/],
  ['app_in_foreground passes', { app_in_foreground: 'com.example.app' }, true, /in the foreground/],
  ['app_in_foreground fails', { app_in_foreground: 'com.other' }, false, /foreground app is "com.example.app", expected "com.other"/],
  ['checked passes', { checked: 'Remember me' }, true, /is checked/],
  ['checked fails when false', { checked: 'id:news' }, false, /is not checked/],
  ['checked fails when absent', { checked: 'Terms' }, false, /is not checked/],
  ['checked fails when missing', { checked: 'Nope' }, false, /is not visible/],
];
for (const [name, a, passed, reason] of cases) {
  test(`evaluateAssertion: ${name}`, () => {
    const r = evaluateAssertion(a, screen);
    assert.equal(r.passed, passed);
    assert.match(r.reason, reason);
  });
}

test('evaluateAssertion: malformed selector throws SelectorSyntaxError', () => {
  assert.throws(() => evaluateAssertion({ visible: 'role:' }, screen), SelectorSyntaxError);
});

/** Fake clock and a driver whose screen is a function of virtual time. */
function fakeDevice(screenAt: (t: number) => Observation) {
  let t = 0;
  const observed: number[] = [];
  const driver: Pick<Driver, 'observe'> = { observe: async () => { observed.push(t); return screenAt(t); } };
  return { driver, observed, now: () => t, sleep: async (ms: number) => { t += ms; } };
}

const unstable = (o: Observation): Observation => ({ ...o, stable: false } as Observation);

test('Slow screen: element that appears after 2 s passes within the 5 s default', async () => {
  const d = fakeDevice((t) => obs(t >= 2000 ? [node({ text: 'Home' })] : [node({ text: 'Loading' })]));
  const r = await waitForAssertion(d.driver, { visible: 'Home' }, { now: d.now, sleep: d.sleep });
  assert.equal(r.passed, true);
  assert.equal(r.elapsedMs, 2100); // polls at 0, 300, ..., 2100
  assert.equal(r.attempts, 8);
});

test('timeout: fails after timeoutMs with the last reason, polling up to the deadline', async () => {
  const d = fakeDevice(() => obs([node({ text: 'Loading' })]));
  const r = await waitForAssertion(d.driver, { visible: 'Home' }, { timeoutMs: 1000, pollMs: 300, now: d.now, sleep: d.sleep });
  assert.equal(r.passed, false);
  assert.deepEqual(d.observed, [0, 300, 600, 900, 1000]);
  assert.equal(r.attempts, 5);
  assert.equal(r.elapsedMs, 1000);
  assert.match(r.reason, /"Home" is not visible after 1000 ms \(5 attempts\)/);
});

test('not_visible waits for an element to go away', async () => {
  const d = fakeDevice((t) => obs(t < 600 ? [node({ text: 'Spinner' })] : [node({ text: 'Home' })]));
  const r = await waitForAssertion(d.driver, { not_visible: 'Spinner' }, { now: d.now, sleep: d.sleep });
  // Absent at 600, confirmed at 900.
  assert.deepEqual([r.passed, r.attempts, r.elapsedMs], [true, 4, 900]);
});

test('real timers: short poll and timeout', async () => {
  const start = Date.now();
  const driver: Pick<Driver, 'observe'> = {
    observe: async () => obs(Date.now() - start >= 40 ? [node({ text: 'Home' })] : []),
  };
  const r = await waitForAssertion(driver, { visible: 'Home' }, { timeoutMs: 2000, pollMs: 10 });
  assert.equal(r.passed, true);
  assert.ok(r.attempts > 1);
});

test('abort rejects with the signal reason and stops polling', async () => {
  const ac = new AbortController();
  let calls = 0;
  const driver: Pick<Driver, 'observe'> = { observe: async () => { if (++calls === 2) ac.abort(new Error('stop')); return obs([]); } };
  await assert.rejects(waitForAssertion(driver, { visible: 'Home' }, { pollMs: 5, signal: ac.signal }), /stop/);
  assert.equal(calls, 2);
});

test('malformed selector throws before the device is observed', async () => {
  let calls = 0;
  const driver: Pick<Driver, 'observe'> = { observe: async () => { calls++; return obs([]); } };
  await assert.rejects(waitForAssertion(driver, { checked: 'id:' }), SelectorSyntaxError);
  assert.equal(calls, 0);
});

test('No LLM call: evaluation takes no model client and only observes the device', async () => {
  // API: neither entry point accepts a model or provider; the only device call is observe().
  assert.equal(evaluateAssertion.length, 2);
  const used: string[] = [];
  const driver = new Proxy({} as Driver, {
    get: (_t, prop) => {
      used.push(String(prop));
      return prop === 'observe' ? async () => screen : () => { throw new Error(`unexpected ${String(prop)}`); };
    },
  });
  const steps: Assertion[] = [{ visible: 'Home' }, { checked: 'Remember me' }, { app_in_foreground: 'com.example.app' }];
  for (const a of steps) assert.equal((await waitForAssertion(driver, a)).passed, true);
  assert.deepEqual(new Set(used), new Set(['observe']));
  // Package: no dependency on a model provider or the agent.
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { dependencies: Record<string, string> };
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), ['@apollo-run/devices', '@apollo-run/spec']);
});

test('not_visible: an empty hierarchy is no reading; fails at the deadline with "hierarchy empty"', async () => {
  assert.deepEqual(evaluateAssertion({ not_visible: 'Error' }, obs([])), { passed: false, reason: 'hierarchy empty' });
  const d = fakeDevice(() => obs([]));
  const r = await waitForAssertion(d.driver, { not_visible: 'Error' }, { timeoutMs: 1000, now: d.now, sleep: d.sleep });
  assert.equal(r.passed, false);
  assert.match(r.reason, /^hierarchy empty after 1000 ms/);
});

test('not_visible: needs two consecutive non-empty readings without it, pollMs apart', async () => {
  // Not rendered at 0, empty at 300, rendered at 600 without the error, error flashes at 900.
  const at = (t: number): UiNode[] => t === 0 ? [] : t === 300 ? [node({ text: 'Home' })] : t === 600 ? [node({ text: 'Error' })] : [node({ text: 'Home' })];
  const d = fakeDevice((t) => obs(at(t)));
  const r = await waitForAssertion(d.driver, { not_visible: 'Error' }, { now: d.now, sleep: d.sleep });
  assert.equal(r.passed, true);
  assert.deepEqual(d.observed, [0, 300, 600, 900, 1200]);
  // A single absent reading at the deadline is not enough, and is no verdict.
  const d2 = fakeDevice((t) => obs(t < 1000 ? [node({ text: 'Error' })] : [node({ text: 'Home' })]));
  const r2 = await waitForAssertion(d2.driver, { not_visible: 'Error' }, { timeoutMs: 1000, now: d2.now, sleep: d2.sleep });
  assert.deepEqual([r2.passed, r2.unconfirmed], [false, true]);
  assert.match(r2.reason, /not yet confirmed after 1000 ms/);
});

test('a pass pending confirmation near the deadline gets one full poll interval past it', async () => {
  // not_visible: absent at 900 of 1000; the sleep is not cut to 100 ms, so the reading at 1200 is
  // pollMs later and confirms it.
  const d = fakeDevice((t) => obs(t < 900 ? [node({ text: 'Error' })] : [node({ text: 'Home' })]));
  const r = await waitForAssertion(d.driver, { not_visible: 'Error' }, { timeoutMs: 1000, now: d.now, sleep: d.sleep });
  assert.deepEqual([r.passed, r.unconfirmed, r.elapsedMs], [true, undefined, 1200]);
  assert.deepEqual(d.observed, [0, 300, 600, 900, 1200]);
  // The error is back at 1200: a plain failure on that reading, not an unconfirmed pass.
  const d2 = fakeDevice((t) => obs(t === 900 ? [node({ text: 'Home' })] : [node({ text: 'Error' })]));
  const r2 = await waitForAssertion(d2.driver, { not_visible: 'Error' }, { timeoutMs: 1000, now: d2.now, sleep: d2.sleep });
  assert.deepEqual([r2.passed, r2.unconfirmed, r2.last?.hierarchy[0]?.text], [false, undefined, 'Error']);
  assert.match(r2.reason, /^"Error" is visible \(1 match\) after 1200 ms/);
  // An unstable pass at 900 is confirmed by the reading at 1200.
  const d3 = fakeDevice((t) => (t < 900 ? obs([node({ text: 'Loading' })]) : unstable(obs([node({ text: 'Home' })]))));
  const r3 = await waitForAssertion(d3.driver, { visible: 'Home' }, { timeoutMs: 1000, now: d3.now, sleep: d3.sleep });
  assert.deepEqual([r3.passed, r3.elapsedMs], [true, 1200]);
  // The confirming observe is given the time to the extended deadline (timeoutMs + pollMs).
  const budgets: Array<number | undefined> = [];
  let t = 0;
  const seen: Observer = { observe: async (_s, budgetMs) => { budgets.push(budgetMs); return obs([node({ text: t < 900 ? 'Error' : 'Home' })]); } };
  const r4 = await waitForAssertion(seen, { not_visible: 'Error' }, { timeoutMs: 1000, now: () => t, sleep: async (ms) => { t += ms; } });
  assert.equal(r4.passed, true);
  assert.deepEqual(budgets, [1000, 700, 400, 100, 100]);
});

test('transient observe errors are retried until the deadline; only abort rethrows', async () => {
  let calls = 0;
  const flaky: Pick<Driver, 'observe'> = {
    observe: async () => { if (++calls === 1) throw new Error('transient'); return obs([node({ text: 'Home' })]); },
  };
  const r = await waitForAssertion(flaky, { visible: 'Home' }, { pollMs: 1 });
  assert.deepEqual([r.passed, r.attempts], [true, 2]);
  const d = fakeDevice(() => { throw new Error('adb gone'); });
  const r2 = await waitForAssertion(d.driver, { visible: 'Home' }, { timeoutMs: 600, now: d.now, sleep: d.sleep });
  assert.equal(r2.passed, false);
  assert.equal(r2.attempts, 3);
  assert.match(r2.reason, /^observe failed: adb gone after 600 ms/);
});

test('a hung observe is cut off at max(timeoutMs, finalReadingMs) and fails with "timed out"', async () => {
  let seen: AbortSignal | undefined;
  const hung: Pick<Driver, 'observe'> = { observe: (s) => { seen = s; return new Promise(() => {}); } };
  for (const [timeoutMs, finalReadingMs, cut] of [[50, 0, 50], [50, 120, 120]] as const) {
    seen = undefined;
    const t0 = Date.now();
    const r = await waitForAssertion(hung, { visible: 'X' }, { timeoutMs, finalReadingMs });
    const took = Date.now() - t0;
    assert.ok(took >= cut - 5 && took < cut + 900, `${timeoutMs}/${finalReadingMs}: took ${took} ms`);
    assert.equal(r.passed, false);
    assert.match(r.reason, /timed out/);
    assert.equal((seen as AbortSignal | undefined)?.aborted, true);
  }
  // Caller abort during a hung observe still rejects with the caller's reason.
  const ac = new AbortController();
  setTimeout(() => ac.abort(new Error('stop')), 10);
  await assert.rejects(waitForAssertion(hung, { visible: 'X' }, { timeoutMs: 5000, signal: ac.signal }), /stop/);
});

test('timeoutMs must be finite and > 0, pollMs and finalReadingMs finite and >= 0', async () => {
  const d = fakeDevice(() => obs([]));
  for (const opts of [
    { timeoutMs: 0 }, { timeoutMs: NaN }, { timeoutMs: -1 }, { timeoutMs: Infinity }, { pollMs: NaN }, { pollMs: -5 },
    { finalReadingMs: -1 }, { finalReadingMs: Infinity },
  ]) {
    await assert.rejects(waitForAssertion(d.driver, { visible: 'X' }, opts), RangeError, JSON.stringify(opts));
  }
  assert.deepEqual(d.observed, []);
  const ok = fakeDevice(() => obs([node({ text: 'X' })]));
  assert.equal((await waitForAssertion(ok.driver, { visible: 'X' }, { timeoutMs: 1, pollMs: 0, now: ok.now, sleep: ok.sleep })).passed, true);
});

/** Fake clock with timers that fire as time advances; `observe` takes `observeMs` and honours its signal. */
function slowDevice(screen: Observation, observeMs: number | ((read: number) => number)) {
  let t = 0;
  let id = 0;
  const pending = new Map<number, { at: number; fn: () => void }>();
  const advance = (ms: number): void => {
    t += ms;
    for (const [k, tm] of [...pending].sort((a, b) => a[1].at - b[1].at)) {
      if (tm.at > t) break;
      pending.delete(k);
      tm.fn();
    }
  };
  const timers = {
    setTimeout: (fn: () => void, ms: number): unknown => { pending.set(++id, { at: t + ms, fn }); return id; },
    clearTimeout: (h: unknown): void => { pending.delete(h as number); },
  };
  const budgets: number[] = [];
  const observed: number[] = [];
  const driver: Observer = {
    observe: async (signal, budgetMs) => {
      observed.push(t);
      budgets.push(budgetMs!);
      advance(typeof observeMs === 'number' ? observeMs : observeMs(observed.length - 1));
      signal?.throwIfAborted();
      return screen;
    },
  };
  return { driver, observed, budgets, timers, now: () => t, sleep: async (ms: number) => { advance(ms); } };
}

test('final reading: an observe that takes 300 ms still reads at the deadline, so a failing assertion fails', async () => {
  const d = slowDevice(obs([node({ text: 'Loading' })]), 300);
  const r = await waitForAssertion(d.driver, { visible: 'Home' }, { timeoutMs: 1000, pollMs: 300, now: d.now, sleep: d.sleep, timers: d.timers });
  assert.equal(r.passed, false);
  assert.deepEqual(d.observed, [0, 600, 1000]); // 0-300, sleep, 600-900, sleep 100, 1000-1300
  assert.deepEqual(d.budgets, [1000, 400, 0]); // told the time left; abandoned only after max(left, 1000 ms)
  assert.deepEqual([r.readings, r.lastWasReading, r.attempts, r.elapsedMs], [3, true, 3, 1300]);
  assert.match(r.reason, /"Home" is not visible after 1300 ms \(3 attempts\)/);
  // Without the floor the last observe has 0 ms and times out: no reading.
  const d0 = slowDevice(obs([node({ text: 'Loading' })]), 300);
  const r0 = await waitForAssertion(d0.driver, { visible: 'Home' },
    { timeoutMs: 1000, pollMs: 300, finalReadingMs: 0, now: d0.now, sleep: d0.sleep, timers: d0.timers });
  assert.deepEqual([r0.passed, r0.lastWasReading], [false, false]);
  assert.match(r0.reason, /^observe timed out after/);
  // An observe slower than the floor, and than the earlier ones, is still abandoned (at start + floor).
  const d2 = slowDevice(obs([node({ text: 'Loading' })]), (read) => (read < 2 ? 100 : 300));
  const r2 = await waitForAssertion(d2.driver, { visible: 'Home' },
    { timeoutMs: 1000, pollMs: 300, finalReadingMs: 200, now: d2.now, sleep: d2.sleep, timers: d2.timers });
  assert.equal(r2.lastWasReading, false);
  assert.match(r2.reason, /^observe timed out after/);
});

test('final reading: a screen that takes longer than the floor every time still ends failed, not error', async () => {
  const d = slowDevice(obs([node({ text: 'Loading' })]), 1800);
  const r = await waitForAssertion(d.driver, { visible: 'Home' }, { now: d.now, sleep: d.sleep, timers: d.timers });
  // The last read starts 800 ms before the deadline and gets 1.5 times the slowest before it.
  assert.deepEqual([r.passed, r.lastWasReading, r.readings, r.elapsedMs], [false, true, 3, 6000]);
  assert.match(r.reason, /^"Home" is not visible after/);
});

test('final reading: the floor follows slow reads up to 15 s only', async () => {
  // A 12 s read, then one that starts 700 ms before the deadline: 1.5 times 12 s is over the cap.
  for (const [last, read] of [[14_000, true], [16_000, false]] as const) {
    const d = slowDevice(obs([node({ text: 'Loading' })]), (n) => (n === 0 ? 12_000 : last));
    const r = await waitForAssertion(d.driver, { visible: 'Home' }, { timeoutMs: 13_000, now: d.now, sleep: d.sleep, timers: d.timers });
    assert.deepEqual([r.passed, r.lastWasReading, r.readings], [false, read, read ? 2 : 1], `${last} ms`);
  }
});

test('a screen read only in part is not said to lack an element', () => {
  const part = { ...obs([node({ text: 'Loading' })]), hierarchyTruncated: true };
  const cases = [{ visible: 'Home' }, { text_equals: { target: 'Home', value: 'x' } }, { checked: 'Home' }, { unchecked: 'Home' }, { enabled: 'Home' }, { disabled: 'Home' }] as const;
  for (const assertion of cases) {
    const r = evaluateAssertion(assertion, part);
    assert.deepEqual([r.passed, r.noReading, r.reason], [false, undefined, '"Home" was not found in the part of the screen that was read'], JSON.stringify(assertion));
  }
  // `remember` reads the same screen.
  assert.equal(readText('Home', part).reason, '"Home" was not found in the part of the screen that was read');
  assert.equal(readText('Home', obs([node({ text: 'Loading' })])).reason, '"Home" is not visible');
  // What was read and matches is judged as on any screen.
  assert.equal(evaluateAssertion({ visible: 'Loading' }, part).passed, true);
});

test('checked and text_equals fail on an ambiguous selector, listing up to 3 matches', () => {
  const boxes = obs([1, 2, 3, 4].map((i) => node({ role: 'checkbox', label: `Opt ${i}`, checked: i === 2 })));
  const r = evaluateAssertion({ checked: 'role:checkbox' }, boxes);
  assert.equal(r.passed, false);
  assert.match(r.reason, /ambiguous selector \(4 matches\): checkbox "Opt 1", checkbox "Opt 2", checkbox "Opt 3", \.\.\.$/);
  const t = evaluateAssertion({ text_equals: { target: 'role:checkbox', value: 'Opt 1' } }, boxes);
  assert.match(t.reason, /ambiguous selector \(4 matches\)/);
  assert.equal(evaluateAssertion({ checked: 'Opt 2' }, boxes).passed, true);
});

test('text_equals passes when text or label equals the value', () => {
  // iOS text field: label "Name", value "Ada".
  const f = obs(parseHierarchy(JSON.stringify([{ uuid: 'a', elementType: 49, label: 'Name', value: 'Ada', bounds: [0, 0, 100, 40] }]), 'ios'));
  assert.equal(evaluateAssertion({ text_equals: { target: 'Name', value: 'Name' } }, f).passed, true);
  assert.equal(evaluateAssertion({ text_equals: { target: 'Name', value: 'Ada' } }, f).passed, true);
  const r = evaluateAssertion({ text_equals: { target: 'Name', value: 'Bob' } }, f);
  assert.equal(r.passed, false);
  assert.match(r.reason, /has text "Ada" \/ "Name", expected "Bob"/);
  // iOS switch: its value "1" is its on/off state, not text.
  const sw = obs(parseHierarchy(JSON.stringify([{ uuid: 'b', elementType: 40, label: 'Wi-Fi', value: '1', bounds: [0, 0, 100, 40] }]), 'ios'));
  assert.equal(evaluateAssertion({ text_equals: { target: 'Wi-Fi', value: 'Wi-Fi' } }, sw).passed, true);
  assert.equal(evaluateAssertion({ text_equals: { target: 'Wi-Fi', value: '1' } }, sw).passed, false);
});

test('text_equals compares NFC-normalized text', () => {
  const o = obs([node({ id: 'name', text: 'Jose\u0301' })]);
  assert.equal(evaluateAssertion({ text_equals: { target: 'id:name', value: 'Jos\u00e9' } }, o).passed, true);
});

test('a pass on a frame that was not stable needs a confirming second reading', async () => {
  // Unstable Home at 0, Loading at 300 (stable), Home at 600 (stable): passes at 600, not 0.
  const d = fakeDevice((t) => (t === 0 ? unstable(obs([node({ text: 'Home' })])) : obs([node({ text: t === 300 ? 'Loading' : 'Home' })])));
  const r = await waitForAssertion(d.driver, { visible: 'Home' }, { now: d.now, sleep: d.sleep });
  assert.deepEqual([r.passed, r.attempts, r.elapsedMs], [true, 3, 600]);
  // Two unstable frames that both pass confirm each other.
  const d2 = fakeDevice(() => unstable(obs([node({ text: 'Home' })])));
  const r2 = await waitForAssertion(d2.driver, { visible: 'Home' }, { now: d2.now, sleep: d2.sleep });
  assert.deepEqual([r2.passed, r2.attempts], [true, 2]);
  // A lone unstable pass at the deadline is not enough: unconfirmed, not failed.
  const d3 = fakeDevice((t) => (t < 1000 ? obs([node({ text: 'Loading' })]) : unstable(obs([node({ text: 'Home' })]))));
  const r3 = await waitForAssertion(d3.driver, { visible: 'Home' }, { timeoutMs: 1000, now: d3.now, sleep: d3.sleep });
  assert.deepEqual([r3.passed, r3.unconfirmed], [false, true]);
  assert.match(r3.reason, /once on a frame that was not stable, not yet confirmed after 1000 ms/);
});

test('readings count only non-empty hierarchies, except for app_in_foreground', async () => {
  const d = fakeDevice(() => obs([]));
  const r = await waitForAssertion(d.driver, { visible: 'Home' }, { timeoutMs: 600, now: d.now, sleep: d.sleep });
  assert.deepEqual([r.passed, r.attempts, r.readings, r.lastWasReading, r.last], [false, 3, 0, false, undefined]);
  const r2 = await waitForAssertion(fakeDevice(() => obs([])).driver, { app_in_foreground: 'com.example.app' });
  assert.deepEqual([r2.passed, r2.readings, r2.lastWasReading], [true, 1, true]);
  // A reading, then the driver fails: the last attempt was no reading, the last reading is kept.
  const d3 = fakeDevice((t) => { if (t > 0) throw new Error('adb gone'); return obs([node({ text: 'Loading' })]); });
  const r3 = await waitForAssertion(d3.driver, { visible: 'Home' }, { timeoutMs: 600, now: d3.now, sleep: d3.sleep });
  assert.deepEqual([r3.passed, r3.readings, r3.lastWasReading], [false, 1, false]);
  assert.equal(r3.last?.hierarchy[0]?.text, 'Loading');
});

test('the observe deadline runs on the injected timers, not the global setTimeout', async () => {
  const pending: Array<{ fn: () => void; ms: number }> = [];
  const timers = { setTimeout: (fn: () => void, ms: number) => { pending.push({ fn, ms }); return pending.length; }, clearTimeout: () => {} };
  const hung: Pick<Driver, 'observe'> = { observe: () => new Promise(() => {}) };
  let t = 0;
  const p = waitForAssertion(hung, { visible: 'X' }, { timeoutMs: 60_000, now: () => t, timers });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(pending.map((x) => x.ms), [60_000]);
  t = 60_000;
  pending[0]!.fn();
  const r = await p;
  assert.equal(r.passed, false);
  assert.match(r.reason, /observe timed out after 60000 ms/);
  // The default sleep uses them too.
  const sleeps: number[] = [];
  const auto = { setTimeout: (fn: () => void, ms: number) => { if (ms === 300) sleeps.push(ms); t += ms === 300 ? ms : 0; setImmediate(fn); return 0; }, clearTimeout: () => {} };
  let n = 0;
  t = 0;
  const flaky: Pick<Driver, 'observe'> = { observe: async () => obs([node({ text: ++n > 1 ? 'Home' : 'Loading' })]) };
  const r2 = await waitForAssertion(flaky, { visible: 'Home' }, { now: () => t, timers: auto });
  assert.deepEqual([r2.passed, r2.attempts, sleeps], [true, 2, [300]]);
});

test('quoted node text is clipped to 200 characters with "…"', () => {
  const long = 'a'.repeat(250);
  const o = obs([node({ id: 'msg', text: long }), node({ role: 'checkbox', label: long }), node({ role: 'checkbox', label: 'b' })]);
  const r = evaluateAssertion({ text_equals: { target: 'id:msg', value: 'short' } }, o);
  assert.ok(r.reason.includes(`has text "${'a'.repeat(200)}…", expected "short"`), r.reason);
  assert.ok(!r.reason.includes('a'.repeat(201)));
  const amb = evaluateAssertion({ checked: 'role:checkbox' }, o);
  assert.ok(amb.reason.includes(`checkbox "${'a'.repeat(200)}…"`), amb.reason);
});

test('scrub runs on raw text before it is trimmed, so a secret with spaces is masked', () => {
  const scrub = (s: string): string => s.split('hunter2pw ').join('${secrets.pw}');
  const o = obs([node({ id: 'f', text: 'hunter2pw ' })]);
  const r = evaluateAssertion({ text_equals: { target: 'id:f', value: 'other' } }, o, { scrub });
  assert.match(r.reason, /has text "\$\{secrets\.pw\}", expected "other"/);
  // Matching still uses the raw text.
  const ok = evaluateAssertion({ text_equals: { target: 'id:f', value: 'hunter2pw ' } }, o, { scrub });
  assert.equal(ok.passed, true);
  assert.ok(!ok.reason.includes('hunter2pw'));
});

const controls = obs([
  node({ id: 'news', label: 'Newsletter', role: 'checkbox', checked: false }),
  node({ id: 'remember', label: 'Remember me', role: 'checkbox', checked: true }),
  node({ id: 'terms', label: 'Terms', role: 'checkbox' }),
  node({ id: 'pay', label: 'Pay', role: 'button', enabled: false }),
  node({ id: 'back', label: 'Back', role: 'button' }),
]);

const stateCases: Array<[string, Assertion, boolean, RegExp]> = [
  ['unchecked passes when off', { unchecked: 'id:news' }, true, /is unchecked/],
  ['unchecked fails when on', { unchecked: 'id:remember' }, false, /is checked/],
  ['unchecked fails on a control without the state', { unchecked: 'id:terms' }, false, /is not a checkbox, switch or radio button/],
  ['unchecked fails when missing', { unchecked: 'id:nope' }, false, /is not visible/],
  ['enabled passes', { enabled: 'id:back' }, true, /is enabled/],
  ['enabled fails when disabled', { enabled: 'id:pay' }, false, /is disabled/],
  ['disabled passes', { disabled: 'id:pay' }, true, /is disabled/],
  ['disabled fails when enabled', { disabled: 'id:back' }, false, /is enabled/],
  ['disabled fails when missing', { disabled: 'id:nope' }, false, /is not visible/],
  ['enabled fails on an ambiguous selector', { enabled: 'role:button' }, false, /ambiguous selector \(2 matches\)/],
];
for (const [name, a, passed, reason] of stateCases) {
  test(`evaluateAssertion: ${name}`, () => {
    const r = evaluateAssertion(a, controls);
    assert.equal(r.passed, passed, r.reason);
    assert.match(r.reason, reason);
  });
}

test('a control whose parent is disabled is disabled, as a Compose button\'s text is', () => {
  const label = node({ text: 'Pay' });
  const button = node({ role: 'view', clickable: true, enabled: false, children: [label.index] });
  const compose = obs([button, label]);
  assert.equal(evaluateAssertion({ enabled: 'Pay' }, compose).passed, false);
  assert.equal(evaluateAssertion({ disabled: 'Pay' }, compose).passed, true);
});

test('app_in_foreground with an id per platform takes the device platform\'s', async () => {
  const both: Assertion = { app_in_foreground: { android: 'com.other', ios: 'com.example.app' } };
  assert.equal(evaluateAssertion(both, screen, { platform: 'ios' }).passed, true);
  assert.match(evaluateAssertion(both, screen, { platform: 'android' }).reason, /expected "com.other"/);
  assert.equal((await waitForAssertion({ observe: async () => screen }, both, { platform: 'ios' })).passed, true);
  let calls = 0;
  const driver: Pick<Driver, 'observe'> = { observe: async () => { calls++; return screen; } };
  await assert.rejects(waitForAssertion(driver, both), /platform of the device is not known/);
  await assert.rejects(waitForAssertion(driver, { app_in_foreground: { android: 'a' } }, { platform: 'ios' }), /no app id for ios/);
  assert.equal(calls, 0);
});

test('not_visible: a hierarchy that holds only part of the screen is no reading', async () => {
  const part = { ...obs([node({ text: 'Home' })]), hierarchyTruncated: true };
  const r = evaluateAssertion({ not_visible: 'Login' }, part);
  assert.deepEqual([r.passed, r.noReading], [false, true]);
  assert.match(r.reason, /cannot tell whether "Login" is visible: the screen was read only in part/);
  // What is in the part that was read counts, for and against.
  assert.equal(evaluateAssertion({ not_visible: 'Home' }, part).noReading, undefined);
  assert.equal(evaluateAssertion({ visible: 'Home' }, part).passed, true);
  const d = fakeDevice(() => part);
  const waited = await waitForAssertion(d.driver, { not_visible: 'Login' }, { timeoutMs: 600, now: d.now, sleep: d.sleep });
  assert.deepEqual([waited.passed, waited.readings, waited.lastWasReading, waited.unconfirmed], [false, 0, false, undefined]);
  // A whole read after partial ones still passes, on its own two readings.
  const later = fakeDevice((t) => (t < 300 ? part : obs([node({ text: 'Home' })])));
  const passed = await waitForAssertion(later.driver, { not_visible: 'Login' }, { timeoutMs: 1500, now: later.now, sleep: later.sleep });
  assert.deepEqual([passed.passed, passed.attempts], [true, 3]);
});
