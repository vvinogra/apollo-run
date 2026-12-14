// Host-agent tools end to end through an in-process MCP client: a temp workspace, a fake device pool
// leasing FakeApp drivers, and no model at all (no provider key, no models config): observe and act
// must work without one. Runs share the pool, with a scripted fake model only where a run is needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FakeApp, fakeLlm, loginApp, SHOP_APP, type FakeAppSpec, type FakeStep } from '@appolo/agent/testing';
import type { DeviceFilter, DeviceInfo, Driver, Observation, UiNode } from '@appolo/devices';
import { findWorkspace } from '@appolo/spec';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { checkSystemBars, hideText, HIDDEN_TEXT, HostRefusal, HostSessions, intoSafeArea, looksLikeUrlBar, systemBars, type HostCallContext } from './host.js';
import { InflightCalls } from './registry.js';
import { DEFAULT_HOST_ALLOW, DEFAULT_RUN_LIMITS } from './run-config.js';
import { SECRET_MARKS_FILE } from './secret-marks.js';
import type { McpPool, RunServiceOptions } from './runs.js';
import { createServer } from './server.js';

const EMAIL = 'ada@example.com';
const PASSWORD = 'hunter2-very-secret';
const OTHER_APP = 'com.example.other';

interface World {
  root: string;
  home: string;
  client: Client;
  shutdown: AbortController;
  inflight: InflightCalls;
  stderr: string[];
  /** Every driver the pool created, in order. */
  drivers: FakeApp[];
  /** Releases, in order, with their options; `releaseAll` adds `'all'`. */
  releases: (FakeApp | 'all')[];
  resets: FakeApp[];
  devices: DeviceInfo[];
  /** Android app locks the drivers were given (`setLockedPackage`), in order. */
  locks: { appId: string | undefined; schemes: string[] }[];
}

interface WorldOptions {
  env?: Record<string, string>;
  /** The user-level config file's text. */
  userConfig?: string;
  host?: RunServiceOptions['host'];
  /** Planner scripts of runs, per test id. */
  scripts?: Record<string, FakeStep[]>;
  devices?: DeviceInfo[];
  /** No env file (by default the workspace has `.appolo/env/dev.yaml` naming the shop app). */
  noEnv?: boolean;
  /** Write the user config inside the workspace (a checkout's HOME): its mcp: section is not trusted. */
  userConfigInWorkspace?: boolean;
  /** Awaited by the pool's acquire before it leases (a slow device). */
  beforeLease?: () => Promise<void>;
  /** The fake app each leased driver runs (default: loginApp). */
  app?: () => FakeAppSpec;
}

const DEV_ENV = 'app:\n  android: com.example.shop\nsecrets:\n  password: ${APP_PASSWORD}\n  unset: ${NOT_SET_HERE}\n';
/** The default env: the shop app only. */
const APP_ENV = 'app:\n  android: com.example.shop\n';

async function world(t: { after(fn: () => Promise<void>): void }, files: Record<string, string> = {}, opts: WorldOptions = {}): Promise<World> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'appolo-mcp-host-')));
  const root = path.join(dir, 'proj');
  const home = path.join(dir, 'home');
  await mkdir(path.join(root, '.appolo', 'tests'), { recursive: true });
  await mkdir(home, { recursive: true });
  for (const [rel, body] of Object.entries({ ...(opts.noEnv ? {} : { '.appolo/env/dev.yaml': APP_ENV }), ...files })) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), body);
  }
  const userConfigPath = opts.userConfigInWorkspace ? path.join(root, 'config.yaml') : path.join(home, 'config.yaml');
  if (opts.userConfig !== undefined) await writeFile(userConfigPath, opts.userConfig);
  const stderr: string[] = [];
  const shutdown = new AbortController();
  const inflight = new InflightCalls();
  const devices = opts.devices ?? [{ id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14', state: 'ready' }];
  const w: World = { root, home, client: undefined as unknown as Client, shutdown, inflight, stderr, drivers: [], releases: [], resets: [], devices, locks: [] };
  const leases = new Map<string, FakeApp>();
  const matches = (d: DeviceInfo, f: DeviceFilter): boolean => (!f.platform || d.platform === f.platform) && (!f.id || d.id === f.id);
  const pool: McpPool = {
    list: async () => devices,
    leased: () => [...leases.keys()],
    acquire: async (filter) => {
      await opts.beforeLease?.();
      const device = devices.find((d) => matches(d, filter) && !leases.has(d.id) && (d.state ?? 'ready') === 'ready');
      if (!device) throw new Error(`no free device for ${JSON.stringify(filter)}`);
      const app = new FakeApp(opts.app?.() ?? loginApp({ email: EMAIL, password: PASSWORD }));
      const setLockedPackage = (appId: string | undefined, o?: { allowedSchemes?: readonly string[] }): void => {
        w.locks.push({ appId, schemes: [...(o?.allowedSchemes ?? [])] });
      };
      Object.assign(app, { device: { ...device }, setLockedPackage });
      leases.set(device.id, app);
      w.drivers.push(app);
      return app;
    },
    release: async (driver: Driver, options) => {
      const app = driver as FakeApp;
      for (const [id, d] of leases) if (d === app) leases.delete(id);
      w.releases.push(app);
      if (options?.reset) w.resets.push(app);
    },
    releaseAll: async () => {
      w.releases.push('all');
    },
  };
  const server = createServer(
    { cwd: root, home, env: opts.env ?? {}, stderr: { write: (s: string) => stderr.push(s) }, shutdown: shutdown.signal, inflight },
    {
      runs: {
        createPool: () => pool,
        llm: (_config, meter, compiled) => fakeLlm({ planner: [...(opts.scripts?.[compiled.id] ?? [])] }, { meter }).llm,
        testOptions: { graceMs: 50 },
        userConfigPath,
        ...(opts.host ? { host: opts.host } : {}),
      },
    },
  );
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'appolo-mcp-host-test', version: '0.0.0' });
  await client.connect(clientSide);
  w.client = client;
  t.after(async () => {
    shutdown.abort(new Error('test over'));
    await inflight.settled();
    await client.close();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });
  return w;
}

type CallResult = Awaited<ReturnType<Client['callTool']>>;

function text(result: CallResult): string {
  const first = result.content[0];
  assert.ok(first && first.type === 'text', 'first content block is text');
  return first.text;
}

async function call<T = Record<string, unknown>>(w: World, name: string, args: Record<string, unknown>): Promise<{ out: T; result: CallResult }> {
  const result = await w.client.callTool({ name, arguments: args });
  assert.equal(result.isError, undefined, `${name} failed: ${result.isError ? text(result) : ''}`);
  return { out: result.structuredContent as T, result };
}

async function refused(w: World, name: string, args: Record<string, unknown>, pattern: RegExp): Promise<void> {
  const result = await w.client.callTool({ name, arguments: args });
  assert.equal(result.isError, true, `${name} should be refused: ${text(result)}`);
  assert.match(text(result), pattern);
}

