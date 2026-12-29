// The host-agent test world: an in-process MCP client over a temp workspace and a fake device pool
// leasing FakeApp drivers, with helpers to call tools. Shared by host.test.ts and the host tool tests.
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FakeApp, fakeLlm, loginApp, SHOP_APP, type FakeAppSpec, type FakeStep } from '@apollo-run/agent/testing';
import { DeviceResetError, leasable, preferNear, type DeviceFilter, type DeviceInfo, type Driver } from '@apollo-run/devices';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { InflightCalls } from '../registry.js';
import type { McpPool, RunServiceOptions } from '../runs.js';
import { createServer } from '../server.js';
import type { ToolGroup } from '../tools/groups.js';

export const EMAIL = 'ada@example.com';
export const PASSWORD = 'hunter2-very-secret';
export const OTHER_APP = 'com.example.other';

export interface World {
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
  /** Devices the pool quarantined (a reset failed): as LocalDevicePool, it never leases them again. */
  quarantined: Map<string, string>;
}

export interface WorldOptions {
  env?: Record<string, string>;
  /** The user-level config file's text. */
  userConfig?: string;
  host?: RunServiceOptions['host'];
  /** Planner scripts of runs, per test id. */
  scripts?: Record<string, FakeStep[]>;
  devices?: DeviceInfo[];
  /** No env file (by default the workspace has `.apollo/env/dev.yaml` naming the shop app). */
  noEnv?: boolean;
  /** Write the user config inside the workspace (a checkout's HOME): its limits: section is not trusted. */
  userConfigInWorkspace?: boolean;
  /** Make the directory holding the workspace and the home directory one git checkout (HOME in the checkout). */
  checkout?: boolean;
  /** Awaited by the pool's acquire before it leases (a slow device, or one locked elsewhere). */
  beforeLease?: (signal?: AbortSignal) => Promise<unknown>;
  /** Awaited once the pool holds the device, under what bounds its driver's creation (a slow driver start). */
  beforeStart?: (signal?: AbortSignal) => Promise<unknown>;
  /** Awaited by the pool's release before it records the release (a slow reset). */
  beforeRelease?: () => Promise<void>;
  /** The fake app each leased driver runs (default: loginApp). */
  app?: () => FakeAppSpec;
  /** Adds to or changes each leased driver (log capture, process ids). */
  driver?: (app: FakeApp) => void;
  /** Runs options of the server (network capture's mitmdump). */
  runs?: Partial<RunServiceOptions>;
  /** The tool groups the server exposes (default: every group). */
  toolGroups?: readonly ToolGroup[];
  /** The agent names the project (`--choose-workspace`); the server starts in the home directory. */
  chooseWorkspace?: boolean;
  /** The adb server is tunneled: a listing that asks marks its Android devices. */
  tunneled?: boolean;
}

export const DEV_ENV = 'app:\n  android: com.example.shop\nsecrets:\n  password: ${APP_PASSWORD}\n  unset: ${NOT_SET_HERE}\n';
/** The default env: the shop app only. */
export const APP_ENV = 'app:\n  android: com.example.shop\n';

