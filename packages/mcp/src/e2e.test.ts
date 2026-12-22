// End to end over stdio, as a coding agent runs the server: the official MCP client
// (@modelcontextprotocol/client) talks to a spawned apollo-mcp process (main(), argument array, no
// shell) in a temp workspace of four tests. The process is fixtures/e2e-bin.js: the real server with
// a fake device pool (FakeApp), scripted models and a host with no adb, injected as RunServiceOptions
// (what stdio.test.ts's fixture does for tools). No real device, model or network. Each test starts
// its own server; the pool's calls land in a log file that outlives the process.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SHOP_APP } from '@apollo-run/agent/testing';
import { Client, deserializeMessage, serializeMessage, type JSONRPCMessage, type Transport } from '@modelcontextprotocol/client';
import { PACKAGE_INFO } from './package-info.js';
import { RUN_ID, type RunStatus } from './runs.js';
import { EXIT_OK, EXIT_SIGTERM } from './stdio.js';
import { BUILTIN_TOOLS } from './tools/index.js';
import type { TraceResult } from './trace.js';

const FIXTURE_BIN = fileURLToPath(new URL('./fixtures/e2e-bin.js', import.meta.url));
/** The env's secret (APP_PIN): typed by the `secret` test, never sent back to the host. */
const PIN = '58273946';
/** A provider key in the server's environment: never echoed either. */
const API_KEY = 'sk-e2e-must-never-appear-0123456789';
const TIMEOUT = { timeout: 30_000 };
const POSIX_SIGNALS = { ...TIMEOUT, skip: process.platform === 'win32' && 'no POSIX signals' };

/** Every tool a host sees, in order: the two always-on tools, then the tests, device and debug groups (BUILTIN_TOOLS is checked against it too). */
const EXPECTED_TOOLS = [
  'get_server_info', 'diagnose_setup',
  'list_tests', 'run_tests', 'get_run', 'answer_run', 'stop_run', 'inspect_trace',
  'list_devices', 'acquire_device', 'observe_device', 'act_on_device', 'wait_for_condition', 'get_ui_tree', 'install_app', 'save_as_test', 'release_device',
  'get_app_logs', 'get_network_requests', 'set_network_faults', 'get_app_state', 'get_app_performance', 'record_screen', 'export_bug_report',
];

const FILES: Record<string, string> = {
  '.apollo/env/dev.yaml': 'app:\n  android: com.example.shop\nsecrets:\n  pin: ${APP_PIN}\n',
  '.apollo/tests/pass.yaml': 'name: Pass\ntags: [smoke]\nsteps:\n  - Tap Next\n',
  '.apollo/tests/fail.yaml': 'name: Fail\ntags: [smoke]\nsteps:\n  - Tap Next\n  - Tap Next again\n',
  '.apollo/tests/secret.yaml': 'name: Secret\nsteps:\n  - Type ${secrets.pin} in the PIN field\n',
  '.apollo/tests/slow.yaml': 'name: Slow\nsteps:\n  - Wait for the slow screen\n',
  '.apollo/suites/smoke.yaml': 'name: smoke\ntests: [pass.yaml, fail.yaml]\n',
};

interface Workspace {
  root: string;
  home: string;
  log: string;
}

function workspace(t: TestContext): Workspace {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'apollo-mcp-e2e-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'proj');
  const home = path.join(dir, 'home');
  mkdirSync(home, { recursive: true });
  for (const [rel, text] of Object.entries(FILES)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), text);
  }
  return { root, home, log: path.join(dir, 'pool.jsonl') };
}

/**
 * The client side of stdio over a child the test spawned itself (so it can signal it and read its
 * exit code): newline-delimited JSON-RPC, every stdout line kept, and a line that is not a JSON-RPC
 * message kept apart (stdout must carry nothing else).
 */
class ChildTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: <T extends JSONRPCMessage>(message: T) => void;
  readonly lines: string[] = [];
  readonly notJsonRpc: string[] = [];
  #buffer = '';

  constructor(private readonly proc: ChildProcessWithoutNullStreams) {}

  async start(): Promise<void> {
    this.proc.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      this.#buffer += chunk;
      let nl: number;
      while ((nl = this.#buffer.indexOf('\n')) >= 0) {
        const line = this.#buffer.slice(0, nl).replace(/\r$/, '');
        this.#buffer = this.#buffer.slice(nl + 1);
        this.lines.push(line);
        let message: JSONRPCMessage;
        try {
          message = deserializeMessage(line);
        } catch (err) {
          this.notJsonRpc.push(line);
          this.onerror?.(err instanceof Error ? err : new Error(String(err)));
          continue;
        }
        this.onmessage?.(message);
      }
    });
    this.proc.on('close', () => this.onclose?.());
  }

  send(message: JSONRPCMessage): Promise<void> {
    return new Promise((resolve, reject) => {
      this.proc.stdin.write(serializeMessage(message), (err) => (err ? reject(err) : resolve()));
    });
  }

  /** The host closes the server's stdin. */
  async close(): Promise<void> {
    this.proc.stdin.end();
  }
}

interface PoolEntry {
  event: 'createPool' | 'acquire' | 'release' | 'releaseAll';
  device?: string;
  reset?: boolean;
  leased?: string[];
}

interface Server {
  client: Client;
  transport: ChildTransport;
  proc: ChildProcessWithoutNullStreams;
  stderr: () => string;
  /** Resolves once the process exited and its pipes closed. */
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** What the fake pool was asked to do so far. */
  pool: () => PoolEntry[];
}

/**
 * Spawn the server in `ws`, its pool `devices` emulators, and connect the official client to it
 * (initialize, initialized). `tools` is its `--tools` value (the tool groups it exposes; none: all).
 * `noModel`: no models and no provider key anywhere.
 */
async function serve(t: TestContext, ws: Workspace, devices = 1, tools?: string, noModel = false): Promise<Server> {
  const env: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: ws.home, APP_PIN: PIN, ...(noModel ? {} : { OPENAI_API_KEY: API_KEY }) };
  const args = [FIXTURE_BIN, '--workspace', ws.root, '--home', ws.home, '--log', ws.log, '--devices', String(devices), ...(tools ? ['--tools', tools] : []), ...(noModel ? ['--no-model'] : [])];
  const proc = spawn(process.execPath, args, {
    cwd: ws.root,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
  });
  let stderr = '';
  proc.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => proc.on('close', (code, signal) => resolve({ code, signal })));
  const transport = new ChildTransport(proc);
  const client = new Client({ name: 'apollo-mcp-e2e', version: '0.0.0' });
  await client.connect(transport);
  const pool = (): PoolEntry[] =>
    existsSync(ws.log) ? readFileSync(ws.log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as PoolEntry) : [];
  return { client, transport, proc, stderr: () => stderr, exited, pool };
}

type CallResult = Awaited<ReturnType<Client['callTool']>>;

function text(result: CallResult): string {
  const first = result.content[0];
  assert.ok(first && first.type === 'text', 'the first content block is text');
  return first.text;
}

async function call<T>(s: Server, name: string, args: Record<string, unknown>): Promise<{ out: T; result: CallResult }> {
  const result = await s.client.callTool({ name, arguments: args });
  assert.equal(result.isError, undefined, `${name} failed: ${result.isError ? text(result) : ''}`);
  return { out: result.structuredContent as T, result };
}

async function refused(s: Server, name: string, args: Record<string, unknown>, why: RegExp): Promise<string> {
  const result = await s.client.callTool({ name, arguments: args });
  assert.equal(result.isError, true, `${name} should be a tool error: ${JSON.stringify(result.content)}`);
  assert.match(text(result), why);
  return text(result);
}

/** Poll get_run (long polls of up to 2 s) until the run is done. */
async function untilDone(s: Server, runId: string): Promise<RunStatus> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const { out } = await call<RunStatus>(s, 'get_run', { runId, waitS: 2 });
    if (out.state === 'done') return out;
    assert.ok(Date.now() < deadline, `run ${runId} still ${out.state}`);
  }
}

