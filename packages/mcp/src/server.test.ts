import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { PACKAGE_INFO } from './package-info.js';
import { envSecretRedactor } from './redaction.js';
import { defineTool, type AnyTool } from './registry.js';
import { createServer, type ServerDeps } from './server.js';

const SECRET = 'sk-test-0123456789abcdef';

function tempDir(t: { after(fn: () => void): void }): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'appolo-mcp-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

interface Connected {
  client: Client;
  stderr: string[];
}

async function connect(
  t: { after(fn: () => Promise<void> | void): void },
  deps: Partial<ServerDeps> = {},
  tools?: readonly AnyTool[],
): Promise<Connected> {
  const stderr: string[] = [];
  const server = createServer(
    { cwd: deps.cwd ?? tmpdir(), home: deps.home ?? '', stderr: { write: (s: string) => stderr.push(s) }, ...deps },
    tools ? { tools } : {},
  );
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'appolo-mcp-test', version: '0.0.0' });
  await client.connect(clientSide);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  return { client, stderr };
}

function text(result: Awaited<ReturnType<Client['callTool']>>): string {
  const first = result.content[0];
  assert.ok(first && first.type === 'text', 'first content block is text');
  return first.text;
}

test('serverInfo comes from package.json; tools/list shows version with strict input and output schemas', async (t) => {
  const { client } = await connect(t);
  assert.deepEqual(client.getServerVersion(), { name: PACKAGE_INFO.name, version: PACKAGE_INFO.version, title: 'appolo-run' });
  assert.equal(PACKAGE_INFO.name, '@appolo/mcp');
  const { tools } = await client.listTools();
  const version = tools.find((tool) => tool.name === 'version');
  assert.ok(version, 'version tool is listed');
  assert.equal(version.inputSchema.additionalProperties, false);
  assert.ok(version.outputSchema, 'output schema is advertised');
  assert.deepEqual(version.annotations, {
    title: 'appolo-run version',
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
});

test('version reports the workspace found from cwd, like the CLI', async (t) => {
  const root = tempDir(t);
  mkdirSync(path.join(root, '.appolo'));
  const nested = path.join(root, 'app', 'src');
  mkdirSync(nested, { recursive: true });
  const { client } = await connect(t, { cwd: nested });
  const result = await client.callTool({ name: 'version', arguments: {} });
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent, {
    name: PACKAGE_INFO.name,
    version: PACKAGE_INFO.version,
    node: process.versions.node,
    tools: ['version'],
    workspace: { root, testsDir: path.join(root, '.appolo', 'tests') },
  });
  assert.deepEqual(JSON.parse(text(result)), result.structuredContent);
});

test('version without a workspace: workspace null and the reason, not a tool error', async (t) => {
  const dir = tempDir(t);
  const { client } = await connect(t, { cwd: dir, home: dir });
  const result = await client.callTool({ name: 'version', arguments: {} });
  assert.equal(result.isError, undefined);
  const out = result.structuredContent as { workspace: unknown; workspaceProblem?: string };
  assert.equal(out.workspace, null);
  assert.match(out.workspaceProblem ?? '', /No appolo workspace found/);
});

test('unknown arguments are an input error the model can read', async (t) => {
  const { client } = await connect(t);
  const result = await client.callTool({ name: 'version', arguments: { path: '/etc' } });
  assert.equal(result.isError, true);
  assert.match(text(result), /Unrecognized key/);
});

test('registry: a tool error is redacted, returned as isError and logged to stderr only', async (t) => {
  const boom = defineTool({
    name: 'boom',
    title: 'Boom',
    description: 'Fails with a secret in its message.',
    input: z.object({ n: z.number().int() }),
    output: z.object({}),
    hints: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run() {
      throw new Error(`provider said: bad key ${SECRET}`);
    },
  });
  const { client, stderr } = await connect(t, { redact: envSecretRedactor({ OPENAI_API_KEY: SECRET }) }, [boom]);
  const result = await client.callTool({ name: 'boom', arguments: { n: 1 } });
  assert.equal(result.isError, true);
  assert.equal(text(result), 'provider said: bad key ***');
  assert.doesNotMatch(stderr.join(''), new RegExp(SECRET));
  assert.match(stderr.join(''), /tool boom failed: provider said: bad key \*\*\*/);

  // Bad arguments never reach run (which would answer "provider said: ...").
  for (const args of [{ n: 'one' }, { n: 1, extra: true }]) {
    const rejected = await client.callTool({ name: 'boom', arguments: args });
    assert.equal(rejected.isError, true);
    assert.match(text(rejected), /^Input validation error/);
  }
});

test('registry: undeclared result keys are dropped; an invalid result is an internal error', async (t) => {
  const leaky = defineTool({
    name: 'leaky',
    title: 'Leaky',
    description: 'Returns more than it declares.',
    input: z.object({ bad: z.boolean().optional() }),
    output: z.object({ ok: z.boolean() }),
    hints: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run({ bad }) {
      if (bad) return { ok: 'yes' } as unknown as { ok: boolean };
      return { ok: true, apiKey: SECRET } as { ok: boolean };
    },
  });
  const { client, stderr } = await connect(t, {}, [leaky]);
  const result = await client.callTool({ name: 'leaky', arguments: {} });
  assert.deepEqual(result.structuredContent, { ok: true });
  assert.doesNotMatch(JSON.stringify(result), new RegExp(SECRET));

  const invalid = await client.callTool({ name: 'leaky', arguments: { bad: true } });
  assert.equal(invalid.isError, true);
  assert.equal(text(invalid), 'internal error: leaky produced an invalid result');
  assert.match(stderr.join(''), /leaky returned a result that does not match its output schema/);
});

test('registry: ctx.signal aborts when the server shuts down', async (t) => {
  const shutdown = new AbortController();
  let started!: () => void;
  const running = new Promise<void>((resolve) => (started = resolve));
  const wait = defineTool({
    name: 'wait',
    title: 'Wait',
    description: 'Waits until aborted.',
    input: z.object({}),
    output: z.object({ reason: z.string() }),
    hints: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run(_input, ctx) {
      started();
      await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve, { once: true }));
      return { reason: String((ctx.signal.reason as Error).message) };
    },
  });
  const { client } = await connect(t, { shutdown: shutdown.signal }, [wait]);
  const call = client.callTool({ name: 'wait', arguments: {} });
  await running;
  shutdown.abort(new Error('stopping'));
  assert.deepEqual((await call).structuredContent, { reason: 'stopping' });
});

test('registry: tool names are checked before anything is registered', () => {
  const tool = (name: string): AnyTool =>
    defineTool({
      name,
      title: name,
      description: name,
      input: z.object({}),
      output: z.object({}),
      hints: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      async run() {
        return {};
      },
    });
  const deps: ServerDeps = { cwd: tmpdir(), home: '', stderr: { write: () => true } };
  assert.throws(() => createServer(deps, { tools: [tool('Run Test')] }), /invalid MCP tool name "Run Test"/);
  assert.throws(() => createServer(deps, { tools: [tool('a'), tool('a')] }), /duplicate MCP tool "a"/);
});

test('envSecretRedactor masks credential-like env values, not short or ordinary ones', () => {
  const redact = envSecretRedactor({ GITHUB_TOKEN: 'ghp_abcdefgh', DEBUG_KEY: 'true', HOME: '/home/someone-long', DB_PASSWORD: 'hunter2hunter2' });
  assert.equal(redact('token ghp_abcdefgh pw hunter2hunter2 home /home/someone-long true'), 'token *** pw *** home /home/someone-long true');
});
