// `act` with `actions`: several actions in one call, each judged on the stable screen after the one before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SHOP_APP, shopApp, type FakeAppSpec } from '@apollo-run/agent/testing';
import { acquire, call, EMAIL, indexOf, PASSWORD, refused, world, type Observed } from './test-support/host-world.js';

interface Acted {
  action: string;
  performed: string[];
  error: string | null;
  completed?: number;
  timings: { observeMs: number; performMs: number; settleMs: number };
  observation: Observed['observation'];
}

test('act actions: a whole sign-in form in one call; indices from the observation before it', async (t) => {
  const w = await world(t, {}, { env: { APP_PASSWORD: PASSWORD } });
  const session = await acquire(w);
  const { out: obs } = await call<Observed>(w, 'observe_device', { session, includeScreenshot: false });
  const el = obs.observation.elements;
  const { out } = await call<Acted>(w, 'act_on_device', {
    session,
    actions: [
      { type: 'input_text', text: EMAIL, target: { index: indexOf(el, 'Email') } },
      { type: 'input_text', text: PASSWORD, target: { index: indexOf(el, 'Password') } },
      { type: 'tap', target: { index: indexOf(el, 'Log in') } },
    ],
  });
  assert.equal(out.error, null);
  assert.equal(out.completed, 3);
  assert.equal(out.action, 'input_text, input_text, tap');
  assert.equal(out.performed.length, 5, JSON.stringify(out.performed));
  assert.match(out.observation.elements, /Welcome/);
  assert.ok(out.timings.performMs >= 0 && out.timings.settleMs >= 0 && out.timings.observeMs >= 0);
  // The first action's screen observed once; the later ones reuse the stable observation after the one before.
  const driver = w.drivers[0]!;
  assert.deepEqual(driver.performed.map((a) => a.type), ['tap', 'input_text', 'tap', 'input_text', 'tap']);
});

test('act actions: an action whose element is gone stops the batch; earlier ones stay done', async (t) => {
  const w = await world(t, {}, { env: { APP_PASSWORD: PASSWORD } });
  const session = await acquire(w);
  const { out: obs } = await call<Observed>(w, 'observe_device', { session, includeScreenshot: false });
  const el = obs.observation.elements;
  const { out } = await call<Acted>(w, 'act_on_device', {
    session,
    actions: [
      { type: 'input_text', text: EMAIL, target: { index: indexOf(el, 'Email') } },
      { type: 'input_text', text: PASSWORD, target: { index: indexOf(el, 'Password') } },
      { type: 'tap', target: { index: indexOf(el, 'Log in') } },
      // Home has no Email field: refused on the screen after the tap.
      { type: 'tap', target: { index: indexOf(el, 'Email') } },
    ],
  });
  assert.equal(out.completed, 3);
  assert.match(out.error ?? '', /^action 4 \(tap\) was not performed: element .* is no longer on the screen/);
  assert.match(out.observation.elements, /Welcome/);
});

test('act actions: refused as a whole when one breaks the policy or holds a secret; action and actions are exclusive', async (t) => {
  const w = await world(t);
  const session = await acquire(w);
  await call<Observed>(w, 'observe_device', { session, includeScreenshot: false });
  await refused(w, 'act_on_device', { session, actions: [{ type: 'back' }, { type: 'kill_app', appId: 'com.other.app' }] }, /refused by policy/);
  await refused(w, 'act_on_device', { session, actions: [{ type: 'back' }, { type: 'input_text', text: '${secrets.pin}' }] }, /run_tests/);
  assert.deepEqual(w.drivers[0]!.performed, [], 'nothing was performed');
  await refused(w, 'act_on_device', { session, action: { type: 'back' }, actions: [{ type: 'back' }] }, /either action or actions/);
  await refused(w, 'act_on_device', { session }, /either action or actions/);
});

test('act actions: an action the device cannot do is named by acquire_device and refused before anything runs', async (t) => {
  const w = await world(t, {}, { driver: (app) => { Object.assign(app, { unsupportedActions: ['set_network', 'biometric'] }); } });
  const { out: acquired } = await call<{ session: string; unsupportedActions: string[] }>(w, 'acquire_device', {});
  assert.deepEqual(acquired.unsupportedActions, ['set_network', 'biometric']);
  const session = acquired.session;
  // Without the device-settings opt-in too: the refusal is the device's, not one an opt-in would lift.
  await refused(w, 'act_on_device', { session, action: { type: 'set_network', mode: 'offline' } }, /this device cannot do set_network.*nothing was performed/s);
  await refused(w, 'act_on_device', { session, actions: [{ type: 'back' }, { type: 'biometric', result: 'match' }] }, /this device cannot do biometric.*nothing was performed/s);
  assert.deepEqual(w.drivers[0]!.performed, [], 'nothing was performed');
});

