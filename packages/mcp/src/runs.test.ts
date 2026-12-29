// The run tools end to end through an in-process MCP client: a temp workspace, a fake device pool
// (FakeApp) and scripted fake models (@apollo-run/agent/testing), so a run is the real runFromOptions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FakeApp, PLANNER_MODEL, SHOP_APP, fakeLlm, reply, type FakeAppSpec, type FakeStep } from '@apollo-run/agent/testing';
import type { DeviceInfo, Driver } from '@apollo-run/devices';
import { runFromOptions, type RunFromOptionsResult } from '@apollo-run/runner';
import { workspaceAt } from '@apollo-run/spec';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { defineTool, InflightCalls, type AnyTool } from './registry.js';
import { findWorkspace } from '@apollo-run/spec';
import { DEFAULT_RUN_LIMITS, loadRunLimits } from './run-config.js';
import { MAX_ARTIFACTS_LISTED, poolCloseTimeoutMs, Run, RUN_ID, type McpPool, type RunServiceOptions, type RunStatus } from './runs.js';
import { createServer } from './server.js';
import { BUILTIN_TOOLS } from './tools/index.js';

function counterApp(): FakeAppSpec {
  return {
    appId: SHOP_APP,
    start: 'main',
    screens: {
      main: {
        render: (app) => [
          { key: 'count', className: 'android.widget.TextView', id: 'count', text: `Count: ${Number(app.data.count ?? 0)}`, bounds: { x: 0, y: 200, width: 1080, height: 120 } },
          {
            key: 'next', className: 'android.widget.Button', id: 'next', text: 'Next', bounds: { x: 60, y: 600, width: 960, height: 140 },
            onTap: (a) => { a.data.count = Number(a.data.count ?? 0) + 1; },
          },
        ],
      },
    },
  };
}
const NEXT = new FakeApp(counterApp()).find('next').index;
const base = { plan: '[→ step]', think: 'thinking' };
const tapDecision = { ...base, decision: { status: 'act', action: { type: 'tap', target: { description: 'the Next button', index: NEXT } } } };
const tap = (): FakeStep => reply(tapDecision);
const done = (): FakeStep => reply({ ...base, decision: { status: 'done', reason: 'done' } });
const failed = (reason: string): FakeStep => reply({ ...base, decision: { status: 'failed', reason } });
const TEST_YAML = (name: string): string => `name: ${name}\nsteps:\n  - Tap Next\n`;
const SECRET = 'hunter2-very-secret';

interface World {
  root: string;
  home: string;
  client: Client;
  stderr: string[];
  shutdown: AbortController;
  inflight: InflightCalls;
  released: Driver[];
  acquired: number;
  /** Acquires started (before the gate). */
  acquiring: number;
  poolReleased: boolean;
  /** The options of each createPool call. */
  poolsCreated: { closeTimeoutMs: number }[];
  /** Each acquire waits for this gate; open by default. */
  gate: Promise<void>;
  /** Each release of one device waits for this gate; open by default. */
  releaseGate: Promise<void>;
  /** Planner calls so far (a hanging call counts once it started). */
  plannerCalls: number;
}

interface WorldOptions {
  scripts?: Record<string, FakeStep[]>;
  env?: Record<string, string>;
  runs?: Partial<RunServiceOptions>;
  tools?: readonly AnyTool[];
  pricing?: boolean;
  closeTimeoutMs?: number;
  hurry?: AbortSignal;
  /** What the pool lists (host sessions pick from it). Default: none. */
  devices?: DeviceInfo[];
}

async function world(t: { after(fn: () => Promise<void>): void }, files: Record<string, string>, opts: WorldOptions = {}): Promise<World> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'apollo-mcp-runs-')));
  const root = path.join(dir, 'proj');
  const home = path.join(dir, 'home');
  await mkdir(path.join(root, '.apollo', 'tests'), { recursive: true });
  await mkdir(home, { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), text);
  }
  const stderr: string[] = [];
  const shutdown = new AbortController();
  const inflight = new InflightCalls();
  const calls: unknown[][] = [];
  const w = { root, home, stderr, shutdown, inflight, released: [], acquired: 0, acquiring: 0, poolReleased: false, poolsCreated: [], gate: Promise.resolve(), releaseGate: Promise.resolve() } as unknown as World;
  Object.defineProperty(w, 'plannerCalls', { get: () => calls.reduce((n, c) => n + c.length, 0) });
  const pool: McpPool = {
    list: async () => opts.devices ?? [],
    acquire: async () => {
      w.acquiring++;
      await w.gate;
      w.acquired++;
      return new FakeApp(counterApp());
    },
    release: async (d) => { await w.releaseGate; w.released.push(d); },
    releaseAll: async () => { w.poolReleased = true; },
  };
  const server = createServer(
    {
      cwd: root,
      home,
      env: opts.env ?? {},
      stderr: { write: (s: string) => stderr.push(s) },
      shutdown: shutdown.signal,
      inflight,
      ...(opts.closeTimeoutMs !== undefined ? { closeTimeoutMs: opts.closeTimeoutMs } : {}),
      ...(opts.hurry ? { hurry: opts.hurry } : {}),
    },
    {
      ...(opts.tools ? { tools: opts.tools } : {}),
      runs: {
        createPool: (options) => {
          w.poolsCreated.push(options);
          return pool;
        },
        llm: (_config, meter, test) => {
          const fake = fakeLlm(
            { planner: [...(opts.scripts?.[test.id] ?? [tap(), done()])] },
            { meter, ...(opts.pricing ? { pricing: { [PLANNER_MODEL]: { input: 1, output: 0 } } } : {}) },
          );
          calls.push(fake.calls);
          return fake.llm;
        },
        testOptions: { graceMs: 50 },
        userConfigPath: path.join(home, 'config.yaml'),
        ...opts.runs,
      },
    },
  );
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'apollo-mcp-runs-test', version: '0.0.0' });
  await client.connect(clientSide);
  w.client = client;
  t.after(async () => {
    shutdown.abort(new Error('test over'));
    await inflight.settled();
    await client.close();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });
  return w;
}

type CallResult = Awaited<ReturnType<Client['callTool']>>;

function text(result: CallResult): string {
  const first = result.content[0];
  assert.ok(first && first.type === 'text', 'first content block is text');
  return first.text;
}

async function call(w: World, name: string, args: Record<string, unknown>): Promise<RunStatus> {
  const result = await w.client.callTool({ name, arguments: args });
  assert.equal(result.isError, undefined, `${name} failed: ${result.isError ? text(result) : ''}`);
  return result.structuredContent as RunStatus;
}

async function until(what: string, check: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('tools/list: the run tools are listed with their hints', async (t) => {
  const w = await world(t, {});
  const { tools } = await w.client.listTools();
  const hints = Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations]));
  assert.deepEqual(tools.map((tool) => tool.name), BUILTIN_TOOLS.map((tool) => tool.name));
  for (const name of ['run_tests']) {
    assert.deepEqual(hints[name], { title: hints[name]!.title, readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
  }
  for (const name of ['list_tests', 'get_run']) assert.equal(hints[name]!.readOnlyHint, true, name);
  assert.equal(hints.stop_run!.destructiveHint, false);
  for (const tool of tools) assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
});

test('list_tests: ids, files, tags, platforms, params rows and suites; a broken file is a problem, and no secret is needed', async (t) => {
  const w = await world(t, {
    '.apollo/env/dev.yaml': 'variables:\n  who: Ada\nsecrets:\n  password: ${APP_PASSWORD}\n',
    '.apollo/tests/login.yaml': 'name: Login as ${variables.who}\ntags: [smoke]\nplatforms: [android]\nsteps:\n  - Type ${secrets.password}\n',
    '.apollo/tests/cart/add.yaml': 'name: Add\ntags: [cart]\nparams:\n  - { item: apple }\n  - { item: pear }\nsteps:\n  - Add ${params.item}\n',
    '.apollo/tests/broken.yaml': 'name: Broken\nsteps: 3\n',
    '.apollo/suites/smoke.yaml': 'name: smoke\ntests: [login.yaml]\n',
  });
  const result = await w.client.callTool({ name: 'list_tests', arguments: {} });
  assert.equal(result.isError, undefined, result.isError ? text(result) : '');
  const out = result.structuredContent as {
    workspace: string; testsDir: string; env: string;
    tests: { id: string; name: string; file: string; tags: string[]; platforms: string[] | null; params: Record<string, string> | null; steps: number }[];
    suites: string[]; problems: { file: string | null; message: string }[];
  };
  assert.equal(out.workspace, w.root);
  assert.equal(out.testsDir, '.apollo/tests');
  assert.equal(out.env, 'dev');
  assert.deepEqual(out.tests.map((x) => [x.id, x.name, x.file, x.tags, x.platforms, x.params]), [
    ['cart/add[0]', 'Add [item=apple]', '.apollo/tests/cart/add.yaml', ['cart'], null, { item: 'apple' }],
    ['cart/add[1]', 'Add [item=pear]', '.apollo/tests/cart/add.yaml', ['cart'], null, { item: 'pear' }],
    ['login', 'Login as Ada', '.apollo/tests/login.yaml', ['smoke'], ['android'], null],
  ]);
  assert.deepEqual(out.suites, ['smoke']);
  assert.equal(out.problems.length, 1);
  assert.equal(out.problems[0]!.file, '.apollo/tests/broken.yaml');

  const filtered = await w.client.callTool({ name: 'list_tests', arguments: { tags: ['smoke'], platform: 'android' } });
  assert.deepEqual((filtered.structuredContent as typeof out).tests.map((x) => x.id), ['login']);
  const ios = await w.client.callTool({ name: 'list_tests', arguments: { platform: 'ios', tests: ['login'] } });
  assert.deepEqual((ios.structuredContent as typeof out).tests, []);
});

