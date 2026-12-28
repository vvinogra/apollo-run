import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { PACKAGE_INFO } from './package-info.js';
import { envSecretRedactor, isSecretEnvName, secretRedactor } from './redaction.js';
import { defineTool, InflightCalls, type AnyTool } from './registry.js';
import { RunService } from './runs.js';
import { createServer, type ServerBaseDeps, type ServerDeps } from './server.js';
import { BUILTIN_TOOLS } from './tools/index.js';

const SECRET = 'sk-test-0123456789abcdef';

function tempDir(t: { after(fn: () => void): void }): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'apollo-mcp-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

interface Connected {
  client: Client;
  stderr: string[];
}

async function connect(
  t: { after(fn: () => Promise<void> | void): void },
  deps: Partial<ServerBaseDeps> & { shutdown?: AbortSignal } = {},
  tools?: readonly AnyTool[],
): Promise<Connected> {
  const stderr: string[] = [];
  const server = createServer(
    {
      cwd: deps.cwd ?? tmpdir(),
      home: deps.home ?? '',
      stderr: { write: (s: string) => stderr.push(s) },
      ...deps,
      shutdown: deps.shutdown ?? new AbortController().signal,
    },
    tools ? { tools } : {},
  );
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'apollo-mcp-test', version: '0.0.0' });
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

