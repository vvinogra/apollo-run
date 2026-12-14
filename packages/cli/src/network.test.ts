// `appolo run --capture-network` (openspec/changes/add-network-capture): a fake mitmdump
// (@appolo/network test-support) proxies real HTTP requests a fake device makes once its proxy is
// set, and the run writes a redacted network.har per test, lists it as an artifact and puts the
// summary on the result line.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import * as http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FakeApp, SHOP_APP, fakeLlm, reply, type FakeAppSpec } from '@appolo/agent/testing';
import type { Driver } from '@appolo/devices';
import { main, parseRunArgs, type CliDeps, type CliPool } from './main.js';
import { NETWORK_HAR_FILE, RunNetworkCapture } from './network.js';

const FAKE_MITMDUMP = fileURLToPath(import.meta.resolve('@appolo/network/dist/test-support/fake-mitmdump.js'));
const fakeCommand = { command: process.execPath, commandArgs: [FAKE_MITMDUMP], env: { ...process.env, FAKE_MITM_MODE: '' }, signalCleanup: null };

const app: FakeAppSpec = { appId: SHOP_APP, start: 'main', screens: { main: { render: () => [] } } };
const done = () => reply({ plan: '[→ step]', think: 'thinking', decision: { status: 'done', reason: 'done' } });

/** A local server standing in for the app's backend. */
async function upstream(t: { after(fn: () => Promise<void>): void }): Promise<number> {
  const server = http.createServer((req, res) => {
    res.writeHead(req.url?.startsWith('/missing') ? 404 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ access_token: 'tok-from-server-123', ok: true }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  return (server.address() as { port: number }).port;
}

/** An HTTP request through the proxy on `proxyPort`, as an app on the device would make it. */
function viaProxy(proxyPort: number, url: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxyPort, method: 'GET', path: url, headers: { host: new URL(url).host, ...headers } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', reject);
    req.end();
  });
}

/**
 * A fake Android device whose app calls the backend as soon as a proxy is set: one request with
 * the env's secret in its query and a bearer token, and one that gets a 404.
 */
function proxiedDevice(backend: number, secret: string, log: string[]): Driver {
  const d = new FakeApp(app) as FakeApp & Pick<Driver, 'attachProxy' | 'detachProxy'>;
  d.attachProxy = async ({ port, caCertPath }) => {
    log.push(`attach:${caCertPath && existsSync(caCertPath) ? 'ca' : 'no-ca'}`);
    await viaProxy(port, `http://127.0.0.1:${backend}/api/login?key=${secret}`, { authorization: 'Bearer abc-bearer-999' });
    await viaProxy(port, `http://127.0.0.1:${backend}/missing`);
  };
  d.detachProxy = async () => { log.push('detach'); };
  return d;
}

