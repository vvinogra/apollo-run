// The published JSON Schema of summary.json (openspec/specs/ci-reporting, "summary.json schema"):
// the checked-in file is what the model generates, every field has a description, and the
// summaries runSummaryJson and a real run produce validate against the file, so the schema, the
// types and the runner cannot drift.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FakeApp, PLANNER_MODEL, SHOP_APP, fakeLlm, reply, type FakeAppSpec, type FakeStep } from '@apollo-run/agent/testing';
import type { CompiledTest } from '@apollo-run/spec';
import { runBudgetReport, testBudgetReport } from './budget-report.js';
import { runSummaryJson, type ReportRun, type ReportTest, type RunSummaryJson } from './reports.js';
import { runSuite, type DriverLease } from './run-suite.js';
import type { TestResult } from './run-test.js';
import { RunSummary, SUMMARY_SCHEMA_FILE, SUMMARY_SCHEMA_ID, SUMMARY_SCHEMA_VERSION, summaryJsonSchema, summaryJsonSchemaText } from './summary-schema.js';

// ---- A small JSON Schema validator: the keywords the summary schema uses, and no others ----

type Schema = Record<string, unknown>;

/** Keywords that describe and do not constrain. */
const ANNOTATIONS = new Set(['$schema', '$id', '$defs', 'title', 'description', 'examples']);
const ISO_SECONDS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

const typeOf = (v: unknown): string =>
  v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v === 'number' ? 'number' : typeof v;
const isType = (v: unknown, type: string): boolean =>
  type === 'integer' ? typeof v === 'number' && Number.isInteger(v) : type === 'number' ? typeof v === 'number' && Number.isFinite(v) : typeOf(v) === type;

/**
 * The reasons `value` does not match `schema` (empty: it validates). `root` resolves `$ref`. A
 * keyword this validator does not know throws, so no constraint of the schema is skipped in
 * silence. With `closed`, a property the schema does not declare is an error too: the published
 * schema is open (it accepts fields added later), and the tests use `closed` to catch a field the
 * runner writes that the schema does not describe.
 */
function violations(value: unknown, schema: Schema, root: Schema, options: { closed?: boolean } = {}, at = '$'): string[] {
  const out: string[] = [];
  const sub = (v: unknown, s: unknown, where: string): string[] => violations(v, s as Schema, root, options, where);
  for (const [keyword, arg] of Object.entries(schema)) {
    if (ANNOTATIONS.has(keyword)) continue;
    switch (keyword) {
      case '$ref': {
        const name = /^#\/\$defs\/([A-Za-z]+)$/.exec(String(arg))?.[1];
        const target = name === undefined ? undefined : (root.$defs as Record<string, Schema> | undefined)?.[name];
        if (!target) throw new Error(`${at}: cannot resolve $ref ${String(arg)}`);
        out.push(...sub(value, target, at));
        break;
      }
      case 'type': {
        const types = Array.isArray(arg) ? (arg as string[]) : [String(arg)];
        if (!types.some((t) => isType(value, t))) out.push(`${at}: expected ${types.join(' or ')}, got ${typeOf(value)}`);
        break;
      }
      case 'const':
        if (value !== arg) out.push(`${at}: expected ${JSON.stringify(arg)}, got ${JSON.stringify(value)}`);
        break;
      case 'enum':
        if (!(arg as unknown[]).includes(value)) out.push(`${at}: ${JSON.stringify(value)} is not one of ${JSON.stringify(arg)}`);
        break;
      case 'anyOf': {
        const tries = (arg as Schema[]).map((s) => sub(value, s, at));
        if (!tries.some((v) => v.length === 0)) out.push(`${at}: matches none of anyOf (${tries.map((v) => v[0]).join(' | ')})`);
        break;
      }
      case 'minimum':
        if (typeof value === 'number' && value < (arg as number)) out.push(`${at}: ${value} is under ${String(arg)}`);
        break;
      case 'format':
        if (arg !== 'date-time') throw new Error(`${at}: unknown format ${String(arg)}`);
        if (typeof value === 'string' && (!ISO_SECONDS.test(value) || Number.isNaN(Date.parse(value)))) out.push(`${at}: ${JSON.stringify(value)} is not a date-time`);
        break;
      case 'required':
        if (typeOf(value) === 'object') for (const key of arg as string[]) if (!(key in (value as object))) out.push(`${at}: missing ${key}`);
        break;
      case 'properties':
        if (typeOf(value) === 'object') {
          for (const [key, s] of Object.entries(arg as Record<string, Schema>)) if (key in (value as object)) out.push(...sub((value as Record<string, unknown>)[key], s, `${at}.${key}`));
          if (options.closed && schema.additionalProperties === undefined) {
            for (const key of Object.keys(value as object)) if (!(key in (arg as object))) out.push(`${at}: ${key} is not in the schema`);
          }
        }
        break;
      case 'additionalProperties':
        if (typeOf(value) === 'object') {
          const declared = (schema.properties ?? {}) as Record<string, unknown>;
          for (const [key, v] of Object.entries(value as object)) if (!(key in declared)) out.push(...sub(v, arg, `${at}.${key}`));
        }
        break;
      case 'propertyNames':
        if (typeOf(value) === 'object') for (const key of Object.keys(value as object)) out.push(...sub(key, arg, `${at} key ${key}`));
        break;
      case 'items':
        if (Array.isArray(value)) value.forEach((v, i) => out.push(...sub(v, arg, `${at}[${i}]`)));
        break;
      default:
        throw new Error(`${at}: the test's validator does not know the keyword "${keyword}"; teach it before the schema uses it`);
    }
  }
  return out;
}