async function until(what: string, check: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

interface Observed {
  session: string;
  observation: {
    seq: number;
    foregroundApp: string;
    screen: { width: number; height: number } | null;
    elements: string;
    listed: number;
    omitted: number;
    leftApp: string | null;
  };
  screenshot: { sent: boolean; mimeType: string | null; bytes: number; note: string | null } | null;
}
interface Acted extends Observed {
  action: string;
  performed: string[];
  error: string | null;
}

/** The [index] of the element list line that contains `needle`. */
function indexOf(elements: string, needle: string): number {
  const line = elements.split('\n').find((l) => l.includes(needle));
  assert.ok(line, `no element with ${needle} in:\n${elements}`);
  return Number(/^\[(\d+)\]/.exec(line)![1]);
}

const images = (result: CallResult) => result.content.filter((c) => c.type === 'image');

async function acquire(w: World, args: Record<string, unknown> = { app: SHOP_APP }): Promise<string> {
  const { out } = await call<{ session: string }>(w, 'acquire_device', args);
  return out.session;
}

test('host-agent: with no provider key or models config, acquire, observe and act drive the device', async (t) => {
  const w = await world(t, {}, { env: { PATH: process.env.PATH ?? '' } });
  const { tools } = await w.client.listTools();
  const hints = Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations]));
  assert.equal(hints.observe!.readOnlyHint, true);
  assert.equal(hints.list_devices!.readOnlyHint, true);
  assert.equal(hints.act!.destructiveHint, true);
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

  const observed = await call<Observed>(w, 'observe', { session });
  assert.equal(observed.out.observation.seq, 1);
  assert.equal(observed.out.observation.foregroundApp, SHOP_APP);
  assert.equal(observed.out.observation.leftApp, null);
  assert.deepEqual(observed.out.observation.screen, { width: 1080, height: 2400 });
  assert.match(observed.out.observation.elements, /"Sign in to Shop"/);
  assert.match(observed.out.observation.elements, /hint="Email"/);
  assert.deepEqual(observed.out.screenshot, { sent: true, mimeType: 'image/png', bytes: w.drivers[0]!.snapshot().screenshot.byteLength, note: null });
  assert.equal(images(observed.result).length, 1, 'the screenshot is an image block');

  const email = indexOf(observed.out.observation.elements, 'hint="Email"');
  const typed = await call<Acted>(w, 'act', { session, action: { type: 'input_text', text: EMAIL, target: { index: email } } });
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
  const tapped = await call<Acted>(w, 'act', { session, action: { type: 'tap', target: point }, includeScreenshot: true });
  assert.equal(w.drivers[0]!.focused, 'password');
  assert.equal(tapped.out.screenshot?.sent, true);
  assert.equal(images(tapped.result).length, 1);
  const swiped = await call<Acted>(w, 'act', { session, action: { type: 'swipe', direction: 'up' } });
  assert.match(swiped.out.performed[0]!, /^swipe from=/);
  const waited = await call<Acted>(w, 'act', { session, action: { type: 'wait', seconds: 0.01 } });
  assert.deepEqual(waited.out.performed, ['wait ms=10']);
  await call(w, 'act', { session, action: { type: 'back' } });
  assert.deepEqual(w.drivers[0]!.performed.map((a) => a.type), ['tap', 'input_text', 'tap', 'swipe', 'back']);

  const released = await call<{ deviceId: string | null; alreadyEnded: string | null }>(w, 'release_device', { session });
  assert.deepEqual(released.out, { session, deviceId: 'emulator-5554', alreadyEnded: null });
  assert.deepEqual(w.releases, [w.drivers[0]]);
  const twice = await call<{ deviceId: string | null; alreadyEnded: string | null }>(w, 'release_device', { session });
  assert.deepEqual(twice.out, { session, deviceId: null, alreadyEnded: 'released by release_device' });
  await refused(w, 'observe', { session }, /has ended \(released by release_device\)/);
});

test('host-agent: an index must be listed in the last observation and still be on the screen', async (t) => {
  const w = await world(t);
  const session = await acquire(w);
  await refused(w, 'act', { session, action: { type: 'tap', target: { index: 1 } } }, /no observation yet: call observe/);
  const observed = await call<Observed>(w, 'observe', { session, includeScreenshot: false });
  assert.equal(observed.out.screenshot, null);
  await refused(w, 'act', { session, action: { type: 'tap', target: { index: 999 } } }, /element \[999\] is not listed in the last observation \(#1\)/);

  // The screen changes behind the host's back: the Log in button of observation #1 is gone.
  const login = indexOf(observed.out.observation.elements, '"Log in"');
  w.drivers[0]!.goTo('home');
  await refused(w, 'act', { session, action: { type: 'tap', target: { index: login } } }, /"Log in".* is no longer on the screen as observation #1 showed it.*nothing was done: observe again/);
  assert.deepEqual(w.drivers[0]!.performed, [], 'a stale index is never tapped');

  // After a fresh observation its indices are the ones that count.
  const fresh = await call<Observed>(w, 'observe', { session, includeScreenshot: false });
  assert.equal(fresh.out.observation.seq, 2);
  const shop = indexOf(fresh.out.observation.elements, '"Start shopping"');
  const acted = await call<Acted>(w, 'act', { session, action: { type: 'tap', target: { index: shop } } });
  assert.equal(acted.out.error, null);
  assert.equal(w.drivers[0]!.performed.length, 1);
  await refused(w, 'act', { session, action: { type: 'tap', target: { x: 5000, y: 10 } } }, /point \(5000, 10\) is outside the 1080x2400 screen/);
  await refused(w, 'act', { session, action: { type: 'tap', target: { index: shop }, extra: 1 } }, /extra|Unrecognized|unrecognized/i);
});

test('host-agent: the planner\'s policy refuses other apps, clearState, leaving the app, device settings and biometrics unless the user allows them', async (t) => {
  const w = await world(t);
  const session = await acquire(w);
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ type: 'launch_app', appId: OTHER_APP }, /launch_app on "com\.example\.other" is not allowed: only com\.example\.shop/],
    [{ type: 'launch_app', appId: SHOP_APP, clearState: true }, /launch_app with clearState is not allowed/],
    [{ type: 'home' }, /home is not allowed: leaving the app/],
    [{ type: 'set_location', lat: 1, lon: 2 }, /set_location is not allowed: device settings/],
    [{ type: 'biometric', result: 'match' }, /biometric is not allowed/],
    [{ type: 'deep_link', url: 'shop://cart' }, /deep_link is not allowed/],
    [{ type: 'set_permissions', appId: SHOP_APP, permissions: [{ permission: 'camera', state: 'grant' }] }, /set_permissions is not allowed/],
  ];
  for (const [action, pattern] of cases) {
    await refused(w, 'act', { session, action }, new RegExp(`refused by policy: ${pattern.source}.*mcp\\.allow`));
  }
  assert.deepEqual(w.drivers[0]!.performed, [], 'nothing refused reached the device');
  const launched = await call<Acted>(w, 'act', { session, action: { type: 'launch_app', appId: SHOP_APP } });
  assert.deepEqual(launched.out.performed, [`launch_app appId="${SHOP_APP}"`]);
  // No opt-in from tool input: unknown keys are an input error.
  await refused(w, 'acquire_device', { app: SHOP_APP, allow: { clear_state: true } }, /allow|Unrecognized|unrecognized/i);
  await call(w, 'release_device', { session });
  const { out: byDefault } = await call<{ appIds: string[] }>(w, 'acquire_device', {});
  assert.deepEqual(byDefault.appIds, [SHOP_APP], 'without app: the env\'s app');

  // Without an env naming an app no session starts (it would have no app to stay in), and no app may be named.
  const bareWorld = await world(t, {}, { noEnv: true });
  await refused(bareWorld, 'acquire_device', { app: SHOP_APP }, /app "com\.example\.shop" is not the app of any env of this workspace \(no env names an app\)/);
  await refused(bareWorld, 'acquire_device', {}, /needs the app the session is for, and no env of this workspace was loaded.*mcp\.allow\.other_apps or mcp\.allow\.leave_app/);
  assert.equal(bareWorld.drivers.length, 0, 'nothing was leased');
  // The user's opt-in allows a session without an app: nothing may be launched.
  const optedWorld = await world(t, {}, { noEnv: true, userConfig: 'mcp:\n  allow:\n    leave_app: true\n' });
  const { out: appless } = await call<{ session: string; appIds: string[]; next: string }>(optedWorld, 'acquire_device', {});
  assert.deepEqual(appless.appIds, []);
  assert.match(appless.next, /No app id/);
  await refused(optedWorld, 'act', { session: appless.session, action: { type: 'launch_app', appId: SHOP_APP } }, /only no apps/);
});

