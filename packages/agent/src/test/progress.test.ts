import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DeviceInfo, Driver, DriverAction, Observation, StableObservation, UiNode } from '@apollo-run/devices';
import { runFlashStep, type FlashEvent } from '../flash.js';
import { isOpaqueHierarchy, NoProgressGuard, screenFingerprint } from '../progress.js';
import { fakeLlm, node, observation, promptOf, reply } from '../testing/support.js';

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
  assert.equal(res.cause, 'max-actions', 'not stuck: the step ran out of actions');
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

test('taps while only a progress bar moves (10% to 90%) trip the guard', async () => {
  const bar = (pct: number) => node({ index: 3, role: 'progress_bar', text: `${pct}%`, label: `Loading ${pct}%`, bounds: { x: 100, y: 1000, width: 800, height: 40 } });
  // Each tap moves the bar and changes the screenshot; nothing else on the screen changes.
  const loading = (pct: number) => screen([button, bar(pct)], { n: pct });
  const driver = new FakeDriver([loading(10), loading(30), loading(50), loading(70), loading(90)]);
  const { res: pending, events } = run([tapSignIn(), tapSignIn(), tapSignIn(), tapSignIn(), tapSignIn()], driver);
  const res = await pending;
  assert.deepEqual([res.status, res.cause], ['failed', 'stuck']);
  assert.equal(driver.performed.length, 4);
  assert.equal(events.filter((e) => e.type === 'stuck').length, 1);
  // The bar's own text is not what decides: a moving text elsewhere is a change.
  const status = (t: string) => screen([button, node({ index: 3, role: 'text_view', text: t, bounds: { x: 100, y: 1000, width: 800, height: 40 } })]);
  assert.notEqual(screenFingerprint(status('10%')), screenFingerprint(status('30%')));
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

  // maxNoChange alone below the default maxRepeats: maxRepeats follows it down.
  const low = await run(taps(), new FakeDriver([login()]), { maxActions: 5, progress: { maxNoChange: 2 } }).res;
  assert.deepEqual([low.status, low.cause], ['failed', 'stuck']);
  assert.equal(low.actions.length, 2);
  assert.match(low.reason, /repeated 2 times/);
  assert.deepEqual([new NoProgressGuard({ maxNoChange: 2 }).maxRepeats, new NoProgressGuard({ maxNoChange: 9 }).maxRepeats], [2, 4]);
  // maxRepeats alone above the default maxNoChange is allowed: maxNoChange trips first.
  assert.doesNotThrow(() => new NoProgressGuard({ maxRepeats: 5 }));
  assert.doesNotThrow(() => new NoProgressGuard({ maxNoChange: 6, maxRepeats: 6 }));

  // A bad config rejects with a RangeError before the step starts: nothing observed, no model call.
  const bad = (progress: { maxNoChange?: number; maxRepeats?: number }) => {
    let observed = 0;
    const driver = new FakeDriver([login()]);
    driver.waitForStable = async () => { observed++; return { ...login(), stable: true, waitedMs: 0, polls: 1 }; };
    const { res, calls } = run([], driver, { progress });
    return { res, calls, observed: () => observed };
  };
  const zero = bad({ maxNoChange: 0 });
  await assert.rejects(zero.res, RangeError);
  assert.deepEqual([zero.calls.length, zero.observed()], [0, 0]);
  const both = bad({ maxNoChange: 2, maxRepeats: 3 });
  await assert.rejects(both.res, (err: unknown) => err instanceof RangeError && /maxRepeats \(3\) must not exceed progress\.maxNoChange \(2\)/.test(err.message));
  assert.deepEqual([both.calls.length, both.observed()], [0, 0]);
});

