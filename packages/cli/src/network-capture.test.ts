// `apollo-run run --capture-network` end to end with injected deps: a fake mitmdump (@apollo-run/network's
// test support), a FakeApp that makes a request through the proxy it is pointed at, and a scripted
// fake planner (add-network-capture, task 4.3).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import * as http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FakeApp, SHOP_APP, fakeLlm, reply, type FakeAppSpec } from '@apollo-run/agent/testing';
import type { Driver } from '@apollo-run/devices';
import { RUN_USAGE } from './help.js';
import { main, type CliDeps, type CliPool } from './main.js';
import { parseRunArgs } from './run-command.js';

const FAKE_MITMDUMP = path.join(path.dirname(fileURLToPath(import.meta.resolve('@apollo-run/network'))), 'test-support', 'fake-mitmdump.js');

const spec: FakeAppSpec = {
  appId: SHOP_APP,
  start: 'main',
  screens: {
    main: { render: () => [{ key: 'hello', className: 'android.widget.TextView', id: 'hello', text: 'Hello', bounds: { x: 0, y: 200, width: 1080, height: 120 } }] },
  },
};
const done = () => reply({ plan: '[→ step]', think: 'thinking', decision: { status: 'done', reason: 'done' } });

/** An Android FakeApp that, once pointed at a proxy, fetches `url` through it with a bearer token. */
class ProxiedApp extends FakeApp {
  readonly log: string[] = [];
  /** Runs once the request through the proxy is done (a test's hook into the middle of the run). */
  afterRequest: () => Promise<void> = async () => {};
  constructor(private readonly url: string) {
    super(spec);
  }
  async attachProxy(opts: { port: number; caCertPath?: string }): Promise<void> {
    this.log.push(`attach:${opts.caCertPath ? 'ca' : 'no-ca'}`);
    await new Promise<void>((resolve, reject) => {
      const u = new URL(this.url);
      const req = http.request({ host: '127.0.0.1', port: opts.port, method: 'GET', path: this.url, headers: { host: u.host, authorization: 'Bearer abc-secret-token' } }, (res) => {
        res.resume();
        res.on('end', () => resolve());
      });
      req.on('error', reject);
      req.end();
    });
    await this.afterRequest();
  }
  async detachProxy(): Promise<void> {
    this.log.push('detach');
  }
}

