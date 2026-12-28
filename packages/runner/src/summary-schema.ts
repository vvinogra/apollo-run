import { z } from 'zod';
import { SCHEMA_ID_BASE, publishedJsonSchema, schemaText } from './json-schema.js';

/**
 * The shape of `summary.json`, as one zod model. Three things come from it, so they cannot drift:
 * the runner's summary types (`RunSummaryJson` and its parts, re-exported by reports.ts), the
 * published JSON Schema (`packages/runner/schemas/summary.v2.schema.json`, shipped in the npm
 * package as `schemas/summary.v2.schema.json`; `summaryJsonSchema()` generates it) and the
 * validation in the tests. Every field has a description: it is the schema's, and the text of
 * docs/summary-json.md.
 *
 * A field added after `schemaVersion` 2 first shipped is optional in the model (`state`,
 * `totals.notFinished`), so a summary written before it still validates; the runner always writes it.
 *
 * Compatibility (openspec/specs/ci-reporting, "summary.json schema"): a change that only adds
 * keeps `schemaVersion`: a new field (readers ignore fields they do not know, and the schema does
 * not forbid them), or a new value of a field typed as a plain string here (`type`, `reason`,
 * `budgetScope`, a problem's `kind`). Removing or renaming a field, changing its type or meaning,
 * or changing a closed set (an `enum` here: `status`, `outcome`, `exitCode`) increases
 * `schemaVersion`, with a new schema file beside the old one.
 *
 * `summary.json` carries no `$schema` key: `schemaVersion` names its schema, and there is no URL of
 * the project's own that would stay valid in every report ever written.
 *
 * After a change here, write the schema file again: `npm run schema -w @apollo-run/runner` (a test
 * fails until it matches).
 */

/** `schemaVersion` of the summary this module describes. */
export const SUMMARY_SCHEMA_VERSION = 2;

/** The schema's file name, in `packages/runner/schemas/` and in the npm package's `schemas/`. */
export const SUMMARY_SCHEMA_FILE = `summary.v${SUMMARY_SCHEMA_VERSION}.schema.json`;

/** The schema's `$id`: where the file is in the repository. An identifier; nothing fetches it. */
export const SUMMARY_SCHEMA_ID = `${SCHEMA_ID_BASE}${SUMMARY_SCHEMA_FILE}`;

/** A count: a whole number, 0 or more. */
const count = (): z.ZodNumber => z.number().int().min(0);

const Cache = z
  .strictObject({
    hits: count().describe('Action steps replayed from the cache, with no model call.'),
    misses: count().describe('Action steps that ran live.'),
    healQueued: count().describe('Of the misses, steps queued to self-heal: to be stored in the cache again.'),
    healed: count().describe('Of the queued steps, those the write after the test stored.'),
  })
  .meta({ id: 'cache', description: 'Replay-cache counts of action steps.' });

const PhaseTiming = z
  .strictObject({
    count: count().describe('How many times the phase ran.'),
    totalMs: z.number().min(0).describe('Its wall-clock time in ms, summed.'),
    maxMs: z.number().min(0).describe('Its longest run in ms.'),
    capped: count().optional().describe('`settle` only: settles that hit their cap with the screen still changing.'),
    waitedMs: z.number().min(0).optional().describe('`settle` only: of `totalMs`, the time spent waiting for a still screen (the rest is the observation).'),
  })
  .meta({ id: 'phaseTiming', description: 'Where the time of one action phase went.' });

const Timings = z
  .strictObject({
    plan: PhaseTiming.optional(),
    ground: PhaseTiming.optional(),
    validate: PhaseTiming.optional(),
    perform: PhaseTiming.optional(),
    settle: PhaseTiming.optional(),
    verify: PhaseTiming.optional(),
  })
  .describe('Time per action phase: plan, ground (model grounding), validate, perform, settle (waiting for a still screen) and verify. A phase that never ran is left out.');

