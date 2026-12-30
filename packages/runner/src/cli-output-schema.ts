import { z } from 'zod';
import { CLI_ERROR_SCHEMA_VERSION, ERROR_CODE_NAMES } from './error-codes.js';
import { publishedJsonSchema, schemaText } from './json-schema.js';

/**
 * The documents `apollo-run` prints on stdout with `--json`, as zod models (openspec/specs/
 * ci-reporting, "Published schemas of the CLI's documents"): the result of `run --json`, the plan
 * of `run --dry-run --json`, and the error document every `--json` command prints when it cannot
 * print its own. As with `summary.json` (summary-schema.ts), three things come from each model, so
 * they cannot drift: the types the code builds the document with, the published JSON Schema
 * (`packages/runner/schemas/<name>.v1.schema.json`, shipped in the npm package's `schemas/`) and
 * the validation in the tests. Every field has a description: it is the schema's, and the text of
 * docs/machine-readable-output.md.
 *
 * Compatibility is `summary.json`'s rule: a change that only adds (a field, or a value of a field
 * typed as a plain string here: a problem's `code`, a test's `type`) keeps `schemaVersion`;
 * removing or renaming a field, changing its type or meaning, or changing a closed set (an `enum`)
 * increases it, with a new schema file beside the old one.
 *
 * After a change here, write the schema files again: `npm run schema -w @apollo-run/runner` (a test
 * fails until they match).
 */

/** `schemaVersion` of the result of `apollo-run run --json`. */
export const RUN_RESULT_SCHEMA_VERSION = 1;
/** `schemaVersion` of the plan of `apollo-run run --dry-run --json`. */
export const RUN_PLAN_SCHEMA_VERSION = 1;

export const RUN_RESULT_SCHEMA_FILE = `run-result.v${RUN_RESULT_SCHEMA_VERSION}.schema.json`;
export const RUN_PLAN_SCHEMA_FILE = `run-plan.v${RUN_PLAN_SCHEMA_VERSION}.schema.json`;
export const CLI_ERROR_SCHEMA_FILE = `cli-error.v${CLI_ERROR_SCHEMA_VERSION}.schema.json`;

/** A count: a whole number, 0 or more. */
const count = (): z.ZodNumber => z.number().int().min(0);
const platform = (): z.ZodEnum<{ android: 'android'; ios: 'ios' }> => z.enum(['android', 'ios']);

const CODES = `One of the catalogue's codes (docs/machine-readable-output.md): ${ERROR_CODE_NAMES.map((c) => `\`${c}\``).join(', ')}. New codes may be added: treat one you do not know by \`retryable\` and the exit code.`;

const errorFields = {
  code: z.string().describe(`The stable code of what went wrong. ${CODES}`),
  message: z.string().describe('What went wrong, in a sentence or a few lines, secrets masked. For a person: its wording may change.'),
  hint: z.string().nullable().describe('What to do next: a command to run or a file to fix. Null when there is nothing to say.'),
  retryable: z
    .boolean()
    .describe('true: running the same command again, with nothing changed, can succeed (a device that dropped, a cancelled run). false: something must be fixed first.'),
};

const CliError = z.strictObject(errorFields).meta({ id: 'error', description: 'Why a command could not do what it was asked.' });

/** What a command with `--json` prints when it cannot print its own document. */
export const CliErrorDocument = z
  .strictObject({
    schemaVersion: z.literal(CLI_ERROR_SCHEMA_VERSION).describe('The version of this format. A change that only adds fields or values keeps it; a change that breaks a reader increases it.'),
    exitCode: z.number().int().describe('The exit code the command ends with: the same as without `--json`.'),
    error: CliError.describe('The error. Only this document has an `error` key: its presence tells it from a command\'s own document.'),
  })
  .describe(
    'What `apollo-run run`, `list`, `devices` and `doctor` write to stdout with `--json` when they cannot write their own document: a usage error, no workspace, '
    + 'devices that cannot be listed, an unexpected error. The person-readable lines still go to stderr.',
  );