test('run_tests: returns a run id at once; get_run with waitS sends progress notifications and ends with the verdicts', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A'), '.apollo/tests/b.yaml': TEST_YAML('B') });
  let open!: () => void;
  w.gate = new Promise((resolve) => (open = resolve));
  const started = await call(w, 'run_tests', { tests: ['a.yaml', '.apollo/tests/b'] });
  assert.match(started.runId, RUN_ID);
  assert.equal(started.state, 'running');
  assert.equal(started.outcome, null);
  assert.equal(started.exitCode, null);
  assert.equal(started.artifactsDir, `artifacts/mcp/${started.runId}`);
  assert.deepEqual(started.cost, { usedUsd: 0, limitUsd: DEFAULT_RUN_LIMITS.maxRunCostUsd });
  assert.match(started.next, /get_run/);

  const progress: { progress: number; message?: string }[] = [];
  const waiting = w.client.callTool(
    { name: 'get_run', arguments: { runId: started.runId, waitS: 30 } },
    { onprogress: (p) => { progress.push(p); } },
  );
  await until('get_run to wait', () => progress.length > 0);
  open();
  const result = await waiting;
  assert.equal(result.isError, undefined, result.isError ? text(result) : '');
  const status = result.structuredContent as RunStatus;
  assert.equal(status.state, 'done');
  assert.equal(status.outcome, 'passed');
  assert.equal(status.exitCode, 0);
  assert.deepEqual(status.totals, { tests: 2, passed: 2, flaky: 0, failed: 0, errors: 0, skipped: 0, platformSkipped: 0 });
  assert.deepEqual(status.tests.map((x) => [x.id, x.status, x.file]), [['a', 'passed', '.apollo/tests/a.yaml'], ['b', 'passed', '.apollo/tests/b.yaml']]);
  // Only the events.jsonl is listed; the screenshots next to it are counted.
  assert.deepEqual(status.tests[0]!.artifacts, [`artifacts/mcp/${status.runId}/tests/a/events.jsonl`]);
  const shots = (await readdir(path.join(w.root, status.artifactsDir, 'tests', 'a'))).filter((f) => f !== 'events.jsonl');
  assert.equal(status.tests[0]!.omittedArtifacts, shots.length);
  assert.deepEqual(status.reports, {
    junit: `artifacts/mcp/${status.runId}/junit.xml`,
    summary: `artifacts/mcp/${status.runId}/summary.md`,
    json: `artifacts/mcp/${status.runId}/summary.json`,
  });
  assert.ok(existsSync(path.join(w.root, status.reports!.json)));
  assert.deepEqual(status.progress, { total: 2, finished: 2, running: [] });
  assert.ok(status.log.some((line) => /^exit code 0$/.test(line)), status.log.join('\n'));
  assert.equal(w.released.length, 2, 'each test released its device');

  // Progress: increasing values, one per change, naming the test and step while it ran.
  assert.ok(progress.length >= 3, JSON.stringify(progress));
  for (let i = 1; i < progress.length; i++) assert.ok(progress[i]!.progress > progress[i - 1]!.progress, JSON.stringify(progress));
  assert.ok(progress.some((p) => /running a \(step 1: Tap Next\)/.test(p.message ?? '')), JSON.stringify(progress));
  assert.ok(progress.some((p) => /^1\/2 tests finished/.test(p.message ?? '')), JSON.stringify(progress));

  // Without a runId, get_run answers for the latest run.
  assert.equal((await call(w, 'get_run', {})).runId, status.runId);
});

test('run_tests: runs a suite by name, narrowed by tests; a failing test is outcome failed, exit 1', async (t) => {
  const w = await world(
    t,
    {
      '.apollo/tests/a.yaml': TEST_YAML('A'),
      '.apollo/tests/b.yaml': TEST_YAML('B'),
      '.apollo/tests/c.yaml': TEST_YAML('C'),
      '.apollo/suites/smoke.yaml': 'name: smoke\ntests: [a.yaml, b.yaml]\n',
    },
    { scripts: { b: [failed('error banner shown')] } },
  );
  const started = await call(w, 'run_tests', { suite: 'smoke', waitS: 30 });
  assert.equal(started.state, 'done');
  assert.equal(started.outcome, 'failed');
  assert.equal(started.exitCode, 1);
  assert.deepEqual(started.tests.map((x) => [x.id, x.status]), [['a', 'passed'], ['b', 'failed']]);
  assert.match(started.tests[1]!.message ?? '', /error banner shown/);
  assert.deepEqual(started.request, { tests: [], suite: 'smoke', tags: [], excludeTags: [], profile: 'flash', platform: null, device: null, env: null, model: 'configured' });

  const narrowed = await call(w, 'run_tests', { suite: 'smoke', tests: ['a'], waitS: 30 });
  assert.deepEqual(narrowed.tests.map((x) => [x.id, x.status]), [['a', 'passed']]);
  const all = await call(w, 'run_tests', { waitS: 30, retries: 0 });
  assert.deepEqual(all.tests.map((x) => x.id), ['a', 'b', 'c']);
  assert.notEqual(all.runId, narrowed.runId);
});

test('run_tests takes tags and excludeTags, as --tag and --exclude-tag; tags that leave out every test are a spec problem', async (t) => {
  const w = await world(t, {
    '.apollo/tests/a.yaml': 'name: A\ntags: [smoke, fast]\nsteps:\n  - Tap Next\n',
    '.apollo/tests/b.yaml': 'name: B\ntags: [smoke]\nsteps:\n  - Tap Next\n',
    '.apollo/tests/c.yaml': 'name: C\ntags: [slow]\nsteps:\n  - Tap Next\n',
    '.apollo/suites/smoke.yaml': 'name: smoke\ntests: ["**/*.yaml"]\ntags: [smoke]\n',
  });
  // With a suite, a test must match one of the suite's tags and one of `tags`.
  const fast = await call(w, 'run_tests', { suite: 'smoke', tags: ['fast'], waitS: 30 });
  assert.deepEqual([fast.exitCode, fast.tests.map((x) => x.id)], [0, ['a']]);
  assert.deepEqual([fast.request.tags, fast.request.excludeTags], [['fast'], []]);
  const notSlow = await call(w, 'run_tests', { tests: ['a', 'b', 'c'], excludeTags: ['slow', 'fast'], waitS: 30 });
  assert.deepEqual([notSlow.exitCode, notSlow.tests.map((x) => x.id)], [0, ['b']]);
  const either = await call(w, 'run_tests', { tags: ['fast', 'slow'], waitS: 30 });
  assert.deepEqual(either.tests.map((x) => x.id), ['a', 'c']);

  const none = await call(w, 'run_tests', { tests: ['c'], tags: ['nosuch'], waitS: 30 });
  assert.deepEqual([none.outcome, none.exitCode, none.tests], ['config_error', 2, []]);
  assert.deepEqual(none.problems, [{ kind: 'spec', testId: null, message: 'no test matches --tag nosuch (1 left out by tag filters)', warning: false }]);
  for (const args of [{ tags: [] }, { tags: [''] }, { excludeTags: ['a\nb'] }, { tags: Array.from({ length: 21 }, (_, i) => `t${i}`) }]) {
    const result = await w.client.callTool({ name: 'run_tests', arguments: { tests: ['a'], ...args } });
    assert.equal(result.isError, true, JSON.stringify(args));
    assert.match(text(result), /^Input validation error/);
  }
});

