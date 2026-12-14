// Host-agent tools end to end through an in-process MCP client: a temp workspace, a fake device pool
// leasing FakeApp drivers, and no model at all (no provider key, no models config): observe and act
// must work without one. Runs share the pool, with a scripted fake model only where a run is needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FakeApp, fakeLlm, loginApp, SHOP_APP, type FakeStep } from '@appolo/agent/testing';
import type { DeviceFilter, DeviceInfo, Driver } from '@appolo/devices';
import { findWorkspace } from '@appolo/spec';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { HostSessions, type HostCallContext } from './host.js';
import { InflightCalls } from './registry.js';
import { DEFAULT_HOST_ALLOW, DEFAULT_RUN_LIMITS } from './run-config.js';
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
      const app = new FakeApp(loginApp({ email: EMAIL, password: PASSWORD }));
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

  // Without an env naming an app nothing may be launched, and no app may be named.
  const bareWorld = await world(t, {}, { noEnv: true });
  await refused(bareWorld, 'acquire_device', { app: SHOP_APP }, /app "com\.example\.shop" is not the app of any env of this workspace \(no env names an app\)/);
  const bare = await acquire(bareWorld, {});
  await refused(bareWorld, 'act', { session: bare, action: { type: 'launch_app', appId: SHOP_APP } }, /only no apps/);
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
  const w = await world(t, {}, { noEnv: true });
  const session = await acquire(w, {});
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
  await refused(w, 'acquire_device', { platform: 'ios' }, /no ios device is connected/);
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
  for (const app of ['com.android.settings', 'com.android.chrome']) {
    await refused(w, 'acquire_device', { app }, new RegExp(`app "${app.replaceAll('.', '\\.')}" is not the app of any env of this workspace \\(their apps: com\\.example\\.shop\\).*mcp\\.allow\\.other_apps`));
  }
  await refused(w, 'acquire_device', { app: 'com.apple.Preferences', platform: 'ios' }, /is not the app of any env of this workspace/);
  await refused(w, 'acquire_device', { app: SHOP_APP, platform: 'ios' }, /"com\.example\.shop" is not the ios app of any env of this workspace \(it is their android app\)/);
  assert.equal(w.drivers.length, 0, 'nothing was leased');
  // Releasing and acquiring again does not widen it: launch_app of another app stays refused.
  const session = await acquire(w, {});
  await refused(w, 'act', { session, action: { type: 'launch_app', appId: 'com.android.chrome' } }, /refused by policy: launch_app on "com\.android\.chrome"/);
  await call(w, 'release_device', { session });
  await refused(w, 'acquire_device', { app: 'com.android.chrome' }, /not the app of any env/);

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

test('host-agent: system bar swipes are refused; outside the app only back or launch_app of the app may follow', async (t) => {
  const w = await world(t);
  const session = await acquire(w);
  await call(w, 'observe', { session, includeScreenshot: false });
  const app = w.drivers[0]!;
  await refused(w, 'act', { session, action: { type: 'drag', target: { x: 540, y: 20 }, to: { x: 540, y: 1500 } } }, /drag starting at y=20 starts in the status bar \(the top 4% of the screen, above y=96\).*notification shade/);
  await refused(w, 'act', { session, action: { type: 'drag', target: { x: 540, y: 2300 }, to: { x: 540, y: 1200 } } }, /starts in the navigation bar \(the bottom 6% of the screen, from y=2256\)/);
  assert.deepEqual(app.performed, [], 'no system bar gesture reached the device');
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

test('host-agent: a call that does not finish in time is cancelled and frees the session; the device is reset when given back', async (t) => {
  const w = await world(t, {}, { host: { callTimeoutMs: 100 } });
  const session = await acquire(w);
  await call(w, 'observe', { session, includeScreenshot: false });
  const app = w.drivers[0]!;
  const perform = app.perform.bind(app);
  app.perform = (action, signal) => (action.type === 'tap' ? new Promise<void>(() => {}) : perform(action, signal));
  const started = Date.now();
  await refused(w, 'act', { session, action: { type: 'tap', target: { x: 540, y: 1500 } } }, /act tap did not finish within 100 ms and was cancelled.*release_device/);
  assert.ok(Date.now() - started < 5_000);
  const after = await call<Observed>(w, 'observe', { session, includeScreenshot: false });
  assert.equal(after.out.observation.leftApp, null, 'the session is usable again');
  await call(w, 'release_device', { session });
  assert.deepEqual(w.resets, [app]);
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
  await refused(w, 'run_test', { tests: ['a.yaml'] }, new RegExp(`the only device, emulator-5554, is held by host session ${session} \\(acquire_device\\).*release_device with session "${session}"`));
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