const Problem = z
  .strictObject({
    ...errorFields,
    testId: z.string().nullable().describe('The test it happened in. Null for a problem of the run.'),
    warning: z.boolean().describe('true: the run recovered (a device set aside after its reset failed), and the exit code did not change for it. false: it is counted in the exit code.'),
  })
  .meta({ id: 'problem', description: 'A problem of the run that is not one test\'s result.' });

const Device = z
  .strictObject({
    id: z.string().describe('The device id, as `apollo-run devices` lists it and `--device` takes it.'),
    platform: platform().describe('The device\'s platform.'),
    role: z.string().nullable().describe('The device role, for a multi-device test. Null for a one-device test.'),
  })
  .meta({ id: 'device', description: 'A device a test ran on.' });

const NotPassed = z
  .strictObject({
    id: z.string().describe('The test id, as in `summary.json`: the test file\'s path under the tests dir without its extension, with `[n]` for row n of a test with `params`.'),
    file: z.string().nullable().describe('The test file, relative to the workspace root, with `/` separators. Null when it is not known.'),
    status: z
      .enum(['flaky', 'failed', 'error', 'skipped'])
      .describe(
        '`failed`: a verdict against the test or the app; `error`: no verdict (a limit, a cancel, a device, driver or model problem); '
        + '`skipped`: the run did not start it (`type` says why); `flaky`: failed, then passed on a retry, listed only when the run was `--strict`.',
      ),
    type: z
      .string()
      .nullable()
      .describe(
        'What decided the status: the same value as the test\'s `type` in `summary.json`. For `failed`: `assertion`, `stuck`, `verifier`, `max-actions` or `step`. '
        + 'For `error`: `timeout`, `budget`, `setup`, `cancelled`, `infra`, `assertion` or `error`. For `skipped`: `budget`, `cancelled` or `aborted`. Null for `flaky`. New values may be added.',
      ),
    message: z.string().describe('The result in one line, secrets masked: the verdict\'s reason, the error, or why the test did not start. Cut at 500 characters; `summary.json` has it whole.'),
    attempts: z.number().int().min(1).nullable().describe('How many attempts ran: 1 unless the test was retried. Null when it did not start.'),
    devices: z.array(Device).describe('The devices of the test\'s last attempt that leased any, one per role. Empty when it never got a device.'),
    artifactsDir: z
      .string()
      .nullable()
      .describe('The directory of the test\'s last attempt that ran: its `events.jsonl`, screenshots and video. Null when no attempt ran. `summary.json` lists every attempt\'s files.'),
  })
  .meta({ id: 'notPassed', description: 'A test that did not pass.' });

const OUTCOMES = ['passed', 'failed', 'config_error', 'infra_error', 'stopped'] as const;