const schemaFile = new URL(`../schemas/${SUMMARY_SCHEMA_FILE}`, import.meta.url);
const readSchema = async (): Promise<Schema> => JSON.parse(await readFile(schemaFile, 'utf8')) as Schema;

/** Validates against the checked-in schema file (open, then closed) and against the model. */
async function assertValid(summary: unknown, what: string): Promise<void> {
  const schema = await readSchema();
  // What a consumer sees: the JSON text, parsed again.
  const doc: unknown = JSON.parse(JSON.stringify(summary));
  assert.deepEqual(violations(doc, schema, schema), [], `${what}: against ${SUMMARY_SCHEMA_FILE}`);
  assert.deepEqual(violations(doc, schema, schema, { closed: true }), [], `${what}: a field the schema does not describe`);
  const parsed = RunSummary.safeParse(doc);
  assert.ok(parsed.success, `${what}: against the model: ${parsed.success ? '' : parsed.error.message}`);
}

// ---- Fixtures ----

const zero = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
const source = { file: 'tests/t.yaml', flows: [] };

function result(over: Partial<TestResult> & Partial<ReportTest> = {}): TestResult & ReportTest {
  return {
    testId: 'login', status: 'passed', message: 'all steps passed', steps: [], assertions: [], usage: zero,
    meteredCostUsd: 0.12, costByRole: {}, actionsUsed: 3, durationMs: 1234, deviceSettled: true, ...over,
  };
}

const run = (tests: ReportTest[], over: Partial<ReportRun> = {}): ReportRun => ({
  suiteName: 'apollo', tests, startedAt: Date.UTC(2026, 11, 20, 9, 30, 0, 500), durationMs: 5000, ...over,
});

function failedStep(cause?: 'stuck' | 'verifier' | 'max-actions'): TestResult['steps'][number] {
  return {
    index: 0, kind: 'action', text: 'Tap Next', source, status: 'failed', message: 'no',
    usage: zero, meteredCostUsd: 0, actionsUsed: 1, durationMs: 10,
    ...(cause ? { result: { status: 'failed', reason: 'r', cause, actions: [], usage: zero } } : {}),
  };
}

const teardown = { status: 'passed' as const, skipped: false, message: '', steps: [], costUsd: 0.02, usage: zero, durationMs: 5 };

