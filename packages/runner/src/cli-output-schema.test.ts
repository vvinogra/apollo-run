// The documents `apollo-run` prints with `--json` and their published JSON Schemas (openspec/specs/
// ci-reporting, "Result of a run as JSON" and "Published schemas of the CLI's documents"): each
// checked-in schema file is what its model generates, every field has a description, and the
// result of a passing run, a failing run, a configuration error, a cancelled run, a run at its
// cost limit and a run with nothing to rerun, a plan that is ready and one that is not, and the
// error document all validate against the file a consumer would use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PLANNER_MODEL, fakeLlm } from '@apollo-run/agent/testing';
import {
  CLI_ERROR_SCHEMA_FILE,
  CLI_OUTPUT_SCHEMAS,
  CliErrorDocument,
  RUN_PLAN_SCHEMA_FILE,
  RUN_RESULT_SCHEMA_FILE,
  RunPlanDocument,
  RunResult,
  cliOutputJsonSchema,
  cliOutputSchemaTexts,
  type RunResultJson,
} from './cli-output-schema.js';
import { emptyRunPlan } from './dry-run.js';
import { ERROR_CODES, codedError, errorDocument } from './error-codes.js';
import { SCHEMA_ID_BASE } from './json-schema.js';
import { MAX_RESULT_MESSAGE, emptyRunResult, runResultJson, shownPath } from './run-result.js';
import { publishedSchemaViolations, readPublishedSchema, schemaViolations, type JsonSchema } from './testing/index.js';
import { EMU, OPTIONS, TEST_YAML, done, failed, pricedTap, runWorld, tap } from './testing/run-world.js';

/** Validates against the checked-in schema file (open, and closed: no field the schema lacks) and against the model. */
function assertValid(document: unknown, file: (typeof CLI_OUTPUT_SCHEMAS)[number]['file'], what: string): void {
  assert.deepEqual(publishedSchemaViolations(document, file), [], `${what}: against ${file}`);
  const model = CLI_OUTPUT_SCHEMAS.find((s) => s.file === file)!.model;
  const parsed = model.safeParse(JSON.parse(JSON.stringify(document)));
  assert.ok(parsed.success, `${what}: against the model: ${parsed.success ? '' : parsed.error.message}`);
}

const THREE = { '.apollo/tests/a.yaml': TEST_YAML('a'), '.apollo/tests/b.yaml': TEST_YAML('b', 'retries: 1\n'), '.apollo/tests/c.yaml': TEST_YAML('c') };

// ---- The schema files ----

test('each checked-in schema file is what its model generates', () => {
  assert.deepEqual(CLI_OUTPUT_SCHEMAS.map((s) => s.file), ['run-result.v1.schema.json', 'run-plan.v1.schema.json', 'cli-error.v1.schema.json']);
  assert.deepEqual([RUN_RESULT_SCHEMA_FILE, RUN_PLAN_SCHEMA_FILE, CLI_ERROR_SCHEMA_FILE], CLI_OUTPUT_SCHEMAS.map((s) => s.file));
  for (const [file, text] of Object.entries(cliOutputSchemaTexts())) {
    assert.equal(
      readFileSync(new URL(`../schemas/${file}`, import.meta.url), 'utf8'),
      text,
      `packages/runner/schemas/${file} is out of date: run "npm run schema -w @apollo-run/runner" and commit the file`,
    );
  }
});

test('each schema is draft 2020-12, names its version, and is open to new fields', () => {
  for (const { file } of CLI_OUTPUT_SCHEMAS) {
    const schema = readPublishedSchema(file);
    assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema', file);
    assert.equal(schema.$id, `${SCHEMA_ID_BASE}${file}`, file);
    assert.match(String(schema.title), /schemaVersion 1\b/, file);
    assert.equal((schema.properties as Record<string, JsonSchema>).schemaVersion!.const, 1, file);
    // Additive changes keep the version, so no object may forbid a field it does not know.
    assert.doesNotMatch(JSON.stringify(schema), /"additionalProperties":\s*false/, file);
    assert.deepEqual(cliOutputJsonSchema(file), schema, file);
  }
});

