// RunNetworkCapture (openspec/specs/network-capture): a fake mitmdump (test-support)
// proxies real HTTP requests a fake device makes once its proxy is set; the session writes a
// redacted network.har and returns its summary, and every mitmdump, raw HAR and CA is gone after
// finish, abort, dispose or a process exit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, statSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import * as http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultSpawner } from '@apollo-run/devices';
import { MitmdumpUnavailableError } from './capture.js';
import { NETWORK_HAR_FILE, REMOTE_ADB_CAPTURE_WARNING, RunNetworkCapture, type CaptureDriver, type RunNetworkCaptureOptions } from './run-capture.js';

const FAKE = fileURLToPath(new URL('./test-support/fake-mitmdump.js', import.meta.url));
const SECRET = 'sk-live-0123456789';
const scrub = (s: string): string => s.split(SECRET).join('${secrets.api_key}');

async function tmp(t: { after(fn: () => Promise<void>): void }): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-runcap-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function options(root: string, mode = '', extra: Partial<RunNetworkCaptureOptions> = {}): RunNetworkCaptureOptions {
  return { command: process.execPath, commandArgs: [FAKE], env: { ...process.env, FAKE_MITM_MODE: mode }, signalCleanup: null, exitTarget: new EventEmitter() as never, tmpRoot: root, ...extra };
}

/** Temp entries this code creates under `root` (raw HAR dirs, the run's confdir). */
const leftovers = async (root: string): Promise<string[]> => (await readdir(root)).filter((f) => f.startsWith('apollo-'));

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

interface FakeDevice extends CaptureDriver { log: string[]; port: number }
function device(platform: 'android' | 'ios' = 'android', attach?: (port: number) => Promise<void>): FakeDevice {
  const d: FakeDevice = {
    device: { id: 'emulator-5554', platform },
    log: [],
    port: 0,
    attachProxy: async ({ port, caCertPath }) => {
      d.log.push(`attach:${caCertPath && existsSync(caCertPath) ? 'ca' : 'no-ca'}`);
      d.port = port;
      await attach?.(port);
    },
    detachProxy: async () => { d.log.push('detach'); },
  };
  return d;
}

const signal = (): AbortSignal => new AbortController().signal;

test('a device\'s reversed ports and forwarder reach its mitmdump, also after a taken port', async (t) => {
  const root = await tmp(t);
  const args: (readonly string[])[] = [];
  const spawn: typeof defaultSpawner = (command, a, opts) => {
    args.push(a);
    return defaultSpawner(command, a, opts);
  };
  const run = await RunNetworkCapture.open(options(root, '', { capture: { spawn } }));
  t.after(() => run.dispose());
  let tries = 0;
  const forwards = async (): Promise<ReadonlyMap<number, number>> => new Map([[3000, 8081], [4000, 4001]]);
  const d = Object.assign(device('android', async () => { if (++tries === 1) throw new Error(TAKEN); }), { reversedPorts: forwards, forwardToDevice: async () => 41000 });
  args.length = 0;
  await (await run.hook(path.join(root, 'a')).start(d, signal())).finish(scrub);
  assert.equal(args.length, 2);
  for (const a of args) assert.ok(a.includes('apollo_reverse_ports=3000:8081,4000:4001') && a.some((x) => /^apollo_forwards=.*forwards-\d+\.txt$/.test(x)), a.join(' '));
  args.length = 0;
  await (await run.hook(path.join(root, 'b')).start(device('android'), signal())).finish(scrub);
  assert.ok(!args.flat().some((x) => x.startsWith('apollo_reverse_ports=') || x.startsWith('apollo_forwards=')), 'none, no option');
});

test('a capture of a device whose adb server is on another computer warns once; a local one does not', async (t) => {
  const root = await tmp(t);
  const warnings: string[] = [];
  const run = await RunNetworkCapture.open(options(root, '', { warn: (m) => warnings.push(m) }));
  t.after(() => run.dispose());
  await (await run.hook(path.join(root, 'a')).start(device('android'), signal())).finish(scrub);
  assert.deepEqual(warnings, []);
  const remote = (): FakeDevice => Object.assign(device('android'), { remoteAdbServer: true });
  for (const dir of ['b', 'c']) await (await run.hook(path.join(root, dir)).start(remote(), signal())).finish(scrub);
  assert.deepEqual(warnings, [REMOTE_ADB_CAPTURE_WARNING]);
  assert.match(REMOTE_ADB_CAPTURE_WARNING, /ADB_SERVER_SOCKET/, 'a local unix socket is taken for another computer, and the words allow for it');
});