/** One summary per kind of run the runner reports. */
function summaries(): Record<string, RunSummaryJson> {
  const limits = { timeoutMs: 600_000, maxCostUsd: 1, maxActionsPerStep: 25, maxActionsPerTest: 200 };
  const everything: (TestResult & ReportTest)[] = [
    result({ testId: 'login', file: 'login.yaml', teardown, artifacts: ['artifacts/tests/login/events.jsonl', 'artifacts/tests/login/screenshot-0001.png'], cache: { hits: 2, misses: 1, healQueued: 1, healed: 1 } }),
    result({ testId: 'data[1]', file: 'data.yaml', params: { user: 'ann', plan: 'pro' } }),
    result({ testId: 'flaky', flaky: true, attempts: 2, flakyFailures: ['the button was not there'], retriedCostUsd: 0.05, retriedDurationMs: 900, cache: { hits: 0, misses: 3, healQueued: 0 } }),
    result({ testId: 'assert', status: 'failed', cause: 'assertion', message: 'text_equals failed', diff: { selector: 'id=total', expected: '$10', actual: '$12' } }),
    result({ testId: 'stuck', status: 'failed', message: 'the agent was stuck', steps: [failedStep('stuck')], attempts: 3, flakyFailures: ['first', 'second'], retriedCostUsd: 0.3 }),
    result({ testId: 'step', status: 'failed', message: 'error banner shown', steps: [failedStep()] }),
    result({ testId: 'timeout', status: 'error', reason: 'timeout', message: 'time limit 60s reached' }),
    result({ testId: 'budget-test', status: 'error', reason: 'budget', budgetScope: 'test', message: 'cost limit $1.00 reached' }),
    result({ testId: 'budget-actions', status: 'error', reason: 'budget', budgetScope: 'actions', message: 'action limit reached' }),
    result({ testId: 'budget-run', status: 'error', reason: 'budget', budgetScope: 'run', message: 'run limit reached' }),
    result({ testId: 'setup', status: 'error', reason: 'setup', message: 'setup step 1 failed', steps: [failedStep()] }),
    result({ testId: 'cancelled', status: 'error', reason: 'cancelled', message: 'cancelled' }),
    result({ testId: 'infra', status: 'error', reason: 'infra', message: 'not run: no device: none connected', meteredCostUsd: 0, durationMs: 0 }),
    result({ testId: 'unevaluated', status: 'error', cause: 'assertion', message: 'bad selector' }),
    result({ testId: 'unknown', status: 'error', message: 'the model returned nothing' }),
  ];
  const full: ReportRun = run(everything, {
    notStarted: [
      { testId: 'ns-budget', notStarted: 'budget', file: 'later.yaml' },
      { testId: 'ns-cancelled', notStarted: 'cancelled' },
      { testId: 'ns-aborted[0]', notStarted: 'aborted', params: { n: '1' } },
    ],
    skipped: [{ testId: 'face-id', reason: 'test runs on ios only; the device is android', file: 'face-id.yaml' }],
    problems: [
      { kind: 'spec', message: 'tests/bad.yaml:3: steps: required' },
      { kind: 'device', testId: 'timeout', message: 'device emulator-5554 is quarantined after test timeout', warning: true },
      { kind: 'sink', testId: 'login', message: 'artifact sink failed for test login: disk full' },
      { kind: 'retry', testId: 'stuck', message: 'retry 2 of test stuck was stopped by the run cost limit', exitCode: 4 },
      { kind: 'network', testId: 'login', message: 'network capture of test login: mitmdump exited' },
      { kind: 'no-device', message: 'no test ran: every selected test is for a platform with no usable device connected (ios)' },
    ],
    filePathPrefix: '.apollo/tests',
    exitCode: 2,
  });
  const budget = runBudgetReport(everything.map((t) => testBudgetReport(t, limits)), { maxCostUsd: 5 });
  return {
    'every kind of test and problem, with a budget': runSummaryJson({ ...full, budget }),
    'the same without a budget': runSummaryJson(full),
    'a run with no cost limit': runSummaryJson({ ...full, budget: runBudgetReport([], { maxCostUsd: Infinity }) }),
    'all passed': runSummaryJson(run([result()], { exitCode: 0 })),
    'a failed run': runSummaryJson(run([result({ status: 'failed', message: 'no', steps: [failedStep('verifier')] })], { exitCode: 1 })),
    'a flaky run': runSummaryJson(run([result({ flaky: true, attempts: 2, flakyFailures: ['once'] })], { exitCode: 0 })),
    'an errored run': runSummaryJson(run([result({ status: 'error', reason: 'infra', message: 'not run: no device' })], { exitCode: 3 })),
    'a stopped run': runSummaryJson(run([result()], { notStarted: [{ testId: 'later', notStarted: 'budget' }], exitCode: 4 })),
    'only skipped tests': runSummaryJson(run([], { skipped: [{ testId: 'ios', reason: 'test runs on ios only' }], problems: [{ kind: 'no-device', message: 'no usable ios device' }], exitCode: 3 })),
    'a configuration error (in memory: never written)': runSummaryJson(run([], { problems: [{ kind: 'config', message: 'shards must be a positive integer, got 0' }], exitCode: 2 })),
    'an empty run with no exit code': runSummaryJson(run([])),
    'a writer that knew neither the time nor the numbers': runSummaryJson(run([result({ durationMs: Number.NaN, meteredCostUsd: Number.POSITIVE_INFINITY })], { startedAt: 'not a date', durationMs: Number.NaN })),
    // What a run writes while it goes (`state: running`): every test not finished, then some.
    'a run that just started': runSummaryJson(run([], { state: 'running', notFinished: IN_PROGRESS })),
    'a run in progress, with every kind of finished test': runSummaryJson({ ...full, budget, state: 'running', notFinished: IN_PROGRESS }),
  };
}