test('every field of every schema has a description', () => {
  for (const { file } of CLI_OUTPUT_SCHEMAS) {
    const schema = readPublishedSchema(file);
    const missing: string[] = [];
    const walk = (s: JsonSchema, at: string): void => {
      // A reference is described where it is used or where it is defined.
      if (typeof s.description !== 'string' || s.description.trim() === '') missing.push(at);
      for (const [key, p] of Object.entries((s.properties ?? {}) as Record<string, JsonSchema>)) walk(p, `${at}.${key}`);
      // The parts of a list's items and of a map's values are fields too.
      for (const part of [s.items, s.additionalProperties, ...((s.anyOf ?? []) as JsonSchema[])]) {
        if (part && typeof part === 'object') for (const [key, p] of Object.entries(((part as JsonSchema).properties ?? {}) as Record<string, JsonSchema>)) walk(p, `${at}[].${key}`);
      }
    };
    walk(schema, '$');
    for (const [name, def] of Object.entries((schema.$defs ?? {}) as Record<string, JsonSchema>)) walk(def, `$defs.${name}`);
    assert.deepEqual(missing, [], file);
  }
});

test('a code is a plain string in every schema: a new code does not change the schema', () => {
  for (const { file } of CLI_OUTPUT_SCHEMAS) {
    const schema = readPublishedSchema(file);
    const defs = (schema.$defs ?? {}) as Record<string, JsonSchema>;
    const holder = defs.error ?? defs.problem;
    assert.ok(holder, file);
    const code = (holder.properties as Record<string, JsonSchema>).code!;
    assert.equal(code.type, 'string', file);
    assert.equal(code.enum, undefined, file);
    // Its description still names every code there is.
    for (const name of Object.keys(ERROR_CODES)) assert.ok(String(code.description).includes(`\`${name}\``), `${file}: ${name}`);
  }
});

// ---- The result of a run ----

test('a passing run: outcome passed, the totals, nothing listed, the report paths; it validates', async (t) => {
  const w = await runWorld(t, THREE);
  const run = await w.run({ maxRunCostUsd: 5 });
  const doc = runResultJson(run, { cwd: w.root, strict: false });
  assertValid(doc, RUN_RESULT_SCHEMA_FILE, 'a passing run');
  assert.deepEqual(Object.keys(doc), ['schemaVersion', 'message', 'outcome', 'exitCode', 'cancelled', 'totals', 'durationMs', 'cost', 'notPassed', 'problems', 'reports', 'artifactsDir', 'next']);
  assert.deepEqual([doc.schemaVersion, doc.outcome, doc.exitCode, doc.cancelled], [1, 'passed', 0, false]);
  assert.deepEqual(doc.totals, { tests: 3, passed: 3, flaky: 0, failed: 0, errors: 0, skipped: 0, platformSkipped: 0 });
  assert.equal(doc.message, '3 tests: 3 passed');
  assert.deepEqual([doc.notPassed, doc.problems, doc.next], [[], [], []]);
  assert.deepEqual(doc.reports, { junit: path.join('artifacts', 'junit.xml'), summary: path.join('artifacts', 'summary.md'), json: path.join('artifacts', 'summary.json') });
  assert.equal(doc.artifactsDir, 'artifacts');
  assert.equal(doc.cost.limitUsd, 5);
  assert.equal(typeof doc.cost.usedUsd, 'number');
  assert.ok(typeof doc.durationMs === 'number' && doc.durationMs >= 0);
});

