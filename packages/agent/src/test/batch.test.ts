import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DeviceInfo, Driver, DriverAction, Observation, StableObservation } from '@apollo-run/devices';
import { runFlashStep, type FlashEvent } from '../flash.js';
import { decisionActions, MAX_BATCH, PlannerBatchDecision, plannerSystemPrompt } from '../planner.js';
import { fakeLlm, node, observation, promptOf, reply } from '../testing/support.js';

const shot = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, n]);

/** Screens from a list (the last one repeats), one step on per performed action; records every action. */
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

const base = { plan: '[→ fill the form]', think: 'thinking', notes: '' };
/** The reply's `then` slots from a list (empty slots null). */
const slots = (then: unknown[] | null) => ({ second: then?.[0] ?? null, third: then?.[1] ?? null, fourth: then?.[2] ?? null });
const batch = (action: unknown, then: unknown[] | null) => reply({ ...base, decision: { status: 'act', action, then: slots(then) } });
const done = () => reply({ ...base, decision: { status: 'done', reason: 'Saved' } });

const name = node({ index: 1, role: 'android.widget.EditText', hint: 'Name', editable: true, bounds: { x: 0, y: 300, width: 1080, height: 120 } });
const phone = node({ index: 2, role: 'android.widget.EditText', hint: 'Phone', editable: true, bounds: { x: 0, y: 500, width: 1080, height: 120 } });
const save = node({ index: 3, role: 'android.widget.Button', text: 'Save', bounds: { x: 800, y: 100, width: 200, height: 100 } });
const form = (n: number, nodes = [name, phone, save]): Observation => ({ ...observation(nodes), screenshot: shot(n) });
/** The form with `field`'s text set: typing changes the screen, the other elements stay where they were. */
const filled = (n: number, ...texts: [typeof name, string][]): Observation =>
  form(n, [name, phone, save].map((e) => {
    const t = texts.find(([f]) => f === e);
    return t ? { ...e, text: t[1] } : e;
  }));
const saved = (): Observation => ({ ...observation([node({ index: 1, text: 'Contact saved' })]), screenshot: shot(9) });

const fill = [
  { type: 'input_text', text: 'Ana', target: { description: 'the Name field', index: 1 } },
  [
    { type: 'input_text', text: '555 0101', target: { description: 'the Phone field', index: 2 }, clear: false },
    { type: 'tap', target: { description: 'the Save button', index: 3 } },
  ],
] as const;

const run = (driver: Driver, planner: ReturnType<typeof reply>[], maxBatch?: number, events: FlashEvent[] = []) => {
  const { llm, calls } = fakeLlm({ planner });
  const res = runFlashStep({
    goal: 'Add contact Ana, 555 0101', driver, llm, signal: new AbortController().signal, maxActions: 10,
    ...(maxBatch !== undefined ? { maxBatch } : {}),
    onEvent: (e) => { if (e.type !== 'timing' && e.type !== 'observe') events.push(e); },
  });
  return { res, calls };
};

test('a batch fills a form and saves in one planner turn: no grounder call, every action counted', async () => {
  // One screen per device action: a field's tap and its typing are two.
  const driver = new FakeDriver([form(1), form(1), filled(2, [name, 'Ana']), filled(3, [name, 'Ana']), filled(4, [name, 'Ana'], [phone, '555 0101']), saved()]);
  const events: FlashEvent[] = [];
  const { res, calls } = run(driver, [batch(fill[0], [...fill[1]]), done()], 3, events);
  const result = await res;
  assert.equal(result.status, 'passed', result.reason);
  assert.deepEqual(driver.performed.map((a) => a.type), ['tap', 'input_text', 'tap', 'input_text', 'tap']);
  // Two planner calls (the batch and done), no grounder: every target named an index.
  assert.equal(calls.length, 2);
  // Each field's tap and typing are one action: three actions.
  assert.equal(result.actionsUsed, 3);
  assert.deepEqual(events.filter((e) => e.type === 'batch'), [{ type: 'batch', size: 3 }]);
  assert.equal(events.filter((e) => e.type === 'batch-dropped').length, 0);
  // The batching rules and the `then` field reach the model.
  assert.match(promptOf(calls[0]!), /<batching>/);
  // History shows each action of the batch on its own line.
  const last = promptOf(calls[1]!);
  assert.match(last, /1\. input_text \\"Ana\\" on the Name field -> done/);
  assert.match(last, /2\. input_text \\"555 0101\\" on the Phone field -> done/);
  assert.match(last, /3\. tap on the Save button -> done/);
});