test('a session writes a redacted network.har (0600) and returns its summary; nothing is left behind', async (t) => {
  const root = await tmp(t);
  const backend = await upstream(t);
  const run = await RunNetworkCapture.open(options(root));
  const d = device('android', async (port) => {
    await viaProxy(port, `http://127.0.0.1:${backend}/api/login?key=${SECRET}`, { authorization: 'Bearer abc-bearer-999' });
    await viaProxy(port, `http://127.0.0.1:${backend}/missing`);
  });
  const dir = path.join(root, 'tests', 'a');
  const session = await run.hook(dir).start(d, signal());
  const summary = await session.finish(scrub);
  assert.deepEqual(d.log, ['attach:ca', 'detach']);
  assert.equal(summary.har, NETWORK_HAR_FILE);
  assert.equal(summary.total, 2);
  assert.equal(summary.failed, 1);
  assert.equal(summary.problem, undefined);
  assert.equal(summary.proxyReset, undefined);
  assert.deepEqual(summary.byHost, { [`127.0.0.1:${backend}`]: 2 });
  const harPath = path.join(dir, NETWORK_HAR_FILE);
  assert.equal(statSync(harPath).mode & 0o777, 0o600);
  const text = await readFile(harPath, 'utf8');
  assert.doesNotMatch(text, new RegExp(SECRET), 'the env secret is replaced');
  assert.doesNotMatch(text, /abc-bearer-999/, 'the bearer token is masked');
  assert.doesNotMatch(text, /tok-from-server-123/, 'the access_token in the body is masked');
  assert.match(text, /key=\$\{secrets\.api_key\}/);
  assert.match(summary.slowest.map((r) => r.url).join(' '), /key=\$\{secrets\.api_key\}/, 'the summary comes from the redacted HAR');
  await run.dispose();
  assert.deepEqual(await leftovers(root), [], 'no raw HAR dir or CA left');
});

test('open without mitmdump rejects with the install hint and leaves nothing', async (t) => {
  const root = await tmp(t);
  await assert.rejects(RunNetworkCapture.open({ ...options(root), command: path.join(root, 'no-such-mitmdump'), commandArgs: [] }), (e: unknown) => {
    assert.ok(e instanceof MitmdumpUnavailableError);
    assert.match(e.message, /was not found.*pipx install mitmproxy/);
    return true;
  });
  assert.deepEqual(await leftovers(root), []);
});

