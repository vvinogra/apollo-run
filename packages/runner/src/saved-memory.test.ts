// Remembered values in what a run saves (appolo-gqi.6 review): every attempt of a test masked with
// the values all its attempts remembered (runSuite + jsonlSink's remask), a sink finished after a
// runner error still masked, the network summary and HAR masked, a video of an attempt whose
// screenshot was withheld not kept, a rewrite that survives short writes, and values with quotes,
// backslashes and non-ASCII characters through the rewrite.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FakeApp, PLANNER_MODEL, SHOP_APP, fakeLlm, reply, type FakeAppSpec, type FakeStep } from '@appolo/agent/testing';
import type { UiNode } from '@appolo/devices';
import type { CompiledTest, ResolvedStep } from '@appolo/spec';
import { RunBudget } from './budget.js';
import { TestMemory } from './memory.js';
import { runSuite, type RunSuiteInput } from './run-suite.js';
import { runTest, type NetworkCaptureHook, type NetworkSummary, type TestEvent, type TestResult } from './run-test.js';
import { EVENTS_FILE, jsonlSink } from './sink.js';

const CODE = '555666';
const URL_WITH_CODE = `https://api.example.com/pair?code=${CODE}`;

/** Home has a Next button; the pairing screen shows the code. */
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
          { key: 'code', className: 'android.widget.TextView', id: 'pair_code', text: CODE, bounds: { x: 0, y: 200, width: 1080, height: 120 } },
        ],
      },
    },
  };
}
const NEXT = new FakeApp(pairingApp()).find('next').index;
const base = { plan: '[→ step]', think: 'thinking' };
const tap = (): FakeStep => reply({ ...base, decision: { status: 'act', action: { type: 'tap', target: { description: 'the Next button', index: NEXT } } } });
const done = (): FakeStep => reply({ ...base, decision: { status: 'done', reason: 'done' } });
const failed = (reason: string): FakeStep => reply({ ...base, decision: { status: 'failed', reason } });

const source = { file: 'tests/pair.yaml', flows: [] };
const act = (text: string): ResolvedStep => ({ kind: 'action', text, source });
const remember = (as: string, selector: string): ResolvedStep => ({ kind: 'remember', as, selector, source });

/** Open the pairing screen, remember its code, look at it again. */
function pairTest(retries: number): CompiledTest {
  return {
    id: 'pair', name: 'pair', file: 'tests/pair.yaml', relativePath: 'pair.yaml', tags: [], retries,
    setup: [], steps: [act('Open the pairing screen'), remember('code', 'id:pair_code'), act('Check the code')],
    expected_state: [], teardown: [], secrets: [], memory: ['code'],
  };
}

async function tempDir(t: { after(fn: () => Promise<void>): void }): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'appolo-saved-memory-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

type Line = { type: string; index?: number; memoryMasked?: boolean; result?: { status: string; message: string }; event?: { type: string; observation?: { screenshot: { file?: string; omitted?: string } } } };

async function lines(file: string): Promise<{ raw: string; lines: Line[] }> {
  const raw = await readFile(file, 'utf8');
  return { raw, lines: raw.trim().split('\n').map((l) => JSON.parse(l) as Line) };
}

/** A capture that writes a HAR holding a request for the code, through the test's scrub (as @appolo/network does). */
function harCapture(dir: string): NetworkCaptureHook {
  return {
    start: async () => ({
      finish: async (scrub): Promise<NetworkSummary> => {
        const har = { log: { version: '1.2', creator: { name: 'test', version: '1' }, entries: [{ request: { method: 'GET', url: scrub(URL_WITH_CODE), headers: [] }, response: { status: 200, headers: [] }, time: 5 }] } };
        await writeFile(path.join(dir, 'network.har'), `${JSON.stringify(har, null, 2)}\n`);
        return { har: 'network.har', total: 1, failed: 0, slowest: [{ method: 'GET', url: scrub(URL_WITH_CODE), status: 200, timeMs: 5 }], byHost: { 'api.example.com': 1 } };
      },
    }),
  };
}