test('stop_run cancels gracefully: the current step ends, reports are written, outcome cancelled, device released', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A'), '.apollo/tests/b.yaml': TEST_YAML('B') }, { scripts: { a: ['hang'] } });
  const started = await call(w, 'run_tests', { tests: ['a', 'b'] });
  await until('the planner to be called', () => w.plannerCalls > 0);
  const running = await call(w, 'get_run', { runId: started.runId });
  assert.equal(running.state, 'running');
  assert.deepEqual(running.progress.running.map((r) => [r.id, r.step, r.text]), [['a', 0, 'Tap Next']]);

  const stopped = await call(w, 'stop_run', { runId: started.runId, waitS: 30 });
  assert.equal(stopped.state, 'done');
  assert.equal(stopped.outcome, 'stopped');
  assert.equal(stopped.exitCode, 4);
  assert.deepEqual(stopped.tests.map((x) => [x.id, x.status]), [['a', 'error'], ['b', 'skipped']]);
  assert.ok(stopped.reports, 'reports are written on cancel');
  assert.equal(w.released.length, 1);
  // Stopping again changes nothing.
  assert.equal((await call(w, 'stop_run', { runId: started.runId })).outcome, 'stopped');
});

test('one run at a time: a second run is refused while the first runs, and allowed once it ended', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A'), '.apollo/tests/b.yaml': TEST_YAML('B') }, { scripts: { a: ['hang'] } });
  const first = await call(w, 'run_tests', { tests: ['a'] });
  const second = await w.client.callTool({ name: 'run_tests', arguments: {} });
  assert.equal(second.isError, true);
  assert.match(text(second), new RegExp(`run ${first.runId} is still running and this server runs at most 1 at a time`));
  await call(w, 'stop_run', { runId: first.runId, waitS: 30 });
  const third = await call(w, 'run_tests', { tests: ['b'], waitS: 30 });
  assert.equal(third.outcome, 'passed');
});

test('max_concurrent_runs in the user config allows more runs at once', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') }, { scripts: { a: ['hang'] } });
  await writeFile(path.join(w.home, 'config.yaml'), 'limits:\n  max_concurrent_runs: 2\n');
  const first = await call(w, 'run_tests', { tests: ['a'] });
  const second = await call(w, 'run_tests', { tests: ['a'] });
  assert.notEqual(first.runId, second.runId);
  const third = await w.client.callTool({ name: 'run_tests', arguments: { tests: ['a'] } });
  assert.match(text(third), /2 runs are still running/);
});

test('run cost limit: always set, capped by the server limit unless the user config raises it, and enforced', async (t) => {
  const files: Record<string, string> = {};
  for (const id of ['a', 'b', 'c']) files[`.apollo/tests/${id}.yaml`] = TEST_YAML(id.toUpperCase());
  // $1 per million input tokens: each planner call costs $0.02.
  const pricey: FakeStep = { text: JSON.stringify(tapDecision), inputTokens: 20_000 };
  const scripts = { a: [pricey, pricey, done()], b: [pricey, pricey, done()], c: [pricey, pricey, done()] };
  const w = await world(t, files, { scripts, pricing: true });

  const over = await w.client.callTool({ name: 'run_tests', arguments: { tests: ['a'], maxRunCostUsd: 50 } });
  assert.equal(over.isError, true);
  assert.match(text(over), /maxRunCostUsd 50 is over this server's run cost limit of 20 USD \(the user can raise it with limits\.max_run_cost_usd in .*config\.yaml\)/);

  // A tool call can lower the limit: a spends $0.04, b's first call takes the run to $0.06, over $0.05.
  const low = await call(w, 'run_tests', { maxRunCostUsd: 0.05, waitS: 30 });
  assert.equal(low.outcome, 'stopped');
  assert.equal(low.exitCode, 4);
  assert.deepEqual(low.cost.limitUsd, 0.05);
  assert.ok(low.cost.usedUsd >= 0.05, JSON.stringify(low.cost));
  assert.deepEqual(low.tests.map((x) => [x.id, x.status, x.type]), [['a', 'passed', null], ['b', 'error', 'budget'], ['c', 'skipped', 'budget']]);

  // The user (not the caller) raises the ceiling in the user-level config.
  await writeFile(path.join(w.home, 'config.yaml'), 'limits:\n  max_run_cost_usd: 50\n');
  const raised = await call(w, 'run_tests', { tests: ['a'], maxRunCostUsd: 50, waitS: 30 });
  assert.equal(raised.outcome, 'passed');
  assert.equal(raised.cost.limitUsd, 50);
  const over100 = await w.client.callTool({ name: 'run_tests', arguments: { tests: ['a'], maxRunCostUsd: 100 } });
  assert.match(text(over100), /over this server's run cost limit of 50 USD \(set by limits\.max_run_cost_usd in /);
});

test('run limits: the user config mcp: section is validated; one inside the workspace is ignored', async (t) => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'apollo-mcp-limits-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.yaml');
  // No workspace: judged from where it is looked for (no workspace and no checkout above `dir`).
  const from = { cwd: dir, home: dir };
  assert.deepEqual((await loadRunLimits(file, undefined, from)).limits, DEFAULT_RUN_LIMITS, 'no file: defaults');
  await writeFile(file, 'models:\n  default: openai/gpt-x\n');
  assert.deepEqual((await loadRunLimits(file, undefined, from)).limits, DEFAULT_RUN_LIMITS, 'no mcp: section');
  await writeFile(file, 'limits:\n  max_run_cost_usd: 5000\n');
  await assert.rejects(loadRunLimits(file, undefined, from), /invalid limits: section/);
  await writeFile(file, 'limits:\n  max_runs: 2\n');
  await assert.rejects(loadRunLimits(file, undefined, from), /invalid limits: section/);
  await writeFile(file, 'limits:\n  max_server_cost_usd: 20000\n');
  await assert.rejects(loadRunLimits(file, undefined, from), /invalid limits: section/);
  await writeFile(file, 'limits:\n  max_server_cost_usd: 0\n');
  await assert.rejects(loadRunLimits(file, undefined, from), /invalid limits: section/);
  await writeFile(file, 'limits:\n  max_server_cost_usd: "50"\n');
  await assert.rejects(loadRunLimits(file, undefined, from), /invalid limits: section/);
  await writeFile(file, 'limits:\n  max_run_cost_usd: 40\n  max_concurrent_runs: 3\n');
  assert.deepEqual((await loadRunLimits(file, undefined, from)).limits, { maxRunCostUsd: 40, maxConcurrentRuns: 3 });
  await writeFile(file, 'limits:\n  max_server_cost_usd: 100\n');
  assert.deepEqual((await loadRunLimits(file, undefined, from)).limits, { ...DEFAULT_RUN_LIMITS, maxServerCostUsd: 100 });
  const inside = await loadRunLimits(file, workspaceAt(dir));
  assert.deepEqual(inside.limits, DEFAULT_RUN_LIMITS);
  assert.match(inside.ignored.join('\n'), /inside the workspace/);
  // No workspace and nowhere known to look for one: whether it is in a checkout is unknown, so not trusted.
  const unknown = await loadRunLimits(file, undefined);
  assert.deepEqual(unknown.limits, DEFAULT_RUN_LIMITS);
  assert.match(unknown.ignored.join('\n'), /no workspace was loaded and where to look for one is unknown, so its limits: section is not trusted/);
  // A workspace that does not load, around the config: the directory it would be loaded from counts.
  await writeFile(path.join(dir, 'apollo.config.yaml'), 'paths: 5\n');
  const broken = await loadRunLimits(file, undefined, { cwd: path.join(dir, 'sub'), home: dir });
  assert.deepEqual(broken.limits, DEFAULT_RUN_LIMITS);
  assert.match(broken.ignored.join('\n'), /inside the workspace \(the directory it would be loaded from\) or its git checkout/);
});

test('server shutdown aborts the run, waits for it, then releases the device pool; new calls are refused', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') }, { scripts: { a: ['hang'] } });
  const started = await call(w, 'run_tests', { tests: ['a'] });
  await until('the planner to be called', () => w.plannerCalls > 0);
  assert.equal(w.inflight.size, 1, 'the run is tracked, so shutdown waits for it');
  w.shutdown.abort(new Error('apollo-mcp is shutting down: stdin closed'));
  await w.inflight.settled();
  assert.equal(w.released.length, 1, 'the test released its device');
  assert.equal(w.poolReleased, true, 'the pool was released after the run ended');
  assert.match(w.stderr.join(''), new RegExp(`run ${started.runId}: apollo-mcp is shutting down: stdin closed`));
  assert.match(w.stderr.join(''), new RegExp(`run ${started.runId} ended: exit code 4 \\(stopped, cancelled\\)`));
  const refused = await w.client.callTool({ name: 'get_run', arguments: { runId: started.runId } });
  assert.match(text(refused), /the server is shutting down/);
});