/** The result of `apollo-run run --json`. */
export const RunResult = z
  .strictObject({
    schemaVersion: z.literal(RUN_RESULT_SCHEMA_VERSION).describe('The version of this format. A change that only adds fields or values keeps it; a change that breaks a reader increases it.'),
    message: z.string().describe('The run in one sentence, for a log line: `3 tests: 2 passed, 1 failed`. For a person: its wording may change.'),
    outcome: z
      .enum(OUTCOMES)
      .describe('The run\'s outcome, the name of `exitCode`: `passed` (0), `failed` (1), `config_error` (2), `infra_error` (3), `stopped` (4).'),
    exitCode: z
      .literal([0, 1, 2, 3, 4])
      .describe(
        'The exit code of the command: 0 every test passed, 1 a test failed, 2 a usage or configuration error, 3 an infrastructure error (a device, driver, install or provider), '
        + '4 the run was stopped (its cost limit, or a cancel). When several apply, the first of 2, 4, 3, 1 wins.',
      ),
    cancelled: z.boolean().describe('Whether the run was cancelled (Ctrl-C, SIGTERM or SIGHUP).'),
    totals: z
      .strictObject({
        tests: count().describe('Every test of the run: `passed` + `failed` + `errors` + `skipped`.'),
        passed: count().describe('Tests that passed, the flaky ones included.'),
        flaky: count().describe('Of the passed tests, those that failed first and passed on a retry.'),
        failed: count().describe('Tests with status `failed`.'),
        errors: count().describe('Tests with status `error`.'),
        skipped: count().describe('Tests that did not run: those the run did not start, and the `platformSkipped` ones.'),
        platformSkipped: count().describe('Of the skipped tests, those skipped for their platform, the run\'s or one with no connected device. They are not in `notPassed`, and change the exit code only with `--fail-on-no-device`.'),
      })
      .describe('How many tests ended how. The same numbers as `totals` in `summary.json`.'),
    durationMs: z.number().nullable().describe('How long the run took, in milliseconds. Null when there was no run: `--last-failed` with nothing to rerun.'),
    cost: z
      .strictObject({
        usedUsd: z.number().describe('What the run spent on model calls, in USD, teardown and every attempt included.'),
        limitUsd: z.number().nullable().describe('The run\'s cost limit in USD. Null when it has none.'),
      })
      .describe('The run\'s model spend against its cost limit.'),
    notPassed: z
      .array(NotPassed)
      .describe(
        'The tests that did not pass, in the run\'s order: failed and errored tests, tests the run did not start, and with `--strict` the flaky ones. '
        + '`apollo-run run --last-failed` runs these again, and the tests skipped for lack of a connected device (`noDevice` in `summary.json`). Passed tests are counted in `totals`, not listed.',
      ),
    problems: z
      .array(Problem)
      .describe('The run\'s problems, each with its code: what failed before or outside a test, and why a stopped run stopped (`cancelled_by_signal`, `cost_limit_reached`). Empty when there were none.'),
    reports: z
      .strictObject({
        junit: z.string().describe('`junit.xml`.'),
        summary: z.string().describe('`summary.md`.'),
        json: z.string().describe('`summary.json`: every test\'s verdict, cost and artifacts (docs/summary-json.md).'),
      })
      .nullable()
      .describe(
        'The report files this run wrote. Paths are relative to the directory the command ran in when they are inside it, else absolute. '
        + 'Null when the run wrote none: its configuration failed, it had nothing to run, or the files could not be written.',
      ),
    artifactsDir: z.string().describe('The run\'s artifacts directory (`--artifacts`), as a path like those in `reports`. It may not exist when `reports` is null.'),
    next: z
      .array(z.string())
      .describe('What to do next, at most three lines: where the summary is, the command that opens the report, the command that reruns what did not pass. Empty after a run that passed or did not start.'),
  })
  .describe(
    'What `apollo-run run --json` writes to stdout when the run ends, and nothing else: what a program needs to decide its next step. '
    + '`summary.json` in the artifacts directory has the rest. A command that could not make a run at all (a usage error, an unexpected error) writes the error document instead.',
  );

const Limit = (what: string): z.ZodNullable<z.ZodNumber> => z.number().nullable().describe(what);

const PlannedTest = z
  .strictObject({
    id: z.string().describe('The test id.'),
    name: z.string().describe('The test\'s `name`.'),
    file: z.string().describe('The test file, relative to the workspace root, with `/` separators.'),
    tags: z.array(z.string()).describe('The test\'s tags.'),
    platforms: z.array(platform()).nullable().describe('The platforms the test runs on. Null: any.'),
    retries: count().describe('How often a failed attempt is retried: `--retries`, else the test\'s own.'),
    limits: z
      .strictObject({
        timeoutS: z.number().describe('The test\'s time limit in seconds.'),
        maxCostUsd: z.number().describe('The test\'s cost limit in USD.'),
        maxActions: z.number().describe('The most device actions the test may take.'),
      })
      .nullable()
      .describe('The limits in effect for the test: its own or the defaults, lowered to the caps in `limits`. Null when its own values are invalid (the run would report the test as an error).'),
    needs: z
      .array(
        z.strictObject({
          role: z.string().nullable().describe('The device role, for a multi-device test. Null for a one-device test.'),
          platform: platform().nullable().describe('The platform the device must be. Null: any.'),
        }),
      )
      .describe('The devices the test leases, one per role.'),
    device: z
      .strictObject({
        usable: z.boolean().describe('Whether devices that fit `needs` are connected and usable now (ready, or booting, offline or busy, which a run waits for). One behind an adb server on another computer is not.'),
        ids: z.array(z.string()).describe('The usable devices that fit, by id. A run leases one per role among them.'),
        reason: z.string().nullable().describe('Why not, and what to do. Null when `usable` is true.'),
      })
      .describe('Whether the test can get its devices now.'),
  })
  .meta({ id: 'plannedTest', description: 'A test the run would start.' });

