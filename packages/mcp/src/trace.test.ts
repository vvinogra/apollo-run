// inspect_trace through an in-process MCP client: real runs (runFromOptions over a fake device and
// scripted fake models) for finished, failing, retried and running tests, and hand-written
// artifacts (shaped as the runner's sink writes them) for partial files, the CLI's run, verdict
// sources, secrets, remembered values, screenshots, hostile paths and the output cap.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FakeApp, SHOP_APP, fakeLlm, reply, type FakeAppSpec, type FakeStep } from '@appolo/agent/testing';
import { runSummaryJson, type ReportRun } from '@appolo/runner';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { secretRedactor } from './redaction.js';
import { defineTool, InflightCalls, MAX_TOOL_IMAGE_BYTES, MAX_TOOL_IMAGES, type AnyTool } from './registry.js';
import type { McpPool, RunStatus } from './runs.js';
import { createServer } from './server.js';
import { BUILTIN_TOOLS } from './tools/index.js';
import { MAX_INLINE_SCREENSHOT_BYTES, MAX_STEPS_LISTED, MAX_TRACE_OUTPUT_BYTES, type TraceResult, type TraceStepDetail } from './trace.js';

// ---- A fake app and scripted planner (as in runs.test.ts) ----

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
const base = { plan: '[→ step]', think: 'The Next button is visible; tap it' };
const tap = (): FakeStep => reply({ ...base, decision: { status: 'act', action: { type: 'tap', target: { description: 'the Next button', index: NEXT } } } });
const done = (): FakeStep => reply({ ...base, decision: { status: 'done', reason: 'done' } });
const failed = (reason: string): FakeStep => reply({ ...base, decision: { status: 'failed', reason } });

const SECRET = 'hunter2-very-secret';
const REMEMBERED = '493817';
const RUN_A = '20261214-093000-a1b2c3';
const RUN_B = '20261214-093001-d4e5f6';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('fixture')]);

interface World {
  root: string;
  dir: string;
  client: Client;
}

interface WorldOptions {
  /** Planner script per test id and attempt (1, 2, ...); default tap, done. */
  script?: (testId: string, attempt: number) => FakeStep[];
  secrets?: string[];
  tools?: readonly AnyTool[];
}