/** Tests without a result yet: one running, one of a params row that has not started. */
const IN_PROGRESS = [
  { testId: 'checkout', running: true, file: 'checkout.yaml' },
  { testId: 'rows[1]', running: false, params: { n: '1' } },
];

// ---- Tests ----

test('the checked-in schema file is what the model generates', async () => {
  assert.equal(
    await readFile(schemaFile, 'utf8'),
    summaryJsonSchemaText(),
    `packages/runner/schemas/${SUMMARY_SCHEMA_FILE} is out of date: run "npm run schema -w @apollo-run/runner" and commit the file`,
  );
});

test('the schema is draft 2020-12, names its version, and is open to new fields', async () => {
  const schema = await readSchema();
  assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.equal(schema.$id, SUMMARY_SCHEMA_ID);
  assert.equal(SUMMARY_SCHEMA_FILE, 'summary.v2.schema.json');
  assert.match(String(schema.$id), new RegExp(`/${SUMMARY_SCHEMA_FILE.replaceAll('.', '\\.')}$`));
  assert.match(String(schema.title), new RegExp(`schemaVersion ${SUMMARY_SCHEMA_VERSION}\\b`));
  assert.deepEqual((schema.properties as Record<string, Schema>).schemaVersion!.const, SUMMARY_SCHEMA_VERSION);
  // Additive changes keep the version, so no object may forbid a field it does not know.
  assert.doesNotMatch(JSON.stringify(schema), /"additionalProperties":\s*false/);
  assert.deepEqual(summaryJsonSchema(), schema);
});

test('every field of the schema has a description', async () => {
  const schema = await readSchema();
  const missing: string[] = [];
  const walk = (s: Schema, at: string): void => {
    if (typeof s.description !== 'string' || s.description.trim() === '') missing.push(at);
    for (const [key, p] of Object.entries((s.properties ?? {}) as Record<string, Schema>)) walk(p, `${at}.${key}`);
  };
  walk(schema, '$');
  for (const [name, def] of Object.entries((schema.$defs ?? {}) as Record<string, Schema>)) walk(def, `$defs.${name}`);
  assert.deepEqual(missing, []);
  // The parts of a test, a problem and the cache counts are described once, as definitions.
  assert.deepEqual(Object.keys((schema.$defs ?? {}) as object).sort(), ['cache', 'phaseTiming', 'problem', 'test']);
});

test('summaries from runSummaryJson validate against the schema: passed, failed, flaky, errored, skipped, not started, run problems', async () => {
  const all = summaries();
  for (const [what, summary] of Object.entries(all)) await assertValid(summary, what);

  // The fixture covers what the schema describes: every status, and every documented type.
  const full = all['every kind of test and problem, with a budget']!;
  assert.deepEqual([...new Set(full.tests.map((x) => x.status))].sort(), ['error', 'failed', 'flaky', 'passed', 'skipped']);
  assert.deepEqual(
    [...new Set(full.tests.map((x) => x.type))].map(String).sort(),
    ['aborted', 'assertion', 'budget', 'cancelled', 'error', 'infra', 'null', 'platform', 'setup', 'step', 'stuck', 'timeout'],
  );
  assert.deepEqual([...new Set(full.tests.map((x) => x.budgetScope))].map(String).sort(), ['actions', 'null', 'run', 'test']);
  assert.deepEqual(full.problems.map((p) => [p.kind, p.testId, p.warning]), [
    ['spec', null, false], ['device', 'timeout', true], ['sink', 'login', false], ['retry', 'stuck', false], ['network', 'login', false], ['no-device', null, false],
  ]);
  assert.equal(full.totals.tests, full.totals.passed + full.totals.failed + full.totals.errors + full.totals.skipped, 'as totals.tests is described');
  assert.ok(full.totals.flaky <= full.totals.passed && full.totals.platformSkipped <= full.totals.skipped);
  assert.equal(full.startedAt, '2026-12-20T09:30:00Z');
  assert.deepEqual([full.outcome, full.exitCode], ['config_error', 2]);
  // A summary names its schema by schemaVersion alone.
  for (const summary of Object.values(all)) {
    assert.equal(Object.keys(summary)[0], 'schemaVersion');
    assert.equal(summary.schemaVersion, 2);
    assert.ok(!('$schema' in summary));
  }
  assert.deepEqual(
    [all['an empty run with no exit code']!.outcome, all['a run with no cost limit']!.budget?.limitUsd, all['a writer that knew neither the time nor the numbers']!.startedAt],
    [null, null, null],
  );
});