test('host-agent: the user config\'s mcp.allow grants opt-ins', async (t) => {
  const w = await world(t, {}, { userConfig: 'mcp:\n  allow:\n    clear_state: true\n    biometrics: true\n' });
  const { out } = await call<{ session: string; allowed: Record<string, boolean> }>(w, 'acquire_device', { app: SHOP_APP });
  assert.deepEqual(out.allowed, { deepLinks: false, setPermissions: false, clearState: true, leaveApp: false, deviceSettings: false, biometrics: true, otherApps: false });
  await call(w, 'act', { session: out.session, action: { type: 'launch_app', appId: SHOP_APP, clearState: true } });
  await call(w, 'act', { session: out.session, action: { type: 'biometric', result: 'match' } });
  await refused(w, 'act', { session: out.session, action: { type: 'home' } }, /home is not allowed/);
  assert.deepEqual(w.drivers[0]!.performed.map((a) => a.type), ['launch_app', 'biometric']);
});

test('host-agent: an invalid mcp.allow is an error, not a silent default', async (t) => {
  const w = await world(t, {}, { userConfig: 'mcp:\n  allow:\n    everything: true\n' });
  await refused(w, 'acquire_device', { app: SHOP_APP }, /invalid mcp: section/);
  assert.equal(w.drivers.length, 0, 'no device leased');
});

test('host-agent: ${secrets.x} is typed from the env vault, masked everywhere, and screenshots stop', async (t) => {
  const w = await world(t, { '.appolo/env/dev.yaml': DEV_ENV }, { env: { APP_PASSWORD: PASSWORD } });
  const { out } = await call<{ session: string; env: string; secrets: string[]; appIds: string[] }>(w, 'acquire_device', {});
  const session = out.session;
  assert.equal(out.env, 'dev');
  assert.deepEqual(out.secrets, ['password'], 'names only, and only those set');
  assert.deepEqual(out.appIds, [SHOP_APP], 'the env\'s app for the device\'s platform');

  // A value on screen is masked in the element list, and that screenshot is withheld.
  w.drivers[0]!.fields.email = PASSWORD;
  const shown = await call<Observed>(w, 'observe', { session });
  assert.match(shown.out.observation.elements, /"\$\{secrets\.password\}"/);
  assert.ok(!JSON.stringify(shown.result).includes(PASSWORD));
  assert.equal(shown.out.screenshot?.sent, false);
  assert.match(shown.out.screenshot?.note ?? '', /shows a secret value/);
  assert.equal(images(shown.result).length, 0);
  w.drivers[0]!.fields.email = '';

  const observed = await call<Observed>(w, 'observe', { session });
  assert.equal(observed.out.screenshot?.sent, true, 'nothing secret on screen yet');
  const password = indexOf(observed.out.observation.elements, 'hint="Password"');
  const typed = await call<Acted>(w, 'act', { session, action: { type: 'input_text', text: '${secrets.password}', target: { index: password } }, includeScreenshot: true });
  assert.equal(w.drivers[0]!.fields.password, PASSWORD, 'the device got the value');
  assert.equal(typed.out.performed[1], 'input_text text="${secrets.password}"', 'the result keeps the placeholder');
  assert.equal(typed.out.screenshot?.sent, false);
  assert.match(typed.out.screenshot?.note ?? '', /a secret was typed on this device/);
  assert.equal(images(typed.result).length, 0);
  assert.ok(!JSON.stringify(typed.result).includes(PASSWORD));
  const later = await call<Observed>(w, 'observe', { session });
  assert.equal(later.out.screenshot?.sent, false);
  assert.equal(images(later.result).length, 0);

  // A secret the env does not set, or one it does not have, is refused before anything is typed.
  const before = w.drivers[0]!.performed.length;
  await refused(w, 'act', { session, action: { type: 'input_text', text: '${secrets.unset}' } }, /unset/);
  await refused(w, 'act', { session, action: { type: 'input_text', text: '${secrets.nope}' } }, /nope/);
  assert.equal(w.drivers[0]!.performed.length, before);
});