async function world(t: { after(fn: () => Promise<void>): void }, files: Record<string, string> = {}, opts: WorldOptions = {}): Promise<World> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'appolo-mcp-trace-')));
  const root = path.join(dir, 'proj');
  const home = path.join(dir, 'home');
  await mkdir(path.join(root, '.appolo', 'tests'), { recursive: true });
  await mkdir(home, { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), text);
  }
  const shutdown = new AbortController();
  const inflight = new InflightCalls();
  const attempts = new Map<string, number>();
  const pool: McpPool = {
    list: async () => [],
    acquire: async () => new FakeApp(counterApp()),
    release: async () => {},
    releaseAll: async () => {},
  };
  const server = createServer(
    {
      cwd: root,
      home,
      env: {},
      stderr: { write: () => true },
      shutdown: shutdown.signal,
      inflight,
      redact: secretRedactor(opts.secrets ?? []),
    },
    {
      ...(opts.tools ? { tools: opts.tools } : {}),
      runs: {
        createPool: () => pool,
        llm: (_config, meter, test) => {
          const n = (attempts.get(test.id) ?? 0) + 1;
          attempts.set(test.id, n);
          return fakeLlm({ planner: opts.script?.(test.id, n) ?? [tap(), done()] }, { meter }).llm;
        },
        testOptions: { graceMs: 50 },
        userConfigPath: path.join(home, 'config.yaml'),
      },
    },
  );
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'appolo-mcp-trace-test', version: '0.0.0' });
  await client.connect(clientSide);
  t.after(async () => {
    shutdown.abort(new Error('test over'));
    await inflight.settled();
    await client.close();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { root, dir, client };
}

type CallResult = Awaited<ReturnType<Client['callTool']>>;

function text(result: CallResult): string {
  const first = result.content[0];
  assert.ok(first && first.type === 'text', 'first content block is text');
  return first.text;
}

async function inspect(w: World, args: Record<string, unknown>): Promise<{ out: TraceResult; result: CallResult }> {
  const result = await w.client.callTool({ name: 'inspect_trace', arguments: args });
  assert.equal(result.isError, undefined, `inspect_trace failed: ${result.isError ? text(result) : ''}`);
  return { out: result.structuredContent as TraceResult, result };
}

async function refused(w: World, args: Record<string, unknown>, why: RegExp): Promise<string> {
  const result = await w.client.callTool({ name: 'inspect_trace', arguments: args });
  assert.equal(result.isError, true, `expected a tool error for ${JSON.stringify(args)}`);
  assert.match(text(result), why);
  return text(result);
}

async function run(w: World, args: Record<string, unknown>): Promise<RunStatus> {
  const result = await w.client.callTool({ name: 'run_test', arguments: args });
  assert.equal(result.isError, undefined, result.isError ? text(result) : '');
  return result.structuredContent as RunStatus;
}

// ---- Hand-written artifacts, shaped as the runner's sink writes them ----

const source = { file: 'tests/login.yaml', line: 3, flows: [] };
const zero = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
const node = (index: number, role: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  index, role, bounds: { x: 0, y: 200 + index * 150, width: 1080, height: 120 }, enabled: true, children: [], ...extra,
});
const SCREEN = [
  node(0, 'android.widget.FrameLayout', { bounds: { x: 0, y: 0, width: 1080, height: 1920 }, children: [1, 2] }),
  node(1, 'android.widget.Button', { text: 'Sign in', id: 'login' }),
  node(2, 'android.widget.TextView', { text: 'Wrong password' }),
];
const start = (index: number, text: string, kind = 'action'): unknown => ({ type: 'step-start', index, kind, text, source });
const observe = (index: number, screenshot: unknown, hierarchy: unknown[] = SCREEN, cached = false): unknown => ({
  type: 'agent', index, ...(cached ? { source: 'cache' } : {}),
  event: { type: 'observe', observation: { screenshot, hierarchy, foregroundApp: 'com.example', takenAt: 1, screen: { width: 1080, height: 1920 } }, hash: 'h' },
});
const shot = (n: number): { file: string; bytes: number } => ({ file: `screenshot-${String(n).padStart(4, '0')}.png`, bytes: 15 });
const act = (index: number, action: unknown, cached = false): unknown => ({ type: 'agent', index, ...(cached ? { source: 'cache' } : {}), event: { type: 'act', action } });
const plan = (index: number, think: string): unknown => ({
  type: 'agent', index, event: { type: 'plan', decision: { plan: 'p', think, decision: { status: 'act', action: { type: 'tap' } } }, modelId: 'planner-1' },
});
const end = (index: number, text: string, status: string, extra: Record<string, unknown> = {}): unknown => ({
  type: 'step-end',
  step: { index, kind: 'action', text, source, status, message: 'done', usage: zero, meteredCostUsd: 0.01, actionsUsed: 1, durationMs: 1000, ...extra },
});
const resultLine = (testId: string, status: string, message: string, extra: Record<string, unknown> = {}): unknown => ({
  type: 'result',
  result: { testId, status, message, assertions: [], steps: [], usage: zero, meteredCostUsd: 0.03, costByRole: {}, actionsUsed: 2, durationMs: 4000, deviceSettled: true, ...extra },
});
const jsonl = (records: unknown[]): string => records.map((r) => JSON.stringify(r)).join('\n') + '\n';

/** A failing login test: step 0 passes, step 1 fails with the error on screen. */
const LOGIN_EVENTS = [
  start(0, 'Open the login screen'),
  observe(0, shot(1)),
  plan(0, 'The splash is gone; tap Sign in'),
  act(0, { type: 'tap', target: { x: 540, y: 350 } }),
  end(0, 'Open the login screen', 'passed', { meteredCostUsd: 0.01 }),
  start(1, 'Sign in as Ada'),
  observe(1, shot(2)),
  plan(1, 'The screen says Wrong password'),
  act(1, { type: 'tap', target: { x: 540, y: 350 } }),
  end(1, 'Sign in as Ada', 'failed', { message: 'the screen shows Wrong password', meteredCostUsd: 0.02, durationMs: 3000 }),
  resultLine('login', 'failed', 'step 2 (Sign in as Ada): the screen shows Wrong password'),
];

/** Write `files` (relative to the run dir) and, unless `summary` is false, a summary.json listing them. */
async function writeRun(root: string, rel: string, files: Record<string, string | Buffer>, summary: Partial<ReportRun['tests'][number]> | false = {}): Promise<string> {
  const dir = path.join(root, rel);
  for (const [file, data] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), data);
  }
  if (summary !== false) {
    const report: ReportRun = {
      suiteName: 'smoke',
      startedAt: '2026-12-14T09:30:00.000Z',
      durationMs: 5000,
      tests: [{
        testId: 'login', status: 'failed', message: 'step 2 (Sign in as Ada): the screen shows Wrong password', durationMs: 4000, file: 'login.yaml',
        artifacts: Object.keys(files).map((f) => `${rel}/${f}`),
        ...summary,
      }],
    };
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'summary.json'), JSON.stringify(runSummaryJson(report)));
  }
  return dir;
}