test('a failing run: only the test that did not pass is listed, with its attempts, device and last attempt\'s directory, and what to do next', async (t) => {
  const w = await runWorld(t, THREE);
  w.scripts.b = [[failed()], [failed('the total is wrong')]];
  const run = await w.run();
  const doc = runResultJson(run, { cwd: w.root, strict: false });
  assertValid(doc, RUN_RESULT_SCHEMA_FILE, 'a failing run');
  assert.deepEqual([doc.outcome, doc.exitCode], ['failed', 1]);
  assert.deepEqual(doc.totals, { tests: 3, passed: 2, flaky: 0, failed: 1, errors: 0, skipped: 0, platformSkipped: 0 });
  assert.equal(doc.message, '3 tests: 2 passed, 1 failed');
  assert.equal(doc.notPassed.length, 1, 'passed tests are counted, not listed');
  const b = doc.notPassed[0]!;
  assert.deepEqual([b.id, b.file, b.status, b.type, b.attempts], ['b', '.apollo/tests/b.yaml', 'failed', 'step', 2]);
  assert.match(b.message, /the total is wrong/);
  assert.doesNotMatch(b.message, /\n/);
  assert.deepEqual(b.devices, [{ id: 'fake-1', platform: 'android', role: null }]);
  // The directory of the last attempt: its events.jsonl is there.
  assert.equal(b.artifactsDir, path.join('artifacts', 'attempts', '2', 'b'));
  assert.ok(readFileSync(path.join(w.root, b.artifactsDir!, 'events.jsonl'), 'utf8').length > 0);
  assert.deepEqual(doc.problems, []);
  assert.deepEqual(doc.next, [
    `Results: ${path.join('artifacts', 'summary.md')} (for a program: ${path.join('artifacts', 'summary.json')})`,
    'Open the report: apollo-run report artifacts',
    'Rerun what did not pass: apollo-run run --last-failed (with your other flags)',
  ]);
  // The same numbers as summary.json, which has every test.
  const summary = JSON.parse(readFileSync(path.join(w.root, 'artifacts', 'summary.json'), 'utf8')) as { totals: Record<string, number>; tests: unknown[]; exitCode: number };
  const { notFinished: _notFinished, ...totals } = summary.totals;
  assert.deepEqual(doc.totals, totals);
  assert.equal(summary.tests.length, 3);
});

test('another artifacts dir: the paths and the commands in next name it', async (t) => {
  const w = await runWorld(t, { '.apollo/tests/a.yaml': TEST_YAML('a') });
  w.scripts.a = [[failed()]];
  const doc = runResultJson(await w.run({ artifacts: 'out/ci run' }), { cwd: w.root, strict: false });
  assertValid(doc, RUN_RESULT_SCHEMA_FILE, 'another artifacts dir');
  assert.equal(doc.artifactsDir, path.join('out', 'ci run'));
  assert.deepEqual(doc.next.slice(1), [
    'Open the report: apollo-run report \'out/ci run\'',
    'Rerun what did not pass: apollo-run run --last-failed --artifacts \'out/ci run\' (with your other flags)',
  ]);
  // Outside the directory the command ran in: absolute.
  assert.equal(shownPath('/elsewhere/artifacts', '/work/app'), '/elsewhere/artifacts');
  assert.equal(shownPath('/work/app', '/work/app'), '.');
  assert.equal(shownPath('artifacts/tests/a', '/work/app'), path.join('artifacts', 'tests', 'a'));
});

test('a configuration error: outcome config_error, zero totals, no reports, the problem with its code and hint; nothing to do next but fix it', async (t) => {
  const w = await runWorld(t, THREE);
  const run = await w.run({ paths: ['nope.yaml'] });
  const doc = runResultJson(run, { cwd: w.root, strict: false });
  assertValid(doc, RUN_RESULT_SCHEMA_FILE, 'a configuration error');
  assert.deepEqual([doc.outcome, doc.exitCode, doc.reports], ['config_error', 2, null]);
  assert.deepEqual(doc.totals, { tests: 0, passed: 0, flaky: 0, failed: 0, errors: 0, skipped: 0, platformSkipped: 0 });
  assert.equal(doc.problems.length, 1);
  assert.deepEqual({ ...doc.problems[0]!, message: '' }, { ...codedError('test_not_found', ''), testId: null, warning: false });
  assert.match(doc.problems[0]!.message, /^test not found: nope\.yaml/);
  assert.equal(doc.message, 'the run did not start: 1 problem to fix');
  assert.deepEqual([doc.notPassed, doc.next], [[], []]);
});