function suite(dir: string, scripts: FakeStep[][], extra: Partial<RunSuiteInput> = {}): RunSuiteInput {
  let attempt = 0;
  return {
    suiteName: 'smoke',
    tests: [pairTest(1)],
    artifactsDir: path.join(dir, 'artifacts'),
    acquireDriver: async () => ({ driver: new FakeApp(pairingApp()), platform: 'android', release: () => {} }),
    llm: (meter) => fakeLlm({ planner: [...scripts[Math.min(attempt++, scripts.length - 1)]!] }, { meter }).llm,
    sink: (_test, d) => jsonlSink(d),
    networkCapture: (_test, d) => harCapture(d),
    testOptions: { appIds: [SHOP_APP], graceMs: 50 },
    ...extra,
  };
}

test('cross-attempt: an attempt that failed while the code was on screen, before its remember step, is masked with the value a later attempt remembered', async (t) => {
  const dir = await tempDir(t);
  const out = await runSuite(suite(dir, [[tap(), failed(`the code ${CODE} is shown but nothing else`)], [tap(), done(), done()]]));
  assert.equal(out.exitCode, 0, JSON.stringify(out.results));
  const r = out.results[0]!;
  assert.deepEqual([r.status, r.flaky, r.attempts], ['passed', true, 2]);
  assert.deepEqual(r.flakyFailures, ['step 1 (Open the pairing screen): the code ${memory.code} is shown but nothing else'], 'the earlier attempt\'s message is masked too');

  const first = path.join(dir, 'artifacts', 'tests', 'pair');
  const second = path.join(dir, 'artifacts', 'attempts', '2', 'pair');
  for (const attemptDir of [first, second]) {
    const { raw, lines: all } = await lines(path.join(attemptDir, EVENTS_FILE));
    assert.ok(!raw.includes(CODE), `${attemptDir}: ${raw.match(/.{60}555666.{20}/)?.[0]}`);
    assert.equal(all.at(-1)?.type, 'result');
    assert.equal(all.at(-1)?.memoryMasked, true, `${attemptDir} is marked masked`);
    // The screens of the pairing screen showed the code as text: withheld and deleted.
    const shots = all.filter((l) => l.event?.type === 'observe').map((l) => l.event!.observation!.screenshot);
    assert.ok(shots.some((s) => s.omitted === 'memory'), JSON.stringify(shots));
    const onDisk = (await readdir(attemptDir)).filter((n) => n.startsWith('screenshot-'));
    assert.deepEqual(onDisk.sort(), shots.flatMap((s) => (s.file ? [s.file] : [])).sort());
    // The HAR: attempt 1 wrote it with an empty memory, so with the code in clear; masked now.
    const har = await readFile(path.join(attemptDir, 'network.har'), 'utf8');
    assert.ok(!har.includes(CODE) && har.includes('code=${memory.code}'), har);
  }
  const failedLine = (await lines(path.join(first, EVENTS_FILE))).lines.at(-1)!;
  assert.equal(failedLine.result?.status, 'failed');
  // The reports: no value, and no withheld screenshot listed.
  const summary = await readFile(out.reports!.json, 'utf8');
  const junit = await readFile(out.reports!.junit, 'utf8');
  assert.ok(!summary.includes(CODE) && !junit.includes(CODE));
  const listed = (JSON.parse(summary) as { tests: { artifacts?: string[] }[] }).tests[0]!.artifacts ?? [];
  for (const f of listed.filter((a) => /screenshot-/.test(a))) assert.ok(existsSync(f), `listed artifact ${f} exists`);
});

