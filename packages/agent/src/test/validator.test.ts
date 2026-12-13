import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DeviceInfo, Driver, DriverAction, Observation, StableObservation, UiNode } from '@appolo/devices';
import { runFlashStep, screenshotHash, type FlashEvent, type FlashStepInput } from '../flash.js';
import { contextSignature, sameBounds, sameElement, validateTarget } from '../validator.js';
import type { StructuredLlm } from '../planner.js';
import { fakeLlm, node, observation, promptOf, reply } from './support.js';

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
  constructor(
    private readonly stable: Observation[],
    private readonly live: Observation[] = [],
    private readonly observeImpl?: (signal?: AbortSignal) => Promise<Observation>,
  ) {}
  async observe(signal?: AbortSignal): Promise<Observation> {
    if (this.observeImpl) {
      this.observes++;
      return this.observeImpl(signal);
    }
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
  assert.equal(validateTarget(milk, listBefore(), screen(1, [row(9, 'Milk', 605)])).status, 'ok');
  const moved = validateTarget(milk, listBefore(), listScrolled());
  assert.equal(moved.status, 'moved');
  assert.equal(moved.status === 'moved' && moved.node.index, 10);
  // Same id but other text is another row; hidden and off-screen nodes never match.
  assert.equal(validateTarget(milk, listBefore(), screen(1, [row(1, 'Bread', 600)])).status, 'missing');
  assert.equal(validateTarget(milk, listBefore(), screen(1, [{ ...row(1, 'Milk', 600), visibleToUser: false }])).status, 'missing');
  assert.equal(validateTarget(milk, listBefore(), screen(1, [row(1, 'Milk', 2600)])).status, 'missing');
  // Two rows named "Milk", both elsewhere: not guessing.
  const two = validateTarget(milk, listBefore(), screen(1, [row(1, 'Milk', 200), row(2, 'Milk', 1000)]));
  assert.equal(two.status, 'missing');
  assert.equal(two.status === 'missing' && two.ambiguous, true);
  // Several matches but one in place: that one.
  const one = validateTarget(milk, listBefore(), screen(1, [row(1, 'Milk', 200), row(2, 'Milk', 600)]));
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

// --- Per-row buttons, hints, role-only targets (review findings) ---

const del = (index: number, y: number): UiNode =>
  node({ index, role: 'android.widget.Button', id: 'com.example:id/delete', text: 'Delete', bounds: { x: 900, y, width: 150, height: 100 } });
const title = (index: number, text: string, y: number): UiNode =>
  node({ index, role: 'android.widget.TextView', id: 'com.example:id/title', text, bounds: { x: 0, y, width: 800, height: 100 } });
/** A flat list: title and Delete of each row are top-level siblings (the reviewer's probe). */
const flatRows = (n: number, rows: [number, string, number][]) =>
  screen(n, rows.flatMap(([i, t, y]) => [title(i, t, y), del(i + 1, y)]));
/** The same list as Android dumps it: a row container holding the title and its Delete button. */
const nestedRows = (n: number, rows: [number, string, number][]) =>
  screen(n, rows.flatMap(([i, t, y]) => [
    node({ index: i, role: 'android.widget.LinearLayout', bounds: { x: 0, y, width: 1080, height: 100 }, children: [i + 1, i + 2] }),
    title(i + 1, t, y),
    del(i + 2, y),
  ]));

test('validateTarget: identical per-row buttons are ok only in place with the same row around them, and never moved', () => {
  // Flat: Milk's Delete at y 700. The list scrolled by 200: Eggs' Delete now sits where Milk's was.
  const before = flatRows(1, [[1, 'Bread', 500], [3, 'Milk', 700]]);
  const milkDelete = before.hierarchy[3]!;
  assert.equal(validateTarget(milkDelete, before, flatRows(2, [[11, 'Milk', 500], [13, 'Eggs', 700]])).status, 'missing');
  // Only Eggs' Delete is left, elsewhere: one match, but the target was not unique, so not moved.
  assert.equal(validateTarget(milkDelete, before, flatRows(3, [[21, 'Eggs', 300]])).status, 'missing');
  // Nothing changed: in place, same surroundings.
  const same = validateTarget(milkDelete, before, flatRows(4, [[31, 'Bread', 500], [33, 'Milk', 700]]));
  assert.equal(same.status === 'ok' && same.node.index, 34);

  // Nested rows: the context is the row container's texts, so the rest of the screen may change.
  const nested = nestedRows(5, [[40, 'Bread', 500], [43, 'Milk', 700]]);
  const target = nested.hierarchy[5]!;
  assert.equal(contextSignature(target, nested), 'Milk');
  const scrolled = nestedRows(6, [[50, 'Milk', 500], [53, 'Eggs', 700]]);
  assert.equal(validateTarget(target, nested, scrolled).status, 'missing');
  // A new row appeared above, Milk's row did not move: ok on Milk's Delete.
  const grown = nestedRows(7, [[60, 'Tea', 300], [63, 'Bread', 500], [66, 'Milk', 700]]);
  const ok = validateTarget(target, nested, grown);
  assert.equal(ok.status === 'ok' && ok.node.index, 68);
});

test('validateTarget: hint, editability and absent fields are part of the identity', () => {
  const field = (index: number, hint: string, y: number) =>
    node({ index, role: 'android.widget.EditText', hint, editable: true, bounds: { x: 0, y, width: 1080, height: 100 } });
  const before = screen(1, [field(1, 'Email', 400), field(2, 'Password', 600)]);
  const email = before.hierarchy[0]!;
  // Only Password is visible now: it is not the Email field.
  assert.equal(validateTarget(email, before, screen(2, [field(5, 'Password', 1200)])).status, 'missing');
  // Not even when it sits where Email was.
  assert.equal(validateTarget(email, before, screen(3, [field(6, 'Password', 400)])).status, 'missing');
  // The Email field itself, moved.
  const moved = validateTarget(email, before, screen(4, [field(7, 'Email', 900)]));
  assert.equal(moved.status === 'moved' && moved.node.index, 7);
  // Present vs absent, both ways; editability.
  const plain = node({ index: 8, role: 'android.widget.Button', text: 'Go', bounds: { x: 0, y: 0, width: 10, height: 10 } });
  assert.equal(sameElement(plain, { ...plain, label: 'Go now' }), false);
  assert.equal(sameElement({ ...plain, label: 'Go now' }, plain), false);
  assert.equal(sameElement(plain, { ...plain, editable: true }), false);
  assert.equal(sameElement(plain, { ...plain, label: '' }), true);
});

test('validateTarget: a role-only target is ok in place and otherwise missing, never moved', () => {
  const icon = (index: number, x: number) => node({ index, role: 'android.widget.ImageButton', bounds: { x, y: 100, width: 100, height: 100 } });
  const before = screen(1, [icon(1, 0)]);
  const away = validateTarget(before.hierarchy[0]!, before, screen(2, [icon(7, 900)]));
  assert.equal(away.status, 'missing');
  const here = validateTarget(before.hierarchy[0]!, before, screen(3, [icon(8, 2)]));
  assert.equal(here.status === 'ok' && here.node.index, 8);
});

test('pro: a per-row Delete whose row scrolled away is re-grounded, not tapped on the row now in its place', async () => {
  const before = flatRows(1, [[1, 'Bread', 500], [3, 'Milk', 700]]);
  const fresh = flatRows(2, [[11, 'Milk', 500], [13, 'Eggs', 700]]);
  const driver = new LiveDriver([before, after()], [fresh]);
  const { res, events } = await run(
    driver,
    { planner: [act({ type: 'tap', target: { description: 'Delete on the Milk row', index: 4 } }), done()], grounder: [groundIndex(12)] },
    { profile: 'pro' },
  );
  assert.equal(res.status, 'passed', res.reason);
  assert.deepEqual(validations(events), ['missing-regrounded']);
  // Milk's Delete on the fresh screen (y 500-600), not Eggs' at the old point (y 750).
  assert.deepEqual(driver.performed, [{ type: 'tap', target: { x: 975, y: 550 } }]);
});

test('pro: typing into Email never lands in the Password field that differs only by hint', async () => {
  const field = (index: number, hint: string, y: number) =>
    node({ index, role: 'android.widget.EditText', hint, editable: true, bounds: { x: 0, y, width: 1080, height: 100 } });
  const driver = new LiveDriver([screen(1, [field(1, 'Email', 400), field(2, 'Password', 600)])], [screen(2, [field(5, 'Password', 1200)])]);
  const { res, events } = await run(
    driver,
    { planner: [act({ type: 'input_text', text: '${secrets.email}', target: { description: 'Email', index: 1 } }), done('gave up')], grounder: [notFound('no Email field')] },
    { profile: 'pro' },
  );
  assert.equal(res.status, 'passed', res.reason);
  assert.deepEqual(driver.performed, []);
  assert.deepEqual(validations(events), ['missing-not-found']);
});

test('pro: a permission dialog in front at validation time is not acted on, and the outside-app rule applies', async () => {
  const allow = node({ index: 50, role: 'android.widget.Button', text: 'Allow', bounds: { x: 0, y: 1000, width: 500, height: 100 } });
  const dialog = { ...screen(2, [allow]), foregroundApp: 'com.android.permissioncontroller' };
  const driver = new LiveDriver([listBefore(), after()], [dialog]);
  const { res, calls, events } = await run(
    driver,
    { planner: [act({ type: 'tap', target: { description: 'Milk', index: 4 } }), done('looks fine')] },
    { profile: 'pro', appIds: ['com.example.app'] },
  );
  assert.deepEqual(driver.performed, []);
  assert.equal(res.status, 'failed');
  assert.match(res.reason, /cannot pass while outside the app under test: "com.android.permissioncontroller"/);
  assert.deepEqual(validations(events), []);
  assert.ok(events.some((e) => e.type === 'action-failed'));
  // No grounder call; the planner saw the dialog and was told why nothing happened.
  assert.equal(calls.length, 2);
  assert.match(promptOf(calls[1]!), /Allow/);
  assert.match(promptOf(calls[1]!), /tap on Milk -> FAILED: not performed, outside the app under test/);
  assert.match(promptOf(calls[1]!), /the next action must be launch_app of com\.example\.app/);
});

test('pro: the fresh screen the action was computed on is observed, recorded and judged against', async () => {
  const fresh = listScrolled();
  // The tap did nothing: the screen after is the fresh one.
  const driver = new LiveDriver([listBefore(), fresh], [fresh]);
  const { res, events, calls } = await run(driver, { planner: [act({ type: 'tap', target: { description: 'Milk', index: 4 } }), done()] }, { profile: 'pro' });
  assert.equal(res.status, 'passed', res.reason);
  const observes = events.flatMap((e) => (e.type === 'observe' ? [e.hash] : []));
  // The step's first screen, the fresh one validation took, and the screen after the tap.
  assert.deepEqual(observes, [screenshotHash(listBefore()), screenshotHash(fresh), screenshotHash(fresh)]);
  assert.ok(events.findIndex((e) => e.type === 'observe' && e.hash === screenshotHash(fresh)) < events.findIndex((e) => e.type === 'validate'));
  assert.equal(res.actions[0]!.before, screenshotHash(fresh));
  // Compared to the fresh screen, the tap changed nothing (against the stale one it would look like a change).
  assert.match(promptOf(calls[1]!), /tap on Milk -> done, screen unchanged/);
});

test('pro: an in-place element is tapped on the fresh node', async () => {
  // Shifted by 6 px (within tolerance): the tap uses the fresh bounds.
  const live = screen(2, [row(3, 'Bread', 406), row(40, 'Milk', 606), row(5, 'Eggs', 806)]);
  const driver = new LiveDriver([listBefore(), after()], [live]);
  const { res, events } = await run(driver, { planner: [act({ type: 'tap', target: { description: 'Milk', index: 4 } }), done()] }, { profile: 'pro' });
  assert.equal(res.status, 'passed', res.reason);
  assert.deepEqual(driver.performed, [{ type: 'tap', target: { x: 540, y: 706 } }]);
  const v = events.find((e) => e.type === 'validate');
  assert.equal(v?.type === 'validate' && v.grounding.kind === 'element' && v.grounding.index, 40);
  assert.equal(res.actions[0]!.selector?.index, 40);
});

test('pro: a failed observe during validation acts on the original grounding, unverified', async () => {
  const driver = new LiveDriver([listBefore(), after()], [], async () => {
    throw new Error('uiautomator dump failed for secret-token');
  });
  const { res, events } = await run(
    driver,
    { planner: [act({ type: 'tap', target: { description: 'Milk', index: 4 } }), done()] },
    { profile: 'pro', scrub: (t) => t.replaceAll('secret-token', '[secret]') },
  );
  assert.equal(res.status, 'passed', res.reason);
  assert.deepEqual(driver.performed, [{ type: 'tap', target: { x: 540, y: 700 } }]);
  const v = events.find((e) => e.type === 'validate');
  assert.equal(v?.type === 'validate' && v.outcome, 'unverified');
  assert.match(v?.type === 'validate' ? v.reason ?? '' : '', /uiautomator dump failed for \[secret\]/);
  assert.equal(res.actions[0]!.before, screenshotHash(listBefore()));
});

test('pro: an abort while the fresh observe hangs ends the step as aborted, with nothing performed', async () => {
  const ac = new AbortController();
  const driver = new LiveDriver([listBefore()], [], () => {
    setTimeout(() => ac.abort(), 10);
    return new Promise<Observation>(() => {});
  });
  const { llm } = fakeLlm({ planner: [act({ type: 'tap', target: { description: 'Milk', index: 4 } })] });
  const res = await runFlashStep({ goal: 'Open Milk', driver, llm, signal: ac.signal, maxActions: 3, profile: 'pro' });
  assert.equal(res.status, 'error');
  assert.equal(res.reason, 'aborted');
  assert.deepEqual(driver.performed, []);
});

test('pro: a drag validates each end on its own: one in place, one re-grounded', async () => {
  // Milk stayed; Eggs was renamed, so only it is re-grounded (one grounder call).
  const live = screen(2, [row(20, 'Bread', 400), row(21, 'Milk', 600), row(22, 'Brown eggs', 800)]);
  const driver = new LiveDriver([listBefore(), after()], [live]);
  const { res, calls, events } = await run(
    driver,
    { planner: [act({ type: 'drag', target: { description: 'Milk', index: 4 }, to: { description: 'Eggs', index: 5 } }), done()], grounder: [groundIndex(22)] },
    { profile: 'pro' },
  );
  assert.equal(res.status, 'passed', res.reason);
  assert.deepEqual(validations(events), ['ok', 'missing-regrounded']);
  assert.equal(driver.observes, 1);
  assert.equal(calls.length, 3);
  assert.deepEqual(driver.performed, [{ type: 'drag', from: { x: 540, y: 700 }, to: { x: 540, y: 900 } }]);
});

test('pro: a re-ground that throws an off-screen GroundingError fails the action and charges the call once', async () => {
  const live = screen(2, [row(20, 'Bread', 400), row(21, 'Whole milk', 600)]);
  const { llm: inner, calls } = fakeLlm({ planner: [act({ type: 'tap', target: { description: 'Milk', index: 4 } }), done('gave up')], grounder: [groundIndex(21)] });
  // The element scrolls off while the grounder answers: its answer resolves to a node outside the screen.
  const llm: StructuredLlm = {
    generateStructured: (async (opts: Parameters<StructuredLlm['generateStructured']>[0]) => {
      const res = await inner.generateStructured(opts);
      if (opts.role === 'grounder') live.hierarchy[1]!.bounds = { x: 0, y: 2600, width: 1080, height: 200 };
      return res;
    }) as StructuredLlm['generateStructured'],
  };
  const driver = new LiveDriver([listBefore()], [live]);
  const events: FlashEvent[] = [];
  const res = await runFlashStep({ goal: 'Open Milk', driver, llm, signal: new AbortController().signal, maxActions: 3, profile: 'pro', onEvent: (e) => events.push(e) });
  assert.equal(res.status, 'passed', res.reason);
  assert.deepEqual(driver.performed, []);
  const failed = events.find((e) => e.type === 'action-failed');
  assert.match(failed?.type === 'action-failed' ? failed.error : '', /outside the 1080x2400 screen/);
  assert.equal(calls.length, 3);
  // Two planner turns and one grounder call, 100 input tokens each: the grounder's usage once.
  assert.equal(res.usage.inputTokens, 300);
  assert.equal(res.usage.costUsd, inner.total().costUsd);
});

test('pro: validate events scrub their reasons', async () => {
  const live = screen(2, [row(20, 'Bread', 400)]);
  const driver = new LiveDriver([listBefore()], [live]);
  const { events } = await run(
    driver,
    { planner: [act({ type: 'tap', target: { description: 'Milk', index: 4 } }), done('gave up')], grounder: [notFound('hunter2 not visible')] },
    { profile: 'pro', scrub: (t) => t.replaceAll('hunter2', '***') },
  );
  const v = events.find((e) => e.type === 'validate');
  assert.equal(v?.type === 'validate' && v.grounding.kind === 'not_found' && v.grounding.reason, 'element no longer on screen; re-ground: *** not visible');
});