test('a cancelled run: outcome stopped, the tests that did not start are listed, and cancelled_by_signal says why, retryable', async (t) => {
  const w = await runWorld(t, THREE);
  const controller = new AbortController();
  controller.abort(new Error('cancelled by signal'));
  const run = await w.run({}, { signal: controller.signal });
  const doc = runResultJson(run, { cwd: w.root, strict: false });
  assertValid(doc, RUN_RESULT_SCHEMA_FILE, 'a cancelled run');
  assert.deepEqual([doc.outcome, doc.exitCode, doc.cancelled], ['stopped', 4, true]);
  assert.deepEqual(doc.notPassed.map((x) => [x.id, x.status, x.type, x.attempts, x.devices, x.artifactsDir]), [
    ['a', 'skipped', 'cancelled', null, [], null],
    ['b', 'skipped', 'cancelled', null, [], null],
    ['c', 'skipped', 'cancelled', null, [], null],
  ]);
  assert.deepEqual(doc.problems, [{ ...codedError('cancelled_by_signal', 'the run was cancelled: 3 tests did not start'), testId: null, warning: false }]);
  assert.equal(doc.problems[0]!.retryable, true);
  assert.equal(doc.message, '3 tests: 3 skipped; the run was cancelled');
  assert.equal(doc.next.length, 3, 'the reports were written');
});

test('the run cost limit: cost_limit_reached, not retryable, with the limit and what it stopped', async (t) => {
  const w = await runWorld(t, THREE);
  // $1 per million input tokens: each planner call costs $0.02. a spends $0.04 and passes; the
  // first call of b takes the run to $0.06, over the $0.05 run limit, so b stops and c never starts.
  const pricey = pricedTap(20_000);
  const run = await w.run({ maxRunCostUsd: 0.05 }, {
    llm: (_config, meter) => fakeLlm({ planner: [pricey, pricey, done()] }, { meter, pricing: { [PLANNER_MODEL]: { input: 1, output: 0 } } }).llm,
  });
  const doc = runResultJson(run, { cwd: w.root, strict: false });
  assertValid(doc, RUN_RESULT_SCHEMA_FILE, 'a run at its cost limit');
  assert.deepEqual([doc.outcome, doc.exitCode, doc.cancelled], ['stopped', 4, false]);
  assert.deepEqual(doc.problems, [{ ...codedError('cost_limit_reached', 'the run reached its cost limit of $0.05: 1 test was stopped, 1 test did not start'), testId: null, warning: false }]);
  assert.equal(doc.problems[0]!.retryable, false);
  assert.deepEqual(doc.notPassed.map((x) => [x.id, x.status, x.type]), [['b', 'error', 'budget'], ['c', 'skipped', 'budget']]);
  assert.equal(doc.message, '3 tests: 1 passed, 1 error, 1 skipped; the run reached its cost limit');
  assert.deepEqual(doc.cost.limitUsd, 0.05);
});

test('--strict: a flaky test did not pass and is listed, as --last-failed --strict would rerun it; without it, it passed', async (t) => {
  const w = await runWorld(t, THREE);
  w.scripts.b = [[failed()], [tap(), done()]];
  const run = await w.run();
  const lenient = runResultJson(run, { cwd: w.root, strict: false });
  assert.deepEqual([lenient.exitCode, lenient.totals.flaky, lenient.notPassed], [0, 1, []]);
  assert.equal(lenient.message, '3 tests: 3 passed (1 flaky)');

  const strictWorld = await runWorld(t, THREE);
  strictWorld.scripts.b = [[failed()], [tap(), done()]];
  const strict = runResultJson(await strictWorld.run({ strict: true }), { cwd: strictWorld.root, strict: true });
  assertValid(strict, RUN_RESULT_SCHEMA_FILE, 'a strict flaky run');
  assert.equal(strict.exitCode, 1);
  assert.deepEqual(strict.notPassed.map((x) => [x.id, x.status, x.type, x.attempts]), [['b', 'flaky', null, 2]]);
});

