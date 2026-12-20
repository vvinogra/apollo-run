// Test fixture: a run as `apollo-run run` writes it. summary.json comes from the runner's own
// runSummaryJson, with the budget report from its testBudgetReport and runBudgetReport over the
// tests' results (as runSuite does), so a change to its shape shows up here; events.jsonl lines
// have the shape the CLI sink (packages/runner/src/sink.ts) writes, screenshots replaced by
// `{ file, bytes }`. Records without a screenshot are checked against the runner's TestEvent and
// TestResult types (`satisfies`), so a renamed field fails the build. `pairing` is a multi-device
// test (roles alice and bob) with `remember` steps, its messages written the way runTest writes them.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  runBudgetReport,
  runSummaryJson,
  testBudgetReport,
  type EffectiveBudget,
  type ReportRun,
  type RunBudgetReport,
  type StepRecord,
  type TestEvent,
  type TestResult,
} from '@apollo-run/runner';

/** Screen text that is also HTML: it must stay text in the report. */
export const HOSTILE = '<img src=x onerror="alert(1)"><script>alert(2)</script>';

/** PNG signature plus a marker, enough for content checks. */
export const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('fixture')]);

const source = { file: 'tests/login.yaml', line: 3, flows: [] };
const zero = { inputTokens: 0, outputTokens: 0, costUsd: 0 };

/** A StepRecord with defaults. */
const record = (step: Partial<StepRecord> & Pick<StepRecord, 'index' | 'text' | 'status'>): StepRecord =>
  ({ kind: 'action', source, message: 'ok', usage: zero, meteredCostUsd: 0, actionsUsed: 0, durationMs: 900, ...step });
const stepEnd = (step: Parameters<typeof record>[0]): TestEvent => ({ type: 'step-end', step: record(step) });

/** What runTest returns for `login`: the planner failed its second step; teardown ran. */
export const LOGIN_RESULT = {
  testId: 'login', status: 'failed', message: `Screen says ${HOSTILE}`, assertions: [], steps: [], usage: zero,
  meteredCostUsd: 0.03, costByRole: { planner: 0.025, grounder: 0.005 }, actionsUsed: 2, durationMs: 42000, deviceSettled: true,
  teardown: { status: 'passed', skipped: false, message: 'ok', steps: [], costUsd: 0.004, usage: zero, durationMs: 800 },
  cache: { hits: 0, misses: 2, healQueued: 0 },
} satisfies TestResult;

/** The `login` test's events: two steps, the second failing, a hostile screen text, a secret-omitted screenshot. */
export const LOGIN_EVENTS: unknown[] = [
  { type: 'step-start', index: 0, kind: 'action', text: 'Open the login screen', source },
  { type: 'agent', index: 0, event: { type: 'observe', observation: { screenshot: { file: 'screenshot-0001.png', bytes: 15 }, hierarchy: [], foregroundApp: 'com.example', takenAt: 1 }, hash: 'a' } },
  { type: 'agent', index: 0, event: { type: 'plan', decision: { plan: '[→ open]', think: 'The app shows a splash; tap Sign in', decision: { status: 'act', action: { type: 'tap' } } }, modelId: 'm' } },
  { type: 'agent', index: 0, event: { type: 'act', action: { type: 'tap', target: { x: 120.4, y: 640 } } } },
  { type: 'agent', index: 0, event: { type: 'observe', observation: { screenshot: { file: 'screenshot-0002.png', bytes: 15 }, hierarchy: [], foregroundApp: 'com.example', takenAt: 2 }, hash: 'b' } },
  { type: 'step-end', step: { index: 0, kind: 'action', text: 'Open the login screen', source, status: 'passed', message: 'done', usage: {}, meteredCostUsd: 0.01, actionsUsed: 1, durationMs: 4200 } },
  { type: 'step-start', index: 1, kind: 'action', text: 'Type ${secrets.password} and sign in', source },
  { type: 'agent', index: 1, event: { type: 'observe', observation: { screenshot: { omitted: 'secret', bytes: 15 }, hierarchy: [], foregroundApp: 'com.example', takenAt: 3 }, hash: 'c' } },
  { type: 'agent', index: 1, event: { type: 'act', action: { type: 'input_text', text: '***' } } },
  { type: 'agent', index: 1, event: { type: 'action-failed', intent: { type: 'tap' }, error: 'no element', cause: 'grounding' } },
  { type: 'agent', index: 1, event: { type: 'plan', decision: { plan: 'p', think: HOSTILE, decision: { status: 'failed', reason: 'stuck', severity: null } }, modelId: 'm' } },
  { type: 'step-end', step: { index: 1, kind: 'action', text: 'Type ${secrets.password} and sign in', source, status: 'failed', message: `Screen says ${HOSTILE}`, usage: {}, meteredCostUsd: 0.02, actionsUsed: 1, durationMs: 15000 } },
  { type: 'assertion', assertion: { index: 1, phase: 'steps', text: '{"visible":"Welcome"}', source, status: 'failed', message: 'not visible', durationMs: 5 } },
  'not an object',
  { type: 'result', result: LOGIN_RESULT },
];