test('the clock is ignored only when it is the wall-clock time, in the status bar', () => {
  const at = (nodes: UiNode[], m: number, app?: string) => screenFingerprint(screen([button, ...nodes], { n: m, at: T0 + m * MIN, ...(app !== undefined ? { app } : {}) }));
  // The status-bar clock ticking, in 24h and 12h forms, with seconds and fractions.
  assert.equal(at([statusClock('21:41')], 0), at([statusClock('21:42')], 1));
  assert.equal(at([statusClock('9:41 PM')], 0), at([statusClock('9:43 p.m.')], 2));
  assert.equal(at([statusClock('21:41:05.250')], 0), at([statusClock('21:41:59')], 0));
  // The device clock in another time zone than the host: any time in the status bar is the clock.
  assert.equal(at([statusClock('3:15')], 0), at([statusClock('3:16')], 1));
  assert.equal(at([statusClock('03:15 AM')], 0), at([statusClock('03:17 AM')], 0));
  // A time picker incremented by the test, while the wall clock reads the same: a change.
  assert.notEqual(at([statusClock('21:41'), inApp('9:41 PM')], 0), at([statusClock('21:41'), inApp('9:42 PM')], 0));
  // A media position is content too.
  assert.notEqual(at([inApp('0:41')], 0), at([inApp('0:42')], 0));
  // With no foreground app known, the clock is looked for everywhere.
  assert.equal(at([inApp('Updated 21:41')], 0, ''), at([inApp('Updated 21:42')], 1, ''));
  // With no foreground app known, a time outside the status bar that is not the wall clock is content.
  assert.notEqual(at([inApp('Updated 3:15')], 0, ''), at([inApp('Updated 3:16')], 0, ''));
  // takenAt missing: compared with now (the whole-screen case).
  const hhmm = (d: Date) => `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
  const unknownTime = (t: string): Observation => ({ ...screen([button, inApp(t)], { app: '' }), takenAt: 0 });
  assert.equal(screenFingerprint(unknownTime(hhmm(new Date()))), screenFingerprint(unknownTime(hhmm(new Date(Date.now() + MIN)))));
});

test('the status bar band is 5% of the longer side: landscape, and a height of 0', () => {
  // Landscape 2400x1080: the band is 120 px, so a clock 100 px tall (more than 5% of 1080 = 54) is in it.
  const clock = (t: string) => node({ index: 9, role: 'text_view', text: t, bounds: { x: 2200, y: 0, width: 200, height: 100 } });
  const wide = (t: string) => screenFingerprint({ ...screen([button, clock(t)]), screen: { width: 2400, height: 1080 } });
  assert.equal(wide('3:15'), wide('3:16'));
  // A height of 0 falls back to the hierarchy's extent (2400 px tall here), so the band is 120 px
  // and a clock 100 px tall is in it (5% of the 1080 px width alone would be 54 px).
  const floor = node({ index: 11, role: 'text_view', text: 'footer', bounds: { x: 0, y: 2300, width: 1080, height: 100 } });
  const tall = (t: string) => node({ index: 9, role: 'text_view', text: t, bounds: { x: 0, y: 0, width: 200, height: 100 } });
  const zero = (t: string) => screenFingerprint({ ...screen([button, floor, tall(t)]), screen: { width: 1080, height: 0 } });
  assert.equal(zero('3:15'), zero('3:16'));
  // A missing screen falls back the same way.
  const none = (nodes: UiNode[]): Observation => {
    const { screen: _omit, ...rest } = screen([button, floor, ...nodes]);
    return rest;
  };
  assert.equal(screenFingerprint(none([tall('3:15')])), screenFingerprint(none([tall('3:16')])));
  // Below the band, a time is content.
  assert.notEqual(screenFingerprint(none([inApp('3:15')])), screenFingerprint(none([inApp('3:16')])));
});

test('progress indicators are ignored by normalised role; spinner is not one', () => {
  const fpOf = (role: string, text: string) => screenFingerprint(screen([button, node({ index: 3, role, text, label: `Loading ${text}` })]));
  assert.equal(fpOf('progress_bar', '10%'), fpOf('progress_bar', '70%'));
  assert.equal(fpOf('activity_indicator', '10%'), fpOf('activity_indicator', '70%'));
  assert.notEqual(fpOf('spinner', 'Monday'), fpOf('spinner', 'Tuesday'));
  assert.notEqual(screenFingerprint(login()), screenFingerprint(other()));
});

const size = { width: 1080, height: 2400 };
/** Below the status bar, 1080x2000: 83% of the screen. */
const big = { x: 0, y: 200, width: 1080, height: 2000 };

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
  const map = [button, node({ index: 2, role: 'map_view', bounds: big })];
  assert.equal(isOpaqueHierarchy(map, size), true);
  assert.notEqual(fp(map, 1), fp(map, 2));
  for (const role of ['surface_view', 'texture_view', 'web_view', 'video_view', 'flutter_view', 'map']) {
    assert.equal(isOpaqueHierarchy([button, node({ role, bounds: big })], size), true, role);
  }
  // A web view with an accessible tree is not opaque.
  assert.equal(isOpaqueHierarchy([node({ index: 0, role: 'web_view', children: [1] }), node({ index: 1, role: 'text_view', text: 'Hello' })]), false);
  assert.equal(isOpaqueHierarchy([node({ role: 'text_view', text: 'Hello' })]), false);
  // Surfaces count only when visible and at least 10% of the screen; the role is matched whole.
  assert.equal(isOpaqueHierarchy([button, node({ role: 'surface_view', visibleToUser: false, bounds: { x: 0, y: 0, width: 0, height: 0 } })], size), false, 'hidden 0x0 surface');
  assert.equal(isOpaqueHierarchy([button, node({ role: 'surface_view', visibleToUser: false, bounds: big })], size), false, 'hidden surface');
  assert.equal(isOpaqueHierarchy([button, node({ role: 'texture_view', bounds: { x: 0, y: 1000, width: 300, height: 250 } })], size), false, 'small surface (an ad)');
  // (Labelled, so the canvas rule does not apply: only the surface role could make these opaque.)
  assert.equal(isOpaqueHierarchy([button, node({ role: 'heat_map', label: 'Activity', bounds: big })], size), false, 'heat_map');
  assert.equal(isOpaqueHierarchy([button, node({ role: 'sitemap_view', label: 'Site map', bounds: big })], size), false, 'sitemap_view');
  assert.equal(isOpaqueHierarchy([button, node({ role: 'map', label: 'Map', bounds: big })], size), true, 'map');
  // A canvas under a status-bar clock: the clock does not make the hierarchy readable.
  const clocked = [node({ index: 0, role: 'frame_layout', id: 'content', children: [1] }), node({ index: 1, role: 'view' }), statusClock('21:41')];
  assert.equal(isOpaqueHierarchy(clocked, size), true);
  assert.notEqual(fp(clocked, 1), fp(clocked, 2));
  // A drawing view with an id, next to a labelled toolbar button: a childless canvas over half the screen.
  const drawing = [button, node({ index: 6, role: 'drawing_view', id: 'com.example:id/canvas', bounds: big })];
  assert.equal(isOpaqueHierarchy(drawing, size), true);
  assert.notEqual(fp(drawing, 1), fp(drawing, 2));
  // The same view with a label, or smaller than half the screen, is not a canvas.
  assert.equal(isOpaqueHierarchy([button, node({ index: 6, role: 'drawing_view', label: 'Signature', bounds: big })], size), false);
  assert.equal(isOpaqueHierarchy([button, node({ index: 6, role: 'image_view', id: 'avatar', bounds: { x: 0, y: 200, width: 1080, height: 600 } })], size), false);
  // An iOS map with its Legal link and logo as children is still opaque; a map or WebView with a big child is not.
  const iosMap = [
    node({ index: 20, role: 'map', bounds: { x: 0, y: 100, width: 1080, height: 2300 }, children: [21, 22] }),
    node({ index: 21, role: 'link', label: 'Legal', bounds: { x: 950, y: 2300, width: 100, height: 40 } }),
    node({ index: 22, role: 'image', label: 'Apple Maps', bounds: { x: 20, y: 2300, width: 120, height: 40 } }),
  ];
  assert.equal(isOpaqueHierarchy(iosMap, size), true);
  assert.notEqual(fp(iosMap, 1), fp(iosMap, 2));
  const webWithContent = [node({ index: 30, role: 'web_view', bounds: big, children: [31] }), node({ index: 31, role: 'text_view', text: 'Article', bounds: big })];
  assert.equal(isOpaqueHierarchy(webWithContent, size), false);
  // A video player with a small child is not accepted like a map: only map and web_view are.
  assert.equal(isOpaqueHierarchy([node({ index: 40, role: 'video_view', bounds: big, children: [41] }), node({ index: 41, role: 'button', label: 'Play', bounds: { x: 0, y: 300, width: 100, height: 100 } })], size), false);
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

test('stuck outside the app: the prompt says done cannot pass, not that launch_app must follow', async () => {
  const home = screen([node({ index: 1, role: 'text_view', text: 'Clock', bounds: { x: 0, y: 600, width: 100, height: 100 } })], { app: 'com.android.launcher' });
  // The app never comes up: four launch_app attempts leave the launcher unchanged.
  const launch = () => act({ type: 'launch_app', appId: 'com.example.app' });
  const driver = new FakeDriver([home]);
  const { res: pending, calls } = run([launch(), launch(), launch(), launch(), verdict('done', 'looks fine')], driver, { appIds: ['com.example.app'] });
  const res = await pending;
  assert.equal(driver.performed.length, 4);
  assert.equal(calls.length, 5);
  const last = promptOf(calls[4]!);
  assert.match(last, /repeated 4 times with no screen change; no more actions are allowed: answer done or failed; outside the app under test: [^\n]*?; a done verdict cannot pass outside the app under test/);
  // Before the guard tripped, launch_app was still the way back.
  assert.match(promptOf(calls[3]!), /the next action must be launch_app of com\.example\.app/);
  const lastLine = last.slice(last.lastIndexOf('repeated 4 times'));
  assert.doesNotMatch(lastLine, /the next action must be launch_app/);
  // And a done verdict does not pass there.
  assert.equal(res.status, 'failed');
  assert.match(res.reason, /cannot pass while outside the app under test/);
});
