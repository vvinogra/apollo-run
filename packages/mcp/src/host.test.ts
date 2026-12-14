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
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { InflightCalls } from './registry.js';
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
}

interface WorldOptions {
  env?: Record<string, string>;
  /** The user-level config file's text. */
  userConfig?: string;
  host?: RunServiceOptions['host'];
  /** Planner scripts of runs, per test id. */
  scripts?: Record<string, FakeStep[]>;
  devices?: DeviceInfo[];
}

const DEV_ENV = 'app:\n  android: com.example.shop\nsecrets:\n  password: ${APP_PASSWORD}\n  unset: ${NOT_SET_HERE}\n';

async function world(t: { after(fn: () => Promise<void>): void }, files: Record<string, string> = {}, opts: WorldOptions = {}): Promise<World> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'appolo-mcp-host-')));
  const root = path.join(dir, 'proj');
  const home = path.join(dir, 'home');
  await mkdir(path.join(root, '.appolo', 'tests'), { recursive: true });
  await mkdir(home, { recursive: true });
  for (const [rel, body] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), body);
  }
  if (opts.userConfig !== undefined) await writeFile(path.join(home, 'config.yaml'), opts.userConfig);
  const stderr: string[] = [];
  const shutdown = new AbortController();
  const inflight = new InflightCalls();
  const devices = opts.devices ?? [{ id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14', state: 'ready' }];
  const w: World = { root, home, client: undefined as unknown as Client, shutdown, inflight, stderr, drivers: [], releases: [], resets: [], devices };
  const leases = new Map<string, FakeApp>();
  const matches = (d: DeviceInfo, f: DeviceFilter): boolean => (!f.platform || d.platform === f.platform) && (!f.id || d.id === f.id);
  const pool: McpPool = {
    list: async () => devices,
    leased: () => [...leases.keys()],
    acquire: async (filter) => {
      const device = devices.find((d) => matches(d, filter) && !leases.has(d.id) && (d.state ?? 'ready') === 'ready');
      if (!device) throw new Error(`no free device for ${JSON.stringify(filter)}`);
      const app = new FakeApp(loginApp({ email: EMAIL, password: PASSWORD }));
      Object.assign(app, { device: { ...device } });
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
        userConfigPath: path.join(home, 'config.yaml'),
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
  observation: { seq: number; foregroundApp: string; screen: { width: number; height: number } | null; elements: string; listed: number; omitted: number };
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
  assert.equal(acquired.out.env, null, 'no env files: no env');
  assert.ok(Object.values(acquired.out.allowed).every((v) => v === false), 'nothing beyond the app by default');
  const again = await call<{ devices: { inUse: string | null }[]; hostSession: { session: string } }>(w, 'list_devices', {});
  assert.equal(again.out.devices[0]!.inUse, 'host');
  assert.equal(again.out.hostSession.session, session);

  const observed = await call<Observed>(w, 'observe', { session });
  assert.equal(observed.out.observation.seq, 1);
  assert.equal(observed.out.observation.foregroundApp, SHOP_APP);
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

  // Without an app id nothing may be launched.
  const bare = await acquire(w, {});
  await refused(w, 'act', { session: bare, action: { type: 'launch_app', appId: SHOP_APP } }, /only no apps/);
});

test('host-agent: the user config\'s mcp.allow grants opt-ins', async (t) => {
  const w = await world(t, {}, { userConfig: 'mcp:\n  allow:\n    clear_state: true\n    biometrics: true\n' });
  const { out } = await call<{ session: string; allowed: Record<string, boolean> }>(w, 'acquire_device', { app: SHOP_APP });
  assert.deepEqual(out.allowed, { deepLinks: false, setPermissions: false, clearState: true, leaveApp: false, deviceSettings: false, biometrics: true });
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
  const observed = await call<Observed>(w, 'observe', { session });
  const password = indexOf(observed.out.observation.elements, 'hint="Password"');
  const typed = await call<Acted>(w, 'act', { session, action: { type: 'input_text', text: '${secrets.password}', target: { index: password } }, includeScreenshot: true });
  assert.equal(w.drivers[0]!.fields.password, PASSWORD, 'the device got the value');
  assert.equal(typed.out.performed[1], 'input_text text="${secrets.password}"', 'the result keeps the placeholder');
  assert.equal(typed.out.screenshot?.sent, false);
  assert.match(typed.out.screenshot?.note ?? '', /a secret was typed in this session/);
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

  // The value on screen is masked in the element list, and that screenshot is withheld.
  await call(w, 'release_device', { session });
  const second = await acquire(w, {});
  w.drivers[1]!.fields.email = PASSWORD;
  const shown = await call<Observed>(w, 'observe', { session: second });
  assert.match(shown.out.observation.elements, /"\$\{secrets\.password\}"/);
  assert.ok(!JSON.stringify(shown.result).includes(PASSWORD));
  assert.equal(shown.out.screenshot?.sent, false);
  assert.match(shown.out.screenshot?.note ?? '', /shows a secret value/);
  assert.equal(images(shown.result).length, 0);
});

test('host-agent: without an env, ${secrets.x} is refused', async (t) => {
  const w = await world(t);
  const session = await acquire(w);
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
