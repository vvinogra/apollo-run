import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Driver, Observation, UiNode } from '@appolo/devices';
import type { Assertion } from '@appolo/spec';
import { evaluateAssertion, waitForAssertion } from './evaluate.js';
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
  const d = fakeDevice((t) => obs(t < 600 ? [node({ text: 'Spinner' })] : []));
  const r = await waitForAssertion(d.driver, { not_visible: 'Spinner' }, { now: d.now, sleep: d.sleep });
  assert.deepEqual([r.passed, r.attempts], [true, 3]);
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
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), ['@appolo/devices', '@appolo/spec']);
});