test('a device that cannot route through the proxy (iOS) is refused; nothing is started', async (t) => {
  const root = await tmp(t);
  const run = await RunNetworkCapture.open(options(root));
  t.after(() => run.dispose());
  const d = device('ios');
  await assert.rejects(run.hook(path.join(root, 'a')).start(d, signal()), (e: Error) => /Android only/.test(e.message) && !/simulator/.test(e.message));
  const simulator = Object.assign(device('ios'), { device: { id: 'sim-1', platform: 'ios' as const, kind: 'simulator' as const } });
  await assert.rejects(run.hook(path.join(root, 'b')).start(simulator, signal()), /Android only: an iOS simulator shares the host's network/);
  assert.deepEqual(d.log, []);
  assert.deepEqual((await leftovers(root)).filter((f) => f.startsWith('apollo-network-')), []);
});

const TAKEN = 'adb reverse tcp:40908 tcp:40908 failed (1): adb: error: cannot bind listener: Address already in use';

test('a port the device already uses is given up for another, with its own mitmdump', async (t) => {
  const root = await tmp(t);
  const backend = await upstream(t);
  const run = await RunNetworkCapture.open(options(root));
  const tried: number[] = [];
  const d = device('android', async (port) => {
    tried.push(port);
    if (tried.length < 3) throw new Error(TAKEN);
    await viaProxy(port, `http://127.0.0.1:${backend}/api`);
  });
  const session = await run.hook(path.join(root, 'a')).start(d, signal());
  const summary = await session.finish(scrub);
  assert.equal(tried.length, 3);
  assert.equal(new Set(tried).size, 3, 'each try takes another port');
  assert.equal(summary.total, 1);
  assert.equal(summary.problem, undefined);
  await run.dispose();
  assert.deepEqual(await leftovers(root), []);
});

test('after three ports the device has taken, the start fails and nothing is left running', async (t) => {
  const root = await tmp(t);
  const run = await RunNetworkCapture.open(options(root));
  t.after(() => run.dispose());
  const d = device('android', async () => { throw new Error(TAKEN); });
  await assert.rejects(run.hook(path.join(root, 'a')).start(d, signal()), /Address already in use/);
  assert.equal(d.log.filter((l) => l.startsWith('attach')).length, 3);
  assert.deepEqual((await leftovers(root)).filter((f) => f.startsWith('apollo-network-')), []);
});

test('an attach that fails stops mitmdump and leaves no raw HAR dir', async (t) => {
  const root = await tmp(t);
  const run = await RunNetworkCapture.open(options(root));
  t.after(() => run.dispose());
  const d = device('android', async () => { throw new Error('adb reverse refused'); });
  await assert.rejects(run.hook(path.join(root, 'a')).start(d, signal()), /adb reverse refused/);
  assert.equal(d.log.length, 1, 'only a taken port is tried again');
  assert.deepEqual((await leftovers(root)).filter((f) => f.startsWith('apollo-network-')), []);
});

test('a mitmdump that crashes mid-test: a problem without its stderr, no HAR', async (t) => {
  const root = await tmp(t);
  const run = await RunNetworkCapture.open(options(root));
  t.after(() => run.dispose());
  // The test's own mitmdump crashes 300 ms after listening; the warm-up above did not.
  const crashing = await RunNetworkCapture.open(options(root, 'crash', { capture: { readyGraceMs: 10 } }));
  t.after(() => crashing.dispose());
  const d = device('android', () => new Promise((r) => setTimeout(r, 600)));
  const session = await crashing.hook(path.join(root, 'a')).start(d, signal());
  const summary = await session.finish(scrub);
  assert.equal(summary.har, undefined);
  assert.equal(summary.problem, 'mitmdump exited during the test (code 5); requests after that were not captured');
  assert.deepEqual(d.log, ['attach:ca', 'detach'], 'the proxy is reset even so');
});

test('a clean shutdown after the test was cancelled is not reported (Ctrl-C reaches mitmdump too); a crash still is', async (t) => {
  const root = await tmp(t);
  const run = await RunNetworkCapture.open(options(root, 'sigint-300', { capture: { readyGraceMs: 10 } }));
  t.after(() => run.dispose());
  const ac = new AbortController();
  const session = await run.hook(path.join(root, 'a')).start(device('android', () => new Promise((r) => setTimeout(r, 600))), ac.signal);
  ac.abort();
  const summary = await session.finish(scrub);
  assert.equal(summary.problem, undefined);
  assert.equal(summary.har, NETWORK_HAR_FILE, 'the HAR it wrote on the way out is kept');
  const crashing = await RunNetworkCapture.open(options(root, 'crash', { capture: { readyGraceMs: 10 } }));
  t.after(() => crashing.dispose());
  const ac2 = new AbortController();
  const s2 = await crashing.hook(path.join(root, 'b')).start(device('android', () => new Promise((r) => setTimeout(r, 600))), ac2.signal);
  ac2.abort();
  assert.match((await s2.finish(scrub)).problem ?? '', /exited during the test \(code 5\)/, 'a budget stop does not hide a real crash');
});

test('a proxy reset that fails or hangs is a problem and proxyReset is false', async (t) => {
  const root = await tmp(t);
  const run = await RunNetworkCapture.open(options(root));
  t.after(() => run.dispose());
  const d = device();
  d.detachProxy = async () => { throw new Error('device offline'); };
  const summary = await (await run.hook(path.join(root, 'a')).start(d, signal())).finish(scrub);
  assert.equal(summary.proxyReset, false);
  assert.match(summary.problem ?? '', /resetting the device proxy failed: device offline/);
  assert.equal(summary.har, NETWORK_HAR_FILE, 'the capture is still written');
});

test('abort kills the capture and a late finish writes nothing', async (t) => {
  const root = await tmp(t);
  const run = await RunNetworkCapture.open(options(root));
  const dir = path.join(root, 'tests', 'a');
  const session = await run.hook(dir).start(device(), signal());
  assert.ok((await leftovers(root)).some((f) => f.startsWith('apollo-network-')), 'the raw HAR dir exists while it runs');
  await session.abort();
  const late = await session.finish(scrub);
  // An abort that lands after finish wrote the HAR removes it too.
  const other = await run.hook(path.join(root, 'tests', 'b')).start(device(), signal());
  assert.equal((await other.finish(scrub)).har, NETWORK_HAR_FILE);
  await other.abort();
  assert.equal(existsSync(path.join(root, 'tests', 'b', NETWORK_HAR_FILE)), false);
  assert.equal(late.har, undefined);
  assert.equal(existsSync(path.join(dir, NETWORK_HAR_FILE)), false);
  await run.dispose();
  assert.deepEqual(await leftovers(root), []);
});

test('dispose kills mitmdumps whose test never finished its capture', async (t) => {
  const root = await tmp(t);
  const run = await RunNetworkCapture.open(options(root));
  const d = device();
  await run.hook(path.join(root, 'a')).start(d, signal());
  await run.dispose();
  await assert.rejects(viaProxy(d.port, 'http://127.0.0.1:1/x'), 'mitmdump no longer listens');
  assert.deepEqual(await leftovers(root), []);
  await assert.rejects(run.hook(path.join(root, 'b')).start(device(), signal()), /closed/);
});

test('process exit: the exit hook kills mitmdump and removes the CA and raw HARs synchronously', async (t) => {
  const root = await tmp(t);
  const exitTarget = new EventEmitter();
  const run = await RunNetworkCapture.open(options(root, '', { exitTarget: exitTarget as never }));
  const d = device();
  await run.hook(path.join(root, 'a')).start(d, signal());
  assert.equal(exitTarget.listenerCount('exit'), 1);
  exitTarget.emit('exit', 130);
  assert.deepEqual(await leftovers(root), [], 'gone before anything async ran');
  await new Promise((r) => setTimeout(r, 200));
  await assert.rejects(viaProxy(d.port, 'http://127.0.0.1:1/x'), 'SIGKILLed');
  await run.dispose();
  assert.equal(exitTarget.listenerCount('exit'), 0);
});

test('external routing: a kept confdir, a fixed port and no device proxy (iOS host capture)', async (t) => {
  const root = await tmp(t);
  const confdir = path.join(root, 'kept-mitmproxy');
  const run = await RunNetworkCapture.open(options(root, '', { confdir }));
  const d = device('ios');
  const port = await new Promise<number>((resolve) => {
    const s = http.createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolve(p));
    });
  });
  const dir = path.join(root, 'artifacts');
  const session = await run.hook(dir, { routing: 'external', port }).start(d, new AbortController().signal);
  assert.deepEqual(d.log, [], 'no proxy is set on the device');
  const up = await upstream(t);
  assert.equal(await viaProxy(port, `http://127.0.0.1:${up}/a`), 200);
  const summary = await session.finish(scrub);
  assert.equal(summary.total, 1);
  assert.equal(summary.proxyReset, undefined);
  await run.dispose();
  assert.ok(existsSync(path.join(confdir, 'mitmproxy-ca-cert.pem')), 'a kept confdir outlives the run');
  assert.equal(statSync(confdir).mode & 0o777, 0o700);
});