test('serverInfo comes from package.json; tools/list shows get_server_info with strict input and output schemas', async (t) => {
  const { client } = await connect(t);
  assert.deepEqual(client.getServerVersion(), { name: PACKAGE_INFO.name, version: PACKAGE_INFO.version, title: 'apollo-run' });
  assert.equal(PACKAGE_INFO.name, '@apollo-run/mcp');
  const { tools } = await client.listTools();
  const info = tools.find((tool) => tool.name === 'get_server_info');
  assert.ok(info, 'get_server_info is listed');
  assert.equal(info.inputSchema.additionalProperties, false);
  assert.ok(info.outputSchema, 'output schema is advertised');
  assert.deepEqual(info.annotations, {
    title: 'apollo-run server info',
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
});

test('get_server_info reports the workspace found from cwd, like the CLI', async (t) => {
  const root = tempDir(t);
  mkdirSync(path.join(root, '.apollo'));
  const nested = path.join(root, 'app', 'src');
  mkdirSync(nested, { recursive: true });
  const { client } = await connect(t, { cwd: nested });
  const result = await client.callTool({ name: 'get_server_info', arguments: {} });
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent, {
    name: PACKAGE_INFO.name,
    version: PACKAGE_INFO.version,
    apiVersion: 4,
    node: process.versions.node,
    tools: BUILTIN_TOOLS.map((tool) => tool.name),
    groups: [
      { name: 'tests', enabled: true, tools: ['list_tests', 'run_tests', 'get_run', 'answer_run', 'stop_run', 'inspect_trace'] },
      { name: 'device', enabled: true, tools: ['list_devices', 'acquire_device', 'observe_device', 'act_on_device', 'wait_for_condition', 'get_ui_tree', 'install_app', 'save_as_test', 'release_device'] },
      { name: 'debug', enabled: true, tools: ['get_app_logs', 'get_network_requests', 'set_network_faults', 'get_app_state', 'get_app_performance', 'record_screen', 'export_bug_report'] },
    ],
    workspace: { root, testsDir: path.join(root, '.apollo', 'tests') },
  });
  assert.deepEqual(JSON.parse(text(result)), result.structuredContent);
});

test('get_server_info without a workspace: workspace null and the reason, not a tool error', async (t) => {
  const dir = tempDir(t);
  const { client } = await connect(t, { cwd: dir, home: dir });
  const result = await client.callTool({ name: 'get_server_info', arguments: {} });
  assert.equal(result.isError, undefined);
  const out = result.structuredContent as { workspace: unknown; workspaceProblem?: string };
  assert.equal(out.workspace, null);
  assert.match(out.workspaceProblem ?? '', /No apollo workspace found/);
});

test('unknown arguments are an input error the model can read', async (t) => {
  const { client } = await connect(t);
  const result = await client.callTool({ name: 'get_server_info', arguments: { path: '/etc' } });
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
  assert.equal(text(result), 'failed: provider said: bad key ***');
  assert.doesNotMatch(stderr.join(''), new RegExp(SECRET));
  assert.match(stderr.join(''), /tool boom failed \(failed\): provider said: bad key \*\*\*/);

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
  assert.equal(text(invalid), 'failed: internal error: leaky produced an invalid result');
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
  const deps: ServerDeps = { cwd: tmpdir(), home: '', stderr: { write: () => true }, shutdown: new AbortController().signal };
  assert.throws(() => createServer(deps, { tools: [tool('Run Test')] }), /invalid MCP tool name "Run Test"/);
  assert.throws(() => createServer(deps, { tools: [tool('a'), tool('a')] }), /duplicate MCP tool "a"/);
});

test('createServer: shutdown is required (types and runtime) unless a RunService is given', async (t) => {
  const base = { cwd: tmpdir(), home: '', stderr: { write: () => true } };
  // @ts-expect-error: a server that builds its own RunService needs the signal that cancels its runs.
  assert.throws(() => createServer(base), /deps\.shutdown is required unless deps\.runs is given/);
  const shutdown = new AbortController();
  t.after(() => shutdown.abort());
  const runs = new RunService({ ...base, env: {}, shutdown: shutdown.signal, inflight: new InflightCalls(), log: () => {} });
  const shared = createServer({ ...base, runs });
  await shared.close();
  await createServer({ ...base, shutdown: shutdown.signal }).close();
});

test('registry: nested objects reject unknown keys too', async (t) => {
  const nested = defineTool({
    name: 'nested',
    title: 'Nested',
    description: 'Takes nested strict objects.',
    input: z.object({
      options: z.strictObject({ device: z.string() }).optional(),
      steps: z.array(z.strictObject({ tap: z.string() })),
      byName: z.record(z.string(), z.strictObject({ n: z.number() })).optional(),
    }),
    output: z.object({ steps: z.number() }),
    hints: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run({ steps }) {
      return { steps: steps.length };
    },
  });
  const { client } = await connect(t, {}, [nested]);
  const ok = await client.callTool({ name: 'nested', arguments: { options: { device: 'emulator-5554' }, steps: [{ tap: 'Login' }] } });
  assert.deepEqual(ok.structuredContent, { steps: 1 });
  for (const args of [
    { options: { device: 'emulator-5554', command: 'id' }, steps: [] },
    { steps: [{ tap: 'Login', extra: true }] },
    { steps: [], byName: { a: { n: 1, extra: 2 } } },
  ]) {
    const rejected = await client.callTool({ name: 'nested', arguments: args });
    assert.equal(rejected.isError, true, JSON.stringify(args));
    assert.match(text(rejected), /^Input validation error.*Unrecognized key/s);
  }
});

test('registry: a tool whose nested input object accepts unknown keys is refused at registration', () => {
  const loose = defineTool({
    name: 'loose',
    title: 'Loose',
    description: 'Nested objects that would strip or keep unknown keys.',
    input: z.object({
      fine: z.strictObject({ a: z.string() }),
      options: z.object({ a: z.string() }),
      list: z.array(z.object({ b: z.number() })).optional(),
      map: z.record(z.string(), z.looseObject({})),
      either: z.union([z.strictObject({ c: z.string() }), z.object({ d: z.string() }).nullable()]),
      later: z.lazy(() => z.object({})),
      extra: z.strictObject({}).catchall(z.string()),
    }),
    output: z.object({}),
    hints: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run() {
      return {};
    },
  });
  const deps: ServerDeps = { cwd: tmpdir(), home: '', stderr: { write: () => true }, shutdown: new AbortController().signal };
  assert.throws(
    () => createServer(deps, { tools: [loose] }),
    (err: Error) => {
      assert.match(err.message, /MCP tool "loose": nested input objects must reject unknown keys; use z\.strictObject at /);
      const paths = err.message.slice(err.message.indexOf(' at ') + 4).split(', ');
      assert.deepEqual(paths, ['input.options', 'input.list[]', 'input.map.*', 'input.either', 'input.later', 'input.extra']);
      return true;
    },
  );
});

test('registry: every string value of a successful result is redacted, in structured and text content; keys are kept', async (t) => {
  const quoting = defineTool({
    name: 'quoting',
    title: 'Quoting',
    description: 'Returns text that quotes secrets.',
    input: z.object({}),
    output: z.object({
      message: z.string(),
      nested: z.object({ list: z.array(z.string()), count: z.number() }),
      byKey: z.record(z.string(), z.string()),
      json: z.string(),
    }),
    hints: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run() {
      return {
        message: `provider said: bad key ${SECRET}; db postgres://app:hunter2hunter2@db:5432/app`,
        nested: { list: [SECRET, 'plain'], count: 3 },
        byKey: { apiKey: SECRET, '***': 'a key that looks redacted stays as it is' },
        json: '{"url":"https://u:p@h","mail":"a@b.c"}',
      };
    },
  });
  const { client } = await connect(t, { redact: envSecretRedactor({ OPENAI_API_KEY: SECRET }) }, [quoting]);
  const result = await client.callTool({ name: 'quoting', arguments: {} });
  assert.equal(result.isError, undefined);
  const expected = {
    message: 'provider said: bad key ***; db postgres://app:***@db:5432/app',
    nested: { list: ['***', 'plain'], count: 3 },
    byKey: { apiKey: '***', '***': 'a key that looks redacted stays as it is' },
    json: '{"url":"https://u:***@h","mail":"a@b.c"}',
  };
  assert.deepEqual(result.structuredContent, expected);
  assert.deepEqual(JSON.parse(text(result)), expected);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(`${SECRET}|hunter2`));
});