const Test = z
  .strictObject({
    id: z.string().describe('The test id: the test file\'s path under the tests dir without its extension, with `[n]` appended for row n of a test with `params`.'),
    name: z.string().describe('The id, followed by the params row as ` [key=value, ...]` when there is one. The JUnit testcase name.'),
    file: z.string().nullable().describe('The test file, relative to the workspace root, with `/` separators. Null when the writer did not know it.'),
    params: z.record(z.string(), z.string()).nullable().describe('The params row this case ran with. Null for a test without `params`.'),
    status: z
      .enum(['passed', 'flaky', 'failed', 'error', 'skipped'])
      .describe(
        '`passed`; `flaky`: failed, then passed on a retry (counted as passed unless the run was `--strict`); `failed`: a verdict against the test or the app; '
        + '`error`: no verdict (a limit, a cancel, a device, driver or model problem); `skipped`: it did not run (`type` says why).',
      ),
    type: z
      .string()
      .nullable()
      .describe(
        'What decided the status. For `failed`: `assertion`, `stuck`, `verifier`, `max-actions` or `step`. '
        + 'For `error`: the `reason` (`timeout`, `budget`, `setup`, `cancelled`, `infra`), else `assertion` (an assert could not be evaluated) or `error`. '
        + 'For `skipped`: `budget`, `cancelled` or `aborted` (the run stopped before the test started), `not-finished` '
        + '(the run was still going when the file was written: only while `state` is `running`), or `platform` '
        + '(skipped for its platform: the run\'s excludes it, or no usable device of it is connected; `message` says why). Null for `passed` and `flaky`. New values may be added.',
      ),
    reason: z
      .string()
      .nullable()
      .describe(
        'Why the test was stopped before its verdict, or beside it: `timeout` (its time limit), `budget` (a cost or action limit: see `budgetScope`), '
        + '`setup` (a setup step did not pass), `cancelled` (the run was cancelled), `infra` (it could not run: no device, an install or sink failure). '
        + 'Null when nothing stopped it, and for a skipped test. New values may be added.',
      ),
    budgetScope: z
      .string()
      .nullable()
      .describe('For reason `budget`, the limit that was hit: `test` (the test\'s cost limit), `actions` (its action limit) or `run` (the run\'s cost limit). Null otherwise. New values may be added.'),
    message: z
      .string()
      .nullable()
      .describe('The result in a sentence, secrets masked: the verdict\'s reason, the error, or why the test did not run.'),
    durationMs: z.number().nullable().describe('The test\'s time in milliseconds, every attempt included. Null for a skipped test.'),
    costUsd: z.number().nullable().describe('The test\'s model spend in USD: every attempt, teardown included. Null for a skipped test.'),
    retriedCostUsd: z
      .number()
      .nullable()
      .describe('The part of `costUsd` spent by the attempts other than the reported one, for a retried test; 0 when it was not retried. Null for a skipped test.'),
    attempts: z.number().int().min(1).nullable().describe('How many attempts ran: 1 unless the test was retried. Null for a skipped test.'),
    cache: Cache.nullable().describe('The test\'s replay-cache counts over every attempt. Null when it did not read the cache.'),
    artifacts: z
      .array(z.string())
      .describe('The files the test left, every attempt\'s in order: `events.jsonl`, screenshots, video, `network.har`. Paths are relative to the directory the run was started in.'),
    flakyFailures: z
      .array(z.string())
      .describe('The messages of the attempts before the reported one, oldest first, secrets masked: for a `flaky` test the failures it recovered from, for a `failed` one its earlier failures. Empty when not retried.'),
    noDevice: z
      .boolean()
      .optional()
      .describe('True for a test skipped because no usable device of its platform was connected. `apollo-run run --last-failed` runs it again. Absent otherwise, also for a test skipped for the platform the run asked for.'),
  })
  .meta({ id: 'test', description: 'One test, or one params row of a test.' });