/** A second Android device, under its own id. */
function deviceNamed(id: string, attach?: (port: number) => Promise<void>): FakeDevice {
  const d = device('android', attach);
  return Object.assign(d, { device: { id, platform: 'android' as const } });
}

test('only an Android emulator\'s mitmdump takes 10.0.2.2 for this computer', async (t) => {
  const root = await tmp(t);
  const started: string[][] = [];
  const run = await RunNetworkCapture.open(options(root, '', { capture: { spawn: (file, args, opts) => { started.push([...args]); return defaultSpawner(file, args, opts); } } }));
  t.after(() => run.dispose());
  const of = (id: string, kind: 'emulator' | 'physical'): FakeDevice => Object.assign(device('android'), { device: { id, platform: 'android' as const, kind } });
  const emulator = of('emulator-5554', 'emulator');
  const phone = of('R58M12345', 'physical');
  started.length = 0; // the warm-up's
  const session = await run.hook(path.join(root, 'a')).start(emulator, signal(), [{ role: 'alice', driver: emulator }, { role: 'bob', driver: phone }]);
  await session.finish(scrub);
  assert.deepEqual(started.map((args) => args.includes('apollo_host_alias=10.0.2.2')), [true, false]);
});

/** An HTTPS client's opening move through the proxy: CONNECT, and (here) nothing more. */
function connectThrough(proxyPort: number, target: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxyPort, method: 'CONNECT', path: target });
    req.on('connect', (res, socket) => {
      socket.destroy();
      resolve(res.statusCode ?? 0);
    });
    req.on('error', reject);
    req.end();
  });
}