async function workspace(t: { after(fn: () => Promise<void>): void }, files: Record<string, string>) {
  const dir = await mkdtemp(path.join(tmpdir(), 'appolo-cli-net-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'proj');
  const home = path.join(dir, 'home');
  await mkdir(home, { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), text);
  }
  const out = { text: '', write(s: string) { this.text += s; } };
  const err = { text: '', write(s: string) { this.text += s; } };
  return { dir, root, home, out, err };
}

function deps(w: Awaited<ReturnType<typeof workspace>>, pool: CliPool, extra: Partial<CliDeps> = {}): Partial<CliDeps> {
  return {
    cwd: w.root, env: { API_KEY: 'sk-live-0123456789' }, home: w.home, stdout: w.out, stderr: w.err, signals: new EventEmitter(),
    exit: () => {}, createPool: () => pool,
    llm: (_c, meter) => fakeLlm({ planner: [done()] }, { meter }).llm,
    testOptions: { graceMs: 50 },
    networkCapture: { ...fakeCommand, tmpRoot: w.dir },
    ...extra,
  };
}

const FILES = {
  '.appolo/env/dev.yaml': 'secrets:\n  api_key: ${API_KEY}\n',
  '.appolo/tests/a.yaml': 'name: A\nsteps:\n  - Open the app\n',
};

test('parseRunArgs: --capture-network', () => {
  assert.equal(parseRunArgs(['--capture-network']).captureNetwork, true);
  assert.equal(parseRunArgs([]).captureNetwork, false);
});

test('--capture-network writes a redacted network.har per test, lists it as an artifact and reports its summary', async (t) => {
  const w = await workspace(t, FILES);
  const backend = await upstream(t);
  const log: string[] = [];
  const pool: CliPool = { list: async () => [], acquire: async () => proxiedDevice(backend, 'sk-live-0123456789', log), release: async () => {} };
  const code = await main(['run', '--capture-network', '--artifacts', 'out'], deps(w, pool));
  assert.equal(code, 0, w.err.text + w.out.text);
  assert.deepEqual(log, ['attach:ca', 'detach']);

  const testDir = path.join(w.root, 'out', 'tests', 'a');
  const harPath = path.join(testDir, NETWORK_HAR_FILE);
  assert.equal(statSync(harPath).mode & 0o777, 0o600);
  const harText = await readFile(harPath, 'utf8');
  assert.doesNotMatch(harText, /sk-live-0123456789/, 'the env secret is replaced');
  assert.doesNotMatch(harText, /abc-bearer-999/, 'the bearer token is masked');
  assert.doesNotMatch(harText, /tok-from-server-123/, 'the access_token in the body is masked');
  assert.match(harText, /key=\$\{secrets\.api_key\}/);
  const har = JSON.parse(harText) as { log: { entries: { request: { url: string }; response: { status: number } }[] } };
  assert.deepEqual(har.log.entries.map((e) => e.response.status), [200, 404]);

  const lines = (await readFile(path.join(testDir, 'events.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as { type: string; result?: { network?: Record<string, unknown> } });
  const network = lines.at(-1)!.result!.network!;
  assert.equal(network.har, NETWORK_HAR_FILE);
  assert.equal(network.total, 2);
  assert.equal(network.failed, 1);
  assert.equal(network.problem, undefined);
  assert.deepEqual(network.byHost, { [`127.0.0.1:${backend}`]: 2 });

  const summary = JSON.parse(await readFile(path.join(w.root, 'out', 'summary.json'), 'utf8')) as { tests: { artifacts: string[] }[] };
  assert.ok(summary.tests[0]!.artifacts.includes('out/tests/a/network.har'), JSON.stringify(summary.tests[0]!.artifacts));
  // No raw HAR or CA key is left behind.
  assert.deepEqual((await readdir(w.dir)).filter((f) => f.startsWith('appolo-')), []);
});

test('--capture-network without mitmdump: exit 2 before any device is leased, with the install hint', async (t) => {
  const w = await workspace(t, FILES);
  let leased = 0;
  const pool: CliPool = { list: async () => [], acquire: async () => { leased++; return new FakeApp(app); }, release: async () => {} };
  const code = await main(['run', '--capture-network'], deps(w, pool, { networkCapture: { command: path.join(w.dir, 'no-such-mitmdump'), signalCleanup: null } }));
  assert.equal(code, 2);
  assert.equal(leased, 0);
  assert.match(w.err.text, /problem \(config\): network capture needs mitmdump: .*was not found.*pipx install mitmproxy/);
});

test('a device that cannot route through the proxy (iOS) is an infra error for that test', async (t) => {
  const w = await workspace(t, FILES);
  const ios = new FakeApp(app) as FakeApp & { device: { platform: string } };
  Object.defineProperty(ios, 'device', { value: { ...ios.device, platform: 'ios', kind: 'simulator' } });
  const pool: CliPool = { list: async () => [], acquire: async () => ios, release: async () => {} };
  const code = await main(['run', '--capture-network', '--artifacts', 'out'], deps(w, pool));
  assert.equal(code, 2);
  const lines = (await readFile(path.join(w.root, 'out', 'tests', 'a', 'events.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as { result?: { reason?: string; message?: string } });
  assert.equal(lines.at(-1)!.result!.reason, 'infra');
  assert.match(lines.at(-1)!.result!.message ?? '', /network capture could not start: .*Android only/);
});

test('a mitmdump that crashes mid-test: the test keeps its status, the capture problem is a run problem (exit 2)', async (t) => {
  const w = await workspace(t, FILES);
  let calls = 0;
  const log: string[] = [];
  const pool: CliPool = { list: async () => [], acquire: async () => {
    const d = new FakeApp(app) as FakeApp & Pick<Driver, 'attachProxy' | 'detachProxy'>;
    // Wait for the fake to crash (FAKE_MITM_MODE=crash exits 300 ms after listening).
    d.attachProxy = async () => { calls++; await new Promise((r) => setTimeout(r, 600)); };
    d.detachProxy = async () => { log.push('detach'); };
    return d;
  }, release: async () => {} };
  // The warm-up must work: the crash mode only kicks in for the test's own mitmdump.
  const run = await RunNetworkCapture.open({ ...fakeCommand, tmpRoot: w.dir });
  await run.dispose();
  const code = await main(['run', '--capture-network', '--artifacts', 'out'], deps(w, pool, {
    networkCapture: { ...fakeCommand, env: { ...process.env, FAKE_MITM_MODE: 'crash' }, tmpRoot: w.dir, capture: { readyGraceMs: 10 } },
  }));
  assert.equal(calls, 1);
  assert.deepEqual(log, ['detach'], 'the proxy is reset even so');
  assert.equal(code, 2, w.err.text);
  assert.match(w.err.text, /problem \(network\): network capture of test a: mitmdump exited during the test \(code 5\)/);
  const lines = (await readFile(path.join(w.root, 'out', 'tests', 'a', 'events.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as { result?: { status?: string } });
  assert.equal(lines.at(-1)!.result!.status, 'passed');
});

test('an attach that fails stops mitmdump and leaves no temp files; the test is an infra error', async (t) => {
  const w = await workspace(t, FILES);
  const pool: CliPool = { list: async () => [], acquire: async () => {
    const d = new FakeApp(app) as FakeApp & Pick<Driver, 'attachProxy' | 'detachProxy'>;
    d.attachProxy = async () => { throw new Error('adb reverse refused'); };
    d.detachProxy = async () => {};
    return d;
  }, release: async () => {} };
  const code = await main(['run', '--capture-network', '--artifacts', 'out'], deps(w, pool));
  assert.equal(code, 2);
  const lines = (await readFile(path.join(w.root, 'out', 'tests', 'a', 'events.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as { result?: { reason?: string; message?: string } });
  assert.equal(lines.at(-1)!.result!.reason, 'infra');
  assert.match(lines.at(-1)!.result!.message ?? '', /network capture could not start: adb reverse refused/);
  assert.deepEqual((await readdir(w.dir)).filter((f) => f.startsWith('appolo-')), [], 'no raw HAR dir or CA left');
});

test('dispose kills a capture whose finish was abandoned, and the session writes nothing afterwards', async (t) => {
  const w = await workspace(t, {});
  const run = await RunNetworkCapture.open({ ...fakeCommand, tmpRoot: w.dir });
  const d = new FakeApp(app) as FakeApp & Pick<Driver, 'attachProxy' | 'detachProxy'>;
  d.attachProxy = async () => {};
  d.detachProxy = async () => {};
  const testDir = path.join(w.dir, 'tests', 'a');
  const session = await run.hook(testDir).start(d, new AbortController().signal);
  assert.ok((await readdir(w.dir)).some((f) => f.startsWith('appolo-network-')), 'the raw HAR dir exists while it runs');
  await session.abort!();
  const late = await session.finish((s) => s);
  assert.equal(late.har, undefined, 'no HAR after an abort');
  assert.equal(existsSync(path.join(testDir, NETWORK_HAR_FILE)), false);
  await run.dispose();
  assert.deepEqual((await readdir(w.dir)).filter((f) => f.startsWith('appolo-')), []);
});

test('dispose kills mitmdumps whose test never finished its capture', async (t) => {
  const w = await workspace(t, {});
  const run = await RunNetworkCapture.open({ ...fakeCommand, tmpRoot: w.dir });
  const d = new FakeApp(app) as FakeApp & Pick<Driver, 'attachProxy' | 'detachProxy'>;
  let port = 0;
  d.attachProxy = async (o) => { port = o.port; };
  d.detachProxy = async () => {};
  await run.hook(path.join(w.dir, 'tests', 'a')).start(d, new AbortController().signal);
  await run.dispose();
  await assert.rejects(viaProxy(port, 'http://127.0.0.1:1/x'), 'mitmdump no longer listens');
  assert.deepEqual((await readdir(w.dir)).filter((f) => f.startsWith('appolo-')), []);
});