test('cross-attempt: a single attempt, or attempts that remembered nothing new, are not rewritten again', async (t) => {
  const dir = await tempDir(t);
  const remasked: string[] = [];
  const input = suite(dir, [[tap(), done(), done()]]);
  input.sink = (_test, d) => {
    const sink = jsonlSink(d);
    return { ...sink, remask: (redact) => { remasked.push(d); return sink.remask!(redact); } };
  };
  const out = await runSuite(input);
  assert.equal(out.results[0]!.status, 'passed');
  assert.deepEqual(remasked, []);
});

test('runner error after a remember step: runSuite finishes the sink with the attempt\'s memory, so the stored events are masked', async (t) => {
  const dir = await tempDir(t);
  const input = suite(dir, [[tap(), done(), done()]]);
  input.tests = [pairTest(0)];
  // A capture summary whose field throws when runTest reads it, after every step: a programmer error.
  input.networkCapture = () => ({
    start: async () => ({
      finish: async () => ({ total: 0, failed: 0, slowest: [], byHost: {}, get proxyReset(): false { throw new Error('summary exploded'); } }) as NetworkSummary,
    }),
  });
  await assert.rejects(runSuite(input), /summary exploded/);
  const { raw, lines: all } = await lines(path.join(dir, 'artifacts', 'tests', 'pair', EVENTS_FILE));
  assert.ok(all.some((l) => l.type === 'step-end'), 'the steps ran');
  assert.ok(!raw.includes(CODE), raw.match(/.{60}555666.{20}/)?.[0]);
  const last = all.at(-1)!;
  assert.deepEqual([last.type, last.result?.status, last.memoryMasked], ['result', 'error', true]);
  assert.match(last.result?.message ?? '', /runner error: summary exploded/);
});

test('runner error before any remember step: the fallback finish does not claim masking', async (t) => {
  const dir = await tempDir(t);
  const input = suite(dir, [[tap(), done(), done()]]);
  input.tests = [{ ...pairTest(0), steps: [act('Open the pairing screen')], memory: [] }];
  input.networkCapture = () => ({
    start: async () => ({
      finish: async () => ({ total: 0, failed: 0, slowest: [], byHost: {}, get proxyReset(): false { throw new Error('summary exploded'); } }) as NetworkSummary,
    }),
  });
  await assert.rejects(runSuite(input), /summary exploded/);
  const last = (await lines(path.join(dir, 'artifacts', 'tests', 'pair', EVENTS_FILE))).lines.at(-1)!;
  assert.equal(last.memoryMasked, undefined);
});

test('network: the summary runTest reports is masked even when the capture quotes a remembered value unmasked', async () => {
  const run = new RunBudget();
  const t = pairTest(0);
  const finished: TestResult[] = [];
  const r = await runTest({
    test: t,
    driver: new FakeApp(pairingApp()),
    llm: (meter) => fakeLlm({ planner: [tap(), done(), done()] }, { meter }).llm,
    budget: run.startTest(t),
    sink: { finish: (res) => { finished.push(res); } },
    appIds: [SHOP_APP],
    graceMs: 50,
    // Ignores scrub: the summary holds the URL as the app sent it.
    networkCapture: { start: async () => ({ finish: async () => ({ total: 1, failed: 0, slowest: [{ method: 'GET', url: URL_WITH_CODE, status: 200, timeMs: 5 }], byHost: { 'api.example.com': 1 } }) }) },
  });
  assert.equal(r.status, 'passed', r.message);
  assert.equal(r.network?.slowest[0]?.url, 'https://api.example.com/pair?code=${memory.code}');
  assert.ok(!JSON.stringify(finished).includes(CODE));
});

// ---- jsonlSink on its own ----

