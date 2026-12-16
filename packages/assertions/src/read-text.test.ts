import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Driver, Observation, UiNode } from '@apollo-run/devices';
import { readText, waitForText } from './evaluate.js';
import { SelectorSyntaxError } from './selector.js';
import { node } from './test-helpers.js';

const obs = (hierarchy: UiNode[], extra: Partial<Observation> & { stable?: boolean } = {}): Observation => ({
  screenshot: new Uint8Array(), hierarchy, foregroundApp: 'com.example.app', takenAt: 0, screen: { width: 1080, height: 2400 }, ...extra,
} as Observation);

function fakeDevice(screenAt: (t: number) => Observation) {
  let t = 0;
  const driver: Pick<Driver, 'observe'> = { observe: async () => screenAt(t) };
  return { driver, now: () => t, sleep: async (ms: number) => { t += ms; } };
}

test('readText: the one match\'s text, trimmed and NFC-normalized; the label when the text is empty', () => {
  assert.deepEqual(readText('id:code', obs([node({ id: 'code', text: '  48 21́ ' })])).value, '48 21́'.normalize('NFC'));
  assert.equal(readText('id:code', obs([node({ id: 'code', text: '  ', label: 'Pair 1234' })])).value, 'Pair 1234');
});

test('readText: no match, several matches, no text, empty hierarchy all fail without a value', () => {
  const none = readText('id:code', obs([node({ id: 'other', text: 'x' })]));
  assert.deepEqual([none.passed, none.value], [false, undefined]);
  assert.match(none.reason, /"id:code" is not visible/);
  const two = readText('Code', obs([node({ text: 'Code' }), node({ text: 'Code' })]));
  assert.match(two.reason, /ambiguous selector \(2 matches\)/);
  assert.match(readText('id:code', obs([node({ id: 'code' })])).reason, /"id:code" has no text/);
  assert.match(readText('id:code', obs([])).reason, /hierarchy empty/);
});

test('readText: messages never quote screen text, on a read or on an ambiguous match', () => {
  const r = readText('id:pw', obs([node({ id: 'pw', text: 'hunter2' })]));
  assert.equal(r.value, 'hunter2');
  assert.equal(r.reason, '"id:pw" has text (7 characters)');
  const two = readText('contains:code', obs([node({ id: 'a', text: 'code 4821' }), node({ text: 'code 9930' })]));
  assert.doesNotMatch(two.reason, /4821|9930/);
  assert.match(two.reason, /ambiguous selector \(2 matches\): \S+#a, \S+$/);
  const ids = readText('contains:code', obs([node({ id: 'pw-1', text: 'code' }), node({ id: 'pw-2', text: 'code' })]), { scrub: (s) => s.replaceAll('pw', '***') });
  assert.match(ids.reason, /#\*\*\*-1, \S+#\*\*\*-2$/, 'ids go through scrub');
});

test('waitForText waits for the element and returns its value', async () => {
  const d = fakeDevice((t) => obs(t >= 600 ? [node({ id: 'code', text: '4821' })] : [node({ text: 'Loading' })]));
  const r = await waitForText(d.driver, 'id:code', { now: d.now, sleep: d.sleep });
  assert.equal(r.passed, true);
  assert.equal(r.value, '4821');
  assert.equal(r.elapsedMs, 600);
});

test('waitForText: an unstable frame needs the next reading; the confirming value wins', async () => {
  const d = fakeDevice((t) => (t < 300
    ? obs([node({ id: 'code', text: '48' })], { stable: false })
    : obs([node({ id: 'code', text: '4821' })])));
  const r = await waitForText(d.driver, 'id:code', { now: d.now, sleep: d.sleep });
  assert.equal(r.value, '4821');
  assert.equal(r.attempts, 2);
});

test('waitForText times out with the last reason and no value; a bad selector throws first', async () => {
  const d = fakeDevice(() => obs([node({ text: 'Code' }), node({ text: 'Code' })]));
  const r = await waitForText(d.driver, 'Code', { timeoutMs: 600, now: d.now, sleep: d.sleep });
  assert.equal(r.passed, false);
  assert.equal(r.value, undefined);
  assert.match(r.reason, /ambiguous selector \(2 matches\).* after 600 ms/);
  await assert.rejects(waitForText(d.driver, 'role:', {}), SelectorSyntaxError);
});

test('waitForText: unstable frames that read different values do not confirm each other', async () => {
  const d = fakeDevice((t) => (t < 300 ? obs([node({ id: 'c', text: '48' })], { stable: false })
    : t < 600 ? obs([node({ id: 'c', text: '482' })], { stable: false })
      : t < 900 ? obs([node({ id: 'c', text: '4821' })], { stable: false })
        : obs([node({ id: 'c', text: '4821' })], { stable: false })));
  const r = await waitForText(d.driver, 'id:c', { now: d.now, sleep: d.sleep });
  assert.equal(r.value, '4821');
  assert.equal(r.elapsedMs, 900, 'confirmed by the second reading of 4821');
});

test('waitForText and waitForAssertion check durations before the selector', async () => {
  const d = fakeDevice(() => obs([]));
  await assert.rejects(waitForText(d.driver, 'role:', { timeoutMs: 0 }), RangeError);
});
