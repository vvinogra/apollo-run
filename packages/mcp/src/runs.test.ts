// The run tools end to end through an in-process MCP client: a temp workspace, a fake device pool
// (FakeApp) and scripted fake models (@appolo/agent/testing), so a run is the real runFromOptions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FakeApp, PLANNER_MODEL, SHOP_APP, fakeLlm, reply, type FakeAppSpec, type FakeStep } from '@appolo/agent/testing';
import type { DeviceInfo, Driver } from '@appolo/devices';
import type { RunFromOptionsResult } from '@appolo/runner';
import { workspaceAt } from '@appolo/spec';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { defineTool, InflightCalls, type AnyTool } from './registry.js';
import { DEFAULT_RUN_LIMITS, loadRunLimits } from './run-config.js';
import { MAX_ARTIFACTS_LISTED, Run, RUN_ID, type McpPool, type RunServiceOptions, type RunStatus } from './runs.js';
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
  /** Each acquire waits for this gate; open by default. */
  gate: Promise<void>;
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
}

async function world(t: { after(fn: () => Promise<void>): void }, files: Record<string, string>, opts: WorldOptions = {}): Promise<World> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'appolo-mcp-runs-')));
  const root = path.join(dir, 'proj');
  const home = path.join(dir, 'home');
  await mkdir(path.join(root, '.appolo', 'tests'), { recursive: true });
  await mkdir(home, { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), text);
  }
  const stderr: string[] = [];
  const shutdown = new AbortController();
  const inflight = new InflightCalls();
  const calls: unknown[][] = [];
  const w = { root, home, stderr, shutdown, inflight, released: [], acquired: 0, acquiring: 0, poolReleased: false, gate: Promise.resolve() } as unknown as World;
  Object.defineProperty(w, 'plannerCalls', { get: () => calls.reduce((n, c) => n + c.length, 0) });
  const pool: McpPool = {
    list: async () => [],
    acquire: async () => {
      w.acquiring++;
      await w.gate;
      w.acquired++;
      return new FakeApp(counterApp());
    },
    release: async (d) => { w.released.push(d); },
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
    },
    {
      ...(opts.tools ? { tools: opts.tools } : {}),
      runs: {
        createPool: () => pool,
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
  const client = new Client({ name: 'appolo-mcp-runs-test', version: '0.0.0' });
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
  for (const name of ['run_test', 'run_suite']) {
    assert.deepEqual(hints[name], { title: hints[name]!.title, readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
  }
  for (const name of ['list_tests', 'get_run']) assert.equal(hints[name]!.readOnlyHint, true, name);
  assert.equal(hints.stop_run!.destructiveHint, false);
  for (const tool of tools) assert.equal(tool.inputSchema.additionalProperties, false, tool.name);
});

test('list_tests: ids, files, tags, platforms, params rows and suites; a broken file is a problem, and no secret is needed', async (t) => {
  const w = await world(t, {
    '.appolo/env/dev.yaml': 'variables:\n  who: Ada\nsecrets:\n  password: ${APP_PASSWORD}\n',
    '.appolo/tests/login.yaml': 'name: Login as ${variables.who}\ntags: [smoke]\nplatforms: [android]\nsteps:\n  - Type ${secrets.password}\n',
    '.appolo/tests/cart/add.yaml': 'name: Add\ntags: [cart]\nparams:\n  - { item: apple }\n  - { item: pear }\nsteps:\n  - Add ${params.item}\n',
    '.appolo/tests/broken.yaml': 'name: Broken\nsteps: 3\n',
    '.appolo/suites/smoke.yaml': 'name: smoke\ntests: [login.yaml]\n',
  });
  const result = await w.client.callTool({ name: 'list_tests', arguments: {} });
  assert.equal(result.isError, undefined, result.isError ? text(result) : '');
  const out = result.structuredContent as {
    workspace: string; testsDir: string; env: string;
    tests: { id: string; name: string; file: string; tags: string[]; platforms: string[] | null; params: Record<string, string> | null; steps: number }[];
    suites: string[]; problems: { file: string | null; message: string }[];
  };
  assert.equal(out.workspace, w.root);
  assert.equal(out.testsDir, '.appolo/tests');
  assert.equal(out.env, 'dev');
  assert.deepEqual(out.tests.map((x) => [x.id, x.name, x.file, x.tags, x.platforms, x.params]), [
    ['cart/add[0]', 'Add [item=apple]', '.appolo/tests/cart/add.yaml', ['cart'], null, { item: 'apple' }],
    ['cart/add[1]', 'Add [item=pear]', '.appolo/tests/cart/add.yaml', ['cart'], null, { item: 'pear' }],
    ['login', 'Login as Ada', '.appolo/tests/login.yaml', ['smoke'], ['android'], null],
  ]);
  assert.deepEqual(out.suites, ['smoke']);
  assert.equal(out.problems.length, 1);
  assert.equal(out.problems[0]!.file, '.appolo/tests/broken.yaml');

  const filtered = await w.client.callTool({ name: 'list_tests', arguments: { tags: ['smoke'], platform: 'android' } });
  assert.deepEqual((filtered.structuredContent as typeof out).tests.map((x) => x.id), ['login']);
  const ios = await w.client.callTool({ name: 'list_tests', arguments: { platform: 'ios', tests: ['login'] } });
  assert.deepEqual((ios.structuredContent as typeof out).tests, []);
});

test('run_test: returns a run id at once; get_run with waitS sends progress notifications and ends with the verdicts', async (t) => {
  const w = await world(t, { '.appolo/tests/a.yaml': TEST_YAML('A'), '.appolo/tests/b.yaml': TEST_YAML('B') });
  let open!: () => void;
  w.gate = new Promise((resolve) => (open = resolve));
  const started = await call(w, 'run_test', { tests: ['a.yaml', '.appolo/tests/b'] });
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
  assert.deepEqual(status.totals, { tests: 2, passed: 2, flaky: 0, failed: 0, errors: 0, skipped: 0 });
  assert.deepEqual(status.tests.map((x) => [x.id, x.status, x.file]), [['a', 'passed', '.appolo/tests/a.yaml'], ['b', 'passed', '.appolo/tests/b.yaml']]);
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

test('run_suite: runs a suite by name, narrowed by tests; a failing test is outcome failed, exit 1', async (t) => {
  const w = await world(
    t,
    {
      '.appolo/tests/a.yaml': TEST_YAML('A'),
      '.appolo/tests/b.yaml': TEST_YAML('B'),
      '.appolo/tests/c.yaml': TEST_YAML('C'),
      '.appolo/suites/smoke.yaml': 'name: smoke\ntests: [a.yaml, b.yaml]\n',
    },
    { scripts: { b: [failed('error banner shown')] } },
  );
  const started = await call(w, 'run_suite', { suite: 'smoke', waitS: 30 });
  assert.equal(started.state, 'done');
  assert.equal(started.outcome, 'failed');
  assert.equal(started.exitCode, 1);
  assert.deepEqual(started.tests.map((x) => [x.id, x.status]), [['a', 'passed'], ['b', 'failed']]);
  assert.match(started.tests[1]!.message ?? '', /error banner shown/);
  assert.deepEqual(started.request, { tool: 'run_suite', tests: [], suite: 'smoke', profile: 'flash', platform: null, device: null, env: null });

  const narrowed = await call(w, 'run_suite', { suite: 'smoke', tests: ['a'], waitS: 30 });
  assert.deepEqual(narrowed.tests.map((x) => [x.id, x.status]), [['a', 'passed']]);
  const all = await call(w, 'run_suite', { waitS: 30, retries: 0 });
  assert.deepEqual(all.tests.map((x) => x.id), ['a', 'b', 'c']);
  assert.notEqual(all.runId, narrowed.runId);
});

test('stop_run cancels gracefully: the current step ends, reports are written, outcome cancelled, device released', async (t) => {
  const w = await world(t, { '.appolo/tests/a.yaml': TEST_YAML('A'), '.appolo/tests/b.yaml': TEST_YAML('B') }, { scripts: { a: ['hang'] } });
  const started = await call(w, 'run_test', { tests: ['a', 'b'] });
  await until('the planner to be called', () => w.plannerCalls > 0);
  const running = await call(w, 'get_run', { runId: started.runId });
  assert.equal(running.state, 'running');
  assert.deepEqual(running.progress.running.map((r) => [r.id, r.step, r.text]), [['a', 0, 'Tap Next']]);

  const stopped = await call(w, 'stop_run', { runId: started.runId, waitS: 30 });
  assert.equal(stopped.state, 'done');
  assert.equal(stopped.outcome, 'cancelled');
  assert.equal(stopped.exitCode, 2);
  assert.deepEqual(stopped.tests.map((x) => [x.id, x.status]), [['a', 'error'], ['b', 'skipped']]);
  assert.ok(stopped.reports, 'reports are written on cancel');
  assert.equal(w.released.length, 1);
  // Stopping again changes nothing.
  assert.equal((await call(w, 'stop_run', { runId: started.runId })).outcome, 'cancelled');
});

test('one run at a time: a second run is refused while the first runs, and allowed once it ended', async (t) => {
  const w = await world(t, { '.appolo/tests/a.yaml': TEST_YAML('A'), '.appolo/tests/b.yaml': TEST_YAML('B') }, { scripts: { a: ['hang'] } });
  const first = await call(w, 'run_test', { tests: ['a'] });
  const second = await w.client.callTool({ name: 'run_suite', arguments: {} });
  assert.equal(second.isError, true);
  assert.match(text(second), new RegExp(`run ${first.runId} is still running and this server runs at most 1 at a time`));
  await call(w, 'stop_run', { runId: first.runId, waitS: 30 });
  const third = await call(w, 'run_test', { tests: ['b'], waitS: 30 });
  assert.equal(third.outcome, 'passed');
});

test('max_concurrent_runs in the user config allows more runs at once', async (t) => {
  const w = await world(t, { '.appolo/tests/a.yaml': TEST_YAML('A') }, { scripts: { a: ['hang'] } });
  await writeFile(path.join(w.home, 'config.yaml'), 'mcp:\n  max_concurrent_runs: 2\n');
  const first = await call(w, 'run_test', { tests: ['a'] });
  const second = await call(w, 'run_test', { tests: ['a'] });
  assert.notEqual(first.runId, second.runId);
  const third = await w.client.callTool({ name: 'run_test', arguments: { tests: ['a'] } });
  assert.match(text(third), /2 runs are still running/);
});

test('run cost limit: always set, capped by the server limit unless the user config raises it, and enforced', async (t) => {
  const files: Record<string, string> = {};
  for (const id of ['a', 'b', 'c']) files[`.appolo/tests/${id}.yaml`] = TEST_YAML(id.toUpperCase());
  // $1 per million input tokens: each planner call costs $0.02.
  const pricey: FakeStep = { text: JSON.stringify(tapDecision), inputTokens: 20_000 };
  const scripts = { a: [pricey, pricey, done()], b: [pricey, pricey, done()], c: [pricey, pricey, done()] };
  const w = await world(t, files, { scripts, pricing: true });

  const over = await w.client.callTool({ name: 'run_test', arguments: { tests: ['a'], maxRunCostUsd: 50 } });
  assert.equal(over.isError, true);
  assert.match(text(over), /maxRunCostUsd 50 is over this server's run cost limit of 20 USD \(the user can raise it with mcp\.max_run_cost_usd in .*config\.yaml\)/);

  // A tool call can lower the limit: a spends $0.04, b's first call takes the run to $0.06, over $0.05.
  const low = await call(w, 'run_suite', { maxRunCostUsd: 0.05, waitS: 30 });
  assert.equal(low.outcome, 'error');
  assert.equal(low.exitCode, 2);
  assert.deepEqual(low.cost.limitUsd, 0.05);
  assert.ok(low.cost.usedUsd >= 0.05, JSON.stringify(low.cost));
  assert.deepEqual(low.tests.map((x) => [x.id, x.status, x.type]), [['a', 'passed', null], ['b', 'error', 'budget'], ['c', 'skipped', 'budget']]);

  // The user (not the caller) raises the ceiling in the user-level config.
  await writeFile(path.join(w.home, 'config.yaml'), 'mcp:\n  max_run_cost_usd: 50\n');
  const raised = await call(w, 'run_test', { tests: ['a'], maxRunCostUsd: 50, waitS: 30 });
  assert.equal(raised.outcome, 'passed');
  assert.equal(raised.cost.limitUsd, 50);
  const over100 = await w.client.callTool({ name: 'run_test', arguments: { tests: ['a'], maxRunCostUsd: 100 } });
  assert.match(text(over100), /over this server's run cost limit of 50 USD \(set by mcp\.max_run_cost_usd in /);
});

test('run limits: the user config mcp: section is validated; one inside the workspace is ignored', async (t) => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'appolo-mcp-limits-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.yaml');
  assert.deepEqual((await loadRunLimits(file, undefined)).limits, DEFAULT_RUN_LIMITS, 'no file: defaults');
  await writeFile(file, 'models:\n  default: openai/gpt-x\n');
  assert.deepEqual((await loadRunLimits(file, undefined)).limits, DEFAULT_RUN_LIMITS, 'no mcp: section');
  await writeFile(file, 'mcp:\n  max_run_cost_usd: 5000\n');
  await assert.rejects(loadRunLimits(file, undefined), /invalid mcp: section/);
  await writeFile(file, 'mcp:\n  max_runs: 2\n');
  await assert.rejects(loadRunLimits(file, undefined), /invalid mcp: section/);
  await writeFile(file, 'mcp:\n  max_server_cost_usd: 20000\n');
  await assert.rejects(loadRunLimits(file, undefined), /invalid mcp: section/);
  await writeFile(file, 'mcp:\n  max_server_cost_usd: 0\n');
  await assert.rejects(loadRunLimits(file, undefined), /invalid mcp: section/);
  await writeFile(file, 'mcp:\n  max_server_cost_usd: "50"\n');
  await assert.rejects(loadRunLimits(file, undefined), /invalid mcp: section/);
  await writeFile(file, 'mcp:\n  max_run_cost_usd: 40\n  max_concurrent_runs: 3\n');
  assert.deepEqual((await loadRunLimits(file, undefined)).limits, { maxRunCostUsd: 40, maxConcurrentRuns: 3 });
  await writeFile(file, 'mcp:\n  max_server_cost_usd: 100\n');
  assert.deepEqual((await loadRunLimits(file, undefined)).limits, { ...DEFAULT_RUN_LIMITS, maxServerCostUsd: 100 });
  const inside = await loadRunLimits(file, workspaceAt(dir));
  assert.deepEqual(inside.limits, DEFAULT_RUN_LIMITS);
  assert.match(inside.ignored ?? '', /inside the workspace/);
});

test('server shutdown aborts the run, waits for it, then releases the device pool; new calls are refused', async (t) => {
  const w = await world(t, { '.appolo/tests/a.yaml': TEST_YAML('A') }, { scripts: { a: ['hang'] } });
  const started = await call(w, 'run_test', { tests: ['a'] });
  await until('the planner to be called', () => w.plannerCalls > 0);
  assert.equal(w.inflight.size, 1, 'the run is tracked, so shutdown waits for it');
  w.shutdown.abort(new Error('appolo-mcp is shutting down: stdin closed'));
  await w.inflight.settled();
  assert.equal(w.released.length, 1, 'the test released its device');
  assert.equal(w.poolReleased, true, 'the pool was released after the run ended');
  assert.match(w.stderr.join(''), new RegExp(`run ${started.runId}: appolo-mcp is shutting down: stdin closed`));
  assert.match(w.stderr.join(''), new RegExp(`run ${started.runId} ended: exit code 2 \\(cancelled\\)`));
  const refused = await w.client.callTool({ name: 'get_run', arguments: { runId: started.runId } });
  assert.match(text(refused), /the server is shutting down/);
});

test('server cost total: max_server_cost_usd caps what all runs of the server spend together', async (t) => {
  // $1 per million input tokens: each tap costs $0.02 and the done call $0.0001, so a run of `a` spends $0.0401.
  const pricey: FakeStep = { text: JSON.stringify(tapDecision), inputTokens: 20_000 };
  const w = await world(t, { '.appolo/tests/a.yaml': TEST_YAML('A') }, { scripts: { a: [pricey, pricey, done()] }, pricing: true });
  await writeFile(path.join(w.home, 'config.yaml'), 'mcp:\n  max_server_cost_usd: 0.085\n');

  const first = await call(w, 'run_test', { tests: ['a'], waitS: 30 });
  assert.equal(first.outcome, 'passed');
  assert.equal(first.cost.limitUsd, 0.085, 'the run limit (20 USD) is lowered to the server total');
  assert.ok(Math.abs(first.cost.usedUsd - 0.0401) < 1e-9, JSON.stringify(first.cost));

  const over = await w.client.callTool({ name: 'run_test', arguments: { tests: ['a'], maxRunCostUsd: 0.05 } });
  assert.equal(over.isError, true);
  assert.match(text(over), /maxRunCostUsd 0\.05 is over what is left of this server's total cost limit of 0\.085 USD \(mcp\.max_server_cost_usd in .*config\.yaml\): 0\.0449 USD; ask for 0\.0449 or less/);

  const second = await call(w, 'run_test', { tests: ['a'], waitS: 30 });
  assert.equal(second.outcome, 'passed');
  assert.ok(Math.abs(second.cost.limitUsd - 0.0449) < 1e-9, JSON.stringify(second.cost));

  const spent = await w.client.callTool({ name: 'run_test', arguments: { tests: ['a'] } });
  assert.equal(spent.isError, true);
  assert.match(text(spent), /this server's total cost limit of 0\.085 USD \(mcp\.max_server_cost_usd in .*\) is used up: its runs have spent or may still spend 0\.0802 USD/);
  assert.equal(w.acquired, 2, 'the refused calls ran nothing');
});

test('server cost total: a running run counts with its whole cost limit', async (t) => {
  const w = await world(t, { '.appolo/tests/a.yaml': TEST_YAML('A') }, { scripts: { a: ['hang'] } });
  await writeFile(path.join(w.home, 'config.yaml'), 'mcp:\n  max_server_cost_usd: 30\n  max_concurrent_runs: 3\n');
  const first = await call(w, 'run_test', { tests: ['a'] });
  assert.equal(first.cost.limitUsd, DEFAULT_RUN_LIMITS.maxRunCostUsd);
  const second = await call(w, 'run_test', { tests: ['a'] });
  assert.equal(second.cost.limitUsd, 30 - DEFAULT_RUN_LIMITS.maxRunCostUsd, 'what the first run may still spend is reserved');
  const third = await w.client.callTool({ name: 'run_test', arguments: { tests: ['a'] } });
  assert.match(text(third), /is used up: its runs have spent or may still spend 30 USD/);
  // Once a run has ended, only what it spent counts.
  await call(w, 'stop_run', { runId: first.runId, waitS: 30 });
  const fourth = await call(w, 'run_test', { tests: ['a'] });
  assert.equal(fourth.cost.limitUsd, DEFAULT_RUN_LIMITS.maxRunCostUsd);
});

test('run directories are reserved: an existing artifacts/mcp/<id> is never reused, a refused run leaves none', async (t) => {
  const ids = ['20261214-093000-aaaaaa', '20261214-093000-bbbbbb', '20261214-093001-cccccc', '20261214-093002-dddddd'];
  const queue = [...ids];
  const w = await world(t, { '.appolo/tests/a.yaml': TEST_YAML('A') }, { scripts: { a: ['hang'] }, runs: { runId: () => queue.shift() ?? ids[0]! } });
  const taken = path.join(w.root, 'artifacts', 'mcp', ids[0]!);
  await mkdir(taken, { recursive: true });
  await writeFile(path.join(taken, 'summary.json'), '{"earlier": true}');

  const run = await call(w, 'run_test', { tests: ['a'] });
  assert.equal(run.runId, ids[1], 'the id whose directory exists was skipped');
  assert.equal(await readFile(path.join(taken, 'summary.json'), 'utf8'), '{"earlier": true}', 'the earlier run is untouched');
  assert.ok(existsSync(path.join(w.root, 'artifacts', 'mcp', ids[1]!)), 'created before the run starts');

  // Refused (one run at a time): its reserved directory is removed again.
  const refused = await w.client.callTool({ name: 'run_test', arguments: { tests: ['a'] } });
  assert.match(text(refused), /still running/);
  assert.ok(!existsSync(path.join(w.root, 'artifacts', 'mcp', ids[2]!)));
  await call(w, 'stop_run', { runId: run.runId, waitS: 30 });

  // Every id taken: refused after MAX_RUN_ID_ATTEMPTS tries.
  await mkdir(path.join(w.root, 'artifacts', 'mcp', ids[3]!));
  const full = await w.client.callTool({ name: 'run_test', arguments: { tests: ['a'] } });
  assert.equal(full.isError, true);
  assert.match(text(full), /no free run directory under artifacts\/mcp after 5 tries \(the last was 20261214-093000-aaaaaa\)/);
});

test('shutdown releases the device pool before its bound, even while a run is still ending', async (t) => {
  // closeTimeoutMs 200: the release starts at 100 ms (half the bound, as the bound is short).
  const w = await world(t, { '.appolo/tests/a.yaml': TEST_YAML('A') }, { closeTimeoutMs: 200 });
  let open!: () => void;
  w.gate = new Promise((resolve) => (open = resolve));
  const started = await call(w, 'run_test', { tests: ['a'] });
  await until('the run to wait for a device', () => w.acquiring > 0);
  const t0 = Date.now();
  w.shutdown.abort(new Error('appolo-mcp is shutting down: SIGTERM'));
  await until('the pool to be released', () => w.poolReleased);
  assert.ok(Date.now() - t0 >= 90, `released after ${Date.now() - t0} ms`);
  const log = w.stderr.join('');
  assert.match(log, /1 run\(s\) still ending 100 ms after shutdown began; releasing the device pool now/);
  assert.doesNotMatch(log, new RegExp(`run ${started.runId} ended`), 'the run had not ended yet');
  open();
  await w.inflight.settled();
  assert.match(w.stderr.join(''), new RegExp(`run ${started.runId} ended: exit code 2 \\(cancelled\\)`));
});

test('status: per test, only the events.jsonl files are listed (capped); other artifacts are counted', () => {
  const root = path.join(tmpdir(), 'appolo-mcp-status');
  const run = new Run('20261214-093000-a1b2c3', { tool: 'run_test', tests: ['a'] }, workspaceAt(root), 20);
  const dir = 'artifacts/mcp/20261214-093000-a1b2c3';
  const attempts = [`${dir}/tests/a`, ...[2, 3, 4, 5].map((n) => `${dir}/attempts/${n}/a`)];
  const artifacts = attempts.flatMap((d) => [`${d}/events.jsonl`, ...Array.from({ length: 8 }, (_, i) => `${d}/screenshot-000${i + 1}.png`)]);
  const verdict = { id: 'a', name: 'A', file: '.appolo/tests/a.yaml', status: 'failed', type: 'assertion', message: 'no', durationMs: 1, costUsd: 0, artifacts };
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
  assert.deepEqual(a!.artifacts, attempts.slice(0, MAX_ARTIFACTS_LISTED).map((d) => `${d}/events.jsonl`));
  assert.equal(a!.omittedArtifacts, artifacts.length - MAX_ARTIFACTS_LISTED);
  assert.deepEqual([b!.artifacts, b!.omittedArtifacts], [[], 0]);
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
      '.appolo/env/dev.yaml': 'secrets:\n  password: ${APP_PASSWORD}\n',
      '.appolo/tests/a.yaml': 'name: A\nsteps:\n  - Type ${secrets.password} into the field\n',
    },
    { scripts: { a: [failed(`the screen shows ${SECRET} in clear text`)] }, env: { APP_PASSWORD: SECRET }, tools: [...BUILTIN_TOOLS, echo] },
  );
  const before = await w.client.callTool({ name: 'echo', arguments: { text: SECRET } });
  assert.deepEqual(before.structuredContent, { text: SECRET }, 'not known to the server before a run loads it');
  const status = await call(w, 'run_test', { tests: ['a'], waitS: 30 });
  assert.equal(status.outcome, 'failed');
  assert.doesNotMatch(JSON.stringify(status), new RegExp(SECRET));
  assert.match(status.tests[0]!.message ?? '', /\$\{secrets\.password\}|\*\*\*/);
  const after = await w.client.callTool({ name: 'echo', arguments: { text: `x ${SECRET} y` } });
  assert.deepEqual(after.structuredContent, { text: 'x *** y' });
  assert.doesNotMatch(w.stderr.join(''), new RegExp(SECRET));
  const events = await readFile(path.join(w.root, status.artifactsDir, 'tests', 'a', 'events.jsonl'), 'utf8');
  assert.doesNotMatch(events, new RegExp(SECRET));
});

test('arguments: paths, names and numbers are validated before anything runs', async (t) => {
  const w = await world(t, { '.appolo/tests/a.yaml': TEST_YAML('A') });
  for (const [name, args] of [
    ['run_test', { tests: [] }],
    ['run_test', { tests: ['../outside'] }],
    ['run_test', { tests: ['/etc/passwd'] }],
    ['run_test', { tests: ['a'], env: '../../secrets' }],
    ['run_test', { tests: ['a'], env: 'prod.yaml' }],
    ['run_test', { tests: ['a'], models: '/tmp/models.yaml' }],
    ['run_test', { tests: ['a'], retries: 11 }],
    ['run_test', { tests: ['a'], shards: 0 }],
    ['run_test', { tests: ['a'], maxRunCostUsd: -1 }],
    ['run_test', { tests: ['a'], waitS: 301 }],
    ['run_test', { tests: ['a'], device: 'emulator-5554; reboot' }],
    ['run_test', { tests: ['a'], install: 'no' }],
    ['run_suite', { suite: 'smoke/../x' }],
    ['get_run', { runId: '../../etc' }],
    ['stop_run', {}],
  ] as const) {
    const result = await w.client.callTool({ name, arguments: args });
    assert.equal(result.isError, true, `${name} ${JSON.stringify(args)}`);
    assert.match(text(result), /^Input validation error/, `${name} ${JSON.stringify(args)}`);
  }
  assert.equal(w.acquired, 0, 'nothing ran');
  const missing = await w.client.callTool({ name: 'get_run', arguments: { runId: '20261214-093000-a1b2c3' } });
  assert.match(text(missing), /no run 20261214-093000-a1b2c3 on this server/);
  const none = await w.client.callTool({ name: 'get_run', arguments: {} });
  assert.match(text(none), /no run has been started/);
});

test('a spec problem is a finished run with exit code 2 and the problem, not a tool error', async (t) => {
  const w = await world(t, { '.appolo/tests/a.yaml': TEST_YAML('A') });
  const status = await call(w, 'run_test', { tests: ['nope'], waitS: 30 });
  assert.equal(status.outcome, 'error');
  assert.equal(status.exitCode, 2);
  assert.equal(status.problems[0]!.kind, 'spec');
  assert.match(status.problems[0]!.message, /test not found: nope/);
  assert.equal(w.acquired, 0);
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
    '.appolo/tests/a.yaml': TEST_YAML('A'),
    '.appolo/tests/b.yaml': TEST_YAML('B'),
    '.appolo/env/dev.yaml': `app:\n  ios: ${SHOP_APP}\napp_file:\n  ios: ../../build/Shop.app\n`,
    'build/Shop.app/Info.plist': 'plist',
  }, { runs: { createPool: () => pool } });

  const first = await call(w, 'run_test', { tests: ['a.yaml', 'b.yaml'], waitS: 30 });
  assert.equal(first.outcome, 'passed', JSON.stringify(first));
  assert.deepEqual(installs, [{ path: path.join(w.root, 'build', 'Shop.app'), expectedAppId: SHOP_APP, signal: true }], 'once for both tests');
  assert.ok(first.log.includes('installed com.example.shop 2.4.0 on Sim 1 (sim-1)'), first.log.join('\n'));

  const second = await call(w, 'run_test', { tests: ['a.yaml'], install: false, waitS: 30 });
  assert.equal(second.outcome, 'passed', JSON.stringify(second));
  assert.equal(installs.length, 1, 'install: false installs nothing');
  assert.ok(!second.log.some((l) => l.startsWith('installed ')), second.log.join('\n'));
});
