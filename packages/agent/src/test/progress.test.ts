import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DeviceInfo, Driver, DriverAction, Observation, StableObservation, UiNode } from '@appolo/devices';
import { runFlashStep, type FlashEvent } from '../flash.js';
import { isOpaqueHierarchy, NoProgressGuard, screenFingerprint } from '../progress.js';
import { fakeLlm, node, observation, promptOf, reply } from './support.js';

const shot = (n: number) => new Uint8Array([0xff, 0xd8, 0xff, 0xe0, n]);

/** Screens come from a list (the last one repeats), one step per performed action. */
class FakeDriver implements Driver {
  readonly device: DeviceInfo = { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14' };
  readonly performed: DriverAction[] = [];
  private i = 0;
  constructor(private readonly screens: Observation[], private readonly fail?: (a: DriverAction) => boolean) {}
  async observe(): Promise<Observation> { return this.screens[Math.min(this.i, this.screens.length - 1)]!; }
  async waitForStable(): Promise<StableObservation> { return { ...(await this.observe()), stable: true, waitedMs: 0, polls: 1 }; }
  async perform(action: DriverAction): Promise<void> {
    this.performed.push(action);
    if (this.fail?.(action)) throw new Error('element is not attached to the page');
    this.i++;
  }
  async startRecording(): Promise<void> {}
  async stopRecording(): Promise<void> {}
  async dispose(): Promise<void> {}
}

const base = { plan: '[→ step]', think: 'thinking' };
const act = (action: unknown) => reply({ ...base, decision: { status: 'act', action } });
const verdict = (status: 'done' | 'failed', reason = 'judged') => reply({ ...base, decision: { status, reason } });
const tapSignIn = () => act({ type: 'tap', target: { description: 'the Sign in button', index: 4 } });
const wait = () => act({ type: 'wait', seconds: 0.001 });
const run = (planner: ReturnType<typeof act>[], driver: Driver, extra: Partial<Parameters<typeof runFlashStep>[0]> = {}) => {
  const { llm, calls } = fakeLlm({ planner });
  const events: FlashEvent[] = [];
  const res = runFlashStep({ goal: 'Sign in', driver, llm, signal: new AbortController().signal, maxActions: 10, onEvent: (e) => events.push(e), ...extra });
  return { res, calls, events };
};

/** 21:41 local time on the host, which is what the clock is compared with. */
const T0 = new Date(2026, 11, 13, 21, 41, 0).getTime();
const MIN = 60_000;

const button = node({ index: 4, role: 'button', text: 'Sign in', bounds: { x: 100, y: 200, width: 400, height: 100 } });
/** The status-bar clock: inside the top 5% of a 2400 px screen. */
const statusClock = (text: string) => node({ index: 9, role: 'text_view', text, bounds: { x: 0, y: 0, width: 100, height: 50 } });
/** An in-app time (a picker, a media position) well below the status bar. */
const inApp = (text: string) => node({ index: 10, role: 'text_view', text, bounds: { x: 0, y: 1000, width: 200, height: 80 } });
const screen = (nodes: UiNode[], opts: { n?: number; at?: number; app?: string } = {}): Observation => ({
  ...observation(nodes), screenshot: shot(opts.n ?? 1), takenAt: opts.at ?? T0, foregroundApp: opts.app ?? 'com.example.app',
});
/** The login screen at minute `m` after T0, the clock ticking and the screenshot new each time. */
const login = (m = 0) => screen([button, statusClock(`9:${41 + m}`)], { n: m + 1, at: T0 + m * MIN });
const other = (): Observation => screen([button, node({ index: 2, text: 'Wrong password' })], { n: 50 });

test('spec: tapping the same point 4 times with no change fails the step as stuck, after one verdict-only turn', async () => {
  // A new screenshot and a clock tick every time, same hierarchy otherwise: no progress.
  const driver = new FakeDriver([login(0), login(1), login(2), login(3), login(4)]);
  const { res: pending, calls, events } = run([tapSignIn(), tapSignIn(), tapSignIn(), tapSignIn(), tapSignIn()], driver);
  const res = await pending;
  assert.equal(res.status, 'failed');
  assert.equal(res.cause, 'stuck');
  assert.match(res.reason, /tap at \(300, 250\) repeated 4 times with no screen change/);
  assert.equal(driver.performed.length, 4);
  assert.equal(res.actions.length, 4);
  assert.equal(calls.length, 5, 'the planner gets one turn after the guard trips');
  assert.deepEqual(events.filter((e) => e.type === 'stuck'), [{ type: 'stuck', reason: res.reason, noChange: 4, repeats: 4 }]);
  // The planner was warned on every unchanged turn, and told on the last one that only a verdict is left.
  assert.match(promptOf(calls[3]!), /screen unchanged \(same tap 3 of 4 times before stuck\)/);
  assert.match(promptOf(calls[4]!), /repeated 4 times with no screen change; no more actions are allowed: answer done or failed/);
});

test('after the guard trips, the planner verdict is used', async () => {
  const taps = () => [tapSignIn(), tapSignIn(), tapSignIn(), tapSignIn()];
  const done = await run([...taps(), verdict('done', 'signed in')], new FakeDriver([login()])).res;
  assert.deepEqual([done.status, done.reason, done.cause], ['passed', 'signed in', undefined]);
  const failed = await run([...taps(), verdict('failed', 'button does nothing')], new FakeDriver([login()])).res;
  assert.deepEqual([failed.status, failed.reason, failed.cause], ['failed', 'button does nothing', undefined]);
});

test('a screen change resets the count', async () => {
  // Taps 1-2 change nothing, tap 3 shows an error, taps 4-6 change nothing: no run reaches 4.
  const driver = new FakeDriver([login(), login(), login(), other(), other(), other(), other()]);
  const { res: pending } = run(Array.from({ length: 7 }, tapSignIn), driver, { maxActions: 6 });
  const res = await pending;
  assert.equal(res.status, 'failed', res.reason);
  assert.equal(res.cause, undefined);
  assert.match(res.reason, /max actions \(6\)/);
  assert.equal(driver.performed.length, 6);
});

test('different actions on an unchanged screen reach maxNoChange; waits do not count', async () => {
  const { res: pending } = run(
    [tapSignIn(), act({ type: 'back' }), wait(), act({ type: 'press_key', key: 'enter' }), wait(), tapSignIn(), tapSignIn()],
    new FakeDriver([login()]),
  );
  const res = await pending;
  assert.deepEqual([res.status, res.cause], ['failed', 'stuck']);
  assert.equal(res.reason, 'stuck: 4 actions in a row with no screen change');
  assert.deepEqual(res.actions.map((a) => a.action.type), ['tap', 'back', 'wait', 'press_key', 'wait', 'tap']);
});

test('a progress bar going 10% to 70% over 4 waits is not stuck', async () => {
  const loading = (pct: number) => screen([button, node({ index: 3, role: 'progress_bar', text: `${pct}%`, label: `Loading ${pct}%` })], { n: pct });
  // Waits do not reach the driver, so the screens advance with each observation instead.
  const driver = new FakeDriver([loading(10)]);
  const screens = [loading(10), loading(30), loading(50), loading(70), loading(70)];
  let i = 0;
  driver.waitForStable = async () => ({ ...screens[Math.min(i++, screens.length - 1)]!, stable: true, waitedMs: 0, polls: 1 });
  const { res: pending, events } = run([wait(), wait(), wait(), wait(), verdict('done', 'loaded')], driver, { maxActions: 5 });
  const res = await pending;
  assert.equal(res.status, 'passed', res.reason);
  assert.equal(events.filter((e) => e.type === 'stuck').length, 0);
  assert.equal(res.actions.length, 4);
});

test('input_text that changes the field resets the count', async () => {
  const field = (text?: string) => node({ index: 5, role: 'text_field', ...(text ? { text } : {}), editable: true, bounds: { x: 100, y: 400, width: 400, height: 100 } });
  const empty = screen([button, field()]);
  const typed = screen([button, field('ana@example.com')]);
  // Taps 1-3 change nothing, the typing changes the field, taps 5-7 change nothing: 7 actions, never 4 in a row.
  const driver = new FakeDriver([empty, empty, empty, empty, typed]);
  const { res: pending, events } = run(
    [tapSignIn(), tapSignIn(), tapSignIn(), act({ type: 'input_text', text: 'ana@example.com' }), tapSignIn(), tapSignIn(), tapSignIn(), verdict('done')],
    driver,
  );
  const res = await pending;
  assert.equal(res.status, 'passed', res.reason);
  assert.equal(driver.performed.length, 7);
  assert.equal(events.filter((e) => e.type === 'stuck').length, 0);
});

test('a driver action that throws on an unchanged screen counts toward stuck', async () => {
  const driver = new FakeDriver([login()], (a) => a.type === 'tap');
  const { res: pending, calls } = run([tapSignIn(), tapSignIn(), tapSignIn(), tapSignIn(), tapSignIn()], driver);
  const res = await pending;
  assert.deepEqual([res.status, res.cause], ['failed', 'stuck']);
  assert.equal(driver.performed.length, 4);
  assert.equal(res.actions.length, 0, 'failed actions are not replayable');
  assert.match(promptOf(calls[1]!), /tap on the Sign in button -> FAILED: element is not attached to the page, screen unchanged \(1 of 4 actions before stuck\)/);
});

test('leaving the app and coming back resets the count', async () => {
  const home = screen([node({ index: 1, role: 'text_view', text: 'Clock', bounds: { x: 0, y: 600, width: 100, height: 100 } })], { app: 'com.android.launcher', n: 99 });
  // Taps 1-3 change nothing, tap 4 lands on the launcher, launch_app returns, taps 6-8 change nothing.
  const driver = new FakeDriver([login(), login(), login(), login(), home, login()]);
  const { res: pending, events } = run(
    [tapSignIn(), tapSignIn(), tapSignIn(), tapSignIn(), act({ type: 'launch_app', appId: 'com.example.app' }), tapSignIn(), tapSignIn(), tapSignIn(), verdict('done')],
    driver,
    { appIds: ['com.example.app'] },
  );
  const res = await pending;
  assert.equal(res.status, 'passed', res.reason);
  assert.equal(driver.performed.length, 8);
  assert.equal(events.filter((e) => e.type === 'stuck').length, 0);
});

test('set_appearance that changes only the pixels is a change', async () => {
  const light = screen([button], { n: 1 });
  const dark = screen([button], { n: 2 });
  // Taps 1-3 change nothing; dark mode changes only the screenshot, which resets the count.
  const driver = new FakeDriver([light, light, light, light, dark]);
  const { res: pending, events } = run(
    [tapSignIn(), tapSignIn(), tapSignIn(), act({ type: 'set_appearance', mode: 'dark' }), tapSignIn(), verdict('done')],
    driver,
    { allow: { allowDeviceSettings: true } },
  );
  const res = await pending;
  assert.equal(res.status, 'passed', res.reason);
  assert.equal(driver.performed.length, 5);
  assert.equal(events.filter((e) => e.type === 'stuck').length, 0);
});

test('thresholds are options, and progress: false turns the guard off', async () => {
  const taps = () => Array.from({ length: 6 }, tapSignIn);
  const off = await run(taps(), new FakeDriver([login()]), { maxActions: 5, progress: false }).res;
  assert.equal(off.status, 'failed');
  assert.match(off.reason, /max actions \(5\)/);

  const two = await run(taps(), new FakeDriver([login()]), { maxActions: 5, progress: { maxRepeats: 2 } }).res;
  assert.deepEqual([two.status, two.cause], ['failed', 'stuck']);
  assert.equal(two.actions.length, 2);

  await assert.rejects(run([], new FakeDriver([login()]), { progress: { maxNoChange: 0 } }).res, RangeError);
  await assert.rejects(run([], new FakeDriver([login()]), { progress: { maxRepeats: 5 } }).res, /maxRepeats \(5\) must not exceed progress\.maxNoChange \(4\)/);
  assert.doesNotThrow(() => new NoProgressGuard({ maxNoChange: 6, maxRepeats: 6 }));
});

test('the clock is ignored only when it is the wall-clock time, in the status bar', () => {
  const at = (nodes: UiNode[], m: number, app?: string) => screenFingerprint(screen([button, ...nodes], { n: m, at: T0 + m * MIN, ...(app !== undefined ? { app } : {}) }));
  // The status-bar clock ticking, in 24h and 12h forms, with seconds and fractions.
  assert.equal(at([statusClock('21:41')], 0), at([statusClock('21:42')], 1));
  assert.equal(at([statusClock('9:41 PM')], 0), at([statusClock('9:43 p.m.')], 2));
  assert.equal(at([statusClock('21:41:05.250')], 0), at([statusClock('21:41:59')], 0));
  // A status-bar time far from the clock is content.
  assert.notEqual(at([statusClock('3:15')], 0), at([statusClock('3:16')], 0));
  // A time picker incremented by the test, while the wall clock reads the same: a change.
  assert.notEqual(at([statusClock('21:41'), inApp('9:41 PM')], 0), at([statusClock('21:41'), inApp('9:42 PM')], 0));
  // A media position is content too.
  assert.notEqual(at([inApp('0:41')], 0), at([inApp('0:42')], 0));
  // With no foreground app known, the clock is looked for everywhere.
  assert.equal(at([inApp('Updated 21:41')], 0, ''), at([inApp('Updated 21:42')], 1, ''));
  // takenAt missing: compared with now.
  const hhmm = (d: Date) => `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
  const unknownTime = (t: string): Observation => ({ ...screen([button, statusClock(t)]), takenAt: 0 });
  assert.equal(screenFingerprint(unknownTime(hhmm(new Date()))), screenFingerprint(unknownTime(hhmm(new Date(Date.now() + MIN)))));
});

test('progress indicators are ignored by normalised role; spinner is not one', () => {
  const fpOf = (role: string, text: string) => screenFingerprint(screen([button, node({ index: 3, role, text, label: `Loading ${text}` })]));
  assert.equal(fpOf('progress_bar', '10%'), fpOf('progress_bar', '70%'));
  assert.equal(fpOf('activity_indicator', '10%'), fpOf('activity_indicator', '70%'));
  assert.notEqual(fpOf('spinner', 'Monday'), fpOf('spinner', 'Tuesday'));
  assert.notEqual(screenFingerprint(login()), screenFingerprint(other()));
});

test('the screenshot counts when the hierarchy is opaque, and only then', () => {
  const fp = (nodes: UiNode[], n: number) => screenFingerprint(screen(nodes, { n }));
  // A plain screen: a cursor blink in the screenshot is not a change.
  assert.equal(fp([button], 1), fp([button], 2));
  // Containers only (a game, a canvas): the image is the screen.
  const canvas = [node({ index: 0, role: 'frame_layout', id: 'content', children: [1] }), node({ index: 1, role: 'view' })];
  assert.equal(isOpaqueHierarchy(canvas), true);
  assert.equal(fp(canvas, 1), fp(canvas, 1));
  assert.notEqual(fp(canvas, 1), fp(canvas, 2));
  // A map with a labelled toolbar: the childless map_view makes it opaque.
  const map = [button, node({ index: 2, role: 'map_view' })];
  assert.equal(isOpaqueHierarchy(map), true);
  assert.notEqual(fp(map, 1), fp(map, 2));
  for (const role of ['surface_view', 'texture_view', 'web_view', 'video_view', 'flutter_view', 'map']) {
    assert.equal(isOpaqueHierarchy([button, node({ role })]), true, role);
  }
  // A web view with an accessible tree is not opaque.
  assert.equal(isOpaqueHierarchy([node({ index: 0, role: 'web_view', children: [1] }), node({ index: 1, role: 'text_view', text: 'Hello' })]), false);
  assert.equal(isOpaqueHierarchy([node({ role: 'text_view', text: 'Hello' })]), false);
  // No hierarchy: the screenshot is all there is.
  assert.equal(fp([], 1), fp([], 1));
  assert.notEqual(fp([], 1), fp([], 2));
});

test('NoProgressGuard: waits neither count nor break identical actions; repeat taps count each tap', () => {
  const g = new NoProgressGuard({ maxNoChange: 10, maxRepeats: 3 });
  const tap = { action: { type: 'tap' as const, target: { x: 1, y: 2 } } };
  const pause = { action: { type: 'wait' as const, ms: 10 } };
  assert.equal(g.record([tap], false), undefined);
  assert.equal(g.record([pause], false), undefined);
  assert.equal(g.record([pause], false), undefined);
  assert.equal(g.status(), '1 of 10 actions before stuck');
  assert.equal(g.record([tap], false), undefined);
  assert.equal(g.status(), 'same tap 2 of 3 times before stuck');
  assert.equal(g.record([tap], true), undefined, 'a change resets');
  assert.equal(g.status(), undefined);
  assert.equal(g.record([tap], false), undefined);
  assert.equal(g.record([tap], false), undefined);
  assert.deepEqual(g.record([pause, tap], false), { reason: 'stuck: tap at (1, 2) repeated 3 times with no screen change', noChange: 3, repeats: 3 });
  // The same point with a different selector is a different action.
  const h = new NoProgressGuard({ maxNoChange: 10, maxRepeats: 2 });
  assert.equal(h.record([{ ...tap, selector: { index: 1 } }], false), undefined);
  assert.equal(h.record([{ ...tap, selector: { index: 2 } }], false), undefined);
  // A tap with repeat: 3 is three device actions, as for maxActions.
  const r = new NoProgressGuard();
  assert.equal(r.record([{ action: { type: 'tap', target: { x: 1, y: 2 }, repeat: 3 } }], false), undefined);
  assert.deepEqual(r.record([{ action: { type: 'back' } }], false), { reason: 'stuck: 4 actions in a row with no screen change', noChange: 4, repeats: 1 });
});