/** Poll get_run until `check` holds. */
async function untilRun(s: Server, runId: string, what: string, check: (status: RunStatus) => boolean): Promise<RunStatus> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const { out } = await call<RunStatus>(s, 'get_run', { runId });
    if (check(out)) return out;
    assert.ok(Date.now() < deadline, `timed out waiting for ${what}: ${JSON.stringify(out.progress)}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const images = (result: CallResult) => result.content.filter((c) => c.type === 'image');

/** Nothing the server wrote (stdout or stderr) holds the env's secret or the provider key. */
function assertNoSecret(s: Server): void {
  const all = s.transport.lines.join('\n') + s.stderr();
  for (const value of [PIN, API_KEY]) assert.ok(!all.includes(value), `${value} was sent`);
}

test('stdio e2e: initialize, tools/list with strict schemas, get_server_info and list_tests; stdout carries only JSON-RPC; stdin closed exits 0', TIMEOUT, async (t) => {
  const ws = workspace(t);
  const s = await serve(t, ws);
  assert.deepEqual(s.client.getServerVersion(), { name: PACKAGE_INFO.name, version: PACKAGE_INFO.version, title: 'apollo-run' });
  assert.ok(s.client.getServerCapabilities()?.tools, 'the server has tools');
  assert.match(s.client.getInstructions() ?? '', /inspect_trace/);

  const { tools } = await s.client.listTools();
  assert.deepEqual(tools.map((x) => x.name), EXPECTED_TOOLS);
  assert.deepEqual(BUILTIN_TOOLS.map((x) => x.name), EXPECTED_TOOLS);
  for (const tool of tools) {
    assert.ok(tool.description && tool.description.length > 20, `${tool.name}: a description`);
    assert.equal(tool.inputSchema.type, 'object', tool.name);
    assert.equal(tool.inputSchema.additionalProperties, false, `${tool.name}: unknown arguments are refused`);
    assert.equal(tool.outputSchema?.type, 'object', `${tool.name}: an output schema`);
    assert.equal(typeof tool.annotations?.readOnlyHint, 'boolean', `${tool.name}: hints`);
  }
  const byName = Object.fromEntries(tools.map((x) => [x.name, x]));
  assert.equal(byName.run_tests!.inputSchema.required, undefined);
  assert.deepEqual(byName.inspect_trace!.inputSchema.required, ['runId', 'testId']);
  assert.deepEqual(byName.act_on_device!.inputSchema.required, ['session'], 'action or actions: checked when called');

  const { out: info } = await call<{ name: string; version: string; workspace: { root: string } | null; tools: string[] }>(s, 'get_server_info', {});
  assert.equal(info.version, PACKAGE_INFO.version);
  assert.equal(info.workspace?.root, ws.root);
  assert.deepEqual(info.tools, EXPECTED_TOOLS);

  const { out: listed } = await call<{ tests: { id: string; tags: string[] }[]; suites: string[]; env: string; problems: unknown[] }>(s, 'list_tests', {});
  assert.deepEqual(listed.tests.map((x) => x.id), ['fail', 'pass', 'secret', 'slow']);
  assert.deepEqual(listed.suites, ['smoke']);
  assert.equal(listed.env, 'dev');
  assert.deepEqual(listed.problems, []);

  await s.client.close();
  assert.deepEqual(await s.exited, { code: EXIT_OK, signal: null });
  assert.deepEqual(s.transport.notJsonRpc, [], 'every stdout line is a JSON-RPC message');
  assert.equal(s.transport.lines.length, 4, 'one response per request (initialize, tools/list, two calls), nothing else');
  assert.match(s.stderr(), /serving MCP on stdio/);
  assert.match(s.stderr(), /shutting down: stdin closed/);
  assert.deepEqual(s.pool(), [], 'no device pool was needed');
  assertNoSecret(s);
});

test('stdio e2e: a server started with --tools tests serves the tests group and the two always-on tools, runs a test, and knows no device tool', TIMEOUT, async (t) => {
  const ws = workspace(t);
  const s = await serve(t, ws, 1, 'tests');
  const expected = ['get_server_info', 'diagnose_setup', 'list_tests', 'run_tests', 'get_run', 'answer_run', 'stop_run', 'inspect_trace'];
  const { tools } = await s.client.listTools();
  assert.deepEqual(tools.map((x) => x.name), expected);
  assert.deepEqual(expected, EXPECTED_TOOLS.slice(0, 8), 'the first eight of the full list');

  // The instructions describe what is there, and say once what is off and who turns it on.
  const instructions = s.client.getInstructions() ?? '';
  assert.match(instructions, /`run_tests`/);
  assert.match(instructions, /The device \([^)]*\) and debug \([^)]*\) tool groups are off on this server: the user turns them on with `--tools` in this server's entry of the MCP client's config\./);
  for (const tool of EXPECTED_TOOLS.slice(8)) assert.ok(!instructions.includes(tool), `${tool} is not named`);

  const { out: info } = await call<{ tools: string[]; groups: { name: string; enabled: boolean; tools: string[] }[] }>(s, 'get_server_info', {});
  assert.deepEqual(info.tools, expected);
  assert.deepEqual(info.groups.map((g) => [g.name, g.enabled]), [['tests', true], ['device', false], ['debug', false]]);
  assert.deepEqual(info.groups.flatMap((g) => g.tools), EXPECTED_TOOLS.slice(2), 'the tools of every group, on or off');

  // A tool of a group that is off is not registered: the protocol's unknown-tool error, no device leased.
  for (const name of ['acquire_device', 'observe_device', 'get_app_logs']) {
    await assert.rejects(
      s.client.callTool({ name, arguments: {} }),
      (err: unknown) => err instanceof Error && (err as { code?: number }).code === -32602 && err.message.includes(`Tool ${name} not found`),
      name,
    );
  }
  assert.deepEqual(s.pool(), []);

  // What is on works as on a full server: a run from start to verdict.
  const { out: started } = await call<RunStatus>(s, 'run_tests', { tests: ['pass'] });
  const status = await untilDone(s, started.runId);
  assert.equal(status.outcome, 'passed');
  assert.deepEqual(s.pool().filter((e) => e.event === 'acquire' || e.event === 'release').map((e) => e.event), ['acquire', 'release']);

  await s.client.close();
  assert.deepEqual(await s.exited, { code: EXIT_OK, signal: null });
  assert.deepEqual(s.transport.notJsonRpc, [], 'every stdout line is a JSON-RPC message');
  assert.match(s.stderr(), /serving MCP on stdio \(tool groups: tests\)/);
  assertNoSecret(s);
});

test('stdio e2e: run_tests returns a run id at once, get_run polls it to done, inspect_trace picks the failing step and sends its screenshot inline', TIMEOUT, async (t) => {
  const ws = workspace(t);
  const s = await serve(t, ws);
  const { out: started } = await call<RunStatus>(s, 'run_tests', { suite: 'smoke' });
  assert.match(started.runId, RUN_ID);
  assert.equal(started.state, 'running', 'it returns before the run ends');
  assert.equal(started.exitCode, null);
  assert.equal(started.artifactsDir, `artifacts/mcp/${started.runId}`);

  const status = await untilDone(s, started.runId);
  assert.equal(status.outcome, 'failed');
  assert.equal(status.exitCode, 1);
  assert.deepEqual(status.tests.map((x) => [x.id, x.status, x.file]), [['pass', 'passed', '.apollo/tests/pass.yaml'], ['fail', 'failed', '.apollo/tests/fail.yaml']]);
  assert.match(status.tests[1]!.message ?? '', /an error banner is shown/);
  assert.deepEqual(status.totals, { tests: 2, passed: 1, flaky: 0, failed: 1, errors: 0, skipped: 0, platformSkipped: 0 });
  assert.ok(status.cost.limitUsd > 0, 'every run has a cost limit');
  assert.ok(existsSync(path.join(ws.root, status.reports!.json)), 'summary.json is written');

  // No step given: the first step that did not pass, with the screen it saw.
  const { out: trace, result } = await call<TraceResult>(s, 'inspect_trace', { runId: status.runId, testId: 'fail' });
  assert.equal(trace.runState, 'done');
  assert.equal(trace.test.status, 'failed');
  assert.equal(trace.test.verdict?.source, 'step');
  assert.deepEqual(trace.steps.map((x) => [x.index, x.status, x.verdict?.source]), [[0, 'passed', 'step'], [1, 'failed', 'step']]);
  assert.match(trace.steps[1]!.failureReason ?? '', /an error banner is shown/);
  assert.equal(trace.step?.index, 1);
  assert.equal(trace.step?.why, 'not-passed');
  assert.ok(trace.step?.observation?.elements.some((line) => /button "Next"/.test(line)), JSON.stringify(trace.step?.observation));
  const shot = trace.step?.screenshot;
  assert.match(shot?.path ?? '', new RegExp(`^artifacts/mcp/${status.runId}/tests/fail/screenshot-\\d{4}\\.png$`));
  assert.equal(shot?.inline, false, 'not sent unless asked');
  assert.equal(images(result).length, 0);

  // Asked for: under the 1.5 MiB cap, it comes inline as an image block with the file's bytes.
  const { out: withShot, result: withImage } = await call<TraceResult>(s, 'inspect_trace', { runId: status.runId, testId: 'fail', includeScreenshot: true });
  assert.equal(withShot.step?.screenshot?.inline, true);
  const [image] = images(withImage);
  assert.ok(image && image.type === 'image');
  assert.equal(image.mimeType, 'image/png');
  assert.deepEqual(Buffer.from(image.data, 'base64'), readFileSync(path.join(ws.root, shot!.path!)));

  // A step can be picked; a path out of the run is refused.
  assert.equal((await call<TraceResult>(s, 'inspect_trace', { runId: status.runId, testId: 'fail', step: 0 })).out.step?.why, 'requested');
  await refused(s, 'inspect_trace', { runId: '../../etc', testId: 'fail' }, /runId|nvalid/);

  await s.client.close();
  assert.deepEqual(await s.exited, { code: EXIT_OK, signal: null });
  const pool = s.pool();
  assert.deepEqual(pool.map((e) => e.event), ['createPool', 'acquire', 'release', 'acquire', 'release', 'releaseAll']);
  assert.deepEqual(s.transport.notJsonRpc, []);
  assertNoSecret(s);
});

test('stdio e2e: a step that typed a secret: its screenshot is withheld and the value is in no result', TIMEOUT, async (t) => {
  const ws = workspace(t);
  const s = await serve(t, ws);
  const { out: started } = await call<RunStatus>(s, 'run_tests', { tests: ['secret'] });
  const status = await untilDone(s, started.runId);
  assert.equal(status.outcome, 'passed', JSON.stringify(status.tests));
  const { out: trace, result } = await call<TraceResult>(s, 'inspect_trace', { runId: status.runId, testId: 'secret', step: 0, includeScreenshot: true });
  assert.equal(trace.steps[0]?.status, 'passed');
  assert.equal(images(result).length, 0, 'no screenshot of a step whose records hold a secret');
  assert.equal(trace.step?.screenshot?.inline, false);
  assert.match(trace.step?.screenshot?.note ?? '', /secret/);
  assert.ok(trace.step?.actions.some((a) => /input_text/.test(a.text)), JSON.stringify(trace.step?.actions));
  await s.client.close();
  assert.deepEqual(await s.exited, { code: EXIT_OK, signal: null });
  assertNoSecret(s);
});

/** What answer_run returns. */
interface Answered {
  state: string;
  outcome: string | null;
  results: { id: string; status: string; message: string | null }[];
  question: RunStatus['question'];
}

/** The [index] of the element a question's prompt lists with `label`. */
function indexIn(prompt: string, label: RegExp): number {
  const line = prompt.split('\n').find((l) => /^\[\d+\]/.test(l) && label.test(l));
  const index = /^\[(\d+)\]/.exec(line ?? '')?.[1];
  assert.ok(index !== undefined, `no element ${String(label)} in: ${prompt}`);
  return Number(index);
}

test('stdio e2e: with no model and no API key the calling agent answers: tests pass, fail and type a secret it never sees', TIMEOUT, async (t) => {
  const ws = workspace(t);
  const s = await serve(t, ws, 1, 'tests', true);
  const think = { plan: '[→ step]', think: 'I look at the screen' };
  const { out: started, result: first } = await call<RunStatus>(s, 'run_tests', { tests: ['pass', 'fail', 'secret'], waitS: 20 });
  assert.equal(started.request.model, 'host');
  assert.equal(started.state, 'running');
  assert.match(started.log.join('\n'), /the agent that started this run answers for it/);
  assert.match(started.next, /call answer_run with runId "[^"]+", questionId "q1"/);
  let question = started.question!;
  assert.equal(question.role, 'planner');
  assert.match(question.instructions ?? '', /It must validate against this JSON Schema/);
  assert.match(question.prompt, /Goal:\nTap Next/);
  assert.match(question.prompt, /\[image 1\]/);
  assert.equal(images(first).length, 1, 'the screenshot is attached');

  // An answer that does not fit: refused with the reason, and the question stays open.
  await refused(s, 'answer_run', { runId: started.runId, questionId: 'q1', answer: { decision: 'tap it' } }, /^invalid: .*still open.*schema/s);
  await refused(s, 'answer_run', { runId: started.runId, questionId: 'q99', answer: {} }, /^not_found: question q99 is not open; the run waits for the answer to q1/);
  const { out: again, result: againResult } = await call<RunStatus>(s, 'get_run', { runId: started.runId });
  assert.deepEqual([again.question?.id, again.question?.instructions], ['q1', question.instructions], 'get_run repeats the question in full');
  assert.equal(images(againResult).length, 1);

  const seen: { test: string; goal: string; prompt: string; images: number }[] = [];
  let answered: Answered | undefined;
  let sent = 1;
  for (let turn = 0; turn < 20 && (answered === undefined || answered.question); turn++) {
    const { test: id, prompt } = question;
    const goal = /Goal:\n(.*)/.exec(prompt)![1]!;
    seen.push({ test: id, goal, prompt, images: sent });
    const acted = !prompt.includes('(none: this is the first turn)');
    const decision = acted
      ? { status: 'done', reason: 'the screen shows it' }
      : goal === 'Tap Next again'
        ? { status: 'failed', reason: 'an error banner is shown' }
        : id === 'secret'
          ? { status: 'act', action: { type: 'input_text', text: '${secrets.pin}', target: { description: 'the PIN field', index: indexIn(prompt, /PIN/) } } }
          : { status: 'act', action: { type: 'tap', target: { description: 'the Next button', index: indexIn(prompt, /"Next"/) } } };
    const answer = { ...think, decision };
    // Hosts that send objects as strings are understood too.
    const { out, result } = await call<Answered>(s, 'answer_run', { runId: started.runId, questionId: question.id, answer: turn === 0 ? JSON.stringify(answer) : answer, waitS: 20 });
    answered = out;
    sent = images(result).length;
    if (out.question) {
      question = out.question;
      assert.equal(question.instructions, null, 'the same instructions are sent once');
    }
  }
  assert.deepEqual([answered?.state, answered?.outcome], ['done', 'failed']);
  assert.deepEqual(answered!.results.map((r) => [r.id, r.status]), [['pass', 'passed'], ['fail', 'failed'], ['secret', 'passed']]);
  assert.match(answered!.results[1]!.message ?? '', /an error banner is shown/);

  // The step typed the PIN from its placeholder, and the screen that showed it was described, not sent.
  const typed = seen.find((q) => q.test === 'secret' && !q.prompt.includes('first turn'))!;
  assert.match(typed.prompt, /\[image not sent: the screen shows a secret value\. Every text on that screen: .*Count: 0.*\$\{secrets\.pin\}/);
  assert.equal(typed.images, (typed.prompt.match(/\[image \d/g)?.length ?? 0), 'the images sent are the ones the prompt names');

  const status = await untilDone(s, started.runId);
  assert.deepEqual([status.outcome, status.exitCode, status.cost.usedUsd, status.question], ['failed', 1, 0, null]);
  assert.ok(existsSync(path.join(ws.root, status.reports!.junit)));
  await refused(s, 'answer_run', { runId: started.runId, questionId: 'q1', answer: {} }, /^not_found: run .* has ended/);

  // stop_run ends a run that waits for an answer.
  const { out: waiting } = await call<RunStatus>(s, 'run_tests', { tests: ['slow'], waitS: 20 });
  assert.equal(waiting.question?.test, 'slow');
  const { out: stopped } = await call<RunStatus>(s, 'stop_run', { runId: waiting.runId, waitS: 20 });
  assert.deepEqual([stopped.state, stopped.outcome, stopped.question], ['done', 'stopped', null]);
  assert.equal(s.pool().filter((e) => e.event === 'release').length, 4, 'every device was released');
  assertNoSecret(s);
});

test('stdio e2e: an unknown argument is a tool error and the tool does not run', TIMEOUT, async (t) => {
  const ws = workspace(t);
  const s = await serve(t, ws);
  await refused(s, 'run_tests', { tests: ['pass'], allow: { other_apps: true } }, /allow|nrecognized|unknown/i);
  await refused(s, 'get_server_info', { verbose: true }, /verbose|nrecognized|unknown/i);
  await refused(s, 'acquire_device', { app: SHOP_APP, force: true }, /force|nrecognized|unknown/i);
  // Nothing ran: no run, no device, no run dir.
  await refused(s, 'get_run', {}, /no run/i);
  assert.ok(!existsSync(path.join(ws.root, 'artifacts')), 'no run dir');
  assert.deepEqual(s.pool(), []);
  await s.client.close();
  assert.deepEqual(await s.exited, { code: EXIT_OK, signal: null });
});

test('stdio e2e: stop_run ends a long run cancelled: the step ends, the reports are written, the device is released', TIMEOUT, async (t) => {
  const ws = workspace(t);
  const s = await serve(t, ws);
  const { out: started } = await call<RunStatus>(s, 'run_tests', { tests: ['slow', 'pass'] });
  const running = await untilRun(s, started.runId, 'the slow step to run', (x) => x.progress.running.length > 0);
  assert.deepEqual(running.progress.running.map((r) => [r.id, r.step, r.text]), [['slow', 0, 'Wait for the slow screen']]);
  const { out: stopped } = await call<RunStatus>(s, 'stop_run', { runId: started.runId, waitS: 10 });
  assert.equal(stopped.state, 'done');
  assert.equal(stopped.outcome, 'stopped');
  assert.deepEqual(stopped.tests.map((x) => [x.id, x.status]), [['slow', 'error'], ['pass', 'skipped']], 'no other test started');
  assert.ok(stopped.reports && existsSync(path.join(ws.root, stopped.reports.json)), 'the reports are written');
  assert.deepEqual(s.pool().map((e) => e.event), ['createPool', 'acquire', 'release'], 'the device is released, the pool kept');
  await s.client.close();
  assert.deepEqual(await s.exited, { code: EXIT_OK, signal: null });
  assert.equal(s.pool().at(-1)?.event, 'releaseAll');
});

interface Check {
  id: string;
  status: 'ok' | 'warn' | 'fail' | 'skip';
  summary: string;
  fix: string | null;
  platform: string | null;
}

test('stdio e2e: diagnose_setup on a host with no adb says so and how to install it', TIMEOUT, async (t) => {
  const ws = workspace(t);
  const s = await serve(t, ws);
  const { out } = await call<{ ok: boolean; checks: Check[]; next: string }>(s, 'diagnose_setup', { platform: 'android' });
  const byId = Object.fromEntries(out.checks.map((c) => [c.id, c]));
  assert.equal(out.ok, false);
  assert.equal(byId.adb?.status, 'fail');
  assert.match(byId.adb?.summary ?? '', /adb was not found/);
  assert.match(byId.adb?.fix ?? '', /Install the Android SDK platform-tools/);
  assert.match(out.next, /Fix the failed checks/);
  assert.equal(out.checks.filter((c) => c.platform === 'ios').length, 0);
  for (const c of out.checks) assert.ok(['ok', 'warn', 'fail', 'skip'].includes(c.status), `${c.id}: ${c.status}`);
  assert.deepEqual(s.pool(), [], 'diagnose_setup leases no device');
  await s.client.close();
  assert.deepEqual(await s.exited, { code: EXIT_OK, signal: null });
  assertNoSecret(s);
});

interface Observed {
  session: string;
  observation: { seq: number; foregroundApp: string; elements: string };
  screenshot: { sent: boolean } | null;
}

/** The [index] of the element list line holding `needle`. */
function indexOf(elements: string, needle: string): number {
  const line = elements.split('\n').find((l) => l.includes(needle));
  assert.ok(line, `no element with ${needle} in:\n${elements}`);
  return Number(/^\[(\d+)\]/.exec(line)![1]);
}

test('stdio e2e: host mode drives the fake device with no model: acquire_device, observe_device, act_on_device, a placeholder refused, release_device', TIMEOUT, async (t) => {
  const ws = workspace(t);
  const s = await serve(t, ws);
  const { out: listed } = await call<{ devices: { id: string; state: string; inUse: string | null }[] }>(s, 'list_devices', {});
  assert.deepEqual(listed.devices.map((d) => [d.id, d.state, d.inUse]), [['emulator-5554', 'ready', null]]);
  const { out: acquired } = await call<{ session: string; device: { id: string }; appIds: string[] }>(s, 'acquire_device', { app: SHOP_APP });
  const session = acquired.session;
  assert.equal(acquired.device.id, 'emulator-5554');
  assert.deepEqual(acquired.appIds, [SHOP_APP]);

  const { out: seen, result } = await call<Observed>(s, 'observe_device', { session });
  assert.equal(seen.observation.foregroundApp, SHOP_APP);
  assert.match(seen.observation.elements, /"Count: 0"/);
  assert.equal(seen.screenshot?.sent, true);
  assert.equal(images(result).length, 1, 'the screenshot is an image block');

  const next = indexOf(seen.observation.elements, '"Next"');
  const { out: tapped } = await call<{ performed: string[]; error: string | null; observation: Observed['observation'] }>(s, 'act_on_device', { session, action: { type: 'tap', target: { index: next } } });
  assert.equal(tapped.error, null);
  assert.equal(tapped.performed.length, 1);
  assert.match(tapped.observation.elements, /"Count: 1"/);

  // Host mode types no secrets: refused before anything reaches the device.
  const pin = indexOf(tapped.observation.elements, 'hint="PIN"');
  await refused(s, 'act_on_device', { session, action: { type: 'input_text', text: '${secrets.pin}', target: { index: pin } } }, /run_tests/);
  const { out: after } = await call<Observed>(s, 'observe_device', { session, includeScreenshot: false });
  assert.doesNotMatch(after.observation.elements, /secrets|\*\*\*/, 'nothing was typed');

  // A run cannot take the device the session holds.
  await refused(s, 'run_tests', { tests: ['pass'] }, /release_device/);

  const { out: released } = await call<{ device: string | null }>(s, 'release_device', { session });
  assert.equal(released.device, 'emulator-5554');
  assert.deepEqual(s.pool().map((e) => e.event), ['createPool', 'acquire', 'release']);
  await refused(s, 'observe_device', { session }, /has ended/);
  await s.client.close();
  assert.deepEqual(await s.exited, { code: EXIT_OK, signal: null });
  assert.equal(s.pool().at(-1)?.event, 'releaseAll');
  assertNoSecret(s);
});

test('stdio e2e: the host closes stdin mid-run: the run is cancelled, its device released and the pool shut down before the server exits 0', TIMEOUT, async (t) => {
  const ws = workspace(t);
  const s = await serve(t, ws);
  const { out: started } = await call<RunStatus>(s, 'run_tests', { tests: ['slow'] });
  await untilRun(s, started.runId, 'the slow step to run', (x) => x.progress.running.length > 0);
  const closedAt = Date.now();
  s.proc.stdin.end();
  assert.deepEqual(await s.exited, { code: EXIT_OK, signal: null });
  assert.ok(Date.now() - closedAt < 6_000, 'it waited at most 5 s for the run to clean up');
  assert.deepEqual(s.pool().map((e) => e.event), ['createPool', 'acquire', 'release', 'releaseAll'], 'released before the pool, the pool before the exit');
  assert.deepEqual(s.pool().at(-1)?.leased, []);
  assert.match(s.stderr(), new RegExp(`run ${started.runId} ended: exit code 4 \\(stopped, cancelled\\)`));
  const summary = JSON.parse(readFileSync(path.join(ws.root, started.artifactsDir, 'summary.json'), 'utf8')) as { tests: { id: string; status: string }[] };
  assert.deepEqual(summary.tests.map((x) => [x.id, x.status]), [['slow', 'error']]);
});

test('stdio e2e: SIGTERM with a run and a host session open: both end, their devices are released, then the pool, and the server exits 143', POSIX_SIGNALS, async (t) => {
  const ws = workspace(t);
  // Two devices: the host session holds one, the run gets the other.
  const s = await serve(t, ws, 2);
  const { out: acquired } = await call<{ session: string; device: { id: string } }>(s, 'acquire_device', { app: SHOP_APP });
  await call<Observed>(s, 'observe_device', { session: acquired.session, includeScreenshot: false });
  const { out: started } = await call<RunStatus>(s, 'run_tests', { tests: ['slow'] });
  await untilRun(s, started.runId, 'the slow step to run', (x) => x.progress.running.length > 0);
  s.proc.kill('SIGTERM');
  assert.deepEqual(await s.exited, { code: EXIT_SIGTERM, signal: null });
  const pool = s.pool();
  assert.deepEqual(pool.map((e) => e.event), ['createPool', 'acquire', 'acquire', 'release', 'release', 'releaseAll']);
  assert.deepEqual(pool.filter((e) => e.event === 'release').map((e) => e.device).sort(), ['emulator-5554', 'emulator-5556']);
  assert.deepEqual(pool.at(-1)?.leased, [], 'nothing was still leased when the pool was released');
  assert.match(s.stderr(), /shutting down: SIGTERM/);
  assert.match(s.stderr(), new RegExp(`run ${started.runId} ended: exit code 4 \\(stopped, cancelled\\)`));
  assertNoSecret(s);
});
