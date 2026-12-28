import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { defaultSpawner, type ChildHandle, type Clock, type Runner, type Spawner } from '@apollo-run/devices';
import {
  allocateLoopbackPort,
  announced,
  CAPTURE_ADDON,
  MitmdumpStartError,
  MitmdumpUnavailableError,
  NetworkCapture,
  parseMitmdumpVersion,
  preflightMitmdump,
  type NetworkCaptureOptions,
} from './capture.js';
import { assertHar, type Har } from './har.js';
import { summarizeHar } from './summary.js';
import { writeRedactedHar } from './redact.js';

const FAKE = fileURLToPath(new URL('./test-support/fake-mitmdump.js', import.meta.url));

/** Virtual time: sleeps return at once and move the clock forward. */
function virtualClock(): Clock {
  let t = 0;
  return {
    now: () => t,
    sleep: async (ms, signal) => {
      if (signal?.aborted) throw signal.reason;
      t += ms;
      await new Promise((r) => setImmediate(r));
    },
    timeout: () => new AbortController().signal,
  };
}

function recordingSpawner(): { spawn: Spawner; calls: { file: string; args: string[] }[]; children: ChildHandle[] } {
  const calls: { file: string; args: string[] }[] = [];
  const children: ChildHandle[] = [];
  return {
    calls,
    children,
    spawn: (file, args, opts) => {
      calls.push({ file, args: [...args] });
      const c = defaultSpawner(file, args, opts);
      children.push(c);
      return c;
    },
  };
}

function tmpRoot(): string {
  return mkdtempSync(path.join(tmpdir(), 'apollo-network-test-'));
}

function fake(mode: string, extra: NetworkCaptureOptions = {}): NetworkCapture {
  return new NetworkCapture({
    command: process.execPath,
    commandArgs: [FAKE],
    env: { ...process.env, FAKE_MITM_MODE: mode },
    signalCleanup: null,
    ...extra,
  });
}

function upstream(): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.writeHead(req.url?.startsWith('/missing') ? 404 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, path: req.url }));
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({ port, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

function getViaProxy(proxyPort: number, url: string, headers: Record<string, string> = {}, agent?: http.Agent): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxyPort, path: url, method: 'GET', headers: { ...headers, host: new URL(url).host }, ...(agent ? { agent } : {}) }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.setTimeout(20_000, () => req.destroy(new Error(`no answer for ${url}`)));
    req.on('error', reject);
    req.end();
  });
}

function mode(p: string): number {
  return statSync(p).mode & 0o777;
}

