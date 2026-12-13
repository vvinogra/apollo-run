import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DeviceInfo, Driver, DriverAction, Observation, StableObservation, UiNode } from '@appolo/devices';
import { runFlashStep, type FlashEvent, type FlashStepInput } from '../flash.js';
import { sameBounds, validateTarget } from '../validator.js';
import { fakeLlm, node, observation, reply } from './support.js';

const shot = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, n]);

/**
 * `waitForStable` serves `stable` screens (advancing after each action, the last repeating);
 * `observe` serves `live` screens and counts its calls: the loop only calls it to validate.
 */
class LiveDriver implements Driver {
  readonly device: DeviceInfo = { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14' };
  readonly performed: DriverAction[] = [];
  observes = 0;
  private i = 0;
  constructor(private readonly stable: Observation[], private readonly live: Observation[] = []) {}
  async observe(): Promise<Observation> {
    const obs = this.live[Math.min(this.observes, this.live.length - 1)];
    this.observes++;
    if (!obs) throw new Error('unexpected observe');
    return obs;
  }
  async waitForStable(): Promise<StableObservation> {
    return { ...this.stable[Math.min(this.i, this.stable.length - 1)]!, stable: true, waitedMs: 0, polls: 1 };
  }
  async perform(action: DriverAction): Promise<void> {
    this.performed.push(action);
    this.i++;
  }
  async startRecording(): Promise<void> {}
  async stopRecording(): Promise<void> {}
  async dispose(): Promise<void> {}
}

const base = { plan: '[→ step]', think: 'thinking' };
const act = (action: unknown) => reply({ ...base, decision: { status: 'act', action } });
const done = (reason = 'ok') => reply({ ...base, decision: { status: 'done', reason } });
const groundIndex = (index: number) => reply({ reason: 'matches', result: { status: 'index', index } });
const groundPoint = (x: number, y: number) => reply({ reason: 'seen', result: { status: 'point', x, y } });
const notFound = (reason = 'not there') => reply({ reason, result: { status: 'not_found' } });

const row = (index: number, text: string, y: number): UiNode =>
  node({ index, role: 'android.widget.Button', id: 'com.example:id/title', text, bounds: { x: 0, y, width: 1080, height: 200 } });
const screen = (n: number, nodes: UiNode[]): Observation => ({ ...observation(nodes), screenshot: shot(n) });

/** The list as the planner saw it: "Milk" at y 600-800, centre (540, 700). */
const listBefore = () => screen(1, [row(3, 'Bread', 400), row(4, 'Milk', 600), row(5, 'Eggs', 800)]);
/** The same list after it scrolled by 400: "Milk" now at y 200-400, re-indexed. */
const listScrolled = () => screen(2, [row(10, 'Milk', 200), row(11, 'Eggs', 400), row(12, 'Tea', 600)]);
const after = () => screen(3, [node({ index: 1, text: 'Milk details' })]);

async function run(driver: Driver, script: Parameters<typeof fakeLlm>[0], extra: Partial<FlashStepInput> = {}) {
  const { llm, calls } = fakeLlm(script);
  const events: FlashEvent[] = [];
  const res = await runFlashStep({ goal: 'Open Milk', driver, llm, signal: new AbortController().signal, maxActions: 3, onEvent: (e) => events.push(e), ...extra });
  return { res, calls, events, llm };
}

const validations = (events: FlashEvent[]) => events.flatMap((e) => (e.type === 'validate' ? [e.outcome] : []));

test('validateTarget: in place, moved, missing, ambiguous', () => {
  const milk = row(4, 'Milk', 600);
  // Shifted by a few pixels (a re-layout) is still in place.
  assert.equal(validateTarget(milk, screen(1, [row(9, 'Milk', 605)])).status, 'ok');
  const moved = validateTarget(milk, listScrolled());
  assert.equal(moved.status, 'moved');
  assert.equal(moved.status === 'moved' && moved.node.index, 10);
  // Same id but other text is another row; hidden and off-screen nodes never match.
  assert.equal(validateTarget(milk, screen(1, [row(1, 'Bread', 600)])).status, 'missing');
  assert.equal(validateTarget(milk, screen(1, [{ ...row(1, 'Milk', 600), visibleToUser: false }])).status, 'missing');
  assert.equal(validateTarget(milk, screen(1, [row(1, 'Milk', 2600)])).status, 'missing');
  // Two rows named "Milk", both elsewhere: not guessing.
  const two = validateTarget(milk, screen(1, [row(1, 'Milk', 200), row(2, 'Milk', 1000)]));
  assert.equal(two.status, 'missing');
  assert.equal(two.status === 'missing' && two.ambiguous, true);
  // Several matches but one in place: that one.
  const one = validateTarget(milk, screen(1, [row(1, 'Milk', 200), row(2, 'Milk', 600)]));
  assert.equal(one.status === 'ok' && one.node.index, 2);
  assert.equal(sameBounds({ x: 0, y: 0, width: 10, height: 10 }, { x: 0, y: 9, width: 10, height: 10 }), false);
});

test('pro: a list scrolled between observe and act taps the element at its new point', async () => {
  const driver = new LiveDriver([listBefore(), after()], [listScrolled()]);
  const { res, calls, events } = await run(driver, { planner: [act({ type: 'tap', target: { description: 'Milk', index: 4 } }), done()] }, { profile: 'pro' });
  assert.equal(res.status, 'passed', res.reason);
  assert.deepEqual(driver.performed, [{ type: 'tap', target: { x: 540, y: 300 } }]);
  assert.equal(driver.observes, 1);
  assert.deepEqual(validations(events), ['moved']);
  // Moving needs no model call: two planner turns only.
  assert.equal(calls.length, 2);
  // The selector is the element found on the live screen.
  assert.equal(res.actions[0]!.selector?.index, 10);
});

test('pro: an element still in place is tapped where it was', async () => {
  const driver = new LiveDriver([listBefore(), after()], [listBefore()]);
  const { res, events } = await run(driver, { planner: [act({ type: 'tap', target: { description: 'Milk', index: 4 } }), done()] }, { profile: 'pro' });
  assert.equal(res.status, 'passed', res.reason);
  assert.deepEqual(driver.performed, [{ type: 'tap', target: { x: 540, y: 700 } }]);
  assert.deepEqual(validations(events), ['ok']);
});

test('pro: a missing element is re-grounded once on the fresh screen, and the call is charged', async () => {
  // "Milk" was renamed: the validator cannot find it, the grounder can.
  const live = screen(2, [row(20, 'Bread', 400), row(21, 'Whole milk', 600)]);
  const driver = new LiveDriver([listBefore(), after()], [live]);
  const { res, calls, events, llm } = await run(
    driver,
    { planner: [act({ type: 'tap', target: { description: 'Milk', index: 4 } }), done()], grounder: [groundIndex(21)] },
    { profile: 'pro' },
  );
  assert.equal(res.status, 'passed', res.reason);
  assert.deepEqual(driver.performed, [{ type: 'tap', target: { x: 540, y: 700 } }]);
  assert.deepEqual(validations(events), ['missing-regrounded']);
  assert.equal(calls.length, 3);
  // The re-ground saw the fresh screen.
  assert.match(JSON.stringify(calls[1]!.options.prompt), /Whole milk/);
  assert.equal(res.usage.inputTokens, 300);
  assert.equal(res.usage.costUsd, llm.total().costUsd);
});

test('pro: a missing element the re-ground cannot find fails like any target not found', async () => {
  const driver = new LiveDriver([listBefore()], [screen(2, [row(20, 'Bread', 400)])]);
  const { res, calls, events } = await run(
    driver,
    { planner: [act({ type: 'tap', target: { description: 'Milk', index: 4 } }), done('gave up')], grounder: [notFound('no Milk row')] },
    { profile: 'pro' },
  );
  assert.equal(res.status, 'passed', res.reason);
  assert.deepEqual(driver.performed, []);
  assert.deepEqual(validations(events), ['missing-not-found']);
  assert.ok(events.some((e) => e.type === 'action-failed'));
  assert.match(JSON.stringify(calls[2]!.options.prompt), /tap on Milk -> FAILED: target not found: element no longer on screen; re-ground: no Milk row/);
  assert.equal(res.usage.inputTokens, 300);
});

test('pro: an ambiguous match re-grounds instead of guessing', async () => {
  const live = screen(2, [row(30, 'Milk', 200), row(31, 'Milk', 1400)]);
  const driver = new LiveDriver([listBefore(), after()], [live]);
  const { res, events } = await run(
    driver,
    { planner: [act({ type: 'tap', target: { description: 'Milk', index: 4 } }), done()], grounder: [groundIndex(31)] },
    { profile: 'pro' },
  );
  assert.equal(res.status, 'passed', res.reason);
  assert.deepEqual(driver.performed, [{ type: 'tap', target: { x: 540, y: 1500 } }]);
  const v = events.find((e) => e.type === 'validate');
  assert.equal(v?.type === 'validate' && v.outcome, 'missing-regrounded');
  assert.match(v?.type === 'validate' ? v.reason ?? '' : '', /2 matching elements/);
});

test('pro: the focus tap before typing is validated too', async () => {
  const field = (y: number, index: number) => node({ index, role: 'android.widget.EditText', id: 'com.example:id/email', hint: 'Email', editable: true, bounds: { x: 0, y, width: 1080, height: 100 } });
  const driver = new LiveDriver([screen(1, [field(400, 7)]), after()], [screen(2, [field(900, 8)])]);
  const { res } = await run(driver, { planner: [act({ type: 'input_text', text: 'a@b.c', target: { description: 'Email', index: 7 } }), done()] }, { profile: 'pro' });
  assert.equal(res.status, 'passed', res.reason);
  assert.deepEqual(driver.performed, [{ type: 'tap', target: { x: 540, y: 950 } }, { type: 'input_text', text: 'a@b.c' }]);
});

test('flash (the default) makes no extra driver call and emits no validate event', async () => {
  const driver = new LiveDriver([listBefore(), after()]);
  const { res, events } = await run(driver, { planner: [act({ type: 'tap', target: { description: 'Milk', index: 4 } }), done()] });
  assert.equal(res.status, 'passed', res.reason);
  // The stale point: flash acts on what it grounded.
  assert.deepEqual(driver.performed, [{ type: 'tap', target: { x: 540, y: 700 } }]);
  assert.equal(driver.observes, 0);
  assert.deepEqual(validations(events), []);
  const explicit = new LiveDriver([listBefore(), after()]);
  await run(explicit, { planner: [act({ type: 'tap', target: { description: 'Milk', index: 4 } }), done()] }, { profile: 'flash' });
  assert.equal(explicit.observes, 0);
});

test('pro: visual point groundings and targetless actions are not validated', async () => {
  const driver = new LiveDriver([listBefore(), after(), after()]);
  const { res, events } = await run(
    driver,
    { planner: [act({ type: 'tap', target: { description: 'the avatar' } }), act({ type: 'back' }), done()], grounder: [groundPoint(500, 500)] },
    { profile: 'pro' },
  );
  assert.equal(res.status, 'passed', res.reason);
  assert.deepEqual(driver.performed, [{ type: 'tap', target: { x: 540, y: 1200 } }, { type: 'back' }]);
  assert.equal(driver.observes, 0);
  assert.deepEqual(validations(events), []);
});