const SIGNUP_1_STEP = record({ index: 0, text: 'Sign up', status: 'failed', message: 'first attempt failed', meteredCostUsd: 0.02, durationMs: 3000, result: { status: 'failed', cause: 'verifier', reason: 'r', actions: [], usage: zero } });

/** `auth/signup[0]`'s first attempt: the pro verifier judged the planner's `done` a fail. */
export const SIGNUP_ATTEMPT_1_EVENTS: unknown[] = [
  { type: 'step-start', index: 0, kind: 'action', text: 'Sign up', source } satisfies TestEvent,
  { type: 'agent', index: 0, event: { type: 'plan', decision: { plan: 'p', think: 'Tap Create account', decision: { status: 'done' } }, modelId: 'planner-1' } },
  { type: 'agent', index: 0, event: { type: 'verify', verdict: 'fail', reason: 'still on the form', evidence: 'Create account button', modelId: 'verifier-1' } } satisfies TestEvent,
  { type: 'step-end', step: SIGNUP_1_STEP } satisfies TestEvent,
  { type: 'result', result: { testId: 'auth/signup[0]', status: 'failed', message: 'first attempt failed', assertions: [], steps: [SIGNUP_1_STEP], usage: zero, meteredCostUsd: 0.02, costByRole: { planner: 0.012, verifier: 0.008 }, actionsUsed: 0, durationMs: 3000, deviceSettled: true } satisfies TestResult },
];

/**
 * Its second, reported attempt: step 0 replayed from the cache, step 1 missed, ran live (pro:
 * planner then verifier) and was queued to self-heal, step 2 an assert that passed.
 */