test('server cost total: max_server_cost_usd caps what all runs of the server spend together', async (t) => {
  // $1 per million input tokens: each tap costs $0.02 and the done call $0.0001, so a run of `a` spends $0.0401.
  const pricey: FakeStep = { text: JSON.stringify(tapDecision), inputTokens: 20_000 };
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') }, { scripts: { a: [pricey, pricey, done()] }, pricing: true });
  await writeFile(path.join(w.home, 'config.yaml'), 'limits:\n  max_server_cost_usd: 0.085\n');

  const first = await call(w, 'run_tests', { tests: ['a'], waitS: 30 });
  assert.equal(first.outcome, 'passed');
  assert.equal(first.cost.limitUsd, 0.085, 'the run limit (20 USD) is lowered to the server total');
  assert.ok(Math.abs(first.cost.usedUsd - 0.0401) < 1e-9, JSON.stringify(first.cost));

  const over = await w.client.callTool({ name: 'run_tests', arguments: { tests: ['a'], maxRunCostUsd: 0.05 } });
  assert.equal(over.isError, true);
  assert.match(
    text(over),
    /maxRunCostUsd 0\.05 is over what is left of this server's total cost limit of 0\.085 USD \(limits\.max_server_cost_usd in .*config\.yaml\): 0\.0449 USD; ask for 0\.0449 or less, or leave maxRunCostUsd out/,
  );

  // The amount suggested is accepted when sent back (what is left may be 0.0449 less float error).
  const second = await call(w, 'run_tests', { tests: ['a'], maxRunCostUsd: 0.0449, waitS: 30 });
  assert.equal(second.outcome, 'passed');
  assert.ok(Math.abs(second.cost.limitUsd - 0.0449) < 1e-9, JSON.stringify(second.cost));

  const spent = await w.client.callTool({ name: 'run_tests', arguments: { tests: ['a'] } });
  assert.equal(spent.isError, true);
  assert.match(text(spent), /this server's total cost limit of 0\.085 USD \(limits\.max_server_cost_usd in .*\) is used up: its runs have spent or may still spend 0\.0802 USD/);
  assert.equal(w.acquired, 2, 'the refused calls ran nothing');
});

test('server cost total: a running run counts with its whole cost limit', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') }, { scripts: { a: ['hang'] } });
  await writeFile(path.join(w.home, 'config.yaml'), 'limits:\n  max_server_cost_usd: 30\n  max_concurrent_runs: 3\n');
  const first = await call(w, 'run_tests', { tests: ['a'] });
  assert.equal(first.cost.limitUsd, DEFAULT_RUN_LIMITS.maxRunCostUsd);
  const second = await call(w, 'run_tests', { tests: ['a'] });
  assert.equal(second.cost.limitUsd, 30 - DEFAULT_RUN_LIMITS.maxRunCostUsd, 'what the first run may still spend is reserved');
  const third = await w.client.callTool({ name: 'run_tests', arguments: { tests: ['a'] } });
  assert.match(
    text(third),
    new RegExp(
      `is used up for now: its ended runs spent 0 USD and runs ${first.runId}, ${second.runId} may still spend 30 USD of it ` +
        '\\(up to their cost limits\\); wait for one to end \\(get_run with its runId\\): what a run does not spend becomes available again',
    ),
  );
  assert.doesNotMatch(text(third), /restart the server/);
  // Once a run has ended, only what it spent counts.
  await call(w, 'stop_run', { runId: first.runId, waitS: 30 });
  const fourth = await call(w, 'run_tests', { tests: ['a'] });
  assert.equal(fourth.cost.limitUsd, DEFAULT_RUN_LIMITS.maxRunCostUsd);
});

test('run directories are reserved: an existing artifacts/mcp/<id> is never reused, a refused run leaves none', async (t) => {
  const ids = ['20261214-093000-aaaaaa', '20261214-093000-bbbbbb', '20261214-093001-cccccc', '20261214-093002-dddddd'];
  const queue = [...ids];
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') }, { scripts: { a: ['hang'] }, runs: { runId: () => queue.shift() ?? ids[0]! } });
  const taken = path.join(w.root, 'artifacts', 'mcp', ids[0]!);
  await mkdir(taken, { recursive: true });
  await writeFile(path.join(taken, 'summary.json'), '{"earlier": true}');

  const run = await call(w, 'run_tests', { tests: ['a'] });
  assert.equal(run.runId, ids[1], 'the id whose directory exists was skipped');
  assert.equal(await readFile(path.join(taken, 'summary.json'), 'utf8'), '{"earlier": true}', 'the earlier run is untouched');
  assert.ok(existsSync(path.join(w.root, 'artifacts', 'mcp', ids[1]!)), 'created before the run starts');

  // Refused (one run at a time): its reserved directory is removed again.
  const refused = await w.client.callTool({ name: 'run_tests', arguments: { tests: ['a'] } });
  assert.match(text(refused), /still running/);
  assert.ok(!existsSync(path.join(w.root, 'artifacts', 'mcp', ids[2]!)));
  await call(w, 'stop_run', { runId: run.runId, waitS: 30 });

  // Every id taken: refused after MAX_RUN_ID_ATTEMPTS tries.
  await mkdir(path.join(w.root, 'artifacts', 'mcp', ids[3]!));
  const full = await w.client.callTool({ name: 'run_tests', arguments: { tests: ['a'] } });
  assert.equal(full.isError, true);
  assert.match(text(full), /no free run directory under artifacts\/mcp after 5 tries \(the last was 20261214-093000-aaaaaa\)/);
});

test('a second signal releases the device pool at once, without waiting for the runs to end', async (t) => {
  const hurry = new AbortController();
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') }, { closeTimeoutMs: 60_000, hurry: hurry.signal });
  let open!: () => void;
  w.gate = new Promise((resolve) => (open = resolve));
  await call(w, 'run_tests', { tests: ['a'] });
  await until('the run to wait for a device', () => w.acquiring > 0);
  w.shutdown.abort(new Error('apollo-mcp is shutting down: SIGINT'));
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(w.poolReleased, false, 'the run is given time to end');
  hurry.abort();
  await until('the pool to be released', () => w.poolReleased);
  assert.match(w.stderr.join(''), /1 run\(s\) still ending at a signal during the shutdown; releasing the device pool now/);
  open();
  await w.inflight.settled();
});

