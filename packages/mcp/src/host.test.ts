// Host-agent tools end to end through an in-process MCP client: a temp workspace, a fake device pool
// leasing FakeApp drivers, and no model at all (no provider key, no models config): observe and act
// must work without one. Runs share the pool, with a scripted fake model only where a run is needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import * as http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { FakeApp, loginApp, reply, SHOP_APP, type FakeAppSpec, type FakeStep } from '@apollo-run/agent/testing';
import { parseHierarchy, type DeviceInfo, type Driver, type Observation, type UiNode } from '@apollo-run/devices';
import { findWorkspace } from '@apollo-run/spec';
import {
  checkSystemBars,
  hostElements,
  HostRefusal,
  HostSessions,
  IME_PACKAGE,
  intoSafeArea,
  isSystemApp,
  masksAny,
  placeholderRefusal,
  scrubMessage,
  secretMask,
  systemBars,
  type HostCallContext,
  uiTreeText,
} from './host.js';
import { secretRedactor } from './redaction.js';
import { InflightCalls } from './registry.js';
import { DEFAULT_HOST_ALLOW, DEFAULT_RUN_LIMITS, loadRunLimits } from './run-config.js';
import type { McpPool } from './runs.js';

import {
  EMAIL,
  PASSWORD,
  OTHER_APP,
  DEV_ENV,
  APP_ENV,
  world,
  text,
  call,
  refused,
  until,
  indexOf,
  images,
  acquire,
  APP_PID,
  logLine,
  fakeLogs,
  FAKE_MITMDUMP,
  type Acted,
  type CallResult,
  type Observed,
  type World,
} from './test-support/host-world.js';
test('host-agent: with no provider key or models config, acquire_device, observe_device and act_on_device drive the device', async (t) => {
  const w = await world(t, {}, { env: { PATH: process.env.PATH ?? '' } });
  const { tools } = await w.client.listTools();
  const hints = Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations]));
  assert.equal(hints.observe_device!.readOnlyHint, true);
  assert.equal(hints.list_devices!.readOnlyHint, true);
  assert.equal(hints.act_on_device!.destructiveHint, true);
  assert.equal(hints.release_device!.idempotentHint, true);

  const listed = await call<{ devices: { id: string; state: string; inUse: string | null }[]; hostSession: null }>(w, 'list_devices', {});
  assert.deepEqual(listed.out.devices.map((d) => [d.id, d.state, d.inUse]), [['emulator-5554', 'ready', null]]);

  const acquired = await call<{ session: string; device: { id: string }; appIds: string[]; env: string | null; allowed: Record<string, boolean>; next: string }>(
    w, 'acquire_device', { platform: 'android', app: SHOP_APP },
  );
  const session = acquired.out.session;
  assert.match(session, /^hs-[0-9a-f]{8}$/);
  assert.equal(acquired.out.device.id, 'emulator-5554');
  assert.deepEqual(acquired.out.appIds, [SHOP_APP]);
  assert.equal(acquired.out.env, 'dev', 'the workspace\'s default env');
  assert.ok(Object.values(acquired.out.allowed).every((v) => v === false), 'nothing beyond the app by default');
  assert.deepEqual(w.locks, [{ appId: SHOP_APP, schemes: [] }], 'Android device commands are locked to the app');
  const again = await call<{ devices: { inUse: string | null }[]; hostSession: { session: string } }>(w, 'list_devices', {});
  assert.equal(again.out.devices[0]!.inUse, 'host');
  assert.equal(again.out.hostSession.session, session);

  const observed = await call<Observed>(w, 'observe_device', { session });
  assert.equal(observed.out.observation.seq, 1);
  assert.equal(observed.out.observation.foregroundApp, SHOP_APP);
  assert.equal(observed.out.observation.leftApp, null);
  assert.deepEqual(observed.out.observation.screen, { width: 1080, height: 2400 });
  assert.match(observed.out.observation.elements, /"Sign in to Shop"/);
  assert.match(observed.out.observation.elements, /hint="Email"/);
  // The session's first observation sends the screenshot without being asked, and says why. (The fake's
  // 12-byte image has no readable header: its size and scale are left out; host-screenshot.test.ts has real ones.)
  const { note, ...shot } = observed.out.screenshot!;
  assert.deepEqual(shot, { sent: true, mimeType: 'image/png', bytes: w.drivers[0]!.snapshot().screenshot.byteLength, width: null, height: null, scale: null, quality: null });
  assert.match(note ?? '', /^sent as the session's first screenshot/);
  assert.equal(images(observed.result).length, 1, 'the screenshot is an image block');

  const email = indexOf(observed.out.observation.elements, 'hint="Email"');
  const typed = await call<Acted>(w, 'act_on_device', { session, action: { type: 'input_text', text: EMAIL, target: { index: email } } });
  assert.equal(typed.out.action, 'input_text');
  assert.equal(typed.out.error, null);
  assert.equal(typed.out.performed.length, 2, 'tap the field, then type');
  assert.match(typed.out.performed[0]!, /^tap target=\{"x":540,"y":570\}$/);
  assert.equal(typed.out.performed[1], `input_text text="${EMAIL}"`);
  assert.equal(typed.out.observation.seq, 2);
  assert.match(typed.out.observation.elements, new RegExp(`"${EMAIL}"`));
  assert.equal(typed.out.screenshot, null, 'act sends no screenshot unless asked');
  assert.equal(images(typed.result).length, 0);
  assert.equal(w.drivers[0]!.fields.email, EMAIL);

  // A point, a swipe without a target, a wait, back: all without a model.
  const point = w.drivers[0]!.centre('password');
  const tapped = await call<Acted>(w, 'act_on_device', { session, action: { type: 'tap', target: point }, includeScreenshot: true });
  assert.equal(w.drivers[0]!.focused, 'password');
  assert.equal(tapped.out.screenshot?.sent, true);
  assert.equal(tapped.out.screenshot?.note, null, 'a screenshot the call asked for needs no note');
  assert.equal(images(tapped.result).length, 1);
  const swiped = await call<Acted>(w, 'act_on_device', { session, action: { type: 'swipe', direction: 'up' } });
  assert.match(swiped.out.performed[0]!, /^swipe from=/);
  const waited = await call<Acted>(w, 'act_on_device', { session, action: { type: 'wait', seconds: 0.01 } });
  assert.deepEqual(waited.out.performed, ['wait ms=10']);
  await call(w, 'act_on_device', { session, action: { type: 'back' } });
  assert.deepEqual(w.drivers[0]!.performed.map((a) => a.type), ['tap', 'input_text', 'tap', 'swipe', 'back']);

  const released = await call<{ device: string | null; alreadyEnded: string | null }>(w, 'release_device', { session });
  assert.deepEqual(released.out, { session, device: 'emulator-5554', alreadyEnded: null });
  assert.deepEqual(w.releases, [w.drivers[0]]);
  const twice = await call<{ device: string | null; alreadyEnded: string | null }>(w, 'release_device', { session });
  assert.deepEqual(twice.out, { session, device: null, alreadyEnded: 'released by release_device' });
  await refused(w, 'observe_device', { session }, /^not_found: host session \S+ has ended \(released by release_device\)/);
});

test('host-agent: a driver that sees only the apps it is told about is told the session\'s app', async (t) => {
  const told: (readonly string[])[] = [];
  const w = await world(t, {}, { driver: (app) => { Object.assign(app, { expectApps: async (ids: readonly string[]) => { told.push(ids); } }); } });
  await acquire(w);
  assert.deepEqual(told, [[SHOP_APP]]);
});

test('host-agent: an index must be listed in the last observation and still be on the screen', async (t) => {
  const w = await world(t);
  const session = await acquire(w);
  await refused(w, 'act_on_device', { session, action: { type: 'tap', target: { index: 1 } } }, /no observation yet: call observe_device,/);
  const observed = await call<Observed>(w, 'observe_device', { session, includeScreenshot: false });
  assert.equal(observed.out.screenshot, null);
  await refused(w, 'act_on_device', { session, action: { type: 'tap', target: { index: 999 } } }, /element \[999\] is not listed in the last observation \(#1\)/);

  // The screen changes behind the host's back: the Log in button of observation #1 is gone.
  const login = indexOf(observed.out.observation.elements, '"Log in"');
  w.drivers[0]!.goTo('home');
  await refused(w, 'act_on_device', { session, action: { type: 'tap', target: { index: login } } }, /"Log in".* is no longer on the screen as observation #1 showed it.*nothing was done: call observe_device again/);
  assert.deepEqual(w.drivers[0]!.performed, [], 'a stale index is never tapped');

  // After a fresh observation its indices are the ones that count.
  const fresh = await call<Observed>(w, 'observe_device', { session, includeScreenshot: false });
  assert.equal(fresh.out.observation.seq, 2);
  const shop = indexOf(fresh.out.observation.elements, '"Start shopping"');
  const acted = await call<Acted>(w, 'act_on_device', { session, action: { type: 'tap', target: { index: shop } } });
  assert.equal(acted.out.error, null);
  assert.equal(w.drivers[0]!.performed.length, 1);
  await refused(w, 'act_on_device', { session, action: { type: 'tap', target: { x: 5000, y: 10 } } }, /point \(5000, 10\) is outside the 1080x2400 screen/);
  await refused(w, 'act_on_device', { session, action: { type: 'tap', target: { index: shop }, extra: 1 } }, /extra|Unrecognized|unrecognized/i);
});

test('host-agent: the planner\'s policy refuses other apps, clearState, leaving the app, device settings and biometrics unless the user allows them', async (t) => {
  const w = await world(t);
  const session = await acquire(w);
  // Each refusal says what was refused, that nothing was performed, and the one opt-in that would allow it.
  const cases: [Record<string, unknown>, RegExp, string][] = [
    [{ type: 'launch_app', appId: SHOP_APP, clearState: true }, /launch_app with clearState is not allowed/, 'launch_app with clearState needs the clear-state opt-in'],
    [{ type: 'home' }, /home is not allowed: leaving the app/, 'home needs the leave-app opt-in'],
    [{ type: 'press_key', key: 'Home' }, /press_key "Home" is not allowed: leaving the app/, 'press_key needs the leave-app opt-in'],
    [{ type: 'set_location', lat: 1, lon: 2 }, /set_location is not allowed: device settings/, 'set_location needs the device-settings opt-in'],
    [{ type: 'rotate', orientation: 'landscape' }, /rotate is not allowed: device settings/, 'rotate needs the device-settings opt-in'],
    [{ type: 'biometric', result: 'match' }, /biometric is not allowed/, 'biometric needs the biometrics opt-in'],
    [{ type: 'deep_link', url: 'shop://cart' }, /deep_link is not allowed/, 'deep_link needs the deep-links opt-in'],
    [{ type: 'set_permissions', appId: SHOP_APP, permissions: [{ permission: 'camera', state: 'grant' }] }, /set_permissions is not allowed/, 'set_permissions needs the set-permissions opt-in'],
  ];
  for (const [action, pattern, needs] of cases) {
    const optIn = /the (\S+) opt-in$/.exec(needs)![1]!;
    await refused(
      w,
      'act_on_device',
      { session, action },
      new RegExp(
        `^not_allowed: refused by policy: ${pattern.source}; nothing was performed\\. ${needs}: only the user can allow it: \`${optIn}\` in the allow: list ` +
          'of their user-level apollo config, then release_device and acquire_device again$',
      ),
    );
  }
  // Another app is no opt-in of act's: the refusal says whose it is.
  await refused(
    w,
    'act_on_device',
    { session, action: { type: 'launch_app', appId: OTHER_APP } },
    /^not_allowed: refused by policy: launch_app on "com\.example\.other" is not allowed: only com\.example\.shop; nothing was performed\. This session's app is com\.example\.shop: to drive another app, release_device and acquire_device with its app id \(an app no workspace env names needs the user's other-apps opt-in\)$/,
  );
  assert.deepEqual(w.drivers[0]!.performed, [], 'nothing refused reached the device');
  const launched = await call<Acted>(w, 'act_on_device', { session, action: { type: 'launch_app', appId: SHOP_APP } });
  assert.deepEqual(launched.out.performed, [`launch_app appId="${SHOP_APP}"`]);
  // No opt-in from tool input: unknown keys are an input error.
  await refused(w, 'acquire_device', { app: SHOP_APP, allow: ['clear-state'] }, /allow|Unrecognized|unrecognized/i);
  await call(w, 'release_device', { session });
  const { out: byDefault } = await call<{ appIds: string[] }>(w, 'acquire_device', {});
  assert.deepEqual(byDefault.appIds, [SHOP_APP], 'without app: the env\'s app');

  // Without an env naming an app no session starts (it would have no app to stay in), and no app may be named.
  const bareWorld = await world(t, {}, { noEnv: true });
  await refused(bareWorld, 'acquire_device', { app: SHOP_APP }, /app "com\.example\.shop" is not the app of any env of this workspace \(no env names an app\)/);
  await refused(bareWorld, 'acquire_device', {}, /needs the app the session is for, and no env of this workspace was loaded.*allow: other-apps or leave-app in the user-level config/);
  assert.equal(bareWorld.drivers.length, 0, 'nothing was leased');
  // The user's opt-in allows a session without an app: nothing may be launched.
  const optedWorld = await world(t, {}, { noEnv: true, userConfig: 'allow: [leave-app]\n' });
  const { out: appless } = await call<{ session: string; appIds: string[]; next: string }>(optedWorld, 'acquire_device', {});
  assert.deepEqual(appless.appIds, []);
  assert.match(appless.next, /No app id/);
  await refused(optedWorld, 'act_on_device', { session: appless.session, action: { type: 'launch_app', appId: SHOP_APP } }, /only no apps/);
});

test('host-agent: the user config\'s allow: grants opt-ins', async (t) => {
  const w = await world(t, {}, { userConfig: 'allow: [clear-state, biometrics]\n' });
  const { out } = await call<{ session: string; allowed: Record<string, boolean> }>(w, 'acquire_device', { app: SHOP_APP });
  assert.deepEqual(out.allowed, { deepLinks: false, setPermissions: false, clearState: true, leaveApp: false, deviceSettings: false, biometrics: true, otherApps: false });
  await call(w, 'act_on_device', { session: out.session, action: { type: 'launch_app', appId: SHOP_APP, clearState: true } });
  await call(w, 'act_on_device', { session: out.session, action: { type: 'biometric', result: 'match' } });
  await refused(w, 'act_on_device', { session: out.session, action: { type: 'home' } }, /home is not allowed/);
  assert.deepEqual(w.drivers[0]!.performed.map((a) => a.type), ['launch_app', 'biometric']);
});

test('opt-ins: one allow: list in the user config grants a run\'s and host mode\'s; the workspace config grants neither (appolo-n72.8)', async (t) => {
  const step = { plan: '[→ step]', think: 'thinking' };
  const relaunchFresh = (): FakeStep => reply({ ...step, decision: { status: 'act', action: { type: 'launch_app', appId: SHOP_APP, clearState: true } } });
  const done = (): FakeStep => reply({ ...step, decision: { status: 'done', reason: 'relaunched' } });
  const files = { '.apollo/tests/fresh.yaml': 'name: Fresh\nsteps:\n  - Relaunch the app from a fresh start\n' };
  const clearStateLaunches = (w: World): number =>
    w.drivers.flatMap((d) => d.performed).filter((a) => a.type === 'launch_app' && a.clearState === true).length;
  const runFresh = async (w: World): Promise<void> => {
    const { out } = await call<{ runId: string }>(w, 'run_tests', { tests: ['fresh.yaml'] });
    const { out: status } = await call<{ state: string }>(w, 'get_run', { runId: out.runId, waitS: 10 });
    assert.equal(status.state, 'done');
  };

  // The user-level config's allow: grants host mode its opt-ins (other-apps among them) and the run its own.
  const granted = await world(t, files, { scripts: { fresh: [relaunchFresh(), done()] }, userConfig: 'allow: [clear-state, other-apps]\n' });
  const { out } = await call<{ session: string; allowed: Record<string, boolean> }>(granted, 'acquire_device', { app: 'com.example.notes' });
  assert.deepEqual(out.allowed, { deepLinks: false, setPermissions: false, clearState: true, leaveApp: false, deviceSettings: false, biometrics: false, otherApps: true });
  await call(granted, 'act_on_device', { session: out.session, action: { type: 'launch_app', appId: 'com.example.notes', clearState: true } });
  await call(granted, 'release_device', { session: out.session });
  await runFresh(granted);
  assert.equal(clearStateLaunches(granted), 2, 'host mode\'s and the run\'s clearState launch both reached a device');

  // The workspace config's allow: grants neither.
  const ws = await world(t, { ...files, 'apollo.config.yaml': 'allow: [clear-state, other-apps]\n' }, { scripts: { fresh: [relaunchFresh(), done()] } });
  await refused(ws, 'acquire_device', { app: 'com.example.notes' }, /allow: other-apps in the user-level config/);
  const plain = await call<{ session: string; allowed: Record<string, boolean> }>(ws, 'acquire_device', {});
  assert.ok(Object.values(plain.out.allowed).every((v) => v === false), JSON.stringify(plain.out.allowed));
  await refused(ws, 'act_on_device', { session: plain.out.session, action: { type: 'launch_app', appId: SHOP_APP, clearState: true } }, /clearState is not allowed/);
  await call(ws, 'release_device', { session: plain.out.session });
  await runFresh(ws);
  assert.equal(clearStateLaunches(ws), 0, 'neither host mode nor the run cleared the app');
  const limits = await loadRunLimits(path.join(ws.home, 'config.yaml'), await findWorkspace(ws.root, { home: ws.home }));
  assert.deepEqual(limits.ignored, [`${path.join(ws.root, 'apollo.config.yaml')}: allow: is ignored: the workspace config is untrusted; use the user-level config (apollo-run run also takes --allow)`]);

  // The names are validated once, by the runner: an unknown one stops the run and the session alike, with the same message.
  const bad = await world(t, files, { scripts: { fresh: [done()] }, userConfig: 'allow: [clear-state, wipe]\n' });
  const message = /allow: unknown name "wipe"; valid names: clear-state, device-settings, biometrics, deep-links, set-permissions, leave-app, other-apps/;
  await refused(bad, 'acquire_device', {}, message);
  await refused(bad, 'run_tests', { tests: ['fresh.yaml'] }, message);
  assert.equal(bad.drivers.length, 0, 'no device was leased');
});

test('host-agent: an invalid allow: is an error, not a silent default; limits.allow is not a key', async (t) => {
  const w = await world(t, {}, { userConfig: 'allow: [everything]\n' });
  await refused(w, 'acquire_device', { app: SHOP_APP }, /allow: unknown name "everything"; valid names: clear-state, .*other-apps/);
  // The old snake_case names are not names, and opt-ins are not a limits: key.
  const snake = await world(t, {}, { userConfig: 'allow: [leave_app]\n' });
  await refused(snake, 'acquire_device', { app: SHOP_APP }, /allow: unknown name "leave_app"/);
  const nested = await world(t, {}, { userConfig: 'limits:\n  allow:\n    leave_app: true\n' });
  await refused(nested, 'acquire_device', { app: SHOP_APP }, /invalid limits: section/);
  assert.equal(snake.drivers.length + nested.drivers.length, 0, 'no device leased');
  assert.equal(w.drivers.length, 0, 'no device leased');
});

test('host-agent: host mode types no secrets: a ${secrets.*} or ${memory.*} placeholder anywhere in an action is refused and nothing is performed', async (t) => {
  const userConfig = 'allow: [deep-links, set-permissions]\n';
  const w = await world(t, { '.apollo/env/dev.yaml': DEV_ENV }, { env: { APP_PASSWORD: PASSWORD }, userConfig });
  const { out } = await call<Record<string, unknown> & { session: string; env: string | null }>(w, 'acquire_device', {});
  const session = out.session;
  assert.equal(out.env, 'dev');
  assert.ok(!('secrets' in out) && !('secretOnDevice' in out), 'no secret names are offered');
  const app = w.drivers[0]!;
  const observed = await call<Observed>(w, 'observe_device', { session, includeScreenshot: false });
  const email = indexOf(observed.out.observation.elements, 'hint="Email"');
  const refusal = (field: string, kind = 'secrets'): RegExp =>
    new RegExp(
      `^not_allowed: ${field.replaceAll('.', '\\.').replaceAll('[', '\\[').replaceAll(']', '\\]')} holds a \\$\\{${kind}\\.\\*\\} placeholder: host mode does not type secrets: ` +
        'type a value you already know, or put the step in a test that uses secrets: and run it with run_tests; nothing was performed$',
    );
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ type: 'input_text', text: '${secrets.password}', target: { index: email } }, refusal('action.text')],
    [{ type: 'input_text', text: 'pw: ${secrets.not_in_the_env}' }, refusal('action.text')],
    [{ type: 'input_text', text: '${memory.code}' }, refusal('action.text', 'memory')],
    [{ type: 'deep_link', url: 'shop://login?pw=${secrets.password}' }, refusal('action.url')],
    [{ type: 'set_permissions', appId: SHOP_APP, permissions: [{ permission: 'camera', state: 'grant' }, { permission: '${secrets.password}', state: 'grant' }] }, refusal('action.permissions[1].permission')],
    [{ type: 'launch_app', appId: '${memory.app}' }, refusal('action.appId', 'memory')],
  ];
  const observes = app.observes;
  for (const [action, pattern] of cases) await refused(w, 'act_on_device', { session, action }, pattern);
  assert.deepEqual(app.performed, [], 'nothing was performed');
  assert.equal(app.observes, observes, 'refused before the device was even observed');
  assert.equal(app.fields.email ?? '', '');
  assert.equal(placeholderRefusal({ type: 'input_text', text: 'price: $5, {secrets} and $secrets.x are plain text' }), undefined);
  await call(w, 'act_on_device', { session, action: { type: 'input_text', text: EMAIL, target: { index: email } } });
  assert.equal(app.fields.email, EMAIL, 'a value the agent knows is typed');

  // The env's secret values are still in the server's redactor: a screen that shows one is masked, and its screenshot withheld.
  app.fields.email = PASSWORD;
  const shown = await call<Observed>(w, 'observe_device', { session });
  assert.match(shown.out.observation.elements, /"\*\*\*" id="email"/);
  assert.ok(!JSON.stringify(shown.result).includes(PASSWORD));
  assert.equal(shown.out.screenshot?.sent, false);
  assert.match(shown.out.screenshot?.note ?? '', /shows a secret value/);
  assert.equal(images(shown.result).length, 0);
  await call(w, 'release_device', { session });
  assert.deepEqual(w.resets, [], 'nothing was cut short: no reset');

  // Without an env the refusal is the same.
  const bare = await world(t, {}, { noEnv: true, userConfig: 'allow: [other-apps]\n' });
  const s2 = await acquire(bare, { app: SHOP_APP });
  await refused(bare, 'act_on_device', { session: s2, action: { type: 'input_text', text: 'pw ${secrets.password}' } }, refusal('action.text'));
  assert.deepEqual(bare.drivers[0]!.performed, []);
});