test('registry: a secret in an object key is never renamed; the call fails with a generic error', async (t) => {
  const keyed = defineTool({
    name: 'keyed',
    title: 'Keyed',
    description: 'Puts a secret in a key.',
    input: z.object({}),
    output: z.object({ byKey: z.record(z.string(), z.boolean()) }),
    hints: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run() {
      return { byKey: { [SECRET]: true, plain: false } };
    },
  });
  const { client, stderr } = await connect(t, { redact: envSecretRedactor({ OPENAI_API_KEY: SECRET }) }, [keyed]);
  const result = await client.callTool({ name: 'keyed', arguments: {} });
  assert.equal(result.isError, true);
  assert.equal(text(result), 'failed: internal error: keyed produced an invalid result');
  assert.match(stderr.join(''), /keyed returned an object key with a secret in it, at result\.byKey\.\*\*\*/);
  assert.doesNotMatch(JSON.stringify(result) + stderr.join(''), new RegExp(SECRET));
});

test('registry: the result is redacted before it is validated; a value that no longer matches is a generic error', async (t) => {
  const prefixed = defineTool({
    name: 'prefixed',
    title: 'Prefixed',
    description: 'Returns a secret where the schema wants an sk- prefix.',
    input: z.object({}),
    output: z.object({ key: z.string().startsWith('sk-'), note: z.string().min(20) }),
    hints: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run() {
      return { key: SECRET, note: `quoted ${SECRET}` };
    },
  });
  const { client, stderr } = await connect(t, { redact: envSecretRedactor({ OPENAI_API_KEY: SECRET }) }, [prefixed]);
  const result = await client.callTool({ name: 'prefixed', arguments: {} });
  assert.equal(result.isError, true);
  assert.equal(text(result), 'failed: internal error: prefixed produced an invalid result');
  const log = stderr.join('');
  assert.match(log, /tool prefixed returned a result that does not match its output schema/);
  assert.doesNotMatch(JSON.stringify(result) + log, new RegExp(SECRET));
});

