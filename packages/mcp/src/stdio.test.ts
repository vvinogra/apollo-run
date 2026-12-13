// End-to-end over a real pipe: spawns dist/bin.js (argument array, no shell) and speaks MCP to it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { PACKAGE_INFO } from './package-info.js';
import { EXIT_OK, EXIT_SIGTERM, runStdio, type SignalSource } from './stdio.js';

const BIN = fileURLToPath(new URL('./bin.js', import.meta.url));
const SECRET = 'sk-test-must-never-appear-0123456789';
const MODERN = '2026-07-28';

function workspace(t: { after(fn: () => void): void }): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'appolo-mcp-stdio-')));
  mkdirSync(path.join(dir, '.appolo'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function childEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  return { ...env, OPENAI_API_KEY: SECRET };
}

interface Child {
  proc: ChildProcessWithoutNullStreams;
  stdout: () => string;
  stderr: () => string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** Resolves with the first stdout JSON-RPC message carrying this id. */
  response(id: number): Promise<Record<string, unknown>>;
  send(message: object): void;
  waitForStderr(pattern: RegExp): Promise<void>;
}

function start(t: { after(fn: () => void): void }, cwd: string): Child {
  const proc = spawn(process.execPath, [BIN], { cwd, env: childEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
  });
  let out = '';
  let err = '';
  const waiters: { check: () => boolean }[] = [];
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
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    proc.on('exit', (code, signal) => resolve({ code, signal })),
  );
  const until = <T>(probe: () => T | undefined): Promise<T> =>
    new Promise<T>((resolve) => {
      const check = (): boolean => {
        const value = probe();
        if (value === undefined) return false;
        resolve(value);
        return true;
      };
      if (!check()) waiters.push({ check });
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
    response: (id) => until(() => (out.endsWith('\n') ? messages().find((m) => m.id === id) : undefined)),
    send: (message) => proc.stdin.write(`${JSON.stringify(message)}\n`),
    waitForStderr: async (pattern) => {
      await until(() => (pattern.test(err) ? true : undefined));
    },
  };
}

for (const mode of ['legacy', 'modern'] as const) {
  test(`a stdio client (${mode} era) lists tools and calls version`, async (t) => {
    const cwd = workspace(t);
    const stderr = new PassThrough();
    let log = '';
    stderr.setEncoding('utf8').on('data', (chunk: string) => (log += chunk));
    const transport = new StdioClientTransport({ command: process.execPath, args: [BIN], cwd, env: childEnv(), stderr: 'pipe' });
    transport.stderr?.pipe(stderr);
    const client = new Client(
      { name: 'appolo-mcp-test', version: '0.0.0' },
      mode === 'modern' ? { versionNegotiation: { mode: { pin: MODERN } } } : {},
    );
    await client.connect(transport);
    t.after(() => client.close());
    assert.equal(client.getProtocolEra(), mode);
    if (mode === 'modern') assert.equal(client.getNegotiatedProtocolVersion(), MODERN);
    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.map((tool) => tool.name),
      ['version'],
    );
    const result = await client.callTool({ name: 'version', arguments: {} });
    assert.equal(result.isError, undefined);
    const out = result.structuredContent as { version: string; workspace: { root: string } | null };
    assert.equal(out.version, PACKAGE_INFO.version);
    assert.equal(out.workspace?.root, cwd);
    await client.close();
    assert.match(log, /serving MCP on stdio/);
    assert.doesNotMatch(log, new RegExp(SECRET));
  });
}

test('stdout carries only JSON-RPC; logs go to stderr; no secret is echoed', async (t) => {
  const child = start(t, workspace(t));
  child.send({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'raw', version: '0' } },
  });
  const init = await child.response(1);
  assert.deepEqual((init.result as { serverInfo: unknown }).serverInfo, { name: PACKAGE_INFO.name, version: PACKAGE_INFO.version, title: 'appolo-run' });
  child.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  child.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  child.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'version', arguments: {} } });
  child.send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'version', arguments: { apiKey: SECRET } } });
  child.send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'no_such_tool', arguments: {} } });
  const [list, call, bad, missing] = await Promise.all([child.response(2), child.response(3), child.response(4), child.response(5)]);
  assert.deepEqual(
    (list.result as { tools: { name: string }[] }).tools.map((tool) => tool.name),
    ['version'],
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
  assert.match(child.stderr(), /appolo-mcp: @appolo\/mcp \S+ serving MCP on stdio/);
  assert.match(child.stderr(), /shutting down: stdin closed/);
  assert.doesNotMatch(child.stdout() + child.stderr(), new RegExp(SECRET));
});

test('the server exits 0 when stdin closes', async (t) => {
  const child = start(t, tmpdir());
  await child.waitForStderr(/serving MCP on stdio/);
  child.proc.stdin.end();
  assert.deepEqual(await child.exited, { code: EXIT_OK, signal: null });
  assert.equal(child.stdout(), '');
});

test('SIGTERM shuts the server down gracefully', { skip: process.platform === 'win32' && 'no POSIX signals' }, async (t) => {
  const child = start(t, tmpdir());
  await child.waitForStderr(/serving MCP on stdio/);
  child.proc.kill('SIGTERM');
  assert.deepEqual(await child.exited, { code: EXIT_SIGTERM, signal: null });
  assert.match(child.stderr(), /shutting down: SIGTERM/);
  assert.equal(child.stdout(), '');
});

test('runStdio: a second signal resolves at once and removes the signal listeners', async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const listeners = new Map<string, () => void>();
  const signals: SignalSource = {
    on: (signal, listener) => listeners.set(signal, listener),
    off: (signal) => listeners.delete(signal),
  };
  let log = '';
  const done = runStdio(
    { cwd: tmpdir(), home: '', stdin, stdout, stderr: { write: (s: string) => (log += s) }, signals },
    { closeTimeoutMs: 60_000 },
  );
  listeners.get('SIGINT')?.();
  listeners.get('SIGINT')?.();
  assert.equal(await done, 130);
  assert.equal(listeners.size, 0, 'signal listeners are removed');
  assert.match(log, /SIGINT again; exiting now/);
});
