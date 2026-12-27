import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import * as http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultSpawner, type ChildHandle, type Clock, type Runner, type Spawner } from '@apollo-run/devices';
import {
  allocateLoopbackPort,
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

function getViaProxy(proxyPort: number, url: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxyPort, path: url, method: 'GET', headers: { ...headers, host: new URL(url).host } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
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
      '-s', fileURLToPath(new URL('../addons/line_buffered.py', import.meta.url)),
      '--listen-host', '127.0.0.1',
      '--listen-port', String(given),
      '--set', `hardump=${rawHarPath}`,
      '--set', `confdir=${confdir}`,
      '--set',
      'flow_detail=0',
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
test('real mitmdump captures a request to a local server', { skip: realMitmdump ? false : 'mitmdump is not on PATH' }, async () => {
  await preflightMitmdump();
  const root = tmpRoot();
  const srv = await upstream();
  // Python must not be told from outside to write at once, and no probe connects: enough "client
  // connect" lines would push the listening line out of its buffer by luck.
  const env = { ...process.env };
  delete env.PYTHONUNBUFFERED;
  const cap = new NetworkCapture({ tmpRoot: root, signalCleanup: null, env, probe: async () => true });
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

test('listening line: only mitmdump announcing this port counts', async () => {
  const { listening } = await import('./capture.js');
  assert.equal(listening('HTTP(S) proxy listening at 127.0.0.1:8080.\n', 8080), true);
  assert.equal(listening('[12:00:00.000] HTTP(S) proxy listening at *:8080.', 8080), true);
  assert.equal(listening('HTTP(S) proxy listening at 127.0.0.1:80801.', 8080), false);
  assert.equal(listening('HTTP(S) proxy listening at 127.0.0.1:9090.', 8080), false);
  assert.equal(listening('', 8080), false);
});
