// End-to-end over a real pipe: spawns dist/bin.js (argument array, no shell) and speaks MCP to it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { getEventListeners } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { z } from 'zod';
import { EXIT_CRASH, FLUSH_TIMEOUT_MS } from './main.js';
import { PACKAGE_INFO } from './package-info.js';
import { defineTool, type AnyTool } from './registry.js';
import { EXIT_OK, EXIT_SIGHUP, EXIT_SIGINT, EXIT_SIGTERM, runStdio, type ShutdownSignal, type SignalSource } from './stdio.js';
import { BUILTIN_TOOLS } from './tools/index.js';

const BIN = fileURLToPath(new URL('./bin.js', import.meta.url));
const FIXTURE_BIN = fileURLToPath(new URL('./fixtures/stdio-bin.js', import.meta.url));
const SECRET = 'sk-test-must-never-appear-0123456789';
const MODERN = '2026-07-28';

function workspace(t: { after(fn: () => void): void }): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'apollo-mcp-stdio-')));
  mkdirSync(path.join(dir, '.apollo'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function childEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  return { ...env, OPENAI_API_KEY: SECRET };
}

interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

interface Child {
  proc: ChildProcessWithoutNullStreams;
  stdout: () => string;
  stderr: () => string;
  /** Resolves once the process has exited and its stdout and stderr are closed. */
  exited: Promise<Exit>;
  /** Resolves with the first stdout JSON-RPC message carrying this id; rejects if the child exits first. */
  response(id: number): Promise<Record<string, unknown>>;
  send(message: object): void;
  /** Resolves when stderr matches; rejects if the child exits first. */
  waitForStderr(pattern: RegExp): Promise<void>;
}

function start(t: { after(fn: () => void): void }, cwd: string, bin = BIN): Child {
  const proc = spawn(process.execPath, [bin], { cwd, env: childEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
  });
  let out = '';
  let err = '';
  let exit: Exit | undefined;
  const waiters: { check: () => boolean; fail: (error: Error) => void; what: string }[] = [];
  const poke = (): void => {
    for (const w of [...waiters]) if (w.check()) waiters.splice(waiters.indexOf(w), 1);
  };
  proc.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    out += chunk;
    poke();
  });
  proc.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    err += chunk;
    poke();
  });
  const gone = (what: string): Error =>
    new Error(`apollo-mcp exited (${JSON.stringify(exit)}) before ${what}\nstderr:\n${err}`);
  const exited = new Promise<Exit>((resolve) =>
    // 'close', not 'exit': by then all of stdout and stderr has been read.
    proc.on('close', (code, signal) => {
      exit = { code, signal };
      poke();
      for (const w of waiters.splice(0)) w.fail(gone(w.what));
      resolve(exit);
    }),
  );
  const until = <T>(what: string, probe: () => T | undefined): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const check = (): boolean => {
        const value = probe();
        if (value === undefined) return false;
        resolve(value);
        return true;
      };
      if (check()) return;
      if (exit) reject(gone(what));
      else waiters.push({ check, fail: reject, what });
    });
  const messages = (): Record<string, unknown>[] =>
    out
      .split('\n')
      .filter((line) => line.trim() !== '')
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as Record<string, unknown>];
        } catch {
          return []; // the stdout cleanliness test reports it
        }
      });
  return {
    proc,
    stdout: () => out,
    stderr: () => err,
    exited,
    response: (id) => until(`response ${id}`, () => (out.endsWith('\n') ? messages().find((m) => m.id === id) : undefined)),
    send: (message) => proc.stdin.write(`${JSON.stringify(message)}\n`),
    waitForStderr: async (pattern) => {
      await until(`stderr matched ${pattern}`, () => (pattern.test(err) ? true : undefined));
    },
  };
}

async function initialize(child: Child): Promise<void> {
  child.send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'raw', version: '0' } },
  });
  await child.response(1);
  child.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
}

// A guard against a hang, not a speed limit: each test spawns a server, which alone can take seconds on a busy machine.
const TIMEOUT = { timeout: 60_000 };
const POSIX_SIGNALS = { ...TIMEOUT, skip: process.platform === 'win32' && 'no POSIX signals' };
const SIGNAL_EXIT: Record<ShutdownSignal, number> = { SIGHUP: EXIT_SIGHUP, SIGINT: EXIT_SIGINT, SIGTERM: EXIT_SIGTERM };