test('the rest of a batch is dropped when its target is no longer on screen as planned; the planner gets a turn', async () => {
  // After the first field the Save button is gone (a dialog replaced the form).
  const dialog = (): Observation => ({ ...observation([node({ index: 1, text: 'Discard changes?' })]), screenshot: shot(5) });
  const driver = new FakeDriver([form(1), dialog()]);
  const events: FlashEvent[] = [];
  const { res, calls } = run(driver, [
    batch({ type: 'back' }, [{ type: 'tap', target: { description: 'the Save button', index: 3 } }]),
    reply({ ...base, decision: { status: 'failed', reason: 'Expected: form. Actual: dialog', severity: null } }),
  ], 3, events);
  const result = await res;
  assert.equal(result.status, 'failed');
  assert.deepEqual(driver.performed, [{ type: 'back' }]);
  const dropped = events.find((e) => e.type === 'batch-dropped');
  assert.ok(dropped && dropped.type === 'batch-dropped');
  assert.equal(dropped.dropped, 1);
  assert.match(dropped.reason, /no longer on the screen as planned/);
  assert.equal(result.actionsUsed, 1);
  assert.match(promptOf(calls[1]!), /remaining action\(s\) of your last turn were not performed/);
});

test('the rest of a batch is dropped after an action that did not change the screen, unless it was a tap', async () => {
  const driver = new FakeDriver([form(1), form(1)]);
  const events: FlashEvent[] = [];
  const { res } = run(driver, [
    batch({ type: 'hide_keyboard' }, [{ type: 'tap', target: { description: 'the Save button', index: 3 } }]),
    done(),
  ], 2, events);
  await res;
  assert.equal(driver.performed.length, 1);
  const dropped = events.find((e) => e.type === 'batch-dropped');
  assert.ok(dropped && dropped.type === 'batch-dropped' && /did not change the screen/.test(dropped.reason));

  // A tap on an option already selected changes nothing: the batch goes on.
  const again = new FakeDriver([form(1), form(1), saved()]);
  const seen: FlashEvent[] = [];
  const { res: res2 } = run(again, [
    batch({ type: 'tap', target: { description: 'the Name field', index: 1 } }, [{ type: 'tap', target: { description: 'the Save button', index: 3 } }]),
    done(),
  ], 2, seen);
  await res2;
  assert.equal(again.performed.length, 2);
  assert.equal(seen.filter((e) => e.type === 'batch-dropped').length, 0);
});

test('a later action whose index the planning turn did not list is not run: the planner gets a turn', async () => {
  const driver = new FakeDriver([form(1), filled(2, [name, 'Ana'])]);
  const events: FlashEvent[] = [];
  const { res } = run(driver, [
    batch(fill[0], [{ type: 'tap', target: { description: 'the Save button', index: 42 } }]),
    done(),
  ], 2, events);
  await res;
  assert.deepEqual(driver.performed.map((a) => a.type), ['tap', 'input_text']);
  assert.ok(events.some((e) => e.type === 'batch-dropped' && /names no element/.test(e.reason)));
});