test("registry: a result the SDK's own output check would refuse is a generic error, not the SDK's message", async (t) => {
  const transformed = defineTool({
    name: 'transformed',
    title: 'Transformed',
    description: 'An output schema whose parsed value does not match it again.',
    input: z.object({}),
    // '***' parses to '***!', which parses to '***!!', too long.
    output: z.object({ marked: z.string().overwrite((value) => `${value}!`).max(4) }),
    hints: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run() {
      return { marked: SECRET };
    },
  });
  const { client, stderr } = await connect(t, { redact: envSecretRedactor({ OPENAI_API_KEY: SECRET }) }, [transformed]);
  const result = await client.callTool({ name: 'transformed', arguments: {} });
  assert.equal(result.isError, true);
  assert.equal(text(result), 'failed: internal error: transformed produced an invalid result');
  assert.match(stderr.join(''), /transformed returned a result that does not match its output schema once its secrets are masked/);
  assert.doesNotMatch(JSON.stringify(result), /Output validation error/);
});

test('registry: ctx.addSecret masks a value from then on, in results, errors and logs of every tool', async (t) => {
  const LOADED = 'workspace-secret-value';
  const learn = defineTool({
    name: 'learn',
    title: 'Learn',
    description: 'Loads a secret, then quotes it.',
    input: z.object({ fail: z.boolean().optional() }),
    output: z.object({ note: z.string() }),
    hints: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run({ fail }, ctx) {
      ctx.addSecret(LOADED);
      ctx.addSecret('short7c');
      if (fail) throw new Error(`login failed with ${LOADED}`);
      return { note: `loaded ${LOADED} and short7c` };
    },
  });
  const echo = defineTool({
    name: 'echo',
    title: 'Echo',
    description: 'Returns its text.',
    input: z.object({ text: z.string() }),
    output: z.object({ text: z.string() }),
    hints: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run(input) {
      return input;
    },
  });
  const { client, stderr } = await connect(t, {}, [learn, echo]);
  const before = await client.callTool({ name: 'echo', arguments: { text: LOADED } });
  assert.deepEqual(before.structuredContent, { text: LOADED }, 'not a secret until a tool adds it');
  const learned = await client.callTool({ name: 'learn', arguments: {} });
  assert.deepEqual(learned.structuredContent, { note: 'loaded *** and short7c' }, 'values under 8 characters are not added');
  const failed = await client.callTool({ name: 'learn', arguments: { fail: true } });
  assert.equal(text(failed), 'failed: login failed with ***');
  const echoed = await client.callTool({ name: 'echo', arguments: { text: `x ${LOADED} y` } });
  assert.deepEqual(echoed.structuredContent, { text: 'x *** y' });
  assert.match(stderr.join(''), /tool learn failed \(failed\): login failed with \*\*\*/);
  assert.doesNotMatch(stderr.join(''), new RegExp(LOADED));
});

test('registry: a recursive z.lazy input is checked once per getter: strict passes, non-strict is refused', async (t) => {
  const hints = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  const withInput = (name: string, input: z.ZodObject): AnyTool =>
    defineTool({ name, title: name, description: name, input, output: z.object({ ok: z.boolean() }), hints, run: async () => ({ ok: true }) });
  // Self-referential through one shared lazy, and through a factory that builds a new z.lazy per resolution.
  type Tree = { name: string; children: Tree[] };
  const Strict: z.ZodType<Tree> = z.lazy(() => z.strictObject({ name: z.string(), children: z.array(Strict) }));
  const Loose: z.ZodType<Tree> = z.lazy(() => z.object({ name: z.string(), children: z.array(Loose) }));
  const strictTree = (): z.ZodType<Tree> => z.strictObject({ name: z.string(), children: z.array(z.lazy(strictTree)) });
  const looseTree = (): z.ZodType<Tree> => z.object({ name: z.string(), children: z.array(z.lazy(looseTree)) });
  const deps: ServerDeps = { cwd: tmpdir(), home: '', stderr: { write: () => true }, shutdown: new AbortController().signal };
  // The check ends, and a strict factory tree passes it; tools/list could not convert it, though.
  assert.throws(
    () => createServer(deps, { tools: [withInput('factory', z.object({ tree: z.lazy(strictTree) }))] }),
    /MCP tool "factory": its input schema cannot be converted to JSON Schema for tools\/list: Maximum call stack size exceeded/,
  );
  for (const [name, input] of [
    ['shared', z.object({ tree: Loose })],
    ['factory', z.object({ tree: z.lazy(looseTree) })],
  ] as const) {
    assert.throws(
      () => createServer(deps, { tools: [withInput(name, input)] }),
      new RegExp(`MCP tool "${name}": nested input objects must reject unknown keys; use z\\.strictObject at input\\.tree$`),
    );
  }
  const { client } = await connect(t, {}, [withInput('tree', z.object({ tree: Strict }))]);
  const leaf = { name: 'leaf', children: [] };
  const ok = await client.callTool({ name: 'tree', arguments: { tree: { name: 'root', children: [{ name: 'mid', children: [leaf] }] } } });
  assert.deepEqual(ok.structuredContent, { ok: true });
  const deep = await client.callTool({
    name: 'tree',
    arguments: { tree: { name: 'root', children: [{ name: 'mid', children: [{ ...leaf, extra: true }] }] } },
  });
  assert.equal(deep.isError, true);
  assert.match(text(deep), /^Input validation error.*Unrecognized key/s);
});