for (const mode of ['legacy', 'modern'] as const) {
  test(`a stdio client (${mode} era) lists tools and calls get_server_info`, TIMEOUT, async (t) => {
    const cwd = workspace(t);
    const stderr = new PassThrough();
    let log = '';
    stderr.setEncoding('utf8').on('data', (chunk: string) => (log += chunk));
    const transport = new StdioClientTransport({ command: process.execPath, args: [BIN], cwd, env: childEnv(), stderr: 'pipe' });
    transport.stderr?.pipe(stderr);
    const client = new Client(
      { name: 'apollo-mcp-test', version: '0.0.0' },
      mode === 'modern' ? { versionNegotiation: { mode: { pin: MODERN } } } : {},
    );
    await client.connect(transport);
    t.after(() => client.close());
    assert.equal(client.getProtocolEra(), mode);
    if (mode === 'modern') assert.equal(client.getNegotiatedProtocolVersion(), MODERN);
    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.map((tool) => tool.name),
      BUILTIN_TOOLS.map((tool) => tool.name),
    );
    const result = await client.callTool({ name: 'get_server_info', arguments: {} });
    assert.equal(result.isError, undefined);
    const out = result.structuredContent as { version: string; workspace: { root: string } | null };
    assert.equal(out.version, PACKAGE_INFO.version);
    assert.equal(out.workspace?.root, cwd);
    await client.close();
    assert.match(log, /serving MCP on stdio/);
    assert.doesNotMatch(log, new RegExp(SECRET));
  });
}

test('stdout carries only JSON-RPC; logs go to stderr; no secret is echoed', TIMEOUT, async (t) => {
  const child = start(t, workspace(t));
  child.send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'raw', version: '0' } },
  });
  const init = await child.response(1);
  assert.deepEqual((init.result as { serverInfo: unknown }).serverInfo, { name: PACKAGE_INFO.name, version: PACKAGE_INFO.version, title: 'apollo-run' });
  child.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  child.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  child.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_server_info', arguments: {} } });
  child.send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_server_info', arguments: { apiKey: SECRET } } });
  child.send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'no_such_tool', arguments: {} } });
  const [list, call, bad, missing] = await Promise.all([child.response(2), child.response(3), child.response(4), child.response(5)]);
  assert.deepEqual(
    (list.result as { tools: { name: string }[] }).tools.map((tool) => tool.name),
    BUILTIN_TOOLS.map((tool) => tool.name),
  );
  assert.equal((call.result as { isError?: boolean }).isError, undefined);
  assert.equal((bad.result as { isError?: boolean }).isError, true);
  assert.ok(missing.error, 'unknown tool is a JSON-RPC error');
  child.proc.stdin.end();
  assert.deepEqual(await child.exited, { code: EXIT_OK, signal: null });

  const lines = child.stdout().split('\n');
  assert.equal(lines.pop(), '', 'stdout ends with a newline');
  for (const line of lines) {
    const message = JSON.parse(line) as { jsonrpc?: unknown };
    assert.equal(message.jsonrpc, '2.0', `not JSON-RPC on stdout: ${line}`);
  }
  assert.equal(lines.length, 5, 'one response per request, nothing else');
  assert.match(child.stderr(), /apollo-mcp: @apollo-run\/mcp \S+ serving MCP on stdio/);
  assert.match(child.stderr(), /shutting down: stdin closed/);
  assert.doesNotMatch(child.stdout() + child.stderr(), new RegExp(SECRET));
});

test('the server exits 0 when stdin closes', TIMEOUT, async (t) => {
  const child = start(t, tmpdir());
  await child.waitForStderr(/serving MCP on stdio/);
  child.proc.stdin.end();
  assert.deepEqual(await child.exited, { code: EXIT_OK, signal: null });
  assert.equal(child.stdout(), '');
});

for (const signal of ['SIGTERM', 'SIGHUP'] as const) {
  test(`${signal} shuts the server down gracefully`, POSIX_SIGNALS, async (t) => {
    const child = start(t, tmpdir());
    await child.waitForStderr(/serving MCP on stdio/);
    child.proc.kill(signal);
    assert.deepEqual(await child.exited, { code: SIGNAL_EXIT[signal], signal: null });
    assert.match(child.stderr(), new RegExp(`shutting down: ${signal}`));
    assert.equal(child.stdout(), '');
  });
}

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