export const SIGNUP_ATTEMPT_2_EVENTS: unknown[] = [
  { type: 'step-start', index: 0, kind: 'action', text: 'Sign up', source } satisfies TestEvent,
  { type: 'replay', index: 0, status: 'attempt' } satisfies TestEvent,
  { type: 'agent', index: 0, source: 'cache', event: { type: 'observe', observation: { screenshot: { file: 'screenshot-0001.png', bytes: 15 }, hierarchy: [], foregroundApp: 'com.example', takenAt: 1 }, hash: 'a' } },
  { type: 'agent', index: 0, source: 'cache', event: { type: 'act', action: { type: 'tap', target: { x: 10, y: 20 } } } } satisfies TestEvent,
  { type: 'replay', index: 0, status: 'hit', actions: 1 } satisfies TestEvent,
  stepEnd({ index: 0, text: 'Sign up', status: 'passed', actionsUsed: 1, replay: { status: 'hit', actions: 1 } }),
  { type: 'step-start', index: 1, kind: 'action', text: 'Accept the terms', source } satisfies TestEvent,
  { type: 'replay', index: 1, status: 'attempt' } satisfies TestEvent,
  { type: 'replay', index: 1, status: 'miss', actions: 0, reason: `selector text=Accept not on screen ${HOSTILE}` } satisfies TestEvent,
  { type: 'agent', index: 1, event: { type: 'observe', observation: { screenshot: { file: 'screenshot-0002.png', bytes: 15 }, hierarchy: [], foregroundApp: 'com.example', takenAt: 2 }, hash: 'b' } },
  { type: 'agent', index: 1, event: { type: 'plan', decision: { plan: 'p', think: 'The terms moved; tap I agree', decision: { status: 'act', action: { type: 'tap' } } }, modelId: 'planner-1' } },
  { type: 'agent', index: 1, event: { type: 'act', action: { type: 'tap', target: { x: 30, y: 40 } } } } satisfies TestEvent,
  { type: 'agent', index: 1, event: { type: 'plan', decision: { plan: 'p', think: 'Done', decision: { status: 'done' } }, modelId: 'planner-1' } },
  { type: 'agent', index: 1, event: { type: 'verify', verdict: 'pass', reason: 'terms accepted', evidence: 'checkbox ticked', modelId: 'verifier-1' } } satisfies TestEvent,
  stepEnd({ index: 1, text: 'Accept the terms', status: 'passed', meteredCostUsd: 0.012, usage: { inputTokens: 1200, outputTokens: 85, costUsd: 0.011 }, actionsUsed: 1, durationMs: 5000, replay: { status: 'miss', actions: 0, reason: 'selector text=Accept not on screen' } }),
  { type: 'replay', index: 1, status: 'heal-queued', actions: 1 } satisfies TestEvent,
  { type: 'step-start', index: 2, kind: 'assert', text: '{"visible":"Welcome"}', source } satisfies TestEvent,
  stepEnd({ index: 2, kind: 'assert', text: '{"visible":"Welcome"}', status: 'passed', durationMs: 40 }),
  { type: 'assertion', assertion: { index: 2, phase: 'steps', text: '{"visible":"Welcome"}', source, status: 'passed', message: 'visible', durationMs: 40 } } satisfies TestEvent,
  {
    type: 'result',
    result: {
      testId: 'auth/signup[0]', status: 'passed', message: 'ok', assertions: [], steps: [], usage: zero, meteredCostUsd: 0.012,
      costByRole: { planner: 0.008, verifier: 0.004 }, actionsUsed: 2, durationMs: 6000, deviceSettled: true,
      teardown: { status: 'passed', skipped: false, message: 'ok', steps: [], costUsd: 0.002, usage: zero, durationMs: 500 },
      cache: { hits: 1, misses: 1, healQueued: 1 },
    } satisfies TestResult,
  },
];

/** What runSuite reports for `auth/signup[0]`: attempt 2's result with attempt 1 merged in. */
const SIGNUP_RESULT = {
  testId: 'auth/signup[0]', status: 'passed', message: 'ok', assertions: [], steps: [], usage: zero, meteredCostUsd: 0.012,
  costByRole: { planner: 0.008, verifier: 0.004 }, actionsUsed: 2, durationMs: 20_000, deviceSettled: true,
  teardown: { status: 'passed', skipped: false, message: 'ok', steps: [], costUsd: 0.002, usage: zero, durationMs: 500 },
  attempts: 2, flaky: true, flakyFailures: ['first attempt failed'], retriedCostUsd: 0.02, retriedDurationMs: 3000, retriedActions: 0,
  cache: { hits: 1, misses: 1, healQueued: 1, healed: 1 },
} satisfies TestResult;

/** The limits each test ran under; the run may spend $0.10. */
export const LIMITS: EffectiveBudget = { timeoutMs: 60_000, maxCostUsd: 0.05, maxActionsPerStep: 10, maxActionsPerTest: 50 };
export const RUN_LIMIT_USD = 0.1;