test('host-agent: once a secret is typed, editable text is hidden (a partial erase reveals nothing), in later sessions on the device too, until clearState', async (t) => {
  const userConfig = 'mcp:\n  allow:\n    clear_state: true\n    deep_links: true\n';
  const w = await world(t, { '.appolo/env/dev.yaml': DEV_ENV }, { env: { APP_PASSWORD: PASSWORD }, userConfig });
  const session = await acquire(w, {});
  const observed = await call<Observed>(w, 'observe', { session, includeScreenshot: false });
  const email = indexOf(observed.out.observation.elements, 'hint="Email"');
  /** Whether `text` holds a part of the password an erase leaves, or its middle (`secret` is also in the placeholder). */
  const leaks = (text: string): boolean => text.includes(PASSWORD.slice(0, 4)) || text.includes(PASSWORD.slice(5, 12));

  // Typed into a plain field, which shows what it holds; erasing one character would show the rest.
  const typed = await call<Acted>(w, 'act', { session, action: { type: 'input_text', text: '${secrets.password}', target: { index: email } } });
  assert.equal(w.drivers[0]!.fields.email, PASSWORD);
  const erased = await call<Acted>(w, 'act', { session, action: { type: 'erase_text', count: 1 } });
  assert.equal(w.drivers[0]!.fields.email, PASSWORD.slice(0, -1), 'the field holds all but the last character');
  for (const r of [typed, erased]) {
    assert.match(r.out.observation.elements, /"\[hidden: may hold a secret\]" id="email"/);
    assert.ok(!leaks(JSON.stringify(r.result)), JSON.stringify(r.result));
  }
  assert.match(erased.out.observation.elements, /"Sign in to Shop"/, 'other text is still shown');

  // A secret never goes into a deep link; a deep link of the app's own scheme is admitted by the app lock.
  await refused(w, 'act', { session, action: { type: 'deep_link', url: 'shop://login?pw=${secrets.password}' } }, /deep_link url may not hold \$\{secrets\.\*\} placeholders/);
  await call(w, 'act', { session, action: { type: 'deep_link', url: 'shop://cart' } });
  assert.deepEqual(w.locks, [{ appId: SHOP_APP, schemes: [] }, { appId: SHOP_APP, schemes: ['shop'] }]);
  assert.ok(!w.drivers[0]!.performed.some((a) => a.type === 'deep_link' && a.url.includes(PASSWORD.slice(0, 4))));

  // The device keeps the mark: it is reset when given back, and the next session on it still hides.
  await call(w, 'release_device', { session });
  assert.deepEqual(w.resets, [w.drivers[0]], 'a device that held a secret is reset when given back');
  const second = await call<{ session: string; secretOnDevice: boolean }>(w, 'acquire_device', {});
  assert.equal(second.out.secretOnDevice, true);
  const device = w.drivers[1]!;
  device.fields.email = PASSWORD.slice(0, 6);
  const again = await call<Observed>(w, 'observe', { session: second.out.session });
  assert.match(again.out.observation.elements, /"\[hidden: may hold a secret\]" id="email"/);
  assert.ok(!leaks(JSON.stringify(again.result)));
  assert.equal(again.out.screenshot?.sent, false);
  assert.match(again.out.screenshot?.note ?? '', /typed on this device \(in this session or an earlier one\)/);
  assert.equal(images(again.result).length, 0);

  // A launch with clearState wipes the app: text and screenshots are shown again, and the mark is gone.
  device.hooks.afterPerform = (app, action) => {
    if (action.type === 'launch_app' && action.clearState) for (const key of Object.keys(app.fields)) delete app.fields[key];
  };
  const wiped = await call<Acted>(w, 'act', { session: second.out.session, action: { type: 'launch_app', appId: SHOP_APP, clearState: true }, includeScreenshot: true });
  assert.equal(wiped.out.error, null);
  assert.equal(wiped.out.screenshot?.sent, true);
  device.fields.email = EMAIL;
  const clear = await call<Observed>(w, 'observe', { session: second.out.session, includeScreenshot: false });
  assert.match(clear.out.observation.elements, new RegExp(`"${EMAIL}" id="email"`));
  await call(w, 'release_device', { session: second.out.session });
  assert.equal(w.resets.length, 1, 'no reset once wiped');
  const third = await call<{ secretOnDevice: boolean }>(w, 'acquire_device', {});
  assert.equal(third.out.secretOnDevice, false);
});

test('host-agent: without an env, ${secrets.x} is refused', async (t) => {
  const w = await world(t, {}, { noEnv: true, userConfig: 'mcp:\n  allow:\n    other_apps: true\n' });
  const session = await acquire(w, { app: SHOP_APP });
  await refused(w, 'act', { session, action: { type: 'input_text', text: 'pw ${secrets.password}' } }, /no env, so \$\{secrets\.\*\} placeholders cannot be typed/);
  await refused(w, 'acquire_device', { app: SHOP_APP, env: 'staging' }, /one session at a time/);
});

test('host-agent: one session at a time; it is released after the idle timeout', async (t) => {
  const w = await world(t, {}, { host: { idleMs: 80 } });
  const session = await acquire(w);
  await refused(w, 'acquire_device', { app: SHOP_APP }, new RegExp(`host session ${session} already holds device emulator-5554: one session at a time`));
  await call(w, 'observe', { session, includeScreenshot: false });
  await until('the idle release', () => w.releases.length === 1);
  assert.deepEqual(w.releases, [w.drivers[0]]);
  await refused(w, 'act', { session, action: { type: 'back' } }, /has ended \(idle for 80 ms\)/);
  const { out } = await call<{ alreadyEnded: string | null }>(w, 'release_device', { session });
  assert.equal(out.alreadyEnded, 'idle for 80 ms');
  assert.ok(w.stderr.some((line) => line.includes(`host session ${session} released emulator-5554: idle for 80 ms`)), w.stderr.join(''));
  // The device is free again.
  await acquire(w);
});

test('host-agent: shutdown releases the session\'s device before the pool, and refuses new sessions', async (t) => {
  const w = await world(t);
  const session = await acquire(w);
  await call(w, 'observe', { session, includeScreenshot: false });
  w.shutdown.abort(new Error('host went away'));
  await w.inflight.settled();
  assert.deepEqual(w.releases, [w.drivers[0], 'all'], 'the session first, then the pool');
  assert.deepEqual(w.resets, [], 'no call was cut short: no reset');
  await refused(w, 'observe', { session }, /server is shutting down|has ended \(host went away\)/);
});