// SIGHUP too: no driver listens for it, and a command that runs just then must not make it fatal
// before the process has killed what it holds.
for (const second of ['SIGTERM', 'SIGHUP'] as const) {
  test(`a second signal (${second}) leaves no driver process running`, POSIX_SIGNALS, async (t) => {
    const child = start(t, workspace(t), FIXTURE_BIN);
    await initialize(child);
    child.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'hold', arguments: {} } });
    await child.waitForStderr(/fixture: holding \d+\n/);
    const pid = Number(/fixture: holding (\d+)/.exec(child.stderr())![1]);
    // The one this test started, if it was left behind.
    t.after(() => { if (alive(pid)) process.kill(pid, 'SIGKILL'); });
    child.proc.kill('SIGTERM');
    await child.waitForStderr(/fixture: command started/);
    child.proc.kill(second);
    assert.deepEqual(await child.exited, { code: SIGNAL_EXIT[second], signal: null });
    // The release never ends: the second signal bounds the wait for it.
    assert.match(child.stderr(), /the releases did not finish within 2000 ms; exiting anyway/);
    // It was sent SIGKILL before the exit; the system may take a moment to take it away.
    for (let i = 0; i < 100 && alive(pid); i++) await sleep(20);
    assert.equal(alive(pid), false, 'the driver process is killed');
  });
}

// The drivers' shared cleanup would end the process once its own work is done: here the server
// ends itself, after the calls it has under way.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  test(`a first ${signal} lets a call finish although its driver is released sooner`, POSIX_SIGNALS, async (t) => {
    const dir = workspace(t);
    const marker = path.join(dir, 'report');
    const child = start(t, dir, FIXTURE_BIN);
    await initialize(child);
    child.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'slow', arguments: { cleanupMs: 700, marker, driver: true } } });
    await child.waitForStderr(/fixture: slow started/);
    child.proc.kill(signal);
    assert.deepEqual(await child.exited, { code: SIGNAL_EXIT[signal], signal: null });
    assert.match(child.stderr(), /fixture: driver released/);
    assert.equal(readFileSync(marker, 'utf8'), 'cleaned up', 'the call finished before the process exited');
  });
}

// A host that closes stdin and then signals, or sends SIGINT and then SIGTERM, must not cut off
// the releases under way.
for (const first of ['SIGINT', 'stdin closed'] as const) {
  test(`a signal during the shutdown (${first}, then SIGTERM) lets a release under way finish before the exit`, POSIX_SIGNALS, async (t) => {
    const dir = workspace(t);
    const marker = path.join(dir, 'cleaned-up');
    const child = start(t, dir, FIXTURE_BIN);
    await initialize(child);
    child.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'slow', arguments: { cleanupMs: 700, marker } } });
    await child.waitForStderr(/fixture: slow started/);
    if (first === 'stdin closed') child.proc.stdin.end();
    else child.proc.kill(first);
    await child.waitForStderr(/shutting down: /);
    child.proc.kill('SIGTERM');
    assert.deepEqual(await child.exited, { code: SIGNAL_EXIT.SIGTERM, signal: null });
    assert.equal(readFileSync(marker, 'utf8'), 'cleaned up', 'the release finished before the process exited');
  });
}

/** runStdio with its signals in the test's hands: `send` delivers one, at once. */
function signalled(): { send(name: ShutdownSignal): void; done: Promise<number>; hurried(): number; log(): string; listeners: Map<string, () => void>; abort: AbortController } {
  const listeners = new Map<string, () => void>();
  const signals: SignalSource = {
    on: (name, listener) => listeners.set(name, listener),
    off: (name) => listeners.delete(name),
  };
  const abort = new AbortController();
  let log = '';
  let hurried = 0;
  const done = runStdio(
    {
      cwd: tmpdir(), home: '', stdin: new PassThrough(), stdout: new PassThrough(),
      stderr: { write: (s: string) => (log += s) }, signals, abort: abort.signal,
      hurryDrivers: () => { hurried++; },
      whatIsLeft: () => ['dev: cleanup restore system locales: not finished'],
    },
    { closeTimeoutMs: 60_000 },
  );
  assert.deepEqual([...listeners.keys()].sort(), ['SIGHUP', 'SIGINT', 'SIGTERM']);
  return { send: (name) => listeners.get(name)?.(), done, hurried: () => hurried, log: () => log, listeners, abort };
}