/** The plan of `apollo-run run --dry-run --json`. */
export const RunPlanDocument = z
  .strictObject({
    schemaVersion: z.literal(RUN_PLAN_SCHEMA_VERSION).describe('The version of this format. A change that only adds fields or values keeps it; a change that breaks a reader increases it.'),
    dryRun: z.literal(true).describe('Always true: nothing was leased, installed, called or written.'),
    message: z.string().describe('The plan in one sentence. For a person: its wording may change.'),
    ready: z.boolean().describe('`exitCode` is 0: a run of the same command could start its tests now and, with `--fail-on-no-device`, would skip none for lack of a device.'),
    exitCode: z
      .literal([0, 2, 3, 4])
      .describe(
        'The exit code of the command: 0 when a run could start, else what that run would end with before its first test: 2 a usage or configuration error, '
        + '3 no selected test has a usable device or the devices could not be listed, 4 the dry run itself was cancelled.',
      ),
    workspace: z
      .strictObject({
        root: z.string().describe('The workspace root, absolute.'),
        testsDir: z.string().describe('The tests dir, relative to the root.'),
        config: z.string().nullable().describe('The workspace config file, relative to the root. Null when it has none.'),
      })
      .nullable()
      .describe('The workspace the run would use. Null when none was found.'),
    env: z
      .strictObject({
        name: z.string().describe('The env\'s name (`none` without env files).'),
        file: z.string().nullable().describe('The env file. Null without env files.'),
        app: z
          .strictObject({ android: z.string().nullable().describe('The Android application id.'), ios: z.string().nullable().describe('The iOS bundle id.') })
          .describe('The app under test, per platform. Null where the env names none.'),
        appFile: z
          .strictObject({ android: z.string().nullable().describe('The Android build.'), ios: z.string().nullable().describe('The iOS build.') })
          .describe('The app build the run would install, per platform. Null where the env names none.'),
      })
      .nullable()
      .describe('The env the tests are compiled with. Null when the run could not be planned.'),
    platform: platform().nullable().describe('The run\'s platform: `--platform`, else the `--device`\'s. Null: each test leases a device of its own platform.'),
    tests: z.array(PlannedTest).describe('The tests the run would start, in order, after the paths, `--suite`, the tag filters and `--last-failed`. Empty when there is a problem.'),
    skipped: z
      .array(
        z.strictObject({
          id: z.string().describe('The test id.'),
          file: z.string().describe('The test file, relative to the workspace root.'),
          reason: z.string().describe('Why it is skipped: its platform is not the run\'s, or no usable device of its platform is connected.'),
        }),
      )
      .describe('The tests the run would list as skipped for their platform. They change the exit code only with `--fail-on-no-device`.'),
    excludedByTags: count().describe('How many tests of the selection the tag filters leave out.'),
    models: z
      .strictObject({
        source: z
          .strictObject({
            kind: z.string().describe('Where the models config comes from: `flag` (`--models`), `user` (the user-level config), `workspace` or `none`.'),
            file: z.string().nullable().describe('The config file. Null for `none`.'),
            trusted: z.boolean().describe('Whether the file is trusted (SECURITY.md, "LLM credentials").'),
          })
          .nullable()
          .describe('The models config in use. Null when it did not load.'),
        roles: z
          .record(
            z.string(),
            z
              .strictObject({
                model: z.string().describe('The model, as `provider/model`.'),
                provider: z.string().describe('The provider.'),
              })
              .nullable(),
          )
          .describe('The model of each role (`planner`, `grounder`, `verifier`, `summarizer`). Null for a role with none.'),
      })
      .describe('The models the run would call. Keys and credentials are not checked and never shown.'),
    limits: z
      .strictObject({
        maxRunCostUsd: Limit('The run\'s cost limit in USD: reaching it stops the run. Null when it has none.'),
        maxCostUsd: Limit('The cap on each test\'s cost in USD. Null: each test\'s own or the default.'),
        timeoutS: Limit('The cap on each test\'s time limit in seconds. Null: each test\'s own or the default.'),
        maxActions: Limit('The cap on each test\'s device actions. Null: each test\'s own or the default.'),
      })
      .describe('The limits in effect over each test\'s own: the flags\', lowered to the user config\'s `limits:`.'),
    options: z
      .strictObject({
        profile: z.string().describe('The agent profile: `flash` or `pro`.'),
        strict: z.boolean().describe('Whether a flaky test counts as failed.'),
        shards: count().describe('How many tests run at once, each on its own device.'),
        cache: z.string().describe('The replay cache mode: `replay`, `update` or `off`.'),
        install: z.boolean().describe('Whether the env\'s app build is installed on each leased device.'),
        captureNetwork: z.boolean().describe('Whether each test\'s traffic is captured.'),
        recordVideo: z.boolean().describe('Whether each attempt\'s screen is recorded.'),
        allow: z.array(z.string()).describe('The agent opt-ins granted: `--allow` and the user config\'s `allow:`.'),
        lastFailed: z.boolean().describe('Whether `--last-failed` narrowed the selection.'),
      })
      .describe('How the run would go.'),
    artifactsDir: z.string().describe('Where the run would write its reports (`--artifacts`). The dry run does not create it.'),
    devices: z
      .array(
        z.strictObject({
          id: z.string().describe('The device id.'),
          platform: platform().describe('Its platform.'),
          kind: z.string().describe('`emulator`, `simulator` or `device`.'),
          name: z.string().describe('Its name.'),
          state: z.string().describe('`ready`, or why it is not: `booting`, `offline`, `shutdown`, `unauthorized`, `needs_action`, `unsupported`.'),
          usable: z.boolean().describe('Whether a run would lease it or wait for it, and its driver can be reached: not one behind an adb server on another computer.'),
        }),
      )
      .nullable()
      .describe('The devices listed for the run (of its platform, when it has one). Null when they were not listed: there was a problem before, or the listing failed.'),
    problems: z.array(Problem).describe('What keeps the run from starting, each with its code: the problems a run of the same command would report before its first test. Empty when `ready` is true.'),
  })
  .describe(
    'What `apollo-run run --dry-run --json` writes to stdout: everything a run resolves before its first device request, and whether it could start. '
    + 'Nothing is leased, installed, called or written. With `--last-failed` and nothing to rerun, a run ends before it resolves anything, and so does the plan: '
    + '`tests` is empty, `ready` is true, and `workspace`, `env`, `models.source` and `devices` are null.',
  );

