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
  const deps: ServerDeps = { cwd: tmpdir(), home: '', stderr: { write: () => true } };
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

test('registry: every string of a successful result is redacted, keys included, in structured and text content', async (t) => {
  const quoting = defineTool({
    name: 'quoting',
    title: 'Quoting',
    description: 'Returns text that quotes secrets.',
    input: z.object({}),
    output: z.object({
      message: z.string(),
      nested: z.object({ list: z.array(z.string()), count: z.number() }),
      byKey: z.record(z.string(), z.boolean()),
    }),
    hints: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run() {
      return {
        message: `provider said: bad key ${SECRET}; db postgres://app:hunter2hunter2@db:5432/app`,
        nested: { list: [SECRET, 'plain'], count: 3 },
        byKey: { [SECRET]: true },
      };
    },
  });
  const { client } = await connect(t, { redact: envSecretRedactor({ OPENAI_API_KEY: SECRET }) }, [quoting]);
  const result = await client.callTool({ name: 'quoting', arguments: {} });
  assert.equal(result.isError, undefined);
  const expected = {
    message: 'provider said: bad key ***; db postgres://app:***@db:5432/app',
    nested: { list: ['***', 'plain'], count: 3 },
    byKey: { '***': true },
  };
  assert.deepEqual(result.structuredContent, expected);
  assert.deepEqual(JSON.parse(text(result)), expected);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(`${SECRET}|hunter2`));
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

test('isSecretEnvName: credentials by name, but not PWD, OLDPWD, *_PATH or GIT_AUTHOR_*', () => {
  const secret = [
    'OPENAI_API_KEY', 'GITHUB_TOKEN', 'CLIENT_SECRET', 'DB_PASSWORD', 'SMTP_PASS', 'GPG_PASSPHRASE', 'MYSQL_PWD',
    'NPM_AUTH', 'HTTP_AUTHORIZATION', 'APP_SESSION', 'SESSION_ID', 'AUTH_COOKIE', 'SSH_PRIVATE', 'SENTRY_DSN',
    'GITHUB_PAT', 'PAT', 'PAT_GITHUB', 'GOOGLE_APPLICATION_CREDENTIALS', 'github_pat',
  ];
  const ordinary = ['PWD', 'OLDPWD', 'pwd', 'PATH', 'LD_LIBRARY_PATH', 'NODE_PATH', 'PATTERN', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'HOME', 'LANG'];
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

test('redactor.add masks secrets learned at runtime from then on', () => {
  const redact = envSecretRedactor({});
  assert.equal(redact('login with runtime-secret-1'), 'login with runtime-secret-1');
  redact.add('runtime-secret-1', 'abc');
  assert.equal(redact('login with runtime-secret-1 abc'), 'login with *** ***');
  assert.equal(redact(`encoded ${encodeURIComponent('runtime-secret-1')}`), 'encoded ***');
});