test('runStdio: a second signal hurries the drivers, the one after it resolves at once and removes the listeners', TIMEOUT, async () => {
  const run = signalled();
  run.send('SIGINT');
  run.send('SIGTERM');
  assert.equal(run.hurried(), 1);
  run.send('SIGINT');
  assert.equal(await run.done, SIGNAL_EXIT.SIGINT);
  assert.equal(run.listeners.size, 0, 'signal listeners are removed');
  assert.equal(getEventListeners(run.abort.signal, 'abort').length, 0, 'the abort listener is removed');
  assert.match(run.log(), /SIGTERM while shutting down/);
  assert.match(run.log(), /SIGINT again; exiting now/);
  assert.match(run.log(), /warning: dev: cleanup restore system locales: not finished/);
});

test('runStdio: a repeated SIGHUP, as a closing terminal sends it, is one request', TIMEOUT, async () => {
  const run = signalled();
  run.send('SIGHUP');
  run.send('SIGHUP');
  assert.equal(await run.done, SIGNAL_EXIT.SIGHUP);
  assert.equal(run.hurried(), 0);
  assert.doesNotMatch(run.log(), /while shutting down|again/);
});

for (const how of ['stdin closed', 'SIGTERM', 'SIGHUP'] as const) {
  test(`shutdown (${how}) waits for a running tool's 200 ms cleanup before the process exits`, how === 'stdin closed' ? TIMEOUT : POSIX_SIGNALS, async (t) => {
    const dir = workspace(t);
    const marker = path.join(dir, 'cleaned-up');
    const child = start(t, dir, FIXTURE_BIN);
    await initialize(child);
    child.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'slow', arguments: { cleanupMs: 200, marker } } });
    await child.waitForStderr(/fixture: slow started/);
    if (how === 'stdin closed') child.proc.stdin.end();
    else child.proc.kill(how);
    const code = how === 'stdin closed' ? EXIT_OK : SIGNAL_EXIT[how];
    assert.deepEqual(await child.exited, { code, signal: null });
    assert.equal(readFileSync(marker, 'utf8'), 'cleaned up', 'the tool finished its cleanup before the process exited');
    const log = child.stderr();
    const cleaned = log.indexOf('fixture: slow cleaned up');
    assert.ok(cleaned >= 0, `the tool finished its cleanup before exit; stderr:\n${log}`);
    assert.ok(cleaned < log.indexOf(`exiting with code ${code}`), 'cleanup ends before the exit');
    assert.match(log, /waiting up to 5000 ms for 1 tool call\(s\) to finish/);
    if (how !== 'stdin closed') {
      // The connection was still open, so the aborted call got its answer.
      const answer = (await child.response(2)).result as { isError?: boolean; content: { text: string }[] };
      assert.equal(answer.isError, true);
      assert.match(answer.content[0]?.text ?? '', new RegExp(`apollo-mcp is shutting down: ${how}`));
    }
  });
}

test('SIGHUP, then the pipes close (the terminal went away): a running tool still cleans up and the server exits 129', POSIX_SIGNALS, async (t) => {
  const dir = workspace(t);
  const marker = path.join(dir, 'cleaned-up');
  const child = start(t, dir, FIXTURE_BIN);
  await initialize(child);
  child.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'slow', arguments: { cleanupMs: 300, marker } } });
  await child.waitForStderr(/fixture: slow started/);
  const exit = new Promise<Exit>((resolve) => child.proc.on('exit', (code, signal) => resolve({ code, signal })));
  child.proc.kill('SIGHUP');
  await child.waitForStderr(/shutting down: SIGHUP/);
  // From here on stderr is gone: the marker file is the only evidence of the cleanup.
  child.proc.stdout.destroy();
  child.proc.stderr.destroy();
  child.proc.stdin.destroy();
  assert.deepEqual(await exit, { code: EXIT_SIGHUP, signal: null });
  assert.ok(existsSync(marker), 'the tool finished its cleanup before the process exited');
  assert.equal(readFileSync(marker, 'utf8'), 'cleaned up');
});