function counterApp(): FakeAppSpec {
  return {
    appId: SHOP_APP,
    start: 'main',
    screens: { main: { render: () => [{ key: 'next', className: 'android.widget.Button', id: 'next', text: 'Next', bounds: { x: 60, y: 600, width: 960, height: 140 } }] } },
  };
}
const NEXT = new FakeApp(counterApp()).find('next').index;
const base = { plan: '[→ step]', think: 'thinking' };
const PRICING = { [PLANNER_MODEL]: { input: 1, output: 0 } };
const priced = (value: unknown, usd: number): FakeStep => (usd ? { text: JSON.stringify(value), inputTokens: Math.round(usd * 1_000_000) } : reply(value));
const tap = (usd = 0): FakeStep => priced({ ...base, decision: { status: 'act', action: { type: 'tap', target: { description: 'the Next button', index: NEXT } } } }, usd);
const done = (usd = 0): FakeStep => priced({ ...base, decision: { status: 'done', reason: 'done' } }, usd);
const failed = (): FakeStep => reply({ ...base, decision: { status: 'failed', reason: 'error banner shown' } });

function compiled(id: string, over: Partial<CompiledTest> = {}): CompiledTest {
  return {
    id, name: id, file: `tests/${id}.yaml`, relativePath: `${id}.yaml`, tags: [], retries: 0,
    setup: [], steps: [{ kind: 'action', text: 'Tap Next', source }], expected_state: [], teardown: [], secrets: [],
    ...over,
  };
}

test('the summary.json a run writes validates against the schema', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-summary-schema-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // pass; fail; fail then pass on a retry (flaky); no device (error); `spender` is stopped by the run's cost limit, so `late` does not start.
  const scripts: Record<string, FakeStep[][]> = {
    pass: [[tap(), done()]],
    fail: [[failed()]],
    flaky: [[failed()], [tap(), done()]],
    spender: [[tap(0.02), done(0.02)]],
  };
  const attempt = new Map<string, number>();
  const out = await runSuite({
    suiteName: 'smoke',
    tests: [compiled('pass'), compiled('fail'), compiled('flaky', { retries: 1 }), compiled('no-device'), compiled('row[0]', { params: { user: 'ann' } }), compiled('spender'), compiled('late')],
    skipped: [{ test: compiled('face-id', { platforms: ['ios'] }), reason: 'test runs on ios only; the device is android' }],
    artifactsDir: path.join(dir, 'artifacts'),
    acquireDriver: async (test): Promise<DriverLease> => {
      if (test.id === 'no-device') throw new Error('no emulator matched');
      return { driver: new FakeApp(counterApp()), platform: 'android', release: () => (test.id === 'pass' ? { warnings: ['device emulator-5554 is quarantined'] } : {}) };
    },
    llm: (meter, test) => {
      const n = attempt.get(test.id) ?? 0;
      attempt.set(test.id, n + 1);
      return fakeLlm({ planner: scripts[test.id]?.[n] ?? [tap(), done()] }, { meter, pricing: PRICING }).llm;
    },
    sink: (test, at) => ({ finish: () => {}, artifacts: () => [path.join(at, 'events.jsonl')] }),
    budget: { maxCostUsdPerRun: 0.03 },
    filePathPrefix: '.apollo/tests',
    testOptions: { appIds: [SHOP_APP], graceMs: 50 },
  });
  assert.ok(out.reports, JSON.stringify(out.problems));
  const written: unknown = JSON.parse(await readFile(out.reports.json, 'utf8'));
  await assertValid(written, 'the file a run wrote');
  assert.deepEqual(written, JSON.parse(JSON.stringify(out.summary)), 'the result carries the same summary');
  const summary = written as RunSummaryJson;
  assert.deepEqual(summary.tests.map((x) => [x.id, x.status, x.type]), [
    ['pass', 'passed', null],
    ['fail', 'failed', 'step'],
    ['flaky', 'flaky', null],
    ['no-device', 'error', 'infra'],
    ['row[0]', 'passed', null],
    ['spender', 'error', 'budget'],
    ['late', 'skipped', 'budget'],
    ['face-id', 'skipped', 'platform'],
  ]);
  assert.deepEqual(summary.totals, { tests: 8, passed: 3, flaky: 1, failed: 1, errors: 2, skipped: 2, platformSkipped: 1, notFinished: 0 });
  assert.deepEqual([summary.tests[5]!.reason, summary.tests[5]!.budgetScope], ['budget', 'run']);
  assert.deepEqual(summary.problems.map((p) => [p.kind, p.testId, p.warning]), [['device', 'pass', true]]);
  // Stopped by the run's cost limit (4) wins over the infrastructure error (3) and the failure (1).
  assert.deepEqual([summary.outcome, summary.exitCode], ['stopped', 4]);
  assert.equal(summary.budget?.exceeded, true);
  assert.deepEqual(summary.tests[4]!.params, { user: 'ann' });
  assert.equal(summary.tests[0]!.file, '.apollo/tests/pass.yaml');
  assert.equal(summary.tests[2]!.attempts, 2);
});