test('registry: a schema tools/list cannot convert is refused at registration', () => {
  const hints = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  const deps: ServerDeps = { cwd: tmpdir(), home: '', stderr: { write: () => true }, shutdown: new AbortController().signal };
  const transformed = defineTool({
    name: 'transformed',
    title: 'Transformed',
    description: 'Its output transforms.',
    input: z.object({}),
    output: z.object({ size: z.string().transform((value) => value.length) }),
    hints,
    run: async () => ({ size: 'abc' }),
  });
  assert.throws(
    () => createServer(deps, { tools: [transformed] }),
    /MCP tool "transformed": its output schema cannot be converted to JSON Schema for tools\/list: Transforms cannot be represented/,
  );
  const dated = defineTool({ ...transformed, name: 'dated', input: z.object({ when: z.date() }), output: z.object({}), run: async () => ({}) });
  assert.throws(() => createServer(deps, { tools: [dated] }), /MCP tool "dated": its input schema cannot be converted/);
});

test('registry: a call that arrives after shutdown is refused without running', async (t) => {
  const shutdown = new AbortController();
  let runs = 0;
  const count = defineTool({
    name: 'count',
    title: 'Count',
    description: 'Counts its runs.',
    input: z.object({}),
    output: z.object({}),
    hints: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run() {
      runs += 1;
      return {};
    },
  });
  const { client } = await connect(t, { shutdown: shutdown.signal }, [count]);
  shutdown.abort(new Error('stopping'));
  const result = await client.callTool({ name: 'count', arguments: {} });
  assert.equal(result.isError, true);
  assert.equal(text(result), 'count was not started: the server is shutting down');
  assert.equal(runs, 0);
});

test('InflightCalls: settled() waits for every tracked call, resolved or rejected, and never rejects', async () => {
  const inflight = new InflightCalls();
  const order: string[] = [];
  const ok = inflight.track(new Promise<string>((resolve) => setTimeout(() => (order.push('ok'), resolve('ok')), 30)));
  const bad = inflight.track(new Promise<never>((_resolve, reject) => setTimeout(() => (order.push('bad'), reject(new Error('x'))), 10)));
  bad.catch(() => {});
  assert.equal(inflight.size, 2);
  await inflight.settled();
  order.push('settled');
  assert.deepEqual(order, ['bad', 'ok', 'settled']);
  assert.equal(inflight.size, 0);
  assert.equal(await ok, 'ok', 'track returns the call unchanged');
});

test('envSecretRedactor masks credential-like env values, not short or ordinary ones', () => {
  const redact = envSecretRedactor({ GITHUB_TOKEN: 'ghp_abcdefgh', DEBUG_KEY: 'true', HOME: '/home/someone-long', DB_PASSWORD: 'hunter2hunter2' });
  assert.equal(redact('token ghp_abcdefgh pw hunter2hunter2 home /home/someone-long true'), 'token *** pw *** home /home/someone-long true');
});