export async function world(t: { after(fn: () => Promise<void>): void }, files: Record<string, string> = {}, opts: WorldOptions = {}): Promise<World> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'apollo-mcp-host-')));
  const root = path.join(dir, 'proj');
  const home = path.join(dir, 'home');
  await mkdir(path.join(root, '.apollo', 'tests'), { recursive: true });
  await mkdir(home, { recursive: true });
  if (opts.checkout) await mkdir(path.join(dir, '.git'));
  for (const [rel, body] of Object.entries({ ...(opts.noEnv ? {} : { '.apollo/env/dev.yaml': APP_ENV }), ...files })) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), body);
  }
  const userConfigPath = opts.userConfigInWorkspace ? path.join(root, 'config.yaml') : path.join(home, 'config.yaml');
  if (opts.userConfig !== undefined) await writeFile(userConfigPath, opts.userConfig);
  const stderr: string[] = [];
  const shutdown = new AbortController();
  const inflight = new InflightCalls();
  const devices = opts.devices ?? [{ id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14', state: 'ready' }];
  const w: World = { root, home, client: undefined as unknown as Client, shutdown, inflight, stderr, drivers: [], releases: [], resets: [], devices, locks: [], quarantined: new Map() };
  const leases = new Map<string, FakeApp>();
  const matches = (d: DeviceInfo, f: DeviceFilter): boolean => (!f.platform || d.platform === f.platform) && (!f.id || d.id === f.id) && (!f.ids || f.ids.includes(d.id));
  const pool: McpPool = {
    list: async (_signal, listing) => (opts.tunneled && listing?.checkTunnel ? devices.map((d) => (d.platform === 'android' ? { ...d, adbTunneled: true } : d)) : devices),
    leased: () => [...leases.keys()],
    quarantinedDevices: () => w.quarantined,
    acquire: async (filter, signal, hooks) => {
      await opts.beforeLease?.(signal);
      // As LocalDevicePool: a quarantined device is never leased; when it is every matching one, the acquire says so.
      const candidates = devices.filter((d) => matches(d, filter));
      if (candidates.length > 0 && candidates.every((d) => w.quarantined.has(d.id))) {
        throw new DeviceResetError(candidates.map((d) => d.id).join(', '), `not leased again: ${candidates.map((d) => w.quarantined.get(d.id)).join('; ')}`);
      }
      // As LocalDevicePool: one behind a remote adb server only when there is no other.
      const choice = preferNear(candidates.filter((d) => !w.quarantined.has(d.id) && leasable(d)));
      const device = choice.find((d) => !leases.has(d.id) && (d.state ?? 'ready') === 'ready');
      if (!device) throw new Error(`no free device for ${JSON.stringify(filter)}`);
      // As LocalDevicePool: once the device is held, startSignal bounds its driver's creation.
      const starting = hooks?.startSignal?.(device) ?? signal;
      // No await between the choice and leases.set unless a test asks: two acquires at once never take one device.
      if (opts.beforeStart) await opts.beforeStart(starting);
      const app = new FakeApp(opts.app?.() ?? loginApp({ email: EMAIL, password: PASSWORD }));
      const setLockedPackage = (appId: string | undefined, o?: { allowedSchemes?: readonly string[] }): void => {
        w.locks.push({ appId, schemes: [...(o?.allowedSchemes ?? [])] });
      };
      Object.assign(app, { device: { ...device }, setLockedPackage });
      opts.driver?.(app);
      leases.set(device.id, app);
      w.drivers.push(app);
      return app;
    },
    release: async (driver: Driver, options) => {
      await opts.beforeRelease?.();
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
    { cwd: opts.chooseWorkspace ? home : root, ...(opts.chooseWorkspace ? { chooseWorkspace: true } : {}), home, env: opts.env ?? {}, stderr: { write: (s: string) => stderr.push(s) }, shutdown: shutdown.signal, inflight },
    {
      runs: {
        createPool: () => pool,
        llm: (_config, meter, compiled) => fakeLlm({ planner: [...(opts.scripts?.[compiled.id] ?? [])] }, { meter }).llm,
        testOptions: { graceMs: 50 },
        userConfigPath,
        ...(opts.host ? { host: opts.host } : {}),
        ...opts.runs,
      },
      ...(opts.toolGroups ? { toolGroups: opts.toolGroups } : {}),
    },
  );
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'apollo-mcp-host-test', version: '0.0.0' });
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

export type CallResult = Awaited<ReturnType<Client['callTool']>>;

export function text(result: CallResult): string {
  const first = result.content[0];
  assert.ok(first && first.type === 'text', 'first content block is text');
  return first.text;
}

export async function call<T = Record<string, unknown>>(w: World, name: string, args: Record<string, unknown>): Promise<{ out: T; result: CallResult }> {
  const result = await w.client.callTool({ name, arguments: args });
  assert.equal(result.isError, undefined, `${name} failed: ${result.isError ? text(result) : ''}`);
  return { out: result.structuredContent as T, result };
}

export async function refused(w: World, name: string, args: Record<string, unknown>, pattern: RegExp): Promise<void> {
  const result = await w.client.callTool({ name, arguments: args });
  assert.equal(result.isError, true, `${name} should be refused: ${text(result)}`);
  assert.match(text(result), pattern);
}

export async function until(what: string, check: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export interface Observed {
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
  screenshot: {
    sent: boolean;
    mimeType: string | null;
    bytes: number;
    width: number | null;
    height: number | null;
    scale: number | null;
    quality: number | null;
    note: string | null;
  } | null;
}
export interface Acted extends Observed {
  action: string;
  performed: string[];
  error: string | null;
}

/** The [index] of the element list line that contains `needle`. */
export function indexOf(elements: string, needle: string): number {
  const line = elements.split('\n').find((l) => l.includes(needle));
  assert.ok(line, `no element with ${needle} in:\n${elements}`);
  return Number(/^\[(\d+)\]/.exec(line)![1]);
}

export const images = (result: CallResult) => result.content.filter((c) => c.type === 'image');

export async function acquire(w: World, args: Record<string, unknown> = { app: SHOP_APP }): Promise<string> {
  const { out } = await call<{ session: string }>(w, 'acquire_device', args);
  return out.session;
}


export const APP_PID = 4242;
export const logLine = (pid: number, level: string, tag: string, msg: string): string => `12-15 21:00:00.123  ${pid}  ${pid} ${level} ${tag}: ${msg}\n`;

/** A fake log capture: startLogCapture writes `initial` to the file; `append` adds lines later. */
export function fakeLogs(initial = ''): { decorate: (app: FakeApp) => void; append: (text: string) => Promise<void>; file: () => string | undefined; stopped: () => number } {
  let file: string | undefined;
  let stops = 0;
  return {
    decorate: (app) => {
      Object.assign(app, {
        startLogCapture: async (p: string) => {
          file = p;
          await writeFile(p, initial);
        },
        stopLogCapture: async () => {
          stops++;
        },
        appProcessIds: async (appId: string) => (appId === SHOP_APP ? [APP_PID] : []),
      });
    },
    append: async (text) => {
      assert.ok(file, 'log capture started');
      await appendFile(file, text);
    },
    file: () => file,
    stopped: () => stops,
  };
}

export const FAKE_MITMDUMP = path.join(path.dirname(fileURLToPath(import.meta.resolve('@apollo-run/network'))), 'test-support', 'fake-mitmdump.js');