test('a run in progress: state running, no outcome or exit code yet, the tests without a result as skipped (not-finished)', async () => {
  const all = summaries();
  const started = all['a run that just started']!;
  assert.deepEqual([started.state, started.outcome, started.exitCode], ['running', null, null]);
  assert.deepEqual(started.tests.map((x) => [x.id, x.status, x.type, x.message, x.file, x.params]), [
    ['checkout', 'skipped', 'not-finished', 'not finished: it was running when this summary was written', 'checkout.yaml', null],
    ['rows[1]', 'skipped', 'not-finished', 'not finished: it had not started when this summary was written', null, { n: '1' }],
  ]);
  assert.deepEqual(started.totals, { tests: 2, passed: 0, flaky: 0, failed: 0, errors: 0, skipped: 2, platformSkipped: 0, notFinished: 2 });

  // The same run as the full fixture, still going: the same finished tests, two more without a result, and no verdict on the run.
  const done = all['every kind of test and problem, with a budget']!;
  const going = all['a run in progress, with every kind of finished test']!;
  assert.deepEqual([going.state, going.outcome, going.exitCode], ['running', null, null]);
  assert.deepEqual([done.state, done.outcome, done.exitCode], ['done', 'config_error', 2]);
  assert.equal(going.totals.tests, done.totals.tests + 2);
  assert.deepEqual([going.totals.notFinished, going.totals.skipped], [2, done.totals.skipped + 2]);
  assert.deepEqual({ ...going.totals, tests: 0, skipped: 0, notFinished: 0 }, { ...done.totals, tests: 0, skipped: 0, notFinished: 0 }, 'the finished tests count as they do in the final file');
  const unfinished = going.tests.filter((x) => x.type === 'not-finished');
  assert.deepEqual(unfinished.map((x) => x.id), ['checkout', 'rows[1]']);
  // After the tests that have a result or did not start, before the ones skipped for their platform.
  assert.deepEqual(going.tests.slice(-3).map((x) => x.type), ['not-finished', 'not-finished', 'platform']);
  assert.equal(going.totals.tests, going.totals.passed + going.totals.failed + going.totals.errors + going.totals.skipped, 'as totals.tests is described');

  // Every summary of a run that ended says so, and has no test without a result.
  for (const [what, summary] of Object.entries(all)) {
    if (summary.state === 'running') continue;
    assert.equal(summary.state, 'done', what);
    assert.equal(summary.totals.notFinished, 0, what);
    assert.ok(summary.tests.every((x) => x.type !== 'not-finished'), what);
  }
});