const Problem = z
  .strictObject({
    kind: z
      .string()
      .describe(
        'What went wrong: `spec` (a test, flow, suite or env file, or a selection that leaves no test), `config` (a models, limits or allow config, or a run setting), '
        + '`no-device`, `device` (a release, reset or install), `sink` (a test\'s artifacts), `reports`, `network` (a test\'s capture), `retry` '
        + '(a retry that ended in an error, so the earlier failed result stands) or `teardown` (a test\'s teardown did not pass). New values may be added.',
      ),
    testId: z.string().nullable().describe('The test it happened in. Null for a problem of the run.'),
    message: z.string().describe('The problem in a sentence, secrets masked.'),
    warning: z
      .boolean()
      .describe('true: the run recovered (a device set aside after its reset failed) or the test\'s result stands (a failed teardown, a push that only the shell posted), and the exit code did not change for it. false: it is counted in the exit code.'),
  })
  .meta({ id: 'problem', description: 'A problem of the run that is not one test\'s result.' });

/** `summary.json`: the run as data. */
export const RunSummary = z
  .strictObject({
    schemaVersion: z
      .literal(SUMMARY_SCHEMA_VERSION)
      .describe('The version of this format. A change that only adds fields or values keeps it; a change that breaks a reader increases it.'),
    state: z
      .enum(['running', 'done'])
      .optional()
      .describe(
        'Whether the run had ended when the file was written. `running`: it was still going; the file is rewritten as each test finishes, `outcome` and `exitCode` are null, '
        + 'and the tests without a result yet are listed as `skipped` with type `not-finished`. A run that was killed leaves its last such file. '
        + '`done`: the run ended, and this is its final summary. In every file `apollo-run run` writes.',
      ),
    outcome: z
      .enum(['passed', 'failed', 'config_error', 'infra_error', 'stopped'])
      .nullable()
      .describe(
        'The run\'s outcome, the name of `exitCode`: `passed` (0), `failed` (1), `config_error` (2), `infra_error` (3), `stopped` (4). Null while `state` is `running`, and when the writer did not know it. '
        + 'A run whose configuration fails before its first test writes no summary at all, so `config_error` is rare in a file. A failure to write the reports themselves is not counted.',
      ),
    exitCode: z
      .literal([0, 1, 2, 3, 4])
      .nullable()
      .describe(
        'The exit code of `apollo-run run`: 0 every test passed, 1 a test failed, 2 a usage or configuration error, 3 an infrastructure error (a device, driver, install or provider), '
        + '4 the run was stopped (its cost limit, or a cancel). When several apply, the first of 2, 4, 3, 1 wins. Null while `state` is `running`, and when the writer did not know it.',
      ),
    suiteName: z.string().describe('The run\'s name: the name of the workspace directory.'),
    suite: z
      .strictObject({
        name: z.string().describe('The `name` of the suite file.'),
        description: z.string().nullable().describe('The `description` of the suite file. Null when it has none.'),
      })
      .optional()
      .describe('The suite the run took with `--suite`, as its file describes itself. Absent from a run without a suite.'),
    flows: z
      .array(
        z.strictObject({
          flow: z.string().describe('The value of `flow:` that names the flow.'),
          name: z.string().nullable().describe('The `name` of the flow file. Null when it has none.'),
          description: z.string().nullable().describe('The `description` of the flow file. Null when it has none.'),
        }),
      )
      .optional()
      .describe('The flows the run\'s tests call, once each, sorted by `flow`; a test skipped for its platform adds none. Absent when they call none.'),
    startedAt: z.iso
      .datetime({ precision: 0 })
      .nullable()
      .describe('When the run started: ISO 8601, UTC, to the second (`2026-12-20T09:30:00Z`). Null when the writer had no valid time.'),
    durationMs: z.number().nullable().describe('How long the run took, in milliseconds (so far, while `state` is `running`). Null when the writer had no finite number.'),
    totals: z
      .strictObject({
        tests: count().describe('Every test listed in `tests`: `passed` + `failed` + `errors` + `skipped`.'),
        passed: count().describe('Tests that passed, the flaky ones included.'),
        flaky: count().describe('Of the passed tests, those that failed first and passed on a retry.'),
        failed: count().describe('Tests with status `failed`.'),
        errors: count().describe('Tests with status `error`.'),
        skipped: count().describe('Tests with status `skipped`: those the run did not start (they make the exit code 4), the `notFinished` ones and the `platformSkipped` ones.'),
        platformSkipped: count().describe('Of the skipped tests, those skipped for their platform, the run\'s or one with no connected device. They never change the exit code.'),
        notFinished: count()
          .optional()
          .describe('Of the skipped tests, those with type `not-finished`: without a result yet when the file was written. 0 once `state` is `done`. In every file `apollo-run run` writes.'),
      })
      .describe('How many tests ended how.'),
    costUsd: z.number().describe('The tests\' model spend in USD: the sum of their `costUsd` (of the tests that have finished, while `state` is `running`).'),
    cache: Cache.nullable().describe('The tests\' replay-cache counts, summed. Null when no test read the cache.'),
    timings: Timings.nullable().describe('Where the run\'s time went per action phase, summed over its tests. Null when no test reported any.'),
    tests: z
      .array(Test)
      .describe(
        'The tests that have a result, in suite order; then the tests the run did not start; then, while `state` is `running`, the tests not finished yet; '
        + 'then the tests skipped for their platform. Every test of the run is in every file of the run.',
      ),
    notRerun: z
      .array(
        z.strictObject({
          id: z.string().describe('The test id, as in `tests`.'),
          file: z.string().nullable().describe('The test file, as in `tests`.'),
          params: z.record(z.string(), z.string()).nullable().describe('The params row, as in `tests`. Null for a test without params.'),
          status: z.string().describe('The status it had when it last ran, or was last meant to.'),
          type: z.string().nullable().describe('The `type` it had then.'),
          noDevice: z.boolean().optional().describe('As in `tests`.'),
        }),
      )
      .optional()
      .describe(
        'In a `--last-failed` run narrowed by paths, a suite, tags or `--platform`: the tests of the previous run that did not pass and that this run did not rerun. '
        + 'The next `apollo-run run --last-failed` still runs them. This run did not run them: they count in neither `totals` nor the exit code, and are not in `tests`, except that one skipped for `--platform` is also listed there, and counted in `totals`, as skipped. Absent when there are none.',
      ),
    problems: z
      .array(Problem)
      .describe('The run\'s problems, in the order they were found: the run\'s own first, then each test\'s in suite order. Empty when there were none.'),
    budget: z
      .strictObject({
        costUsd: z.number().describe('What the run\'s meter charged, in USD, teardown and every attempt included.'),
        limitUsd: z.number().nullable().describe('The run\'s cost limit in USD. Null when it has none.'),
        exceeded: z.boolean().describe('Whether the run reached its cost limit.'),
        actionsUsed: count().describe('Device actions of all tests, teardown and every attempt included.'),
      })
      .optional()
      .describe('The run\'s spend against its cost limit. In every file `apollo-run run` writes.'),
  })
  .describe(
    'The machine-readable summary of one `apollo-run run`, written as `summary.json` in the artifacts directory: when the run starts its first test, '
    + 'again as each test finishes (`state` is `running`), and when the run ends (`state` is `done`). Each write replaces the file whole. '
    + 'A run whose configuration fails before its first test writes nothing.',
  );

/** `summary.json`: the run as data. Every field comes from the same input as the other reports. */
export type RunSummaryJson = z.infer<typeof RunSummary>;
/** Replay-cache counts (see the model's descriptions). */
export type RunSummaryJsonCache = z.infer<typeof Cache>;
export type RunSummaryJsonProblem = z.infer<typeof Problem>;
export type RunSummaryJsonTest = z.infer<typeof Test>;

type JsonSchema = Record<string, unknown>;

/**
 * The JSON Schema (draft 2020-12) of `summary.json`, as the checked-in schema file holds it. It is
 * open: no object forbids unknown fields (the model is strict only so the tests catch a field the
 * runner writes and the model lacks), so a document with a field added later still validates.
 */
export function summaryJsonSchema(): JsonSchema {
  return publishedJsonSchema(RunSummary, { file: SUMMARY_SCHEMA_FILE, title: `apollo-run summary.json (schemaVersion ${SUMMARY_SCHEMA_VERSION})` });
}

/** The schema file's text: `summaryJsonSchema()` with two-space indentation and a final newline. */
export function summaryJsonSchemaText(): string {
  return schemaText(summaryJsonSchema());
}