// The session's own release may reset the app, which a pool release would skip.
test('a second signal does not release the pool under a host session that is still ending', async (t) => {
  const hurry = new AbortController();
  let open!: () => void;
  const released = new Promise<void>((resolve) => (open = resolve));
  // Registered before the world's own teardown, which waits for the release: so also after a failure.
  t.after(() => open());
  const w = await world(t, { '.apollo/env/dev.yaml': 'app:\n  android: com.example.shop\n' }, {
    closeTimeoutMs: 60_000,
    hurry: hurry.signal,
    devices: [{ id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14', state: 'ready' }],
  });
  await call(w, 'acquire_device', { env: 'dev' });
  w.releaseGate = released;
  w.shutdown.abort(new Error('apollo-mcp is shutting down: SIGINT'));
  hurry.abort();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(w.poolReleased, false, 'the session releases its device itself');
  open();
  await until('the pool to be released', () => w.poolReleased);
  assert.equal(w.released.length, 1);
  assert.doesNotMatch(w.stderr.join(''), /still ending/);
  await w.inflight.settled();
});

test('shutdown releases the device pool before its bound, even while a run is still ending', async (t) => {
  // closeTimeoutMs 200: the release starts at 100 ms (half the bound, as the bound is short).
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') }, { closeTimeoutMs: 200 });
  let open!: () => void;
  w.gate = new Promise((resolve) => (open = resolve));
  const started = await call(w, 'run_tests', { tests: ['a'] });
  await until('the run to wait for a device', () => w.acquiring > 0);
  const t0 = Date.now();
  w.shutdown.abort(new Error('apollo-mcp is shutting down: SIGTERM'));
  await until('the pool to be released', () => w.poolReleased);
  assert.ok(Date.now() - t0 >= 90, `released after ${Date.now() - t0} ms`);
  const log = w.stderr.join('');
  assert.match(log, /1 run\(s\) still ending 100 ms after shutdown began; releasing the device pool now/);
  assert.doesNotMatch(log, new RegExp(`run ${started.runId} ended`), 'the run had not ended yet');
  // The pool's own wait for drivers being created ends before the bound: 2/3 of the 100 ms left.
  assert.deepEqual(w.poolsCreated, [{ closeTimeoutMs: 66 }]);
  assert.equal(poolCloseTimeoutMs(5_000), 1_000, 'by default 1 s, from 3.5 s on: done before the 5 s bound');
  open();
  await w.inflight.settled();
  assert.match(w.stderr.join(''), new RegExp(`run ${started.runId} ended: exit code 4 \\(stopped, cancelled\\)`));
});

test('status: per test, only the events.jsonl files are listed, the first attempt\'s and the last two; other artifacts are counted', () => {
  const root = path.join(tmpdir(), 'apollo-mcp-status');
  const run = new Run('20261214-093000-a1b2c3', { tests: ['a'] }, workspaceAt(root), 20);
  const dir = 'artifacts/mcp/20261214-093000-a1b2c3';
  const attempts = [`${dir}/tests/a`, ...[2, 3, 4, 5].map((n) => `${dir}/attempts/${n}/a`)];
  const artifacts = attempts.flatMap((d) => [`${d}/events.jsonl`, ...Array.from({ length: 8 }, (_, i) => `${d}/screenshot-000${i + 1}.png`)]);
  const verdict = { id: 'a', name: 'A', file: '.apollo/tests/a.yaml', status: 'failed', type: 'assertion', message: 'no', durationMs: 1, costUsd: 0, artifacts };
  const result = {
    exitCode: 1,
    cancelled: false,
    summary: { tests: [verdict, { ...verdict, id: 'b', artifacts: [] }], totals: { tests: 2, passed: 0, flaky: 0, failed: 2, errors: 0, skipped: 0 } },
    budget: { cost: { used: 0 } },
    problems: [],
    scrub: (text: string) => text,
  } as unknown as RunFromOptionsResult;
  run.end({ result });
  const [a, b] = run.status().tests;
  // 5 attempts: the first and the last two (the last one decides the verdict).
  assert.equal(MAX_ARTIFACTS_LISTED, 3);
  assert.deepEqual(a!.artifacts, [attempts[0]!, attempts[3]!, attempts[4]!].map((d) => `${d}/events.jsonl`));
  assert.equal(a!.omittedArtifacts, artifacts.length - MAX_ARTIFACTS_LISTED);
  assert.deepEqual([b!.artifacts, b!.omittedArtifacts], [[], 0]);
  // Up to MAX_ARTIFACTS_LISTED attempts: every one, in order.
  const few = new Run('20261214-093000-a1b2c4', { tests: ['a'] }, workspaceAt(root), 20);
  few.end({ result: { ...result, summary: { ...result.summary, tests: [{ ...verdict, artifacts: artifacts.slice(0, 18) }] } } as unknown as RunFromOptionsResult });
  assert.deepEqual(few.status().tests[0]!.artifacts, attempts.slice(0, 2).map((d) => `${d}/events.jsonl`));
  assert.equal(few.status().tests[0]!.omittedArtifacts, 16);
});

test('server cost total: the amount a refusal suggests is rounded down, so asking for it is accepted', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') }, { runs: { limits: { maxServerCostUsd: 0.966567 } } });
  const over = await w.client.callTool({ name: 'run_tests', arguments: { tests: ['a'], maxRunCostUsd: 1 } });
  assert.equal(over.isError, true);
  const asked = /: ([\d.]+) USD; ask for ([\d.]+) or less, or leave maxRunCostUsd out to get the smaller of this server's run cost limit \(20 USD\) and what is left$/.exec(text(over));
  assert.ok(asked, text(over));
  assert.deepEqual([asked[1], asked[2]], ['0.9665', '0.9665'], 'rounded down: 0.9666 would be over the 0.966567 left');
  const run = await call(w, 'run_tests', { tests: ['a'], maxRunCostUsd: Number(asked[2]), waitS: 30 });
  assert.equal(run.outcome, 'passed');
  assert.equal(run.cost.limitUsd, 0.9665);
  // Left out, the run gets the smaller of the run limit and what is left.
  const rest = await call(w, 'run_tests', { tests: ['a'], waitS: 30 });
  assert.ok(Math.abs(rest.cost.limitUsd - 0.966567) < 1e-9, JSON.stringify(rest.cost));
});

test('server cost total: used up only by a running run, the refusal says to wait for it, not to restart', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') }, { scripts: { a: ['hang'] } });
  await writeFile(path.join(w.home, 'config.yaml'), 'limits:\n  max_server_cost_usd: 20\n  max_concurrent_runs: 2\n');
  const first = await call(w, 'run_tests', { tests: ['a'] });
  const refused = await w.client.callTool({ name: 'run_tests', arguments: { tests: ['a'] } });
  assert.equal(refused.isError, true);
  assert.match(
    text(refused),
    new RegExp(
      `is used up for now: its ended runs spent 0 USD and run ${first.runId} may still spend 20 USD of it \\(up to its cost limit\\); ` +
        `wait for it to end \\(get_run with runId "${first.runId}"\\): what a run does not spend becomes available again$`,
    ),
  );
  // What it did not spend is available again once it ended.
  await call(w, 'stop_run', { runId: first.runId, waitS: 30 });
  assert.equal((await call(w, 'run_tests', { tests: ['a'] })).cost.limitUsd, 20);
});

test('server cost total: a run whose runner throws counts with its whole cost limit, or its spend if higher', async (t) => {
  let calls = 0;
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') }, {
    runs: {
      limits: { maxServerCostUsd: 30, maxRunCostUsd: 50 },
      runner: async (opts, deps) => {
        calls++;
        if (calls === 1) throw new Error('runner bug before any result');
        if (calls === 2) {
          // A test reports $2.5, then the runner throws: its spend is unknown, so the whole limit counts.
          const test = { id: 'a', name: 'A', file: path.join(w.root, '.apollo', 'tests', 'a.yaml') };
          deps.observer?.onResult?.(test as never, { status: 'passed', meteredCostUsd: 2.5, message: null, durationMs: 1 } as never);
          throw new Error('runner bug after a result');
        }
        return runFromOptions(opts, deps);
      },
    },
  });
  const first = await call(w, 'run_tests', { tests: ['a'], maxRunCostUsd: 4, waitS: 30 });
  assert.equal(first.outcome, 'infra_error');
  assert.equal(first.cost.usedUsd, 0);
  const second = await call(w, 'run_tests', { tests: ['a'], maxRunCostUsd: 2, waitS: 30 });
  assert.equal(second.outcome, 'infra_error');
  assert.equal(second.cost.usedUsd, 2.5, 'over its limit of 2');
  assert.match(w.stderr.join(''), /failed: runner bug after a result/);
  // 30 - 4 (first: its limit, as it spent less) - 2.5 (second: its spend, as it is over its limit).
  const probe = await w.client.callTool({ name: 'run_tests', arguments: { tests: ['a'], maxRunCostUsd: 24 } });
  assert.equal(probe.isError, true);
  assert.match(text(probe), /maxRunCostUsd 24 is over what is left of this server's total cost limit of 30 USD .*: 23\.5 USD; ask for 23\.5 or less/);
  assert.equal(calls, 2, 'the refused call ran nothing');
});

test('opt-ins: a tool call cannot grant one (allow is an unknown argument); a run gets only the user-level config\'s allow:', async (t) => {
  const seen: Parameters<typeof runFromOptions>[0][] = [];
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') }, {
    runs: { runner: async (opts, deps) => { seen.push(opts); return runFromOptions(opts, deps); } },
  });
  const refused = await w.client.callTool({ name: 'run_tests', arguments: { tests: ['a'], allow: ['clear-state'] } });
  assert.equal(refused.isError, true);
  assert.match(text(refused), /allow/);
  assert.equal(seen.length, 0, 'nothing ran');

  await writeFile(path.join(w.home, 'config.yaml'), 'allow: [clear-state]\n');
  const status = await call(w, 'run_tests', { tests: ['a'], waitS: 30 });
  assert.equal(status.outcome, 'passed', JSON.stringify(status));
  assert.equal(seen.length, 1);
  assert.equal('allow' in seen[0]!, false, 'the server passes no opt-in of its own');
  assert.ok(status.log.includes('allow: clear-state'), status.log.join('\n'));
});