test('every summary.json a run writes while it goes validates against the schema, and each says what is known so far', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-summary-live-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const artifactsDir = path.join(dir, 'artifacts');
  // pass; fail; fail then pass on a retry (flaky); no device (error); `spender` is stopped by the run's cost limit, so `late` does not start.
  const scripts: Record<string, FakeStep[][]> = {
    pass: [[tap(), done()]],
    fail: [[failed()]],
    flaky: [[failed()], [tap(), done()]],
    spender: [[tap(0.02), done(0.02)]],
  };
  const attempt = new Map<string, number>();
  /** The file as it is on disk at each point where the run is known to have written it. */
  const seen: { at: string; text: string }[] = [];
  const look = (at: string): void => {
    const file = path.join(artifactsDir, 'summary.json');
    if (!existsSync(file)) return;
    const text = readFileSync(file, 'utf8');
    if (seen.at(-1)?.text !== text) seen.push({ at, text });
  };
  const out = await runSuite({
    suiteName: 'smoke',
    tests: [compiled('pass'), compiled('fail'), compiled('flaky', { retries: 1 }), compiled('no-device'), compiled('row[0]', { params: { user: 'ann' } }), compiled('spender'), compiled('late')],
    skipped: [{ test: compiled('face-id', { platforms: ['ios'] }), reason: 'test runs on ios only; the device is android' }],
    artifactsDir,
    // No spacing: every test's write happens before the next test asks for its device.
    liveSummary: true,
    liveSummaryIntervalMs: 0,
    acquireDriver: async (test): Promise<DriverLease> => {
      look(`before ${test.id} gets a device`);
      if (test.id === 'no-device') throw new Error('no emulator matched');
      return { driver: new FakeApp(counterApp()), platform: 'android', release: () => ({}) };
    },
    llm: (meter, test) => {
      const n = attempt.get(test.id) ?? 0;
      attempt.set(test.id, n + 1);
      return fakeLlm({ planner: scripts[test.id]?.[n] ?? [tap(), done()] }, { meter, pricing: PRICING }).llm;
    },
    // Opened once the test has its device: the run's first summary.json is in place by then.
    sink: (test) => {
      look(`${test.id} starts`);
      return { finish: () => {} };
    },
    budget: { maxCostUsdPerRun: 0.03 },
    filePathPrefix: '.apollo/tests',
    testOptions: { appIds: [SHOP_APP], graceMs: 50 },
  });
  assert.ok(out.reports, JSON.stringify(out.problems));
  look('the run ended');

  const docs = seen.map(({ at, text }) => ({ at, doc: JSON.parse(text) as RunSummaryJson }));
  for (const { at, doc } of docs) await assertValid(doc, `summary.json when ${at}`);
  const running = docs.slice(0, -1);
  const last = docs.at(-1)!.doc;
  assert.ok(running.length >= 6, `the file was rewritten as tests finished: ${docs.map((d) => d.at).join('; ')}`);

  // The first file: the run has started, and no test has a result.
  const first = docs[0]!.doc;
  assert.deepEqual([first.state, first.outcome, first.exitCode], ['running', null, null]);
  assert.deepEqual(first.tests.map((x) => [x.id, x.status, x.type]), [
    ...['pass', 'fail', 'flaky', 'no-device', 'row[0]', 'spender', 'late'].map((id) => [id, 'skipped', 'not-finished']),
    ['face-id', 'skipped', 'platform'],
  ]);
  assert.deepEqual(first.totals, { tests: 8, passed: 0, flaky: 0, failed: 0, errors: 0, skipped: 8, platformSkipped: 1, notFinished: 7 });
  assert.equal(first.tests[0]!.file, '.apollo/tests/pass.yaml');

  // Every file before the last: still running, the same tests, and never fewer results than the file before.
  let finishedBefore = 0;
  for (const { at, doc } of running) {
    assert.deepEqual([doc.state, doc.outcome, doc.exitCode], ['running', null, null], at);
    assert.equal(doc.totals.tests, 8, at);
    assert.deepEqual(doc.tests.map((x) => x.id).sort(), last.tests.map((x) => x.id).sort(), at);
    const finished = doc.totals.tests - (doc.totals.notFinished ?? -1) - doc.totals.platformSkipped;
    assert.ok(finished >= finishedBefore, `${at}: ${finished} finished after ${finishedBefore}`);
    finishedBefore = finished;
    assert.equal(doc.tests.filter((x) => x.type === 'not-finished').length, doc.totals.notFinished, at);
    assert.equal(doc.totals.tests, doc.totals.passed + doc.totals.failed + doc.totals.errors + doc.totals.skipped, at);
  }
  // A verdict is in the file as soon as its test is over: `pass` passed before `fail` got its device.
  const beforeFail = docs.find((d) => d.at === 'before fail gets a device')!.doc;
  assert.deepEqual(beforeFail.tests.slice(0, 2).map((x) => [x.id, x.status, x.type]), [['pass', 'passed', null], ['fail', 'skipped', 'not-finished']]);
  assert.deepEqual([beforeFail.totals.passed, beforeFail.totals.notFinished], [1, 6]);
  assert.match(String(beforeFail.tests[1]!.message), /^not finished: it had not started/);

  // The last file is the run's final summary.
  assert.deepEqual([last.state, last.outcome, last.exitCode], ['done', 'stopped', 4]);
  assert.equal(last.totals.notFinished, 0);
  assert.ok(last.tests.every((x) => x.type !== 'not-finished'));
  assert.deepEqual(last, JSON.parse(JSON.stringify(out.summary)));
});