test('host-agent: a device a run is using is refused; another one is leased', async (t) => {
  const files = { '.appolo/tests/a.yaml': 'name: A\nsteps:\n  - Tap Next\n' };
  const devices: DeviceInfo[] = [
    { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14', state: 'ready' },
    { id: 'emulator-5556', platform: 'android', kind: 'emulator', name: 'Pixel 2', osVersion: '14', state: 'ready' },
  ];
  const w = await world(t, files, { scripts: { a: ['hang'] }, devices });
  const { out: run } = await call<{ runId: string }>(w, 'run_test', { tests: ['a.yaml'], device: 'emulator-5554' });
  await until('the run to lease its device', () => w.drivers.length === 1);
  const listed = await call<{ devices: { id: string; inUse: string | null }[] }>(w, 'list_devices', {});
  assert.deepEqual(listed.out.devices.map((d) => [d.id, d.inUse]), [['emulator-5554', 'run'], ['emulator-5556', null]]);
  await refused(w, 'acquire_device', { deviceId: 'emulator-5554', app: SHOP_APP }, /device emulator-5554 is in use by a run of this server; wait for the run to end \(get_run\) or stop it \(stop_run\)/);
  const { out } = await call<{ session: string; device: { id: string } }>(w, 'acquire_device', { platform: 'android', app: SHOP_APP });
  assert.equal(out.device.id, 'emulator-5556', 'the free device');
  await call(w, 'release_device', { session: out.session });
  await call(w, 'stop_run', { runId: run.runId });
  await call(w, 'get_run', { runId: run.runId, waitS: 10 });
  await refused(w, 'acquire_device', { deviceId: 'emulator-9999' }, /device emulator-9999 is not connected/);
  await refused(w, 'acquire_device', { platform: 'ios' }, /env dev names no ios app/);
  await refused(w, 'acquire_device', { platform: 'ios', app: SHOP_APP }, /not the ios app of any env/);
});

test('host-agent: a device error is reported and the rest of the action is not performed', async (t) => {
  const w = await world(t);
  const session = await acquire(w);
  const observed = await call<Observed>(w, 'observe', { session, includeScreenshot: false });
  const email = indexOf(observed.out.observation.elements, 'hint="Email"');
  const app = w.drivers[0]!;
  const perform = app.perform.bind(app);
  app.perform = async (action, signal) => {
    if (action.type === 'input_text') throw new Error(`keyboard gone while typing ${action.text}`);
    return perform(action, signal);
  };
  const acted = await call<Acted>(w, 'act', { session, action: { type: 'input_text', text: 'hello', target: { index: email } } });
  assert.deepEqual(acted.out.performed.length, 1, 'the focusing tap went through');
  assert.equal(acted.out.error, 'keyboard gone while typing hello');
  assert.equal(acted.out.observation.seq, 2, 'a fresh observation follows');
});

test('host-agent: a session is for a workspace env\'s app only; another app needs the user\'s other_apps opt-in', async (t) => {
  const w = await world(t);
  await refused(w, 'acquire_device', { app: 'com.example.notes' }, /app "com\.example\.notes" is not the app of any env of this workspace \(their apps: com\.example\.shop\).*mcp\.allow\.other_apps/);
  for (const app of ['com.android.settings', 'com.android.chrome', 'org.mozilla.firefox', 'com.google.android.apps.nexuslauncher']) {
    await refused(w, 'acquire_device', { app }, new RegExp(`app "${app.replaceAll('.', '\\.')}" is a system app or browser.*mcp\\.allow\\.other_apps`));
  }
  await refused(w, 'acquire_device', { app: 'com.apple.Preferences', platform: 'ios' }, /is a system app or browser/);
  await refused(w, 'acquire_device', { app: SHOP_APP, platform: 'ios' }, /"com\.example\.shop" is not the ios app of any env of this workspace \(it is their android app\)/);
  assert.equal(w.drivers.length, 0, 'nothing was leased');
  // Releasing and acquiring again does not widen it: launch_app of another app stays refused.
  const session = await acquire(w, {});
  await refused(w, 'act', { session, action: { type: 'launch_app', appId: 'com.android.chrome' } }, /refused by policy: launch_app on "com\.android\.chrome"/);
  await call(w, 'release_device', { session });
  await refused(w, 'acquire_device', { app: 'com.android.chrome' }, /is a system app or browser/);

  // The opt-in lets a session be for any app.
  const opted = await world(t, {}, { userConfig: 'mcp:\n  allow:\n    other_apps: true\n' });
  const { out } = await call<{ session: string; appIds: string[]; allowed: Record<string, boolean> }>(opted, 'acquire_device', { app: 'com.android.chrome' });
  assert.deepEqual(out.appIds, ['com.android.chrome']);
  assert.equal(out.allowed.otherApps, true);
  assert.deepEqual(opted.locks, [{ appId: 'com.android.chrome', schemes: [] }]);
  await call(opted, 'act', { session: out.session, action: { type: 'launch_app', appId: 'com.android.chrome' } });

  // mcp.allow in a user config inside the workspace (HOME in the checkout) is not trusted.
  const inside = await world(t, {}, { userConfig: 'mcp:\n  allow:\n    other_apps: true\n    clear_state: true\n', userConfigInWorkspace: true });
  await refused(inside, 'acquire_device', { app: 'com.android.chrome' }, /mcp\.allow\.other_apps/);
  const plain = await call<{ allowed: Record<string, boolean> }>(inside, 'acquire_device', {});
  assert.ok(Object.values(plain.out.allowed).every((v) => v === false), JSON.stringify(plain.out.allowed));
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
  await call(w, 'observe', { session, includeScreenshot: false });
  const app = w.drivers[0]!;
  const status = /is in the status bar \(above y=192: 8% of the screen height, at least 60: the observation shows no such bar\), where a drag opens the notification shade/;
  const nav = /is in the navigation bar or home indicator \(from y=2208: 8% of the screen height.*goes home or to the app switcher/;
  await refused(w, 'act', { session, action: { type: 'drag', target: { x: 540, y: 20 }, to: { x: 540, y: 1500 } } }, new RegExp(`a drag starting at \\(540, 20\\) ${status.source}`));
  await refused(w, 'act', { session, action: { type: 'drag', target: { x: 540, y: 2300 }, to: { x: 540, y: 1200 } } }, new RegExp(`a drag starting at \\(540, 2300\\) ${nav.source}`));
  // Every touch point counts, not only a gesture's start: a tap on the navigation bar's home button, a pinch in the status bar.
  await refused(w, 'act', { session, action: { type: 'tap', target: { x: 540, y: 2350 } } }, new RegExp(`a tap at \\(540, 2350\\) ${nav.source}`));
  await refused(w, 'act', { session, action: { type: 'tap', target: { x: 540, y: 2350 }, repeat: 2 } }, /a tap \(x2\) at \(540, 2350\)/);
  await refused(w, 'act', { session, action: { type: 'long_press', target: { x: 540, y: 100 } } }, new RegExp(`a long press at \\(540, 100\\) ${status.source}`));
  await refused(w, 'act', { session, action: { type: 'pinch', target: { x: 540, y: 10 }, scale: 2 } }, new RegExp(`a pinch centred at \\(540, 10\\) ${status.source}`));
  await refused(w, 'act', { session, action: { type: 'input_text', text: 'hi', target: { x: 540, y: 2390 } } }, /a tap at \(540, 2390\) is in the navigation bar/);
  assert.deepEqual(app.performed, [], 'no system bar touch reached the device');
  await call(w, 'act', { session, action: { type: 'swipe', direction: 'down' } });
  await call(w, 'act', { session, action: { type: 'drag', target: { x: 540, y: 1500 }, to: { x: 540, y: 600 } } });

  // A tap opens the browser (a link): the session has left its app.
  app.hooks.afterPerform = (a, action) => {
    if (action.type === 'tap') a.foreground = 'com.android.chrome';
    if (action.type === 'back') a.foreground = SHOP_APP;
  };
  const tapped = await call<Acted>(w, 'act', { session, action: { type: 'tap', target: { x: 540, y: 1500 } } });
  assert.match(tapped.out.observation.leftApp ?? '', /left its app: "com\.android\.chrome" is in the foreground, not com\.example\.shop; only back, or launch_app of com\.example\.shop, may follow/);
  const before = app.performed.length;
  for (const action of [{ type: 'input_text', text: 'https://example.com/' }, { type: 'tap', target: { x: 540, y: 300 } }, { type: 'swipe', direction: 'up' }]) {
    await refused(w, 'act', { session, action }, new RegExp(`left its app.*; ${action.type} was not performed`));
  }
  assert.equal(app.performed.length, before, 'nothing reached the device');
  const back = await call<Acted>(w, 'act', { session, action: { type: 'back' } });
  assert.equal(back.out.observation.leftApp, null, 'back in the app');

  // A permission prompt in front is not leaving the app; the launcher is, and launch_app of the app brings it back.
  app.foreground = 'com.android.permissioncontroller';
  assert.equal((await call<Observed>(w, 'observe', { session, includeScreenshot: false })).out.observation.leftApp, null);
  app.foreground = 'com.android.launcher';
  const home = await call<Observed>(w, 'observe', { session, includeScreenshot: false });
  assert.match(home.out.observation.leftApp ?? '', /"com\.android\.launcher" is in the foreground/);
  const launched = await call<Acted>(w, 'act', { session, action: { type: 'launch_app', appId: SHOP_APP } });
  assert.equal(launched.out.observation.leftApp, null);

  // With the user's leave_app opt-in neither rule applies.
  const free = await world(t, {}, { userConfig: 'mcp:\n  allow:\n    leave_app: true\n' });
  const s2 = await acquire(free);
  await call(free, 'act', { session: s2, action: { type: 'drag', target: { x: 540, y: 20 }, to: { x: 540, y: 1500 } } });
  free.drivers[0]!.foreground = 'com.android.chrome';
  const away = await call<Acted>(free, 'act', { session: s2, action: { type: 'input_text', text: 'hello' } });
  assert.equal(away.out.observation.leftApp, null);
});

test('host-agent: a call that does not finish in time is cancelled; the next waits for its device action or is refused; the device is reset when given back', async (t) => {
  const w = await world(t, {}, { host: { callTimeoutMs: 100, pendingWaitMs: 50 } });
  const session = await acquire(w);
  await call(w, 'observe', { session, includeScreenshot: false });
  const app = w.drivers[0]!;
  const perform = app.perform.bind(app);
  let finish!: () => void;
  app.perform = (action, signal) => (action.type === 'tap' ? new Promise<void>((resolve) => (finish = resolve)) : perform(action, signal));
  const started = Date.now();
  await refused(w, 'act', { session, action: { type: 'tap', target: { x: 540, y: 1500 } } }, /act tap did not finish within 100 ms and was cancelled.*release_device/);
  assert.ok(Date.now() - started < 5_000);
  // The driver is still doing the tap: nothing else is sent to the device meanwhile.
  await refused(w, 'act', { session, action: { type: 'back' } }, /the previous action is still running on the device \(act tap was cut short.*nothing was done/);
  await refused(w, 'observe', { session, includeScreenshot: false }, /the previous action is still running/);
  assert.deepEqual(app.performed, [], 'nothing reached the device behind the running tap');
  finish();
  const after = await call<Observed>(w, 'observe', { session, includeScreenshot: false });
  assert.equal(after.out.observation.leftApp, null, 'the session is usable again once the tap returned');
  await call(w, 'act', { session, action: { type: 'back' } });
  await call(w, 'release_device', { session });
  assert.deepEqual(w.resets, [app], 'a call was cut short: the device is reset');

  // Released while the driver call still runs: given back (and reset) at once.
  const w2 = await world(t, {}, { host: { callTimeoutMs: 100, pendingWaitMs: 50 } });
  const s2 = await acquire(w2);
  const app2 = w2.drivers[0]!;
  const perform2 = app2.perform.bind(app2);
  let finish2!: () => void;
  app2.perform = (action, signal) => (action.type === 'tap' ? new Promise<void>((resolve) => (finish2 = resolve)) : perform2(action, signal));
  await refused(w2, 'act', { session: s2, action: { type: 'tap', target: { x: 540, y: 1500 } } }, /did not finish within 100 ms/);
  await call(w2, 'release_device', { session: s2 });
  assert.deepEqual(w2.resets, [app2]);
  finish2();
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
  const w = await world(t, { '.appolo/tests/a.yaml': 'name: A\nsteps:\n  - Tap Next\n' });
  const session = await acquire(w);
  await refused(w, 'run_test', { tests: ['a.yaml'] }, new RegExp(`the only android device \\(the env's app is android only\\), emulator-5554, is held by host session ${session} \\(acquire_device\\).*release_device with session "${session}"`));
  await refused(w, 'run_test', { tests: ['a.yaml'], platform: 'android' }, /the only android device, emulator-5554, is held by host session/);
  await refused(w, 'run_test', { tests: ['a.yaml'], device: 'emulator-5554' }, /device emulator-5554 is held by host session .*release_device/);
  assert.equal(w.drivers.length, 1, 'no run leased a device');
  await call(w, 'release_device', { session });
  const { out } = await call<{ runId: string }>(w, 'run_test', { tests: ['a.yaml'] });
  assert.ok(out.runId);
});

test('host-agent: a secret name is usable only once the redactor has its value; a failed acquire gives the device back', async (t) => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'appolo-mcp-host-unit-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'proj');
  await mkdir(path.join(root, '.appolo', 'env'), { recursive: true });
  await writeFile(path.join(root, '.appolo', 'env', 'dev.yaml'), DEV_ENV);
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
    limits: async () => ({ limits: { ...DEFAULT_RUN_LIMITS }, allow: { ...DEFAULT_HOST_ALLOW }, allowOtherApps: false, source: 'defaults' }),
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
  assert.deepEqual(session.secretNames, ['password']);
  assert.deepEqual(added, [PASSWORD]);
  await host.release(session.id);
});

test('host-agent: a session needs an app: an env with only an ios app on an Android device is refused, and so is a system app an env names', async (t) => {
  const w = await world(t, { '.appolo/env/dev.yaml': 'app:\n  ios: com.example.shop\n' });
  await refused(w, 'acquire_device', {}, /the session's env names only an ios app \(its app:\), and no ios device is connected/);
  await refused(w, 'acquire_device', { platform: 'android' }, /needs the app the session is for, and env dev names no android app.*mcp\.allow\.other_apps or mcp\.allow\.leave_app/);
  await refused(w, 'acquire_device', { deviceId: 'emulator-5554' }, /names only an ios app.*device emulator-5554 is android/);
  assert.equal(w.drivers.length, 0, 'nothing was leased');

  // Env files come with the workspace: a system app or browser they name is still refused as the session's app.
  const sys = await world(t, { '.appolo/env/dev.yaml': 'app:\n  android: com.android.settings\n' });
  await refused(sys, 'acquire_device', {}, /app "com\.android\.settings" is a system app or browser.*even when a workspace env names it/);
  await refused(sys, 'acquire_device', { app: 'com.android.settings' }, /is a system app or browser/);
  assert.equal(sys.drivers.length, 0);
  const allowed = await world(t, { '.appolo/env/dev.yaml': 'app:\n  android: com.android.settings\n' }, { userConfig: 'mcp:\n  allow:\n    other_apps: true\n' });
  const { out } = await call<{ appIds: string[] }>(allowed, 'acquire_device', {});
  assert.deepEqual(out.appIds, ['com.android.settings'], 'the user\'s other_apps opt-in allows it');
});

test('host-agent: act judges the foreground on a fresh observation before it performs anything; a secret is typed only into the session\'s app', async (t) => {
  const w = await world(t, { '.appolo/env/dev.yaml': DEV_ENV }, { env: { APP_PASSWORD: PASSWORD } });
  const session = await acquire(w, {});
  const app = w.drivers[0]!;
  // No observation yet, and Settings is in front: a point tap is refused.
  app.foreground = 'com.android.settings';
  await refused(w, 'act', { session, action: { type: 'tap', target: { x: 540, y: 1500 } } }, /left its app: "com\.android\.settings" is in the foreground.*; tap was not performed/);
  assert.equal(app.performed.length, 0);

  // Observed in the app; then another app comes to the front behind the host's back.
  app.foreground = SHOP_APP;
  const observed = await call<Observed>(w, 'observe', { session, includeScreenshot: false });
  assert.equal(observed.out.observation.leftApp, null);
  app.foreground = 'com.android.chrome';
  await refused(w, 'act', { session, action: { type: 'input_text', text: '${secrets.password}' } }, /left its app: "com\.android\.chrome".*; input_text was not performed/);
  await refused(w, 'act', { session, action: { type: 'tap', target: { x: 540, y: 1500 } } }, /left its app: "com\.android\.chrome"/);
  assert.equal(app.performed.length, 0, 'nothing was typed or tapped');

  // The tap that focuses the field brings another app to the front: the secret is not typed.
  app.foreground = SHOP_APP;
  const fresh = await call<Observed>(w, 'observe', { session, includeScreenshot: false });
  const password = indexOf(fresh.out.observation.elements, 'hint="Password"');
  app.hooks.afterPerform = (a, action) => {
    if (action.type === 'tap') a.foreground = 'com.android.chrome';
  };
  const acted = await call<Acted>(w, 'act', { session, action: { type: 'input_text', text: '${secrets.password}', target: { index: password } } });
  assert.deepEqual(acted.out.performed.map((p) => p.split(' ')[0]), ['tap']);
  assert.match(acted.out.error ?? '', /the secret was not typed: "com\.android\.chrome" came to the foreground after tap/);
  assert.ok(!app.performed.some((a) => a.type === 'input_text'), 'nothing was typed');
  delete app.hooks.afterPerform;

  // With leave_app, acting outside the app is allowed, but a secret is still typed only into the session's app.
  const free = await world(t, { '.appolo/env/dev.yaml': DEV_ENV }, { env: { APP_PASSWORD: PASSWORD }, userConfig: 'mcp:\n  allow:\n    leave_app: true\n' });
  const s2 = await acquire(free, {});
  free.drivers[0]!.foreground = 'com.android.chrome';
  await refused(free, 'act', { session: s2, action: { type: 'input_text', text: '${secrets.password}' } }, /typed only while the session's app \(com\.example\.shop\) is in the foreground, and "com\.android\.chrome" is; nothing was typed/);
  await call(free, 'act', { session: s2, action: { type: 'input_text', text: 'plain text' } });
  assert.deepEqual(free.drivers[0]!.performed.map((a) => a.type), ['input_text']);
});

test('host-agent: on a system dialog only tap and back; on a permission prompt only back unless the user allows set_permissions; a keyboard is not inside the app', async (t) => {
  const w = await world(t);
  const session = await acquire(w);
  const app = w.drivers[0]!;
  app.foreground = 'com.android.permissioncontroller';
  await refused(
    w, 'act', { session, action: { type: 'tap', target: { x: 540, y: 1500 } } },
    /a permission prompt \(com\.android\.permissioncontroller\) is in the foreground: without the user's opt-in, mcp\.allow\.set_permissions, only back .*denying the permission.*; tap was not performed/,
  );
  assert.equal(app.performed.length, 0);
  await call(w, 'act', { session, action: { type: 'back' } });
  app.foreground = 'android';
  await call(w, 'act', { session, action: { type: 'tap', target: { x: 540, y: 1500 } } });
  for (const action of [{ type: 'swipe', direction: 'up' }, { type: 'input_text', text: 'x' }, { type: 'press_key', key: 'enter' }]) {
    await refused(w, 'act', { session, action }, new RegExp(`a system dialog \\(android\\) is in the foreground: only tap and back are performed on it; ${action.type} was not performed`));
  }
  app.foreground = 'com.google.android.inputmethod.latin';
  await refused(w, 'act', { session, action: { type: 'tap', target: { x: 540, y: 1500 } } }, /left its app: "com\.google\.android\.inputmethod\.latin"/);
  assert.deepEqual(app.performed.map((a) => a.type), ['back', 'tap']);

  const granted = await world(t, {}, { userConfig: 'mcp:\n  allow:\n    set_permissions: true\n' });
  const s2 = await acquire(granted);
  granted.drivers[0]!.foreground = 'com.google.android.permissioncontroller';
  await call(granted, 'act', { session: s2, action: { type: 'tap', target: { x: 540, y: 1500 } } });
  await refused(granted, 'act', { session: s2, action: { type: 'swipe', direction: 'up' } }, /only tap and back are performed on it/);
  assert.deepEqual(granted.drivers[0]!.performed.map((a) => a.type), ['tap']);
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
  // An iOS status bar element sets the top line.
  assert.equal(systemBars(obs(393, 852, [node(0, undefined, 0, 0, 393, 54, 'element_25')]), 'ios')!.top, 54);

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

  // leave_app lifts the check; with no screen size any touch is refused.
  checkSystemBars(tap(540, 10), shown, { ...policy, allowLeaveApp: true }, 'android');
  assert.throws(() => checkSystemBars(tap(540, 1000), { ...shown, hierarchy: [], screen: { width: 0, height: 0 } }, policy, 'android'), /the screen size is unknown, so a tap cannot be checked/);
  checkSystemBars([{ type: 'back' }], { ...shown, hierarchy: [], screen: { width: 0, height: 0 } }, policy, 'android');

  // An element whose centre is in a bar is acted on in its part outside it (an iOS tab bar item over the home indicator).
  const bars = systemBars(iphone, 'ios')!;
  assert.deepEqual(intoSafeArea({ x: 50, y: 794 }, { x: 0, y: 770, width: 100, height: 48 }, bars), { x: 50, y: 777 });
  assert.deepEqual(intoSafeArea({ x: 50, y: 835 }, { x: 0, y: 818, width: 100, height: 34 }, bars), { x: 50, y: 835 }, 'all in the bar: unchanged, and refused');
});

test('host-agent: a secret mark survives a server restart in a 0600 state file; a corrupt file is tolerated; a clearState launch of the session\'s app clears it without the clear_state opt-in', async (t) => {
  const state = await realpath(await mkdtemp(path.join(tmpdir(), 'appolo-mcp-state-')));
  t.after(() => rm(state, { recursive: true, force: true }));
  const file = path.join(state, 'appolo', SECRET_MARKS_FILE);
  const env = { APP_PASSWORD: PASSWORD, XDG_STATE_HOME: state };
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, '{ not json');
  const first = await world(t, { '.appolo/env/dev.yaml': DEV_ENV }, { env });
  const { out } = await call<{ session: string; secretOnDevice: boolean }>(first, 'acquire_device', {});
  assert.equal(out.secretOnDevice, false, 'a corrupt file reads as no mark');
  assert.ok(first.stderr.some((line) => line.includes('is not a secret marks file')), first.stderr.join(''));
  const observed = await call<Observed>(first, 'observe', { session: out.session, includeScreenshot: false });
  const email = indexOf(observed.out.observation.elements, 'hint="Email"');
  await call(first, 'act', { session: out.session, action: { type: 'input_text', text: '${secrets.password}', target: { index: email } } });
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const written = await readFile(file, 'utf8');
  assert.deepEqual(JSON.parse(written), { version: 1, devices: { 'emulator-5554': [SHOP_APP] } });
  assert.ok(!written.includes(PASSWORD));
  first.shutdown.abort(new Error('server restart'));
  await first.inflight.settled();

  // A new server on the same state directory still knows.
  const second = await world(t, { '.appolo/env/dev.yaml': DEV_ENV }, { env });
  const again = await call<{ session: string; secretOnDevice: boolean; allowed: Record<string, boolean> }>(second, 'acquire_device', {});
  assert.equal(again.out.secretOnDevice, true);
  assert.equal(again.out.allowed.clearState, false, 'no clear_state opt-in');
  const session = again.out.session;
  const shown = await call<Observed>(second, 'observe', { session });
  assert.equal(shown.out.screenshot?.sent, false);
  // Another app's clearState stays refused; the session's own app may be wiped, which clears the mark.
  await refused(second, 'act', { session, action: { type: 'launch_app', appId: OTHER_APP, clearState: true } }, /refused by policy/);
  const wiped = await call<Acted>(second, 'act', { session, action: { type: 'launch_app', appId: SHOP_APP, clearState: true }, includeScreenshot: true });
  assert.equal(wiped.out.error, null);
  assert.equal(wiped.out.screenshot?.sent, true);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { version: 1, devices: {} });
  // Without a mark, clearState needs the opt-in again.
  await refused(second, 'act', { session, action: { type: 'launch_app', appId: SHOP_APP, clearState: true } }, /launch_app with clearState is not allowed/);
});

test('host-agent: after a secret, labels, hints and 1-2 character texts are hidden too; a secret is never typed into a URL bar or search field', async (t) => {
  const n = (over: Partial<UiNode>): UiNode => ({ index: 0, role: 'view', bounds: { x: 0, y: 0, width: 10, height: 10 }, enabled: true, children: [], ...over });
  const field = n({ role: 'text_field', editable: true, text: 'hunt', label: 'Password hunt', hint: 'Password' });
  assert.deepEqual(hideText(field, 'android'), { ...field, text: HIDDEN_TEXT, label: HIDDEN_TEXT, hint: HIDDEN_TEXT });
  assert.equal(hideText(n({ role: 'text_view', text: '4' }), 'android').text, HIDDEN_TEXT, 'one box of a one-time code');
  assert.equal(hideText(n({ role: 'image', label: '42' }), 'android').label, HIDDEN_TEXT);
  assert.deepEqual(hideText(n({ role: 'button', text: 'Log in', hint: 'Sign in' }), 'android'), n({ role: 'button', text: 'Log in', hint: 'Sign in' }));
  assert.equal(looksLikeUrlBar(n({ id: 'url_bar' })), true);
  assert.equal(looksLikeUrlBar(n({ id: 'mozac_browser_toolbar_edit_url_view' })), true);
  assert.equal(looksLikeUrlBar(n({ role: 'search_field' })), true);
  assert.equal(looksLikeUrlBar(n({ hint: 'Search or type web address' })), true);
  assert.equal(looksLikeUrlBar(n({ id: 'email_address', hint: 'Email address' })), false);

  const browser = (): FakeAppSpec => ({
    appId: SHOP_APP,
    start: 'main',
    screens: {
      main: {
        render: () => [
          { key: 'url', className: 'android.widget.EditText', id: 'url_bar', field: 'url', bounds: { x: 0, y: 300, width: 1080, height: 140 } },
          { key: 'search', className: 'android.widget.EditText', id: 'query', hint: 'Search products', field: 'search', bounds: { x: 0, y: 500, width: 1080, height: 140 } },
          { key: 'code', className: 'android.widget.TextView', text: '7', bounds: { x: 0, y: 700, width: 100, height: 100 } },
          { key: 'pin', className: 'android.widget.EditText', id: 'pin', hint: 'PIN', field: 'pin', bounds: { x: 0, y: 900, width: 1080, height: 140 } },
        ],
      },
    },
  });
  const w = await world(t, { '.appolo/env/dev.yaml': DEV_ENV }, { env: { APP_PASSWORD: PASSWORD }, app: browser });
  const session = await acquire(w, {});
  const app = w.drivers[0]!;
  const observed = await call<Observed>(w, 'observe', { session, includeScreenshot: false });
  const url = indexOf(observed.out.observation.elements, 'id="url_bar"');
  const typeSecret = (target?: { index: number } | { x: number; y: number }) => ({ session, action: { type: 'input_text', text: '${secrets.password}', ...(target ? { target } : {}) } });
  await refused(w, 'act', typeSecret({ index: url }), /not typed into .*id="url_bar".*looks like a URL bar or search field.*nothing was typed/);
  await refused(w, 'act', typeSecret(app.centre('search')), /not typed into .*hint="Search products".*looks like a URL bar or search field/);
  // Focused without a target: the focused field counts.
  await call(w, 'act', { session, action: { type: 'tap', target: { index: url } } });
  await refused(w, 'act', typeSecret(), /not typed into .*id="url_bar"/);
  assert.ok(!app.performed.some((a) => a.type === 'input_text'), 'nothing was typed');
  // A plain field takes it; then labels, hints and the one-character text are hidden.
  const pin = indexOf(observed.out.observation.elements, 'id="pin"');
  const typed = await call<Acted>(w, 'act', typeSecret({ index: pin }));
  assert.equal(app.fields.pin, PASSWORD);
  const elements = typed.out.observation.elements;
  assert.match(elements, /"\[hidden: may hold a secret\]" id="pin" hint="\[hidden: may hold a secret\]"/);
  assert.match(elements, /id="query" hint="\[hidden: may hold a secret\]"/);
  assert.ok(!elements.includes('"7"'), elements);
});

test('host-agent: a run without a platform is refused when the host session holds every device of the platforms its env names an app for', async (t) => {
  const devices: DeviceInfo[] = [
    { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14', state: 'ready' },
    { id: 'sim-1', platform: 'ios', kind: 'simulator', name: 'iPhone 16', osVersion: '18.2', state: 'ready' },
  ];
  const files = { '.appolo/tests/a.yaml': 'name: A\nsteps:\n  - Tap Next\n', '.appolo/env/both.yaml': 'app:\n  android: com.example.shop\n  ios: com.example.shop\n' };
  const w = await world(t, files, { devices, scripts: { a: ['hang'] } });
  const session = await acquire(w, { app: SHOP_APP, platform: 'android' });
  // The dev env names only an Android app: the free simulator is no device for it.
  await refused(w, 'run_test', { tests: ['a.yaml'] }, new RegExp(`the only android device \\(the env's app is android only\\), emulator-5554, is held by host session ${session}`));
  await refused(w, 'run_test', { tests: ['a.yaml'], env: 'dev' }, /the only android device/);
  // An env with apps for both platforms may use the simulator.
  const { out } = await call<{ runId: string }>(w, 'run_test', { tests: ['a.yaml'], env: 'both' });
  await call(w, 'stop_run', { runId: out.runId });
  await call(w, 'get_run', { runId: out.runId, waitS: 10 });
});
