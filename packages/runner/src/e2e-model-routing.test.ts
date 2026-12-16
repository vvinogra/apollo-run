// End-to-end tests of the model-routing scenarios that end at a step or in the report
// (openspec/specs/model-routing/spec.md: "Hung provider", "Truncated JSON" and its "then fail the
// step", "Report shows cost"): compiled tests run through runTest against a stateful fake app
// (@apollo-run/agent/testing) with a real LlmClient over the providers' scripted fake model, charged to
// the run's meter. The call-level half (LlmTimeoutError after the timeout, StructuredOutputError
// after one repair retry) is proven in packages/providers/src/client.test.ts; here the error has to
// end the step, and the test, as `error`, and every step's tokens and cost have to reach events.jsonl.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Profile } from '@apollo-run/agent';
import { FakeApp, GROUNDER_MODEL, PLANNER_MODEL, SHOP_APP, VERIFIER_MODEL, type FakeAppSpec } from '@apollo-run/agent/testing';
import { LlmClient, type CostMeter, type Role } from '@apollo-run/providers';
import { fakeFactory, promptText, type FakeCall, type FakeStep } from '@apollo-run/providers/testing';
import type { CompiledTest } from '@apollo-run/spec';
import { RunBudget } from './budget.js';
import { runTest, type ArtifactSink, type StepRecord, type TestEvent, type TestResult } from './run-test.js';
import { EVENTS_FILE, jsonlSink } from './sink.js';

/** Every fake model costs $1 per million input tokens and $2 per million output tokens. */
const PRICE = { input: 1, output: 2 };
const usd = (input: number, output: number): number => (input * PRICE.input + output * PRICE.output) / 1_000_000;

/** A counter screen: every tap on Next changes the screen, so the no-progress guard never trips. */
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
const json = (value: unknown, tokens: { input?: number; output?: number } = {}): FakeStep => ({
  text: JSON.stringify(value),
  ...(tokens.input !== undefined ? { inputTokens: tokens.input } : {}),
  ...(tokens.output !== undefined ? { outputTokens: tokens.output } : {}),
});
/** A planner tap on Next: by index, or by description only (then the grounder finds it). */
const tap = (tokens?: { input?: number; output?: number }, byIndex = true): FakeStep =>
  json({ ...base, decision: { status: 'act', action: { type: 'tap', target: { description: 'the Next button', ...(byIndex ? { index: NEXT } : {}) } } } }, tokens);
const done = (tokens?: { input?: number; output?: number }): FakeStep => json({ ...base, decision: { status: 'done', reason: 'the count went up' } }, tokens);
const groundNext = (tokens?: { input?: number; output?: number }): FakeStep => json({ reason: 'the Next button', result: { status: 'index', index: NEXT } }, tokens);
/** A reply cut off by the output limit (`max_tokens`): JSON that ends mid-string. */
const cutOff = (tokens: { input?: number; output?: number } = {}): FakeStep => ({
  text: '{"plan":"[→ step]","think":"the Next but',
  finish: 'length',
  ...(tokens.input !== undefined ? { inputTokens: tokens.input } : {}),
  ...(tokens.output !== undefined ? { outputTokens: tokens.output } : {}),
});

const source = { file: 'tests/t.yaml', flows: [] };
function compiled(steps: string[]): CompiledTest {
  return {
    id: 't', name: 't', file: 'tests/t.yaml', relativePath: 't.yaml', tags: [], retries: 0,
    setup: [], steps: steps.map((text) => ({ kind: 'action' as const, text, source })), expected_state: [], teardown: [], secrets: [],
  };
}

interface Case {
  steps: string[];
  script: Partial<Record<'planner' | 'grounder' | 'verifier', FakeStep[]>>;
  profile?: Profile;
  /** Per-role call timeouts (the client default is 60 s). */
  timeouts?: Partial<Record<Role, number>>;
  /** Write the test's artifacts here with jsonlSink; else events are kept in memory. */
  dir?: string;
}

interface Ran {
  result: TestResult;
  events: TestEvent[];
  calls: FakeCall[];
  meter: CostMeter;
  testId: string;
  app: FakeApp;
}

