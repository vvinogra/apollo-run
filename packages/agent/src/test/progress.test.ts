import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DeviceInfo, Driver, DriverAction, Observation, StableObservation } from '@appolo/devices';
import { runFlashStep, type FlashEvent } from '../flash.js';
import { NoProgressGuard, screenFingerprint } from '../progress.js';
import { fakeLlm, node, observation, reply } from './support.js';

const shot = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, n]);

/** Screens come from a list (the last one repeats), one step per performed action. */
class FakeDriver implements Driver {
  readonly device: DeviceInfo = { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14' };
  readonly performed: DriverAction[] = [];
  private i = 0;
  constructor(private readonly screens: Observation[]) {}
  async observe(): Promise<Observation> { return this.screens[Math.min(this.i, this.screens.length - 1)]!; }
  async waitForStable(): Promise<StableObservation> { return { ...(await this.observe()), stable: true, waitedMs: 0, polls: 1 }; }
  async perform(action: DriverAction): Promise<void> { this.performed.push(action); this.i++; }
  async startRecording(): Promise<void> {}
  async stopRecording(): Promise<void> {}
  async dispose(): Promise<void> {}
}

const base = { plan: '[→ step]', think: 'thinking' };
const act = (action: unknown) => reply({ ...base, decision: { status: 'act', action } });
const tapSignIn = () => act({ type: 'tap', target: { description: 'the Sign in button', index: 4 } });

const button = node({ index: 4, role: 'android.widget.Button', text: 'Sign in', bounds: { x: 100, y: 200, width: 400, height: 100 } });
const clock = (time: string, n = 1): Observation => ({ ...observation([button, node({ index: 9, text: time })]), screenshot: shot(n) });
const login = (n = 1) => clock('9:41', n);
const other = (): Observation => ({ ...observation([button, node({ index: 2, text: 'Wrong password' })]), screenshot: shot(50) });

test('spec: tapping the same point 4 times with no change fails the step as stuck', async () => {
  const { llm, calls } = fakeLlm({ planner: [tapSignIn(), tapSignIn(), tapSignIn(), tapSignIn(), tapSignIn()] });
  // A new screenshot every time (cursor blink, status bar), same hierarchy: no progress.
  const driver = new FakeDriver([login(1), login(2), login(3), login(4), login(5)]);
  const events: FlashEvent[] = [];
  const res = await runFlashStep({ goal: 'Sign in', driver, llm, signal: new AbortController().signal, maxActions: 10, onEvent: (e) => events.push(e) });
  assert.equal(res.status, 'stuck');
  assert.match(res.reason, /tap at \(300, 250\) repeated 4 times with no screen change/);
  assert.equal(driver.performed.length, 4);
  assert.equal(res.actions.length, 4);
  assert.equal(calls.length, 4, 'the planner gets no turn after the guard trips');
  const stuck = events.filter((e) => e.type === 'stuck');
  assert.deepEqual(stuck, [{ type: 'stuck', reason: res.reason, noChange: 4, repeats: 4 }]);
});

test('a screen change resets the count', async () => {
  const { llm } = fakeLlm({ planner: [tapSignIn(), tapSignIn(), tapSignIn(), tapSignIn(), tapSignIn(), tapSignIn(), tapSignIn()] });
  // Taps 1-2 change nothing, tap 3 shows an error, taps 4-6 change nothing: no run reaches 4.
  const driver = new FakeDriver([login(), login(), login(), other(), other(), other(), other()]);
  const res = await runFlashStep({ goal: 'Sign in', driver, llm, signal: new AbortController().signal, maxActions: 6 });
  assert.equal(res.status, 'failed', res.reason);
  assert.match(res.reason, /max actions \(6\)/);
  assert.equal(driver.performed.length, 6);
});

test('different actions on an unchanged screen reach maxNoChange; waits count toward it', async () => {
  const { llm } = fakeLlm({
    planner: [tapSignIn(), act({ type: 'back' }), act({ type: 'wait', seconds: 0.001 }), act({ type: 'press_key', key: 'enter' }), tapSignIn()],
  });
  const driver = new FakeDriver([login()]);
  const res = await runFlashStep({ goal: 'Sign in', driver, llm, signal: new AbortController().signal, maxActions: 10 });
  assert.equal(res.status, 'stuck');
  assert.equal(res.reason, 'stuck: 4 actions in a row with no screen change');
  assert.equal(res.actions.length, 4);
  assert.equal(res.actions[2]!.action.type, 'wait');
});

test('thresholds are options, and progress: false turns the guard off', async () => {
  const taps = () => Array.from({ length: 6 }, tapSignIn);
  const off = await runFlashStep({ goal: 'Sign in', driver: new FakeDriver([login()]), llm: fakeLlm({ planner: taps() }).llm, signal: new AbortController().signal, maxActions: 5, progress: false });
  assert.equal(off.status, 'failed');
  assert.match(off.reason, /max actions \(5\)/);

  const two = await runFlashStep({ goal: 'Sign in', driver: new FakeDriver([login()]), llm: fakeLlm({ planner: taps() }).llm, signal: new AbortController().signal, maxActions: 5, progress: { maxRepeats: 2 } });
  assert.equal(two.status, 'stuck');
  assert.equal(two.actions.length, 2);

  await assert.rejects(runFlashStep({ goal: 'x', driver: new FakeDriver([login()]), llm: fakeLlm({}).llm, signal: new AbortController().signal, maxActions: 5, progress: { maxNoChange: 0 } }), RangeError);
});

test('the fingerprint ignores screenshots, clock times and progress indicators, not real changes', () => {
  assert.equal(screenFingerprint(clock('9:41', 1)), screenFingerprint(clock('10:02 PM', 2)));
  assert.equal(screenFingerprint(clock('Updated 09:41:05')), screenFingerprint(clock('Updated 09:42:17')));
  assert.notEqual(screenFingerprint(clock('9:41')), screenFingerprint(clock('Sign in failed')));
  assert.notEqual(screenFingerprint(login()), screenFingerprint(other()));

  const loading = (pct: string) => observation([button, node({ index: 3, role: 'android.widget.ProgressBar', text: pct, label: `Loading ${pct}` })]);
  assert.equal(screenFingerprint(loading('10%')), screenFingerprint(loading('70%')));

  const focused = observation([button, node({ index: 9, text: '9:41', focused: true })]);
  assert.notEqual(screenFingerprint(clock('9:41')), screenFingerprint(focused));

  // No hierarchy: the screenshot is all there is.
  const empty = (n: number): Observation => ({ ...observation([]), screenshot: shot(n) });
  assert.equal(screenFingerprint(empty(1)), screenFingerprint(empty(1)));
  assert.notEqual(screenFingerprint(empty(1)), screenFingerprint(empty(2)));
});

test('NoProgressGuard: waits neither count as nor break identical actions', () => {
  const g = new NoProgressGuard({ maxNoChange: 10, maxRepeats: 3 });
  const tap = { action: { type: 'tap' as const, target: { x: 1, y: 2 } } };
  const wait = { action: { type: 'wait' as const, ms: 10 } };
  assert.equal(g.record([tap], 'a', 'a'), undefined);
  assert.equal(g.record([wait], 'a', 'a'), undefined);
  assert.equal(g.record([wait], 'a', 'a'), undefined);
  assert.equal(g.record([tap], 'a', 'a'), undefined);
  assert.equal(g.record([tap], 'a', 'b'), undefined, 'a change resets');
  assert.equal(g.record([tap], 'b', 'b'), undefined);
  assert.equal(g.record([tap], 'b', 'b'), undefined);
  assert.deepEqual(g.record([wait, tap], 'b', 'b'), { reason: 'stuck: tap at (1, 2) repeated 3 times with no screen change', noChange: 4, repeats: 3 });
  // The same point with a different selector is a different action.
  const h = new NoProgressGuard({ maxNoChange: 10, maxRepeats: 2 });
  assert.equal(h.record([{ ...tap, selector: { index: 1 } }], 'a', 'a'), undefined);
  assert.equal(h.record([{ ...tap, selector: { index: 2 } }], 'a', 'a'), undefined);
});
