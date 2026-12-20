// `apollo-run run` with a multi-device test, end to end with injected deps: two FakeApps sharing a
// fake chat server, a scripted fake planner, a pool with acquireMany (add-multi-device-flows).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FakeApp, SHOP_APP, fakeLlm, reply, type FakeAppSpec, type FakeStep } from '@apollo-run/agent/testing';
import { DeviceResetError, SignalCleanup, type DeviceFilter, type DeviceInfo, type Driver, type InstallAppOptions, type InstalledApp } from '@apollo-run/devices';
import { promptText } from '@apollo-run/providers/testing';
import { main, type CliDeps, type CliPool } from './main.js';

/** What both phones talk to. */
interface Server { code: string; messages: string[] }

/** Alice shows a pairing code and can send a message; Bob pairs with the code and sees messages. */
function chatApp(server: Server, who: 'alice' | 'bob'): FakeAppSpec {
  const alice = (): ReturnType<FakeAppSpec['screens'][string]['render']> => [
    { key: 'code', className: 'android.widget.TextView', id: 'code', text: server.code, bounds: { x: 0, y: 100, width: 1080, height: 120 } },
    { key: 'send', className: 'android.widget.Button', id: 'send', text: 'Send hello', bounds: { x: 60, y: 600, width: 960, height: 140 }, onTap: () => { server.messages.push('hello'); } },
  ];
  const bob = (app: FakeApp): ReturnType<FakeAppSpec['screens'][string]['render']> => [
    { key: 'pair', className: 'android.widget.EditText', id: 'pair', field: 'pair', hint: 'Pairing code', bounds: { x: 60, y: 300, width: 960, height: 140 } },
    {
      key: 'go', className: 'android.widget.Button', id: 'go', text: 'Pair', bounds: { x: 60, y: 500, width: 960, height: 140 },
      onTap: (a) => { a.data.paired = a.fields.pair === server.code; },
    },
    ...(app.data.paired ? [{ key: 'ok', className: 'android.widget.TextView', id: 'ok', text: 'Paired', bounds: { x: 0, y: 700, width: 1080, height: 120 } }] : []),
    { key: 'last', className: 'android.widget.TextView', id: 'last', text: server.messages.at(-1) ?? 'No messages', bounds: { x: 0, y: 900, width: 1080, height: 120 } },
  ];
  return { appId: SHOP_APP, start: 'main', screens: { main: { render: who === 'alice' ? () => alice() : bob } } };
}

const base = { plan: '[→ step]', think: 'thinking' };
const act = (action: unknown): FakeStep => reply({ ...base, decision: { status: 'act', action } });
const done = (): FakeStep => reply({ ...base, decision: { status: 'done', reason: 'done' } });

class Capture {
  text = '';
  write(s: string): void { this.text += s; }
}

const CHAT_TEST = [
  'name: Pair and chat',
  'devices: { alice: {}, bob: {} }',
  'steps:',
  '  - { on: alice, remember: { as: code, text_of: "id:code" } }',
  '  - { on: bob, do: "Type ${memory.code} into the pairing field and tap Pair" }',
  '  - { on: bob, assert: { visible: "Paired" } }',
  '  - { on: alice, do: "Send hello" }',
  '  - { on: bob, assert: { text_equals: { target: "id:last", value: hello } } }',
  '',
].join('\n');

async function world(t: { after(fn: () => Promise<void>): void }, files: Record<string, string>) {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-cli-multi-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'proj');
  const home = path.join(dir, 'home');
  await mkdir(path.join(root, '.apollo', 'tests'), { recursive: true });
  await mkdir(home, { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), text);
  }
  const server: Server = { code: 'X7-42', messages: [] };
  const alice = new FakeApp(chatApp(server, 'alice'));
  const bob = new FakeApp(chatApp(server, 'bob'));
  const leases: DeviceFilter[][] = [];
  const released: Driver[] = [];
  const pool: CliPool = {
    // The devices as they are when the run is planned (a test may change them before it leases).
    list: async () => [alice.device, bob.device],
    acquire: async () => { throw new Error('acquire is not used for multi-device tests'); },
    acquireMany: async (filters) => { leases.push([...filters]); return [alice, bob]; },
    release: async (d) => { released.push(d); },
  };
  const stdout = new Capture();
  const stderr = new Capture();
  const pa = (k: string) => alice.find(k).index;
  const pb = (k: string) => bob.find(k).index;
  const planner = [
    // bob: type the code alice showed, tap Pair, done.
    act({ type: 'input_text', text: 'X7-42', clear: true, target: { description: 'the pairing field', index: pb('pair') } }),
    act({ type: 'tap', target: { description: 'the Pair button', index: pb('go') } }),
    done(),
    // alice: send.
    act({ type: 'tap', target: { description: 'the Send button', index: pa('send') } }),
    done(),
  ];
  let calls: { options: { prompt: unknown } }[] = [];
  const deps: Partial<CliDeps> = {
    cwd: root, env: {}, home, stdout, stderr, signals: new EventEmitter(), exit: () => {},
    createPool: () => pool,
    llm: (_config, meter) => {
      const f = fakeLlm({ planner }, { meter });
      calls = f.calls as typeof calls;
      return f.llm;
    },
    testOptions: { graceMs: 50, assertionTimeoutMs: 500 },
  };
  return { root, deps, stdout, stderr, alice, bob, server, leases, released, calls: () => calls };
}