for (const kind of ['exception', 'rejection'] as const) {
  test(`an unhandled ${kind} is logged to stderr redacted and exits 1`, TIMEOUT, async (t) => {
    const child = start(t, tmpdir(), FIXTURE_BIN);
    await initialize(child);
    child.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'crash', arguments: { kind } } });
    assert.deepEqual(await child.exited, { code: 1, signal: null });
    const label = kind === 'exception' ? 'uncaught exception' : 'unhandled rejection';
    assert.match(child.stderr(), new RegExp(`apollo-mcp: ${label}: boom \\*\\*\\*\\n`));
    assert.doesNotMatch(child.stdout() + child.stderr(), new RegExp(SECRET));
  });
}

test('a crash aborts running tool calls at once (their abort listeners run) and still exits 1 without waiting for their cleanup', TIMEOUT, async (t) => {
  const dir = workspace(t);
  const abortMarker = path.join(dir, 'aborted');
  const marker = path.join(dir, 'cleaned-up');
  const child = start(t, dir, FIXTURE_BIN);
  await initialize(child);
  child.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'slow', arguments: { cleanupMs: 10_000, marker, abortMarker } } });
  await child.waitForStderr(/fixture: slow started/);
  const begun = Date.now();
  child.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'crash', arguments: { kind: 'exception' } } });
  assert.deepEqual(await child.exited, { code: EXIT_CRASH, signal: null });
  const took = Date.now() - begun;
  assert.equal(readFileSync(abortMarker, 'utf8'), 'aborted', "the tool's abort listener ran before the exit");
  assert.ok(!existsSync(marker), "the exit did not wait for the tool's 10 s cleanup");
  // The exit itself is bounded by FLUSH_TIMEOUT_MS; the slack is for a loaded machine.
  assert.ok(took < FLUSH_TIMEOUT_MS + 3_000, `exited ${took} ms after the crash`);
  assert.match(child.stderr(), /apollo-mcp: uncaught exception: boom \*\*\*\n/);
  assert.doesNotMatch(child.stdout() + child.stderr(), new RegExp(SECRET));
});

test('a crash whose reason cannot be formatted still exits 1, with a fallback line', TIMEOUT, async (t) => {
  const child = start(t, tmpdir(), FIXTURE_BIN);
  await initialize(child);
  child.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'crash', arguments: { kind: 'unformattable' } } });
  assert.deepEqual(await child.exited, { code: 1, signal: null });
  assert.match(child.stderr(), /apollo-mcp: unhandled rejection \(its message could not be formatted\)\n/);
});

test('when the host dies (all three pipes close), a running tool still cleans up and the server exits 0', TIMEOUT, async (t) => {
  const dir = workspace(t);
  const marker = path.join(dir, 'cleaned-up');
  const child = start(t, dir, FIXTURE_BIN);
  await initialize(child);
  child.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'slow', arguments: { cleanupMs: 300, marker } } });
  await child.waitForStderr(/fixture: slow started/);
  const exit = new Promise<Exit>((resolve) => child.proc.on('exit', (code, signal) => resolve({ code, signal })));
  // Every later write of the server, logs and the call's answer, now fails with EPIPE.
  child.proc.stdout.destroy();
  child.proc.stderr.destroy();
  child.proc.stdin.destroy();
  assert.deepEqual(await exit, { code: EXIT_OK, signal: null });
  assert.ok(existsSync(marker), 'the tool finished its cleanup before the process exited');
  assert.equal(readFileSync(marker, 'utf8'), 'cleaned up');
});

const stuckTool = (started: () => void): AnyTool =>
  defineTool({
    name: 'stuck',
    title: 'Stuck',
    description: 'Ignores its signal and never settles.',
    input: z.object({}),
    output: z.object({}),
    hints: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run() {
      started();
      return new Promise<Record<string, never>>(() => {});
    },
  });

interface StuckServer {
  stdin: PassThrough;
  done: Promise<number>;
  listeners: Map<string, () => void>;
  log: () => string;
  send(message: object): void;
}

/** runStdio on in-memory streams with closeTimeoutMs 150 and one `stuck` call running. */
async function stuckServer(stdout: Writable = new PassThrough()): Promise<StuckServer> {
  let started!: () => void;
  const running = new Promise<void>((resolve) => (started = resolve));
  const stdin = new PassThrough();
  const listeners = new Map<string, () => void>();
  const signals: SignalSource = {
    on: (signal, listener) => listeners.set(signal, listener),
    off: (signal) => listeners.delete(signal),
  };
  let log = '';
  const done = runStdio(
    { cwd: tmpdir(), home: '', stdin, stdout, stderr: { write: (s: string) => (log += s) }, signals },
    { tools: [stuckTool(started)], closeTimeoutMs: 150 },
  );
  const send = (message: object): void => void stdin.write(`${JSON.stringify(message)}\n`);
  send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'raw', version: '0' } },
  });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'stuck', arguments: {} } });
  await running;
  return { stdin, done, listeners, log: () => log, send };
}