export type RunResultJson = z.infer<typeof RunResult>;
export type RunResultProblem = z.infer<typeof Problem>;
export type RunResultNotPassed = z.infer<typeof NotPassed>;
export type RunPlanJson = z.infer<typeof RunPlanDocument>;
export type RunPlanTest = z.infer<typeof PlannedTest>;

type JsonSchema = Record<string, unknown>;

/** The published schema files of the CLI's documents: name, model and title. */
export const CLI_OUTPUT_SCHEMAS = [
  { file: RUN_RESULT_SCHEMA_FILE, model: RunResult, title: `apollo-run run --json (schemaVersion ${RUN_RESULT_SCHEMA_VERSION})` },
  { file: RUN_PLAN_SCHEMA_FILE, model: RunPlanDocument, title: `apollo-run run --dry-run --json (schemaVersion ${RUN_PLAN_SCHEMA_VERSION})` },
  { file: CLI_ERROR_SCHEMA_FILE, model: CliErrorDocument, title: `apollo-run --json error document (schemaVersion ${CLI_ERROR_SCHEMA_VERSION})` },
] as const;

/** The JSON Schema of one of the documents, as its checked-in file holds it. */
export function cliOutputJsonSchema(file: (typeof CLI_OUTPUT_SCHEMAS)[number]['file']): JsonSchema {
  const entry = CLI_OUTPUT_SCHEMAS.find((s) => s.file === file)!;
  return publishedJsonSchema(entry.model, { file: entry.file, title: entry.title });
}

/** The text of every schema file of the CLI's documents, by file name. */
export function cliOutputSchemaTexts(): Record<string, string> {
  return Object.fromEntries(CLI_OUTPUT_SCHEMAS.map((s) => [s.file, schemaText(cliOutputJsonSchema(s.file))]));
}