export const RUN: ReportRun & { budget: RunBudgetReport } = {
  suiteName: 'smoke',
  startedAt: '2026-12-13T10:00:00.000Z',
  durationMs: 65_000,
  filePathPrefix: 'e2e/tests',
  tests: [
    {
      ...LOGIN_RESULT,
      cache: { ...LOGIN_RESULT.cache, healed: 0 },
      file: 'login.yaml',
      artifacts: ['artifacts/tests/login/events.jsonl', 'artifacts/tests/login/screenshot-0001.png', 'artifacts/tests/login/screenshot-0002.png'],
    },
    {
      ...SIGNUP_RESULT,
      file: 'auth/signup.yaml',
      params: { plan: 'free' },
      artifacts: ['artifacts/tests/auth/signup[0]/events.jsonl', 'artifacts/attempts/2/auth/signup[0]/events.jsonl'],
    },
  ],
  notStarted: [{ testId: 'logout', notStarted: 'cancelled' }],
  budget: runBudgetReport([
    testBudgetReport({ ...LOGIN_RESULT, cache: { ...LOGIN_RESULT.cache, healed: 0 } }, LIMITS),
    testBudgetReport(SIGNUP_RESULT, LIMITS),
    { testId: 'logout', notStarted: 'cancelled' },
  ], { maxCostUsd: RUN_LIMIT_USD }),
};

// ---- A multi-device test with shared memory ----

/** The pairing code alice's screen showed, which `remember` kept: a value that must never reach the report. */
export const REMEMBERED = '493817';

const PAIR_REMEMBER_CODE = record({ index: 0, kind: 'remember', text: 'remember code: text of id:pair_code', device: 'alice', status: 'passed', message: 'remembered code (6 characters) from "id:pair_code"', durationMs: 300 });
const PAIR_OPEN = record({ index: 1, text: 'Open the pairing screen', device: 'bob', status: 'passed', message: 'done', meteredCostUsd: 0.004, actionsUsed: 1, durationMs: 2500 });
/** Its selector uses the code: runTest's message quotes the selector with the value filled in. */
const PAIR_REMEMBER_ECHO = record({ index: 2, kind: 'remember', text: 'remember echo: text of id:row-${memory.code}', device: 'bob', status: 'passed', message: `remembered echo (6 characters) from "id:row-${REMEMBERED}"`, durationMs: 200 });
const PAIR_ASSERT = record({ index: 3, kind: 'assert', text: '{"visible":"Paired"}', device: 'alice', status: 'passed', message: 'visible', durationMs: 40 });
/** Two elements matched: runTest's message lists their text, the code among them. */
const PAIR_REMEMBER_AGAIN = record({
  index: 4, kind: 'remember', text: 'remember again: text of id:code', device: 'bob', status: 'failed', durationMs: 300,
  message: `remember again: "id:code": ambiguous selector (2 matches): android.widget.TextView#code "${REMEMBERED}", android.widget.TextView#code "${HOSTILE}" after 300 ms (2 attempts)`,
});

/** What runTest returns for `pairing` (roles alice and bob): its last remember step matched two elements. */
export const PAIRING_RESULT = {
  testId: 'pairing', status: 'failed', message: `step 5 (${PAIR_REMEMBER_AGAIN.text}): ${PAIR_REMEMBER_AGAIN.message}`, assertions: [],
  steps: [PAIR_REMEMBER_CODE, PAIR_OPEN, PAIR_REMEMBER_ECHO, PAIR_ASSERT, PAIR_REMEMBER_AGAIN], usage: zero,
  meteredCostUsd: 0.004, costByRole: { planner: 0.004 }, actionsUsed: 1, durationMs: 4000, deviceSettled: true,
} satisfies TestResult;

