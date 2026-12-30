/**
 * The error codes of `apollo-run` (openspec/specs/cli-setup, "Error codes"): every way `run`,
 * `list`, `devices` and `doctor` can fail outside a test's own result, a usage error and an
 * unexpected error of any command, and a stopped run. One table: the runner names a code when it
 * makes a problem, and the CLI reads the meaning, the exit code, the retry flag and the default
 * hint from here. docs/machine-readable-output.md and `apollo-run help json` repeat the table; a
 * test holds each to this one, and another fails when a code is removed or its exit code or
 * `retryable` changes (error-codes.test.ts).
 *
 * This module imports nothing, so a command can load it (`@apollo-run/runner/error-codes`) without
 * loading the runner: `apollo-run list` reports an error with it and loads nothing else.
 *
 * Stability: a code is never removed or renamed, and its `exitCode` and `retryable` never change,
 * without a breaking release. Adding a code is not breaking: a reader treats a code it does not
 * know by its `retryable` and its exit code.
 */

export interface ErrorCodeEntry {
  /** What the code means, in a sentence. The docs table's text. */
  meaning: string;
  /** The exit code a command ends with for it. Null for a warning: it never changes the exit code. */
  exitCode: 2 | 3 | 4 | null;
  /** Whether running the same command again, with nothing changed, can succeed. */
  retryable: boolean;
  /** What to do next. An error may carry its own instead; absent when there is nothing general to say. */
  hint?: string;
}

const ISSUES = 'https://github.com/vvinogra/apollo-run/issues';