test('start, capture, stop: the HAR is flushed on SIGINT and the private dirs are 0700', async () => {
  const root = tmpRoot();
  const srv = await upstream();
  const spy = recordingSpawner();
  const cap = fake('', { tmpRoot: root, spawn: spy.spawn });
  try {
    const { port, rawHarPath } = await cap.start({ signal: AbortSignal.timeout(10_000) });
    assert.ok(port > 0);
    assert.equal(mode(path.dirname(rawHarPath)), 0o700);
    assert.equal(mode(cap.confdir), 0o700);
    assert.ok(existsSync(cap.caCertPath), 'CA cert written to the confdir');
    assert.equal(path.basename(cap.caCertPath), 'mitmproxy-ca-cert.pem');
    assert.equal(cap.running, true);

    assert.equal(await getViaProxy(port, `http://127.0.0.1:${srv.port}/api?x=1`, { authorization: 'Bearer abc' }), 200);
    assert.equal(await getViaProxy(port, `http://127.0.0.1:${srv.port}/missing`), 404);

    const raw = await cap.stop();
    assert.equal(raw, rawHarPath);
    assert.ok(raw && existsSync(raw));
    assert.equal(mode(raw), 0o600);
    assert.equal(cap.running, false);
    assert.equal(cap.crash, null, 'a clean stop is not a crash');
    assert.equal(spy.children[0]?.hasExited(), true);
    const har: unknown = JSON.parse(readFileSync(raw, 'utf8'));
    assertHar(har);
    assert.equal(har.log.entries.length, 2);
    assert.equal(har.log.entries[0]?.request.url, `http://127.0.0.1:${srv.port}/api?x=1`);

    // Raw → redacted artifact; raw is gone, artifact is 0600 and masked.
    const out = path.join(root, 'artifacts', 'network.har');
    mkdirSync(path.dirname(out));
    const redacted = writeRedactedHar(raw, out);
    assert.equal(existsSync(raw), false);
    assert.equal(mode(out), 0o600);
    const auth = redacted.log.entries[0]?.request.headers?.find((h) => h.name === 'authorization');
    assert.equal(auth?.value, '***');
    assert.doesNotMatch(readFileSync(out, 'utf8'), /Bearer abc/);
    const s = summarizeHar(JSON.parse(readFileSync(out, 'utf8')) as Har);
    assert.equal(s.total, 2);
    assert.equal(s.failed, 1);
  } finally {
    await cap.dispose();
    await srv.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('argv: mitmdump runs on 127.0.0.1 with hardump, confdir and flow_detail=0; a given port is used as is', async () => {
  const root = tmpRoot();
  const spy = recordingSpawner();
  const confdir = path.join(root, 'run-confdir');
  mkdirSync(confdir, { mode: 0o700 });
  const given = await allocateLoopbackPort();
  const cap = fake('', { tmpRoot: root, spawn: spy.spawn, confdir });
  try {
    const { port, rawHarPath } = await cap.start({ port: given });
    assert.equal(port, given);
    assert.deepEqual(spy.calls[0]?.args, [
      FAKE,
      '--listen-host', '127.0.0.1',
      '--listen-port', String(given),
      '--set', `hardump=${rawHarPath}`,
      '--set', `confdir=${confdir}`,
      '--set',
      'flow_detail=0',
      '-s', CAPTURE_ADDON,
    ]);
    assert.equal(cap.caCertPath, path.join(confdir, 'mitmproxy-ca-cert.pem'));
    assert.ok(!rawHarPath.startsWith(confdir), 'the HAR never lives next to the CA key');
    await cap.stop();
    // Restart on the same instance: new HAR file, same confdir.
    const second = await cap.start();
    assert.notEqual(second.rawHarPath, rawHarPath);
    assert.equal(spy.calls[1]?.args.includes(`confdir=${confdir}`), true);
    await cap.stop();
  } finally {
    await cap.dispose();
  }
  assert.ok(existsSync(confdir), 'a caller-provided confdir is not deleted');
  rmSync(root, { recursive: true, force: true });
});

test('an allocated port is a free loopback port', async () => {
  const a = await allocateLoopbackPort();
  assert.ok(a > 1024 && a < 65_536);
});

test('mitmdump exiting before it is ready fails start with its stderr', async () => {
  const root = tmpRoot();
  const cap = fake('exit-early', { tmpRoot: root });
  try {
    await assert.rejects(cap.start(), (e: unknown) => {
      assert.ok(e instanceof MitmdumpStartError);
      assert.match(e.message, /exited before it was ready \(code 3\)/);
      assert.match(e.stderr, /address already in use/);
      return true;
    });
    assert.equal(cap.running, false);
  } finally {
    await cap.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('readiness has a budget on the injected clock, and the process is killed when it runs out', async () => {
  const root = tmpRoot();
  const spy = recordingSpawner();
  const cap = fake('never-ready', { tmpRoot: root, spawn: spy.spawn, clock: virtualClock(), readyTimeoutMs: 500, pollMs: 100, stopTimeoutMs: 1 });
  try {
    await assert.rejects(cap.start(), /did not accept connections on 127\.0\.0\.1:\d+ within 500 ms/);
    assert.equal(spy.children[0]?.hasExited(), true);
  } finally {
    await cap.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('aborting during start kills mitmdump and rejects with the abort reason', async () => {
  const root = tmpRoot();
  const spy = recordingSpawner();
  const ac = new AbortController();
  let probes = 0;
  const cap = fake('never-ready', {
    tmpRoot: root,
    spawn: spy.spawn,
    stopTimeoutMs: 2000,
    probe: async () => { if (++probes === 2) ac.abort(new Error('test cancelled')); return false; },
  });
  try {
    await assert.rejects(cap.start({ signal: ac.signal }), /test cancelled/);
    assert.equal(spy.children[0]?.hasExited(), true);
    assert.equal(cap.running, false);
  } finally {
    await cap.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a bind failure on an allocated port is retried on a new port', async () => {
  const root = tmpRoot();
  const spy = recordingSpawner();
  const cap = fake('bind-fail-once', { tmpRoot: root, spawn: spy.spawn });
  try {
    const { port } = await cap.start();
    assert.equal(spy.calls.length, 2);
    const ports = spy.calls.map((c) => c.args[c.args.indexOf('--listen-port') + 1]);
    assert.equal(ports[1], String(port));
    assert.equal(cap.running, true);
    await cap.stop();
  } finally {
    await cap.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('bind failures give up after 3 attempts on new ports; a caller-given port is tried once', async () => {
  const root = tmpRoot();
  const spy = recordingSpawner();
  let next = 0;
  const allocated = [await allocateLoopbackPort(), await allocateLoopbackPort(), await allocateLoopbackPort()];
  const cap = fake('exit-early', { tmpRoot: root, spawn: spy.spawn, allocatePort: async () => allocated[next++]! });
  try {
    await assert.rejects(cap.start(), MitmdumpStartError);
    assert.deepEqual(spy.calls.map((c) => c.args[c.args.indexOf('--listen-port') + 1]), allocated.map(String));
    await assert.rejects(cap.start({ port: allocated[0] }), /address already in use/);
    assert.equal(spy.calls.length, 4);
  } finally {
    await cap.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a port that answers while our mitmdump dies is not taken as ready', async () => {
  const root = tmpRoot();
  const given = await allocateLoopbackPort();
  // Something else "owns" the port (probe always succeeds); ours exits with a bind error.
  const cap = fake('exit-early', { tmpRoot: root, probe: async () => true, readyGraceMs: 1500 });
  try {
    await assert.rejects(cap.start({ port: given }), (e: unknown) => e instanceof MitmdumpStartError && /exited before it was ready/.test(e.message));
    assert.equal(cap.running, false);
  } finally {
    await cap.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('an abort during port allocation spawns nothing', async () => {
  const spy = recordingSpawner();
  const ac = new AbortController();
  const cap = fake('', { spawn: spy.spawn, allocatePort: async () => { ac.abort(new Error('cancelled while allocating')); return 40_000; } });
  await assert.rejects(cap.start({ signal: ac.signal }), /cancelled while allocating/);
  assert.equal(spy.calls.length, 0);
  await cap.dispose();
});

test('stop after mitmdump crashed reports its exit code and a bounded stderr tail', async () => {
  const root = tmpRoot();
  const spy = recordingSpawner();
  const cap = fake('crash', { tmpRoot: root, spawn: spy.spawn, readyGraceMs: 10 });
  try {
    await cap.start();
    await spy.children[0]?.exited;
    assert.equal(await cap.stop(), null);
    assert.equal(cap.crash?.exitCode, 5);
    assert.match(cap.crash?.stderrTail ?? '', /fake crash in addon/);
    assert.ok((cap.crash?.stderrTail.length ?? 0) <= 2048);
    // A new start clears it.
    await cap.start();
    assert.equal(cap.crash, null);
  } finally {
    await cap.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('an already aborted signal spawns nothing', async () => {
  const spy = recordingSpawner();
  const cap = fake('', { spawn: spy.spawn });
  await assert.rejects(cap.start({ signal: AbortSignal.abort(new Error('nope')) }), /nope/);
  assert.equal(spy.calls.length, 0);
  await cap.dispose();
});

test('stop: SIGKILL after the grace period when SIGINT is ignored; no HAR means null', async () => {
  const root = tmpRoot();
  const spy = recordingSpawner();
  const cap = fake('ignore-sigint', { tmpRoot: root, spawn: spy.spawn, stopTimeoutMs: 200 });
  try {
    await cap.start();
    assert.equal(await cap.stop(), null);
    assert.equal(spy.children[0]?.hasExited(), true);
    assert.equal(await spy.children[0]?.exited.then((r) => r.signal), 'SIGKILL');
  } finally {
    await cap.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('stop returns null when mitmdump wrote no HAR, and before any start', async () => {
  const root = tmpRoot();
  const cap = fake('no-har', { tmpRoot: root });
  try {
    assert.equal(await cap.stop(), null);
    await cap.start();
    assert.equal(await cap.stop(), null);
  } finally {
    await cap.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('dispose kills a running mitmdump and removes the private temp dirs', async () => {
  const root = tmpRoot();
  const spy = recordingSpawner();
  const cap = fake('', { tmpRoot: root, spawn: spy.spawn });
  const { rawHarPath } = await cap.start();
  const confdir = cap.confdir;
  await cap.dispose();
  assert.equal(spy.children[0]?.hasExited(), true);
  assert.equal(existsSync(path.dirname(rawHarPath)), false);
  assert.equal(existsSync(confdir), false);
  await assert.rejects(cap.start(), /disposed/);
  await cap.dispose(); // idempotent
  rmSync(root, { recursive: true, force: true });
});

test('a missing mitmdump binary fails start with the install hint', async () => {
  const root = tmpRoot();
  const cap = new NetworkCapture({ command: path.join(root, 'no-such-mitmdump'), tmpRoot: root, signalCleanup: null });
  try {
    await assert.rejects(cap.start(), (e: unknown) => e instanceof MitmdumpUnavailableError && /pipx install mitmproxy/.test(e.message));
  } finally {
    await cap.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

function versionRunner(stdout: string, code = 0): { run: Runner; calls: string[][] } {
  const calls: string[][] = [];
  return { calls, run: async (file, args) => { calls.push([file, ...args]); return { code, stdout, stderr: code ? 'boom' : '' }; } };
}

test('preflight: 10.1 and newer pass, 10.0 and unreadable output fail with the hint', async () => {
  for (const [out, ok] of [
    ['Mitmproxy: 10.1.0\nPython: 3.12', true],
    ['Mitmproxy: 10.4.2\n', true],
    ['Mitmproxy: 11.0.0\n', true],
    ['Mitmproxy: 12.1.2 binary\n', true],
    ['Mitmproxy: 10.0.3\n', false],
    ['Mitmproxy: 9.0.1\n', false],
    ['no version here', false],
  ] as const) {
    const r = versionRunner(out);
    if (ok) {
      const v = await preflightMitmdump({ run: r.run });
      assert.equal(`${v.major}.${v.minor}`, /(\d+\.\d+)/.exec(out)?.[1]);
    } else {
      await assert.rejects(preflightMitmdump({ run: r.run }), (e: unknown) => e instanceof MitmdumpUnavailableError && /brew install mitmproxy/.test(e.message), out);
    }
    assert.deepEqual(r.calls[0], ['mitmdump', '--version']);
  }
  await assert.rejects(preflightMitmdump({ run: versionRunner('', 1).run }), /exited 1: boom/);
});

test('preflight: parses the version from the real process, and a missing binary gives the hint', async () => {
  const v = await preflightMitmdump({ command: process.execPath, commandArgs: [FAKE] });
  assert.deepEqual([v.major, v.minor, v.patch], [10, 1, 5]);
  await assert.rejects(
    preflightMitmdump({ command: path.join(tmpdir(), 'apollo-no-such-mitmdump') }),
    (e: unknown) => e instanceof MitmdumpUnavailableError && /was not found/.test(e.message) && /pipx install mitmproxy/.test(e.message),
  );
});

test('parseMitmdumpVersion', () => {
  assert.deepEqual(parseMitmdumpVersion('Mitmproxy: 10.1.5\nPython: 3.11.4'), { major: 10, minor: 1, patch: 5, raw: 'Mitmproxy: 10.1.5' });
  assert.equal(parseMitmdumpVersion('Mitmproxy 11.0')?.minor, 0);
  assert.equal(parseMitmdumpVersion(''), null);
});

function onPath(name: string): string | undefined {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    const p = path.join(dir, name);
    if (dir && existsSync(p)) return p;
  }
  return undefined;
}

const realMitmdump = onPath('mitmdump');
/** A self-signed certificate for localhost, or undefined without openssl. */
function selfSigned(dir: string): { key: Buffer; cert: Buffer } | undefined {
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  const r = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', key, '-out', cert]);
  return r.status === 0 ? { key: readFileSync(key), cert: readFileSync(cert) } : undefined;
}

/** An HTTPS GET through the proxy that trusts `ca` alone, as an app that does not know the proxy's CA. */
function httpsViaProxy(proxyPort: number, port: number, ca: Buffer, host = 'localhost'): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxyPort, method: 'CONNECT', path: `${host}:${port}` });
    req.on('connect', (_res, socket) => {
      // As an app does: no SNI for an address. The test's certificate names localhost only.
      const named = host === 'localhost' ? { servername: host } : { checkServerIdentity: () => undefined };
      const secure = tls.connect({ socket, ca, ...named }, () => secure.write('GET /secure HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n'));
      let text = '';
      secure.on('data', (d: Buffer) => { text += d.toString(); });
      secure.on('end', () => resolve(Number(/^HTTP\/1\.1 (\d+)/.exec(text)?.[1])));
      secure.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

test('real mitmdump with passthroughTls: the app\'s HTTPS works with the server\'s certificate and is not in the HAR', { skip: realMitmdump ? false : 'mitmdump is not on PATH' }, async (t) => {
  const root = tmpRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pair = selfSigned(root);
  if (!pair) {
    t.skip('openssl is not installed');
    return;
  }
  const secure = https.createServer(pair, (_req, res) => res.end('ok'));
  await new Promise<void>((r) => secure.listen(0, '127.0.0.1', r));
  const port = (secure.address() as { port: number }).port;
  const srv = await upstream();
  const cap = new NetworkCapture({ tmpRoot: root, signalCleanup: null, readyTimeoutMs: 30_000, passthroughTls: true });
  try {
    const { port: proxy } = await cap.start();
    assert.equal(await httpsViaProxy(proxy, port, pair.cert), 200);
    assert.equal(await getViaProxy(proxy, `http://127.0.0.1:${srv.port}/plain`), 200);
    const raw = await cap.stop();
    const har: unknown = JSON.parse(readFileSync(raw!, 'utf8'));
    assertHar(har);
    assert.deepEqual(har.log.entries.map((e) => new URL(e.request.url).pathname), ['/plain']);
    assert.deepEqual(cap.passedThrough, { [`localhost:${port}`]: 1 });
  } finally {
    await cap.dispose();
    secure.close();
    await srv.close();
  }
});

test('real mitmdump with hostAlias: the emulator\'s 10.0.2.2 is this computer, over one kept connection, recorded as the app asked', { skip: realMitmdump ? false : 'mitmdump is not on PATH' }, async (t) => {
  const root = tmpRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pair = selfSigned(root);
  if (!pair) {
    t.skip('openssl is not installed');
    return;
  }
  let connections = 0;
  const plain = http.createServer((_req, res) => res.end('ok'));
  plain.keepAliveTimeout = 60_000;
  plain.on('connection', () => { connections++; });
  const secure = https.createServer(pair, (_req, res) => res.end('ok'));
  const listen = (s: net.Server): Promise<number> => new Promise((r) => s.listen(0, '127.0.0.1', () => r((s.address() as { port: number }).port)));
  const [port, securePort] = [await listen(plain), await listen(secure)];
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const cap = new NetworkCapture({ tmpRoot: root, signalCleanup: null, readyTimeoutMs: 30_000, passthroughTls: true, hostAlias: '10.0.2.2' });
  try {
    const { port: proxy } = await cap.start();
    // More than the five connections mitmproxy allows a server: each must find the one before.
    for (let i = 0; i < 8; i++) assert.equal(await getViaProxy(proxy, `http://10.0.2.2:${port}/r${i}`, {}, agent), 200);
    assert.equal(connections, 1);
    assert.equal(await httpsViaProxy(proxy, securePort, pair.cert, '10.0.2.2'), 200);
    const raw = await cap.stop();
    const har: unknown = JSON.parse(readFileSync(raw!, 'utf8'));
    assertHar(har);
    assert.deepEqual(har.log.entries.map((e) => e.request.url), Array.from({ length: 8 }, (_, i) => `http://10.0.2.2:${port}/r${i}`));
    assert.deepEqual(cap.passedThrough, { [`10.0.2.2:${securePort}`]: 1 });
  } finally {
    await cap.dispose();
    agent.destroy();
    plain.closeAllConnections();
    plain.close();
    secure.close();
  }
});

test('real mitmdump with reversedPorts: the app\'s localhost at a port adb reverses to another reaches that one, recorded as the app asked', { skip: realMitmdump ? false : 'mitmdump is not on PATH' }, async (t) => {
  const root = tmpRoot();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pair = selfSigned(root);
  if (!pair) {
    t.skip('openssl is not installed');
    return;
  }
  let connections = 0;
  const plain = http.createServer((_req, res) => res.end('ok'));
  plain.keepAliveTimeout = 60_000;
  plain.on('connection', () => { connections++; });
  const secure = https.createServer(pair, (_req, res) => res.end('ok'));
  const listen = (s: net.Server): Promise<number> => new Promise((r) => s.listen(0, '127.0.0.1', () => r((s.address() as { port: number }).port)));
  const [port, securePort] = [await listen(plain), await listen(secure)];
  // The ports on the device: nothing on this computer listens on them.
  const [devicePort, secureDevicePort] = [await allocateLoopbackPort(), await allocateLoopbackPort()];
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const cap = new NetworkCapture({ tmpRoot: root, signalCleanup: null, readyTimeoutMs: 30_000, passthroughTls: true, reversedPorts: new Map([[devicePort, port], [secureDevicePort, securePort]]) });
  try {
    const { port: proxy } = await cap.start();
    // More than the five connections mitmproxy allows a server: each must find the one before.
    for (let i = 0; i < 8; i++) assert.equal(await getViaProxy(proxy, `http://localhost:${devicePort}/r${i}`, {}, agent), 200);
    assert.equal(connections, 1);
    assert.equal(await getViaProxy(proxy, `http://127.0.0.1:${devicePort}/ip`), 200);
    // A port with no forward stays where the app asked.
    assert.equal(await getViaProxy(proxy, `http://127.0.0.1:${port}/direct`), 200);
    assert.equal(await httpsViaProxy(proxy, secureDevicePort, pair.cert), 200);
    const raw = await cap.stop();
    const har: unknown = JSON.parse(readFileSync(raw!, 'utf8'));
    assertHar(har);
    assert.deepEqual(har.log.entries.map((e) => e.request.url).sort(), [
      ...Array.from({ length: 8 }, (_, i) => `http://localhost:${devicePort}/r${i}`),
      `http://127.0.0.1:${devicePort}/ip`,
      `http://127.0.0.1:${port}/direct`,
    ].sort());
    assert.deepEqual(cap.passedThrough, { [`localhost:${secureDevicePort}`]: 1 });
  } finally {
    await cap.dispose();
    agent.destroy();
    plain.closeAllConnections();
    plain.close();
    secure.close();
  }
});

test('real mitmdump does not start on a port another program holds', { skip: realMitmdump ? false : 'mitmdump is not on PATH' }, async () => {
  const root = tmpRoot();
  const other = net.createServer();
  await new Promise<void>((r) => other.listen(0, '127.0.0.1', r));
  const cap = new NetworkCapture({ tmpRoot: root, signalCleanup: null, readyTimeoutMs: 30_000 });
  try {
    await assert.rejects(cap.start({ port: (other.address() as { port: number }).port }), (e: unknown) => e instanceof MitmdumpStartError && /exited before it was ready/.test(e.message));
  } finally {
    await cap.dispose();
    other.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('real mitmdump captures a request to a local server', { skip: realMitmdump ? false : 'mitmdump is not on PATH' }, async () => {
  await preflightMitmdump();
  const root = tmpRoot();
  const srv = await upstream();
  const cap = new NetworkCapture({ tmpRoot: root, signalCleanup: null, readyTimeoutMs: 30_000 });
  try {
    const { port } = await cap.start();
    assert.equal(await getViaProxy(port, `http://127.0.0.1:${srv.port}/api`), 200);
    const raw = await cap.stop();
    assert.ok(raw, 'mitmdump wrote a HAR');
    const har: unknown = JSON.parse(readFileSync(raw, 'utf8'));
    assertHar(har);
    assert.ok(har.log.entries.some((e) => e.request.url.endsWith('/api') && e.response.status === 200));
    assert.ok(existsSync(cap.caCertPath));
  } finally {
    await cap.dispose();
    await srv.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('readiness line: only the addon announcing this port counts, not mitmdump\'s own log line', () => {
  assert.equal(announced('apollo-run: proxy listening on port 8080\n', 8080), true);
  assert.equal(announced('some warning\napollo-run: proxy listening on port 8080\r\n', 8080), true);
  assert.equal(announced('apollo-run: proxy listening on port 80801\n', 8080), false);
  assert.equal(announced('apollo-run: proxy listening on port 9090\n', 8080), false);
  assert.equal(announced('HTTP(S) proxy listening at 127.0.0.1:8080.\n', 8080), false);
  assert.equal(announced('', 8080), false);
});

test('a port that answers without our mitmdump saying it listens is never ready', async () => {
  const root = tmpRoot();
  const cap = fake('never-ready', { tmpRoot: root, probe: async () => true, clock: virtualClock(), readyTimeoutMs: 500, pollMs: 100, stopTimeoutMs: 1 });
  try {
    await assert.rejects(cap.start(), /did not report that it listens on 127\.0\.0\.1:\d+ within 500 ms/);
  } finally {
    await cap.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

/** Opens a tunnel through the proxy, as an app's HTTPS client does, sends `bytes` and returns what comes back. */
function tunnel(proxyPort: number, target: string, bytes: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxyPort, method: 'CONNECT', path: target });
    req.on('connect', (_res, socket) => {
      socket.once('data', (d: Buffer) => { socket.destroy(); resolve(d); });
      socket.write(bytes);
    });
    req.on('error', reject);
    req.end();
  });
}

test('passthroughTls: tunnelled connections are counted per server, and only then is the option set', async () => {
  const root = tmpRoot();
  const echo = net.createServer((c) => c.pipe(c));
  await new Promise<void>((r) => echo.listen(0, '127.0.0.1', r));
  const target = `127.0.0.1:${(echo.address() as { port: number }).port}`;
  const spy = recordingSpawner();
  const cap = fake('', { tmpRoot: root, spawn: spy.spawn, passthroughTls: true });
  try {
    const { port, rawHarPath } = await cap.start();
    assert.ok(spy.calls[0]?.args.some((a) => a.startsWith(`apollo_passthrough=${path.dirname(rawHarPath)}`)), 'the list is in the private directory');
    assert.deepEqual(cap.passedThrough, {});
    const hello = Buffer.from([0x16, 0x03, 0x01]);
    assert.deepEqual(await tunnel(port, target, hello), hello);
    await tunnel(port, target, hello);
    await cap.stop();
    assert.deepEqual(cap.passedThrough, { [target]: 2 });
    await cap.start();
    assert.deepEqual(cap.passedThrough, {}, 'a new start counts from zero');
  } finally {
    await cap.dispose();
    echo.close();
    rmSync(root, { recursive: true, force: true });
  }
});

/** Runs the addon against a stand-in for `mitmproxy.ctx`: a port it does not hold yet, then holds. */
const PY_ADDON_TEST = `
import asyncio, io, json, os, runpy, socket, sys, types

addresses = []
server = types.SimpleNamespace(listen_addrs=lambda: list(addresses))
options = types.SimpleNamespace(listen_port=8080, apollo_passthrough="", apollo_host_alias="", apollo_reverse_ports="")
ctx = types.SimpleNamespace(options=options, master=types.SimpleNamespace(addons={"proxyserver": server}))
sys.modules["mitmproxy"] = types.SimpleNamespace(ctx=ctx)
addon = runpy.run_path(sys.argv[1])["addons"][0]
out, real = io.StringIO(), sys.stderr
sys.stderr = out

async def main():
    addon.running()
    addresses.append(("127.0.0.1", 9999))
    await asyncio.sleep(0.12)
    assert out.getvalue() == "", "not before our port listens"
    addresses.append(("127.0.0.1", 8080, 0, 0))
    await asyncio.sleep(0.12)
    assert out.getvalue() == "apollo-run: proxy listening on port 8080\\n", out.getvalue()

asyncio.run(main())
# Back, so that a later failure says what failed.
sys.stderr = real

def hello(sni, address):
    return types.SimpleNamespace(ignore_connection=False, client_hello=types.SimpleNamespace(sni=sni), context=types.SimpleNamespace(server=types.SimpleNamespace(address=address)))

decrypted = hello("a.example.com", ("10.0.0.1", 443))
addon.tls_clienthello(decrypted)
assert decrypted.ignore_connection is False, "without apollo_passthrough TLS is decrypted as usual"
options.apollo_passthrough = sys.argv[2]
for d in (hello("a.example.com", ("10.0.0.1", 443)), hello(None, ("10.0.0.2", 8443))):
    addon.tls_clienthello(d)
    assert d.ignore_connection is True

def connection(address):
    return types.SimpleNamespace(server=types.SimpleNamespace(id="c", address=address))

def connect(c):
    asyncio.run(addon.server_connect(c))

assert asyncio.run(addon.addresses("127.0.0.1", 80))[:1] == ["127.0.0.1"]
# Names are looked up on the computer; a stand-in, so the test needs no DNS.
async def addresses(host, port):
    return {"api.10.0.2.2.nip.io": ["10.0.2.2"], "example.com": ["93.184.215.14"], "gone.test": [], "localhost": ["fe80::1%lo0", "::1", "127.0.0.1"], "lvh.me": ["::1", "127.0.0.1"], "mac.local": ["::1", "fe80::2%en0", "127.0.0.1", "192.168.1.5"], "devbox": ["127.0.1.1"], "DevBox.lan": ["127.0.1.1"]}.get(host, [host])
addon.addresses = addresses

unset = connection(("10.0.2.2", 3000))
connect(unset)
assert unset.server.address == ("10.0.2.2", 3000), "without apollo_host_alias nothing changes"
options.apollo_host_alias = "10.0.2.2"
for over in (addon.server_connected, addon.server_connect_error):
    for host in ("10.0.2.2", "api.10.0.2.2.nip.io"):
        c = connection((host, 3000))
        connect(c)
        assert c.server.address == ("127.0.0.1", 3000), "connected to this computer"
        over(c)
        assert c.server.address == (host, 3000), "the address the app used again, so the connection is reused"
# Another host, and the proxy's own port (it would connect to itself).
for address in (("10.0.2.3", 3000), ("example.com", 80), ("gone.test", 80), ("10.0.2.2", 8080)):
    c = connection(address)
    connect(c)
    # Before server_connected, which gives the connection back the address asked for.
    assert c.server.address == address, address
    addon.server_connected(c)
assert addon.aliased == {}

# adb reverse to another port: only the device's own loopback, only the forwarded port.
options.apollo_reverse_ports = "3000:8081,9000:8080"
# The computer's own name: Debian's hosts file gives it a loopback address only.
socket.gethostname = lambda: "devbox.corp"
for over in (addon.server_connected, addon.server_connect_error):
    for host in ("localhost", "127.0.0.1", "::1", "0.0.0.0", "lvh.me"):
        c = connection((host, 3000))
        connect(c)
        assert c.server.address == ("localhost", 8081), (host, c.server.address)
        over(c)
        assert c.server.address == (host, 3000), "the address the app used again"
# mac.local resolves to loopback first, but also to the network: it is not the device's loopback.
for address in (("localhost", 3001), ("example.com", 3000), ("10.0.0.7", 3000), ("gone.test", 3000), ("mac.local", 3000), ("devbox", 3000), ("DevBox.lan", 3000), ("localhost", 8080)):
    c = connection(address)
    connect(c)
    # Before server_connected, which gives the connection back the address asked for.
    assert c.server.address == address, address
    addon.server_connected(c)
# 10.0.2.2 is the computer itself, not the device: its ports are not forwarded ones.
c = connection(("10.0.2.2", 3000))
connect(c)
assert c.server.address == ("127.0.0.1", 3000), c.server.address
addon.server_connected(c)
# A forward to the proxy's own port is not followed: the proxy would connect to itself.
c = connection(("localhost", 9000))
connect(c)
assert c.server.address == ("localhost", 9000), "never to the proxy itself"
options.apollo_reverse_ports = ""
assert [json.loads(l) for l in open(sys.argv[2])] == [{"host": "a.example.com", "port": 443}, {"host": "10.0.0.2", "port": 8443}]
assert os.stat(sys.argv[2]).st_mode & 0o777 == 0o600
`;

test('the capture addon announces its port once mitmdump holds it, passes TLS through and maps the host alias only when asked (python3)', (t) => {
  if (spawnSync('python3', ['--version']).status !== 0) {
    t.skip('python3 is not installed');
    return;
  }
  const root = tmpRoot();
  const r = spawnSync('python3', ['-I', '-B', '-c', PY_ADDON_TEST, CAPTURE_ADDON, path.join(root, 'tls.jsonl')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  rmSync(root, { recursive: true, force: true });
});