test('isSecretEnvName: credentials by name, but not PWD, OLDPWD, *_PATH, GIT_AUTHOR_* or GIT_CONFIG_KEY_*', () => {
  const secret = [
    'OPENAI_API_KEY', 'GITHUB_TOKEN', 'CLIENT_SECRET', 'DB_PASSWORD', 'SMTP_PASS', 'GPG_PASSPHRASE', 'MYSQL_PWD',
    'NPM_AUTH', 'HTTP_AUTHORIZATION', 'APP_SESSION', 'SESSION_ID', 'AUTH_COOKIE', 'SSH_PRIVATE', 'SENTRY_DSN',
    'GITHUB_PAT', 'PAT', 'PAT_GITHUB', 'GOOGLE_APPLICATION_CREDENTIALS', 'github_pat', 'GIT_CONFIG_KEY', 'GIT_CONFIG_KEYS', 'MY_GIT_CONFIG_KEY_0', 'GIT_CONFIG_KEY_0_TOKEN',
  ];
  const ordinary = [
    'PWD', 'OLDPWD', 'pwd', 'PATH', 'LD_LIBRARY_PATH', 'NODE_PATH', 'PATTERN', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'HOME', 'LANG',
    'GIT_CONFIG_KEY_0', 'GIT_CONFIG_KEY_12', 'git_config_key_1',
  ];
  for (const name of secret) assert.equal(isSecretEnvName(name), true, name);
  for (const name of ordinary) assert.equal(isSecretEnvName(name), false, name);
});

test('envSecretRedactor masks the widened names, never PWD/OLDPWD or *_PATH values', () => {
  const env = {
    SMTP_PASS: 'smtp-pass-value',
    MYSQL_PWD: 'mysql-pwd-value',
    NPM_AUTH: 'npm-auth-value',
    APP_SESSION: 'session-value-1',
    AUTH_COOKIE: 'cookie-value-1',
    SSH_PRIVATE: 'private-value-1',
    SENTRY_DSN: 'https://abc123@o1.ingest.sentry.io/42',
    GITHUB_PAT: 'github-pat-value',
    PWD: '/home/someone/project',
    OLDPWD: '/home/someone/elsewhere',
    LD_LIBRARY_PATH: '/opt/lib/x86_64',
  };
  const redact = envSecretRedactor(env);
  const secrets = [env.SMTP_PASS, env.MYSQL_PWD, env.NPM_AUTH, env.APP_SESSION, env.AUTH_COOKIE, env.SSH_PRIVATE, env.SENTRY_DSN, env.GITHUB_PAT];
  assert.equal(redact(secrets.join(' ')), secrets.map(() => '***').join(' '));
  const ordinary = `${env.PWD} ${env.OLDPWD} ${env.LD_LIBRARY_PATH}`;
  assert.equal(redact(ordinary), ordinary);
});

test('envSecretRedactor masks URL passwords from any env var, wherever they appear', () => {
  const redact = envSecretRedactor({ DATABASE_URL: 'postgres://app:s3cr3t-p%40ss@db:5432/app', REDIS_URL: 'redis://:short@cache:6379' });
  // The password alone, as written and decoded (and so in its other encodings).
  assert.equal(redact('raw s3cr3t-p%40ss decoded s3cr3t-p@ss'), 'raw *** decoded ***');
  // Inside any URL, of any length: the user stays readable.
  assert.equal(redact('connect postgres://app:s3cr3t-p%40ss@db:5432/app failed'), 'connect postgres://app:***@db:5432/app failed');
  assert.equal(redact('redis://:short@cache:6379'), 'redis://:***@cache:6379');
  // Short URL passwords are not masked outside a URL (8 chars minimum, as for env values).
  assert.equal(redact('a short word'), 'a short word');
});