const shot = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, n]);
const uiNode = (text: string): UiNode => ({ index: 1, role: 'android.widget.TextView', bounds: { x: 0, y: 0, width: 10, height: 10 }, enabled: true, children: [], text });
const observe = (index: number, n: number, text: string): TestEvent => ({
  type: 'agent', index,
  event: { type: 'observe', hash: 'h', observation: { screenshot: shot(n), hierarchy: [uiNode(text)], foregroundApp: 'com.example.app', takenAt: 0 } },
});
const plan = (index: number, think: string): TestEvent => ({
  type: 'agent', index,
  event: { type: 'plan', decision: { plan: 'p', think, decision: { status: 'done', reason: think } }, modelId: PLANNER_MODEL },
} as unknown as TestEvent);
const result = { testId: 't', status: 'passed', message: 'ok' } as unknown as TestResult;
const memoryOf = (value: string): TestMemory => {
  const m = new TestMemory();
  m.set('code', value);
  return m;
};

test('video: an attempt one of whose screenshots was withheld for a remembered value keeps no video; the event says omitted memory', async (t) => {
  const dir = await tempDir(t);
  const warnings: string[] = [];
  const sink = jsonlSink(dir, { warn: (m) => warnings.push(m) });
  assert.equal(sink.handlesVideo, true);
  await writeFile(path.join(dir, '.video.mp4.part'), 'frames');
  sink.onEvent!(observe(0, 1, `Code: ${CODE}`));
  sink.onEvent!(observe(1, 2, 'Next'));
  sink.onEvent!({ type: 'video', file: 'video.mp4', startRequestedAt: 1, startedAt: 2, stopRequestedAt: 3, stoppedAt: 4 } as TestEvent);
  const memory = memoryOf(CODE);
  await sink.finish(result, { redactMemory: (x) => memory.redact(x) });
  assert.deepEqual(warnings, []);
  assert.deepEqual((await readdir(dir)).sort(), [EVENTS_FILE, 'screenshot-0002.png']);
  const { lines: all } = await lines(path.join(dir, EVENTS_FILE));
  const video = all.find((l) => l.type === 'video') as Record<string, unknown>;
  assert.equal(video.file, undefined);
  assert.equal(video.omitted, 'memory');
  assert.ok(!sink.artifacts!().some((f) => f.endsWith('video.mp4')));

  // An attempt whose screenshots all stayed (the value was in no hierarchy) keeps its video.
  const kept = path.join(dir, 'kept');
  const other = jsonlSink(kept);
  await writeFile(path.join(kept, '.video.mp4.part'), 'frames');
  other.onEvent!(plan(0, `I see ${CODE}`));
  other.onEvent!(observe(0, 1, 'Next'));
  other.onEvent!({ type: 'video', file: 'video.mp4', startRequestedAt: 1, startedAt: 2, stopRequestedAt: 3, stoppedAt: 4 } as TestEvent);
  await other.finish(result, { redactMemory: (x) => memory.redact(x) });
  assert.equal(existsSync(path.join(kept, 'video.mp4')), true);
  assert.ok(!(await readFile(path.join(kept, EVENTS_FILE), 'utf8')).includes(CODE));
});