test('runStdio: aborting deps.abort aborts running tools synchronously, without stopping the server', TIMEOUT, async () => {
  let started!: () => void;
  const running = new Promise<void>((resolve) => (started = resolve));
  let seen: unknown;
  const waits = defineTool({
    name: 'waits',
    title: 'Waits',
    description: 'Runs until aborted.',
    input: z.object({}),
    output: z.object({}),
    hints: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run(_input, ctx) {
      started();
      return new Promise<Record<string, never>>((_resolve, reject) => {
        const onAbort = (): void => {
          seen = ctx.signal.reason;
          reject(seen);
        };
        ctx.signal.addEventListener('abort', onAbort, { once: true });
      });
    },
  });
  const stdin = new PassThrough();
  const abort = new AbortController();
  let log = '';
  const done = runStdio(
    {
      cwd: tmpdir(),
      home: '',
      stdin,
      stdout: new PassThrough(),
      stderr: { write: (s: string) => (log += s) },
      signals: { on: () => undefined, off: () => undefined },
      abort: abort.signal,
    },
    { tools: [waits] },
  );
  const send = (message: object): void => void stdin.write(`${JSON.stringify(message)}\n`);
  send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'raw', version: '0' } },
  });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'waits', arguments: {} } });
  await running;
  const reason = new Error('apollo-mcp crashed (test)');
  abort.abort(reason);
  assert.equal(seen, reason, "the tool's abort listener ran before abort() returned, with its reason");
  assert.doesNotMatch(log, /shutting down/, 'the server keeps running');
  stdin.end();
  assert.equal(await done, EXIT_OK);
});

test('runStdio: the wait for running tools is bounded by closeTimeoutMs', TIMEOUT, async () => {
  const server = await stuckServer();
  const begun = Date.now();
  server.listeners.get('SIGTERM')?.();
  assert.equal(await server.done, EXIT_SIGTERM);
  assert.ok(Date.now() - begun >= 140, 'it waited for the stuck call');
  assert.match(server.log(), /1 tool call\(s\) still running; shutdown did not finish within 150 ms; exiting anyway/);
  assert.equal(server.listeners.size, 0, 'signal listeners are removed');
});

/** A stdout whose writes fail with EPIPE once `broken` is set, as a pipe whose reader exited. */
function breakableStdout(): Writable & { broken: boolean } {
  const stdout = new Writable({
    write(_chunk, _encoding, callback) {
      if (stdout.broken) callback(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
      else callback();
    },
  }) as Writable & { broken: boolean };
  stdout.broken = false;
  return stdout;
}

const connectionEnds: { how: string; reason: RegExp; end(server: StuckServer, stdout: Writable & { broken: boolean }): void }[] = [
  {
    how: 'stdin fails',
    reason: /shutting down: stdin failed: read EIO/,
    end: (server) => void server.stdin.emit('error', Object.assign(new Error('read EIO'), { code: 'EIO' })),
  },
  {
    how: 'stdout fails with EPIPE',
    reason: /shutting down: stdout closed: write EPIPE/,
    end: (server, stdout) => {
      stdout.broken = true;
      server.send({ jsonrpc: '2.0', id: 3, method: 'ping' });
    },
  },
  {
    how: 'the transport closes itself on an oversized line',
    reason: /stdio: ReadBuffer exceeded maximum size[^\n]*\n.*shutting down: the stdio connection closed/s,
    end: (server) => void server.stdin.write(Buffer.alloc(10 * 1024 * 1024 + 1, 0x61)),
  },
];

for (const { how, reason, end } of connectionEnds) {
  test(`runStdio: when ${how}, shutdown starts and its wait is bounded`, TIMEOUT, async () => {
    const stdout = breakableStdout();
    const server = await stuckServer(stdout);
    end(server, stdout);
    assert.equal(await server.done, EXIT_OK);
    const log = server.log();
    assert.match(log, reason);
    assert.match(log, /1 tool call\(s\) still running; shutdown did not finish within 150 ms; exiting anyway/);
    assert.equal(server.listeners.size, 0, 'signal listeners are removed');
  });
}