test('apollo-run run: a two-device test pairs with a remembered code and chats, each step on its device', async (t) => {
  const w = await world(t, { '.apollo/tests/chat.yaml': CHAT_TEST });
  const code = await main(['run'], w.deps);
  assert.equal(code, 0, w.stderr.text + w.stdout.text);
  assert.deepEqual(w.leases, [[{}, {}]], 'one acquireMany for both roles');
  assert.deepEqual(new Set(w.released), new Set([w.alice, w.bob]), 'both devices released');
  assert.equal(w.bob.data.paired, true);
  assert.deepEqual(w.server.messages, ['hello']);
  assert.equal(w.alice.performed.filter((a) => a.type === 'input_text').length, 0, 'alice typed nothing');
  assert.ok(w.bob.performed.some((a) => a.type === 'input_text' && a.text === 'X7-42'));
  // The planner saw the remembered code in bob's goal.
  assert.ok(w.calls().map((c) => promptText(c as never)).some((p) => p.includes('Type X7-42 into the pairing field')));
  const events = (await readFile(path.join(w.root, 'artifacts', 'tests', 'chat', 'events.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as { type: string; step?: { device?: string; kind?: string } });
  const ends = events.filter((e) => e.type === 'step-end').map((e) => `${e.step!.device}:${e.step!.kind}`);
  assert.deepEqual(ends, ['alice:remember', 'bob:action', 'bob:assert', 'alice:action', 'bob:assert']);
});

test('apollo-run run: a failed assertion on bob fails the test (exit 1) and both devices are released', async (t) => {
  const w = await world(t, { '.apollo/tests/chat.yaml': CHAT_TEST.replace('value: hello', 'value: bye') });
  assert.equal(await main(['run'], w.deps), 1, w.stderr.text + w.stdout.text);
  assert.deepEqual(new Set(w.released), new Set([w.alice, w.bob]));
  const junit = await readFile(path.join(w.root, 'artifacts', 'junit.xml'), 'utf8');
  assert.match(junit, /<failure/);
});

test('apollo-run run: a multi-device test needs one --device per role; --platform pins unpinned roles', async (t) => {
  const w = await world(t, { '.apollo/tests/chat.yaml': CHAT_TEST });
  assert.equal(await main(['run', '--device', 'emulator-5554'], w.deps), 3);
  assert.match(await readFile(path.join(w.root, 'artifacts', 'junit.xml'), 'utf8'), /--device names 1; name one --device per role, or none/);
  assert.equal(w.leases.length, 0);
  const both = await world(t, { '.apollo/tests/chat.yaml': CHAT_TEST });
  assert.equal(await main(['run', '--device', 'emulator-5554', '--device', 'emulator-5556'], both.deps), 0, both.stderr.text);
  assert.equal(both.leases.length, 1);
  for (const f of both.leases[0]!) assert.deepEqual((f as { ids?: string[] }).ids, ['emulator-5554', 'emulator-5556']);
  const w2 = await world(t, { '.apollo/tests/chat.yaml': CHAT_TEST.replace('bob: {}', 'bob: { platform: android }') });
  assert.equal(await main(['run', '--platform', 'android'], w2.deps), 0, w2.stderr.text);
  assert.deepEqual(w2.leases, [[{ platform: 'android' }, { platform: 'android' }]]);
});

test('apollo-run run: --platform skips a test with a role pinned to the other platform', async (t) => {
  const w = await world(t, { '.apollo/tests/chat.yaml': CHAT_TEST.replace('bob: {}', 'bob: { platform: ios }') });
  // Nothing else runs, so the run is empty (exit 2), but the skip is reported with its reason.
  assert.equal(await main(['run', '--platform', 'android'], w.deps), 2, w.stderr.text);
  assert.match(w.stdout.text, /skipped chat: device role "bob" runs on ios; the run is limited to android/);
  assert.equal(w.leases.length, 0);
});

test('apollo-run run: a pool without acquireMany cannot run a multi-device test (exit 3); a failed release names the role', async (t) => {
  const w = await world(t, { '.apollo/tests/chat.yaml': CHAT_TEST });
  /** The fake pool ignores where drivers would register for signals. */
  const signals = new SignalCleanup(new EventEmitter(), () => {});
  const pool = w.deps.createPool!({ signals });
  w.deps.createPool = () => ({ list: pool.list, acquire: pool.acquire, release: pool.release });
  assert.equal(await main(['run'], w.deps), 3);
  assert.match(await readFile(path.join(w.root, 'artifacts', 'junit.xml'), 'utf8'), /cannot lease several devices for one test/);

  const w2 = await world(t, { '.apollo/tests/chat.yaml': CHAT_TEST });
  const p2 = w2.deps.createPool!({ signals });
  w2.deps.createPool = () => ({ ...p2, acquireMany: p2.acquireMany!, release: async (d) => { if (d === w2.bob) throw new Error('dispose failed'); } });
  assert.equal(await main(['run'], w2.deps), 3);
  assert.match(w2.stderr.text, /problem \(device\): .*bob \(fake-1\): dispose failed/);
});

test('apollo-run run: a multi-device test that stopped part-way resets every role\'s device; a failed reset is a warning naming the role', async (t) => {
  /** The fake pool ignores where drivers would register for signals. */
  const signals = new SignalCleanup(new EventEmitter(), () => {});
  // A pass gives both devices back as they are.
  const ok = await world(t, { '.apollo/tests/chat.yaml': CHAT_TEST });
  const okLog: string[] = [];
  const okPool = ok.deps.createPool!({ signals });
  ok.deps.createPool = () => ({ ...okPool, acquireMany: okPool.acquireMany!, release: async (d, o) => { okLog.push(`${d === ok.alice ? 'alice' : 'bob'}${o?.reset ? ' reset' : ''}`); } });
  assert.equal(await main(['run'], ok.deps), 0, ok.stderr.text + ok.stdout.text);
  assert.deepEqual(okLog.sort(), ['alice', 'bob']);

  // The planner has no reply for bob's step: an error, so both devices are reset. Bob's reset fails
  // (quarantined, a warning naming the role); alice's cleanup fails (a warning); neither is a problem.
  const w = await world(t, { '.apollo/tests/chat.yaml': CHAT_TEST });
  w.deps.llm = (_config, meter) => fakeLlm({ planner: [] }, { meter }).llm;
  (w.bob as { device: DeviceInfo }).device = { ...w.bob.device, id: 'emu-bob' };
  const log: string[] = [];
  const pool = w.deps.createPool!({ signals });
  w.deps.createPool = () => ({
    ...pool,
    acquireMany: pool.acquireMany!,
    release: async (d, o) => {
      log.push(`${d === w.alice ? 'alice' : 'bob'}${o?.reset ? ' reset' : ''}`);
      if (d === w.bob) throw new DeviceResetError('emu-bob', 'adb: device offline');
      throw new AggregateError([new Error('logcat stop failed')], 'dispose fake-1: logcat stop failed');
    },
  });
  assert.equal(await main(['run'], w.deps), 3, w.stderr.text + w.stdout.text);
  assert.deepEqual(log.sort(), ['alice reset', 'bob reset']);
  assert.match(w.stderr.text, /^warning: device bob \(emu-bob\) is quarantined after test chat, later tests do not use it: reset of emu-bob failed: adb: device offline$/m);
  assert.match(w.stderr.text, /^warning: releasing device alice \(fake-1\) after test chat: dispose fake-1: logcat stop failed$/m);
  assert.doesNotMatch(w.stderr.text, /problem \(device\)/);
});

test('apollo-run run: a test with one platforms: entry pins unpinned roles; each role gets its platform\'s app id', async (t) => {
  const w = await world(t, {
    '.apollo/tests/chat.yaml': CHAT_TEST.replace('devices:', 'platforms: [android]\ndevices:'),
    '.apollo/env/dev.yaml': `app:\n  android: ${SHOP_APP}\n  ios: com.example.ios\n`,
  });
  assert.equal(await main(['run'], w.deps), 0, w.stderr.text + w.stdout.text);
  assert.deepEqual(w.leases, [[{ platform: 'android' }, { platform: 'android' }]]);
});

// ---- app install across a multi-device lease: every role's device, once per device per run ----

const IOS_CHAT_ENV = `app:\n  ios: ${SHOP_APP}\napp_file:\n  ios: ../../build/Shop.app\n`;

/**
 * Turns alice and bob into iOS devices with their own ids whose drivers can install apps; each
 * install and each first use is logged (`install <id>`, `use <id>`). `fail` names a device whose install throws.
 */
function installable(w: Awaited<ReturnType<typeof world>>, fail?: string) {
  const log: string[] = [];
  const calls: { id: string; path: string; opts: InstallAppOptions | undefined }[] = [];
  for (const [app, id] of [[w.alice, 'sim-alice'], [w.bob, 'sim-bob']] as const) {
    (app as { device: DeviceInfo }).device = { id, platform: 'ios', kind: 'simulator', name: `Sim ${id}`, osVersion: '18.0' };
    const waitForStable = app.waitForStable.bind(app);
    app.waitForStable = (opts) => { log.push(`use ${id}`); return waitForStable(opts); };
    const observe = app.observe.bind(app);
    app.observe = (signal) => { log.push(`use ${id}`); return observe(signal); };
    (app as Driver).installApp = async (file, opts): Promise<InstalledApp> => {
      log.push(`install ${id}`);
      calls.push({ id, path: file, opts });
      await new Promise((r) => setTimeout(r, 5));
      if (id === fail) throw new Error(`no space left on ${id}`);
      return { appId: SHOP_APP, version: '2.4.0', build: '311' };
    };
  }
  return { log, calls };
}

test('apollo-run run: a multi-device test installs app_file on every role\'s device before either is used; --no-install skips it', async (t) => {
  const w = await world(t, { '.apollo/tests/chat.yaml': CHAT_TEST, '.apollo/env/dev.yaml': IOS_CHAT_ENV, 'build/Shop.app/Info.plist': 'plist' });
  const { log, calls } = installable(w);
  assert.equal(await main(['run'], w.deps), 0, w.stderr.text + w.stdout.text);
  assert.deepEqual(calls.map((c) => c.id).sort(), ['sim-alice', 'sim-bob']);
  for (const c of calls) {
    assert.equal(c.path, path.join(w.root, 'build', 'Shop.app'), 'app_file, resolved from the env file');
    assert.equal(c.opts?.expectedAppId, SHOP_APP);
    assert.ok(c.opts?.signal instanceof AbortSignal, 'the run signal is passed');
  }
  const firstUse = Math.min(log.indexOf('use sim-alice'), log.indexOf('use sim-bob'));
  assert.ok(firstUse > log.lastIndexOf('install sim-bob') && firstUse > log.lastIndexOf('install sim-alice'), log.join(', '));
  assert.equal((w.stdout.text.match(/^installed com\.example\.shop 2\.4\.0 \(311\) on Sim sim-(alice|bob) \(sim-\1\)$/gm) ?? []).length, 2, w.stdout.text);
  assert.doesNotMatch(w.stderr.text, /install/);

  // --no-install leaves both devices alone.
  const w2 = await world(t, { '.apollo/tests/chat.yaml': CHAT_TEST, '.apollo/env/dev.yaml': IOS_CHAT_ENV, 'build/Shop.app/Info.plist': 'plist' });
  const second = installable(w2);
  assert.equal(await main(['run', '--no-install'], w2.deps), 0, w2.stderr.text + w2.stdout.text);
  assert.deepEqual(second.calls, []);
  assert.doesNotMatch(w2.stdout.text, /^installed /m);
});

test('apollo-run run: a failed install on one role\'s device makes the multi-device test an infra error; both devices are given back unused', async (t) => {
  const w = await world(t, { '.apollo/tests/chat.yaml': CHAT_TEST, '.apollo/env/dev.yaml': IOS_CHAT_ENV, 'build/Shop.app/Info.plist': 'plist' });
  const { log } = installable(w, 'sim-bob');
  assert.equal(await main(['run'], w.deps), 3, w.stderr.text + w.stdout.text);
  assert.deepEqual(log.filter((l) => l.startsWith('install')).sort(), ['install sim-alice', 'install sim-bob']);
  assert.deepEqual(log.filter((l) => l.startsWith('use')), [], 'no step ran');
  assert.deepEqual(new Set(w.released), new Set([w.alice, w.bob]), 'both devices released');
  const warnings = w.stderr.text.match(/^warning: app_file\.ios could not be installed on Sim sim-bob \(sim-bob\): no space left on sim-bob; tests on this device are not run$/gm) ?? [];
  assert.equal(warnings.length, 1, w.stderr.text);
  const summary = JSON.parse(await readFile(path.join(w.root, 'artifacts', 'summary.json'), 'utf8')) as { tests: { id: string; status: string; reason: string | null }[] };
  assert.deepEqual(summary.tests.map((x) => [x.id, x.status, x.reason]), [['chat', 'error', 'infra']]);
});