async function upstream(t: { after(fn: () => Promise<void>): void }): Promise<string> {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ access_token: 'tok-from-server-123', ok: true }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}/api/profile`;
}

interface World { root: string; tmpRoot: string; app: ProxiedApp; signals: EventEmitter; acquired: () => number; deps: Partial<CliDeps>; stdout: { text: string }; stderr: { text: string } }

async function world(t: { after(fn: () => Promise<void>): void }, command = process.execPath, mode = ''): Promise<World> {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-cli-net-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'proj');
  const home = path.join(dir, 'home');
  const tmpRoot = path.join(dir, 'tmp');
  await mkdir(path.join(root, '.apollo', 'tests'), { recursive: true });
  await mkdir(home, { recursive: true });
  await mkdir(tmpRoot, { recursive: true });
  await writeFile(path.join(root, '.apollo', 'tests', 'a.yaml'), 'name: a\nsteps:\n  - Look at the screen\n');
  const app = new ProxiedApp(await upstream(t));
  let acquired = 0;
  const pool: CliPool = {
    list: async () => [],
    acquire: async () => { acquired++; return app as Driver; },
    release: async () => {},
  };
  const stdout = { text: '', write(s: string) { this.text += s; } };
  const stderr = { text: '', write(s: string) { this.text += s; } };
  const signals = new EventEmitter();
  const deps: Partial<CliDeps> = {
    cwd: root,
    env: {},
    home,
    stdout,
    stderr,
    signals,
    exit: () => {},
    createPool: () => pool,
    llm: (_config, meter) => fakeLlm({ planner: [done()] }, { meter }).llm,
    testOptions: { graceMs: 50 },
    networkCapture: {
      command,
      commandArgs: command === process.execPath ? [FAKE_MITMDUMP] : [],
      env: { ...process.env, FAKE_MITM_MODE: mode },
      tmpRoot,
      exitTarget: new EventEmitter() as never,
    },
  };
  return { root, tmpRoot, app, signals, acquired: () => acquired, deps, stdout, stderr };
}

test('parseRunArgs: --capture-network sets captureNetwork; usage names it and mitmdump', () => {
  assert.equal(parseRunArgs(['--capture-network']).captureNetwork, true);
  assert.equal(parseRunArgs([]).captureNetwork, undefined);
  assert.match(RUN_USAGE, /--capture-network/);
  assert.match(RUN_USAGE, /mitmdump/);
});

test('--capture-network: each test gets a redacted network.har, listed in the reports; the proxy is reset and nothing is left in tmp', async (t) => {
  const w = await world(t);
  const code = await main(['run', '--capture-network'], w.deps);
  assert.equal(code, 0, w.stderr.text + w.stdout.text);
  assert.deepEqual(w.app.log, ['attach:ca', 'detach']);

  const har = await readFile(path.join(w.root, 'artifacts', 'tests', 'a', 'network.har'), 'utf8');
  assert.match(har, /\/api\/profile/);
  assert.doesNotMatch(har, /abc-secret-token/, 'bearer token masked');
  assert.doesNotMatch(har, /tok-from-server-123/, 'access_token in the body masked');

  const summary = JSON.parse(await readFile(path.join(w.root, 'artifacts', 'summary.json'), 'utf8')) as { tests: { artifacts: string[] }[] };
  assert.ok(summary.tests[0]!.artifacts.includes('artifacts/tests/a/network.har'), JSON.stringify(summary.tests[0]!.artifacts));
  const events = (await readFile(path.join(w.root, 'artifacts', 'tests', 'a', 'events.jsonl'), 'utf8')).trim().split('\n');
  const result = JSON.parse(events.at(-1)!) as { result: { network?: { har?: string; total: number } } };
  assert.equal(result.result.network?.har, 'network.har');
  assert.equal(result.result.network?.total, 1);

  assert.deepEqual(await readdir(w.tmpRoot), [], 'the run CA and raw HARs are removed');
});

test('--capture-network without mitmdump: a config problem before any device is leased, exit 2, with how to install it', async (t) => {
  const w = await world(t, '/nonexistent/mitmdump');
  const code = await main(['run', '--capture-network'], w.deps);
  assert.equal(code, 2);
  assert.match(w.stderr.text, /apollo-run run: network capture needs mitmdump: .*was not found\. Install mitmproxy/);
  assert.equal(w.acquired(), 0);
});

test('--capture-network --platform ios is a config problem: an iOS simulator shares the host network', async (t) => {
  const w = await world(t);
  const code = await main(['run', '--capture-network', '--platform', 'ios'], w.deps);
  assert.equal(code, 2);
  assert.match(w.stderr.text, /apollo-run run: --capture-network works on Android devices only/);
  assert.equal(w.acquired(), 0);
});

test('without --capture-network no proxy is attached and no network.har is written', async (t) => {
  const w = await world(t);
  assert.equal(await main(['run'], w.deps), 0, w.stderr.text);
  assert.deepEqual(w.app.log, []);
  await assert.rejects(readFile(path.join(w.root, 'artifacts', 'tests', 'a', 'network.har')));
});

test('--capture-network: mitmdump crashing mid-test is a network problem (exit 3); a HAR from an earlier run is removed, not listed', async (t) => {
  const w = await world(t, process.execPath, 'crash');
  const stale = path.join(w.root, 'artifacts', 'tests', 'a', 'network.har');
  await mkdir(path.dirname(stale), { recursive: true });
  await writeFile(stale, '{"log":{"entries":[]}}');
  w.app.afterRequest = () => new Promise((r) => setTimeout(r, 800));
  const code = await main(['run', '--capture-network'], w.deps);
  assert.equal(code, 3, w.stderr.text);
  assert.match(w.stderr.text, /apollo-run run: network capture of test a: /);
  await assert.rejects(readFile(stale), 'the stale HAR is gone');
  const summary = JSON.parse(await readFile(path.join(w.root, 'artifacts', 'summary.json'), 'utf8')) as { tests: { status: string; artifacts: string[] }[] };
  assert.equal(summary.tests[0]!.status, 'passed', 'the test keeps its status');
  assert.ok(!summary.tests[0]!.artifacts.some((a) => a.endsWith('network.har')), JSON.stringify(summary.tests[0]!.artifacts));
  assert.deepEqual(w.app.log, ['attach:ca', 'detach']);
  assert.deepEqual(await readdir(w.tmpRoot), []);
});

test('--capture-network: Ctrl-C mid-test cancels the run, resets the proxy and removes the CA and raw HARs', async (t) => {
  const w = await world(t);
  w.app.afterRequest = async () => { w.signals.emit('SIGINT'); };
  const code = await main(['run', '--capture-network'], w.deps);
  assert.equal(code, 4, w.stderr.text + w.stdout.text);
  assert.match(w.stderr.text, /^apollo-run run: the run was cancelled/m);
  assert.doesNotMatch(w.stdout.text, /run cancelled|exit code/);
  assert.deepEqual(w.app.log, ['attach:ca', 'detach']);
  assert.deepEqual(await readdir(w.tmpRoot), [], 'nothing left in tmp');
});