test('a run whose first acquire comes after the late pool release is refused; no second pool is created', async (t) => {
  let calls = 0;
  let refused: string | undefined;
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') }, {
    closeTimeoutMs: 200,
    runs: {
      runner: async (opts, deps) => {
        if (calls++ === 0) return runFromOptions(opts, deps);
        // A runner that reaches its first acquire only after the pool's release, cancel or not.
        await until('the late pool release', () => w.poolReleased);
        try {
          deps.pool();
        } catch (err) {
          refused = (err as Error).message;
          throw err;
        }
        throw new Error('a pool was handed out after the release');
      },
    },
  });
  const first = await call(w, 'run_tests', { tests: ['a'], waitS: 30 });
  assert.equal(first.outcome, 'passed');
  assert.equal(w.poolsCreated.length, 1, 'the first run created the pool');
  const second = await call(w, 'run_tests', { tests: ['a'] });
  w.shutdown.abort(new Error('apollo-mcp is shutting down: SIGTERM'));
  await w.inflight.settled();
  assert.equal(refused, 'the device pool was released: the server is shutting down');
  assert.equal(w.poolsCreated.length, 1, 'createPool was called once');
  const log = w.stderr.join('');
  assert.match(log, /1 run\(s\) still ending 100 ms after shutdown began; releasing the device pool now/);
  assert.match(log, new RegExp(`run ${second.runId} failed: the device pool was released`));
});

test('a late shutdown with no device pool says so, and creates none', async (t) => {
  let refused: string | undefined;
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') }, {
    closeTimeoutMs: 200,
    runs: {
      runner: async (_opts, deps) => {
        await until('the late release', () => w.stderr.join('').includes('still ending'));
        try {
          deps.pool();
        } catch (err) {
          refused = (err as Error).message;
        }
        throw new Error('cancelled');
      },
    },
  });
  await call(w, 'run_tests', { tests: ['a'] });
  w.shutdown.abort(new Error('apollo-mcp is shutting down: SIGTERM'));
  await w.inflight.settled();
  const log = w.stderr.join('');
  assert.match(log, /1 run\(s\) still ending 100 ms after shutdown began; no device pool to release, and none is created from now on/);
  assert.doesNotMatch(log, /releasing the device pool now|device pool released/);
  assert.equal(refused, 'the device pool was released: the server is shutting down');
  assert.deepEqual(w.poolsCreated, []);
  assert.equal(w.poolReleased, false);
});

test('calls at once: one run at a time holds when run calls arrive together', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') }, { scripts: { a: ['hang'] } });
  const results = await Promise.all([1, 2, 3, 4].map(() => w.client.callTool({ name: 'run_tests', arguments: { tests: ['a'] } })));
  const started = results.filter((r) => !r.isError).map((r) => (r.structuredContent as RunStatus).runId);
  assert.equal(started.length, 1, results.map((r) => (r.isError ? text(r) : 'started')).join('\n'));
  for (const r of results.filter((x) => x.isError)) {
    assert.match(text(r), new RegExp(`run ${started[0]} is still running and this server runs at most 1 at a time`));
  }
  assert.deepEqual(await readdir(path.join(w.root, 'artifacts', 'mcp')), started, 'the refused calls left no run directory');
});

test('calls at once: the server cost total holds when run calls arrive together', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') }, { scripts: { a: ['hang'] } });
  await writeFile(path.join(w.home, 'config.yaml'), 'limits:\n  max_server_cost_usd: 30\n  max_concurrent_runs: 4\n');
  const runAll = (args: Record<string, unknown>): Promise<CallResult[]> =>
    Promise.all([1, 2, 3, 4].map(() => w.client.callTool({ name: 'run_tests', arguments: { tests: ['a'], ...args } })));
  const stopAll = async (results: CallResult[]): Promise<void> => {
    for (const r of results.filter((x) => !x.isError)) await call(w, 'stop_run', { runId: (r.structuredContent as RunStatus).runId, waitS: 30 });
  };

  // Default limits: 20, then the 10 left; the others are refused.
  const plain = await runAll({});
  const limits = plain.filter((r) => !r.isError).map((r) => (r.structuredContent as RunStatus).cost.limitUsd);
  assert.deepEqual([...limits].sort((a, b) => a - b), [10, 20], plain.map((r) => (r.isError ? text(r) : 'started')).join('\n'));
  const refused = plain.filter((r) => r.isError).map(text);
  assert.equal(refused.length, 2);
  for (const message of refused) assert.match(message, /is used up for now: .* may still spend 30 USD of it/);
  await stopAll(plain);

  // Each asking for 20: one gets it, the others are refused with what is left.
  const asked = await runAll({ maxRunCostUsd: 20 });
  const granted = asked.filter((r) => !r.isError);
  assert.equal(granted.length, 1);
  assert.equal((granted[0]!.structuredContent as RunStatus).cost.limitUsd, 20);
  for (const r of asked.filter((x) => x.isError)) assert.match(text(r), /maxRunCostUsd 20 is over what is left of .*: 10 USD; ask for 10 or less/);
  await stopAll(asked);
});

test('secrets: env secret values never appear in results; the server redacts them in every tool from then on', async (t) => {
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
  const w = await world(
    t,
    {
      '.apollo/env/dev.yaml': 'secrets:\n  password: ${APP_PASSWORD}\n',
      '.apollo/tests/a.yaml': 'name: A\nsteps:\n  - Type ${secrets.password} into the field\n',
    },
    { scripts: { a: [failed(`the screen shows ${SECRET} in clear text`)] }, env: { APP_PASSWORD: SECRET }, tools: [...BUILTIN_TOOLS, echo] },
  );
  const before = await w.client.callTool({ name: 'echo', arguments: { text: SECRET } });
  assert.deepEqual(before.structuredContent, { text: SECRET }, 'not known to the server before a run loads it');
  const status = await call(w, 'run_tests', { tests: ['a'], waitS: 30 });
  assert.equal(status.outcome, 'failed');
  assert.doesNotMatch(JSON.stringify(status), new RegExp(SECRET));
  assert.match(status.tests[0]!.message ?? '', /\$\{secrets\.password\}|\*\*\*/);
  const after = await w.client.callTool({ name: 'echo', arguments: { text: `x ${SECRET} y` } });
  assert.deepEqual(after.structuredContent, { text: 'x *** y' });
  assert.doesNotMatch(w.stderr.join(''), new RegExp(SECRET));
  const events = await readFile(path.join(w.root, status.artifactsDir, 'tests', 'a', 'events.jsonl'), 'utf8');
  assert.doesNotMatch(events, new RegExp(SECRET));
});

test('status: a test skipped for the platform is listed once with its reason (scrubbed) and counted in the totals; it never changes the outcome', async (t) => {
  const w = await world(
    t,
    {
      '.apollo/env/dev.yaml': 'secrets:\n  password: ${APP_PASSWORD}\n',
      '.apollo/tests/a.yaml': TEST_YAML('A'),
      '.apollo/tests/face-id.yaml': 'name: F\nplatforms: [ios]\nsteps:\n  - Tap Next\n',
      // The skip reason names this role: a value from the test file that is also a secret.
      '.apollo/tests/pair.yaml': `name: P\ndevices:\n  alice: {}\n  ${SECRET}: { platform: ios }\nsteps:\n  - Tap Next\n`,
    },
    { env: { APP_PASSWORD: SECRET } },
  );
  const status = await call(w, 'run_tests', { platform: 'android', waitS: 30 });
  assert.equal(status.state, 'done');
  assert.equal(status.outcome, 'passed');
  assert.equal(status.exitCode, 0);
  assert.equal(w.acquired, 1, 'only the selected test leased a device');
  assert.deepEqual(status.totals, { tests: 3, passed: 1, flaky: 0, failed: 0, errors: 0, skipped: 2, platformSkipped: 2 });
  assert.deepEqual(status.tests.map((x) => [x.id, x.status, x.type, x.file]), [
    ['a', 'passed', null, '.apollo/tests/a.yaml'],
    ['face-id', 'skipped', 'platform', '.apollo/tests/face-id.yaml'],
    ['pair', 'skipped', 'platform', '.apollo/tests/pair.yaml'],
  ]);
  assert.deepEqual(status.tests.slice(1).map((x) => x.message), [
    'test runs on ios only; the device is android',
    'device role "${secrets.password}" runs on ios; the run is limited to android',
  ]);
  assert.doesNotMatch(JSON.stringify(status), new RegExp(SECRET));
  const summary = JSON.parse(await readFile(path.join(w.root, status.reports!.json), 'utf8')) as { tests: { id: string; type: string | null }[] };
  assert.deepEqual(summary.tests.map((x) => [x.id, x.type]), [['a', null], ['face-id', 'platform'], ['pair', 'platform']]);
  assert.match(await readFile(path.join(w.root, status.reports!.junit), 'utf8'), /<testsuite name="proj" tests="3" failures="0" errors="0" skipped="2"/);

  // Only a skipped test: nothing ran, exit 2 as `apollo-run run` (no tests), and the test is still listed.
  const only = await call(w, 'run_tests', { tests: ['face-id'], platform: 'android', waitS: 30 });
  assert.deepEqual([only.outcome, only.exitCode], ['config_error', 2]);
  assert.deepEqual(only.tests.map((x) => [x.id, x.status, x.type, x.message]), [['face-id', 'skipped', 'platform', 'test runs on ios only; the device is android']]);
  assert.deepEqual(only.totals, { tests: 1, passed: 0, flaky: 0, failed: 0, errors: 0, skipped: 1, platformSkipped: 1 });
});