test('the schema rejects what would break a reader', async () => {
  const schema = await readSchema();
  const good = (): Record<string, unknown> => JSON.parse(JSON.stringify(summaries()['every kind of test and problem, with a budget'])) as Record<string, unknown>;
  const firstTest = (doc: Record<string, unknown>): Record<string, unknown> => (doc.tests as Record<string, unknown>[])[0]!;
  const broken: [string, (doc: Record<string, unknown>) => void, RegExp][] = [
    ['another schemaVersion', (d) => { d.schemaVersion = 3; }, /schemaVersion: expected 2/],
    ['no schemaVersion', (d) => { delete d.schemaVersion; }, /missing schemaVersion/],
    ['an outcome outside the set', (d) => { d.outcome = 'error'; }, /\$\.outcome/],
    ['an exit code outside the set', (d) => { d.exitCode = 130; }, /\$\.exitCode/],
    ['a time that is not ISO 8601 UTC', (d) => { d.startedAt = '20 Dec 2026'; }, /\$\.startedAt/],
    ['no totals', (d) => { delete d.totals; }, /missing totals/],
    ['a count that is not a whole number', (d) => { (d.totals as Record<string, unknown>).passed = 1.5; }, /\$\.totals\.passed/],
    ['a negative count', (d) => { (d.totals as Record<string, unknown>).skipped = -1; }, /\$\.totals\.skipped/],
    ['tests that are not a list', (d) => { d.tests = {}; }, /\$\.tests: expected array/],
    ['a status outside the set', (d) => { firstTest(d).status = 'broken'; }, /\$\.tests\[0\]\.status/],
    ['a test without an id', (d) => { delete firstTest(d).id; }, /\$\.tests\[0\]: missing id/],
    ['a cost that is a string', (d) => { firstTest(d).costUsd = '0.12'; }, /\$\.tests\[0\]\.costUsd/],
    ['zero attempts', (d) => { firstTest(d).attempts = 0; }, /\$\.tests\[0\]\.attempts/],
    ['a params value that is not a string', (d) => { (d.tests as Record<string, unknown>[])[1]!.params = { user: 1 }; }, /\$\.tests\[1\]\.params/],
    ['an artifact that is not a path', (d) => { firstTest(d).artifacts = [1]; }, /\$\.tests\[0\]\.artifacts/],
    ['cache counts without hits', (d) => { delete (firstTest(d).cache as Record<string, unknown>).hits; }, /\$\.tests\[0\]\.cache/],
    ['a problem without its warning flag', (d) => { delete (d.problems as Record<string, unknown>[])[0]!.warning; }, /\$\.problems\[0\]: missing warning/],
    ['a budget whose limit is a string', (d) => { (d.budget as Record<string, unknown>).limitUsd = 'none'; }, /\$\.budget\.limitUsd/],
  ];
  assert.deepEqual(violations(good(), schema, schema), []);
  for (const [what, breakIt, expected] of broken) {
    const doc = good();
    breakIt(doc);
    const found = violations(doc, schema, schema);
    assert.ok(found.length > 0 && found.some((v) => expected.test(v)), `${what}: ${JSON.stringify(found)}`);
    assert.equal(RunSummary.safeParse(doc).success, false, `${what}: the model rejects it too`);
  }
});

test('a field added later still validates against the published schema; the tests catch one the schema does not describe', async () => {
  const schema = await readSchema();
  const doc = JSON.parse(JSON.stringify(summaries()['all passed'])) as Record<string, unknown>;
  doc.device = 'emulator-5554';
  (doc.tests as Record<string, unknown>[])[0]!.retryReason = 'flaky network';
  (doc.totals as Record<string, unknown>).quarantined = 0;
  assert.deepEqual(violations(doc, schema, schema), [], 'the published schema is open');
  assert.deepEqual(violations(doc, schema, schema, { closed: true }).sort(), [
    '$.tests[0]: retryReason is not in the schema',
    '$.totals: quarantined is not in the schema',
    '$: device is not in the schema',
  ]);
  assert.equal(RunSummary.safeParse(doc).success, false, 'the model is strict, so a field the runner adds must be added to it');
  // A params row has any keys: they are the test's own.
  const withParams = JSON.parse(JSON.stringify(summaries()['every kind of test and problem, with a budget'])) as { tests: { params: Record<string, string> | null }[] };
  withParams.tests[1]!.params = { anything: 'goes', 'with spaces': 'too' };
  assert.deepEqual(violations(withParams, schema, schema, { closed: true }), []);
});

test('the validator refuses a keyword it does not know', () => {
  assert.throws(() => violations('x', { type: 'string', maxLength: 3 }, {}), /does not know the keyword "maxLength"/);
  assert.throws(() => violations('x', { $ref: '#/$defs/nope' }, { $defs: {} }), /cannot resolve \$ref/);
});