test('act actions: a fingerprint refused on an adb-connected emulator says which serial it needs', async (t) => {
  const w = await world(t, {}, {
    devices: [{ id: '127.0.0.1:5555', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14', state: 'ready' }],
    driver: (app) => { Object.assign(app, { unsupportedActions: ['biometric'] }); },
  });
  const session = await acquire(w);
  await refused(w, 'act_on_device', { session, action: { type: 'biometric', result: 'match' } }, /cannot do biometric.*needs the emulator's own emulator-NNNN serial.*nothing was performed/s);
});

test('act actions: the network switch refused over adb connect says why', async (t) => {
  const w = await world(t, {}, {
    devices: [{ id: '192.168.1.20:5555', platform: 'android', kind: 'physical', name: 'Pixel', osVersion: '14', state: 'ready' }],
    driver: (app) => { Object.assign(app, { unsupportedActions: ['set_network', 'biometric'] }); },
  });
  const session = await acquire(w);
  await refused(w, 'act_on_device', { session, action: { type: 'set_network', mode: 'offline' } }, /cannot do set_network.*reached over the network.*would disconnect it.*nothing was performed/s);
  await refused(w, 'act_on_device', { session, action: { type: 'biometric', result: 'match' } }, /cannot do biometric: android physical 192\.168\.1\.20:5555; nothing was performed/);
});

/** The centre of the first element whose line in get_ui_tree holds `needle`. */
async function centreOf(w: Awaited<ReturnType<typeof world>>, session: string, needle: string): Promise<{ x: number; y: number }> {
  const { out } = await call<{ tree: string }>(w, 'get_ui_tree', { session });
  const line = out.tree.split('\n').find((l) => l.includes(needle));
  const m = /@\((\d+),(\d+),(\d+),(\d+)\)/.exec(line ?? '');
  assert.ok(m, `no element ${needle} in ${out.tree}`);
  const [x, y, width, height] = m.slice(1).map(Number) as [number, number, number, number];
  return { x: x + Math.floor(width / 2), y: y + Math.floor(height / 2) };
}

test('act actions: a point of a later action runs while the element it named is still there', async (t) => {
  const w = await world(t, {}, { env: { APP_PASSWORD: PASSWORD } });
  const session = await acquire(w);
  const { out: obs } = await call<Observed>(w, 'observe_device', { session, includeScreenshot: false });
  const el = obs.observation.elements;
  const login = await centreOf(w, session, '"Log in"');
  const { out } = await call<Acted>(w, 'act_on_device', {
    session,
    actions: [
      { type: 'input_text', text: EMAIL, target: { index: indexOf(el, 'Email') } },
      { type: 'input_text', text: PASSWORD, target: { index: indexOf(el, 'Password') } },
      { type: 'tap', target: login },
    ],
  });
  assert.equal(out.error, null);
  assert.equal(out.completed, 3);
  assert.match(out.observation.elements, /Welcome/);
});

test('act actions: a point of a later action is refused once the screen changed under it', async (t) => {
  const w = await world(t, {}, { env: { APP_PASSWORD: PASSWORD } });
  const session = await acquire(w);
  const { out: obs } = await call<Observed>(w, 'observe_device', { session, includeScreenshot: false });
  const el = obs.observation.elements;
  const email = await centreOf(w, session, '"Email"');
  const { out } = await call<Acted>(w, 'act_on_device', {
    session,
    actions: [
      { type: 'input_text', text: EMAIL, target: { index: indexOf(el, 'Email') } },
      { type: 'input_text', text: PASSWORD, target: { index: indexOf(el, 'Password') } },
      { type: 'tap', target: { index: indexOf(el, 'Log in') } },
      // Picked on the sign-in form; Home shows something else there (or nothing).
      { type: 'tap', target: email },
    ],
  });
  assert.equal(out.completed, 3);
  assert.match(out.error ?? '', /^action 4 \(tap\) was not performed: point \(\d+, \d+\) (named|showed no element).*the screen changed; nothing was done/);
  assert.equal(w.drivers[0]!.performed.filter((a) => a.type === 'tap').length, 3, 'the tap at the point was not performed');
});

test('act actions: a later swipe at a point runs while its scroll container is in place; a tap on the moved row does not', async (t) => {
  const w = await world(t, {}, { app: shopApp });
  const session = await acquire(w);
  await call<Observed>(w, 'observe_device', { session, includeScreenshot: false });
  const row = { x: 300, y: 1100 };
  const { out } = await call<Acted>(w, 'act_on_device', {
    session,
    actions: [
      { type: 'swipe', direction: 'up', target: row },
      // The first swipe moved the row under the point: the list is still there, so this swipe runs.
      { type: 'swipe', direction: 'up', target: row },
      // A tap names the row it was picked on, which has scrolled away.
      { type: 'tap', target: row },
    ],
  });
  assert.equal(out.completed, 2, out.error ?? '');
  assert.match(out.error ?? '', /^action 3 \(tap\) was not performed: point \(300, 1100\) named .*the screen changed/);
  assert.equal(w.drivers[0]!.performed.filter((a) => a.type === 'tap').length, 0);
});

/** A root content view that a Done button resizes (as hiding the keyboard does), and a tall form in it. */
function resizingApp(): FakeAppSpec {
  return {
    appId: SHOP_APP,
    start: 'form',
    screens: {
      form: {
        render: (app) => {
          const height = app.data.done ? 2272 : 1300;
          return [
            {
              key: 'root', className: 'android.widget.FrameLayout', id: 'android:id/content', bounds: { x: 0, y: 128, width: 1080, height },
              children: [{ key: 'done', className: 'android.widget.Button', text: 'Done', bounds: { x: 40, y: 200, width: 300, height: 120 }, onTap: (a) => { a.data.done = true; } }],
            },
          ];
        },
      },
    },
  };
}

test('act actions: a later swipe runs on a root view that was laid out again; a tap there does not', async (t) => {
  const w = await world(t, {}, { app: resizingApp });
  const session = await acquire(w);
  const { out: obs } = await call<Observed>(w, 'observe_device', { session, includeScreenshot: false });
  const done = indexOf(obs.observation.elements, 'Done');
  const spot = { x: 540, y: 1000 };
  const { out } = await call<Acted>(w, 'act_on_device', {
    session,
    actions: [{ type: 'tap', target: { index: done } }, { type: 'swipe', direction: 'up', target: spot }, { type: 'tap', target: spot }],
  });
  assert.equal(out.completed, 2, out.error ?? '');
  assert.match(out.error ?? '', /^action 3 \(tap\) was not performed: point \(540, 1000\) named .*the screen changed/);
});