test('a test that got no device is listed as an error with no device and no directory; a platform skip is counted, not listed', async (t) => {
  const w = await runWorld(t, { '.apollo/tests/a.yaml': TEST_YAML('a'), '.apollo/tests/ios.yaml': TEST_YAML('ios', 'platforms: [ios]\n') });
  w.deps.pool().acquire = async () => { throw new Error('no device: none connected'); };
  const doc = runResultJson(await w.run({ platform: 'android' }), { cwd: w.root, strict: false });
  assertValid(doc, RUN_RESULT_SCHEMA_FILE, 'no device');
  assert.deepEqual([doc.outcome, doc.exitCode], ['infra_error', 3]);
  assert.deepEqual(doc.totals, { tests: 2, passed: 0, flaky: 0, failed: 0, errors: 1, skipped: 1, platformSkipped: 1 });
  assert.deepEqual(doc.notPassed.map((x) => [x.id, x.status, x.type, x.devices]), [['a', 'error', 'infra', []]]);
  assert.match(doc.notPassed[0]!.message, /^not run: no device/);
});

test('a warning is a problem with warning true and the code device_quarantined; a long message is cut', async (t) => {
  const w = await runWorld(t, { '.apollo/tests/a.yaml': TEST_YAML('a') });
  w.scripts.a = [[failed('x'.repeat(2000))]];
  const run = await w.run();
  const doc = runResultJson({ ...run, problems: [...run.problems, { kind: 'device', testId: 'a', message: 'device emu-1 is quarantined after test a', warning: true }] }, { cwd: w.root, strict: false });
  assertValid(doc, RUN_RESULT_SCHEMA_FILE, 'a warning');
  assert.deepEqual(doc.problems, [{ ...codedError('device_quarantined', 'device emu-1 is quarantined after test a'), testId: 'a', warning: true }]);
  assert.ok(doc.notPassed[0]!.message.length <= MAX_RESULT_MESSAGE, 'summary.json has the whole message');
});

test('secrets: a problem\'s and a test\'s texts are masked, as in the reports', async (t) => {
  const w = await runWorld(t, {
    '.apollo/env/dev.yaml': 'secrets:\n  password: ${APP_PASSWORD}\n',
    '.apollo/tests/login.yaml': 'name: L\nsteps:\n  - Tap Next\n  - Type ${secrets.password} into the field\n',
  });
  const run = await w.run({}, { env: { APP_PASSWORD: 'hunter2-secret' } });
  const doc = runResultJson({ ...run, problems: [{ kind: 'sink', message: 'could not write hunter2-secret.png' }] }, { cwd: w.root, strict: false });
  assertValid(doc, RUN_RESULT_SCHEMA_FILE, 'secrets');
  assert.equal(doc.notPassed.length, 1);
  assert.doesNotMatch(JSON.stringify(doc), /hunter2-secret/);
  assert.equal(doc.problems[0]!.message, 'could not write ${secrets.password}.png');
});

test('nothing to rerun is a result, not an error: outcome passed, zero totals, no duration, a message that says so', () => {
  const doc: RunResultJson = emptyRunResult({ message: 'nothing to run: no test of the previous run failed (artifacts/summary.json)', artifactsDir: '/work/app/artifacts', cwd: '/work/app' });
  assertValid(doc, RUN_RESULT_SCHEMA_FILE, 'nothing to rerun');
  assert.deepEqual([doc.outcome, doc.exitCode, doc.durationMs, doc.reports, doc.artifactsDir], ['passed', 0, null, null, 'artifacts']);
  assert.equal(doc.totals.tests, 0);
  assert.match(doc.message, /no test of the previous run failed/);
});

// ---- The plan and the error document ----