/** One test through RunBudget and runTest, on a fresh fake app, with the run's meter behind a real LlmClient. */
async function run(c: Case): Promise<Ran> {
  const t = compiled(c.steps);
  const budget = new RunBudget().startTest(t);
  const fake = fakeFactory({ [PLANNER_MODEL]: c.script.planner ?? [], [GROUNDER_MODEL]: c.script.grounder ?? [], [VERIFIER_MODEL]: c.script.verifier ?? [] });
  const timeout = (role: Role) => (c.timeouts?.[role] !== undefined ? { timeoutMs: c.timeouts[role] } : {});
  const llm = (meter: CostMeter) => new LlmClient({
    config: {
      default: PLANNER_MODEL,
      roles: { planner: timeout('planner'), grounder: { model: GROUNDER_MODEL, ...timeout('grounder') }, verifier: { model: VERIFIER_MODEL, ...timeout('verifier') } },
      pricing: { [PLANNER_MODEL]: PRICE, [GROUNDER_MODEL]: PRICE, [VERIFIER_MODEL]: PRICE },
    },
    env: {},
    meter,
    modelFactory: fake.factory,
    runtime: { sleep: async () => {}, random: () => 0.5, warn: () => {} },
  });
  const app = new FakeApp(counterApp());
  const events: TestEvent[] = [];
  const sink: ArtifactSink = c.dir ? jsonlSink(c.dir) : { onEvent: (e) => events.push(e), finish: () => {} };
  const result = await runTest({ test: t, driver: app, llm, budget, sink, appIds: [SHOP_APP], platform: 'android', profile: c.profile ?? 'flash', graceMs: 50 });
  return { result, events, calls: fake.calls, meter: budget.meter, testId: budget.testId, app };
}

const stepEnds = (events: readonly TestEvent[]): StepRecord[] => events.flatMap((e) => (e.type === 'step-end' ? [e.step] : []));

/** The model the failing role answers from, and a script that reaches it with `bad` as its reply. */
const ROLE_CASES = [
  { role: 'planner', model: PLANNER_MODEL, profile: 'flash', script: (bad: FakeStep[]) => ({ planner: bad }) },
  // The planner taps by description only, so the grounder is asked where Next is.
  { role: 'grounder', model: GROUNDER_MODEL, profile: 'flash', script: (bad: FakeStep[]) => ({ planner: [tap({}, false)], grounder: bad }) },
  // Pro: the planner's done goes to the verifier.
  { role: 'verifier', model: VERIFIER_MODEL, profile: 'pro', script: (bad: FakeStep[]) => ({ planner: [done()], verifier: bad }) },
] as const;

// ---- Bounded calls: "Hung provider" ----

for (const c of ROLE_CASES) {
  test(`hung provider (${c.role}): the call fails after its timeout and the step and the test end as error`, async () => {
    const started = Date.now();
    const r = await run({
      steps: ['Tap Next', 'Tap Next again'], profile: c.profile,
      // A provider that never answers and ignores the abort: only the client's own timer ends the
      // call, after one more try with a fresh timer.
      script: c.script(['hang-ignoring-signal', 'hang-ignoring-signal']),
      timeouts: { [c.role]: 50 },
    });
    assert.ok(Date.now() - started < 5_000, 'ends after the call timeout, not the test timeout');
    assert.equal(r.result.status, 'error');
    assert.equal(r.result.reason, undefined, 'not a budget stop: the test timer never fired');
    assert.deepEqual(r.result.steps.map((s) => s.status), ['error'], 'the step is error and no later step runs');
    assert.match(r.result.steps[0]!.message, /timed out after 50 ms/);
    assert.match(r.result.message, /^step 1 \(Tap Next\): .*timed out after 50 ms/);
    assert.equal(r.result.deviceSettled, true);
    assert.deepEqual(stepEnds(r.events).map((s) => s.status), ['error'], 'the step-end record says error');
    // Both cut-off requests are on the meter, as timeouts with no usage.
    const hung = r.meter.calls(r.testId).filter((call) => call.modelId === c.model);
    assert.deepEqual(hung.map((call) => [call.role, call.outcome, call.usage.costUsd]), [[c.role, 'timeout', 0], [c.role, 'timeout', 0]]);
  });
}

// ---- Schema-checked output: "Truncated JSON", then the step fails ----

