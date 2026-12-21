// inspect_trace through an in-process MCP client: real runs (runFromOptions over a fake device and
// scripted fake models) for finished, failing, retried, running and remembering tests, and
// hand-written artifacts (shaped as the runner's sink writes them, and as the newer runner of
// appolo-ins.5 writes them) for partial files, the CLI's run, verdict sources, secrets, remembered
// values, screenshots, hostile paths and the output cap.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FakeApp, SHOP_APP, fakeLlm, reply, type FakeAppSpec, type FakeStep } from '@apollo-run/agent/testing';
import { runSummaryJson, type ReportRun } from '@apollo-run/runner';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { secretRedactor } from './redaction.js';
import { defineTool, InflightCalls, MAX_TOOL_IMAGE_BYTES, MAX_TOOL_IMAGES, type AnyTool } from './registry.js';
import type { McpPool, RunStatus } from './runs.js';
import { createServer } from './server.js';
import { jpegSaying, PROGRESSIVE_JPEG, png } from './test-support/images.js';
import { BUILTIN_TOOLS } from './tools/index.js';
import {
  MAX_CONCURRENT_TRACES,
  MAX_INLINE_SCREENSHOT_BYTES,
  MAX_MEMORY_VALUES,
  MAX_STEPS_LISTED,
  MAX_TRACE_OUTPUT_BYTES,
  Slots,
  type TraceResult,
  type TraceStepDetail,
} from './trace.js';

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
  /** The fake app each leased device runs; default counterApp. */
  app?: () => FakeAppSpec;
}