test('a plan validates: a run that could start, one that could not, one with no device, and one with nothing to rerun', async (t) => {
  const files = { ...THREE, '.apollo/env/dev.yaml': 'app:\n  android: com.example.shop\n', '.apollo/tests/pair.yaml': 'name: P\ndevices:\n  alice: { platform: android }\n  bob: { platform: ios }\nsteps:\n  - Tap Next\n' };
  const ready = await runWorld(t, files, [EMU, { id: 'sim-1', platform: 'ios', kind: 'simulator', name: 'iPhone', osVersion: '18', state: 'ready' }]);
  await writeFile(ready.userConfigPath, 'models:\n  default: anthropic/claude-sonnet-5-5\nallow: [deep-links]\n');
  const a = await ready.dryRun({ maxCostUsd: 1, shards: 2 });
  assert.equal(a.exitCode, 0, JSON.stringify(a.plan.problems));
  assertValid(a.plan, RUN_PLAN_SCHEMA_FILE, 'a plan that is ready');

  const broken = await runWorld(t, files);
  const b = await broken.dryRun({ paths: ['nope.yaml'] });
  assert.equal(b.exitCode, 2);
  assertValid(b.plan, RUN_PLAN_SCHEMA_FILE, 'a plan with a configuration error');

  const none = await runWorld(t, files, []);
  const c = await none.dryRun({ platform: 'android' });
  assert.equal(c.exitCode, 3);
  assertValid(c.plan, RUN_PLAN_SCHEMA_FILE, 'a plan with no device');
  assert.ok(c.plan.skipped.length > 0);

  const outside = await runWorld(t, {});
  assertValid((await outside.dryRun()).plan, RUN_PLAN_SCHEMA_FILE, 'a plan with no workspace');
  assertValid(emptyRunPlan(OPTIONS, { message: 'nothing to run', cwd: '/work/app' }).plan, RUN_PLAN_SCHEMA_FILE, 'a plan with nothing to rerun');
});

test('the error document validates, for every code; only it has an error key', async (t) => {
  for (const code of Object.keys(ERROR_CODES) as (keyof typeof ERROR_CODES)[]) {
    assertValid(errorDocument(codedError(code, `what went wrong (${code})`)), CLI_ERROR_SCHEMA_FILE, code);
  }
  assertValid(errorDocument(codedError('usage_error', 'unknown option "--jsno"', 'Run "apollo-run run --help" for usage.'), 2), CLI_ERROR_SCHEMA_FILE, 'a usage error');
  const w = await runWorld(t, THREE);
  assert.ok(!('error' in runResultJson(await w.run(), { cwd: w.root, strict: false })));
  assert.ok(!('error' in (await w.dryRun()).plan));
  assert.ok(!Object.hasOwn(RunResult.shape, 'error') && !Object.hasOwn(RunPlanDocument.shape, 'error') && Object.hasOwn(CliErrorDocument.shape, 'error'));
});

test('the schemas reject what would break a reader', () => {
  const result = emptyRunResult({ message: 'm', artifactsDir: '/a', cwd: '/' });
  const bad: [string, unknown, string][] = [
    ['an outcome that is not one of the five', { ...result, outcome: 'ok' }, RUN_RESULT_SCHEMA_FILE],
    ['an exit code that is not a run\'s', { ...result, exitCode: 130 }, RUN_RESULT_SCHEMA_FILE],
    ['a missing problems list', { ...result, problems: undefined }, RUN_RESULT_SCHEMA_FILE],
    ['a problem without a code', { ...result, problems: [{ message: 'm', hint: null, retryable: false, testId: null, warning: false }] }, RUN_RESULT_SCHEMA_FILE],
    ['a retryable that is not a boolean', errorDocument({ ...codedError('usage_error', 'm'), retryable: 'no' as never }), CLI_ERROR_SCHEMA_FILE],
    ['an error document without its error', { schemaVersion: 1, exitCode: 2 }, CLI_ERROR_SCHEMA_FILE],
    ['another schemaVersion', { ...errorDocument(codedError('usage_error', 'm')), schemaVersion: 2 }, CLI_ERROR_SCHEMA_FILE],
  ];
  for (const [what, doc, file] of bad) {
    const schema = readPublishedSchema(file);
    assert.notDeepEqual(schemaViolations(JSON.parse(JSON.stringify(doc)), schema), [], what);
  }
});