export const ERROR_CODES = {
  // Any command.
  usage_error: {
    meaning: 'A command, flag or flag value the CLI does not take.',
    exitCode: 2,
    retryable: false,
  },
  internal_error: {
    meaning: 'An unexpected error: a bug in apollo-run.',
    exitCode: 2,
    retryable: false,
    hint: `Run it again with --debug (or APOLLO_DEBUG=1) for the stack trace, and please report it: ${ISSUES}`,
  },

  // The workspace, the env and the selection (a run problem of kind `spec`).
  workspace_not_found: {
    meaning: 'No apollo workspace at or above the current directory.',
    exitCode: 2,
    retryable: false,
    hint: 'Run "apollo-run init" in the project root to start one (or create .apollo/ or apollo.config.yaml there yourself), or run the command from inside the project.',
  },
  workspace_invalid: {
    meaning: 'The workspace config (apollo.config.yaml) does not load.',
    exitCode: 2,
    retryable: false,
    hint: 'Fix apollo.config.yaml as the message says.',
  },
  env_not_found: {
    meaning: 'The env that --env names does not exist, or there are several and none was named.',
    exitCode: 2,
    retryable: false,
    hint: 'Pass --env with the name of a file in the env dir (.apollo/env/<name>.yaml) or the path of an env file.',
  },
  env_invalid: {
    meaning: 'The env file does not load.',
    exitCode: 2,
    retryable: false,
    hint: 'Fix the env file the message names.',
  },
  secret_not_set: {
    meaning: 'A selected test uses a secret whose environment variable is not set.',
    exitCode: 2,
    retryable: false,
    hint: 'Set the environment variables the message names, then run the command again.',
  },
  suite_invalid: {
    meaning: 'The suite that --suite names does not exist or does not load.',
    exitCode: 2,
    retryable: false,
    hint: 'Pass --suite with the name of a file in the suites dir (.apollo/suites/<name>.yaml) or the path of a suite file; "apollo-run list" names the suites.',
  },
  test_not_found: {
    meaning: 'A path names no test file.',
    exitCode: 2,
    retryable: false,
    hint: 'Run "apollo-run list" to see the tests; a path is relative to the tests dir (.apollo/tests).',
  },
  test_selection_invalid: {
    meaning: 'A path that cannot name a test: outside the tests dir, not a YAML file, or a glob that does not parse.',
    exitCode: 2,
    retryable: false,
    hint: 'Name test files, directories or globs under the tests dir (.apollo/tests); "apollo-run list" shows them.',
  },
  no_test_matched: {
    meaning: 'The selection leaves no test to run: the paths, the suite, the tag filters, the platform or --last-failed.',
    exitCode: 2,
    retryable: false,
    hint: 'Run "apollo-run list" to see the tests, their tags and their platforms.',
  },
  test_invalid: {
    meaning: 'A selected test file, or a flow it uses, does not compile.',
    exitCode: 2,
    retryable: false,
    hint: 'Fix the files the message names; "apollo-run list" checks every test file without running anything.',
  },

  // The models, the user config and the run's settings (kind `config`).
  models_config_invalid: {
    meaning: 'The models config does not load.',
    exitCode: 2,
    retryable: false,
    hint: 'Fix the models config the message names; "apollo-run doctor" checks it.',
  },
  model_not_configured: {
    meaning: 'No model is set for the planner.',
    exitCode: 2,
    retryable: false,
    hint: 'Set APOLLO_MODEL=<provider/model>, or run "apollo-run init --model <provider/model>" to write the user config.',
  },
  user_config_invalid: {
    meaning: 'The limits: or allow: section of the user-level config is invalid.',
    exitCode: 2,
    retryable: false,
    hint: 'Fix the user-level config the message names (default ~/.config/apollo/config.yaml).',
  },
  network_capture_unavailable: {
    meaning: '--capture-network cannot work: mitmdump is missing or too old, or the run is for iOS.',
    exitCode: 2,
    retryable: false,
    hint: 'Install mitmdump 10.1 or newer (pipx install mitmproxy) and run on Android, or run without --capture-network.',
  },
  settings_invalid: {
    meaning: 'A setting of the run is invalid: the shards, a cost, time or action limit.',
    exitCode: 2,
    retryable: false,
    hint: 'Fix the flag, the test file or the limits: section the message names.',
  },
  no_previous_run: {
    meaning: '--last-failed found no usable summary.json in the artifacts dir.',
    exitCode: 2,
    retryable: false,
    hint: 'Run the tests once without --last-failed, or give the previous run\'s directory with --artifacts.',
  },
  doctor_failed: {
    meaning: 'The checks of "apollo-run doctor" could not run.',
    exitCode: 2,
    retryable: false,
    hint: 'Run "apollo-run doctor --debug" to see which check stopped it.',
  },

  // Devices (kinds `no-device` and `device`).
  no_usable_device: {
    meaning: 'No usable device is connected for the selected tests.',
    exitCode: 3,
    retryable: false,
    hint: 'Connect or boot a device: "apollo-run devices" lists them and "apollo-run doctor" says what is missing.',
  },
  device_listing_failed: {
    meaning: 'The devices could not be listed (adb, simctl or devicectl failed).',
    exitCode: 3,
    retryable: false,
    hint: 'Run "apollo-run doctor" to see which tool is missing or failing.',
  },
  device_unavailable: {
    meaning: 'A retry of a test could not lease a device: it dropped or is busy.',
    exitCode: 3,
    retryable: true,
    hint: 'Run the command again; "apollo-run devices" shows whether the device is still connected.',
  },
  device_setup_failed: {
    meaning: 'A leased device could not be prepared for a retry: the app build did not install.',
    exitCode: 3,
    retryable: false,
    hint: 'Check that the app build (app_file in the env file) fits the device, or pass --no-install when the app is installed already.',
  },
  app_file_invalid: {
    meaning: 'A dry run found an app build it cannot install: the file is missing, is not a build, or is another app.',
    exitCode: 3,
    retryable: false,
    hint: 'Fix app_file (and app) in the env file, or pass --no-install when the app is installed already.',
  },
  device_release_failed: {
    meaning: 'A device could not be released or reset after a test.',
    exitCode: 3,
    retryable: true,
    hint: 'Run the command again; if it repeats, restart the device.',
  },
  device_quarantined: {
    meaning: 'A warning: a device was set aside after its reset failed, and the run went on with the others.',
    exitCode: null,
    retryable: true,
    hint: 'Check the device; a new run may lease it again.',
  },

  // Artifacts and reports (kinds `sink`, `reports`, `network`, `retry`).
  artifacts_write_failed: {
    meaning: 'A test\'s events or artifacts could not be written.',
    exitCode: 3,
    retryable: false,
    hint: 'Check that the artifacts dir (--artifacts) can be written and the disk has room.',
  },
  reports_write_failed: {
    meaning: 'The reports (junit.xml, summary.md, summary.json) could not be written.',
    exitCode: 3,
    retryable: false,
    hint: 'Check that the artifacts dir (--artifacts) can be written and the disk has room.',
  },
  network_capture_incomplete: {
    meaning: 'A test\'s network capture is incomplete or missing; the test\'s own result stands.',
    exitCode: 3,
    retryable: true,
    hint: 'Run the test again to capture its traffic.',
  },
  retry_incomplete: {
    meaning: 'A retry of a failed test ended in an error, not a verdict, so the failed result stands. Exit 4 when the retry was stopped with the run.',
    exitCode: 3,
    retryable: true,
    hint: 'Run the command again with --last-failed to give the test another attempt.',
  },

  // A step that passed but did less than it reads like (kind `spec`).
  push_not_delivered: {
    meaning: 'A warning: a push step without android_action passed on Android, but only the shell posted a notification; the app never received the push.',
    exitCode: null,
    retryable: false,
    hint: 'Set android_action on the push step to send it to the app, or limit the step with platform: ios.',
  },

  load_warning: {
    meaning: 'A warning: a test file loaded, but a step of it does less than it reads like, such as a flow call that checks nothing on a platform, or the run\'s platform refuses it.',
    exitCode: null,
    retryable: false,
    hint: 'Fix the step the message names; "apollo-run list" shows these without running anything.',
  },

  // Teardown (kind `teardown`).
  teardown_failed: {
    meaning: 'A warning: a test\'s teardown did not pass; the test\'s own result stands.',
    exitCode: null,
    retryable: false,
    hint: 'Read the teardown steps of the test in events.jsonl, and check what they should have cleaned up.',
  },

  // A stopped run.
  cancelled_by_signal: {
    meaning: 'The run was cancelled (Ctrl-C, SIGTERM, SIGHUP, or the reader of its output left) before it finished.',
    exitCode: 4,
    retryable: true,
    hint: 'Run the command again; with --last-failed it runs only what did not pass or did not finish.',
  },
  cost_limit_reached: {
    meaning: 'The run reached its cost limit before it finished.',
    exitCode: 4,
    retryable: false,
    hint: 'Raise --max-run-cost-usd (limits.max_run_cost_usd in the user config caps it) or run fewer tests; --last-failed runs what is left.',
  },
} as const satisfies Record<string, ErrorCodeEntry>;

