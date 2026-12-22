// Test fixture, not shipped as a bin: the real apollo-mcp process (main(), every built-in tool) with
// fakes where a test machine has nothing real, injected the way the in-process tests inject them
// (RunServiceOptions): a device pool of FakeApp devices, scripted models instead of a provider, and
// a host on which no command exists (diagnose_setup finds no adb). e2e.test.ts spawns it with an argument
// array:
//
//   node e2e-bin.js --workspace <dir> --home <dir> --log <file> [--devices <n>] [--tools <groups>] [--no-model]
//
// `--workspace` is where the server looks for the workspace (as `apollo-run mcp serve --workspace`),
// `--home` holds the user-level config (none: the defaults), `--devices` is how many Android
// emulators the pool has (default 1), `--tools` the tool groups the server exposes (as
// `apollo-run mcp serve --tools`; default all). `--no-model` leaves the scripted models out: no model is
// configured, as on a machine with no API key. Every call the pool gets is appended to `--log` as a
// JSON line, synchronously: the evidence of what was released once the process is gone.
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { FakeApp, SHOP_APP, fakeLlm, reply, type FakeAppSpec, type FakeStep } from '@apollo-run/agent/testing';
import type { DeviceFilter, DeviceInfo, Driver, Runner } from '@apollo-run/devices';
import { main } from '../main.js';
import type { McpPool } from '../runs.js';
import { parseToolGroups } from '../tools/groups.js';

/** The app every fake device runs: a counter (Next adds one) and a PIN field. */
export function e2eApp(): FakeAppSpec {
  return {
    appId: SHOP_APP,
    start: 'main',
    screens: {
      main: {
        render: (app) => [
          { key: 'count', className: 'android.widget.TextView', id: 'count', text: `Count: ${Number(app.data.count ?? 0)}`, bounds: { x: 0, y: 300, width: 1080, height: 120 } },
          {
            key: 'next', className: 'android.widget.Button', id: 'next', text: 'Next', bounds: { x: 60, y: 600, width: 960, height: 140 },
            onTap: (a) => { a.data.count = Number(a.data.count ?? 0) + 1; },
          },
          { key: 'pin', className: 'android.widget.EditText', id: 'pin', hint: 'PIN', field: 'pin', bounds: { x: 60, y: 900, width: 960, height: 140 } },
        ],
      },
    },
  };
}

const probe = new FakeApp(e2eApp());
const NEXT = probe.find('next').index;
const PIN = probe.find('pin').index;
const base = { plan: '[→ step]', think: 'The Next button is on the screen' };
const act = (action: unknown): FakeStep => reply({ ...base, decision: { status: 'act', action } });
const done = (): FakeStep => reply({ ...base, decision: { status: 'done', reason: 'done' } });
const failed = (reason: string): FakeStep => reply({ ...base, decision: { status: 'failed', reason } });
const tapNext = (): FakeStep => act({ type: 'tap', target: { description: 'the Next button', index: NEXT } });

/**
 * The planner's replies per test id. `fail` passes its first step and fails its second; `secret`
 * types the PIN from the env's secrets; `slow` waits for its model until the run is cancelled.
 */
const SCRIPTS: Record<string, () => FakeStep[]> = {
  pass: () => [tapNext(), done()],
  fail: () => [tapNext(), done(), failed('an error banner is shown')],
  secret: () => [act({ type: 'input_text', text: '${secrets.pin}', target: { description: 'the PIN field', index: PIN } }), done()],
  slow: () => ['hang'],
};

const { values } = parseArgs({
  options: { workspace: { type: 'string' }, home: { type: 'string' }, log: { type: 'string' }, devices: { type: 'string', default: '1' }, tools: { type: 'string', multiple: true }, 'no-model': { type: 'boolean', default: false } },
  strict: true,
});
if (!values.workspace || !values.home || !values.log) throw new Error('usage: e2e-bin.js --workspace <dir> --home <dir> --log <file> [--devices <n>] [--tools <groups>]');
/** The devices of the pool: Android emulators emulator-5554, emulator-5556, ... */
const DEVICES: DeviceInfo[] = Array.from({ length: Number(values.devices) }, (_, i) => ({
  id: `emulator-${5554 + 2 * i}`, platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14', state: 'ready',
}));
const logFile = values.log;
const record = (entry: Record<string, unknown>): void => appendFileSync(logFile, `${JSON.stringify(entry)}\n`);

const leases = new Map<string, FakeApp>();
const matches = (d: DeviceInfo, f: DeviceFilter): boolean => (!f.platform || d.platform === f.platform) && (!f.id || d.id === f.id) && (!f.ids || f.ids.includes(d.id));
const pool: McpPool = {
  list: async () => DEVICES,
  leased: () => [...leases.keys()],
  acquire: async (filter) => {
    const device = DEVICES.find((d) => matches(d, filter) && !leases.has(d.id));
    if (!device) throw new Error(`no free device for ${JSON.stringify(filter)}`);
    const app = new FakeApp(e2eApp());
    Object.assign(app, { device: { ...device } });
    leases.set(device.id, app);
    record({ event: 'acquire', device: device.id });
    return app;
  },
  release: async (driver: Driver, options) => {
    for (const [id, d] of leases) if (d === driver) leases.delete(id);
    record({ event: 'release', device: driver.device.id, reset: options?.reset === true });
  },
  releaseAll: async () => {
    record({ event: 'releaseAll', leased: [...leases.keys()] });
  },
};

/** A host where no program exists: every command fails as a missing executable does. */
const noHost: Runner = async (file) => {
  throw Object.assign(new Error(`spawn ${path.basename(file)} ENOENT`), { code: 'ENOENT' });
};

main({
  cwd: values.workspace,
  toolGroups: parseToolGroups(values.tools ?? []),
  runs: {
    createPool: (options) => {
      record({ event: 'createPool', closeTimeoutMs: options.closeTimeoutMs });
      return pool;
    },
    ...(values['no-model'] ? {} : { llm: (_config, meter, test) => fakeLlm({ planner: SCRIPTS[test.id]?.() ?? [] }, { meter }).llm }),
    testOptions: { graceMs: 50 },
    userConfigPath: path.join(values.home, 'config.yaml'),
    doctor: { run: noHost, hostPlatform: 'linux', nodeVersion: process.versions.node, timeoutMs: 5_000 },
  },
});