const start = (r: StepRecord): TestEvent => ({ type: 'step-start', index: r.index, kind: r.kind, text: r.text, source, ...(r.device ? { device: r.device } : {}) });

/** The `pairing` test's events: steps on alice and bob, remember steps, an assert, a tap. */
export const PAIRING_EVENTS: unknown[] = [
  start(PAIR_REMEMBER_CODE),
  { type: 'step-end', step: PAIR_REMEMBER_CODE } satisfies TestEvent,
  start(PAIR_OPEN),
  { type: 'agent', index: 1, event: { type: 'observe', observation: { screenshot: { file: 'screenshot-0001.png', bytes: 15 }, hierarchy: [], foregroundApp: 'com.example', takenAt: 1 }, hash: 'a' } },
  { type: 'agent', index: 1, event: { type: 'act', action: { type: 'tap', target: { x: 50, y: 60 } } } } satisfies TestEvent,
  { type: 'step-end', step: PAIR_OPEN } satisfies TestEvent,
  start(PAIR_REMEMBER_ECHO),
  { type: 'step-end', step: PAIR_REMEMBER_ECHO } satisfies TestEvent,
  start(PAIR_ASSERT),
  { type: 'step-end', step: PAIR_ASSERT } satisfies TestEvent,
  { type: 'assertion', assertion: { index: 3, phase: 'steps', text: '{"visible":"Paired"}', source, status: 'passed', message: 'visible', durationMs: 40 } } satisfies TestEvent,
  start(PAIR_REMEMBER_AGAIN),
  { type: 'step-end', step: PAIR_REMEMBER_AGAIN } satisfies TestEvent,
  { type: 'result', result: PAIRING_RESULT },
];

/** A run of the `pairing` test alone. */
export const PAIRING_RUN: ReportRun = {
  suiteName: 'pairing',
  startedAt: '2026-12-14T09:00:00.000Z',
  durationMs: 5000,
  tests: [{ ...PAIRING_RESULT, file: 'pairing.yaml', artifacts: ['artifacts/tests/pairing/events.jsonl'] }],
};

const jsonl = (records: unknown[]): string => records.map((r) => JSON.stringify(r)).join('\n') + '\n';

/** Write the fixture run into `dir` (summary.json at the top, as `apollo-run run --artifacts dir` does). */
export async function writeRun(dir: string, run: ReportRun & { budget?: RunBudgetReport } = RUN): Promise<void> {
  const signup1 = path.join(dir, 'tests', 'auth', 'signup[0]');
  const signup2 = path.join(dir, 'attempts', '2', 'auth', 'signup[0]');
  await mkdir(path.join(dir, 'tests', 'login'), { recursive: true });
  await mkdir(signup1, { recursive: true });
  await mkdir(signup2, { recursive: true });
  await writeFile(path.join(dir, 'summary.json'), `${JSON.stringify(runSummaryJson(run), null, 2)}\n`);
  await writeFile(path.join(dir, 'tests', 'login', 'events.jsonl'), `${jsonl(LOGIN_EVENTS)}{broken\n`);
  await writeFile(path.join(dir, 'tests', 'login', 'screenshot-0001.png'), PNG);
  await writeFile(path.join(dir, 'tests', 'login', 'screenshot-0002.png'), PNG);
  await writeFile(path.join(dir, 'tests', 'login', 'network.har'), '{"log":{"version":"1.2","creator":{"name":"t","version":"0"},"entries":[]}}\n');
  await writeFile(path.join(signup1, 'events.jsonl'), jsonl(SIGNUP_ATTEMPT_1_EVENTS));
  await writeFile(path.join(signup2, 'events.jsonl'), jsonl(SIGNUP_ATTEMPT_2_EVENTS));
  await writeFile(path.join(signup2, 'screenshot-0001.png'), PNG);
  await writeFile(path.join(signup2, 'screenshot-0002.png'), PNG);
}