// ---- Real runs ----

test('tools/list: inspect_trace is read-only, idempotent and closed-world, with strict input', async (t) => {
  const w = await world(t);
  const { tools } = await w.client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name), BUILTIN_TOOLS.map((tool) => tool.name));
  const tool = tools.find((x) => x.name === 'inspect_trace')!;
  assert.deepEqual(tool.annotations, { title: tool.title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.deepEqual(tool.inputSchema.required, ['runId', 'testId']);
});

test('a finished passing run: verdict, steps, the screen of the last step; includeScreenshot sends it inline', async (t) => {
  const w = await world(t, { '.appolo/tests/a.yaml': 'name: A\nsteps:\n  - Tap Next\n' });
  const status = await run(w, { tests: ['a'], waitS: 30 });
  assert.equal(status.outcome, 'passed');

  const { out, result } = await inspect(w, { runId: status.runId, testId: 'a' });
  assert.equal(result.content.length, 1, 'no image unless asked');
  assert.equal(out.source, 'mcp');
  assert.equal(out.runState, 'done');
  assert.equal(out.artifactsDir, `artifacts/mcp/${status.runId}`);
  assert.deepEqual(
    { id: out.test.id, status: out.test.status, verdict: out.test.verdict, attempts: out.test.attempts, file: out.test.file },
    { id: 'a', status: 'passed', verdict: { source: 'step', cause: null }, attempts: 1, file: '.appolo/tests/a.yaml' },
  );
  assert.equal(out.attempt?.n, 1);
  assert.equal(out.attempt?.status, 'passed');
  assert.equal(out.attempt?.complete, true);
  assert.equal(out.attempt?.events, `artifacts/mcp/${status.runId}/tests/a/events.jsonl`);
  assert.equal(out.steps.length, 1);
  const [s] = out.steps;
  assert.equal(s!.status, 'passed');
  assert.equal(s!.run, 'live');
  assert.deepEqual(s!.verdict, { source: 'step', cause: null });
  assert.equal(s!.actions, 1);
  assert.match(s!.actionsSummary, /^tap \(/);
  assert.equal(s!.failureReason, null);
  assert.equal(s!.modelCalls, 2);
  assert.equal(out.omittedSteps, 0);

  assert.equal(out.step?.index, 0);
  assert.equal(out.step?.why, 'last');
  assert.ok(out.step?.observation?.elements.some((line) => /^\[\d+\] button "Next" id="next" @\(60,600,960,140\)/.test(line)), JSON.stringify(out.step?.observation));
  assert.equal(out.step?.observation?.foregroundApp, SHOP_APP);
  const shotPath = out.step?.screenshot?.path ?? '';
  assert.match(shotPath, new RegExp(`^artifacts/mcp/${status.runId}/tests/a/screenshot-\\d{4}\\.png$`));
  assert.equal(out.step?.screenshot?.inline, false);
  assert.match(out.next, /includeScreenshot/);

  const withShot = await inspect(w, { runId: status.runId, testId: 'a', includeScreenshot: true });
  assert.equal(withShot.out.step?.screenshot?.inline, true);
  const image = withShot.result.content[1];
  assert.ok(image && image.type === 'image', 'the screenshot follows the JSON as an image block');
  assert.equal(image.mimeType, 'image/png');
  assert.deepEqual(Buffer.from(image.data, 'base64'), await readFile(path.join(w.root, shotPath)));
  assert.equal(withShot.out.step?.screenshot?.bytes, (await readFile(path.join(w.root, shotPath))).length);
});

test('a failing run: the first step that did not pass is shown; step picks another; an unknown step is an error', async (t) => {
  const w = await world(
    t,
    { '.appolo/tests/b.yaml': 'name: B\nsteps:\n  - Tap Next\n  - Tap Next again\n' },
    { script: () => [tap(), done(), failed('error banner shown')] },
  );
  const status = await run(w, { tests: ['b'], waitS: 30 });
  assert.equal(status.outcome, 'failed');

  const { out } = await inspect(w, { runId: status.runId, testId: 'b' });
  assert.equal(out.test.status, 'failed');
  assert.equal(out.test.verdict?.source, 'step');
  assert.match(out.test.message ?? '', /error banner shown/);
  assert.deepEqual(out.steps.map((s) => [s.index, s.status]), [[0, 'passed'], [1, 'failed']]);
  assert.match(out.steps[1]!.failureReason ?? '', /error banner shown/);
  assert.equal(out.steps[1]!.verdict?.source, 'step');
  assert.equal(out.step?.index, 1);
  assert.equal(out.step?.why, 'not-passed');
  assert.match(out.step?.reasoning ?? '', /Next button is visible/);
  assert.ok(out.step?.observation, 'the screen the failing step saw');
  assert.match(out.next, /Pass step \(0-1\)/);

  const first = await inspect(w, { runId: status.runId, testId: 'b', step: 0 });
  assert.equal(first.out.step?.index, 0);
  assert.equal(first.out.step?.why, 'requested');
  assert.deepEqual(first.out.step?.actions.map((a) => a.cached), [false]);
  await refused(w, { runId: status.runId, testId: 'b', step: 7 }, /has no step 7; its steps: 0-1/);
  await refused(w, { runId: status.runId, testId: 'nope' }, /has no test "nope"; its tests: "b"/);
});

test('a retried test: the last attempt by default, attempt picks an earlier one', async (t) => {
  const w = await world(
    t,
    { '.appolo/tests/c.yaml': 'name: C\nsteps:\n  - Tap Next\n' },
    { script: (_id, n) => (n === 1 ? [failed('first try failed')] : [tap(), done()]) },
  );
  const status = await run(w, { tests: ['c'], retries: 1, waitS: 30 });
  assert.equal(status.tests[0]?.status, 'flaky');

  const last = (await inspect(w, { runId: status.runId, testId: 'c' })).out;
  assert.equal(last.test.status, 'flaky');
  assert.equal(last.test.attempts, 2);
  assert.equal(last.attempt?.n, 2);
  assert.equal(last.attempt?.status, 'passed');
  assert.equal(last.attempt?.events, `artifacts/mcp/${status.runId}/attempts/2/c/events.jsonl`);
  assert.match(last.next, /Pass attempt \(1-2\)/);

  const first = (await inspect(w, { runId: status.runId, testId: 'c', attempt: 1 })).out;
  assert.equal(first.attempt?.n, 1);
  assert.equal(first.attempt?.status, 'failed');
  assert.equal(first.attempt?.verdict?.source, 'step');
  assert.equal(first.step?.why, 'not-passed');
  assert.match(first.step?.message ?? '', /first try failed/);
  await refused(w, { runId: status.runId, testId: 'c', attempt: 3 }, /has no attempt 3; its attempts: 1, 2/);
});

test('a running run: the partial trace so far, marked running', async (t) => {
  const w = await world(t, { '.appolo/tests/a.yaml': 'name: A\nsteps:\n  - Tap Next\n' }, { script: () => [tap(), 'hang'] });
  const started = await run(w, { tests: ['a'] });
  const deadline = Date.now() + 5_000;
  let out: TraceResult | undefined;
  while (!out?.step?.actions.length) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for the first action: ${JSON.stringify(out)}`);
    const result = await w.client.callTool({ name: 'inspect_trace', arguments: { runId: started.runId, testId: 'a' } });
    if (!result.isError) out = result.structuredContent as TraceResult;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(out.runState, 'running');
  assert.equal(out.test.status, 'running');
  assert.equal(out.test.verdict, null);
  assert.equal(out.attempt?.complete, false);
  assert.equal(out.attempt?.status, null);
  assert.equal(out.steps[0]?.status, 'unfinished');
  assert.equal(out.steps[0]?.verdict, null);
  assert.equal(out.step?.why, 'not-passed');
  assert.match(out.next, /still running, so this trace is partial/);
  await refused(w, { runId: started.runId, testId: 'zzz' }, /still running and test "zzz" has no trace yet/);
  await w.client.callTool({ name: 'stop_run', arguments: { runId: started.runId, waitS: 30 } });
  assert.equal((await inspect(w, { runId: started.runId, testId: 'a' })).out.runState, 'done');
});

// ---- Hand-written artifacts ----

test('no summary.json yet: complete lines only (a cut last line is ignored), bad lines counted', async (t) => {
  const w = await world(t);
  const partial = jsonl(LOGIN_EVENTS.slice(0, 7)) + '{not json\n' + JSON.stringify(LOGIN_EVENTS[7]).slice(0, 25);
  await writeRun(w.root, `artifacts/mcp/${RUN_A}`, { 'tests/login/events.jsonl': partial }, false);
  const { out } = await inspect(w, { runId: RUN_A, testId: 'login' });
  assert.equal(out.runState, 'unfinished');
  assert.equal(out.test.status, 'unfinished');
  assert.equal(out.test.attempts, 1);
  assert.deepEqual(out.steps.map((s) => [s.index, s.status]), [[0, 'passed'], [1, 'unfinished']]);
  assert.equal(out.attempt?.badLines, 1, 'the broken middle line counts; the cut last one does not');
  assert.equal(out.attempt?.complete, false);
  assert.equal(out.attempt?.truncated, false);
  assert.equal(out.step?.index, 1);
  assert.equal(out.step?.screenshot?.path, `artifacts/mcp/${RUN_A}/tests/login/screenshot-0002.png`);

  // A retry's attempt dir is found without a summary too.
  await writeRun(w.root, `artifacts/mcp/${RUN_A}`, { 'attempts/2/login/events.jsonl': jsonl(LOGIN_EVENTS.slice(0, 3)) }, false);
  const retry = (await inspect(w, { runId: RUN_A, testId: 'login' })).out;
  assert.equal(retry.test.attempts, 2);
  assert.equal(retry.attempt?.n, 2);
  await refused(w, { runId: RUN_A, testId: 'logout' }, /has no summary\.json and no trace for test "logout"/);
});

test('a test that did not start: its verdict, no attempt and no steps', async (t) => {
  const w = await world(t);
  const dir = path.join(w.root, 'artifacts', 'mcp', RUN_A);
  await mkdir(dir, { recursive: true });
  const report: ReportRun = { suiteName: 'smoke', startedAt: 0, durationMs: 0, tests: [], notStarted: [{ testId: 'logout', notStarted: 'cancelled' }] };
  await writeFile(path.join(dir, 'summary.json'), JSON.stringify(runSummaryJson(report)));
  const { out } = await inspect(w, { runId: RUN_A, testId: 'logout' });
  assert.equal(out.test.status, 'skipped');
  assert.deepEqual(out.test.verdict, { source: 'budget', cause: 'not started: run cancelled' });
  assert.equal(out.test.attempts, 0);
  assert.equal(out.attempt, null);
  assert.deepEqual(out.steps, []);
  assert.equal(out.step, null);
  assert.match(out.next, /did not start, so it has no trace/);
  await refused(w, { runId: RUN_A, testId: 'logout', attempt: 1 }, /has no attempt 1; it has no trace/);
});

test('runId "cli": the last appolo run under artifacts/ in the workspace', async (t) => {
  const w = await world(t);
  await refused(w, { runId: 'cli', testId: 'login' }, /no artifacts\/ directory in this workspace/);
  await writeRun(w.root, 'artifacts', { 'tests/login/events.jsonl': jsonl(LOGIN_EVENTS), 'tests/login/screenshot-0002.png': PNG });
  const { out } = await inspect(w, { runId: 'cli', testId: 'login' });
  assert.equal(out.source, 'cli');
  assert.equal(out.artifactsDir, 'artifacts');
  assert.equal(out.test.status, 'failed');
  assert.equal(out.attempt?.events, 'artifacts/tests/login/events.jsonl');
  assert.equal(out.step?.index, 1);
  assert.equal(out.step?.screenshot?.path, 'artifacts/tests/login/screenshot-0002.png');
  assert.deepEqual(out.step?.observation, {
    foregroundApp: 'com.example',
    screen: { width: 1080, height: 1920 },
    elements: ['[1] Button "Sign in" id="login" @(0,350,1080,120)', '[2] TextView "Wrong password" @(0,500,1080,120)'],
    omittedElements: 0,
  });
});

test('verdict sources, replay cache and cost come from the viewer model; remembered values stay hidden', async (t) => {
  const w = await world(t);
  const events = [
    start(0, 'Open the menu'),
    { type: 'replay', index: 0, status: 'attempt' },
    observe(0, shot(1), SCREEN, true),
    act(0, { type: 'tap', target: { x: 10, y: 20 } }, true),
    { type: 'replay', index: 0, status: 'hit', actions: 1 },
    end(0, 'Open the menu', 'passed', { meteredCostUsd: 0, replay: { status: 'hit', actions: 1 } }),
    start(1, 'remember code: text of id:code', 'remember'),
    end(1, 'remember code: text of id:code', 'passed', { kind: 'remember', message: `remembered code (6 characters) from "id:row-${REMEMBERED}"`, meteredCostUsd: 0 }),
    start(2, '{"visible":"Paired"}', 'assert'),
    end(2, '{"visible":"Paired"}', 'failed', { kind: 'assert', message: 'not visible: Paired', meteredCostUsd: 0 }),
    resultLine('login', 'failed', 'assertion failed: not visible: Paired', { cause: 'assertion', cache: { hits: 1, misses: 0, healQueued: 0 } }),
  ];
  await writeRun(w.root, `artifacts/mcp/${RUN_A}`, { 'tests/login/events.jsonl': jsonl(events) }, {
    message: `assertion failed (remember code: text of id:code): remember code: "id:code" has text "${REMEMBERED}" once, not yet confirmed`,
    cause: 'assertion',
  });
  const { out, result } = await inspect(w, { runId: RUN_A, testId: 'login' });
  assert.deepEqual(out.test.verdict, { source: 'assertion', cause: null });
  assert.deepEqual(out.steps.map((s) => [s.index, s.kind, s.run, s.verdict?.source]), [
    [0, 'action', 'cached', 'replay'],
    [1, 'remember', null, 'step'],
    [2, 'assert', null, 'assertion'],
  ]);
  assert.equal(out.steps[0]!.cachedActions, 1);
  assert.match(out.steps[0]!.actionsSummary, /^\[cached\] tap \(10, 20\)/);
  assert.equal(out.steps[0]!.costUsd, 0);
  assert.equal(out.step?.index, 2);
  assert.equal(out.attempt?.verdict?.source, 'assertion');
  assert.ok(!JSON.stringify(result).includes(REMEMBERED), 'a remembered value never appears');
  assert.match(out.test.message ?? '', /could not remember code: the text read was not confirmed/);
  const remember = await inspect(w, { runId: RUN_A, testId: 'login', step: 1 });
  assert.ok(!JSON.stringify(remember.result).includes(REMEMBERED));
  assert.equal(remember.out.step?.message, 'remembered code (the value is not shown: it may be a secret)');

  const cached = (await inspect(w, { runId: RUN_A, testId: 'login', step: 0 })).out.step;
  assert.deepEqual(cached?.cache, { status: 'hit', actions: 1, reason: null, healQueued: null });
  assert.deepEqual(cached?.actions, [{ text: 'tap (10, 20)', cached: true }]);
});

test('secrets: a value the server knows is masked everywhere in the trace', async (t) => {
  const w = await world(t, {}, { secrets: [SECRET] });
  const screen = [...SCREEN, node(3, 'android.widget.EditText', { text: SECRET, editable: true })];
  const events = [
    start(0, `Type ${SECRET}`),
    observe(0, shot(1), screen),
    plan(0, `I will type ${SECRET} into the field`),
    act(0, { type: 'input_text', text: SECRET }),
    end(0, `Type ${SECRET}`, 'failed', { message: `field still shows ${SECRET}` }),
    resultLine('login', 'failed', `step 1 failed: field still shows ${SECRET}`),
  ];
  await writeRun(w.root, `artifacts/mcp/${RUN_A}`, { 'tests/login/events.jsonl': jsonl(events), 'tests/login/screenshot-0001.png': PNG }, {
    message: `step 1 failed: field still shows ${SECRET}`,
  });
  const { out, result } = await inspect(w, { runId: RUN_A, testId: 'login', includeScreenshot: true });
  const all = JSON.stringify(result);
  assert.ok(!all.includes(SECRET), 'the secret never appears');
  assert.ok(!all.includes(Buffer.from(SECRET).toString('base64')), 'nor its base64 form');
  assert.match(out.step?.message ?? '', /field still shows \*\*\*/);
  assert.ok(out.step?.observation?.elements.some((line) => line.includes('EditText "***"')), JSON.stringify(out.step?.observation));
  assert.equal(out.step?.actions[0]?.text, 'input_text "***"');
});

test('screenshots: inline up to the cap; over it, not a PNG, refused or left out by the run: path and a note only', async (t) => {
  const w = await world(t);
  const big = Buffer.concat([PNG, Buffer.alloc(MAX_INLINE_SCREENSHOT_BYTES + 1 - PNG.length)]);
  const outside = path.join(w.dir, 'outside.png');
  await writeFile(outside, PNG);
  const events = [
    start(0, 'Small'), observe(0, shot(1)), end(0, 'Small', 'passed'),
    start(1, 'Big'), observe(1, shot(2)), end(1, 'Big', 'passed'),
    start(2, 'Not an image'), observe(2, shot(3)), end(2, 'Not an image', 'passed'),
    start(3, 'Symlink'), observe(3, shot(4)), end(3, 'Symlink', 'passed'),
    start(4, 'Secret on screen'), observe(4, { omitted: 'secret', bytes: 15 }), end(4, 'Secret on screen', 'passed'),
    resultLine('login', 'passed', 'ok'),
  ];
  const dir = await writeRun(w.root, `artifacts/mcp/${RUN_A}`, {
    'tests/login/events.jsonl': jsonl(events),
    'tests/login/screenshot-0001.png': PNG,
    'tests/login/screenshot-0002.png': big,
    'tests/login/screenshot-0003.png': 'GIF89a not a png',
  }, { status: 'passed', message: 'ok' });
  await symlink(outside, path.join(dir, 'tests', 'login', 'screenshot-0004.png'));
  const shotOf = async (step: number): Promise<{ shot: TraceStepDetail['screenshot']; blocks: number }> => {
    const { out, result } = await inspect(w, { runId: RUN_A, testId: 'login', step, includeScreenshot: true });
    return { shot: out.step!.screenshot, blocks: result.content.length };
  };

  const small = await shotOf(0);
  assert.equal(small.shot?.inline, true);
  assert.equal(small.shot?.bytes, PNG.length);
  assert.equal(small.blocks, 2);

  const large = await shotOf(1);
  assert.deepEqual(large.shot, {
    path: `artifacts/mcp/${RUN_A}/tests/login/screenshot-0002.png`,
    omitted: false,
    inline: false,
    bytes: MAX_INLINE_SCREENSHOT_BYTES + 1,
    note: `not sent inline: ${MAX_INLINE_SCREENSHOT_BYTES + 1} bytes is over the ${MAX_INLINE_SCREENSHOT_BYTES} byte cap; read the file at path`,
  });
  assert.equal(large.blocks, 1);

  assert.equal((await shotOf(2)).shot?.note, 'not sent inline: not a PNG or JPEG');
  const linked = await shotOf(3);
  assert.equal(linked.shot?.inline, false);
  assert.match(linked.shot?.note ?? '', /refused/);
  assert.equal(linked.blocks, 1);
  assert.deepEqual((await shotOf(4)).shot, { path: null, omitted: true, inline: false, bytes: null, note: 'the run left it out: a secret may have been on screen' });
});

test('invalid ids, traversal and symlinks out of the run are refused', async (t) => {
  const w = await world(t);
  for (const runId of ['../../etc', '20261214-093000-ZZZZZZ', 'artifacts/mcp/x', 'cli/..', '']) {
    await refused(w, { runId, testId: 'login' }, /runId|Invalid|invalid/);
  }
  for (const testId of ['../secret', '/etc/passwd', 'a/./b', 'a//b', '.hidden', 'a\\b', 'x'.repeat(257), 'a\u0000b']) {
    await refused(w, { runId: RUN_A, testId }, /testId|Invalid|invalid/);
  }
  for (const attempt of [0, 12, 1.5]) await refused(w, { runId: RUN_A, testId: 'login', attempt }, /attempt|Invalid|invalid|Too/);
  await refused(w, { runId: RUN_A, testId: 'login', step: -1 }, /step|Invalid|invalid|Too/);
  await refused(w, { runId: RUN_A, testId: 'login', extra: true }, /extra|Unrecognized|unrecognized/);
  await refused(w, { runId: RUN_A, testId: 'login' }, new RegExp(`no run ${RUN_A} in this workspace`));

  // A test dir that is a symlink to a directory outside the run: refused, its content never read.
  const outside = path.join(w.dir, 'outside');
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(outside, 'events.jsonl'), jsonl([start(0, 'OUTSIDE-MARKER'), resultLine('login', 'passed', 'OUTSIDE-MARKER')]));
  const dir = await writeRun(w.root, `artifacts/mcp/${RUN_A}`, {}, { artifacts: [`artifacts/mcp/${RUN_A}/tests/login/events.jsonl`] });
  await mkdir(path.join(dir, 'tests'), { recursive: true });
  await symlink(outside, path.join(dir, 'tests', 'login'));
  const escaped = await refused(w, { runId: RUN_A, testId: 'login' }, /tests\/login\/events\.jsonl cannot be read: it leads outside the run directory \(refused\)/);
  assert.ok(!escaped.includes('OUTSIDE-MARKER'));

  // An events.jsonl that is itself a symlink, even to a file inside the run: refused (O_NOFOLLOW).
  await rm(path.join(dir, 'tests', 'login'));
  await mkdir(path.join(dir, 'tests', 'login'));
  await writeFile(path.join(dir, 'real.jsonl'), jsonl(LOGIN_EVENTS));
  await symlink(path.join(dir, 'real.jsonl'), path.join(dir, 'tests', 'login', 'events.jsonl'));
  await refused(w, { runId: RUN_A, testId: 'login' }, /it is a symlink \(refused\)/);

  // A summary.json that is a symlink out of the run.
  await writeFile(path.join(outside, 'summary.json'), '{}');
  await rm(path.join(dir, 'summary.json'));
  await symlink(path.join(outside, 'summary.json'), path.join(dir, 'summary.json'));
  await refused(w, { runId: RUN_A, testId: 'login' }, /summary\.json cannot be read: it leads outside the run directory \(refused\)/);

  // A run dir that is a symlink: to another run inside the workspace, or to a directory outside it.
  await symlink(dir, path.join(w.root, 'artifacts', 'mcp', RUN_B));
  await refused(w, { runId: RUN_B, testId: 'login' }, /is not a directory \(a symlink is refused\)/);
  await rm(path.join(w.root, 'artifacts', 'mcp', RUN_B));
  await symlink(outside, path.join(w.root, 'artifacts', 'mcp', RUN_B));
  await refused(w, { runId: RUN_B, testId: 'login' }, /leads outside the workspace \(refused\)/);
});

test('output cap: a long trace lists a window of steps around the selected one, the rest counted', async (t) => {
  const w = await world(t);
  const events: unknown[] = [];
  const total = 3_000;
  const failing = 2_500;
  for (let i = 0; i < total; i++) {
    const text = `Step ${i} ${'x'.repeat(300)}`;
    events.push(start(i, text), act(i, { type: 'tap', target: { x: i, y: i } }), end(i, text, i === failing ? 'failed' : 'passed', { message: `${'m'.repeat(600)} ${i}` }));
  }
  events.push(resultLine('login', 'failed', 'step failed'));
  await writeRun(w.root, `artifacts/mcp/${RUN_A}`, { 'tests/login/events.jsonl': jsonl(events) });
  const { out, result } = await inspect(w, { runId: RUN_A, testId: 'login' });
  assert.ok(Buffer.byteLength(text(result)) <= MAX_TRACE_OUTPUT_BYTES, `${Buffer.byteLength(text(result))} bytes`);
  assert.equal(out.step?.index, failing);
  assert.ok(out.steps.length > 10, `${out.steps.length} steps listed`);
  assert.equal(out.steps.length + out.omittedSteps, total);
  const indexes = out.steps.map((s) => s.index);
  assert.ok(indexes.includes(failing), 'the selected step is listed');
  assert.deepEqual(indexes, indexes.map((_, i) => indexes[0]! + i), 'a contiguous window');
  assert.ok(out.steps.every((s) => s.text.length <= 200 && (s.failureReason ?? '').length <= 500));

  // Small steps: as many as fit, never more than MAX_STEPS_LISTED; the window ends at the selected (last) step.
  const small: unknown[] = [];
  for (let i = 0; i < 1_000; i++) small.push(start(i, 's'), end(i, 's', 'passed', { message: '' }));
  await writeRun(w.root, `artifacts/mcp/${RUN_B}`, { 'tests/login/events.jsonl': jsonl(small) }, { status: 'passed', message: 'ok' });
  const many = await inspect(w, { runId: RUN_B, testId: 'login' });
  assert.ok(Buffer.byteLength(text(many.result)) <= MAX_TRACE_OUTPUT_BYTES);
  assert.ok(many.out.steps.length > 100 && many.out.steps.length <= MAX_STEPS_LISTED, `${many.out.steps.length} steps listed`);
  assert.equal(many.out.steps.length + many.out.omittedSteps, 1_000);
  assert.equal(many.out.step?.index, 999);
  assert.equal(many.out.steps.at(-1)?.index, 999);
});

test('registry: ctx.attachImage adds bounded image blocks after the JSON; none when the call fails', async (t) => {
  const png = new Uint8Array(PNG);
  const tool = defineTool({
    name: 'pictures',
    title: 'pictures',
    description: 'attaches images',
    input: z.object({ count: z.number().int(), big: z.boolean().optional(), fail: z.boolean().optional() }),
    output: z.object({ ok: z.boolean() }),
    hints: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run({ count, big, fail }, ctx) {
      for (let i = 0; i < count; i++) ctx.attachImage({ data: png, mimeType: 'image/png' });
      if (big) ctx.attachImage({ data: new Uint8Array(MAX_TOOL_IMAGE_BYTES + 1), mimeType: 'image/png' });
      if (fail) throw new Error('failed after attaching');
      return { ok: true };
    },
  });
  const w = await world(t, {}, { tools: [tool] });
  const two = await w.client.callTool({ name: 'pictures', arguments: { count: 2 } });
  assert.deepEqual(two.content.map((c) => c.type), ['text', 'image', 'image']);
  const image = two.content[1]!;
  assert.ok(image.type === 'image');
  assert.deepEqual(Buffer.from(image.data, 'base64'), PNG);
  const tooMany = await w.client.callTool({ name: 'pictures', arguments: { count: MAX_TOOL_IMAGES + 1 } });
  assert.equal(tooMany.isError, true);
  assert.deepEqual(tooMany.content.map((c) => c.type), ['text']);
  assert.match(text(await w.client.callTool({ name: 'pictures', arguments: { count: 0, big: true } })), /at most 2097152 bytes/);
  const failed = await w.client.callTool({ name: 'pictures', arguments: { count: 1, fail: true } });
  assert.equal(failed.isError, true);
  assert.deepEqual(failed.content.map((c) => c.type), ['text']);
});