test('rewrite: a short write is continued, never leaving a truncated events.jsonl', async (t) => {
  const dir = await tempDir(t);
  const sink = jsonlSink(dir);
  for (let i = 0; i < 5; i++) sink.onEvent!(plan(i, `step ${i} sees ${CODE} on the screen, a fairly long line of reasoning`));
  const memory = memoryOf(CODE);
  const original = fs.writeSync;
  // Every write of more than 7 bytes writes 7: what a full disk or a signal can do to writeSync.
  mock.method(fs, 'writeSync', (fd: number, data: unknown, ...rest: unknown[]) => {
    if (typeof data === 'string') return original(fd, Buffer.from(data, 'utf8'), 0, Math.min(Buffer.byteLength(data), 7));
    const [offset, length] = rest as [number, number];
    return original(fd, data as Uint8Array, offset, Math.min(length, 7));
  });
  syncBuiltinESMExports();
  try {
    await sink.finish(result, { redactMemory: (x) => memory.redact(x) });
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
  const { raw, lines: all } = await lines(path.join(dir, EVENTS_FILE));
  assert.equal(all.length, 6);
  assert.equal(all.at(-1)?.memoryMasked, true);
  assert.ok(!raw.includes(CODE) && raw.includes('step 4 sees ${memory.code} on the screen'));
});

test('rewrite: a value with a quote, a backslash and non-ASCII characters is masked in every line, and its screenshot withheld', async (t) => {
  const dir = await tempDir(t);
  const VALUE = 'Zürich "7\\b" ünïcode—✓';
  const sink = jsonlSink(dir);
  sink.onEvent!(observe(0, 1, `Your code: ${VALUE}`));
  sink.onEvent!(plan(0, `The screen says ${VALUE}`));
  sink.onEvent!(observe(1, 2, 'Next'));
  const before = await readFile(path.join(dir, EVENTS_FILE), 'utf8');
  assert.ok(before.includes(JSON.stringify(VALUE).slice(1, -1)), 'written JSON-escaped');
  const memory = memoryOf(VALUE);
  await sink.finish(result, { redactMemory: (x) => memory.redact(x) });
  const { raw, lines: all } = await lines(path.join(dir, EVENTS_FILE));
  assert.ok(!raw.includes(VALUE) && !raw.includes(JSON.stringify(VALUE).slice(1, -1)) && !raw.includes('ünïcode'), raw);
  assert.ok(raw.includes('Your code: ${memory.code}') && raw.includes('The screen says ${memory.code}'));
  const shots = all.filter((l) => l.event?.type === 'observe').map((l) => l.event!.observation!.screenshot);
  assert.deepEqual(shots, [{ omitted: 'memory', bytes: 5 }, { file: 'screenshot-0002.png', bytes: 5 }]);
  assert.equal(all.at(-1)?.memoryMasked, true);
});

test('remask: masks a finished attempt again with values it never had, without touching one that holds none', async (t) => {
  const dir = await tempDir(t);
  const sink = jsonlSink(dir);
  sink.onEvent!(observe(0, 1, `Code: ${CODE}`));
  sink.onEvent!(plan(0, 'nothing to see'));
  await sink.finish({ ...result, status: 'failed', message: `step 1: shows ${CODE}` } as TestResult);
  assert.ok((await readFile(path.join(dir, EVENTS_FILE), 'utf8')).includes(CODE), 'no memory: finish leaves it');
  assert.equal(sink.artifacts!().filter((f) => f.endsWith('.png')).length, 1);
  const union = memoryOf(CODE);
  await sink.remask!((x) => union.redact(x));
  const { raw, lines: all } = await lines(path.join(dir, EVENTS_FILE));
  assert.ok(!raw.includes(CODE));
  assert.equal(all.at(-1)?.memoryMasked, true);
  assert.equal(all.at(-1)?.result?.message, 'step 1: shows ${memory.code}');
  assert.deepEqual(await readdir(dir), [EVENTS_FILE]);
  assert.equal(sink.artifacts!().filter((f) => f.endsWith('.png')).length, 0, 'the withheld screenshot is no longer listed');
});

test('TestMemory.union masks every attempt\'s values; masksAll says when masking again changes nothing', () => {
  const a = memoryOf('111222');
  const b = new TestMemory();
  b.set('code', '333444');
  b.set('pin', '12');
  const empty = new TestMemory();
  const u = TestMemory.union([a, b, empty]);
  assert.equal(u.redact('111222 and 333444 and 12'), '${memory.code} and ${memory.code} and 12');
  assert.equal(u.masksAll(a) && u.masksAll(b) && u.masksAll(empty), true);
  assert.equal(a.masksAll(u), false);
  assert.equal(empty.masksAll(TestMemory.union([empty])), true);
  const short = new TestMemory();
  short.set('pin', '12');
  assert.equal(empty.masksAll(short), true, 'a value too short to mask changes nothing');
});