test('every Android device of a multi-device test is captured into one network.har, each entry naming its role', async (t) => {
  const root = await tmp(t);
  const backend = await upstream(t);
  const run = await RunNetworkCapture.open(options(root));
  t.after(() => run.dispose());
  const alice = deviceNamed('emulator-5554', async (port) => { await viaProxy(port, `http://127.0.0.1:${backend}/alice`); });
  const bob = deviceNamed('emulator-5556', async (port) => { await viaProxy(port, `http://127.0.0.1:${backend}/bob`); });
  const dir = path.join(root, 'tests', 'a');
  const session = await run.hook(dir).start(alice, signal(), [{ role: 'alice', driver: alice }, { role: 'bob', driver: bob }]);
  assert.notEqual(alice.port, bob.port, 'one mitmdump per device');
  const summary = await session.finish(scrub);
  assert.deepEqual(alice.log, ['attach:ca', 'detach']);
  assert.deepEqual(bob.log, ['attach:ca', 'detach']);
  assert.equal(summary.total, 2);
  assert.equal(summary.problem, undefined);
  assert.equal(summary.devicesNotCaptured, undefined);
  const har = JSON.parse(await readFile(path.join(dir, NETWORK_HAR_FILE), 'utf8')) as { log: { entries: { _device?: string; request: { url: string } }[] } };
  assert.deepEqual(har.log.entries.map((e) => [e._device, new URL(e.request.url).pathname]), [['alice', '/alice'], ['bob', '/bob']]);
  await run.dispose();
  assert.deepEqual(await leftovers(root), []);
});

test('a role that cannot be captured is named; one that shares a device is captured once', async (t) => {
  const root = await tmp(t);
  const run = await RunNetworkCapture.open(options(root));
  t.after(() => run.dispose());
  const phone = deviceNamed('emulator-5554');
  const same = deviceNamed('emulator-5554');
  const iphone = device('ios');
  const session = await run.hook(path.join(root, 'a')).start(iphone, signal(), [{ role: 'web', driver: iphone }, { role: 'alice', driver: phone }, { role: 'again', driver: same }]);
  const summary = await session.finish(scrub);
  assert.deepEqual(summary.devicesNotCaptured, ['web']);
  assert.deepEqual(phone.log, ['attach:ca', 'detach']);
  assert.deepEqual(same.log, []);
  assert.deepEqual(iphone.log, []);
});

test('when a second device cannot be attached the first is reset and nothing is left running', async (t) => {
  const root = await tmp(t);
  const run = await RunNetworkCapture.open(options(root));
  t.after(() => run.dispose());
  const alice = deviceNamed('emulator-5554');
  const bob = deviceNamed('emulator-5556', async () => { throw new Error('adb reverse refused'); });
  await assert.rejects(
    run.hook(path.join(root, 'a')).start(alice, signal(), [{ role: 'alice', driver: alice }, { role: 'bob', driver: bob }]),
    /adb reverse refused/,
  );
  assert.deepEqual(alice.log, ['attach:ca', 'detach']);
  await assert.rejects(viaProxy(alice.port, 'http://127.0.0.1:1/x'), 'mitmdump no longer listens');
  assert.deepEqual((await leftovers(root)).filter((f) => f.startsWith('apollo-network-')), []);
});

test("with the run's private CA, TLS passes through undecrypted and the summary names the servers", async (t) => {
  const root = await tmp(t);
  const backend = await upstream(t);
  const argsLog = path.join(root, 'args.jsonl');
  const run = await RunNetworkCapture.open(options(root, '', { env: { ...process.env, FAKE_MITM_ARGS_LOG: argsLog } }));
  t.after(() => run.dispose());
  const d = device('android', async (port) => {
    assert.equal(await connectThrough(port, `127.0.0.1:${backend}`), 200);
    assert.equal(await connectThrough(port, `127.0.0.1:${backend}`), 200);
  });
  const summary = await (await run.hook(path.join(root, 'a')).start(d, signal())).finish(scrub);
  assert.deepEqual(summary.httpsNotCaptured, { [`127.0.0.1:${backend}`]: 2 });
  assert.equal(summary.total, 0);
  assert.equal(summary.problem, undefined, 'expected on Android: not a problem of the capture');
  const starts = (await readFile(argsLog, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as string[]);
  assert.ok(starts.length >= 2 && starts.every((a) => a.some((x) => x.startsWith('apollo_passthrough='))));
});

test('with a CA directory the caller keeps (a device that trusts it) TLS is decrypted', async (t) => {
  const root = await tmp(t);
  const argsLog = path.join(root, 'args.jsonl');
  const run = await RunNetworkCapture.open(options(root, '', { confdir: path.join(root, 'kept-mitmproxy'), env: { ...process.env, FAKE_MITM_ARGS_LOG: argsLog } }));
  t.after(() => run.dispose());
  const summary = await (await run.hook(path.join(root, 'a')).start(device(), signal())).finish(scrub);
  assert.equal(summary.httpsNotCaptured, undefined);
  assert.doesNotMatch(await readFile(argsLog, 'utf8'), /apollo_passthrough/);
});