export type ErrorCode = keyof typeof ERROR_CODES;

/** Every code, in the catalogue's order. */
export const ERROR_CODE_NAMES = Object.keys(ERROR_CODES) as ErrorCode[];

/** The catalogue entry of a code. */
export function errorCodeEntry(code: ErrorCode): ErrorCodeEntry {
  return ERROR_CODES[code];
}

/** An error as the CLI reports it: in the error document, and in a run's `problems`. */
export interface CodedError {
  code: ErrorCode;
  /** What went wrong, in the words of the code that found it. */
  message: string;
  /** What to do next; null when there is nothing to say. */
  hint: string | null;
  retryable: boolean;
}

/** `message` under `code`: its `retryable`, and `hint` or else the code's own. */
export function codedError(code: ErrorCode, message: string, hint?: string | null): CodedError {
  const entry: ErrorCodeEntry = ERROR_CODES[code];
  return { code, message, hint: hint === undefined ? entry.hint ?? null : hint, retryable: entry.retryable };
}

/** `schemaVersion` of the error document. */
export const CLI_ERROR_SCHEMA_VERSION = 1;

/** What a command with `--json` prints when it cannot print its own document. */
export interface CliErrorDocument {
  schemaVersion: typeof CLI_ERROR_SCHEMA_VERSION;
  exitCode: number;
  error: CodedError;
}

/** The error document for `error`. `exitCode` defaults to the code's own (2 for a warning's, which no command ends with). */
export function errorDocument(error: CodedError, exitCode?: number): CliErrorDocument {
  return { schemaVersion: CLI_ERROR_SCHEMA_VERSION, exitCode: exitCode ?? ERROR_CODES[error.code].exitCode ?? 2, error };
}

/**
 * Where loading a run's tests failed: finding the workspace, loading the env, loading the suite, or
 * planning (selecting and compiling the tests, and the secrets they need).
 */
export type LoadStage = 'workspace' | 'env' | 'suite' | 'plan';

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** A SpecError (@apollo-run/spec), told by its name: this module imports nothing. */
function specIssues(err: unknown): readonly { message: string }[] | undefined {
  if (!(err instanceof Error) || err.name !== 'SpecError') return undefined;
  const issues = (err as { issues?: unknown }).issues;
  return Array.isArray(issues) ? (issues as { message: string }[]) : [];
}

/**
 * The code of an error the test loader (@apollo-run/spec) threw at `stage`. The loader throws plain
 * errors, so the stage names the code, and within a stage the loader's own message tells the few
 * cases apart that the stage does not. A message this does not know gets the stage's general code:
 * `workspace_invalid`, `env_invalid`, `suite_invalid`, `test_selection_invalid` (`test_invalid` for
 * a file that does not compile). error-codes.test.ts runs each case through the real loader, so a
 * reworded message fails there.
 */
export function loaderErrorCode(stage: LoadStage, err: unknown): ErrorCode {
  const message = messageOf(err);
  const issues = specIssues(err);
  switch (stage) {
    case 'workspace':
      return /^No apollo workspace found /.test(message) ? 'workspace_not_found' : 'workspace_invalid';
    case 'env':
      if (/^env "[^]*" not found in |^several envs in |^invalid env name /.test(message)) return 'env_not_found';
      // An env given as a path: the file is not there.
      if (issues?.length === 1 && issues[0]!.message === 'file not found') return 'env_not_found';
      return 'env_invalid';
    case 'suite':
      return 'suite_invalid';
    case 'plan':
      if (issues) {
        const unset = /^environment variable \S+ is (not set|empty); /;
        return issues.length > 0 && issues.every((i) => unset.test(i.message)) ? 'secret_not_set' : 'test_invalid';
      }
      if (/^test not found: /.test(message)) return 'test_not_found';
      if (/^no tests matched |^no YAML tests |^no test of suite /.test(message)) return 'no_test_matched';
      return 'test_selection_invalid';
  }
}

/**
 * The error for what the loader threw at `stage`: its code (`loaderErrorCode`), its message and the
 * code's hint. The loader's sentence for a missing workspace ends with what to do about it; that
 * part is left to the hint, so it is said once.
 */
export function loaderError(stage: LoadStage, err: unknown): CodedError {
  const code = loaderErrorCode(stage, err);
  const message = messageOf(err);
  const cut = code === 'workspace_not_found' ? message.indexOf(': run "apollo-run init"') : -1;
  return codedError(code, cut > 0 ? message.slice(0, cut) : message);
}