test('status: without a platform, a test for a platform the pool lists no device of is skipped for the platform, listed once with why', async (t) => {
  const emulator: DeviceInfo = { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14', state: 'ready' };
  let lists = 0;
  const pool: McpPool = {
    list: async () => {
      lists++;
      return [emulator];
    },
    acquire: async (filter) => {
      assert.notEqual(filter.platform, 'ios', 'no lease for iOS');
      return Object.assign(new FakeApp(counterApp()), { device: emulator });
    },
    release: async () => undefined,
  };
  const w = await world(
    t,
    { '.apollo/tests/a.yaml': TEST_YAML('A'), '.apollo/tests/face-id.yaml': 'name: F\nplatforms: [ios]\nsteps:\n  - Tap Next\n' },
    { runs: { createPool: () => pool } },
  );
  const reason = 'test runs on ios only; no ios device connected; connect or boot one, or pass --platform android to run only the android tests';
  const status = await call(w, 'run_tests', { waitS: 30 });
  assert.deepEqual([status.outcome, status.exitCode, lists], ['passed', 0, 1]);
  assert.deepEqual(status.tests.map((x) => [x.id, x.status, x.type]), [['a', 'passed', null], ['face-id', 'skipped', 'platform']]);
  assert.equal(status.tests[1]!.message, reason);
  assert.deepEqual(status.totals, { tests: 2, passed: 1, flaky: 0, failed: 0, errors: 0, skipped: 1, platformSkipped: 1 });
  assert.ok(status.log.includes(`skipped face-id: ${reason}`), status.log.join('\n'));
  assert.deepEqual(status.problems, []);
});

test('status: a device the server\'s pool quarantined after a failed reset is no usable device: a test for its platform is skipped, with why', async (t) => {
  const emulator: DeviceInfo = { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14', state: 'ready' };
  // Discovery lists the simulator as ready, but the pool, which lives as long as the server, never leases it again.
  const sim: DeviceInfo = { id: 'sim-1', platform: 'ios', kind: 'simulator', name: 'iPhone 16', osVersion: '18.2', state: 'ready' };
  const pool: McpPool = {
    list: async () => [emulator, sim],
    quarantinedDevices: () => new Map([['sim-1', 'reset of sim-1 failed: simctl: timed out']]),
    acquire: async (filter) => {
      assert.notEqual(filter.platform, 'ios', 'no lease for iOS');
      return Object.assign(new FakeApp(counterApp()), { device: emulator });
    },
    release: async () => undefined,
  };
  const w = await world(
    t,
    { '.apollo/tests/a.yaml': TEST_YAML('A'), '.apollo/tests/face-id.yaml': 'name: F\nplatforms: [ios]\nsteps:\n  - Tap Next\n' },
    { runs: { createPool: () => pool } },
  );
  const reason = 'test runs on ios only; no usable ios device (sim-1 is quarantined: its reset failed; check it, then restart the server to use it again); '
    + 'connect or boot one, or pass --platform android to run only the android tests';
  const status = await call(w, 'run_tests', { waitS: 30 });
  assert.deepEqual([status.outcome, status.exitCode], ['passed', 0]);
  assert.deepEqual(status.tests.map((x) => [x.id, x.status, x.type, x.message]), [['a', 'passed', null, status.tests[0]!.message], ['face-id', 'skipped', 'platform', reason]]);
  assert.deepEqual(status.problems, []);
});

test('arguments: paths, names and numbers are validated before anything runs', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') });
  for (const [name, args] of [
    ['run_tests', { tests: [] }],
    ['run_tests', { tests: ['../outside'] }],
    ['run_tests', { tests: ['/etc/passwd'] }],
    ['run_tests', { tests: ['a'], env: '../../secrets' }],
    ['run_tests', { tests: ['a'], env: 'prod.yaml' }],
    ['run_tests', { tests: ['a'], models: '/tmp/models.yaml' }],
    ['run_tests', { tests: ['a'], retries: 11 }],
    ['run_tests', { tests: ['a'], shards: 0 }],
    ['run_tests', { tests: ['a'], maxRunCostUsd: -1 }],
    ['run_tests', { tests: ['a'], waitS: 301 }],
    ['run_tests', { tests: ['a'], device: 'emulator-5554; reboot' }],
    ['run_tests', { tests: ['a'], install: 'no' }],
    ['run_tests', { suite: 'smoke/../x' }],
    ['get_run', { runId: '../../etc' }],
    ['stop_run', {}],
  ] as const) {
    const result = await w.client.callTool({ name, arguments: args });
    assert.equal(result.isError, true, `${name} ${JSON.stringify(args)}`);
    assert.match(text(result), /^Input validation error/, `${name} ${JSON.stringify(args)}`);
  }
  assert.equal(w.acquired, 0, 'nothing ran');
  const missing = await w.client.callTool({ name: 'get_run', arguments: { runId: '20261214-093000-a1b2c3' } });
  assert.match(text(missing), /^not_found: no run 20261214-093000-a1b2c3 on this server/);
  const none = await w.client.callTool({ name: 'get_run', arguments: {} });
  assert.match(text(none), /no run has been started/);
});

test('a spec problem is a finished run with exit code 2 and the problem, not a tool error', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') });
  const status = await call(w, 'run_tests', { tests: ['nope'], waitS: 30 });
  assert.equal(status.outcome, 'config_error');
  assert.equal(status.exitCode, 2);
  assert.equal(status.problems[0]!.kind, 'spec');
  assert.match(status.problems[0]!.message, /test not found: nope/);
  assert.equal(w.acquired, 0);
});

test('a run whose configuration failed wrote nothing: get_run still reports it from memory, and its reserved directory is gone', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') });
  // An earlier server's run left its reports in artifacts/mcp/.
  const earlier = path.join(w.root, 'artifacts', 'mcp', '20261214-093000-aaaaaa');
  await mkdir(earlier, { recursive: true });
  await writeFile(path.join(earlier, 'summary.json'), '{"earlier": true}');

  const started = await call(w, 'run_tests', { tests: ['nope'], waitS: 30 });
  assert.deepEqual([started.state, started.outcome, started.exitCode], ['done', 'config_error', 2]);
  assert.equal(started.reports, null, 'no report was written');
  assert.equal(started.artifactsDir, `artifacts/mcp/${started.runId}`);
  assert.ok(!existsSync(path.join(w.root, started.artifactsDir)), 'the directory reserved for the run is removed again');
  assert.deepEqual(await readdir(path.join(w.root, 'artifacts', 'mcp')), ['20261214-093000-aaaaaa'], 'nothing else was left');
  assert.equal(await readFile(path.join(earlier, 'summary.json'), 'utf8'), '{"earlier": true}');
  assert.match(started.next, /^Done: the run's configuration failed before any test started, so it wrote no reports\. Fix what problems says, then start it again with run_tests\.$/);
  assert.doesNotMatch(started.next, /summary\.md|events\.jsonl/);
  assert.ok(started.log.some((line) => line === 'reports: none (the run did not start, so nothing was written)'), started.log.join('\n'));

  // Later calls answer from memory: by id, and as the latest run.
  for (const args of [{ runId: started.runId }, {}]) {
    const again = await call(w, 'get_run', args);
    assert.deepEqual([again.runId, again.state, again.outcome, again.exitCode, again.reports], [started.runId, 'done', 'config_error', 2, null]);
    assert.deepEqual(again.problems.map((p) => [p.kind, p.testId, p.warning]), [['spec', null, false]]);
    assert.match(again.problems[0]!.message, /test not found: nope/);
    assert.deepEqual(again.totals, { tests: 0, passed: 0, flaky: 0, failed: 0, errors: 0, skipped: 0, platformSkipped: 0 });
    assert.deepEqual(again.cost, { usedUsd: 0, limitUsd: started.cost.limitUsd });
  }
  // It has no trace: inspect_trace says why instead of "no such run".
  const trace = await w.client.callTool({ name: 'inspect_trace', arguments: { runId: started.runId, testId: 'nope' } });
  assert.equal(trace.isError, true);
  assert.match(text(trace), /^not_found: run \S+ has no trace: its configuration failed before any test started, so it wrote nothing; get_run lists its problems$/);

  // A run that gets past configuration writes its reports as before, in its own directory.
  const ok = await call(w, 'run_tests', { tests: ['a'], waitS: 30 });
  assert.deepEqual([ok.outcome, ok.exitCode], ['passed', 0]);
  assert.ok(existsSync(path.join(w.root, ok.reports!.json)));
  assert.match(ok.next, /^Done\. Read artifacts\/mcp\/\S+\/summary\.md/);
});