for (const c of ROLE_CASES) {
  test(`truncated JSON (${c.role}): one retry with the error text, then the step and the test end as error, both replies charged`, async () => {
    const r = await run({ steps: ['Tap Next', 'Tap Next again'], profile: c.profile, script: c.script([cutOff({ input: 1_000, output: 50 }), cutOff({ input: 1_200, output: 50 })]) });
    const role = r.calls.filter((call) => call.modelId === c.model);
    assert.equal(role.length, 2, 'exactly one repair retry');
    const retry = promptText(role[1]!);
    assert.match(retry, /Your previous reply was rejected/);
    assert.match(retry, /not valid JSON/);
    assert.match(retry, /cut off/);
    assert.equal(r.result.status, 'error');
    assert.equal(r.result.reason, undefined);
    assert.deepEqual(r.result.steps.map((s) => s.status), ['error'], 'the step is error and no later step runs');
    assert.match(r.result.steps[0]!.message, /failed schema validation after 2 attempt\(s\)/);
    assert.match(r.result.message, /^step 1 \(Tap Next\): /);
    assert.equal(r.app.performed.length, 0, 'nothing reaches the device on an invalid reply');
    // Both invalid replies were paid for: the step reports them, and the meter charged them to it.
    const charged = r.meter.calls(r.testId).filter((call) => call.modelId === c.model);
    assert.deepEqual(charged.map((call) => call.attempt), [1, 2]);
    const step = r.result.steps[0]!;
    assert.ok(step.usage.inputTokens >= 2_200, `the step reports both replies' tokens (${step.usage.inputTokens})`);
    assert.ok(Math.abs(step.meteredCostUsd - r.meter.summary(r.testId).byStep['0']!.costUsd) < 1e-12);
    assert.ok(step.meteredCostUsd >= usd(2_200, 100) - 1e-12);
  });
}

test('truncated JSON once: the repair retry\'s valid reply is used and the step goes on to pass', async () => {
  const r = await run({ steps: ['Tap Next'], script: { planner: [cutOff(), tap(), done()] } });
  assert.equal(r.result.status, 'passed', r.result.message);
  assert.equal(r.calls.length, 3);
  assert.match(promptText(r.calls[1]!), /not valid JSON/);
  assert.equal(r.app.performed.length, 1);
  assert.deepEqual(r.meter.calls(r.testId).map((call) => call.attempt), [1, 2, 1]);
});

// ---- Cost accounting: "Report shows cost" ----

test('report shows cost: events.jsonl lists each step\'s tokens and cost, as the meter charged them per step', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-model-routing-'));
  try {
    // Step 1: a tap through the grounder, then done. Step 2: done. Every reply has its own token counts.
    const r = await run({
      dir,
      steps: ['Tap Next', 'Check the count'],
      script: {
        planner: [tap({ input: 1_000, output: 40 }, false), done({ input: 1_500, output: 60 }), done({ input: 800, output: 30 })],
        grounder: [groundNext({ input: 700, output: 20 })],
      },
    });
    assert.equal(r.result.status, 'passed', r.result.message);
    const lines = (await readFile(path.join(dir, EVENTS_FILE), 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as { type: string; step?: StepRecord; result?: TestResult });
    const ends = lines.flatMap((l) => (l.type === 'step-end' ? [l.step!] : []));
    assert.deepEqual(ends.map((s) => [s.index, s.text, s.status]), [[0, 'Tap Next', 'passed'], [1, 'Check the count', 'passed']]);
    // Per step: the tokens of every call the step made (planner and grounder) and their dollar cost.
    const expected = [
      { inputTokens: 1_000 + 700 + 1_500, outputTokens: 40 + 20 + 60, costUsd: usd(1_000 + 700 + 1_500, 40 + 20 + 60) },
      { inputTokens: 800, outputTokens: 30, costUsd: usd(800, 30) },
    ];
    const byStep = r.meter.summary(r.testId).byStep;
    for (const [i, s] of ends.entries()) {
      const want = expected[i]!;
      assert.deepEqual([s.usage.inputTokens, s.usage.outputTokens], [want.inputTokens, want.outputTokens], `step ${i} tokens`);
      assert.ok(Math.abs(s.usage.costUsd - want.costUsd) < 1e-12, `step ${i} cost ${s.usage.costUsd}`);
      assert.ok(Math.abs(s.meteredCostUsd - want.costUsd) < 1e-12, `step ${i} metered cost ${s.meteredCostUsd}`);
      // The meter's own per-step totals (CostMeter.summary().byStep) are what the report shows.
      assert.deepEqual([byStep[String(i)]!.inputTokens, byStep[String(i)]!.outputTokens], [want.inputTokens, want.outputTokens]);
      assert.ok(Math.abs(byStep[String(i)]!.costUsd - s.meteredCostUsd) < 1e-12);
    }
    // The result line: the steps again, and the test's totals.
    const result = lines.find((l) => l.type === 'result')!.result!;
    assert.deepEqual(result.steps.map((s) => s.usage.inputTokens), expected.map((e) => e.inputTokens));
    assert.equal(result.usage.inputTokens, expected[0]!.inputTokens + expected[1]!.inputTokens);
    assert.ok(Math.abs(result.meteredCostUsd - (expected[0]!.costUsd + expected[1]!.costUsd)) < 1e-12);
    assert.ok(Math.abs(result.costByRole.planner! - usd(1_000 + 1_500 + 800, 40 + 60 + 30)) < 1e-12);
    assert.ok(Math.abs(result.costByRole.grounder! - usd(700, 20)) < 1e-12);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