test('host-agent: one session at a time; it is released after the idle timeout', async (t) => {
  const w = await world(t, {}, { host: { idleMs: 80 } });
  const session = await acquire(w);
  await refused(w, 'acquire_device', { app: SHOP_APP }, new RegExp(`host session ${session} already holds device emulator-5554: one session at a time`));
  await call(w, 'observe_device', { session, includeScreenshot: false });
  await until('the idle release', () => w.releases.length === 1);
  assert.deepEqual(w.releases, [w.drivers[0]]);
  await refused(w, 'act_on_device', { session, action: { type: 'back' } }, /has ended \(idle for 80 ms\)/);
  const { out } = await call<{ alreadyEnded: string | null }>(w, 'release_device', { session });
  assert.equal(out.alreadyEnded, 'idle for 80 ms');
  assert.ok(w.stderr.some((line) => line.includes(`host session ${session} released emulator-5554: idle for 80 ms`)), w.stderr.join(''));
  // The device is free again.
  await acquire(w);
});

test('host-agent: every call that uses the session\'s device starts the idle time again, whatever its tool', async (t) => {
  const w = await world(t, {}, { host: { idleMs: 300 } });
  const session = await acquire(w);
  // Neither is observe_device or act_on_device. Three idle times in all, never one between two calls.
  const calls: [string, Record<string, unknown>][] = [
    ['get_app_logs', { session }],
    ['get_ui_tree', { session }],
  ];
  const started = Date.now();
  for (let i = 0; Date.now() - started < 900; i++) {
    const [tool, args] = calls[i % calls.length]!;
    await call(w, tool, args);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.deepEqual(w.releases, [], 'the session is still held');
  await until('the idle release', () => w.releases.length === 1);
  await refused(w, 'get_ui_tree', { session }, /has ended \(idle for 300 ms\)/);
});

test('host-agent: shutdown releases the session\'s device before the pool, and refuses new sessions', async (t) => {
  const w = await world(t);
  const session = await acquire(w);
  await call(w, 'observe_device', { session, includeScreenshot: false });
  w.shutdown.abort(new Error('host went away'));
  await w.inflight.settled();
  assert.deepEqual(w.releases, [w.drivers[0], 'all'], 'the session first, then the pool');
  assert.deepEqual(w.resets, [], 'no call was cut short: no reset');
  await refused(w, 'observe_device', { session }, /server is shutting down|has ended \(host went away\)/);
});

test('host-agent: a device a run is using is refused; another one is leased', async (t) => {
  const files = { '.apollo/tests/a.yaml': 'name: A\nsteps:\n  - Tap Next\n' };
  const devices: DeviceInfo[] = [
    { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14', state: 'ready' },
    { id: 'emulator-5556', platform: 'android', kind: 'emulator', name: 'Pixel 2', osVersion: '14', state: 'ready' },
  ];
  const w = await world(t, files, { scripts: { a: ['hang'] }, devices });
  const { out: run } = await call<{ runId: string }>(w, 'run_tests', { tests: ['a.yaml'], device: 'emulator-5554' });
  await until('the run to lease its device', () => w.drivers.length === 1);
  const listed = await call<{ devices: { id: string; inUse: string | null }[] }>(w, 'list_devices', {});
  assert.deepEqual(listed.out.devices.map((d) => [d.id, d.inUse]), [['emulator-5554', 'run'], ['emulator-5556', null]]);
  await refused(w, 'acquire_device', { device: 'emulator-5554', app: SHOP_APP }, /^busy: device emulator-5554 is in use by a run of this server; wait for the run to end \(get_run\) or stop it \(stop_run\)/);
  const { out } = await call<{ session: string; device: { id: string } }>(w, 'acquire_device', { platform: 'android', app: SHOP_APP });
  assert.equal(out.device.id, 'emulator-5556', 'the free device');
  await call(w, 'release_device', { session: out.session });
  await call(w, 'stop_run', { runId: run.runId });
  await call(w, 'get_run', { runId: run.runId, waitS: 10 });
  await refused(w, 'acquire_device', { device: 'emulator-9999' }, /^no_device: device emulator-9999 is not connected/);
  await refused(w, 'acquire_device', { platform: 'ios' }, /^not_allowed: .*env dev names no ios app/);
  await refused(w, 'acquire_device', { platform: 'ios', app: SHOP_APP }, /^not_allowed: .*not the ios app of any env/);
});

test('host-agent: a device error is reported and the rest of the action is not performed', async (t) => {
  const w = await world(t);
  const session = await acquire(w);
  const observed = await call<Observed>(w, 'observe_device', { session, includeScreenshot: false });
  const email = indexOf(observed.out.observation.elements, 'hint="Email"');
  const app = w.drivers[0]!;
  const perform = app.perform.bind(app);
  app.perform = async (action, signal) => {
    if (action.type === 'input_text') throw new Error(`keyboard gone while typing ${action.text}`);
    return perform(action, signal);
  };
  const acted = await call<Acted>(w, 'act_on_device', { session, action: { type: 'input_text', text: 'hello', target: { index: email } } });
  assert.deepEqual(acted.out.performed.length, 1, 'the focusing tap went through');
  assert.equal(acted.out.error, 'keyboard gone while typing hello');
  assert.equal(acted.out.observation.seq, 2, 'a fresh observation follows');
});

test('host-agent: what the driver says about an action is in the reply', async (t) => {
  const w = await world(t);
  const session = await acquire(w);
  await call<Observed>(w, 'observe_device', { session, includeScreenshot: false });
  const app = w.drivers[0]!;
  const perform = app.perform.bind(app);
  app.perform = async (action, signal) => {
    await perform(action, signal);
    return { note: 'takes effect after the next launch' };
  };
  const acted = await call<Acted>(w, 'act_on_device', { session, action: { type: 'back' } });
  assert.match(acted.out.performed[0]!, /back.* \(takes effect after the next launch\)$/);
});

test('host-agent: a session is for a workspace env\'s app only; another app needs the user\'s other-apps opt-in', async (t) => {
  const w = await world(t);
  await refused(w, 'acquire_device', { app: 'com.example.notes' }, /app "com\.example\.notes" is not the app of any env of this workspace \(their apps: com\.example\.shop\).*allow: other-apps in the user-level config/);
  for (const app of ['com.android.settings', 'com.android.chrome', 'org.mozilla.firefox', 'com.google.android.apps.nexuslauncher', 'com.google.android.apps.messaging']) {
    await refused(w, 'acquire_device', { app }, new RegExp(`app "${app.replaceAll('.', '\\.')}" is a system app or browser.*allow: other-apps`));
  }
  await refused(w, 'acquire_device', { app: 'com.apple.Preferences', platform: 'ios' }, /is a system app or browser/);
  await refused(w, 'acquire_device', { app: 'com.google.chrome.ios', platform: 'ios' }, /app "com\.google\.chrome\.ios" is a system app or browser/);
  for (const id of [
    'com.google.android.dialer', 'com.google.android.apps.messaging', 'com.samsung.android.dialer', 'com.samsung.android.messaging',
    'com.android.documentsui', 'com.google.android.documentsui', 'com.microsoft.msedge', 'com.brave.ios.browser', 'com.duckduckgo.mobile.ios',
    'org.mozilla.ios.Firefox', 'com.google.chrome.ios',
  ]) assert.equal(isSystemApp(id), true, id);
  assert.equal(isSystemApp('com.example.messaging'), false);
  await refused(w, 'acquire_device', { app: SHOP_APP, platform: 'ios' }, /"com\.example\.shop" is not the ios app of any env of this workspace \(it is their android app\)/);
  assert.equal(w.drivers.length, 0, 'nothing was leased');
  // Releasing and acquiring again does not widen it: launch_app of another app stays refused.
  const session = await acquire(w, {});
  await refused(w, 'act_on_device', { session, action: { type: 'launch_app', appId: 'com.android.chrome' } }, /refused by policy: launch_app on "com\.android\.chrome"/);
  await call(w, 'release_device', { session });
  await refused(w, 'acquire_device', { app: 'com.android.chrome' }, /is a system app or browser/);

  // The opt-in lets a session be for any app.
  const opted = await world(t, {}, { userConfig: 'allow: [other-apps]\n' });
  const { out } = await call<{ session: string; appIds: string[]; allowed: Record<string, boolean> }>(opted, 'acquire_device', { app: 'com.android.chrome' });
  assert.deepEqual(out.appIds, ['com.android.chrome']);
  assert.equal(out.allowed.otherApps, true);
  assert.deepEqual(opted.locks, [{ appId: 'com.android.chrome', schemes: [] }]);
  await call(opted, 'act_on_device', { session: out.session, action: { type: 'launch_app', appId: 'com.android.chrome' } });

  // allow: in a user config inside the workspace (HOME in the checkout) is not trusted.
  const inside = await world(t, {}, { userConfig: 'allow: [other-apps, clear-state]\n', userConfigInWorkspace: true });
  await refused(inside, 'acquire_device', { app: 'com.android.chrome' }, /allow: other-apps/);
  const plain = await call<{ allowed: Record<string, boolean> }>(inside, 'acquire_device', {});
  assert.ok(Object.values(plain.out.allowed).every((v) => v === false), JSON.stringify(plain.out.allowed));
});

test('host-agent: a workspace config that does not load does not make a user config in the checkout trusted', async (t) => {
  // HOME in the git checkout, and the checkout's apollo.config.yaml does not load: no workspace,
  // but the user config is still judged against the checkout it would be loaded from.
  const broken = { 'apollo.config.yaml': 'paths: 5\n' };
  const allow = 'allow: [other-apps, leave-app, clear-state]\n';
  const inCheckout = await world(t, broken, { userConfig: allow, checkout: true });
  await refused(inCheckout, 'acquire_device', { app: 'com.android.chrome' }, /allow: other-apps/);
  await refused(inCheckout, 'acquire_device', {}, /allow: other-apps or/);
  assert.equal(inCheckout.drivers.length, 0, 'no device leased');
  assert.ok(
    inCheckout.stderr.some((l) => /allow: is ignored: no workspace loaded, and this user-level config is inside the directory it would be loaded from or the git checkout of /.test(l)),
    inCheckout.stderr.join(''),
  );
  // In the workspace directory itself, without any git checkout: the same.
  const inRoot = await world(t, broken, { userConfig: allow, userConfigInWorkspace: true });
  await refused(inRoot, 'acquire_device', { app: 'com.android.chrome' }, /allow: other-apps/);
  // Outside any checkout the user config is the user's: its opt-ins hold without a workspace.
  const outside = await world(t, broken, { userConfig: 'allow: [other-apps]\n' });
  const { out } = await call<{ appIds: string[]; allowed: Record<string, boolean> }>(outside, 'acquire_device', { app: 'com.android.chrome' });
  assert.deepEqual(out.appIds, ['com.android.chrome']);
  assert.equal(out.allowed.otherApps, true);
  // With a workspace that loads, HOME in the checkout was untrusted already.
  const loaded = await world(t, {}, { userConfig: allow, checkout: true });
  await refused(loaded, 'acquire_device', { app: 'com.android.chrome' }, /allow: other-apps/);
});

test('host-agent: the log says which opt-ins a session has and where allow: came from, apart from the mcp: limits', async (t) => {
  const w = await world(t, {}, { userConfig: 'allow: [clear-state]\n' });
  await acquire(w);
  const leased = w.stderr.find((l) => /host session hs-[0-9a-f]+ leased/.test(l)) ?? '';
  assert.match(leased, new RegExp(`opt-ins: clear-state \\(allow: in ${path.join(w.home, 'config.yaml').replaceAll('.', '\\.')}\\)`));
  assert.doesNotMatch(leased, /opt-ins from defaults/);
  const none = await world(t);
  await acquire(none);
  assert.match(none.stderr.find((l) => /leased/.test(l)) ?? '', /opt-ins: none\)/);
});

test('host-agent: a named env that does not exist is refused before any device is leased', async (t) => {
  const w = await world(t);
  await refused(w, 'acquire_device', { env: 'staging' }, /env "staging" not found in .*; available: dev/);
  await refused(w, 'acquire_device', { env: 'staging', app: SHOP_APP }, /env "staging" not found/);
  assert.equal(w.drivers.length, 0);
});

test('host-agent: touches in the system bars are refused; outside the app only back or launch_app of the app may follow', async (t) => {
  const w = await world(t);
  const session = await acquire(w);
  await call(w, 'observe_device', { session, includeScreenshot: false });
  const app = w.drivers[0]!;
  const status = /is in the status bar \(above y=192: 8% of the screen height, at least 60: the observation shows no such bar\), where a drag opens the notification shade or quick settings; nothing was done; aim inside the app's content \(leaving the app needs the user's opt-in, allow: leave-app in the user-level config\)$/;
  const nav = /is in the navigation bar or home indicator \(from y=2208: 8% of the screen height.*goes home or to the app switcher/;
  await refused(w, 'act_on_device', { session, action: { type: 'drag', target: { x: 540, y: 20 }, to: { x: 540, y: 1500 } } }, new RegExp(`a drag starting at \\(540, 20\\) ${status.source}`));
  await refused(w, 'act_on_device', { session, action: { type: 'drag', target: { x: 540, y: 2300 }, to: { x: 540, y: 1200 } } }, new RegExp(`a drag starting at \\(540, 2300\\) ${nav.source}`));
  // Every touch point counts, not only a gesture's start: a tap on the navigation bar's home button, a pinch in the status bar.
  await refused(w, 'act_on_device', { session, action: { type: 'tap', target: { x: 540, y: 2350 } } }, new RegExp(`a tap at \\(540, 2350\\) ${nav.source}`));
  await refused(w, 'act_on_device', { session, action: { type: 'tap', target: { x: 540, y: 2350 }, repeat: 2 } }, /a tap \(x2\) at \(540, 2350\)/);
  await refused(w, 'act_on_device', { session, action: { type: 'long_press', target: { x: 540, y: 100 } } }, new RegExp(`a long press at \\(540, 100\\) ${status.source}`));
  await refused(w, 'act_on_device', { session, action: { type: 'pinch', target: { x: 540, y: 10 }, scale: 2 } }, new RegExp(`a pinch centred at \\(540, 10\\) ${status.source}`));
  await refused(w, 'act_on_device', { session, action: { type: 'input_text', text: 'hi', target: { x: 540, y: 2390 } } }, /a tap at \(540, 2390\) is in the navigation bar/);
  assert.deepEqual(app.performed, [], 'no system bar touch reached the device');
  await call(w, 'act_on_device', { session, action: { type: 'swipe', direction: 'down' } });
  await call(w, 'act_on_device', { session, action: { type: 'drag', target: { x: 540, y: 1500 }, to: { x: 540, y: 600 } } });

  // A tap opens the browser (a link): the session has left its app.
  app.hooks.afterPerform = (a, action) => {
    if (action.type === 'tap') a.foreground = 'com.android.chrome';
    if (action.type === 'back') a.foreground = SHOP_APP;
  };
  const tapped = await call<Acted>(w, 'act_on_device', { session, action: { type: 'tap', target: { x: 540, y: 1500 } } });
  assert.match(tapped.out.observation.leftApp ?? '', /left its app: "com\.android\.chrome" is in the foreground, not com\.example\.shop; only back, or launch_app of com\.example\.shop, may follow/);
  const before = app.performed.length;
  for (const action of [{ type: 'input_text', text: 'https://example.com/' }, { type: 'tap', target: { x: 540, y: 300 } }, { type: 'swipe', direction: 'up' }]) {
    await refused(w, 'act_on_device', { session, action }, new RegExp(`left its app.*; ${action.type} was not performed`));
  }
  assert.equal(app.performed.length, before, 'nothing reached the device');
  const back = await call<Acted>(w, 'act_on_device', { session, action: { type: 'back' } });
  assert.equal(back.out.observation.leftApp, null, 'back in the app');

  // A permission prompt in front is not leaving the app; the launcher is, and launch_app of the app brings it back.
  app.foreground = 'com.android.permissioncontroller';
  assert.equal((await call<Observed>(w, 'observe_device', { session, includeScreenshot: false })).out.observation.leftApp, null);
  app.foreground = 'com.android.launcher';
  const home = await call<Observed>(w, 'observe_device', { session, includeScreenshot: false });
  assert.match(home.out.observation.leftApp ?? '', /"com\.android\.launcher" is in the foreground/);
  const launched = await call<Acted>(w, 'act_on_device', { session, action: { type: 'launch_app', appId: SHOP_APP } });
  assert.equal(launched.out.observation.leftApp, null);

  // With the user's leave-app opt-in neither rule applies.
  const free = await world(t, {}, { userConfig: 'allow: [leave-app]\n' });
  const s2 = await acquire(free);
  await call(free, 'act_on_device', { session: s2, action: { type: 'drag', target: { x: 540, y: 20 }, to: { x: 540, y: 1500 } } });
  free.drivers[0]!.foreground = 'com.android.chrome';
  const away = await call<Acted>(free, 'act_on_device', { session: s2, action: { type: 'input_text', text: 'hello' } });
  assert.equal(away.out.observation.leftApp, null);
});

test('host-agent: a call that does not finish in time is cancelled; the next waits for its device action or is refused; the device is reset when given back', async (t) => {
  const w = await world(t, {}, { host: { callTimeoutMs: 100, pendingWaitMs: 50 } });
  const session = await acquire(w);
  await call(w, 'observe_device', { session, includeScreenshot: false });
  const app = w.drivers[0]!;
  const perform = app.perform.bind(app);
  let finish!: () => void;
  app.perform = (action, signal) => (action.type === 'tap' ? new Promise<void>((resolve) => (finish = resolve)) : perform(action, signal));
  const started = Date.now();
  await refused(w, 'act_on_device', { session, action: { type: 'tap', target: { x: 540, y: 1500 } } }, /act_on_device tap did not finish within 100 ms and was cancelled.*release_device/);
  assert.ok(Date.now() - started < 5_000);
  // The driver is still doing the tap: nothing else is sent to the device meanwhile.
  await refused(w, 'act_on_device', { session, action: { type: 'back' } }, /the previous action is still running on the device \(act_on_device tap was cut short.*nothing was done/);
  await refused(w, 'observe_device', { session, includeScreenshot: false }, /the previous action is still running/);
  assert.deepEqual(app.performed, [], 'nothing reached the device behind the running tap');
  finish();
  const after = await call<Observed>(w, 'observe_device', { session, includeScreenshot: false });
  assert.equal(after.out.observation.leftApp, null, 'the session is usable again once the tap returned');
  await call(w, 'act_on_device', { session, action: { type: 'back' } });
  await call(w, 'release_device', { session });
  assert.deepEqual(w.resets, [app], 'a call was cut short: the device is reset');

  // Released while the driver call still runs: given back (and reset) at once.
  const w2 = await world(t, {}, { host: { callTimeoutMs: 100, pendingWaitMs: 50 } });
  const s2 = await acquire(w2);
  const app2 = w2.drivers[0]!;
  const perform2 = app2.perform.bind(app2);
  let finish2!: () => void;
  app2.perform = (action, signal) => (action.type === 'tap' ? new Promise<void>((resolve) => (finish2 = resolve)) : perform2(action, signal));
  await refused(w2, 'act_on_device', { session: s2, action: { type: 'tap', target: { x: 540, y: 1500 } } }, /did not finish within 100 ms/);
  await call(w2, 'release_device', { session: s2 });
  assert.deepEqual(w2.resets, [app2]);
  finish2();
});

test('host-agent: a call that launches an app is given longer than the launch itself, so the driver can recover', async (t) => {
  const w = await world(t, {}, { host: { callTimeoutMs: 100, pendingWaitMs: 50 } });
  const session = await acquire(w);
  await call(w, 'observe_device', { session, includeScreenshot: false });
  const app = w.drivers[0]!;
  const perform = app.perform.bind(app);
  // As a driver whose own launch limit has to pass before it can stop the app and restart.
  app.perform = async (action, signal) => {
    if (action.type === 'launch_app') await new Promise((resolve) => setTimeout(resolve, 300));
    return perform(action, signal);
  };
  const launched = await call<Acted>(w, 'act_on_device', { session, action: { type: 'launch_app', appId: SHOP_APP } });
  assert.deepEqual(launched.out.performed, [`launch_app appId="${SHOP_APP}"`]);
  await call(w, 'release_device', { session });
});

test('host-agent: an acquire cancelled while the device is being leased gives the device back', async (t) => {
  let entered!: () => void;
  const leasing = new Promise<void>((resolve) => (entered = resolve));
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  let first = true;
  const w = await world(t, {}, {
    beforeLease: async () => {
      if (!first) return;
      first = false;
      entered();
      await gate;
    },
  });
  const controller = new AbortController();
  const pending = w.client.callTool({ name: 'acquire_device', arguments: { app: SHOP_APP } }, { signal: controller.signal });
  await leasing;
  controller.abort(new Error('the user cancelled'));
  await assert.rejects(pending);
  // The pool hands the device over anyway (the lease raced the cancellation): it goes straight back.
  open();
  await until('the cancelled lease to be given back', () => w.releases.length === 1);
  assert.deepEqual(w.releases, [w.drivers[0]]);
  const listed = await call<{ hostSession: unknown }>(w, 'list_devices', {});
  assert.equal(listed.out.hostSession, null, 'no session was left behind');
  await acquire(w);
});

test('host-agent: a run is refused when the host session holds every device it could use', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': 'name: A\nsteps:\n  - Tap Next\n' });
  const session = await acquire(w);
  await refused(w, 'run_tests', { tests: ['a.yaml'] }, new RegExp(`the only android device \\(the env's app is android only\\), emulator-5554, is held by host session ${session} \\(acquire_device\\).*release_device with session "${session}"`));
  await refused(w, 'run_tests', { tests: ['a.yaml'], platform: 'android' }, /the only android device, emulator-5554, is held by host session/);
  await refused(w, 'run_tests', { tests: ['a.yaml'], device: 'emulator-5554' }, /device emulator-5554 is held by host session .*release_device/);
  assert.equal(w.drivers.length, 1, 'no run leased a device');
  await call(w, 'release_device', { session });
  const { out } = await call<{ runId: string }>(w, 'run_tests', { tests: ['a.yaml'] });
  assert.ok(out.runId);
});

test('host-agent: the env\'s secret values go to the redactor at acquire; a failed acquire gives the device back', async (t) => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'apollo-mcp-host-unit-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'proj');
  await mkdir(path.join(root, '.apollo', 'env'), { recursive: true });
  await writeFile(path.join(root, '.apollo', 'env', 'dev.yaml'), DEV_ENV);
  const workspace = await findWorkspace(root, { home: path.join(dir, 'home') });
  const device: DeviceInfo = { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14', state: 'ready' };
  const released: Driver[] = [];
  const pool: McpPool = {
    list: async () => [device],
    acquire: async () => Object.assign(new FakeApp(loginApp({ email: EMAIL, password: PASSWORD })), { device }),
    release: async (driver) => {
      released.push(driver);
    },
  };
  const host = new HostSessions({
    pool: () => pool,
    limits: async () => ({ limits: { ...DEFAULT_RUN_LIMITS }, names: [], allow: { ...DEFAULT_HOST_ALLOW }, allowOtherApps: false, source: 'defaults', allowSource: 'none', ignored: [] }),
    env: { APP_PASSWORD: PASSWORD },
    inflight: new InflightCalls(),
    log: () => {},
  });
  const ctx = (addSecret: (value: string) => void): HostCallContext => ({
    signal: new AbortController().signal,
    redact: (text) => text,
    addSecret,
    attachImage: () => {},
    workspace: async () => workspace,
  });
  await assert.rejects(
    host.acquire({}, ctx(() => {
      throw new Error('the redactor refused the value');
    })),
    /the redactor refused the value/,
  );
  assert.equal(host.active, undefined, 'no session whose secret the redactor does not mask');
  assert.equal(released.length, 1, 'the device was given back');
  const added: string[] = [];
  const session = await host.acquire({}, ctx((value) => added.push(value)));
  assert.deepEqual(added, [PASSWORD], 'the set secret only (unset is not set)');
  await host.release(session.id);
});

test('host-agent: a session needs an app: an env with only an ios app on an Android device is refused, and so is a system app an env names', async (t) => {
  const w = await world(t, { '.apollo/env/dev.yaml': 'app:\n  ios: com.example.shop\n' });
  await refused(w, 'acquire_device', {}, /the session's env names only an ios app \(its app:\), and no ios device is connected/);
  await refused(w, 'acquire_device', { platform: 'android' }, /needs the app the session is for, and env dev names no android app.*allow: other-apps or leave-app/);
  await refused(w, 'acquire_device', { device: 'emulator-5554' }, /names only an ios app.*device emulator-5554 is android/);
  assert.equal(w.drivers.length, 0, 'nothing was leased');

  // Env files come with the workspace: a system app or browser they name is still refused as the session's app.
  const sys = await world(t, { '.apollo/env/dev.yaml': 'app:\n  android: com.android.settings\n' });
  await refused(sys, 'acquire_device', {}, /app "com\.android\.settings" is a system app or browser.*even when a workspace env names it/);
  await refused(sys, 'acquire_device', { app: 'com.android.settings' }, /is a system app or browser/);
  assert.equal(sys.drivers.length, 0);
  const allowed = await world(t, { '.apollo/env/dev.yaml': 'app:\n  android: com.android.settings\n' }, { userConfig: 'allow: [other-apps]\n' });
  const { out } = await call<{ appIds: string[] }>(allowed, 'acquire_device', {});
  assert.deepEqual(out.appIds, ['com.android.settings'], 'the user\'s other-apps opt-in allows it');
});

test('host-agent: act_on_device judges the foreground on a fresh observation before it performs anything, and again before each later device action', async (t) => {
  const w = await world(t);
  const session = await acquire(w, {});
  const app = w.drivers[0]!;
  // No observation yet, and Settings is in front: a point tap is refused.
  app.foreground = 'com.android.settings';
  await refused(w, 'act_on_device', { session, action: { type: 'tap', target: { x: 540, y: 1500 } } }, /left its app: "com\.android\.settings" is in the foreground.*; tap was not performed/);
  assert.equal(app.performed.length, 0);

  // Observed in the app; then another app comes to the front behind the host's back.
  app.foreground = SHOP_APP;
  const observed = await call<Observed>(w, 'observe_device', { session, includeScreenshot: false });
  assert.equal(observed.out.observation.leftApp, null);
  app.foreground = 'com.android.chrome';
  await refused(w, 'act_on_device', { session, action: { type: 'input_text', text: 'hello' } }, /left its app: "com\.android\.chrome".*; input_text was not performed/);
  await refused(w, 'act_on_device', { session, action: { type: 'tap', target: { x: 540, y: 1500 } } }, /left its app: "com\.android\.chrome"/);
  assert.equal(app.performed.length, 0, 'nothing was typed or tapped');

  // input_text with a target: an observation before the tap, another before the typing.
  app.foreground = SHOP_APP;
  const fresh = await call<Observed>(w, 'observe_device', { session, includeScreenshot: false });
  const observes = app.observes;
  await call(w, 'act_on_device', { session, action: { type: 'input_text', text: EMAIL, target: { index: indexOf(fresh.out.observation.elements, 'hint="Email"') } } });
  assert.equal(app.observes - observes, 2);
  assert.equal(app.fields.email, EMAIL);

  // The tap that focuses the field brings another app, or a system dialog, to the front: nothing is typed.
  const typed = app.performed.filter((a) => a.type === 'input_text').length;
  const cases: [string, RegExp][] = [
    ['com.android.chrome', /^after tap target=\{.*\} the screen was observed again: the session has left its app: "com\.android\.chrome" is in the foreground.*; input_text was not performed \(staying outside the app needs the user's opt-in, allow: leave-app in the user-level config\)$/],
    ['android', /^after tap target=\{.*\} the screen was observed again: a system dialog \(android\) is in the foreground: only tap and back are performed on it; input_text was not performed/],
  ];
  for (const [front, pattern] of cases) {
    app.foreground = SHOP_APP;
    const before = await call<Observed>(w, 'observe_device', { session, includeScreenshot: false });
    app.hooks.afterPerform = (a, action) => {
      if (action.type === 'tap') a.foreground = front;
    };
    const acted = await call<Acted>(w, 'act_on_device', { session, action: { type: 'input_text', text: 'typed', target: { index: indexOf(before.out.observation.elements, 'hint="Password"') } } });
    delete app.hooks.afterPerform;
    assert.deepEqual(acted.out.performed.map((p) => p.split(' ')[0]), ['tap']);
    assert.match(acted.out.error ?? '', pattern);
  }
  assert.equal(app.performed.filter((a) => a.type === 'input_text').length, typed, 'nothing was typed');

  // With leave-app, acting outside the app is allowed.
  const free = await world(t, {}, { userConfig: 'allow: [leave-app]\n' });
  const s2 = await acquire(free, {});
  free.drivers[0]!.foreground = 'com.android.chrome';
  await call(free, 'act_on_device', { session: s2, action: { type: 'input_text', text: 'plain text' } });
  assert.deepEqual(free.drivers[0]!.performed.map((a) => a.type), ['input_text']);
});

test('host-agent: on a system dialog only tap and back; on a permission prompt only back unless the user allows set-permissions; a keyboard is not inside the app', async (t) => {
  const w = await world(t);
  const session = await acquire(w);
  const app = w.drivers[0]!;
  app.foreground = 'com.android.permissioncontroller';
  await refused(
    w, 'act_on_device', { session, action: { type: 'tap', target: { x: 540, y: 1500 } } },
    /a permission prompt \(com\.android\.permissioncontroller\) is in the foreground: without the user's opt-in \(allow: set-permissions in the user-level config\) only back .*denying the permission.*; tap was not performed/,
  );
  assert.equal(app.performed.length, 0);
  await call(w, 'act_on_device', { session, action: { type: 'back' } });
  app.foreground = 'com.google.android.packageinstaller';
  await call(w, 'act_on_device', { session, action: { type: 'tap', target: { x: 540, y: 1500 } } });
  for (const action of [{ type: 'swipe', direction: 'up' }, { type: 'input_text', text: 'x' }, { type: 'press_key', key: 'enter' }]) {
    await refused(w, 'act_on_device', { session, action }, new RegExp(`a system dialog \\(com\\.google\\.android\\.packageinstaller\\) is in the foreground: only tap and back are performed on it; ${action.type} was not performed`));
  }
  app.foreground = 'com.google.android.inputmethod.latin';
  await refused(w, 'act_on_device', { session, action: { type: 'tap', target: { x: 540, y: 1500 } } }, /left its app: "com\.google\.android\.inputmethod\.latin"/);
  assert.deepEqual(app.performed.map((a) => a.type), ['back', 'tap']);

  const granted = await world(t, {}, { userConfig: 'allow: [set-permissions]\n' });
  const s2 = await acquire(granted);
  granted.drivers[0]!.foreground = 'com.google.android.permissioncontroller';
  await call(granted, 'act_on_device', { session: s2, action: { type: 'tap', target: { x: 540, y: 1500 } } });
  await refused(granted, 'act_on_device', { session: s2, action: { type: 'swipe', direction: 'up' } }, /only tap and back are performed on it/);
  assert.deepEqual(granted.drivers[0]!.performed.map((a) => a.type), ['tap']);
});

test('host-agent: on the android package (a share chooser up to API 33) only back, and taps on an app-not-responding or crash dialog\'s buttons', async (t) => {
  const system = (): FakeAppSpec => ({
    appId: 'android',
    start: 'chooser',
    screens: {
      chooser: {
        render: () => [
          { key: 'title', className: 'android.widget.TextView', text: 'Share with', bounds: { x: 0, y: 1400, width: 1080, height: 120 } },
          { key: 'messages', className: 'android.widget.LinearLayout', label: 'Messages', bounds: { x: 0, y: 1600, width: 540, height: 300 }, onTap: () => {} },
        ],
      },
      anr: {
        render: () => [
          { key: 'title', className: 'android.widget.TextView', id: 'alertTitle', text: 'Shop isn\'t responding', bounds: { x: 100, y: 1000, width: 880, height: 120 } },
          {
            key: 'close', className: 'android.widget.LinearLayout', id: 'aerr_close', bounds: { x: 100, y: 1200, width: 880, height: 140 },
            onTap: (a) => { a.foreground = SHOP_APP; },
            children: [{ key: 'close-label', className: 'android.widget.TextView', text: 'Close app', bounds: { x: 200, y: 1230, width: 400, height: 80 } }],
          },
          { key: 'wait', className: 'android.widget.Button', id: 'aerr_wait', text: 'Wait', bounds: { x: 100, y: 1400, width: 880, height: 140 }, onTap: () => {} },
        ],
      },
    },
  });
  const w = await world(t, {}, { app: system });
  const session = await acquire(w);
  const app = w.drivers[0]!;
  const chooser = await call<Observed>(w, 'observe_device', { session, includeScreenshot: false });
  assert.equal(chooser.out.observation.foregroundApp, 'android');
  assert.equal(chooser.out.observation.leftApp, null, 'a system dialog is not leaving the app');
  const onAndroid = /the android system package is in the foreground \(a share chooser or app picker, or an app-not-responding or crash dialog\): only back, and a tap on an app-not-responding or crash dialog's button \(android:id\/aerr_\*\), are performed on it/;
  await refused(w, 'act_on_device', { session, action: { type: 'tap', target: { index: indexOf(chooser.out.observation.elements, '"Messages"') } } }, new RegExp(`${onAndroid.source}.*lands on .*"Messages".*; tap was not performed`));
  await refused(w, 'act_on_device', { session, action: { type: 'tap', target: app.centre('title') } }, /lands on .*"Share with"/);
  await refused(w, 'act_on_device', { session, action: { type: 'long_press', target: app.centre('messages') } }, /a system dialog \(android\) is in the foreground: only tap and back/);
  assert.equal(app.performed.length, 0, 'nothing reached the share chooser');
  await call(w, 'act_on_device', { session, action: { type: 'back' } });

  // An app-not-responding dialog: its buttons (by index, or a point on a label inside one) are tapped; its text is not.
  app.goTo('anr');
  const anr = await call<Observed>(w, 'observe_device', { session, includeScreenshot: false });
  await refused(w, 'act_on_device', { session, action: { type: 'tap', target: { index: indexOf(anr.out.observation.elements, 'isn\'t responding') } } }, /lands on .*id="alertTitle"/);
  await call(w, 'act_on_device', { session, action: { type: 'tap', target: { index: indexOf(anr.out.observation.elements, 'id="aerr_wait"') } } });
  const closed = await call<Acted>(w, 'act_on_device', { session, action: { type: 'tap', target: app.centre('close-label') } });
  assert.equal(closed.out.observation.foregroundApp, SHOP_APP);
  assert.deepEqual(app.performed.map((a) => a.type), ['back', 'tap', 'tap']);

  // The user's leave-app opt-in lifts the rule, as for the other system dialogs.
  const free = await world(t, {}, { app: system, userConfig: 'allow: [leave-app]\n' });
  const s2 = await acquire(free);
  await call(free, 'act_on_device', { session: s2, action: { type: 'tap', target: free.drivers[0]!.centre('messages') } });
  assert.deepEqual(free.drivers[0]!.performed.map((a) => a.type), ['tap']);
});

test('host-agent: the system bars come from the observation when it shows them, else from the screen size, in either orientation', () => {
  const obs = (width: number, height: number, hierarchy: UiNode[] = []): Observation => ({ screenshot: new Uint8Array(), hierarchy, foregroundApp: SHOP_APP, takenAt: 0, screen: { width, height } });
  const node = (index: number, id: string | undefined, x: number, y: number, width: number, height: number, role = 'view'): UiNode =>
    ({ index, ...(id ? { id } : {}), role, bounds: { x, y, width, height }, enabled: true, children: [] });
  const lines = (b: ReturnType<typeof systemBars>) => b && { top: b.top, bottom: b.bottom, left: b.left, right: b.right };
  const policy = { ...DEFAULT_HOST_ALLOW, appIds: [SHOP_APP] };
  const tap = (x: number, y: number) => [{ type: 'tap' as const, target: { x, y } }];

  // iPhone 15 (393x852 pt): the status bar is 54-62 pt, the home indicator 34; 8% is 68.
  const iphone = obs(393, 852);
  assert.deepEqual(lines(systemBars(iphone, 'ios')), { top: 68, bottom: 784, left: 0, right: 393 });
  assert.throws(() => checkSystemBars(tap(196, 60), iphone, policy, 'ios'), (err) => err instanceof HostRefusal && /a tap at \(196, 60\) is in the status bar \(above y=68: 8% of the screen height/.test(err.message));
  assert.throws(() => checkSystemBars([{ type: 'swipe', from: { x: 196, y: 50 }, to: { x: 196, y: 600 } }], iphone, policy, 'ios'), /a swipe starting at \(196, 50\) is in the status bar/);
  assert.throws(() => checkSystemBars(tap(196, 830), iphone, policy, 'ios'), /home indicator \(from y=784/);
  checkSystemBars(tap(196, 400), iphone, policy, 'ios');
  // iPhone SE (375x667 pt): 8% is 53, under the 60 pt floor.
  assert.equal(systemBars(obs(375, 667), 'ios')!.top, 60);
  // An iOS status bar element sets the top line, never under 60.
  assert.equal(systemBars(obs(393, 852, [node(0, undefined, 0, 0, 393, 62, 'element_25')]), 'ios')!.top, 62);
  assert.equal(systemBars(obs(393, 852, [node(0, undefined, 0, 0, 393, 54, 'element_25')]), 'ios')!.top, 60);

  // Android landscape (2400x1080 px; the status bar is 24 dp = 63 px): 8% of the height is 86, and a 3-button bar may be at either side.
  const land = obs(2400, 1080);
  assert.deepEqual(lines(systemBars(land, 'android')), { top: 86, bottom: 994, left: 144, right: 2256 });
  assert.throws(() => checkSystemBars(tap(1200, 70), land, policy, 'android'), /is in the status bar/);
  assert.throws(() => checkSystemBars(tap(2300, 540), land, policy, 'android'), /a tap at \(2300, 540\) is in the navigation bar \(from x=2256: 6% of the screen width \(landscape\)/);
  assert.throws(() => checkSystemBars(tap(100, 540), land, policy, 'android'), /is in the navigation bar \(left of x=144/);
  // A pinch's fingers count: centred at x=200, its left finger lands at x=20, in the bar.
  assert.throws(() => checkSystemBars([{ type: 'pinch', center: { x: 200, y: 540 }, scale: 2 }], land, policy, 'android'), /a pinch finger at \(20, 540\) is in the navigation bar/);
  checkSystemBars([{ type: 'pinch', center: { x: 1200, y: 540 }, scale: 2 }], land, policy, 'android');

  // The bars an Android window shows replace the estimates: a tap just below the real status bar is the app's.
  const shown = obs(1080, 2400, [node(0, 'statusBarBackground', 0, 0, 1080, 63), node(1, 'navigationBarBackground', 0, 2274, 1080, 126)]);
  assert.deepEqual(lines(systemBars(shown, 'android')), { top: 63, bottom: 2274, left: 0, right: 1080 });
  checkSystemBars(tap(540, 100), shown, policy, 'android');
  assert.throws(() => checkSystemBars(tap(540, 2300), shown, policy, 'android'), /\(from y=2274: the navigation bar "navigationBarBackground" the observation shows\)/);
  const sideNav = obs(2400, 1080, [node(0, 'navigationBarBackground', 2274, 0, 126, 1080)]);
  assert.deepEqual(lines(systemBars(sideNav, 'android')), { top: 86, bottom: 994, left: 0, right: 2274 });

  // The app's own bottom tabs may have System UI's id (Google Clock's do): only System UI's bar counts.
  const of = (n: UiNode, pkg: string): UiNode => ({ ...n, package: pkg });
  const tabs = of(node(0, 'navigation_bar', 0, 2169, 1080, 231), SHOP_APP);
  const system = of(node(1, 'navigation_bar_frame', 0, 2337, 1080, 63), 'com.android.systemui');
  const tabbed = obs(1080, 2400, [tabs, system]);
  assert.equal(systemBars(tabbed, 'android')!.bottom, 2337);
  checkSystemBars(tap(540, 2253), tabbed, policy, 'android');
  assert.throws(() => checkSystemBars(tap(540, 2350), tabbed, policy, 'android'), /the navigation bar "navigation_bar_frame" the observation shows/);
  // No system bar shown: the estimate, not the app's view. A bar background in the app's window still counts.
  assert.equal(systemBars(obs(1080, 2400, [tabs]), 'android')!.bottom, 2208);
  assert.equal(systemBars(obs(1080, 2400, [tabs, of(node(1, 'navigationBarBackground', 0, 2274, 1080, 126), SHOP_APP)]), 'android')!.bottom, 2274);
  assert.equal(systemBars(obs(1080, 2400, [of(node(0, 'status_bar', 0, 0, 1080, 400), SHOP_APP)]), 'android')!.top, 192);
  // Gesture navigation (nodes from an Android 14 emulator): System UI lists its status bar and no navigation bar.
  const statusBar = of(node(1, 'status_bar', 0, 0, 1080, 128), 'com.android.systemui');
  const gestures = obs(1080, 2400, [tabs, statusBar]);
  assert.deepEqual(lines(systemBars(gestures, 'android')), { top: 128, bottom: 2304, left: 0, right: 1080 });
  checkSystemBars(tap(540, 2253), gestures, policy, 'android');
  assert.throws(() => checkSystemBars(tap(540, 2368), gestures, policy, 'android'), /\(from y=2304: 4% of the screen's longer side, .*gesture navigation/);
  // A navigation bar listed as hidden may come back: no gesture navigation, so the larger estimate.
  assert.equal(systemBars(obs(1080, 2400, [tabs, statusBar, { ...system, index: 2, visibleToUser: false }]), 'android')!.bottom, 2208);
  // Of an unknown package, the view is taken for the system's.
  assert.equal(systemBars(obs(1080, 2400, [node(0, 'navigation_bar', 0, 2169, 1080, 231)]), 'android')!.bottom, 2169);

  // leave-app lifts the check; with no screen size any touch is refused.
  checkSystemBars(tap(540, 10), shown, { ...policy, allowLeaveApp: true }, 'android');
  assert.throws(() => checkSystemBars(tap(540, 1000), { ...shown, hierarchy: [], screen: { width: 0, height: 0 } }, policy, 'android'), /the screen size is unknown, so a tap cannot be checked/);
  checkSystemBars([{ type: 'back' }], { ...shown, hierarchy: [], screen: { width: 0, height: 0 } }, policy, 'android');

  // A bar the observation shows never narrows a band below 60: a 1 px status or navigation bar view.
  const thin = obs(1080, 2400, [node(0, 'statusBarBackground', 0, 0, 1080, 1), node(1, 'navigationBarBackground', 0, 2399, 1080, 1)]);
  assert.deepEqual(lines(systemBars(thin, 'android')), { top: 60, bottom: 2340, left: 0, right: 1080 });
  assert.match(systemBars(thin, 'android')!.how.top, /the status bar "statusBarBackground" the observation shows, widened to the 60 minimum/);
  assert.throws(() => checkSystemBars([{ type: 'swipe', from: { x: 540, y: 30 }, to: { x: 540, y: 1500 } }], thin, policy, 'android'), /a swipe starting at \(540, 30\) is in the status bar \(above y=60/);
  assert.throws(() => checkSystemBars(tap(540, 2370), thin, policy, 'android'), /\(from y=2340: the navigation bar "navigationBarBackground" the observation shows, widened/);
  const thinSide = obs(2400, 1080, [node(0, 'navigationBarBackground', 2399, 0, 1, 1080)]);
  assert.equal(systemBars(thinSide, 'android')!.right, 2340);

  // An element whose centre is in a bar is acted on in its part outside it (an iOS tab bar item over the home indicator),
  // when a touch there lands on it or inside it; another element over that part makes it a refusal.
  const bars = systemBars(iphone, 'ios')!;
  const keep = (text: string): string => text;
  const item = { ...node(1, 'tab_home', 0, 770, 100, 48, 'button'), children: [2] };
  const label = node(2, undefined, 10, 772, 80, 10, 'static_text');
  const tabBar = { ...node(0, 'tab_bar', 0, 770, 393, 82, 'tab_bar'), children: [1] };
  assert.deepEqual(intoSafeArea({ x: 50, y: 794 }, item, bars, obs(393, 852, [tabBar, item, label]), keep), { x: 50, y: 777 });
  assert.deepEqual(intoSafeArea({ x: 50, y: 794 }, item, bars, obs(393, 852, [tabBar, item, { ...label, bounds: { x: 0, y: 772, width: 100, height: 20 } }]), keep), { x: 50, y: 777 }, 'a label inside it');
  const banner = node(3, 'toast', 0, 700, 393, 82, 'other');
  assert.throws(
    () => intoSafeArea({ x: 50, y: 794 }, item, bars, obs(393, 852, [tabBar, item, label, banner]), keep),
    (err) => err instanceof HostRefusal && /element \[1\]'s tap point \(50, 794\) is in a system bar.*at \(50, 777\), a touch lands on .*id="toast".*not on it; nothing was done/.test(err.message),
  );
  const low = node(1, 'tab_low', 0, 818, 100, 34, 'button');
  assert.deepEqual(intoSafeArea({ x: 50, y: 835 }, low, bars, obs(393, 852, [low]), keep), { x: 50, y: 835 }, 'all in the bar: unchanged, and refused');
});

test('host-agent: a run without a platform is refused when the host session holds every device of the platforms its env names an app for', async (t) => {
  const devices: DeviceInfo[] = [
    { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14', state: 'ready' },
    { id: 'sim-1', platform: 'ios', kind: 'simulator', name: 'iPhone 16', osVersion: '18.2', state: 'ready' },
  ];
  const files = { '.apollo/tests/a.yaml': 'name: A\nsteps:\n  - Tap Next\n', '.apollo/env/both.yaml': 'app:\n  android: com.example.shop\n  ios: com.example.shop\n' };
  const w = await world(t, files, { devices, scripts: { a: ['hang'] } });
  const session = await acquire(w, { app: SHOP_APP, platform: 'android' });
  // The dev env names only an Android app: the free simulator is no device for it.
  await refused(w, 'run_tests', { tests: ['a.yaml'] }, new RegExp(`the only android device \\(the env's app is android only\\), emulator-5554, is held by host session ${session}`));
  await refused(w, 'run_tests', { tests: ['a.yaml'], env: 'dev' }, /the only android device/);
  // An env with apps for both platforms may use the simulator.
  const { out } = await call<{ runId: string }>(w, 'run_tests', { tests: ['a.yaml'], env: 'both' });
  await call(w, 'stop_run', { runId: out.runId });
  await call(w, 'get_run', { runId: out.runId, waitS: 10 });
});

test('host-agent: a run is refused when the host session holds the only device of the platform one of its tests runs on, as the run selects its tests', async (t) => {
  const devices: DeviceInfo[] = [
    { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14', state: 'ready' },
    { id: 'sim-1', platform: 'ios', kind: 'simulator', name: 'iPhone 16', osVersion: '18.2', state: 'ready' },
  ];
  const files = {
    '.apollo/env/dev.yaml': 'app:\n  android: com.example.shop\n  ios: com.example.shop\n',
    '.apollo/suites/all.yaml': 'name: all\ntests: ["**/*.yaml"]\n',
    '.apollo/tests/a.yaml': 'name: A\nsteps:\n  - Tap Next\n',
    '.apollo/tests/b.yaml': 'name: B\ntags: [ios]\nplatforms: [ios]\nsteps:\n  - Tap Next\n',
    '.apollo/tests/pair.yaml': 'name: P\ntags: [pair]\ndevices:\n  alice: {}\n  bob: { platform: ios }\nsteps:\n  - Tap Next\n',
  };
  const w = await world(t, files, { devices, scripts: { a: ['hang'] } });
  const session = await acquire(w, { app: SHOP_APP, platform: 'ios' });
  const heldBy = `sim-1, is held by host session ${session} \\(acquire_device\\), so the run would wait for it; call release_device with session "${session}"`;
  // The env names apps for both platforms, so the free emulator would do for a test of any platform; not for b, which runs on iOS only.
  await refused(w, 'run_tests', { tests: ['b.yaml'] }, new RegExp(`the only ios device \\(test b runs on ios only\\), ${heldBy}`));
  await refused(w, 'run_tests', { tests: ['a.yaml', 'b.yaml'] }, /the only ios device \(test b runs on ios only\), sim-1, is held/);
  await refused(w, 'run_tests', { tests: ['pair.yaml'] }, /the only ios device \(device role "bob" of test pair runs on ios\), sim-1, is held/);
  // The tests the run selects decide: its tags, and its platform (b is skipped on android).
  await refused(w, 'run_tests', { suite: 'all', tags: ['ios'] }, /test b runs on ios only/);
  await refused(w, 'run_tests', { suite: 'all', excludeTags: ['pair'] }, /test b runs on ios only/);
  assert.equal(w.drivers.length, 1, 'no run leased a device');
  for (const args of [{ tests: ['a.yaml'] }, { suite: 'all', excludeTags: ['ios', 'pair'] }, { suite: 'all', platform: 'android', excludeTags: ['pair'] }]) {
    const { out } = await call<{ runId: string }>(w, 'run_tests', args);
    await call(w, 'stop_run', { runId: out.runId });
    await call(w, 'get_run', { runId: out.runId, waitS: 10 });
  }
});

test('host-agent: a shut-down simulator or an unauthorized phone is no alternative to the device the host session holds: the run is refused; a booting simulator is one', async (t) => {
  const devices: DeviceInfo[] = [
    { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14', state: 'ready' },
    { id: 'sim-1', platform: 'ios', kind: 'simulator', name: 'iPhone 16', osVersion: '18.2', state: 'ready' },
    // An acquire fails on these at once (it never waits for them), so a run cannot use them.
    { id: 'sim-2', platform: 'ios', kind: 'simulator', name: 'iPhone SE', osVersion: '17.5', state: 'shutdown' },
    { id: 'phone-1', platform: 'ios', kind: 'physical', name: 'iPhone', osVersion: '18.1', state: 'unauthorized', stateReason: 'unlock the device and tap Trust' },
  ];
  const files = {
    '.apollo/env/dev.yaml': 'app:\n  android: com.example.shop\n  ios: com.example.shop\n',
    '.apollo/tests/b.yaml': 'name: B\nplatforms: [ios]\nsteps:\n  - Tap Next\n',
  };
  const w = await world(t, files, { devices });
  const session = await acquire(w, { app: SHOP_APP, platform: 'ios' });
  assert.equal(w.drivers[0]!.device.id, 'sim-1');
  await refused(w, 'run_tests', { tests: ['b.yaml'] }, new RegExp(`the only ios device \\(test b runs on ios only\\), sim-1, is held by host session ${session}`));
  await refused(w, 'run_tests', { tests: ['b.yaml'], platform: 'ios' }, /the only ios device, sim-1, is held by host session/);
  assert.equal(w.drivers.length, 1, 'no run leased a device');
  // A booting simulator is one the run waits for: the run is not refused.
  devices.push({ id: 'sim-3', platform: 'ios', kind: 'simulator', name: 'iPhone 15', osVersion: '18.2', state: 'booting' });
  const { out } = await call<{ runId: string }>(w, 'run_tests', { tests: ['b.yaml'] });
  await call(w, 'stop_run', { runId: out.runId });
  await call(w, 'get_run', { runId: out.runId, waitS: 10 });
});

test('host-agent: a device the pool quarantined after a failed reset is no usable device: acquire_device pins another free one, and it is no alternative to the held one', async (t) => {
  const devices: DeviceInfo[] = [
    { id: 'emu-X', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14', state: 'ready' },
    { id: 'emu-Y', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14', state: 'ready' },
  ];
  const w = await world(t, {}, { devices });
  // Discovery still lists emu-X as ready, but its reset failed in an earlier run of this server.
  w.quarantined.set('emu-X', 'reset of emu-X failed: adb: device offline');
  const session = await acquire(w);
  assert.equal(w.drivers[0]!.device.id, 'emu-Y', 'the free device, not the quarantined one, is pinned');
  await call(w, 'release_device', { session });

  // A run whose only other device of the platform is quarantined would queue behind the session: refused.
  const files = {
    '.apollo/env/dev.yaml': 'app:\n  android: com.example.shop\n  ios: com.example.shop\n',
    '.apollo/tests/b.yaml': 'name: B\nplatforms: [ios]\nsteps:\n  - Tap Next\n',
  };
  const ios: DeviceInfo[] = [
    { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14', state: 'ready' },
    { id: 'sim-1', platform: 'ios', kind: 'simulator', name: 'iPhone 16', osVersion: '18.2', state: 'ready' },
    { id: 'sim-2', platform: 'ios', kind: 'simulator', name: 'iPhone 15', osVersion: '18.2', state: 'ready' },
  ];
  const w2 = await world(t, files, { devices: ios });
  w2.quarantined.set('sim-2', 'reset of sim-2 failed: simctl: timed out');
  const held = await acquire(w2, { app: SHOP_APP, platform: 'ios' });
  assert.equal(w2.drivers[0]!.device.id, 'sim-1');
  await refused(w2, 'run_tests', { tests: ['b.yaml'] }, new RegExp(`the only ios device \\(test b runs on ios only\\), sim-1, is held by host session ${held}`));
  assert.equal(w2.drivers.length, 1, 'no run leased a device');
});

test('host-agent: acquire_device is refused when a run uses the only usable device; a shut-down simulator is no free device', async (t) => {
  const devices: DeviceInfo[] = [
    { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14', state: 'ready' },
    { id: 'sim-1', platform: 'ios', kind: 'simulator', name: 'iPhone 16', osVersion: '18.2', state: 'ready' },
    { id: 'sim-2', platform: 'ios', kind: 'simulator', name: 'iPhone SE', osVersion: '17.5', state: 'shutdown' },
  ];
  const files = {
    '.apollo/env/dev.yaml': 'app:\n  android: com.example.shop\n  ios: com.example.shop\n',
    '.apollo/tests/b.yaml': 'name: B\nplatforms: [ios]\nsteps:\n  - Tap Next\n',
  };
  const w = await world(t, files, { devices, scripts: { b: ['hang'] } });
  const { out: run } = await call<{ runId: string }>(w, 'run_tests', { tests: ['b.yaml'] });
  await until('the run to lease its device', () => w.drivers.length === 1);
  assert.equal(w.drivers[0]!.device.id, 'sim-1');
  await refused(w, 'acquire_device', { platform: 'ios', app: SHOP_APP }, /device sim-1 is in use by a run of this server; wait for the run to end \(get_run\) or stop it \(stop_run\)/);
  await call(w, 'stop_run', { runId: run.runId });
  await call(w, 'get_run', { runId: run.runId, waitS: 10 });
});

/** An iOS screen as the XCUITest driver sends it, parsed by the real parser: the app's tree, then (`springboard`) a SpringBoard alert as a root of its own. */
function iosScreen(opts: { springboard?: boolean; appAlert?: boolean }): Observation {
  const frame = (left: number, top: number, right: number, bottom: number) => ({ left, top, right, bottom });
  const nodes = [
    { uuid: 'app', elementType: 2, label: 'Shop', bounds: frame(0, 0, 393, 852), children: ['login', ...(opts.appAlert ? ['own'] : [])] },
    { uuid: 'login', parent_uuid: 'app', elementType: 9, label: 'Log in', identifier: 'login', bounds: frame(20, 600, 373, 650), children: [] },
    ...(opts.appAlert ? [
      { uuid: 'own', parent_uuid: 'app', elementType: 7, label: 'Remove item?', bounds: frame(60, 300, 333, 520), children: ['remove'] },
      { uuid: 'remove', parent_uuid: 'own', elementType: 9, label: 'Remove', bounds: frame(60, 470, 333, 520), children: [] },
    ] : []),
    ...(opts.springboard ? [
      { uuid: 'alert', elementType: 7, label: '“Shop” Would Like to Access the Camera', bounds: frame(60, 300, 333, 520), children: ['allow', 'deny'] },
      { uuid: 'allow', parent_uuid: 'alert', elementType: 9, label: 'Allow', bounds: frame(60, 470, 196, 520), children: [] },
      { uuid: 'deny', parent_uuid: 'alert', elementType: 9, label: 'Don’t Allow', bounds: frame(197, 470, 333, 520), children: [] },
    ] : []),
  ];
  return {
    screenshot: new Uint8Array([0x89, 0x50, 0x4e, 0x47, opts.springboard ? 1 : 0, opts.appAlert ? 1 : 0]),
    hierarchy: parseHierarchy(JSON.stringify(nodes), 'ios'),
    // The driver reports the session's app while a SpringBoard alert is over it.
    foregroundApp: SHOP_APP,
    takenAt: 0,
    screen: { width: 393, height: 852 },
  };
}

test('host-agent: an iOS SpringBoard alert is a system dialog: nothing is performed on it without set-permissions, with it only a tap on it', async (t) => {
  const devices: DeviceInfo[] = [{ id: 'sim-1', platform: 'ios', kind: 'simulator', name: 'iPhone 16', osVersion: '18.2', state: 'ready' }];
  const files = { '.apollo/env/dev.yaml': 'app:\n  ios: com.example.shop\n' };
  const w = await world(t, files, { devices });
  const session = await acquire(w);
  const app = w.drivers[0]!;
  let screen: Parameters<typeof iosScreen>[0] = { springboard: true };
  app.snapshot = () => iosScreen(screen);
  const shown = await call<Observed & { observation: { systemDialog: string | null } }>(w, 'observe_device', { session, includeScreenshot: false });
  assert.equal(shown.out.observation.foregroundApp, SHOP_APP, 'the driver still reports the app');
  assert.equal(shown.out.observation.leftApp, null);
  assert.equal(shown.out.observation.systemDialog, 'com.apple.springboard');
  const allow = indexOf(shown.out.observation.elements, '"Allow"');
  const noOptIn = /a system alert \(com\.apple\.springboard\) is shown over the app, maybe a permission prompt: without the user's opt-in \(allow: set-permissions in the user-level config\) nothing is performed while it is shown \(iOS has no back that dismisses it, and a tap may grant the permission\)/;
  for (const action of [
    { type: 'tap', target: { index: allow } },
    { type: 'tap', target: { x: 196, y: 625 } },
    { type: 'back' },
    { type: 'swipe', direction: 'up' },
    { type: 'input_text', text: 'hello' },
  ]) {
    await refused(w, 'act_on_device', { session, action }, new RegExp(`${noOptIn.source}; ${action.type} was not performed`));
  }
  assert.equal(app.performed.length, 0, 'nothing reached the device');

  // Gone: the app is acted on again. An alert of the app's own (inside its tree) is no system dialog.
  screen = { appAlert: true };
  const own = await call<Observed & { observation: { systemDialog: string | null } }>(w, 'observe_device', { session, includeScreenshot: false });
  assert.equal(own.out.observation.systemDialog, null);
  await call(w, 'act_on_device', { session, action: { type: 'tap', target: { index: indexOf(own.out.observation.elements, '"Remove"') } } });
  assert.deepEqual(app.performed.map((a) => a.type), ['tap']);

  // With the user's set-permissions opt-in: a tap on the alert is performed; one beside it, or anything else, is not.
  const granted = await world(t, files, { devices, userConfig: 'allow: [set-permissions]\n' });
  const s2 = await acquire(granted);
  const app2 = granted.drivers[0]!;
  app2.snapshot = () => iosScreen({ springboard: true });
  const observed = await call<Observed>(granted, 'observe_device', { session: s2, includeScreenshot: false });
  await refused(granted, 'act_on_device', { session: s2, action: { type: 'tap', target: { x: 196, y: 625 } } }, /only a tap on it is performed, and a tap at \(196, 625\) lands outside it, on .*"Log in".*; tap was not performed/);
  await refused(granted, 'act_on_device', { session: s2, action: { type: 'swipe', direction: 'up' } }, /a system alert \(com\.apple\.springboard\) is shown over the app: only a tap on it is performed; swipe was not performed/);
  const tapped = await call<Acted>(granted, 'act_on_device', { session: s2, action: { type: 'tap', target: { index: indexOf(observed.out.observation.elements, '"Allow"') } } });
  assert.equal(tapped.out.error, null);
  assert.deepEqual(app2.performed.map((a) => a.type), ['tap']);
});

test('host-agent: the secret values of every env, from 3 characters, are masked in observations, errors and refusals; the screenshot is withheld', async (t) => {
  const PIN = '482913';
  const TOKEN = 'stg-9f2c1e';
  const files = {
    '.apollo/env/dev.yaml': 'app:\n  android: com.example.shop\nsecrets:\n  pin: ${APP_PIN}\n',
    '.apollo/env/staging.yaml': 'app:\n  android: com.example.shop\nsecrets:\n  token: ${STAGING_TOKEN}\n  tiny: ${TINY}\n',
  };
  const w = await world(t, files, { env: { APP_PIN: PIN, STAGING_TOKEN: TOKEN, TINY: 'ab' } });
  const session = await acquire(w, { env: 'dev' });
  const app = w.drivers[0]!;
  const leaks = (result: CallResult): boolean => [PIN, TOKEN].some((secret) => JSON.stringify(result).includes(secret));

  // A 6-digit PIN (under the server redactor's 8-character minimum) on the screen.
  app.fields.email = PIN;
  const shown = await call<Observed>(w, 'observe_device', { session });
  assert.match(shown.out.observation.elements, /"\*\*\*" id="email"/);
  assert.ok(!leaks(shown.result));
  assert.equal(shown.out.screenshot?.sent, false);
  assert.match(shown.out.screenshot?.note ?? '', /shows a secret value/);
  assert.equal(images(shown.result).length, 0);

  // A secret of another env of the workspace (not the session's) too.
  app.fields.email = TOKEN;
  const other = await call<Observed>(w, 'observe_device', { session });
  assert.match(other.out.observation.elements, /"\*\*\*" id="email"/);
  assert.ok(!leaks(other.result));
  assert.equal(other.out.screenshot?.sent, false);

  // A device error that quotes the screen.
  const perform = app.perform.bind(app);
  app.perform = async (action, signal) => {
    if (action.type === 'input_text') throw new Error(`field rejected ${PIN} (was ${TOKEN})`);
    return perform(action, signal);
  };
  const failed = await call<Acted>(w, 'act_on_device', { session, action: { type: 'input_text', text: 'x' } });
  assert.equal(failed.out.error, 'field rejected *** (was ***)');
  assert.ok(!leaks(failed.result));

  // A refusal that names an element showing the PIN.
  app.fields.email = PIN;
  const before = await call<Observed>(w, 'observe_device', { session, includeScreenshot: false });
  const email = indexOf(before.out.observation.elements, 'id="email"');
  app.goTo('home');
  const result = await w.client.callTool({ name: 'act_on_device', arguments: { session, action: { type: 'tap', target: { index: email } } } });
  assert.equal(result.isError, true);
  assert.match(text(result), /"\*\*\*" id="email".* is no longer on the screen/);
  assert.ok(!leaks(result));

  // Nothing of the secrets is on the screen: the screenshot is sent.
  app.goTo('login');
  app.fields.email = 'ada@example.com';
  const clean = await call<Observed>(w, 'observe_device', { session });
  assert.equal(clean.out.screenshot?.sent, true);
  assert.ok(w.stderr.every((line) => !line.includes('env staging not read')), w.stderr.join(''));
});

test('host-agent: a secret on an element the list leaves out (node 211 of 211) still withholds the screenshot', async (t) => {
  const rows = (): FakeAppSpec => ({
    appId: SHOP_APP,
    start: 'list',
    screens: {
      list: {
        render: () => Array.from({ length: 209 }, (_, i) => ({
          key: `row${i}`,
          className: 'android.widget.TextView',
          text: i === 208 ? `Recovery code ${PASSWORD}` : `Row ${i}`,
          bounds: { x: 0, y: 300 + i * 8, width: 1080, height: 8 },
        })),
      },
    },
  });
  const w = await world(t, { '.apollo/env/dev.yaml': DEV_ENV }, { env: { APP_PASSWORD: PASSWORD }, app: rows });
  const session = await acquire(w);
  const hierarchy = w.drivers[0]!.snapshot().hierarchy;
  assert.equal(hierarchy.length, 211);
  assert.match(hierarchy.at(-1)!.text ?? '', /Recovery code/);
  const observed = await call<Observed>(w, 'observe_device', { session });
  assert.ok(observed.out.observation.omitted > 0, 'the list is cut');
  assert.match(
    observed.out.observation.elements,
    new RegExp(`\\n\\(${observed.out.observation.omitted} more elements not listed: get_ui_tree lists every node \\(aim at one by a point inside its bounds\\), or scroll \\(a swipe action\\) and call observe_device again\\)$`),
    'the cut note says what to do next',
  );
  assert.ok(!observed.out.observation.elements.includes('Recovery code'), 'the node is not listed');
  assert.ok(!observed.out.observation.elements.includes('***'), 'nothing listed was masked');
  assert.ok(!JSON.stringify(observed.result).includes(PASSWORD));
  assert.equal(observed.out.screenshot?.sent, false);
  assert.match(observed.out.screenshot?.note ?? '', /on an element it does not list/);
  assert.equal(images(observed.result).length, 0);
});

test('host-agent: shutdown waits for a session that is already being given back before the pool is released', async (t) => {
  let releasing = false;
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const w = await world(t, {}, {
    host: { idleMs: 50 },
    beforeRelease: async () => {
      releasing = true;
      await gate;
    },
  });
  const session = await acquire(w);
  await call(w, 'observe_device', { session, includeScreenshot: false });
  // The idle timer ends the session; its device is being given back (slowly).
  await until('the idle release to start', () => releasing);
  w.shutdown.abort(new Error('host went away'));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(w.releases, [], 'the pool is not released while the session\'s device is being given back');
  open();
  await w.inflight.settled();
  assert.deepEqual(w.releases, [w.drivers[0], 'all'], 'the session first, then the pool');
});

test('host-agent: release_device on a session already being given back resolves once it is', async (t) => {
  let releasing = false;
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const w = await world(t, {}, {
    host: { idleMs: 50 },
    beforeRelease: async () => {
      releasing = true;
      await gate;
    },
  });
  const session = await acquire(w);
  await until('the idle release to start', () => releasing);
  let done = false;
  const released = call<{ alreadyEnded: string | null }>(w, 'release_device', { session }).then((r) => {
    done = true;
    return r;
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(done, false);
  open();
  assert.equal((await released).out.alreadyEnded, 'idle for 50 ms');
  assert.deepEqual(w.releases, [w.drivers[0]]);
});

test('host-agent: Android: a touch on another app\'s window over the app (a heads-up notification) is refused; the keyboard is not another app', async (t) => {
  const overlay = (app: FakeApp): void => {
    const snapshot = app.snapshot.bind(app);
    app.snapshot = () => {
      const obs = snapshot();
      const n = obs.hierarchy.length;
      const extra: UiNode[] = [
        { index: n, role: 'frame_layout', package: 'com.android.systemui', text: 'Ada: lunch?', bounds: { x: 0, y: 150, width: 1080, height: 500 }, enabled: true, clickable: true, children: [] },
        { index: n + 1, role: 'keyboard_view', package: 'com.google.android.inputmethod.latin', bounds: { x: 0, y: 1600, width: 1080, height: 600 }, enabled: true, children: [] },
      ];
      return { ...obs, hierarchy: [...obs.hierarchy, ...extra] };
    };
  };
  const w = await world(t);
  const session = await acquire(w);
  const app = w.drivers[0]!;
  overlay(app);
  const observed = await call<Observed>(w, 'observe_device', { session, includeScreenshot: false });
  assert.equal(observed.out.observation.leftApp, null, 'the app keeps the focus');
  const email = indexOf(observed.out.observation.elements, 'hint="Email"');
  const heads = /lands on a window of "com\.android\.systemui" over the app \(.*"Ada: lunch\?".*: a notification, a bubble or another app's overlay\), not on com\.example\.shop; nothing was done: call observe_device again once it is gone, or aim elsewhere \(leaving the app needs the user's opt-in, allow: leave-app in the user-level config\)$/;
  await refused(w, 'act_on_device', { session, action: { type: 'tap', target: { x: 540, y: 570 } } }, new RegExp(`a tap at \\(540, 570\\) ${heads.source}`));
  await refused(w, 'act_on_device', { session, action: { type: 'input_text', text: EMAIL, target: { index: email } } }, heads);
  await refused(w, 'act_on_device', { session, action: { type: 'long_press', target: { x: 540, y: 300 } } }, /a long press at \(540, 300\) lands on a window of "com\.android\.systemui"/);
  assert.equal(app.performed.length, 0, 'nothing reached the device');
  await call(w, 'act_on_device', { session, action: { type: 'tap', target: { x: 540, y: 1800 } } });
  await call(w, 'act_on_device', { session, action: { type: 'tap', target: { x: 540, y: 1000 } } });
  assert.deepEqual(app.performed.map((a) => a.type), ['tap', 'tap'], 'the keyboard and the app are tapped');

  // The user's leave-app opt-in lifts it.
  const free = await world(t, {}, { userConfig: 'allow: [leave-app]\n' });
  const s2 = await acquire(free);
  overlay(free.drivers[0]!);
  await call(free, 'act_on_device', { session: s2, action: { type: 'tap', target: { x: 540, y: 570 } } });
  assert.deepEqual(free.drivers[0]!.performed.map((a) => a.type), ['tap']);
});

/** Every part of `secret` of 3 characters or more. */
function fragments(secret: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < secret.length; i++) for (let j = i + 3; j <= secret.length; j++) out.push(secret.slice(i, j));
  return out;
}

test('host-agent: a refusal that quotes an element masks a secret before the 80-character cut, in every refusal path: no part of it is left', async (t) => {
  const SHORT = 'Zq7xWv';
  const LONG = 'Kp4mRt9wLx2nQ';
  const files = { '.apollo/env/dev.yaml': 'app:\n  android: com.example.shop\n  ios: com.example.shop\nsecrets:\n  short: ${SHORT_SECRET}\n  long: ${LONG_SECRET}\n' };
  const env = { SHORT_SECRET: SHORT, LONG_SECRET: LONG };
  // The secret starts at character 75 of the element's text: the list cuts a field to 79 characters and `…`.
  const crossing = (secret: string): string => `${'Verify this phone'.padEnd(74, '.')} ${secret} now`;
  assert.equal(crossing(SHORT).indexOf(SHORT), 75);
  const node = (index: number, text: string | undefined, [x, y, width, height]: number[], extra: Partial<UiNode> = {}): UiNode => ({
    index, role: 'android.widget.TextView', ...(text !== undefined ? { text } : {}), bounds: { x: x!, y: y!, width: width!, height: height! },
    enabled: true, visibleToUser: true, children: [], ...extra,
  });
  const screen = (foregroundApp: string, hierarchy: UiNode[], size = { width: 1080, height: 2400 }): Observation =>
    ({ screenshot: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), hierarchy, foregroundApp, takenAt: 0, screen: size });
  const refusedWithout = async (w: World, args: Record<string, unknown>, pattern: RegExp): Promise<void> => {
    const result = await w.client.callTool({ name: 'act_on_device', arguments: args });
    assert.equal(result.isError, true, `act should be refused: ${text(result)}`);
    assert.match(text(result), pattern);
    const all = JSON.stringify(result);
    assert.deepEqual([SHORT, LONG].flatMap(fragments).filter((f) => all.includes(f)), [], `no part of a secret in: ${text(result)}`);
  };

  const w = await world(t, files, { env });
  const session = await acquire(w);
  const app = w.drivers[0]!;
  for (const secret of [SHORT, LONG]) {
    // Gone from the screen (groundTargets).
    app.snapshot = () => screen(SHOP_APP, [node(0, undefined, [0, 0, 1080, 2400], { children: [1] }), node(1, crossing(secret), [0, 800, 1080, 200])]);
    const observed = await call<Observed>(w, 'observe_device', { session, includeScreenshot: false });
    assert.match(observed.out.observation.elements, /^\[1\] TextView "Verify this phone\.+ \*\*\* …"/m);
    app.snapshot = () => screen(SHOP_APP, [node(0, undefined, [0, 0, 1080, 2400])]);
    await refusedWithout(w, { session, action: { type: 'tap', target: { index: 1 } } }, /element \[1\] TextView "Verify this phone\.+ \*\*\* …" @\(0,800,1080,200\) is no longer on the screen/);

    // Another app's window over the app (foreignTouchRefusal).
    const banner = node(1, crossing(secret), [0, 300, 1080, 300], { package: 'com.android.systemui' });
    app.snapshot = () => screen(SHOP_APP, [node(0, undefined, [0, 0, 1080, 2400]), banner]);
    await refusedWithout(w, { session, action: { type: 'tap', target: { x: 540, y: 400 } } }, /lands on a window of "com\.android\.systemui" over the app \(\[1\] TextView "Verify this phone\.+ \*\*\* …"/);

    // The android package's share chooser (dialogTapRefusal).
    app.snapshot = () => screen('android', [node(0, undefined, [0, 0, 1080, 2400]), node(1, crossing(secret), [0, 800, 1080, 200])]);
    await refusedWithout(w, { session, action: { type: 'tap', target: { x: 540, y: 900 } } }, /a tap at \(540, 900\) lands on \[1\] TextView "Verify this phone\.+ \*\*\* …"/);

    // An element in the navigation bar whose part outside it another element covers (intoSafeArea).
    app.snapshot = () => screen(SHOP_APP, [
      node(0, undefined, [0, 0, 1080, 2400], { children: [1] }),
      node(1, 'Checkout', [0, 2150, 1080, 250], { role: 'android.widget.Button', clickable: true }),
      node(2, crossing(secret), [0, 2100, 1080, 100]),
    ]);
    await call(w, 'observe_device', { session, includeScreenshot: false });
    await refusedWithout(w, { session, action: { type: 'tap', target: { index: 1 } } }, /a touch lands on \[2\] TextView "Verify this phone\.+ \*\*\* …" @\(0,2100,1080,100\), not on it/);
  }
  assert.equal(app.performed.length, 0, 'nothing reached the device');

  // iOS: a tap beside a SpringBoard alert, with the user's set-permissions (iosAlertTapRefusal).
  const devices: DeviceInfo[] = [{ id: 'sim-1', platform: 'ios', kind: 'simulator', name: 'iPhone 16', osVersion: '18.2', state: 'ready' }];
  const ios = await world(t, files, { env, devices, userConfig: 'allow: [set-permissions]\n' });
  const s2 = await acquire(ios);
  const sim = ios.drivers[0]!;
  for (const secret of [SHORT, LONG]) {
    sim.snapshot = () => screen(SHOP_APP, [
      node(0, undefined, [0, 0, 393, 852], { role: 'application', children: [1] }),
      node(1, undefined, [20, 600, 353, 50], { role: 'button', label: crossing(secret) }),
      node(2, 'Allow the camera?', [60, 300, 273, 220], { role: 'alert' }),
    ], { width: 393, height: 852 });
    await refusedWithout(ios, { session: s2, action: { type: 'tap', target: { x: 196, y: 625 } } }, /lands outside it, on \[1\] button label="Verify this phone\.+ \*\*\* …" @\(20,600,353,50\); tap was not performed/);
  }
  assert.equal(sim.performed.length, 0);
});

test('host-agent: a secret value under 8 characters is masked only as a whole word; package names are never masked', async (t) => {
  const mask = secretMask(['1234', 'shop', 'a&b c', 'café', 'LongSecretValue']);
  assert.equal(mask('id:row-12345'), 'id:row-12345');
  assert.equal(mask('Start shopping'), 'Start shopping');
  assert.equal(mask('start_shopping a1234 1234b'), 'start_shopping a1234 1234b', 'an underscore is no letter or digit, but "shopping" is one word');
  assert.equal(mask('1234'), '***');
  assert.equal(mask('PIN: 1234. Your shop'), 'PIN: ***. Your ***');
  assert.equal(mask('next=a%26b%20c&x=1'), 'next=***&x=1', 'its URL encoding');
  assert.equal(mask('le café noir'), 'le *** noir', 'its NFD form');
  assert.equal(mask('xxLongSecretValueyy'), 'xx***yy', '8 characters or more: anywhere');

  const files = { '.apollo/env/dev.yaml': 'app:\n  android: com.example.shop\nsecrets:\n  pin: ${PIN}\n  word: ${WORD}\n' };
  const w = await world(t, files, { env: { PIN: '1234', WORD: 'shop' } });
  const session = await acquire(w);
  const app = w.drivers[0]!;
  app.fields.email = 'order row-12345, Start shopping';
  const clean = await call<Observed & { observation: { systemDialog: string | null } }>(w, 'observe_device', { session });
  assert.match(clean.out.observation.elements, /"order row-12345, Start shopping" id="email"/);
  assert.equal(clean.out.observation.foregroundApp, SHOP_APP, 'the foreground app is not scanned');
  assert.match(clean.out.observation.elements, /App in foreground: "com\.example\.shop"/);
  assert.equal(clean.out.screenshot?.sent, true, 'nothing on the screen is the secret');
  app.goTo('home');
  const home = await call<Observed>(w, 'observe_device', { session });
  assert.match(home.out.observation.elements, /"Start shopping" id="start_shopping"/);
  assert.equal(home.out.screenshot?.sent, true);

  app.goTo('login');
  app.fields.email = 'PIN 1234';
  const shown = await call<Observed>(w, 'observe_device', { session });
  assert.match(shown.out.observation.elements, /"PIN \*\*\*" id="email"/);
  assert.equal(shown.out.screenshot?.sent, false, 'a real match withholds the screenshot');

  // Outside the app: the observation and the refusal name the app to go back to as it is.
  app.foreground = OTHER_APP;
  const left = await call<Observed>(w, 'observe_device', { session, includeScreenshot: false });
  assert.match(left.out.observation.leftApp ?? '', /launch_app of com\.example\.shop, may follow/);
  await refused(w, 'act_on_device', { session, action: { type: 'tap', target: { x: 540, y: 1000 } } }, /not com\.example\.shop; only back, or launch_app of com\.example\.shop, may follow/);
  await refused(w, 'act_on_device', { session, action: { type: 'launch_app', appId: OTHER_APP } }, /This session's app is com\.example\.shop:/);

  // In a message the package names are kept, and the text around them is masked.
  const packages = new Set([SHOP_APP, 'com.android.systemui']);
  assert.equal(scrubMessage('tap on "com.example.shop" (shop 1234), not com.example.shopping', packages, mask), 'tap on "com.example.shop" (*** ***), not com.example.shopping');
});

test('host-agent: masksAny decides in one pass what masking each text on its own decides', () => {
  const mask = secretMask(['1234', 'LongSecretValue']);
  assert.equal(masksAny(['row-12345', 'Row 1', 'abc'], mask), false);
  assert.equal(masksAny(['row-12345', 'code 1234'], mask), true);
  assert.equal(masksAny(['xLongSecretValuex'], mask), true);
  assert.equal(masksAny(['1234\u0000x', 'y'], mask), true, 'a text holding a NUL is masked on its own');
  // A URL password the server's redactor masks only across two texts: neither one holds it.
  const redact = secretRedactor();
  assert.equal(masksAny(['https://user', ':pw@host'], redact), false);
  assert.equal(masksAny(['https://user:pw@host'], redact), true);
  assert.equal(masksAny([], mask), false);
});

test('host-agent: an observation of 5,000 nodes with 40 secret values is built in under 150 ms', () => {
  const secrets = Array.from({ length: 40 }, (_, i) => (i % 4 === 0 ? `Pq${i}z` : `secret-${i}-value-${'k'.repeat(i % 5)}`));
  const redact = secretRedactor(secrets);
  const mask = secretMask(secrets);
  const scrub = (text: string): string => mask(redact(text));
  const hierarchy = (last: string): UiNode[] => [
    { index: 0, role: 'android.widget.FrameLayout', bounds: { x: 0, y: 0, width: 1080, height: 2400 }, enabled: true, children: Array.from({ length: 4999 }, (_, i) => i + 1) },
    ...Array.from({ length: 4999 }, (_, i): UiNode => ({
      index: i + 1,
      role: i % 3 === 0 ? 'android.widget.Button' : 'android.widget.TextView',
      text: i === 4998 ? last : `Row ${i}: item number ${i} in the list`,
      id: `row_${i}`,
      ...(i % 2 === 0 ? { label: `Item ${i}` } : {}),
      ...(i % 5 === 0 ? { hint: `Hint ${i}` } : {}),
      bounds: { x: 0, y: 200 + (i % 50) * 40, width: 1080, height: 40 },
      enabled: true,
      clickable: i % 3 === 0,
      children: [],
    })),
  ];
  const obs = (last: string): Observation => ({ screenshot: new Uint8Array(), hierarchy: hierarchy(last), foregroundApp: SHOP_APP, takenAt: 0, screen: { width: 1080, height: 2400 } });
  const timed = (o: Observation): { ms: number; masked: boolean; text: string } => {
    let best = Infinity;
    let out!: ReturnType<typeof hostElements>;
    for (let run = 0; run < 3; run++) {
      const started = performance.now();
      out = hostElements(o, scrub, 'android');
      best = Math.min(best, performance.now() - started);
    }
    return { ms: best, masked: out.masked, text: out.formatted.text };
  };
  const clean = timed(obs('Row 4998: the last one'));
  assert.equal(clean.masked, false);
  assert.ok(clean.ms < 150, `nothing masked: ${clean.ms.toFixed(1)} ms`);
  const shown = timed(obs(`Recovery code ${secrets[1]!} and PIN Pq0z`));
  assert.equal(shown.masked, true);
  assert.ok(!secrets.some((secret) => shown.text.includes(secret)));
  assert.ok(shown.ms < 150, `a secret on the last node: ${shown.ms.toFixed(1)} ms`);
});

test('host-agent: Baidu and OpenWnn are keyboards, as Gboard and SwiftKey are', () => {
  for (const pkg of ['com.google.android.inputmethod.latin', 'com.touchtype.swiftkey', 'com.baidu.input', 'com.baidu.input_huawei', 'com.baidu.input_mi', 'jp.co.omronsoft.openwnn']) {
    assert.ok(IME_PACKAGE.test(pkg), pkg);
  }
  for (const pkg of ['com.baidu.searchbox', 'com.example.shop', 'jp.co.omronsoft.openwnnx', 'com.android.systemui']) assert.ok(!IME_PACKAGE.test(pkg), pkg);
});

// ---- logs (appolo-q7y.1) ----

test('get_app_logs: the app\'s lines since the last act_on_device call, its crash, masked; other processes left out; the capture ends with the session', async (t) => {
  const logs = fakeLogs(logLine(APP_PID, 'I', 'Shop', 'before the act'));
  const w = await world(t, { '.apollo/env/dev.yaml': DEV_ENV }, { env: { APP_PASSWORD: PASSWORD }, driver: logs.decorate });
  const session = await acquire(w);
  const { out: first } = await call<{ lines: string[]; capture: string | null; app: string }>(w, 'get_app_logs', { session });
  assert.equal(first.capture, null);
  assert.equal(first.app, SHOP_APP);
  assert.deepEqual(first.lines.map((l) => l.replace(/^.*: /, '')), ['before the act']);

  const { out: obs } = await call<Observed>(w, 'observe_device', { session, includeScreenshot: false });
  await call(w, 'act_on_device', { session, action: { type: 'tap', target: { index: indexOf(obs.observation.elements, 'Email') } } });
  await logs.append(
    logLine(APP_PID, 'D', 'Http', 'GET /me Authorization: Bearer abcdefghijklmnop123') +
      logLine(APP_PID, 'D', 'Auth', `login password=${PASSWORD} token eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.sig`) +
      logLine(999, 'I', 'OtherApp', 'not ours') +
      logLine(1000, 'I', 'ActivityManager', `Start proc 5151:${SHOP_APP}:sync/u0a12 for service`) +
      logLine(5151, 'W', 'Sync', 'second process') +
      logLine(APP_PID, 'E', 'AndroidRuntime', 'FATAL EXCEPTION: main') +
      logLine(APP_PID, 'E', 'AndroidRuntime', `Process: ${SHOP_APP}, PID: ${APP_PID}`) +
      logLine(999, 'I', 'OtherApp', 'interleaved') +
      logLine(APP_PID, 'E', 'AndroidRuntime', 'java.lang.IllegalStateException: cart is null') +
      logLine(APP_PID, 'E', 'AndroidRuntime', '\tat com.example.shop.Cart.total(Cart.kt:42)'),
  );
  await logs.append('12-15 21:00:00.123  5151  5151 W Sync: half a li');
  const { out } = await call<{ lines: string[]; matched: number; crashes: { text: string }[] }>(w, 'get_app_logs', { session });
  assert.doesNotMatch(out.lines.join('\n'), /half a li/, 'a line still being written is read next time');
  const all = out.lines.join('\n');
  assert.doesNotMatch(all, /before the act/, 'since the last act');
  assert.doesNotMatch(all, /not ours|interleaved/);
  assert.match(all, /second process/, 'a process the log says the app started');
  assert.match(all, /Start proc 5151/, 'a system line naming the app');
  assert.doesNotMatch(all, new RegExp(PASSWORD));
  assert.doesNotMatch(all, /abcdefghijklmnop123|eyJhbGci/);
  assert.match(all, /Authorization: Bearer \*\*\*|Authorization: \*\*\*/);
  assert.equal(out.crashes.length, 1);
  assert.match(out.crashes[0]!.text, /FATAL EXCEPTION[\s\S]*cart is null[\s\S]*Cart\.kt:42/);
  assert.doesNotMatch(out.crashes[0]!.text, /interleaved/);

  const { out: filtered } = await call<{ lines: string[]; warnings: string[] }>(w, 'get_app_logs', { session, since: 'session', minLevel: 'error', match: 'cart' });
  assert.equal(filtered.lines.length, 2, 'the error line and its stack line');
  assert.match(filtered.lines[0]!, /cart is null/);
  assert.match(filtered.lines[1]!, /Cart\.kt:42/);
  assert.deepEqual(filtered.warnings, [], 'nothing was left out');
  // More lines than limit: the last ones, and warnings says how to get the earlier ones.
  const { out: cut } = await call<{ lines: string[]; matched: number; warnings: string[] }>(w, 'get_app_logs', {
    session,
    since: 'session',
    minLevel: 'error',
    limit: 1,
  });
  assert.ok(cut.matched > 1, `matched ${cut.matched}`);
  assert.equal(cut.warnings.length, 1, cut.warnings.join('; '));
  assert.match(cut.warnings[0]!, /^\d+ earlier matching lines? not returned: raise limit \(this call: 1, at most 2000\), or narrow with match or minLevel$/);
  await logs.append('ne\n');
  const { out: rest } = await call<{ lines: string[] }>(w, 'get_app_logs', { session, since: 'last_read' });
  assert.deepEqual(rest.lines.map((l) => l.replace(/^.*: /, '')), ['half a line'], 'the rest of the line, from the second process the log named earlier');
  const { out: none } = await call<{ lines: string[] }>(w, 'get_app_logs', { session, since: 'last_read' });
  assert.deepEqual(none.lines, []);

  await refused(w, 'get_app_logs', { session, scope: 'all' }, /^not_allowed: refused by policy: every app's log lines need the leave-app or other-apps opt-in \(in the allow: list of the user-level config\); scope "app" returns com\.example\.shop's lines$/);
  const file = logs.file()!;
  await call(w, 'release_device', { session });
  assert.equal(logs.stopped(), 1);
  await assert.rejects(stat(path.dirname(file)), /ENOENT/, 'the log directory is deleted');
});

test('get_app_logs: every app\'s lines with the leave-app opt-in; a driver without log capture says so', async (t) => {
  const logs = fakeLogs(logLine(999, 'I', 'OtherApp', 'someone else'));
  const w = await world(t, {}, { userConfig: 'allow: [leave-app]\n', driver: logs.decorate });
  const session = await acquire(w);
  const { out } = await call<{ lines: string[]; app: string | null }>(w, 'get_app_logs', { session, scope: 'all', since: 'session' });
  assert.equal(out.app, SHOP_APP);
  assert.match(out.lines.join('\n'), /someone else/);
  await call(w, 'release_device', { session });

  const plain = await world(t);
  const s2 = await acquire(plain);
  const { out: off } = await call<{ lines: string[]; capture: string | null }>(plain, 'get_app_logs', { session: s2 });
  assert.match(off.capture ?? '', /cannot capture device logs/);
  assert.deepEqual(off.lines, []);
  await call(plain, 'act_on_device', { session: s2, action: { type: 'wait', seconds: 0.01 } });
});

// ---- save_as_test (appolo-q7y.2) ----

test('save_as_test: the session\'s steps become a compiling YAML test in the tests dir; masked values, paths and overwrites are guarded', async (t) => {
  const w = await world(t, { '.apollo/env/dev.yaml': DEV_ENV }, { env: { APP_PASSWORD: PASSWORD } });
  const session = await acquire(w);
  await refused(w, 'save_as_test', { session, name: 'x', file: 'x.yaml' }, /nothing recorded yet/);
  const { out: obs } = await call<Observed>(w, 'observe_device', { session, includeScreenshot: false });
  const el = obs.observation.elements;
  await call(w, 'act_on_device', { session, action: { type: 'input_text', text: EMAIL, target: { index: indexOf(el, 'Email') } } });
  await call(w, 'act_on_device', { session, action: { type: 'input_text', text: PASSWORD, target: { index: indexOf(el, 'Password') } } });
  // Refused (an index never listed): not recorded.
  await refused(w, 'act_on_device', { session, action: { type: 'tap', target: { index: 9999 } } }, /^invalid: .*not listed/);
  const { out: tapped } = await call<Acted>(w, 'act_on_device', { session, action: { type: 'tap', target: { index: indexOf(el, 'Log in') } } });
  assert.match(tapped.observation.elements, /Welcome/);
  await call(w, 'act_on_device', { session, action: { type: 'wait', seconds: 0.01 } });

  const { out: dry } = await call<{ file: string; written: boolean; yaml: string; warnings: string[]; recorded: string[] }>(
    w, 'save_as_test', { session, name: 'Sign in works', file: 'bugs/sign-in.yaml', assert: [{ visible: `Welcome, ${EMAIL}` }], tags: ['bug'], dryRun: true },
  );
  assert.equal(dry.written, false);
  assert.equal(dry.file, path.join('.apollo', 'tests', 'bugs', 'sign-in.yaml'));
  assert.equal(dry.recorded.length, 4);
  assert.match(dry.recorded[0]!, /^1\. Type "ada@example\.com" in the "Email" field$/);
  assert.match(dry.recorded[2]!, /^3\. Tap the "Log in" button$/);
  assert.doesNotMatch(dry.yaml, new RegExp(PASSWORD));
  assert.ok(dry.warnings.some((x) => /step 2: the typed text held a secret value/.test(x)), dry.warnings.join('\n'));
  await assert.rejects(stat(path.join(w.root, dry.file)), /ENOENT/, 'dryRun writes nothing');

  // assert takes every check of the test YAML's assert:, masked like the rest.
  const { out: checks } = await call<{ yaml: string; warnings: string[] }>(w, 'save_as_test', {
    session,
    name: 'Checks',
    file: 'bugs/checks.yaml',
    assert: [{ text_equals: { target: 'Greeting', value: `Welcome, ${EMAIL}` } }, { not_visible: 'Error' }, { checked: 'Remember me' }, { app_in_foreground: 'com.acme.shop' }, { unchecked: 'News' }, { enabled: 'Log in' }, { disabled: 'Pay' }],
    dryRun: true,
  });
  assert.match(checks.yaml, /- assert:\n\s+text_equals:\n\s+target: Greeting\n\s+value: Welcome, ada@example\.com/);
  assert.match(checks.yaml, /- assert:\n\s+not_visible: Error/);
  assert.match(checks.yaml, /- assert:\n\s+checked: Remember me/);
  assert.match(checks.yaml, /- assert:\n\s+app_in_foreground: com\.acme\.shop/);
  assert.match(checks.yaml, /- assert:\n\s+unchecked: News/);
  assert.match(checks.yaml, /- assert:\n\s+enabled: Log in/);
  assert.match(checks.yaml, /- assert:\n\s+disabled: Pay/);
  await refused(w, 'save_as_test', { session, name: 'x', file: 'bugs/x.yaml', assert: [{ visible: 'a', enabled: 'b' }] }, /Input validation error/);
  await refused(w, 'save_as_test', { session, name: 'x', file: 'bugs/x.yaml', visible: ['Welcome'] }, /Input validation error/);
  // The old argument names are gone (0.2): logs takes limit, not maxLines.
  await refused(w, 'get_app_logs', { session, maxLines: 5 }, /Input validation error/);

  const { out } = await call<{ file: string; written: boolean; yaml: string }>(
    w, 'save_as_test', { session, name: 'Sign in works', file: 'bugs/sign-in.yaml', steps: [1, 3], assert: [{ visible: `Welcome, ${EMAIL}` }] },
  );
  assert.equal(out.written, true);
  const written = await readFile(path.join(w.root, out.file), 'utf8');
  assert.equal(written, out.yaml);
  assert.match(written, /name: Sign in works/);
  assert.match(written, /- Type "ada@example.com" in the "Email" field\n {2}- Tap the "Log in" button\n {2}- assert:\n {6}visible: Welcome, ada@example.com/);
  const { out: listed } = await call<{ tests: { id: string; error?: string | null }[] }>(w, 'list_tests', {});
  assert.ok(listed.tests.some((x) => x.id === 'bugs/sign-in' && !x.error), JSON.stringify(listed));

  await refused(w, 'save_as_test', { session, name: 'again', file: 'bugs/sign-in.yaml' }, /exists; pass overwrite/);
  assert.equal(await readFile(path.join(w.root, out.file), 'utf8'), written);
  await call(w, 'save_as_test', { session, name: 'again', file: 'bugs/sign-in.yaml', overwrite: true });
  assert.match(await readFile(path.join(w.root, out.file), 'utf8'), /name: again/);
  for (const file of ['../escape.yaml', '/tmp/abs.yaml', 'a/../../b.yaml', 'not-yaml.txt', 'x#1.yaml']) {
    await refused(w, 'save_as_test', { session, name: 'x', file }, /relative \.yaml or \.yml path inside the tests directory/);
  }
  await refused(w, 'save_as_test', { session, name: 'x', file: 'y.yaml', steps: [42] }, /no recorded step 42/);
  await refused(w, 'save_as_test', { session, name: 'x', file: 'bugs/sign-in.yml' }, /same test id/);
  await refused(w, 'save_as_test', { session, name: 'x', file: 'bugs/sign-in.YAML' }, /same test id/);
  await refused(w, 'save_as_test', { session, name: 'x', file: '.hidden/a.yaml' }, /not where tests are listed/);
  await refused(w, 'save_as_test', { session, name: 'x', file: 'node_modules/p/a.yaml' }, /not where tests are listed/);
  await writeFile(path.join(w.root, '.apollo', 'tests', 'compose.yml'), 'services: {}\n');
  await refused(w, 'save_as_test', { session, name: 'x', file: 'compose.yml', overwrite: true }, /is not a test; overwrite replaces only a test/);
  // A literal `${` would be read as a placeholder: the step is left out, with a warning.
  const { out: o2 } = await call<Observed>(w, 'observe_device', { session, includeScreenshot: false });
  assert.match(o2.observation.elements, /Welcome/);
  // assertsHold judges as a run does: the whole text, on the latest observation, secrets masked.
  const { out: held } = await call<{ assertsHold?: boolean[] }>(w, 'save_as_test', {
    session, name: 'x', file: 'held.yaml', dryRun: true, assert: [{ not_visible: 'No such text' }, { visible: 'No such text' }, { visible: 'Welcom' }, { visible: `Welcome, ${EMAIL}` }],
  });
  assert.deepEqual(held.assertsHold, [true, false, false, true]);
  await call(w, 'act_on_device', { session, action: { type: 'deep_link', url: 'shop://x?u=${variables.base}' } }).catch(() => undefined);
  await call(w, 'act_on_device', { session, action: { type: 'press_key', key: '${params.k}' } }).catch(() => undefined);
  const { out: o3 } = await call<{ yaml: string; warnings: string[]; recorded: string[] }>(w, 'save_as_test', { session, name: 'x', file: 'z.yaml', dryRun: true });
  assert.doesNotMatch(o3.yaml, /\$\{/);
  assert.ok(o3.warnings.some((x) => /was left out: it holds a \$\{variables/.test(x)), o3.warnings.join('\n'));
  await call(w, 'release_device', { session });
});

test('save_as_test: device steps for network and biometrics, and a symlink out of the tests dir is refused', async (t) => {
  const w = await world(t, {}, { userConfig: 'allow: [biometrics, device-settings]\n' });
  const session = await acquire(w);
  await call(w, 'act_on_device', { session, action: { type: 'set_network', mode: 'offline' } }).catch(() => undefined);
  await call(w, 'act_on_device', { session, action: { type: 'back' } });
  const { out } = await call<{ yaml: string; recorded: string[] }>(w, 'save_as_test', { session, name: 'n', file: 'n.yaml', dryRun: true });
  assert.ok(out.recorded.length >= 1);
  assert.match(out.yaml, /- Go back/);
  await symlink(tmpdir(), path.join(w.root, '.apollo', 'tests', 'out'));
  await refused(w, 'save_as_test', { session, name: 'n', file: 'out/n.yaml' }, /symlink|inside/);
  await call(w, 'release_device', { session });
});

test('save_as_test: with tests: . the env, config and flows are not test paths', async (t) => {
  const w = await world(t, { 'apollo.config.yaml': 'paths:\n  tests: .\n  flows: flows\n', 'flows/open.yaml': 'name: open\nsteps:\n  - Launch the app\n' }, {});
  const session = await acquire(w);
  await call(w, 'act_on_device', { session, action: { type: 'back' } });
  for (const file of ['apollo.config.yaml', 'APOLLO.CONFIG.YAML', 'Flows/open.yaml', '.apollo/env/dev.yaml', '.github/workflows/ci.yml']) {
    await refused(w, 'save_as_test', { session, name: 'x', file, overwrite: true }, /not where tests are listed|relative \.yaml or \.yml path/);
  }
  const { out } = await call<{ file: string }>(w, 'save_as_test', { session, name: 'x', file: 'checks/back.yaml' });
  assert.equal(out.file, path.join('checks', 'back.yaml'));
  await call(w, 'release_device', { session });
});

// ---- get_ui_tree (appolo-q7y.3) ----

test('get_ui_tree: every node as an indented tree with ids and flags, secrets masked, no screenshot, limited', async (t) => {
  const w = await world(t, { '.apollo/env/dev.yaml': DEV_ENV }, { env: { APP_PASSWORD: PASSWORD } });
  const session = await acquire(w);
  const { out: obs } = await call<Observed>(w, 'observe_device', { session, includeScreenshot: false });
  // The secret typed into the (not secure) Email field is on screen.
  await call(w, 'act_on_device', { session, action: { type: 'input_text', text: PASSWORD, target: { index: indexOf(obs.observation.elements, 'Email') } } });
  const { out, result } = await call<{ tree: string; nodes: number; shown: number; foregroundApp: string }>(w, 'get_ui_tree', { session });
  assert.match(out.tree, /text_field "\*\*\*" hint="Email"/);
  assert.equal(images(result).length, 0);
  assert.equal(out.foregroundApp, SHOP_APP);
  assert.equal(out.shown, out.nodes);
  assert.match(out.tree, /\[\d+\] button "Log in" id="login" @\(60,900,960,140\) clickable pkg=com\.example\.shop/);
  assert.match(out.tree, /\n {4}\[\d+\] text_field hint="Password"/, 'children are indented under their parent');
  assert.doesNotMatch(out.tree, new RegExp(PASSWORD));
  const { out: few } = await call<{ tree: string; shown: number }>(w, 'get_ui_tree', { session, limit: 2 });
  assert.equal(few.shown, 2);
  assert.match(few.tree, /\n\(\d+ more nodes not shown: call get_ui_tree again with a higher limit \(this call: 2, at most 3000\)\)$/);
  await call(w, 'release_device', { session });
});

test('get_ui_tree: a checkable node shows checked or unchecked, other nodes neither', () => {
  const hierarchy = parseHierarchy(JSON.stringify([
    { uuid: 'a', class: 'android.widget.CheckBox', text: 'Remember me', is_checkable: true, is_checked: false, bounds: [0, 0, 10, 10] },
    { uuid: 'b', class: 'android.widget.Switch', text: 'Notifications', is_checkable: true, is_checked: true, bounds: [0, 10, 10, 20] },
    { uuid: 'c', class: 'android.widget.TextView', text: 'Title', is_checkable: false, bounds: [0, 20, 10, 30] },
  ]), 'android');
  const obs: Observation = { screenshot: new Uint8Array(), hierarchy, foregroundApp: SHOP_APP, takenAt: 0 };
  const lines = uiTreeText(obs, 10, (s) => s).text.split('\n');
  assert.match(lines[0]!, /"Remember me" .* unchecked/);
  assert.match(lines[1]!, /"Notifications" .* checked/);
  assert.doesNotMatch(lines[1]!, /unchecked/);
  assert.doesNotMatch(lines[2]!, /checked/);
});

// ---- network (appolo-q7y.4) ----


test('get_network_requests: a captureNetwork session lists the requests since the last act_on_device call, redacted; the proxy is reset at release; off without it', async (t) => {
  const server = http.createServer((req, res) => {
    res.writeHead(req.url?.startsWith('/missing') ? 404 : 200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  let proxyPort: number | undefined;
  const detaches: number[] = [];
  const fetchVia = (p: string): Promise<void> =>
    new Promise((resolve, reject) => {
      const u = new URL(base + p);
      const req = http.request({ host: '127.0.0.1', port: proxyPort, method: 'GET', path: u.href, headers: { host: u.host, authorization: 'Bearer abcdefghijkl-secret' } }, (res) => {
        res.resume();
        res.on('end', () => resolve());
      });
      req.on('error', reject);
      req.end();
    });
  const w = await world(t, {}, {
    driver: (app) => Object.assign(app, {
      attachProxy: async (o: { port: number }) => {
        proxyPort = o.port;
      },
      detachProxy: async () => {
        detaches.push(proxyPort ?? 0);
        proxyPort = undefined;
      },
    }),
    runs: { host: { networkCapture: { command: process.execPath, commandArgs: [FAKE_MITMDUMP], env: { ...process.env } } } },
  });
  const { out: acquired } = await call<{ session: string; networkCapture: boolean }>(w, 'acquire_device', { app: SHOP_APP, captureNetwork: true });
  const session = acquired.session;
  assert.equal(acquired.networkCapture, true);
  assert.ok(proxyPort, 'the device proxy points at the capture');
  await fetchVia('/before?token=s3cr3tvalue');
  await call(w, 'act_on_device', { session, action: { type: 'wait', seconds: 0.01 } });
  await fetchVia('/api/profile?access_token=s3cr3tvalue&q=1');
  await fetchVia('/missing');
  type Net = { capture: string | null; requests: { method: string; url: string; status: number }[]; matched: number; warnings: string[] };
  const { out } = await call<Net>(w, 'get_network_requests', { session });
  assert.equal(out.capture, null, out.warnings.join('; '));
  assert.deepEqual(out.requests.map((r) => [r.method, r.url.replace(base, ''), r.status]), [['GET', '/api/profile?access_token=***&q=1', 200], ['GET', '/missing', 404]]);
  assert.doesNotMatch(JSON.stringify(out), /s3cr3tvalue|abcdefghijkl/);
  assert.ok(proxyPort, 'the capture runs again after the call');
  await fetchVia('/after');
  const { out: all } = await call<Net>(w, 'get_network_requests', { session, since: 'session' });
  assert.deepEqual(all.requests.map((r) => new URL(r.url).pathname), ['/before', '/api/profile', '/missing', '/after']);
  assert.deepEqual(all.warnings, [], 'nothing was left out');
  // More requests than limit: the last ones, and warnings says how to get the earlier ones.
  const { out: last } = await call<Net>(w, 'get_network_requests', { session, since: 'session', limit: 1 });
  assert.deepEqual(last.requests.map((r) => new URL(r.url).pathname), ['/after']);
  assert.equal(last.matched, 4);
  assert.deepEqual(last.warnings, ['3 earlier matching requests not returned: raise limit (this call: 1, at most 1000), or narrow with match or failedOnly']);
  const { out: failed } = await call<Net>(w, 'get_network_requests', { session, since: 'session', failedOnly: true });
  assert.deepEqual(failed.requests.map((r) => r.status), [404]);
  // last_read: only what was logged after the previous network call (the two above read everything).
  const { out: none } = await call<Net>(w, 'get_network_requests', { session, since: 'last_read' });
  assert.deepEqual(none.requests, []);
  await fetchVia('/later');
  const { out: later } = await call<Net>(w, 'get_network_requests', { session, since: 'last_read' });
  assert.deepEqual(later.requests.map((r) => new URL(r.url).pathname), ['/later']);
  // An HTTPS connection passes through undecrypted: warnings says where to, as nothing lists it.
  const target = new URL(base).host;
  await new Promise<void>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxyPort, method: 'CONNECT', path: target });
    req.on('connect', (_res, socket) => {
      socket.destroy();
      resolve();
    });
    req.on('error', reject);
    req.end();
  });
  const { out: tls } = await call<Net>(w, 'get_network_requests', { session, since: 'last_read' });
  assert.deepEqual(tls.warnings, [`HTTPS is not captured: the app does not trust the capture's certificate, so these connections passed through untouched and their requests are not listed: ${target} (1 connection)`]);
  // Nor can it be waited for: refused at once, not timed out.
  for (const request of ['https://api.example.com/me', 'GET wss://api.example.com/live']) {
    await refused(w, 'wait_for_condition', { session, request, timeoutS: 1 }, /HTTPS is not captured on Android.*can never be seen/);
  }
  const before = detaches.length;
  await call(w, 'release_device', { session });
  assert.equal(detaches.length, before + 1, 'the proxy is reset at release');
  assert.equal(proxyPort, undefined);

  const s2 = await acquire(w);
  const { out: off } = await call<Net>(w, 'get_network_requests', { session: s2 });
  assert.match(off.capture ?? '', /^off: .*captureNetwork: true/);
  await call(w, 'release_device', { session: s2 });
});

test('get_network_requests: captureNetwork without mitmdump, or on iOS, is refused and gives the device back', async (t) => {
  const w = await world(t, {}, { runs: { host: { networkCapture: { command: '/nonexistent/mitmdump' } } } });
  await refused(w, 'acquire_device', { app: SHOP_APP, captureNetwork: true }, /captureNetwork: .*mitmdump/);
  assert.equal(w.releases.length, 1);
  await call(w, 'release_device', { session: await acquire(w) });
});

test('get_network_requests: when mitmdump dies, the next act_on_device resets the device proxy and get_network_requests says the capture stopped', async (t) => {
  let proxyPort: number | undefined;
  const w = await world(t, {}, {
    driver: (app) => Object.assign(app, {
      attachProxy: async (o: { port: number }) => {
        proxyPort = o.port;
      },
      detachProxy: async () => {
        proxyPort = undefined;
      },
    }),
    runs: { host: { networkCapture: { command: process.execPath, commandArgs: [FAKE_MITMDUMP], env: { ...process.env, FAKE_MITM_MODE: 'sigint-300' } } } },
  });
  const { out } = await call<{ session: string }>(w, 'acquire_device', { app: SHOP_APP, captureNetwork: true });
  // The warm-up's mitmdump also shut down after 300 ms; the session's segment does the same.
  await new Promise((r) => setTimeout(r, 600));
  await call(w, 'act_on_device', { session: out.session, action: { type: 'wait', seconds: 0.01 } });
  assert.equal(proxyPort, undefined, 'the device proxy was reset');
  const { out: net } = await call<{ capture: string | null; warnings: string[] }>(w, 'get_network_requests', { session: out.session });
  assert.match(net.capture ?? '', /^stopped/);
  assert.ok(net.warnings.some((p) => /mitmdump stopped on its own/.test(p)), net.warnings.join('; '));
  await call(w, 'release_device', { session: out.session });
});

// ---- install_app (appolo-q7y.5) ----

test('host-agent: install_app sends progress while the build installs, and none to a call that did not ask', async (t) => {
  const w = await world(t, { '.apollo/env/dev.yaml': APP_ENV, 'build/app.apk': 'apk' }, {
    host: { progressMs: 50 },
    driver: (app) => Object.assign(app, {
      installApp: async (_file: string, o: { expectedAppId?: string }) => {
        await delay(600);
        return { appId: o.expectedAppId! };
      },
    }),
  });
  const session = await acquire(w);
  const progress: { progress: number; message?: string }[] = [];
  // A client whose own limit is shorter than the install, and which starts it again at each notification.
  const result = await w.client.callTool(
    { name: 'install_app', arguments: { session, file: 'build/app.apk' } },
    { onprogress: (p) => { progress.push(p); }, timeout: 500, resetTimeoutOnProgress: true },
  );
  assert.equal(result.isError, undefined, result.isError ? text(result) : '');
  assert.ok(progress.every((p, i) => i === 0 || p.progress > progress[i - 1]!.progress), 'progress only grows');
  assert.ok(progress.some((p) => /^installing the app on emulator-5554 \(\d+ s\)$/.test(p.message ?? '')), progress[0]?.message);
  assert.ok(progress.some((p) => p.message?.startsWith('launching the app')));
  const seen = progress.length;
  await delay(150);
  assert.equal(progress.length, seen, 'none after the call returned');
  const notified: string[] = [];
  const transport = w.client.transport!;
  const receive = transport.onmessage!.bind(transport);
  transport.onmessage = (message, extra) => {
    if ('method' in message) notified.push(message.method);
    receive(message, extra);
  };
  await call(w, 'install_app', { session, file: 'build/app.apk' });
  assert.deepEqual(notified.filter((m) => m === 'notifications/progress'), []);
});

test('install_app: installs a workspace build or the env app_file as the session app, then launches it; paths and clearState are guarded', async (t) => {
  const installs: { file: string; expectedAppId: string | undefined }[] = [];
  const w = await world(t, { '.apollo/env/dev.yaml': `${APP_ENV}app_file:\n  android: ../../build/app.apk\n`, 'build/app.apk': 'apk', 'build/other.apk': 'apk' }, {
    driver: (app) => Object.assign(app, {
      installApp: async (file: string, o: { expectedAppId?: string }) => {
        installs.push({ file, expectedAppId: o.expectedAppId });
        if (file.endsWith('other.apk')) throw new Error(`app id com.example.other is not the expected ${o.expectedAppId}`);
        return { appId: o.expectedAppId!, version: '1.2.3', build: '45' };
      },
    }),
  });
  const session = await acquire(w);
  type Installed = { appId: string; version: string | null; file: string; launched: boolean; observation: { foregroundApp: string } };
  const { out } = await call<Installed>(w, 'install_app', { session, file: 'build/app.apk' });
  assert.deepEqual([out.appId, out.version, out.file, out.launched], [SHOP_APP, '1.2.3 (45)', path.join('build', 'app.apk'), true]);
  assert.deepEqual(installs.at(-1), { file: path.join(w.root, 'build', 'app.apk'), expectedAppId: SHOP_APP });
  assert.equal(out.observation.foregroundApp, SHOP_APP);
  const { out: fromEnv } = await call<Installed>(w, 'install_app', { session, launch: false });
  assert.equal(fromEnv.launched, false);
  assert.equal(installs.at(-1)!.file, path.join(w.root, 'build', 'app.apk'));
  const other = await w.client.callTool({ name: 'install_app', arguments: { session, file: 'build/other.apk' } });
  assert.equal(other.isError, true);
  assert.match(text(other), /not the expected com\.example\.shop/);
  await refused(w, 'install_app', { session, file: '../outside.apk' }, /must stay inside/);
  await refused(w, 'install_app', { session, file: 'build/app.apk', clearState: true }, /^not_allowed: refused by policy: clearState wipes the app's data, which needs the clear-state opt-in \(in the allow: list of the user-level config\); nothing was installed: leave clearState out to install over the app's data$/);
  await refused(w, 'install_app', { session, file: 'build/missing.apk' }, /does not exist/);
  await call(w, 'release_device', { session });

  const any = await world(t, { 'build/app.apk': 'apk' }, { userConfig: 'allow: [other-apps]\n', driver: (app) => Object.assign(app, { installApp: async () => ({ appId: OTHER_APP }) }) });
  const s2 = await acquire(any, { app: OTHER_APP });
  await refused(any, 'install_app', { session: s2, file: 'build/app.apk' }, /only an app a workspace env names/);
  await call(any, 'release_device', { session: s2 });
});

test('host-agent: acquire_device waits as long as a driver of the device may take to start: an iOS simulator\'s launch and a raised readiness budget are added', async (t) => {
  const devices: DeviceInfo[] = [
    { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14', state: 'ready' },
    { id: 'sim-1', platform: 'ios', kind: 'simulator', name: 'iPhone 16', osVersion: '18.2', state: 'ready' },
    { id: 'phone-1', platform: 'ios', kind: 'physical', name: 'iPhone', osVersion: '18.2', state: 'ready' },
  ];
  const files = { '.apollo/env/dev.yaml': 'app:\n  android: com.example.shop\n  ios: com.example.shop\n' };
  // Every limit anything sets: the wait's own is set before the pool leases, the driver's once it holds a device.
  const limits: number[] = [];
  let waited = 0;
  const beforeLease = async (): Promise<void> => { waited = Math.max(...limits); };
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => (limits.push(ms), timeout(ms)));
  const acquiring = async (w: Awaited<ReturnType<typeof world>>, device: 'emulator-5554' | 'sim-1' | 'phone-1'): Promise<number> => {
    limits.length = 0;
    const session = await acquire(w, { app: SHOP_APP, device });
    const longest = Math.max(...limits);
    await call(w, 'release_device', { session });
    assert.equal(waited, 180_000, `${device} is waited for no longer than this`);
    return longest;
  };
  const byDefault = await world(t, files, { devices, beforeLease, env: { PATH: process.env.PATH ?? '' } });
  assert.equal(await acquiring(byDefault, 'emulator-5554'), 180_000);
  // 180 s and the 300 s the simulator driver waits for simctl to launch its runner.
  assert.equal(await acquiring(byDefault, 'sim-1'), 480_000);
  assert.equal(await acquiring(byDefault, 'phone-1'), 180_000, 'a real iPhone launches no simulator runner');
  const slow = await world(t, files, { devices, beforeLease, env: { PATH: process.env.PATH ?? '', APOLLO_READINESS_TIMEOUT_MS: '400000' } });
  assert.equal(await acquiring(slow, 'emulator-5554'), 520_000);
  assert.equal(await acquiring(slow, 'sim-1'), 920_000);
  // A budget no timer can hold is cut to the longest one can, not turned into an immediate refusal.
  const endless = await world(t, files, { devices, beforeLease, env: { PATH: process.env.PATH ?? '', APOLLO_READINESS_TIMEOUT_MS: '99999999999' } });
  assert.equal(await acquiring(endless, 'sim-1'), 2_147_483_647);
});

test('host-agent: the limit on a driver\'s start begins when the device is held, not when the wait for it began', async (t) => {
  const slowly = (ms: number) => (signal?: AbortSignal): Promise<void> => delay(ms, undefined, { signal });
  // The wait and the start each fit their limit; together they are longer than either.
  const limits = { acquireTimeoutMs: 1_000, startTimeoutMs: 1_000 };
  const fits = await world(t, {}, { host: limits, beforeLease: slowly(700), beforeStart: slowly(700) });
  await call(fits, 'release_device', { session: await acquire(fits) });
  const locked = await world(t, {}, { host: limits, beforeLease: slowly(30_000) });
  await refused(locked, 'acquire_device', { app: SHOP_APP }, /no device was leased within 1 s/);
  const stuck = await world(t, {}, { host: limits, beforeStart: slowly(30_000) });
  await refused(stuck, 'acquire_device', { app: SHOP_APP }, /the driver of emulator-5554 did not start within 1 s/);
});

test('host-agent: acquire_device sends progress while it waits for a device and while its driver starts', async (t) => {
  const w = await world(t, {}, { host: { progressMs: 50 }, beforeLease: () => delay(600), beforeStart: () => delay(600) });
  const progress: { progress: number; message?: string }[] = [];
  // A client whose own limit is shorter than the start, and which starts it again at each notification.
  const result = await w.client.callTool(
    { name: 'acquire_device', arguments: { platform: 'android', app: SHOP_APP } },
    { onprogress: (p) => { progress.push(p); }, timeout: 500, resetTimeoutOnProgress: true },
  );
  assert.equal(result.isError, undefined, result.isError ? text(result) : '');
  assert.ok(progress.every((p, i) => i === 0 || p.progress > progress[i - 1]!.progress), 'progress only grows');
  assert.ok(progress.some((p) => /waiting for a device \(\d+ s\)/.test(p.message ?? '')), progress[0]?.message);
  // The seconds are the step's own: the start has only just begun, however long the wait was.
  assert.equal(progress.find((p) => p.message?.startsWith('starting'))?.message, 'starting the driver of emulator-5554 (0 s)');
  const seen = progress.length;
  await delay(150);
  assert.equal(progress.length, seen, 'none after the call returned');
});

test('host-agent: acquire_device sends no progress to a call that did not ask for it', async (t) => {
  const w = await world(t, {}, { host: { progressMs: 20 }, beforeStart: () => delay(100) });
  const notified: string[] = [];
  const transport = w.client.transport!;
  const receive = transport.onmessage!.bind(transport);
  transport.onmessage = (message, extra) => {
    if ('method' in message) notified.push(message.method);
    receive(message, extra);
  };
  await call(w, 'release_device', { session: await acquire(w) });
  assert.deepEqual(notified.filter((m) => m === 'notifications/progress'), []);
  // The same observer sees them when the call asks.
  await w.client.callTool({ name: 'acquire_device', arguments: { app: SHOP_APP } }, { onprogress: () => undefined });
  assert.ok(notified.includes('notifications/progress'));
});

test('host-agent: a driver that takes 230 s to start is leased on an iOS simulator, and refused on a device with no runner launch', async (t) => {
  const devices: DeviceInfo[] = [
    { id: 'sim-1', platform: 'ios', kind: 'simulator', name: 'iPhone 16', osVersion: '18.2', state: 'ready' },
    { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14', state: 'ready' },
  ];
  const files = { '.apollo/env/dev.yaml': 'app:\n  android: com.example.shop\n  ios: com.example.shop\n' };
  // A thousand times faster: the acquire's own limit and the start both count in milliseconds.
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => timeout(ms >= 180_000 ? ms / 1000 : ms));
  const start = (signal?: AbortSignal): Promise<void> => delay(230, undefined, { signal });
  const w = await world(t, files, { devices, env: { PATH: process.env.PATH ?? '' }, beforeStart: start });
  const session = await acquire(w, { app: SHOP_APP, device: 'sim-1' });
  await call(w, 'release_device', { session });
  await refused(w, 'acquire_device', { app: SHOP_APP, device: 'emulator-5554' }, /the driver of emulator-5554 did not start within 180 s/);
});

test('host-agent: a device behind an adb server on another computer is not listed as ready, and a reachable one is preferred', async (t) => {
  const far = { id: 'emulator-5554', platform: 'android' as const, kind: 'emulator' as const, name: 'Pixel', osVersion: '14', state: 'ready' as const, remoteAdbHost: '10.0.0.2' };
  const near = { id: 'SIM-1', platform: 'ios' as const, kind: 'simulator' as const, name: 'iPhone', osVersion: '18', state: 'ready' as const };
  const w = await world(t, { '.apollo/env/dev.yaml': 'app:\n  android: com.example.shop\n  ios: com.example.shop\n' }, { devices: [far, near] });
  const listed = await call<{ devices: { id: string; state: string; stateReason: string | null }[] }>(w, 'list_devices', {});
  assert.deepEqual(listed.out.devices.map((d) => [d.id, d.state]), [['emulator-5554', 'needs_action'], ['SIM-1', 'ready']]);
  assert.match(listed.out.devices[0]!.stateReason ?? '', /another computer \(10\.0\.0\.2\).*cannot drive.*`adb forward`.*localhost/s);
  assert.equal(listed.out.devices[1]!.stateReason, null);
  const picked = await call<{ device: { id: string } }>(w, 'acquire_device', {});
  assert.equal(picked.out.device.id, 'SIM-1');
});

test('host-agent: list_devices does not call a device of a tunneled adb server ready', async (t) => {
  const w = await world(t, {}, { tunneled: true });
  const listed = await call<{ devices: { state: string; stateReason: string | null }[] }>(w, 'list_devices', {});
  assert.deepEqual(listed.out.devices.map((d) => d.state), ['needs_action']);
  assert.match(listed.out.devices[0]!.stateReason ?? '', /tunnel.*cannot drive.*Run apollo-run there/s);
});

const REMOTE: DeviceInfo = { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14', state: 'ready', remoteAdbHost: '192.0.2.2' };

test('host-agent: acquire_device waits for a booting device rather than take a remote server\'s ready one, as a run does', async (t) => {
  const near: DeviceInfo = { id: 'emulator-5556', platform: 'android', kind: 'emulator', name: 'Pixel 2', osVersion: '14', state: 'booting' };
  // The pool waits for it to boot; here it has once the pool looks.
  const w = await world(t, {}, { devices: [REMOTE, near], beforeLease: async () => { near.state = 'ready'; } });
  const got = await call<{ device: { id: string } }>(w, 'acquire_device', { app: SHOP_APP });
  assert.equal(got.out.device.id, 'emulator-5556');
});

test('host-agent: a remote server\'s device is no free one while a run uses a nearer one', async (t) => {
  const near: DeviceInfo = { id: 'emulator-5556', platform: 'android', kind: 'emulator', name: 'Pixel 2', osVersion: '14', state: 'ready' };
  const w = await world(t, { '.apollo/tests/a.yaml': 'name: A\nsteps:\n  - Tap Next\n' }, { devices: [REMOTE, near], scripts: { a: ['hang'] } });
  const { out: run } = await call<{ runId: string }>(w, 'run_tests', { tests: ['a.yaml'] });
  await until('the run to lease its device', () => w.drivers.length === 1);
  assert.equal(w.drivers[0]!.device.id, 'emulator-5556');
  await refused(w, 'acquire_device', { app: SHOP_APP }, /^busy: device emulator-5556 is in use by a run of this server/);
  // Named, it is still tried.
  const { out } = await call<{ device: { id: string } }>(w, 'acquire_device', { app: SHOP_APP, device: 'emulator-5554' });
  assert.equal(out.device.id, 'emulator-5554');
  await call(w, 'stop_run', { runId: run.runId });
  await call(w, 'get_run', { runId: run.runId, waitS: 10 });
});

test('host-agent: the busy refusal does not call a remote server\'s free device busy', async (t) => {
  const near = (id: string): DeviceInfo => ({ id, platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14', state: 'ready' });
  const files = { '.apollo/tests/a.yaml': 'name: A\nsteps:\n  - Tap Next\n', '.apollo/tests/b.yaml': 'name: B\nsteps:\n  - Tap Next\n' };
  const w = await world(t, files, { devices: [REMOTE, near('emulator-5556'), near('emulator-5558')], scripts: { a: ['hang'], b: ['hang'] } });
  const { out: run } = await call<{ runId: string }>(w, 'run_tests', { tests: ['a.yaml', 'b.yaml'], shards: 2 });
  await until('the run to lease both nearer devices', () => w.drivers.length === 2);
  await refused(w, 'acquire_device', { app: SHOP_APP }, /^busy: every usable matching device not behind a remote adb server \(emulator-5556, emulator-5558\) is in use/);
  await call(w, 'stop_run', { runId: run.runId });
  await call(w, 'get_run', { runId: run.runId, waitS: 10 });
});

test('host-agent: a run is refused when only a remote server\'s device is left beside the held one, as it would wait for that one', async (t) => {
  const sim: DeviceInfo = { id: 'sim-1', platform: 'ios', kind: 'simulator', name: 'iPhone 16', osVersion: '18.2', state: 'ready' };
  const files = { '.apollo/env/dev.yaml': 'app:\n  android: com.example.shop\n  ios: com.example.shop\n', '.apollo/tests/a.yaml': 'name: A\nsteps:\n  - Tap Next\n' };
  const w = await world(t, files, { devices: [REMOTE, sim] });
  const session = await acquire(w, { app: SHOP_APP, platform: 'ios' });
  await refused(w, 'run_tests', { tests: ['a.yaml'] }, new RegExp(`the only device not behind a remote adb server, sim-1, is held by host session ${session} .*release_device`));
  assert.equal(w.drivers.length, 1, 'no run leased a device');
});

test('host-agent: acquire_device still tries a device behind a server that counts as remote, as its name may reach this computer', async (t) => {
  const far = { id: 'emulator-5554', platform: 'android' as const, kind: 'emulator' as const, name: 'Pixel', osVersion: '14', state: 'ready' as const, remoteAdbHost: 'my-mac.local' };
  const w = await world(t, {}, { devices: [far] });
  for (const args of [{}, { device: 'emulator-5554' }]) {
    const got = await call<{ session: string; device: { id: string } }>(w, 'acquire_device', args);
    assert.equal(got.out.device.id, 'emulator-5554');
    // Its session drives it, so it was reached: not called undrivable meanwhile.
    const listed = await call<{ devices: { state: string; stateReason: string | null; inUse: string | null }[] }>(w, 'list_devices', {});
    assert.deepEqual(listed.out.devices.map((d) => [d.state, d.stateReason, d.inUse]), [['ready', null, 'host']]);
    await call(w, 'release_device', { session: got.out.session });
  }
});