async function world(t: { after(fn: () => Promise<void>): void }, files: Record<string, string> = {}, opts: WorldOptions = {}): Promise<World> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'apollo-mcp-trace-')));
  const root = path.join(dir, 'proj');
  const home = path.join(dir, 'home');
  await mkdir(path.join(root, '.apollo', 'tests'), { recursive: true });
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
    acquire: async () => new FakeApp((opts.app ?? counterApp)()),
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
  const client = new Client({ name: 'apollo-mcp-trace-test', version: '0.0.0' });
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
  const result = await w.client.callTool({ name: 'run_tests', arguments: args });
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
  const w = await world(t, { '.apollo/tests/a.yaml': 'name: A\nsteps:\n  - Tap Next\n' });
  const status = await run(w, { tests: ['a'], waitS: 30 });
  assert.equal(status.outcome, 'passed');

  const { out, result } = await inspect(w, { runId: status.runId, testId: 'a' });
  assert.equal(result.content.length, 1, 'no image unless asked');
  assert.equal(out.source, 'mcp');
  assert.equal(out.runState, 'done');
  assert.equal(out.artifactsDir, `artifacts/mcp/${status.runId}`);
  assert.deepEqual(
    { id: out.test.id, status: out.test.status, verdict: out.test.verdict, attempts: out.test.attempts, file: out.test.file },
    { id: 'a', status: 'passed', verdict: { source: 'step', cause: null }, attempts: 1, file: '.apollo/tests/a.yaml' },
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
    { '.apollo/tests/b.yaml': 'name: B\nsteps:\n  - Tap Next\n  - Tap Next again\n' },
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

test('a retried test: the reported (here the last) attempt by default, attempt picks an earlier one', async (t) => {
  const w = await world(
    t,
    { '.apollo/tests/c.yaml': 'name: C\nsteps:\n  - Tap Next\n' },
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
  const w = await world(t, { '.apollo/tests/a.yaml': 'name: A\nsteps:\n  - Tap Next\n' }, { script: () => [tap(), 'hang'] });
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

test('a test skipped for the platform: decided by the platform filter, its reason as the message, no trace', async (t) => {
  const w = await world(t);
  const dir = path.join(w.root, 'artifacts', 'mcp', RUN_A);
  await mkdir(dir, { recursive: true });
  const reason = 'test runs on ios only; the device is android';
  const report: ReportRun = { suiteName: 'smoke', startedAt: 0, durationMs: 0, tests: [], skipped: [{ testId: 'face-id', reason, file: 'face-id.yaml' }] };
  await writeFile(path.join(dir, 'summary.json'), JSON.stringify(runSummaryJson(report)));
  const { out } = await inspect(w, { runId: RUN_A, testId: 'face-id' });
  assert.deepEqual([out.test.status, out.test.type, out.test.message], ['skipped', 'platform', reason]);
  assert.deepEqual(out.test.verdict, { source: 'platform', cause: null });
  assert.equal(out.attempt, null);
  assert.deepEqual(out.steps, []);
  assert.match(out.next, /The test was skipped for its platform \(its message says why\), so it has no trace\./);
});

test('runId "cli": the last apollo-run run under artifacts/ in the workspace', async (t) => {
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
  // The element list masked the secret, so the screen shows it: the screenshot is not sent.
  assert.deepEqual(result.content.map((c) => c.type), ['text']);
  assert.equal(out.step?.screenshot?.inline, false);
  assert.equal(out.step?.screenshot?.path, `artifacts/mcp/${RUN_A}/tests/login/screenshot-0001.png`);
  assert.match(out.step?.screenshot?.note ?? '', /^not sent inline: this step's records hold a secret or remembered value/);
});

test('secrets are masked before any text is cut: a secret straddling a length limit leaves no prefix', async (t) => {
  const w = await world(t, {}, { secrets: [SECRET] });
  // The limits texts are cut at on the way: the model's (action 120, reason 300), the element
  // list's field (80), the trace's own (200, 300, 500, 1000, 2000).
  const limits = [80, 120, 200, 300, 500, 1_000, 2_000];
  const at = (offset: number): string => `${'x'.repeat(offset)}${SECRET}${'y'.repeat(40)}`;
  const events: unknown[] = [];
  const offsets: number[] = [];
  for (const limit of limits) for (const back of [12, 6, 2]) offsets.push(limit - back);
  offsets.forEach((offset, i) => {
    const text = at(offset);
    events.push(
      start(i, text),
      observe(i, shot(i + 1), [...SCREEN, node(3, 'android.widget.EditText', { text, label: text, editable: true })]),
      plan(i, `${text} (planned)`),
      act(i, { type: 'input_text', text }),
      { type: 'agent', index: i, event: { type: 'verify', verdict: 'fail', reason: text, evidence: text, modelId: 'verifier-1' } },
      { type: 'assertion', assertion: { index: i, status: 'failed', text, message: text } },
      end(i, text, 'failed', { message: text }),
    );
  });
  events.push(resultLine('login', 'failed', at(1_990)));
  await writeRun(w.root, `artifacts/mcp/${RUN_A}`, { 'tests/login/events.jsonl': jsonl(events) }, { message: at(1_990) });
  const prefix = SECRET.slice(0, 4);
  for (let i = 0; i < offsets.length; i++) {
    const { out, result } = await inspect(w, { runId: RUN_A, testId: 'login', step: i });
    const all = JSON.stringify(result);
    assert.ok(!all.includes(prefix), `step ${i} (secret at ${offsets[i]}): no part of the secret: ${all.slice(Math.max(0, all.indexOf(prefix) - 40), all.indexOf(prefix) + 40)}`);
    assert.ok(all.includes('***'), 'masked, not dropped');
    assert.ok(out.step?.observation?.elements.length, 'the element list is there');
  }
});

test('screenshots: inline up to the cap, with the image\'s pixel size and its scale to the recorded screen; over it, not a PNG, refused or left out by the run: path and a note only', async (t) => {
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
    start(5, 'A real PNG'), observe(5, shot(5)), end(5, 'A real PNG', 'passed'),
    start(6, 'A real JPEG'), observe(6, shot(6)), end(6, 'A real JPEG', 'passed'),
    resultLine('login', 'passed', 'ok'),
  ];
  // The recorded screen is 1080 x 1920: a PNG at half its size and a JPEG at a third.
  const halfPng = Buffer.from(png(540, 960));
  const thirdJpeg = Buffer.from(jpegSaying(PROGRESSIVE_JPEG, 360, 640));
  const dir = await writeRun(w.root, `artifacts/mcp/${RUN_A}`, {
    'tests/login/events.jsonl': jsonl(events),
    'tests/login/screenshot-0001.png': PNG,
    'tests/login/screenshot-0002.png': big,
    'tests/login/screenshot-0003.png': 'GIF89a not a png',
    'tests/login/screenshot-0005.png': halfPng,
    'tests/login/screenshot-0006.png': thirdJpeg,
  }, { status: 'passed', message: 'ok' });
  await symlink(outside, path.join(dir, 'tests', 'login', 'screenshot-0004.png'));
  const shotOf = async (step: number): Promise<{ shot: TraceStepDetail['screenshot']; blocks: number }> => {
    const { out, result } = await inspect(w, { runId: RUN_A, testId: 'login', step, includeScreenshot: true });
    return { shot: out.step!.screenshot, blocks: result.content.length };
  };

  // A file with a PNG signature and no header to read: sent, without a size or a scale.
  const small = await shotOf(0);
  assert.equal(small.shot?.inline, true);
  assert.equal(small.shot?.bytes, PNG.length);
  assert.deepEqual([small.shot?.width, small.shot?.height, small.shot?.scale], [null, null, null]);
  assert.equal(small.blocks, 2);

  const real = await shotOf(5);
  assert.deepEqual(real.shot, {
    path: `artifacts/mcp/${RUN_A}/tests/login/screenshot-0005.png`,
    omitted: false,
    inline: true,
    bytes: halfPng.length,
    width: 540,
    height: 960,
    scale: 2,
    note: null,
  });
  assert.equal(real.blocks, 2);
  const jpeg = await shotOf(6);
  assert.deepEqual([jpeg.shot?.inline, jpeg.shot?.width, jpeg.shot?.height, jpeg.shot?.scale], [true, 360, 640, 3]);

  const large = await shotOf(1);
  assert.deepEqual(large.shot, {
    path: `artifacts/mcp/${RUN_A}/tests/login/screenshot-0002.png`,
    omitted: false,
    inline: false,
    bytes: MAX_INLINE_SCREENSHOT_BYTES + 1,
    width: null,
    height: null,
    scale: null,
    note: `not sent inline: ${MAX_INLINE_SCREENSHOT_BYTES + 1} bytes is over the ${MAX_INLINE_SCREENSHOT_BYTES} byte cap; read the file at path`,
  });
  assert.equal(large.blocks, 1);

  assert.equal((await shotOf(2)).shot?.note, 'not sent inline: not a PNG or JPEG');
  const linked = await shotOf(3);
  assert.equal(linked.shot?.inline, false);
  assert.match(linked.shot?.note ?? '', /refused/);
  assert.equal(linked.blocks, 1);
  assert.deepEqual((await shotOf(4)).shot, {
    path: null,
    omitted: true,
    inline: false,
    bytes: null,
    width: null,
    height: null,
    scale: null,
    note: 'the run left it out: a secret or remembered value may have been on screen',
  });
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

test('registry: images are not sent when redaction masked a value in the result (fail closed)', async (t) => {
  const tool = defineTool({
    name: 'leaky',
    title: 'leaky',
    description: 'returns a text and attaches an image',
    input: z.object({ secret: z.boolean() }),
    output: z.object({ text: z.string() }),
    hints: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run({ secret }, ctx) {
      ctx.attachImage({ data: new Uint8Array(PNG), mimeType: 'image/png' });
      return { text: secret ? `the field shows ${SECRET}` : 'the field is empty' };
    },
  });
  const w = await world(t, {}, { tools: [tool], secrets: [SECRET] });
  const clean = await w.client.callTool({ name: 'leaky', arguments: { secret: false } });
  assert.deepEqual(clean.content.map((c) => c.type), ['text', 'image']);
  const masked = await w.client.callTool({ name: 'leaky', arguments: { secret: true } });
  assert.equal(masked.isError, undefined);
  assert.deepEqual(masked.content.map((c) => c.type), ['text'], 'the secret masked in the text may be on the image');
  assert.equal((masked.structuredContent as { text: string }).text, 'the field shows ***');
});

test('remembered values: read back from the screen the remember step read, masked in every later step, screenshots withheld', async (t) => {
  const w = await world(t);
  const pairing = [...SCREEN, node(3, 'android.widget.TextView', { id: 'pair_code', text: REMEMBERED })];
  const typed = [...SCREEN, node(3, 'android.widget.EditText', { id: 'code_field', text: REMEMBERED, editable: true })];
  const typeText = 'Type ${memory.code} into the code field';
  const failure = `the field shows ${REMEMBERED} but Pair stays disabled`;
  const events = [
    start(0, 'Open the pairing screen'),
    observe(0, shot(1), pairing),
    plan(0, `The pairing code ${REMEMBERED} is shown`),
    end(0, 'Open the pairing screen', 'passed'),
    start(1, 'remember code: text of id:pair_code', 'remember'),
    end(1, 'remember code: text of id:pair_code', 'passed', { kind: 'remember', message: 'remembered code (6 characters) from "id:pair_code"', meteredCostUsd: 0 }),
    start(2, typeText),
    observe(2, shot(2), typed),
    plan(2, `Typing ${REMEMBERED} into the code field`),
    act(2, { type: 'input_text', text: REMEMBERED }),
    end(2, typeText, 'failed', { message: failure }),
    resultLine('login', 'failed', `step 3 (${typeText}): ${failure}`),
  ];
  await writeRun(w.root, `artifacts/mcp/${RUN_A}`, {
    'tests/login/events.jsonl': jsonl(events),
    'tests/login/screenshot-0001.png': PNG,
    'tests/login/screenshot-0002.png': PNG,
  }, { message: `step 3 (${typeText}): ${failure}` });

  const { out, result } = await inspect(w, { runId: RUN_A, testId: 'login', includeScreenshot: true });
  assert.ok(!JSON.stringify(result).includes(REMEMBERED), JSON.stringify(result));
  assert.equal(out.step?.index, 2);
  assert.equal(out.step?.text, typeText);
  assert.deepEqual(out.step?.actions, [{ text: 'input_text "${memory.code}"', cached: false }]);
  assert.equal(out.step?.reasoning, 'Typing ${memory.code} into the code field');
  assert.equal(out.step?.message, 'the field shows ${memory.code} but Pair stays disabled');
  assert.ok(out.step?.observation?.elements.some((line) => line.includes('EditText "${memory.code}"')), JSON.stringify(out.step?.observation));
  assert.match(out.test.message ?? '', /field shows \$\{memory\.code\} but/);
  assert.match(out.attempt?.message ?? '', /field shows \$\{memory\.code\} but/);
  assert.deepEqual(result.content.map((c) => c.type), ['text'], 'the typed value is on screen: no image');
  assert.equal(out.step?.screenshot?.inline, false);
  assert.match(out.step?.screenshot?.note ?? '', /^not sent inline: this step's records hold a secret or remembered value/);
  assert.deepEqual(out.unmaskedMemory, []);

  // The screen the value was read from: masked, and its screenshot withheld too.
  const first = await inspect(w, { runId: RUN_A, testId: 'login', step: 0, includeScreenshot: true });
  assert.ok(!JSON.stringify(first.result).includes(REMEMBERED));
  assert.ok(first.out.step?.observation?.elements.some((line) => line.includes('TextView "${memory.code}" id="pair_code"')), JSON.stringify(first.out.step?.observation));
  assert.deepEqual(first.result.content.map((c) => c.type), ['text']);
  const remember = await inspect(w, { runId: RUN_A, testId: 'login', step: 1 });
  assert.equal(remember.out.step?.message, 'remembered code (the value is not shown: it may be a secret)');
});

test('remembered values: taken from a later selector that fills them in; later screenshots on the device that used it withheld', async (t) => {
  const w = await world(t);
  const typeText = 'Type ${memory.code} on bob';
  const events = [
    // No screen was recorded before or after this read on alice: its value cannot be read back.
    { ...(start(0, 'remember code: text of id:pair_code', 'remember') as object), device: 'alice' },
    end(0, 'remember code: text of id:pair_code', 'passed', { kind: 'remember', device: 'alice', message: 'remembered code (6 characters) from "id:pair_code"', meteredCostUsd: 0 }),
    { ...(start(1, typeText) as object), device: 'bob' },
    plan(1, `Typing ${REMEMBERED}`),
    act(1, { type: 'input_text', text: REMEMBERED }),
    end(1, typeText, 'passed', { device: 'bob' }),
    // A later remember step whose selector holds ${memory.code}: its message quotes it filled in.
    { ...(start(2, 'remember echo: text of id:row-${memory.code}', 'remember') as object), device: 'bob' },
    end(2, 'remember echo: text of id:row-${memory.code}', 'failed', {
      kind: 'remember', device: 'bob', message: `remember echo: "id:row-${REMEMBERED}" is not visible`, meteredCostUsd: 0,
    }),
    { ...(start(3, 'Tap Pair') as object), device: 'bob' },
    observe(3, shot(1)),
    end(3, 'Tap Pair', 'passed', { device: 'bob' }),
    resultLine('login', 'failed', 'remember echo failed'),
  ];
  await writeRun(w.root, `artifacts/mcp/${RUN_A}`, { 'tests/login/events.jsonl': jsonl(events), 'tests/login/screenshot-0001.png': PNG });
  for (const step of [0, 1, 2, 3]) {
    const { result } = await inspect(w, { runId: RUN_A, testId: 'login', step });
    assert.ok(!JSON.stringify(result).includes(REMEMBERED), `step ${step}: ${JSON.stringify(result)}`);
  }
  const typed = (await inspect(w, { runId: RUN_A, testId: 'login', step: 1 })).out;
  assert.deepEqual(typed.step?.actions, [{ text: 'input_text "${memory.code}"', cached: false }]);
  assert.deepEqual(typed.unmaskedMemory, [], 'found: step 2 quotes it filled in, step 1 typed it');
  // Step 3's own records hold no value, but step 1 on bob used it before.
  const { out, result } = await inspect(w, { runId: RUN_A, testId: 'login', step: 3, includeScreenshot: true });
  assert.deepEqual(result.content.map((c) => c.type), ['text']);
  assert.equal(out.step?.screenshot?.inline, false);
  assert.match(out.step?.screenshot?.note ?? '', /^not sent inline: step 1 on this device held a secret or remembered value/);
});

test('runId "cli" while a newer apollo-run run writes artifacts/: the older summary is ignored and only the new attempts shown', async (t) => {
  const w = await world(t);
  const dir = await writeRun(w.root, 'artifacts', {
    'tests/login/events.jsonl': jsonl(LOGIN_EVENTS),
    'attempts/2/login/events.jsonl': jsonl(LOGIN_EVENTS),
  });
  const ago = (s: number): Date => new Date(Date.now() - s * 1000);
  const first = path.join(dir, 'tests', 'login', 'events.jsonl');
  const retry = path.join(dir, 'attempts', '2', 'login', 'events.jsonl');
  await utimes(first, ago(120), ago(120));
  await utimes(retry, ago(110), ago(110));
  await utimes(path.join(dir, 'summary.json'), ago(100), ago(100));

  const before = (await inspect(w, { runId: 'cli', testId: 'login' })).out;
  assert.equal(before.runState, 'done');
  assert.equal(before.test.status, 'failed');
  assert.equal(before.attempt?.n, 2);

  // The new run starts the test again: its events.jsonl is rewritten, newer than summary.json.
  await writeFile(first, jsonl(LOGIN_EVENTS.slice(0, 7)));
  const { out } = await inspect(w, { runId: 'cli', testId: 'login' });
  assert.equal(out.runState, 'unfinished');
  assert.equal(out.test.status, 'unfinished');
  assert.equal(out.test.verdict, null);
  assert.equal(out.test.message, null);
  assert.equal(out.test.attempts, 1, 'attempts/2 is the older run\'s');
  assert.equal(out.attempt?.n, 1);
  assert.equal(out.attempt?.complete, false);
  assert.deepEqual(out.steps.map((s) => [s.index, s.status]), [[0, 'passed'], [1, 'unfinished']]);
  assert.match(out.next, /summary\.json does not match this test's events written after it/);
  await refused(w, { runId: 'cli', testId: 'login', attempt: 2 }, /has no attempt 2; its attempts: 1/);

  // A test the older summary does not list, already started by the new run.
  await writeRun(w.root, 'artifacts', { 'tests/signup/events.jsonl': jsonl(LOGIN_EVENTS.slice(0, 3)) }, false);
  const signup = (await inspect(w, { runId: 'cli', testId: 'signup' })).out;
  assert.equal(signup.runState, 'unfinished');
  assert.equal(signup.attempt?.n, 1);
  await refused(w, { runId: 'cli', testId: 'nope' }, /has no test "nope"/);

  // Same time as summary.json (a coarse clock) and no result line: the new run's too.
  const tick = ago(100);
  await utimes(first, tick, tick);
  await utimes(path.join(dir, 'summary.json'), tick, tick);
  const same = (await inspect(w, { runId: 'cli', testId: 'login', attempt: 1 })).out;
  assert.equal(same.runState, 'unfinished');
  assert.equal(same.test.attempts, 1);
  assert.equal(same.attempt?.complete, false);
  // Older than summary.json without a result line: the summary's own attempt (its sink stopped early).
  await utimes(first, ago(130), ago(130));
  const own = (await inspect(w, { runId: 'cli', testId: 'login', attempt: 1 })).out;
  assert.equal(own.runState, 'done');
  assert.equal(own.test.attempts, 2);
  assert.equal(own.attempt?.complete, false);
});

test('runId "cli" while apollo-run run is still writing summary.json (state running): finished tests keep their verdict, the others are running, and a run that stopped writing is unfinished', async (t) => {
  const w = await world(t);
  const dir = path.join(w.root, 'artifacts');
  const ago = (s: number): Date => new Date(Date.now() - s * 1000);
  const login = path.join(dir, 'tests', 'login', 'events.jsonl');
  const signup = path.join(dir, 'tests', 'signup', 'events.jsonl');
  // What apollo-run run leaves mid-run: login finished, signup running (step 1 under way), cart not started.
  await mkdir(path.dirname(login), { recursive: true });
  await mkdir(path.dirname(signup), { recursive: true });
  await writeFile(login, jsonl(LOGIN_EVENTS));
  const live: ReportRun = {
    suiteName: 'smoke',
    startedAt: '2026-12-14T09:30:00.000Z',
    durationMs: 5000,
    state: 'running',
    tests: [{
      testId: 'login', status: 'failed', message: 'step 2 (Sign in as Ada): the screen shows Wrong password', durationMs: 4000, file: 'login.yaml',
      artifacts: ['artifacts/tests/login/events.jsonl'],
    }],
    notFinished: [{ testId: 'signup', running: true, file: 'signup.yaml' }, { testId: 'cart', running: false, file: 'cart.yaml' }],
  };
  await writeFile(path.join(dir, 'summary.json'), JSON.stringify(runSummaryJson(live)));
  await writeFile(signup, jsonl(LOGIN_EVENTS.slice(0, 7)));
  await utimes(login, ago(60), ago(60));
  await utimes(path.join(dir, 'summary.json'), ago(30), ago(30));

  const finished = (await inspect(w, { runId: 'cli', testId: 'login' })).out;
  assert.equal(finished.runState, 'running');
  assert.equal(finished.test.status, 'failed');
  assert.match(finished.test.message ?? '', /Wrong password/);
  assert.equal(finished.attempt?.n, 1);
  assert.equal(finished.attempt?.complete, true);
  assert.doesNotMatch(finished.next, /does not match this test's events/, 'the summary is the running run\'s own, not an earlier one');
  assert.match(finished.next, /still running/);
  assert.doesNotMatch(finished.next, /get_run/, 'an apollo-run run is not a run of this server');

  const running = (await inspect(w, { runId: 'cli', testId: 'signup' })).out;
  assert.equal(running.runState, 'running');
  assert.equal(running.test.status, 'running', 'a test without a result yet is running, not skipped');
  assert.equal(running.test.verdict, null);
  assert.equal(running.test.message, null);
  assert.equal(running.test.file, 'signup.yaml');
  assert.equal(running.attempt?.n, 1);
  assert.equal(running.attempt?.complete, false);
  assert.deepEqual(running.steps.map((s) => [s.index, s.status]), [[0, 'passed'], [1, 'unfinished']]);
  assert.match(running.next, /still running/);
  await refused(w, { runId: 'cli', testId: 'cart' }, /still running and test "cart" has no trace yet/);
  await refused(w, { runId: 'cli', testId: 'nope' }, /has no test "nope"/);

  // The run was killed: its summary.json still says running, and nothing has changed for longer than the viewer waits.
  const stale = ago(11 * 60);
  for (const p of [login, signup, path.join(dir, 'summary.json'), path.dirname(login), path.dirname(signup), path.join(dir, 'tests'), dir]) await utimes(p, stale, stale);
  const killed = (await inspect(w, { runId: 'cli', testId: 'signup' })).out;
  assert.equal(killed.runState, 'unfinished');
  assert.equal(killed.test.status, 'unfinished');
  assert.match(killed.next, /never finished/);
  assert.doesNotMatch(killed.next, /still running/);
  const killedLogin = (await inspect(w, { runId: 'cli', testId: 'login' })).out;
  assert.equal(killedLogin.runState, 'unfinished');
  assert.equal(killedLogin.test.status, 'failed');

  // A summary.json from before the state field (an older apollo-run): a finished run.
  const old = JSON.parse(JSON.stringify(runSummaryJson({ ...live, state: 'done', notFinished: [] }))) as Record<string, unknown>;
  delete old.state;
  await writeFile(path.join(dir, 'summary.json'), JSON.stringify(old));
  const done = (await inspect(w, { runId: 'cli', testId: 'login' })).out;
  assert.equal(done.runState, 'done');
  assert.equal(done.test.status, 'failed');
});

test('the default attempt is the one the summary reports, as the viewer picks it, not always the last', async (t) => {
  const w = await world(t);
  // A retry that ended in an error (the run was cancelled): runSuite keeps the failed attempt before it.
  const cancelled = [start(0, 'Open the login screen'), resultLine('login', 'error', 'cancelled', { reason: 'cancelled' })];
  await writeRun(w.root, `artifacts/mcp/${RUN_A}`, {
    'tests/login/events.jsonl': jsonl(LOGIN_EVENTS),
    'attempts/2/login/events.jsonl': jsonl(cancelled),
  });
  const { out } = await inspect(w, { runId: RUN_A, testId: 'login' });
  assert.equal(out.test.status, 'failed');
  assert.equal(out.test.attempts, 2);
  assert.equal(out.attempt?.n, 1);
  assert.equal(out.attempt?.status, 'failed');
  assert.equal(out.step?.index, 1);
  assert.match(out.next, /Pass attempt \(1-2\)/);
  const last = (await inspect(w, { runId: RUN_A, testId: 'login', attempt: 2 })).out;
  assert.equal(last.attempt?.n, 2);
  assert.equal(last.attempt?.status, 'error');
});

test('a FIFO or a directory in the run is refused by the trace reader, never waited on', { skip: process.platform === 'win32' }, async (t) => {
  const w = await world(t);
  const rel = `artifacts/mcp/${RUN_A}`;
  const dir = await writeRun(w.root, rel, { 'tests/login/screenshot-0002.png': PNG }, { artifacts: [`${rel}/tests/login/events.jsonl`] });
  const events = path.join(dir, 'tests', 'login', 'events.jsonl');
  execFileSync('mkfifo', [events]);
  await refused(w, { runId: RUN_A, testId: 'login' }, /tests\/login\/events\.jsonl cannot be read: it is not a regular file$/);

  // Without summary.json the FIFO is not taken for an attempt.
  await rm(path.join(dir, 'summary.json'));
  await refused(w, { runId: RUN_A, testId: 'login' }, /has no summary\.json and no trace for test "login"/);

  // A screenshot that is a FIFO: a note, not a hang.
  await rm(events);
  await writeFile(events, jsonl(LOGIN_EVENTS));
  const shotFile = path.join(dir, 'tests', 'login', 'screenshot-0002.png');
  await rm(shotFile);
  execFileSync('mkfifo', [shotFile]);
  const { out, result } = await inspect(w, { runId: RUN_A, testId: 'login', includeScreenshot: true });
  assert.equal(out.step?.screenshot?.note, 'not sent inline: it is not a regular file');
  assert.equal(result.content.length, 1);

  // summary.json as a FIFO, then as a directory.
  const summary = path.join(dir, 'summary.json');
  execFileSync('mkfifo', [summary]);
  await refused(w, { runId: RUN_A, testId: 'login' }, /summary\.json cannot be read: it is not a regular file$/);
  await rm(summary);
  await mkdir(summary);
  await refused(w, { runId: RUN_A, testId: 'login' }, /summary\.json cannot be read: it is not a regular file$/);
});

test('Slots: at most MAX_CONCURRENT_TRACES reads at once; a waiter whose signal aborts leaves the queue', async () => {
  assert.equal(MAX_CONCURRENT_TRACES, 2);
  const slots = new Slots(2);
  const gates = [0, 1, 2].map(() => {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => { resolve = r; });
    return { promise, resolve };
  });
  let running = 0;
  let peak = 0;
  const started: number[] = [];
  const task = (i: number): Promise<number> => slots.run(undefined, async () => {
    started.push(i);
    running++;
    peak = Math.max(peak, running);
    await gates[i]!.promise;
    running--;
    return i;
  });
  const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  const p0 = task(0);
  const p1 = task(1);
  const cancel = new AbortController();
  const gaveUp = slots.run(cancel.signal, async () => 'never runs');
  const p2 = task(2);
  await tick();
  assert.deepEqual(started, [0, 1]);
  assert.equal(slots.waiting, 2);
  cancel.abort(new Error('call cancelled'));
  await assert.rejects(gaveUp, /call cancelled/);
  assert.equal(slots.waiting, 1);
  gates[0]!.resolve();
  assert.equal(await p0, 0);
  await tick();
  assert.deepEqual(started, [0, 1, 2], 'the freed slot goes to the next waiter');
  gates[1]!.resolve();
  gates[2]!.resolve();
  assert.deepEqual(await Promise.all([p1, p2]), [1, 2]);
  assert.equal(peak, 2);
  await assert.rejects(slots.run(AbortSignal.abort(new Error('already')), async () => 1), /already/);
  // Every slot is free again.
  const both = await Promise.all([slots.run(undefined, async () => 'a'), slots.run(undefined, async () => 'b')]);
  assert.deepEqual(both, ['a', 'b']);
  assert.equal(slots.waiting, 0);
});

test('Slots: a task that throws frees its slot for the next waiter', async () => {
  const slots = new Slots(1);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const failing = slots.run(undefined, async () => {
    await gate;
    throw new Error('task failed');
  });
  const next = slots.run(undefined, async () => 'next ran');
  assert.equal(slots.waiting, 1);
  release();
  await assert.rejects(failing, /task failed/);
  assert.equal(await next, 'next ran');
  assert.equal(slots.waiting, 0);
  // A task that throws before returning its promise frees the slot too.
  await assert.rejects(slots.run(undefined, () => { throw new Error('sync throw'); }), /sync throw/);
  assert.equal(await slots.run(undefined, async () => 'still free'), 'still free');
});

// ---- Remembered values and screenshots ----

/** A step-start or step-end on a device role. */
function on(device: string, record: unknown): unknown {
  const r = record as Record<string, unknown>;
  return r.type === 'step-end' ? { ...r, step: { ...(r.step as object), device } } : { ...r, device };
}
const rememberText = (key: string, selector: string): string => `remember ${key}: text of ${selector}`;
const rememberStart = (index: number, key: string, selector: string): unknown => start(index, rememberText(key, selector), 'remember');
/** runTest's message for a passed remember step (packages/runner run-test.ts). */
const rememberedMessage = (key: string, length: number, selector: string): string => `remembered ${key} (${length} characters) from ${JSON.stringify(selector)}`;
const rememberEnd = (index: number, key: string, selector: string, length = 6, quoted = selector): unknown =>
  end(index, rememberText(key, selector), 'passed', { kind: 'remember', message: rememberedMessage(key, length, quoted), meteredCostUsd: 0 });
const textView = (index: number, extra: Record<string, unknown>): Record<string, unknown> => node(index, 'android.widget.TextView', extra);
const PAIRING = [...SCREEN, textView(3, { id: 'pair_code', text: REMEMBERED })];

async function shotOf(w: World, runId: string, step: number): Promise<{ out: TraceResult; all: string; inline: boolean; note: string | null }> {
  const { out, result } = await inspect(w, { runId, testId: 'login', step, includeScreenshot: true });
  const inline = result.content.some((c) => c.type === 'image');
  assert.equal(out.step?.screenshot?.inline, inline);
  return { out, all: JSON.stringify(result), inline, note: out.step?.screenshot?.note ?? null };
}

test('screenshots: withheld from the first step that holds a remembered value on, on that device, whatever form the screen shows', async (t) => {
  const w = await world(t);
  // bob types the code alice read, one digit per box; then the app shows it formatted.
  const boxes = [...SCREEN, ...[...REMEMBERED].map((d, i) => node(3 + i, 'android.widget.EditText', { id: `box${i}`, text: d, editable: true }))];
  const formatted = [...SCREEN, textView(3, { id: 'shown_code', text: `${REMEMBERED.slice(0, 3)} ${REMEMBERED.slice(3)}` })];
  const typeText = 'Type ${memory.code} into the code boxes';
  const events = [
    on('alice', start(0, 'Open the pairing screen')), observe(0, shot(1), PAIRING), on('alice', end(0, 'Open the pairing screen', 'passed')),
    on('alice', rememberStart(1, 'code', 'id:pair_code')), on('alice', rememberEnd(1, 'code', 'id:pair_code')),
    on('alice', start(2, 'Wait for bob')), observe(2, shot(2), PAIRING), on('alice', end(2, 'Wait for bob', 'passed')),
    on('bob', start(3, 'Open the code screen')), observe(3, shot(3)), on('bob', end(3, 'Open the code screen', 'passed')),
    on('bob', start(4, typeText)), observe(4, shot(4), boxes), ...[...REMEMBERED].map((d) => act(4, { type: 'input_text', text: d })),
    on('bob', end(4, typeText, 'passed')),
    on('bob', start(5, 'Check the code')), observe(5, shot(5), formatted), on('bob', end(5, 'Check the code', 'passed')),
    resultLine('login', 'passed', 'ok'),
  ];
  const files: Record<string, string | Buffer> = { 'tests/login/events.jsonl': jsonl(events) };
  for (let n = 1; n <= 5; n++) files[`tests/login/screenshot-000${n}.png`] = PNG;
  await writeRun(w.root, `artifacts/mcp/${RUN_A}`, files, { status: 'passed', message: 'ok' });

  // bob's screen before the code was used: sent.
  const before = await shotOf(w, RUN_A, 3);
  assert.equal(before.inline, true, before.note ?? '');
  assert.deepEqual(before.out.unmaskedMemory, []);
  // The digits typed one per box: no text was masked, but the step's own text uses the value.
  const split = await shotOf(w, RUN_A, 4);
  assert.equal(split.inline, false);
  assert.match(split.note ?? '', /^not sent inline: this step's records hold a secret or remembered value/);
  // `493 817` on a later screen: not masked in the text, but the screenshot follows step 4 on bob.
  const shown = await shotOf(w, RUN_A, 5);
  assert.equal(shown.inline, false);
  assert.match(shown.note ?? '', /^not sent inline: step 4 on this device held a secret or remembered value/);
  // alice: the screens that showed it, masked in the text.
  for (const step of [0, 2]) {
    const s = await shotOf(w, RUN_A, step);
    assert.equal(s.inline, false);
    assert.ok(!s.all.includes(REMEMBERED));
    assert.ok(s.out.step?.observation?.elements.some((line) => line.includes('TextView "${memory.code}" id="pair_code"')));
  }
});

test('screenshots: a step the newer runner already masked (appolo-ins.5 artifacts) is withheld, its value still found', async (t) => {
  const w = await world(t);
  const masked = '${memory.code}';
  // The newer runner masks every event from the read on; the screen before it keeps the value.
  const typed = [...SCREEN, textView(3, { id: 'pair_code', text: masked }), node(4, 'android.widget.EditText', { id: 'code_field', text: masked, editable: true })];
  const typeText = 'Type ${memory.code} into the code field';
  const failure = `the field shows ${masked} but Pair stays disabled`;
  const events = [
    start(0, 'Open the app'), observe(0, shot(1)), end(0, 'Open the app', 'passed'),
    start(1, 'Open the pairing screen'), observe(1, shot(2), PAIRING), end(1, 'Open the pairing screen', 'passed'),
    rememberStart(2, 'code', 'id:pair_code'), rememberEnd(2, 'code', 'id:pair_code'),
    start(3, typeText), observe(3, shot(3), typed), plan(3, `Typing ${masked}`), act(3, { type: 'input_text', text: masked }),
    end(3, typeText, 'failed', { message: failure }),
    resultLine('login', 'failed', `step 4 (${typeText}): ${failure}`),
  ];
  await writeRun(w.root, `artifacts/mcp/${RUN_A}`, {
    'tests/login/events.jsonl': jsonl(events),
    'tests/login/screenshot-0001.png': PNG, 'tests/login/screenshot-0002.png': PNG, 'tests/login/screenshot-0003.png': PNG,
  }, { message: `step 4 (${typeText}): ${failure}` });

  const typing = await shotOf(w, RUN_A, 3);
  assert.equal(typing.inline, false, 'nothing was masked here, but the step holds ${memory.code}');
  assert.match(typing.note ?? '', /^not sent inline: this step's records hold a secret or remembered value/);
  assert.deepEqual(typing.out.unmaskedMemory, [], 'read before the step, and masked by the runner after it');
  const read = await shotOf(w, RUN_A, 1);
  assert.equal(read.inline, false);
  assert.ok(!read.all.includes(REMEMBERED), read.all);
  assert.equal((await shotOf(w, RUN_A, 0)).inline, true);
});

test('remembered values: a text of the length on one screen only is masked but not taken as found', async (t) => {
  const w = await world(t);
  const loading = '------';
  const events = [
    on('bob', start(0, 'Open the inbox')), observe(0, shot(1)), on('bob', end(0, 'Open the inbox', 'passed')),
    on('alice', start(1, 'Open the pairing screen')), observe(1, shot(2), [...SCREEN, textView(3, { id: 'pair_code', text: loading })]),
    on('alice', end(1, 'Open the pairing screen', 'passed')),
    on('alice', rememberStart(2, 'code', 'id:pair_code')), on('alice', rememberEnd(2, 'code', 'id:pair_code')),
    on('alice', start(3, 'Tap Done')), observe(3, shot(3)), on('alice', end(3, 'Tap Done', 'passed')),
    resultLine('login', 'passed', 'ok'),
  ];
  await writeRun(w.root, `artifacts/mcp/${RUN_A}`, { 'tests/login/events.jsonl': jsonl(events), 'tests/login/screenshot-0001.png': PNG }, { status: 'passed', message: 'ok' });
  const inbox = await shotOf(w, RUN_A, 0);
  assert.equal(inbox.inline, false, 'the value was not found: no screenshot of the attempt, on any device');
  assert.match(inbox.note ?? '', /^not sent inline: the value remembered at step 2 could not be found/);
  assert.deepEqual(inbox.out.unmaskedMemory, ['code']);
  assert.match(inbox.out.next, /The value of \$\{memory\.code\} could not be found in the trace to mask it/);
  const loadingStep = (await inspect(w, { runId: RUN_A, testId: 'login', step: 1 })).out;
  assert.ok(loadingStep.step?.observation?.elements.some((line) => line.includes('TextView "${memory.code}" id="pair_code"')), 'the candidate is masked all the same');
});

test('remembered values: recovered from what a later step typed, or from an assertion message quoting its filled-in selector', async (t) => {
  const w = await world(t);
  const typeText = 'Type ${memory.code} on bob';
  const typing = [
    on('alice', rememberStart(0, 'code', 'id:pair_code')), on('alice', rememberEnd(0, 'code', 'id:pair_code')),
    on('bob', start(1, 'Open the inbox')), observe(1, shot(1)), on('bob', end(1, 'Open the inbox', 'passed')),
    on('bob', start(2, typeText)), plan(2, 'Typing the code alice read'),
    act(2, { type: 'input_text', text: 'Bob' }), act(2, { type: 'input_text', text: REMEMBERED }), on('bob', end(2, typeText, 'passed')),
    on('alice', start(3, 'Check the pairing')), observe(3, shot(2), [...SCREEN, textView(3, { text: `Paired with ${REMEMBERED}` })]),
    on('alice', end(3, 'Check the pairing', 'passed')),
    resultLine('login', 'passed', 'ok'),
  ];
  const assertText = JSON.stringify({ visible: 'id:row-${memory.code}' });
  const notVisible = `"id:row-${REMEMBERED}" is not visible`;
  const diff = { selector: `id:row-${REMEMBERED}`, expected: 'visible', actual: 'not visible' };
  const asserting = [
    on('alice', rememberStart(0, 'code', 'id:pair_code')), on('alice', rememberEnd(0, 'code', 'id:pair_code')),
    on('bob', start(1, 'Open the inbox')), observe(1, shot(1)), on('bob', end(1, 'Open the inbox', 'passed')),
    on('bob', start(2, assertText, 'assert')),
    on('bob', end(2, assertText, 'failed', { kind: 'assert', message: notVisible, assertion: { attempts: 3, diff }, meteredCostUsd: 0 })),
    { type: 'assertion', assertion: { index: 2, phase: 'steps', text: assertText, source, status: 'failed', message: notVisible, durationMs: 1, attempts: 3, diff } },
    on('bob', start(3, 'Tap Retry')), observe(3, shot(2), [...SCREEN, textView(3, { text: `No row ${REMEMBERED}` })]), on('bob', end(3, 'Tap Retry', 'passed')),
    resultLine('login', 'failed', `step 3 (${assertText}): ${notVisible}`),
  ];
  for (const [runId, events, summary] of [
    [RUN_A, typing, { status: 'passed', message: 'ok' }],
    [RUN_B, asserting, { message: `step 3 (${assertText}): ${notVisible}` }],
  ] as const) {
    await writeRun(w.root, `artifacts/mcp/${runId}`, { 'tests/login/events.jsonl': jsonl(events), 'tests/login/screenshot-0001.png': PNG }, summary);
    for (const step of [0, 1, 2, 3]) {
      const { out, result } = await inspect(w, { runId, testId: 'login', step });
      assert.ok(!JSON.stringify(result).includes(REMEMBERED), `${runId} step ${step}: ${JSON.stringify(result)}`);
      assert.deepEqual(out.unmaskedMemory, [], runId);
    }
    assert.equal((await shotOf(w, runId, 1)).inline, true, `${runId}: found, so bob's screen before it is sent`);
  }
  const typed = (await inspect(w, { runId: RUN_A, testId: 'login', step: 2 })).out;
  assert.deepEqual(typed.step?.actions.map((a) => a.text), ['input_text "Bob"', 'input_text "${memory.code}"'], 'only a text of the length is taken');
  assert.match((await inspect(w, { runId: RUN_B, testId: 'login' })).out.test.message ?? '', /"id:row-\$\{memory\.code\}" is not visible/);
});

test('remembered values: a later remember message that keeps ${memory.code} (newer runner) is read back with the values found so far', async (t) => {
  const w = await world(t);
  const echo = 'ECHO-77';
  const rows = [...PAIRING, textView(4, { id: `row-${REMEMBERED}`, text: echo })];
  const events = [
    start(0, 'Open the app'), observe(0, shot(1)), end(0, 'Open the app', 'passed'),
    start(1, 'Open the pairing screen'), observe(1, shot(2), PAIRING), end(1, 'Open the pairing screen', 'passed'),
    rememberStart(2, 'code', 'id:pair_code'), rememberEnd(2, 'code', 'id:pair_code'),
    start(3, 'Open the rows'), observe(3, shot(3), rows), end(3, 'Open the rows', 'passed'),
    rememberStart(4, 'echo', 'id:row-${memory.code}'), rememberEnd(4, 'echo', 'id:row-${memory.code}', echo.length),
    start(5, 'Tap Done'), observe(5, shot(4), rows), end(5, 'Tap Done', 'passed'),
    resultLine('login', 'passed', 'ok'),
  ];
  await writeRun(w.root, `artifacts/mcp/${RUN_A}`, { 'tests/login/events.jsonl': jsonl(events), 'tests/login/screenshot-0001.png': PNG }, { status: 'passed', message: 'ok' });
  const first = await shotOf(w, RUN_A, 0);
  assert.deepEqual(first.out.unmaskedMemory, []);
  assert.equal(first.inline, true, first.note ?? '');
  for (const step of [3, 5]) {
    const s = await shotOf(w, RUN_A, step);
    assert.ok(!s.all.includes(echo) && !s.all.includes(REMEMBERED), s.all);
    assert.ok(s.out.step?.observation?.elements.some((line) => line.includes('TextView "${memory.echo}" id="row-${memory.code}"')), JSON.stringify(s.out.step?.observation));
  }
});

test('remembered values: past MAX_MEMORY_VALUES a value is not masked, and its key is listed in unmaskedMemory', async (t) => {
  const w = await world(t);
  const count = MAX_MEMORY_VALUES + 2;
  const value = (i: number): string => `v${String(i).padStart(5, '0')}`;
  const keys = Array.from({ length: count }, (_, i) => `k${i}`);
  const events: unknown[] = keys.flatMap((key, i) => [rememberStart(i, key, 'id:src'), rememberEnd(i, key, 'id:src')]);
  // One selector fills every value in; the runner quotes it filled in.
  const selector = `id:${keys.map((key) => `\${memory.${key}}`).join('/')}`;
  const filled = `id:${keys.map((_, i) => value(i)).join('/')}`;
  events.push(
    start(count, rememberText('all', selector), 'remember'),
    end(count, rememberText('all', selector), 'failed', { kind: 'remember', message: `remember all: ${JSON.stringify(filled)} is not visible`, meteredCostUsd: 0 }),
    start(count + 1, 'Look'), observe(count + 1, shot(1), [...SCREEN, textView(3, { text: value(0) }), textView(4, { text: value(count - 1) })]),
    end(count + 1, 'Look', 'passed'),
    resultLine('login', 'failed', 'remember all failed'),
  );
  await writeRun(w.root, `artifacts/mcp/${RUN_A}`, { 'tests/login/events.jsonl': jsonl(events) }, { message: 'remember all failed' });
  const { out } = await inspect(w, { runId: RUN_A, testId: 'login', step: count + 1 });
  assert.deepEqual(out.unmaskedMemory, [`k${count - 2}`, `k${count - 1}`]);
  assert.match(out.next, new RegExp(`The value of \\$\\{memory\\.k${count - 2}\\}, \\$\\{memory\\.k${count - 1}\\} could not be found`));
  const elements = out.step?.observation?.elements ?? [];
  assert.ok(elements.some((line) => line.includes('"${memory.k0}"')), JSON.stringify(elements));
  assert.ok(elements.some((line) => line.includes(`"${value(count - 1)}"`)), 'the value that did not fit is shown as it is');
});

test('memory: the attempt shown and the one the summary reports each mask the other\'s values', async (t) => {
  const w = await world(t);
  const [first, second] = ['111222', '333444'];
  const typeText = 'Type ${memory.code} into the code field';
  const failure = (code: string): string => `step 3 (${typeText}): the field shows ${code} but Pair stays disabled`;
  const attempt = (code: string): unknown[] => [
    start(0, 'Open the pairing screen'), observe(0, shot(1), [...SCREEN, textView(3, { id: 'pair_code', text: code })]), end(0, 'Open the pairing screen', 'passed'),
    rememberStart(1, 'code', 'id:pair_code'), rememberEnd(1, 'code', 'id:pair_code'),
    start(2, typeText), observe(2, shot(2), [...SCREEN, node(3, 'android.widget.EditText', { id: 'code_field', text: code, editable: true })]),
    act(2, { type: 'input_text', text: code }), end(2, typeText, 'failed', { message: `the field shows ${code} but Pair stays disabled` }),
    resultLine('login', 'failed', failure(code)),
  ];
  await writeRun(w.root, `artifacts/mcp/${RUN_A}`, {
    'tests/login/events.jsonl': jsonl(attempt(first)),
    'attempts/2/login/events.jsonl': jsonl(attempt(second)),
  }, { message: failure(second), flakyFailures: [failure(first)], attempts: 2 });
  for (const n of [1, 2]) {
    const { out, result } = await inspect(w, { runId: RUN_A, testId: 'login', attempt: n });
    const all = JSON.stringify(result);
    assert.equal(out.attempt?.n, n);
    assert.ok(!all.includes(first) && !all.includes(second), `attempt ${n}: ${all}`);
    assert.match(out.test.message ?? '', /the field shows \$\{memory\.code\} but/, 'the summary quotes the reported attempt 2\'s value');
    assert.match(out.attempt?.message ?? '', /the field shows \$\{memory\.code\} but/);
    assert.deepEqual(out.unmaskedMemory, []);
  }
});

test('runId "cli": events newer than summary.json that agree with it are the summary\'s (copied artifacts); a disagreeing result line as old is a new run\'s', async (t) => {
  const w = await world(t);
  const ago = (s: number): Date => new Date(Date.now() - s * 1000);
  // Copied artifacts: every file newer than it was, summary.json first.
  const flakyFailure = 'step 2 (Sign in as Ada): the screen shows Wrong password';
  const dir = await writeRun(w.root, 'artifacts', {
    'tests/login/events.jsonl': jsonl(LOGIN_EVENTS),
    'attempts/2/login/events.jsonl': jsonl([start(0, 'Open the login screen'), end(0, 'Open the login screen', 'passed'), resultLine('login', 'passed', 'ok')]),
  }, { status: 'passed', flaky: true, message: 'ok', flakyFailures: [flakyFailure], attempts: 2 });
  const summary = path.join(dir, 'summary.json');
  const first = path.join(dir, 'tests', 'login', 'events.jsonl');
  const retry = path.join(dir, 'attempts', '2', 'login', 'events.jsonl');
  await utimes(summary, ago(100), ago(100));
  const copied = (await inspect(w, { runId: 'cli', testId: 'login' })).out;
  assert.equal(copied.runState, 'done');
  assert.equal(copied.test.status, 'flaky');
  assert.equal(copied.test.attempts, 2);
  assert.equal(copied.attempt?.n, 2);
  assert.doesNotMatch(copied.next, /does not match/);

  // A new run rewrote attempt 1 within the clock's resolution: complete, but not what the summary
  // says (attempt 2 is the older run's).
  const tick = ago(50);
  await writeFile(first, jsonl([start(0, 'Open the login screen'), end(0, 'Open the login screen', 'failed'), resultLine('login', 'failed', 'step 1: a new failure')]));
  for (const file of [first, summary]) await utimes(file, tick, tick);
  await utimes(retry, ago(60), ago(60));
  const rewritten = (await inspect(w, { runId: 'cli', testId: 'login' })).out;
  assert.equal(rewritten.runState, 'unfinished');
  assert.equal(rewritten.test.status, 'unfinished');
  assert.equal(rewritten.test.attempts, 1);
  assert.equal(rewritten.attempt?.complete, true);
  assert.equal(rewritten.attempt?.message, 'step 1: a new failure');
  assert.match(rewritten.next, /summary\.json does not match this test's events written after it/);

  // The same status with another message, or a different status, as old as summary.json: not the summary's either.
  const single = await writeRun(w.root, 'artifacts', { 'tests/login/events.jsonl': jsonl(LOGIN_EVENTS) });
  const only = path.join(single, 'tests', 'login', 'events.jsonl');
  await rm(path.join(single, 'attempts'), { recursive: true });
  for (const [status, message, state] of [
    ['failed', 'step 2 (Sign in as Ada): the screen shows Wrong password', 'done'],
    ['failed', 'step 2 (Sign in as Ada): another reason', 'unfinished'],
    ['passed', 'step 2 (Sign in as Ada): the screen shows Wrong password', 'unfinished'],
  ] as const) {
    await writeFile(only, jsonl([...LOGIN_EVENTS.slice(0, -1), resultLine('login', status, message)]));
    for (const file of [only, summary]) await utimes(file, tick, tick);
    assert.equal((await inspect(w, { runId: 'cli', testId: 'login' })).out.runState, state, `${status}: ${message}`);
  }
});

// ---- A real run with a remember step (runFromOptions over a fake device) ----

function pairingApp(): FakeAppSpec {
  return {
    appId: SHOP_APP,
    start: 'home',
    screens: {
      home: {
        render: () => [
          { key: 'next', className: 'android.widget.Button', id: 'next', text: 'Next', bounds: { x: 60, y: 600, width: 960, height: 140 }, onTap: (a) => a.goTo('pair') },
        ],
      },
      pair: {
        render: () => [
          { key: 'code', className: 'android.widget.TextView', id: 'pair_code', text: REMEMBERED, bounds: { x: 0, y: 200, width: 1080, height: 120 } },
          { key: 'field', className: 'android.widget.EditText', id: 'code_field', field: 'code', hint: 'Code', bounds: { x: 0, y: 400, width: 1080, height: 120 } },
        ],
      },
    },
  };
}

test('a real run with a remember step: the runner\'s messages as they are today, the value masked everywhere', async (t) => {
  const pairing = new FakeApp(pairingApp());
  const home = pairing.find('next').index;
  pairing.goTo('pair');
  const field = pairing.find('field').index;
  const act = (think: string, action: Record<string, unknown>): FakeStep => reply({ plan: '[→ step]', think, decision: { status: 'act', action } });
  const w = await world(t, {
    '.apollo/tests/pair.yaml': [
      'name: Pair',
      'steps:',
      '  - Look at the home screen',
      '  - Open the pairing screen',
      '  - remember: {as: code, text_of: "id:pair_code"}',
      '  - Type ${memory.code} into the code field',
      '  - assert: {visible: "text:${memory.code}"}',
      '',
    ].join('\n'),
  }, {
    app: pairingApp,
    script: () => [
      done(),
      act('Tap Next', { type: 'tap', target: { description: 'the Next button', index: home } }), done(),
      act('Tap the code field', { type: 'tap', target: { description: 'the code field', index: field } }),
      act(`Typing ${REMEMBERED} into the field`, { type: 'input_text', text: REMEMBERED }), done(),
    ],
  });
  const status = await run(w, { tests: ['pair'], waitS: 30 });
  assert.equal(status.outcome, 'passed', JSON.stringify(status));

  // What the runner writes today: the remember message gives the length and the selector, later
  // messages and events keep ${memory.code}, and at the end of the attempt the events written before
  // the remember step read it are masked too (appolo-gqi.6): the value is nowhere in the file, and
  // the screenshots whose screen showed it are left out.
  const raw = await readFile(path.join(w.root, 'artifacts', 'mcp', status.runId, 'tests', 'pair', 'events.jsonl'), 'utf8');
  const records = raw.trim().split('\n').map((line) => JSON.parse(line) as { type: string; step?: { kind: string; text: string; message: string } });
  const ends = records.filter((r) => r.type === 'step-end').map((r) => r.step!);
  assert.deepEqual([ends[2]?.kind, ends[2]?.text, ends[2]?.message], ['remember', 'remember code: text of id:pair_code', 'remembered code (6 characters) from "id:pair_code"']);
  assert.equal(ends[4]?.text, JSON.stringify({ visible: 'text:${memory.code}' }));
  assert.match(ends[4]?.message ?? '', /^"text:\$\{memory\.code\}" is visible/);
  assert.ok(!raw.includes(REMEMBERED));
  assert.deepEqual((records.at(-1) as { memoryMasked?: unknown }).memoryMasked, ['code']);

  for (let step = 0; step <= 4; step++) {
    const { out, result } = await inspect(w, { runId: status.runId, testId: 'pair', step, includeScreenshot: true });
    assert.ok(!JSON.stringify(result).includes(REMEMBERED), `step ${step}: ${JSON.stringify(result)}`);
    assert.deepEqual(out.unmaskedMemory, []);
    if (step === 0) assert.equal(out.step?.screenshot?.inline, true, 'the home screen, before the code was shown');
    if (step === 1 || step === 3) assert.equal(out.step?.screenshot?.inline, false, `step ${step} shows the code`);
    if (step === 1) assert.equal(out.step?.screenshot?.omitted, true, 'left out by the runner: its screen showed the code before it was remembered');
    if (step === 3) assert.ok(out.step?.actions.some((a) => a.text === 'input_text "${memory.code}"'), JSON.stringify(out.step?.actions));
    if (step === 4) assert.match(out.step?.message ?? '', /^"text:\$\{memory\.code\}" is visible/);
  }
});

test('a real run with a retry: the attempt that failed while the code was on screen, before its remember step, is masked by the runner too', async (t) => {
  const pairing = new FakeApp(pairingApp());
  const home = pairing.find('next').index;
  const act = (think: string, action: Record<string, unknown>): FakeStep => reply({ plan: '[→ step]', think, decision: { status: 'act', action } });
  const w = await world(t, {
    '.apollo/tests/pair.yaml': [
      'name: Pair',
      'retries: 1',
      'steps:',
      '  - Open the pairing screen',
      '  - remember: {as: code, text_of: "id:pair_code"}',
      '  - assert: {visible: "text:${memory.code}"}',
      '',
    ].join('\n'),
  }, {
    app: pairingApp,
    script: (_id, attempt) => attempt === 1
      // Attempt 1 fails at step 0 with the code on screen: its own memory stays empty.
      ? [act('Tap Next', { type: 'tap', target: { description: 'the Next button', index: home } }),
        reply({ plan: '[→ step]', think: `The code ${REMEMBERED} is shown`, decision: { status: 'failed', reason: `the code ${REMEMBERED} is shown but no Pair button` } })]
      : [act('Tap Next', { type: 'tap', target: { description: 'the Next button', index: home } }), done()],
  });
  const status = await run(w, { tests: ['pair'], waitS: 30 });
  assert.equal(status.outcome, 'passed', JSON.stringify(status));
  const dir = path.join(w.root, 'artifacts', 'mcp', status.runId);
  for (const rel of ['tests/pair/events.jsonl', 'attempts/2/pair/events.jsonl']) {
    const raw = await readFile(path.join(dir, rel), 'utf8');
    assert.ok(!raw.includes(REMEMBERED), `${rel}: ${raw.match(/.{60}493817.{20}/)?.[0]}`);
    const last = JSON.parse(raw.trim().split('\n').at(-1)!) as { type: string; memoryMasked?: unknown };
    assert.deepEqual([last.type, last.memoryMasked], ['result', ['code']], rel);
  }
  assert.ok(!(await readFile(path.join(dir, 'summary.json'), 'utf8')).includes(REMEMBERED), 'the rerun failure is masked in summary.json');

  const first = await inspect(w, { runId: status.runId, testId: 'pair', attempt: 1, step: 0, includeScreenshot: true });
  assert.equal(first.out.attempt?.n, 1);
  assert.ok(!JSON.stringify(first.result).includes(REMEMBERED), JSON.stringify(first.result));
  assert.deepEqual(first.out.unmaskedMemory, [], 'masked by the runner: nothing left to find');
  assert.match(first.out.attempt?.message ?? '', /the code \$\{memory\.code\} is shown/);
  assert.equal(first.out.step?.screenshot?.inline, false);
  assert.equal(first.out.step?.screenshot?.omitted, true, 'the runner left out the screen that showed the code');
});

test('an attempt the runner did not mask, next to one it masked that has a remember step, is not trusted: the key is listed and no screenshot is sent', async (t) => {
  const w = await world(t);
  const runner = (records: unknown[], memoryMasked: unknown = ['code']): unknown[] => [...records.slice(0, -1), { ...(records.at(-1) as object), memoryMasked }];
  // Attempt 1 (an older runner, or a rewrite that failed): failed at step 0 with the code on screen, in clear.
  const failure = 'the screen shows a code but no Pair button';
  const attempt1 = [
    start(0, 'Open the pairing screen'),
    observe(0, shot(1), PAIRING),
    plan(0, 'A pairing screen'),
    end(0, 'Open the pairing screen', 'failed', { message: failure }),
    resultLine('login', 'failed', `step 1 (Open the pairing screen): ${failure}`),
  ];
  // Attempt 2: the runner masked the code everywhere and says so (an older runner's `true`: its own keys).
  const masked = PAIRING.map((n) => ((n as { text?: string }).text === REMEMBERED ? { ...n, text: '${memory.code}' } : n));
  const attempt2 = runner([
    start(0, 'Open the pairing screen'),
    observe(0, { omitted: 'memory', bytes: 15 }, masked),
    end(0, 'Open the pairing screen', 'passed'),
    rememberStart(1, 'code', 'id:pair_code'),
    rememberEnd(1, 'code', 'id:pair_code'),
    start(2, 'Check the code'),
    observe(2, shot(1), SCREEN),
    end(2, 'Check the code', 'passed'),
    resultLine('login', 'passed', 'passed'),
  ], true);
  await writeRun(w.root, `artifacts/mcp/${RUN_A}`, {
    'tests/login/events.jsonl': jsonl(attempt1),
    'tests/login/screenshot-0001.png': PNG,
    'attempts/2/login/events.jsonl': jsonl(attempt2),
    'attempts/2/login/screenshot-0001.png': PNG,
  }, { status: 'passed', flaky: true, message: 'passed', attempts: 2, flakyFailures: [`step 1 (Open the pairing screen): ${failure}`] });

  const first = await inspect(w, { runId: RUN_A, testId: 'login', attempt: 1, step: 0, includeScreenshot: true });
  assert.equal(first.out.attempt?.n, 1);
  assert.deepEqual(first.out.unmaskedMemory, ['code']);
  assert.equal(first.out.step?.screenshot?.inline, false);
  assert.match(first.out.step?.screenshot?.note ?? '', /attempt 2 remembered a value at step 1 that this attempt's trace, which the runner did not mask, cannot show/);
  assert.deepEqual(first.result.content.map((c) => c.type), ['text']);
  assert.match(first.out.next, /The value of \$\{memory\.code\} could not be found in the trace to mask it/);

  // The masked attempt itself is trusted: nothing listed, and its step before any value was on
  // screen (the runner kept its screenshot) is sent.
  const second = await inspect(w, { runId: RUN_A, testId: 'login', attempt: 2, step: 2, includeScreenshot: true });
  assert.deepEqual(second.out.unmaskedMemory, []);
  assert.doesNotMatch(second.out.step?.screenshot?.note ?? '', /could not be found|cannot show/);

  // Once the runner masked attempt 1 too, for code, it is trusted.
  const clean = attempt1.map((r) => JSON.parse(JSON.stringify(r).replaceAll(REMEMBERED, '${memory.code}')) as unknown);
  const events1 = path.join(w.root, 'artifacts', 'mcp', RUN_A, 'tests', 'login', 'events.jsonl');
  await writeFile(events1, jsonl(runner(clean)));
  const after = await inspect(w, { runId: RUN_A, testId: 'login', attempt: 1, step: 0 });
  assert.deepEqual(after.out.unmaskedMemory, []);
  // An older runner's `true` covers the attempt's own keys only: attempt 1 has none, so attempt 2's
  // code still counts as not found in it (that `true` may be from its own finish, before attempt 2).
  await writeFile(events1, jsonl(runner(clean, true)));
  const legacy = await inspect(w, { runId: RUN_A, testId: 'login', attempt: 1, step: 0, includeScreenshot: true });
  assert.deepEqual(legacy.out.unmaskedMemory, ['code']);
  assert.equal(legacy.out.step?.screenshot?.inline, false);
});

test('memoryMasked names the keys: another attempt\'s key it does not name (a remask that failed) counts as not found; its own keys do not', async (t) => {
  const w = await world(t);
  // Attempt 1 remembered code, was masked for it at its finish, then failed; attempt 2 remembered
  // token too, and the runner's remask of attempt 1 with both failed (a full disk): attempt 1's
  // result line still names code only, and its screen may show the token.
  const attempt1 = [
    start(0, 'Open the pairing screen'),
    observe(0, shot(1), SCREEN),
    end(0, 'Open the pairing screen', 'passed'),
    rememberStart(1, 'code', 'id:pair_code'),
    rememberEnd(1, 'code', 'id:pair_code'),
    start(2, 'Check the code'),
    observe(2, shot(2), SCREEN),
    end(2, 'Check the code', 'failed', { message: 'not accepted' }),
    { ...(resultLine('login', 'failed', 'step 3 (Check the code): not accepted') as object), memoryMasked: ['code'] },
  ];
  const attempt2 = [
    start(0, 'Open the pairing screen'),
    observe(0, { omitted: 'memory', bytes: 15 }, SCREEN),
    end(0, 'Open the pairing screen', 'passed'),
    rememberStart(1, 'code', 'id:pair_code'),
    rememberEnd(1, 'code', 'id:pair_code'),
    rememberStart(2, 'token', 'id:token'),
    rememberEnd(2, 'token', 'id:token', 7),
    start(3, 'Check the code'),
    observe(3, shot(1), SCREEN),
    end(3, 'Check the code', 'passed'),
    { ...(resultLine('login', 'passed', 'passed') as object), memoryMasked: ['code', 'token'] },
  ];
  await writeRun(w.root, `artifacts/mcp/${RUN_A}`, {
    'tests/login/events.jsonl': jsonl(attempt1),
    'tests/login/screenshot-0001.png': PNG,
    'attempts/2/login/events.jsonl': jsonl(attempt2),
    'attempts/2/login/screenshot-0001.png': PNG,
  }, { status: 'passed', flaky: true, message: 'passed', attempts: 2, flakyFailures: ['step 3 (Check the code): not accepted'] });

  // Before the fix a list (or `true`) meant every key: attempt 2's token would not be listed and
  // the screenshot would be sent inline.
  const first = await inspect(w, { runId: RUN_A, testId: 'login', attempt: 1, step: 0, includeScreenshot: true });
  assert.deepEqual(first.out.unmaskedMemory, ['token'], 'code is named on attempt 1\'s line; token is not');
  assert.equal(first.out.step?.screenshot?.inline, false);
  assert.deepEqual(first.result.content.map((c) => c.type), ['text']);
  assert.match(first.out.next, /The value of \$\{memory\.token\} could not be found in the trace to mask it/);
  // Once the remask succeeds, attempt 1 names both keys: nothing listed, and the screen before any value was read is sent.
  const events1 = path.join(w.root, 'artifacts', 'mcp', RUN_A, 'tests', 'login', 'events.jsonl');
  await writeFile(events1, jsonl([...attempt1.slice(0, -1), { ...(resultLine('login', 'failed', 'step 3 (Check the code): not accepted') as object), memoryMasked: ['code', 'token'] }]));
  const remasked = await inspect(w, { runId: RUN_A, testId: 'login', attempt: 1, step: 0, includeScreenshot: true });
  assert.deepEqual(remasked.out.unmaskedMemory, []);
  assert.equal(remasked.out.step?.screenshot?.inline, true);
  // Attempt 2 names both keys: nothing listed.
  const second = await inspect(w, { runId: RUN_A, testId: 'login', attempt: 2, step: 0 });
  assert.deepEqual(second.out.unmaskedMemory, []);
  // A list that does not name the attempt's own key (a sink given no keys) does not cover it either.
  await writeFile(events1, jsonl([...attempt1.slice(0, -1), { ...(resultLine('login', 'failed', 'step 3 (Check the code): not accepted') as object), memoryMasked: [] }]));
  const none = await inspect(w, { runId: RUN_A, testId: 'login', attempt: 1, step: 0 });
  assert.deepEqual(none.out.unmaskedMemory, ['code', 'token']);
});

test('the other attempts are read through a cache: a second call parses none of them again, a changed file is read again, one without a remember step never', async (t) => {
  const w = await world(t);
  const MARK = 'other-attempt-marker';
  // Attempt 1 has a remember step (read for the check of attempt 3); attempt 2 has none (never parsed).
  const attempt1 = [
    start(0, `Open the pairing screen ${MARK}`),
    end(0, `Open the pairing screen ${MARK}`, 'passed'),
    rememberStart(1, 'code', 'id:pair_code'),
    rememberEnd(1, 'code', 'id:pair_code'),
    start(2, `Check the code ${MARK}`),
    end(2, `Check the code ${MARK}`, 'failed', { message: 'not accepted' }),
    { ...(resultLine('login', 'failed', 'step 3 (Check the code): not accepted') as object), memoryMasked: ['code'] },
  ];
  const attempt2 = [
    start(0, `Open the pairing screen ${MARK}-2`),
    end(0, `Open the pairing screen ${MARK}-2`, 'failed', { message: 'no screen' }),
    resultLine('login', 'failed', 'step 1 (Open the pairing screen): no screen'),
  ];
  const attempt3 = [
    start(0, 'Open the pairing screen'),
    observe(0, shot(1), SCREEN),
    end(0, 'Open the pairing screen', 'passed'),
    resultLine('login', 'passed', 'passed'),
  ];
  await writeRun(w.root, `artifacts/mcp/${RUN_A}`, {
    'tests/login/events.jsonl': jsonl(attempt1),
    'attempts/2/login/events.jsonl': jsonl(attempt2),
    'attempts/3/login/events.jsonl': jsonl(attempt3),
    'attempts/3/login/screenshot-0001.png': PNG,
  }, { status: 'passed', flaky: true, message: 'passed', attempts: 3, flakyFailures: ['step 3 (Check the code): not accepted', 'step 1 (Open the pairing screen): no screen'] });

  const parsed: string[] = [];
  const parse = JSON.parse;
  t.mock.method(JSON, 'parse', function (this: unknown, text: string, reviver?: (k: string, v: unknown) => unknown) {
    if (typeof text === 'string' && text.includes(MARK)) parsed.push(text.includes(`${MARK}-2`) ? 'attempt 2' : 'attempt 1');
    return parse.call(JSON, text, reviver) as unknown;
  });
  const once = await inspect(w, { runId: RUN_A, testId: 'login', step: 0 });
  assert.equal(once.out.attempt?.n, 3);
  assert.deepEqual(once.out.unmaskedMemory, ['code'], 'attempt 1\'s code is not named on attempt 3\'s line');
  assert.ok(parsed.includes('attempt 1'), 'the first call parses attempt 1');
  assert.ok(!parsed.includes('attempt 2'), 'an attempt without a remember step is not parsed');
  const firstCount = parsed.length;

  const twice = await inspect(w, { runId: RUN_A, testId: 'login', step: 0 });
  assert.deepEqual(twice.out.unmaskedMemory, ['code']);
  assert.equal(parsed.length, firstCount, 'the second call parses no other attempt again');

  // A file of the same size and mtime renamed over it (as the runner's remask does): only its inode
  // differs, and it is read again. The mtime is pinned to whole seconds so the copy can carry it exactly.
  const file = path.join(w.root, 'artifacts', 'mcp', RUN_A, 'tests', 'login', 'events.jsonl');
  const original = jsonl(attempt1);
  const T = 1_700_000_000;
  await utimes(file, T, T);
  await inspect(w, { runId: RUN_A, testId: 'login', step: 0 });
  const pinned = await stat(file);
  const renamed = original.replace('Check the code', 'Check the cod3');
  assert.equal(Buffer.byteLength(renamed), Buffer.byteLength(original));
  await writeFile(`${file}.part`, renamed);
  await utimes(`${file}.part`, T, T);
  await rename(`${file}.part`, file);
  const swapped = await stat(file);
  assert.equal(swapped.size, pinned.size);
  assert.equal(swapped.mtimeMs, pinned.mtimeMs);
  assert.notEqual(swapped.ino, pinned.ino);
  let count = parsed.length;
  await inspect(w, { runId: RUN_A, testId: 'login', step: 0 });
  assert.ok(parsed.length > count, 'a same-size file with the same mtime renamed over the attempt (a new inode) is parsed again');

  // The same size and inode, written in place with a new mtime: read again.
  await writeFile(file, original.replace('Check the code', 'Check the coDe'));
  await utimes(file, T + 5, T + 5);
  const inPlace = await stat(file);
  assert.equal(inPlace.size, swapped.size);
  assert.equal(inPlace.ino, swapped.ino);
  count = parsed.length;
  await inspect(w, { runId: RUN_A, testId: 'login', step: 0 });
  assert.ok(parsed.length > count, 'a same-size file written in place with a new mtime is parsed again');

  // A file of another size is read again.
  await writeFile(file, jsonl([...attempt1, plan(2, MARK)]));
  count = parsed.length;
  await inspect(w, { runId: RUN_A, testId: 'login', step: 0 });
  assert.ok(parsed.length > count, 'a changed attempt is parsed again');
});

test('memoryMasked and the trace tool\'s own withholding: a step whose hierarchy did not hold the value but whose reasoning quoted it is not sent inline', async (t) => {
  const w = await world(t);
  // As the runner leaves a masked attempt: step 0's screen did not hold the value as text (an image),
  // so its screenshot was kept, but the model read it off the pixels and its reasoning, masked now,
  // quotes it as a placeholder.
  const events = [
    start(0, 'Open the pairing screen'),
    observe(0, shot(1), SCREEN),
    plan(0, 'The QR code reads ${memory.code}'),
    end(0, 'Open the pairing screen', 'passed'),
    rememberStart(1, 'code', 'id:pair_code'),
    rememberEnd(1, 'code', 'id:pair_code'),
    start(2, 'Go back'),
    observe(2, shot(2), SCREEN),
    end(2, 'Go back', 'passed'),
    { ...(resultLine('login', 'passed', 'passed') as object), memoryMasked: true },
  ];
  await writeRun(w.root, `artifacts/mcp/${RUN_A}`, {
    'tests/login/events.jsonl': jsonl(events),
    'tests/login/screenshot-0001.png': PNG,
    'tests/login/screenshot-0002.png': PNG,
  }, { status: 'passed', message: 'passed' });
  const step0 = await inspect(w, { runId: RUN_A, testId: 'login', step: 0, includeScreenshot: true });
  assert.deepEqual(step0.out.unmaskedMemory, [], 'the runner masked it: nothing counts as not found');
  assert.equal(step0.out.step?.screenshot?.omitted, false, 'the runner kept the file');
  assert.equal(step0.out.step?.screenshot?.inline, false);
  assert.match(step0.out.step?.screenshot?.note ?? '', /^not sent inline: this step's records hold a secret or remembered value/);
  // After the remember step on the same device: withheld too (the value it read was on screen).
  const step2 = await inspect(w, { runId: RUN_A, testId: 'login', step: 2, includeScreenshot: true });
  assert.equal(step2.out.step?.screenshot?.inline, false);
  assert.match(step2.out.step?.screenshot?.note ?? '', /step \d on this device (read a value to remember|held a secret or remembered value)/);
});