test('a run whose runner threw has no reports, and its next step does not point at report files', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') }, { runs: { runner: async () => { throw new Error('boom'); } } });
  const status = await call(w, 'run_tests', { tests: ['a'], waitS: 30 });
  assert.deepEqual([status.outcome, status.exitCode, status.reports], ['infra_error', 3, null]);
  assert.equal(status.next, 'Done, with no reports: problems says why.');
  assert.ok(existsSync(path.join(w.root, status.artifactsDir)), 'only a configuration error removes the reserved directory');
});

test('app install: a run installs the env\'s app_file on each leased device, once per device per run; install: false skips it', async (t) => {
  const installs: { path: string; expectedAppId: string | undefined; signal: boolean }[] = [];
  const device = new FakeApp(counterApp());
  (device as { device: DeviceInfo }).device = { id: 'sim-1', platform: 'ios', kind: 'simulator', name: 'Sim 1', osVersion: '18.0' };
  (device as Driver).installApp = async (file, opts) => {
    installs.push({ path: file, expectedAppId: opts?.expectedAppId, signal: opts?.signal instanceof AbortSignal });
    return { appId: SHOP_APP, version: '2.4.0' };
  };
  const pool: McpPool = { list: async () => [device.device], acquire: async () => device, release: async () => {} };
  const w = await world(t, {
    '.apollo/tests/a.yaml': TEST_YAML('A'),
    '.apollo/tests/b.yaml': TEST_YAML('B'),
    '.apollo/env/dev.yaml': `app:\n  ios: ${SHOP_APP}\napp_file:\n  ios: ../../build/Shop.app\n`,
    'build/Shop.app/Info.plist': 'plist',
  }, { runs: { createPool: () => pool } });

  const first = await call(w, 'run_tests', { tests: ['a.yaml', 'b.yaml'], waitS: 30 });
  assert.equal(first.outcome, 'passed', JSON.stringify(first));
  assert.deepEqual(installs, [{ path: path.join(w.root, 'build', 'Shop.app'), expectedAppId: SHOP_APP, signal: true }], 'once for both tests');
  assert.ok(first.log.includes('installed com.example.shop 2.4.0 on Sim 1 (sim-1)'), first.log.join('\n'));

  const second = await call(w, 'run_tests', { tests: ['a.yaml'], install: false, waitS: 30 });
  assert.equal(second.outcome, 'passed', JSON.stringify(second));
  assert.equal(installs.length, 1, 'install: false installs nothing');
  assert.ok(!second.log.some((l) => l.startsWith('installed ')), second.log.join('\n'));
});

// ---- the calling agent as the model (host-model.ts) ----

/** Runs whose model is what the user configured, or the calling agent: no scripted model is injected. */
const noFakes = { llm: undefined } as unknown as Partial<RunServiceOptions>;
const doneAnswer = { ...base, decision: { status: 'done', reason: 'done' } };

test('model: without a configured model or its key the calling agent decides; a model that can be called is used unless the call says host', async (t) => {
  const bare = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') }, { runs: noFakes });
  const run = await call(bare, 'run_tests', { waitS: 10 });
  assert.deepEqual([run.request.model, run.question?.id], ['host', 'q1']);
  assert.match(run.log.join('\n'), /model: the agent that started this run answers for it \(No model for role/);
  assert.equal((await call(bare, 'stop_run', { runId: run.runId, waitS: 10 })).outcome, 'stopped');
  // Asked for the configured one: the run says what is missing, as before.
  const configured = await call(bare, 'run_tests', { model: 'configured', waitS: 10 });
  assert.deepEqual([configured.outcome, configured.request.model, configured.question], ['config_error', 'configured', null]);

  // A model whose key is not set cannot be called either.
  const noKey = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') }, { runs: noFakes });
  await writeFile(path.join(noKey.home, 'config.yaml'), 'models:\n  default: anthropic/claude-test\n');
  const keyless = await call(noKey, 'run_tests', { waitS: 10 });
  assert.equal(keyless.request.model, 'host');
  assert.match(keyless.log.join('\n'), /answers for it \(.*ANTHROPIC_API_KEY/);
  await call(noKey, 'stop_run', { runId: keyless.runId, waitS: 10 });

  // One that can be called decides; host overrides it.
  const scripted = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') });
  const own = await call(scripted, 'run_tests', { waitS: 10 });
  assert.deepEqual([own.outcome, own.request.model], ['passed', 'configured']);
  const none = await scripted.client.callTool({ name: 'answer_run', arguments: { runId: own.runId, questionId: 'q1', answer: {} } });
  assert.match(text(none), /^invalid: run .* is decided by the configured model/);
  const host = await call(scripted, 'run_tests', { model: 'host', cache: 'off', waitS: 10 });
  assert.deepEqual([host.request.model, host.question?.id], ['host', 'q1']);
  await call(scripted, 'stop_run', { runId: host.runId, waitS: 10 });
});

test('model host: a question nobody answers stops the run and gives the device back', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') }, { runs: { ...noFakes, answerIdleMs: 100 } });
  const run = await call(w, 'run_tests', { waitS: 10 });
  assert.equal(run.question?.id, 'q1');
  await until('the run to stop', () => w.released.length === 1);
  const ended = await call(w, 'get_run', { runId: run.runId, waitS: 10 });
  assert.deepEqual([ended.state, ended.outcome, ended.question], ['done', 'stopped', null]);
  assert.match(w.stderr.join(''), /nobody answered the run's question in time/);
});

test('model host: the server\'s cost total does not hold back a run that spends nothing', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') }, { runs: { ...noFakes, limits: { maxServerCostUsd: 0.001 } } });
  const run = await call(w, 'run_tests', { waitS: 10 });
  const answered = await call(w, 'answer_run', { runId: run.runId, questionId: 'q1', answer: tapDecision });
  assert.equal(answered.question?.id, 'q2');
  const ended = await call(w, 'answer_run', { runId: run.runId, questionId: 'q2', answer: doneAnswer });
  assert.deepEqual([ended.state, ended.outcome], ['done', 'passed']);
  assert.equal((await call(w, 'get_run', { runId: run.runId })).cost.usedUsd, 0);
});

test('model host: tests at once each have a question open; each is answered by its id', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A'), '.apollo/tests/b.yaml': TEST_YAML('B') }, { runs: noFakes });
  const run = await call(w, 'run_tests', { shards: 2, waitS: 10 });
  let last = run;
  const tests = new Set<string>();
  const acted = new Set<string>();
  for (let turn = 0; turn < 10 && last.question; turn++) {
    const { id, test: testId } = last.question;
    tests.add(testId);
    last = await call(w, 'answer_run', { runId: run.runId, questionId: id, answer: acted.has(testId) ? doneAnswer : tapDecision });
    acted.add(testId);
  }
  assert.deepEqual([last.state, last.outcome, [...tests].sort()], ['done', 'passed', ['a', 'b']]);
});

test('run limits: the workspace config\'s warnings are reported with what was not honoured', async (t) => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'apollo-mcp-warnings-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, 'apollo.config.yaml'), 'limits:\n  max_run_cost_usd: 1\n');
  const loaded = await loadRunLimits(undefined, await findWorkspace(dir, { home: '/nonexistent' }));
  assert.equal(loaded.ignored.length, 1, loaded.ignored.join('\n'));
  assert.match(loaded.ignored[0]!, /apollo\.config\.yaml:1: limits: is ignored here/);
});