test('without maxBatch a reply never runs more than one action and the prompt has no batching rules', async () => {
  const driver = new FakeDriver([form(1), filled(2, [name, 'Ana'])]);
  const { res, calls } = run(driver, [batch(fill[0], [...fill[1]]), done()]);
  await res;
  assert.deepEqual(driver.performed.map((a) => a.type), ['tap', 'input_text']);
  assert.doesNotMatch(promptOf(calls[0]!), /<batching>/);
  assert.doesNotMatch(plannerSystemPrompt('android'), /\{\{|<batching>/);
  assert.match(plannerSystemPrompt('android', 4), /up to 4 actions: `action`, then up to 3 more in the slots of `then`/);
});

test('a policy violation anywhere in a batch refuses the whole turn before anything runs', async () => {
  const driver = new FakeDriver([form(1)]);
  const { llm } = fakeLlm({ planner: [batch(fill[0], [{ type: 'press_key', key: 'home' }])] });
  const result = await runFlashStep({ goal: 'g', driver, llm, signal: new AbortController().signal, maxActions: 5, maxBatch: 2, appIds: ['com.example.app'] });
  assert.equal(result.status, 'error');
  assert.match(result.reason, /leaving the app/);
  assert.equal(driver.performed.length, 0);
});

test('maxBatch out of range rejects before the step starts; `then` longer than the limit is a schema error', async () => {
  const driver = new FakeDriver([form(1)]);
  const { llm } = fakeLlm({});
  for (const bad of [0, 1.5, MAX_BATCH + 1]) {
    await assert.rejects(runFlashStep({ goal: 'g', driver, llm, signal: new AbortController().signal, maxActions: 5, maxBatch: bad }), RangeError);
  }
  // `then` has three fixed slots: missing slots are null, and an empty slot ends the batch.
  const parsed = PlannerBatchDecision.parse({ ...base, decision: { status: 'act', action: { type: 'back' }, then: {} } });
  assert.deepEqual(decisionActions(parsed.decision), [{ type: 'back' }]);
  const gap = PlannerBatchDecision.parse({ ...base, decision: { status: 'act', action: { type: 'back' }, then: { second: null, third: { type: 'back' }, fourth: null } } });
  assert.equal(decisionActions(gap.decision).length, 1);
  assert.equal(MAX_BATCH, 4);
  // `then` takes only actions on the current screen, every target with an index.
  const later = (a: unknown) => PlannerBatchDecision.safeParse({ ...base, decision: { status: 'act', action: { type: 'back' }, then: slots([a]) } }).success;
  assert.equal(later({ type: 'swipe', direction: 'up', target: null }), false);
  assert.equal(later({ type: 'tap', target: { description: 'Save', index: null } }), false);
  assert.equal(later({ type: 'tap', target: { description: 'Save', index: 3 } }), true);
});

test('a batched target behind the keyboard is not run', async () => {
  // A keyboard window covers the lower part of the screen once the first field is focused; the Phone field is down there.
  const low = { ...phone, bounds: { x: 0, y: 1700, width: 1080, height: 120 } };
  const kb = node({ index: 50, role: 'android.widget.FrameLayout', package: 'com.google.android.inputmethod.latin', bounds: { x: 0, y: 1400, width: 1080, height: 1000 } });
  const withKeyboard = (): Observation => ({ ...observation([{ ...name, text: 'Ana' }, low, save, kb]), screenshot: shot(2) });
  const driver = new FakeDriver([form(1, [name, low, save]), withKeyboard()]);
  const events: FlashEvent[] = [];
  const { res } = run(driver, [batch(fill[0], [fill[1][0]]), done()], 2, events);
  await res;
  assert.deepEqual(driver.performed.map((a) => a.type), ['tap', 'input_text']);
  const dropped = events.find((e) => e.type === 'batch-dropped');
  assert.ok(dropped && dropped.type === 'batch-dropped' && /behind the keyboard/.test(dropped.reason), JSON.stringify(dropped));
});

test('an optional action field sent as null is read as left out (a batching reply writes null for empty fields)', () => {
  const tap = { type: 'tap', target: { description: 'Save', index: 3 }, repeat: null };
  const parsed = PlannerBatchDecision.parse({ ...base, decision: { status: 'act', action: tap, then: slots(null) } });
  assert.deepEqual(decisionActions(parsed.decision).map((a) => a.type === 'tap' && a.repeat), [undefined]);
  assert.ok(PlannerBatchDecision.safeParse({ ...base, decision: { status: 'act', action: { type: 'input_text', text: 'a', target: null, clear: null }, then: slots(null) } }).success);
});