test('secretRedactor: URL credentials in any text; an unencoded @ in the password does not leak its tail', () => {
  const redact = secretRedactor();
  assert.equal(redact('see https://bob:hunter2@example.com/x?y=1'), 'see https://bob:***@example.com/x?y=1');
  assert.equal(redact('mongodb://u:p@ss@host/db'), 'mongodb://u:***@host/db');
  assert.equal(redact('https://example.com/a@b and user@example.com and https://host:8080/x'), 'https://example.com/a@b and user@example.com and https://host:8080/x');
});

test('secretRedactor: a URL password ends at its own URL; it never runs across ", comma, whitespace or /', () => {
  const redact = secretRedactor();
  assert.equal(redact('{"url":"https://u:p@h","mail":"a@b.c"}'), '{"url":"https://u:***@h","mail":"a@b.c"}');
  assert.equal(redact('https://u:p@h,https://v:q@i'), 'https://u:***@h,https://v:***@i');
  assert.equal(redact('https://u:p@h, mail a@b.c'), 'https://u:***@h, mail a@b.c');
  assert.equal(redact('https://u:p@h\tx@y'), 'https://u:***@h\tx@y');
  assert.equal(redact('https://u:p@h/path@x'), 'https://u:***@h/path@x');
  assert.equal(redact('ftp://u:p@ss:word@host,next@x'), 'ftp://u:***@host,next@x');
});

test('secretRedactor: a scheme after a run of digits or + . - is masked, the run kept', () => {
  const redact = secretRedactor();
  assert.equal(redact('connecting...postgres://app:pw@db/app'), 'connecting...postgres://app:***@db/app');
  assert.equal(redact('--https://u:p@h 1.2-https://u:p@h x_https://u:p@h'), '--https://u:***@h 1.2-https://u:***@h x_https://u:***@h');
  assert.equal(redact('see.https://u:p@h HTTPS://U:P@H'), 'see.https://u:***@h HTTPS://U:***@H');
});

test('secretRedactor: URL masking is linear; 240 KB adversarial texts take under a second and a URL after them is still masked', () => {
  const redact = secretRedactor();
  const url = 'postgres://app:hunter2hunter2@db:5432/app';
  const masked = 'postgres://app:***@db:5432/app';
  const n = 240_000;
  const adversarial: Record<string, string> = {
    // A word boundary at every word of one long run of scheme characters: 4.6 s with `\b`.
    'dotted words': 'com.example.'.repeat(n / 12),
    'dashed letters': 'a-'.repeat(n / 2),
    'plus letters': 'a+'.repeat(n / 2),
    'a run of punctuation before one letter': '-'.repeat(n) + 'a',
    'a password with no @': `a://u:${'p'.repeat(n)}`,
    'a user with no colon': `a://${'u'.repeat(n)}`,
    'colons after the scheme': `a://${':'.repeat(n)}`,
    'schemes over and over': 'a://b:'.repeat(n / 6),
    'colons and letters': 'a:'.repeat(n / 2),
  };
  assert.equal(redact(url), masked); // warm up the regex
  for (const [what, text] of Object.entries(adversarial)) {
    assert.ok(text.length >= n, what);
    const begun = performance.now();
    const out = redact(`${text} ${url}`);
    const ms = performance.now() - begun;
    // A few milliseconds each when linear; a busy machine can stall that for hundreds.
    assert.ok(ms < 1_000, `${what}: ${ms.toFixed(1)} ms`);
    assert.ok(out === `${text} ${masked}`, `${what}: the text is kept and the URL after it masked`);
  }
});

test('redactor.add masks secrets of 8 characters or more learned at runtime, from then on', () => {
  const redact = envSecretRedactor({});
  assert.equal(redact('login with runtime-secret-1'), 'login with runtime-secret-1');
  redact.add('runtime-secret-1', 'abc', 'seven77', 'eight888');
  assert.equal(redact('login with runtime-secret-1 abc seven77 eight888'), 'login with *** abc seven77 ***');
  assert.equal(redact(`encoded ${encodeURIComponent('runtime-secret-1')}`), 'encoded ***');
  redact.add('added-later-secret');
  assert.equal(redact('added-later-secret and runtime-secret-1'), '*** and ***', 'forms are rebuilt on add, earlier ones kept');
});
