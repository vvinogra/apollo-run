import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DriverNotReadyError, type DeviceInfo, type Driver, type DriverAction, type Observation, type StableObservation, type UiNode } from '@apollo-run/devices';
import { runFlashStep, screenshotHash, UNVERIFIED_MAX_AGE_MS, type FlashEvent, type FlashStepInput } from '../flash.js';
import { contextSignature, sameBounds, sameElement, validateTarget } from '../validator.js';
import type { StructuredLlm } from '../planner.js';
import { fakeLlm, node, observation, promptOf, reply, VERIFIER_MODEL } from '../testing/support.js';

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

const verifierPass = () => reply({ evidence: 'Milk details shown', verdict: 'pass', reason: 'Expected: Milk open. Actual: Milk open.' });

/**
 * These tests are about pre-action validation: in pro the verifier (scripted to pass unless the
 * script says otherwise) judges the final done, and `calls` leaves its call out.
 */
async function run(driver: Driver, script: Parameters<typeof fakeLlm>[0], extra: Partial<FlashStepInput> = {}) {
  const { llm, calls } = fakeLlm({ verifier: [verifierPass()], ...script });
  const events: FlashEvent[] = [];
  const res = await runFlashStep({ goal: 'Open Milk', driver, llm, signal: new AbortController().signal, maxActions: 3, onEvent: (e) => events.push(e), ...extra });
  return { res, calls: calls.filter((c) => c.modelId !== VERIFIER_MODEL), events, llm };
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

test('validateTarget: a sliver duplicate on the earlier screen makes the target one of several, so it is never moved', () => {
  const milk = row(4, 'Milk', 600);
  // A second "Milk" row shows 2 px at the bottom of the 2400 px screen: no tap target, but on screen.
  const before = screen(1, [row(3, 'Bread', 400), milk, row(5, 'Milk', 2398)]);
  // The list scrolled and one "Milk" row is in full view elsewhere: it may be the sliver's row.
  const scrolled = validateTarget(milk, before, screen(2, [row(10, 'Milk', 200), row(11, 'Eggs', 400)]));
  assert.equal(scrolled.status, 'missing');
  assert.match(scrolled.status === 'missing' ? scrolled.reason : '', /one of several identical ones/);
  // Nothing changed: ok in place, the surroundings being the same.
  const same = validateTarget(milk, before, screen(3, [row(13, 'Bread', 400), row(14, 'Milk', 600), row(15, 'Milk', 2398)]));
  assert.equal(same.status === 'ok' && same.node.index, 14);
  // A hidden or wholly off-screen duplicate is not on the screen: the target was unique, so moved.
  for (const other of [{ ...row(5, 'Milk', 1000), visibleToUser: false }, row(5, 'Milk', 2400)]) {
    const moved = validateTarget(milk, screen(1, [row(3, 'Bread', 400), milk, other]), screen(2, [row(10, 'Milk', 200)]));
    assert.equal(moved.status === 'moved' && moved.node.index, 10, JSON.stringify(other.bounds));
  }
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
  // Two planner turns, the re-ground and the verifier, 100 input tokens each.
  assert.equal(res.usage.inputTokens, 400);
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
  assert.deepEqual(events.flatMap((e) => (e.type === 'action-failed' ? [e.cause] : [])), ['grounding']);
  assert.match(JSON.stringify(calls[2]!.options.prompt), /tap on Milk -> FAILED: target not found: element no longer on screen; re-ground: no Milk row/);
  assert.equal(res.usage.inputTokens, 400);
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

/**
 * Rows as list apps lay them out: row -> [title, action bar -> [Edit, Delete]], 200 px high, the
 * bar in the lower half. Indices: row i, title i+1, bar i+2, Edit i+3, Delete i+4. A status bar
 * window (clock, battery) comes first, as in an Android dump.
 */
const barRows = (n: number, rows: [number, string, number][], clock = '12:00') =>
  screen(n, [
    node({ index: 0, role: 'android.widget.FrameLayout', bounds: { x: 0, y: 0, width: 1080, height: 100 }, children: [1, 2] }),
    node({ index: 1, role: 'android.widget.TextView', id: 'com.android.systemui:id/clock', text: clock, bounds: { x: 20, y: 10, width: 120, height: 80 } }),
    node({ index: 2, role: 'android.widget.ImageView', label: 'Battery 85 percent', bounds: { x: 900, y: 10, width: 80, height: 80 } }),
    node({ index: 3, role: 'android.widget.FrameLayout', bounds: { x: 0, y: 100, width: 1080, height: 2300 }, children: rows.map(([i]) => i) }),
    ...rows.flatMap(([i, t, y]) => [
      node({ index: i, role: 'android.widget.LinearLayout', bounds: { x: 0, y, width: 1080, height: 200 }, children: [i + 1, i + 2] }),
      title(i + 1, t, y),
      node({ index: i + 2, role: 'android.widget.LinearLayout', bounds: { x: 0, y: y + 100, width: 1080, height: 100 }, children: [i + 3, i + 4] }),
      node({ index: i + 3, role: 'android.widget.Button', id: 'com.example:id/edit', text: 'Edit', bounds: { x: 0, y: y + 100, width: 300, height: 100 } }),
      node({ index: i + 4, role: 'android.widget.Button', id: 'com.example:id/delete', text: 'Delete', bounds: { x: 700, y: y + 100, width: 300, height: 100 } }),
    ]),
  ]);

test('validateTarget: per-row buttons in a nested action bar are told apart by their row, not by the bar', () => {
  const before = barRows(1, [[10, 'Bread', 400], [20, 'Milk', 600], [30, 'Eggs', 800]]);
  const milkDelete = before.hierarchy.find((n) => n.index === 24)!;
  // The row (title and bar), not the bar's "Edit", which every row has.
  assert.equal(contextSignature(milkDelete, before), 'Edit\u0000Milk');
  // A row inserted above: Bread's Delete is now where Milk's was.
  const inserted = barRows(2, [[40, 'Tea', 400], [50, 'Bread', 600], [60, 'Milk', 800], [70, 'Eggs', 1000]]);
  assert.equal(validateTarget(milkDelete, before, inserted).status, 'missing');
  // Nothing changed (re-indexed, and the status bar clock ticked): ok on Milk's Delete.
  const same = validateTarget(milkDelete, before, barRows(3, [[80, 'Bread', 400], [90, 'Milk', 600], [100, 'Eggs', 800]], '12:01'));
  assert.equal(same.status === 'ok' && same.node.index, 94);
});

test('validateTarget: status bar, progress and clock-like tokens do not change the context of identical elements', () => {
  // A photo grid: unlabelled thumbnails (identical peers) and no text around them but a media position.
  const grid = (n: number, clock: string, extra: UiNode[] = []) => screen(n, [
    node({ index: 0, role: 'android.widget.FrameLayout', bounds: { x: 0, y: 0, width: 1080, height: 100 }, children: [1] }),
    node({ index: 1, role: 'android.widget.TextView', id: 'clock', text: clock, bounds: { x: 20, y: 10, width: 120, height: 80 } }),
    node({ index: 2, role: 'android.widget.FrameLayout', bounds: { x: 0, y: 100, width: 1080, height: 2300 }, children: [3, ...extra.map((e) => e.index)] }),
    node({ index: 3, role: 'androidx.recyclerview.widget.RecyclerView', id: 'grid', bounds: { x: 0, y: 100, width: 1080, height: 2200 }, children: [10, 11, 12, 13, 14, 15] }),
    ...[0, 1, 2, 3, 4, 5].map((i) => node({ index: 10 + i, role: 'android.widget.ImageView', id: 'thumb', bounds: { x: (i % 3) * 360, y: 100 + Math.floor(i / 3) * 360, width: 360, height: 360 } })),
    ...extra,
  ]);
  const pos = (t: string) => node({ index: 20, role: 'android.widget.TextView', id: 'pos', text: t, bounds: { x: 0, y: 2300, width: 300, height: 100 } });
  const bar = (t: string) => node({ index: 21, role: 'progress_bar', label: t, bounds: { x: 300, y: 2300, width: 600, height: 100 } });
  const before = grid(1, '12:00', [pos('0:41'), bar('Loading 40%')]);
  const thumb = before.hierarchy.find((n) => n.index === 10)!;
  // The status bar clock is another window: it is not part of the thumbnail's context.
  assert.equal(validateTarget(thumb, grid(2, '12:00'), grid(3, '12:01')).status, 'ok');
  // A media position and a progress label in the app window tick: still ok, no re-ground.
  assert.equal(validateTarget(thumb, before, grid(4, '12:01', [pos('0:44'), bar('Loading 45%')])).status, 'ok');
  // Real content around it changed: re-ground.
  assert.equal(validateTarget(thumb, before, grid(5, '12:00', [pos('Paused'), bar('Loading 40%')])).status, 'missing');
});

test('validateTarget: a relative time that changes wording may force a re-ground (documented limit)', () => {
  // "now" -> "1 min" cannot be told from content, so the row looks different and the target is re-grounded.
  const rows = (n: number, times: [string, string]) => screen(n, [
    ...[0, 1].flatMap((r) => {
      const i = 10 * (r + 1);
      const y = 400 + r * 200;
      return [
        node({ index: i, role: 'android.widget.LinearLayout', bounds: { x: 0, y, width: 1080, height: 200 }, children: [i + 1, i + 2, i + 3] }),
        title(i + 1, r === 0 ? 'Bread' : 'Milk', y),
        node({ index: i + 2, role: 'android.widget.TextView', id: 'time', text: times[r], bounds: { x: 0, y: y + 100, width: 400, height: 50 } }),
        del(i + 3, y + 100),
      ];
    }),
  ]);
  const before = rows(1, ['now', '1 min']);
  const milkDelete = before.hierarchy.find((n) => n.index === 23)!;
  assert.equal(validateTarget(milkDelete, before, rows(2, ['now', '1 min'])).status, 'ok');
  assert.equal(validateTarget(milkDelete, before, rows(3, ['1 min', '2 min'])).status, 'missing');
});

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

test('pro: a per-row Delete whose row moved is re-grounded, not tapped on the row now in its place', async () => {
  // Nested rows with an Edit/Delete bar: a row inserted above pushes Milk down, Bread's Delete now
  // sits where Milk's was. Its bar alone ("Edit") looks the same in every row; the row tells them apart.
  const before = barRows(1, [[10, 'Bread', 400], [20, 'Milk', 600]]);
  const fresh = barRows(2, [[30, 'Tea', 400], [40, 'Bread', 600], [50, 'Milk', 800]]);
  const driver = new LiveDriver([before, after()], [fresh]);
  const { res, events } = await run(
    driver,
    { planner: [act({ type: 'tap', target: { description: 'Delete on the Milk row', index: 24 } }), done()], grounder: [groundIndex(54)] },
    { profile: 'pro' },
  );
  assert.equal(res.status, 'passed', res.reason);
  assert.deepEqual(validations(events), ['missing-regrounded']);
  // Milk's Delete on the fresh screen (y 900-1000), not Bread's at the old point (y 750).
  assert.deepEqual(driver.performed, [{ type: 'tap', target: { x: 850, y: 950 } }]);
});

test('pro: a per-row Delete whose row did not move is tapped in place', async () => {
  const before = barRows(1, [[10, 'Bread', 400], [20, 'Milk', 600]]);
  const driver = new LiveDriver([before, after()], [barRows(2, [[30, 'Bread', 400], [40, 'Milk', 600]])]);
  const { res, events, calls } = await run(
    driver,
    { planner: [act({ type: 'tap', target: { description: 'Delete on the Milk row', index: 24 } }), done()] },
    { profile: 'pro' },
  );
  assert.equal(res.status, 'passed', res.reason);
  assert.deepEqual(validations(events), ['ok']);
  assert.equal(calls.length, 2);
  assert.deepEqual(driver.performed, [{ type: 'tap', target: { x: 850, y: 750 } }]);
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
  assert.deepEqual(events.flatMap((e) => (e.type === 'action-failed' ? [e.cause] : [])), ['foreground']);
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
  // The step's first screen, the fresh one validation took, the screen after the tap, and the final one the verifier judged.
  assert.deepEqual(observes, [screenshotHash(listBefore()), screenshotHash(fresh), screenshotHash(fresh), screenshotHash(fresh)]);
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

test('pro: a timed-out fresh observe counts the action as failed instead of acting blind', async () => {
  const driver = new LiveDriver([listBefore(), after()], [], async () => {
    throw Object.assign(new Error('4 DEADLINE_EXCEEDED: Deadline exceeded'), { code: 4 });
  });
  const { res, events, calls } = await run(
    driver,
    { planner: [act({ type: 'tap', target: { description: 'Milk', index: 4 } }), done('gave up')] },
    { profile: 'pro' },
  );
  assert.equal(res.status, 'passed', res.reason);
  assert.deepEqual(driver.performed, []);
  assert.deepEqual(validations(events), []);
  const failed = events.find((e) => e.type === 'action-failed');
  assert.match(failed?.type === 'action-failed' ? failed.error : '', /could not verify target Milk/);
  assert.equal(failed?.type === 'action-failed' ? failed.cause : '', 'validation');
  assert.match(promptOf(calls[1]!), /tap on Milk -> FAILED: could not verify target Milk: fresh observation failed \(4 DEADLINE_EXCEEDED/);
});

test('pro: a failed fresh observe more than 10 s after grounding counts the action as failed', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const driver = new LiveDriver([listBefore(), after()], [], async () => {
    t.mock.timers.tick(UNVERIFIED_MAX_AGE_MS + 1);
    throw new Error('uiautomator dump failed');
  });
  const { res, events, calls } = await run(
    driver,
    { planner: [act({ type: 'tap', target: { description: 'Milk', index: 4 } }), done('gave up')] },
    { profile: 'pro' },
  );
  assert.equal(res.status, 'passed', res.reason);
  assert.deepEqual(driver.performed, []);
  assert.deepEqual(validations(events), []);
  assert.match(promptOf(calls[1]!), /tap on Milk -> FAILED: could not verify target Milk: fresh observation failed \(uiautomator dump failed\)/);
});

test('pro: a disposed driver (DriverNotReadyError aborted) during the fresh observe ends the step', async () => {
  const driver = new LiveDriver([listBefore(), after()], [], async () => {
    throw new DriverNotReadyError('aborted', 'driver for emulator-5554 was disposed');
  });
  const { res, events } = await run(
    driver,
    { planner: [act({ type: 'tap', target: { description: 'Milk', index: 4 } }), done()] },
    { profile: 'pro' },
  );
  assert.equal(res.status, 'error');
  assert.match(res.reason, /driver not ready \(aborted\)/);
  assert.deepEqual(driver.performed, []);
  assert.deepEqual(validations(events), []);
});

test('pro: after a re-ground finds nothing on the fresh screen, the planner plans on that fresh screen', async () => {
  const before = screen(1, [row(3, 'Bread', 400), row(4, 'Milk', 600)]);
  // Milk was deleted by a sync between observe and act.
  const fresh = screen(2, [row(20, 'Bread', 400), row(21, 'Tea', 600)]);
  const driver = new LiveDriver([before], [fresh]);
  const { res, calls, events } = await run(
    driver,
    { planner: [act({ type: 'tap', target: { description: 'Milk', index: 4 } }), done('gave up')], grounder: [notFound('no Milk row')] },
    { profile: 'pro' },
  );
  assert.equal(res.status, 'passed', res.reason);
  assert.deepEqual(driver.performed, []);
  // The second planner turn sees the fresh screen (Tea), not the stale one.
  assert.match(promptOf(calls[2]!), /Tea/);
  const observed = events.flatMap((e) => (e.type === 'observe' ? [e.observation] : []));
  // The last is the final screen the verifier judged: this driver's stable screen, which never changed.
  assert.deepEqual(observed.map((o) => (o === fresh ? 'fresh' : 'stale')), ['stale', 'fresh', 'fresh', 'stale']);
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
  const { llm: inner, calls } = fakeLlm({ planner: [act({ type: 'tap', target: { description: 'Milk', index: 4 } }), done('gave up')], grounder: [groundIndex(21)], verifier: [verifierPass()] });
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
  assert.equal(failed?.type === 'action-failed' ? failed.cause : '', 'grounding');
  assert.equal(calls.length, 4);
  // Two planner turns, one grounder call and the verifier, 100 input tokens each: the grounder's usage once.
  assert.equal(res.usage.inputTokens, 400);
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
