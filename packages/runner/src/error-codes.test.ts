// The error codes (openspec/specs/cli-setup, "Error codes"): the catalogue is pinned, so removing
// or renaming a code, or changing its exit code or `retryable`, fails here; each error the test
// loader can throw gets its code through the real loader; and the docs table repeats the catalogue.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CLI_ERROR_SCHEMA_VERSION,
  ERROR_CODES,
  ERROR_CODE_NAMES,
  codedError,
  errorCodeEntry,
  errorDocument,
  loaderError,
  loaderErrorCode,
  type ErrorCode,
  type ErrorCodeEntry,
} from './error-codes.js';
import { EXIT_CONFIG, EXIT_INFRA, EXIT_STOPPED, problemCode, problemExitCode, type RunProblem } from './exit-codes.js';
import type { RunFromOptions } from './run-from-options.js';
import { TEST_YAML, runWorld } from './testing/run-world.js';

/**
 * Every code with its exit code (null: a warning) and whether it is retryable. A reader of
 * `--json` branches on these, so they do not change without a breaking release: a code that is
 * removed or renamed, or whose exit code or `retryable` changes, fails the test below. A new code
 * is added here with the catalogue entry.
 */
const PINNED: Record<string, [exitCode: number | null, retryable: boolean]> = {
  usage_error: [2, false],
  internal_error: [2, false],
  workspace_not_found: [2, false],
  workspace_invalid: [2, false],
  env_not_found: [2, false],
  env_invalid: [2, false],
  secret_not_set: [2, false],
  suite_invalid: [2, false],
  test_not_found: [2, false],
  test_selection_invalid: [2, false],
  no_test_matched: [2, false],
  test_invalid: [2, false],
  models_config_invalid: [2, false],
  model_not_configured: [2, false],
  user_config_invalid: [2, false],
  network_capture_unavailable: [2, false],
  settings_invalid: [2, false],
  no_previous_run: [2, false],
  doctor_failed: [2, false],
  no_usable_device: [3, false],
  device_listing_failed: [3, false],
  device_unavailable: [3, true],
  device_setup_failed: [3, false],
  app_file_invalid: [3, false],
  device_release_failed: [3, true],
  device_quarantined: [null, true],
  artifacts_write_failed: [3, false],
  reports_write_failed: [3, false],
  network_capture_incomplete: [3, true],
  retry_incomplete: [3, true],
  push_not_delivered: [null, false],
  load_warning: [null, false],
  teardown_failed: [null, false],
  cancelled_by_signal: [4, true],
  cost_limit_reached: [4, false],
};

const entries = (): [ErrorCode, ErrorCodeEntry][] => ERROR_CODE_NAMES.map((code) => [code, errorCodeEntry(code)]);

test('the catalogue is pinned: no code is removed or renamed, and no exit code or retryable changes', () => {
  const actual = Object.fromEntries(entries().map(([code, e]) => [code, [e.exitCode, e.retryable]]));
  for (const [code, pinned] of Object.entries(PINNED)) {
    assert.ok(Object.hasOwn(actual, code), `the code ${code} was removed or renamed: a breaking change for every reader of --json`);
    assert.deepEqual(actual[code], pinned, `${code}: its exit code or retryable changed: a breaking change for every reader of --json`);
  }
  // A new code is pinned too, so the next change to it fails here.
  assert.deepEqual(Object.keys(actual).filter((code) => !Object.hasOwn(PINNED, code)), [], 'add the new code to PINNED');
  assert.deepEqual(ERROR_CODE_NAMES, Object.keys(PINNED), 'the catalogue\'s order');
});

test('every code is snake_case with a meaning; a hint is a sentence; the exit codes are the run\'s', () => {
  for (const [code, e] of entries()) {
    assert.match(code, /^[a-z]+(_[a-z]+)+$/, code);
    assert.match(e.meaning, /^[A-Z"-].*\.$/, `${code}: the meaning is a sentence`);
    assert.doesNotMatch(e.meaning, /\n/, code);
    if (e.hint !== undefined) assert.match(e.hint, /^[A-Z].*(\.|https:\/\/\S+)$/, `${code}: the hint is a sentence`);
    assert.ok(e.exitCode === null || [EXIT_CONFIG, EXIT_INFRA, EXIT_STOPPED].includes(e.exitCode), code);
  }
  // Every code but a usage error (its hint names the command's --help) has a hint of its own.
  assert.deepEqual(entries().filter(([, e]) => e.hint === undefined).map(([code]) => code), ['usage_error']);
  // The warnings: they never change the exit code.
  assert.deepEqual(entries().filter(([, e]) => e.exitCode === null).map(([code]) => code), ['device_quarantined', 'push_not_delivered', 'load_warning', 'teardown_failed']);
});

test('retryable is true only where the same command, with nothing changed, can succeed', () => {
  assert.deepEqual(
    entries().filter(([, e]) => e.retryable).map(([code]) => code),
    ['device_unavailable', 'device_release_failed', 'device_quarantined', 'network_capture_incomplete', 'retry_incomplete', 'cancelled_by_signal'],
  );
  // What the caller must fix first is not: a run with no usable device and a run at its cost limit among them.
  for (const code of ['no_usable_device', 'device_listing_failed', 'cost_limit_reached', 'usage_error', 'workspace_not_found'] as const) {
    assert.equal(ERROR_CODES[code].retryable, false, code);
  }
});

test('codedError: the code\'s retryable and hint, or the error\'s own hint; errorDocument: the document of --json', () => {
  assert.deepEqual(codedError('test_not_found', 'test not found: nope.yaml'), {
    code: 'test_not_found',
    message: 'test not found: nope.yaml',
    hint: ERROR_CODES.test_not_found.hint,
    retryable: false,
  });
  assert.equal(codedError('no_previous_run', 'm', 'Do this.').hint, 'Do this.');
  assert.equal(codedError('usage_error', 'm').hint, null, 'no hint is null, not absent');
  assert.equal(codedError('test_not_found', 'm', null).hint, null);
  assert.equal(codedError('cancelled_by_signal', 'm').retryable, true);

  const error = codedError('device_listing_failed', 'adb: not found');
  assert.deepEqual(errorDocument(error), { schemaVersion: 1, exitCode: 3, error });
  assert.deepEqual(errorDocument(error, 2), { schemaVersion: 1, exitCode: 2, error });
  assert.equal(CLI_ERROR_SCHEMA_VERSION, 1);
  assert.deepEqual(Object.keys(errorDocument(error)), ['schemaVersion', 'exitCode', 'error']);
  assert.deepEqual(Object.keys(error), ['code', 'message', 'hint', 'retryable']);
});

test('a run problem without a code gets its kind\'s; every kind\'s code has the kind\'s exit code', () => {
  const kinds: [RunProblem['kind'], ErrorCode][] = [
    ['spec', 'test_invalid'],
    ['config', 'settings_invalid'],
    ['no-device', 'no_usable_device'],
    ['device', 'device_release_failed'],
    ['sink', 'artifacts_write_failed'],
    ['reports', 'reports_write_failed'],
    ['network', 'network_capture_incomplete'],
    ['retry', 'retry_incomplete'],
  ];
  for (const [kind, code] of kinds) {
    assert.equal(problemCode({ kind }), code, kind);
    assert.equal(ERROR_CODES[code].exitCode, problemExitCode(kind), `${kind}: the code's exit code is the kind's`);
  }
  assert.equal(problemCode({ kind: 'device', warning: true }), 'device_quarantined');
  assert.equal(problemCode({ kind: 'spec', code: 'test_not_found' }), 'test_not_found', 'its own code wins');
});

// ---- The loader's errors, through the real loader ----

interface LoaderCase {
  name: string;
  files?: Record<string, string>;
  opts?: Partial<RunFromOptions>;
  /** Run from a directory with no workspace. */
  noWorkspace?: boolean;
  code: ErrorCode;
  message: RegExp;
}

const A = { '.apollo/tests/a.yaml': TEST_YAML('a') };

const LOADER_CASES: LoaderCase[] = [
  { name: 'no workspace', noWorkspace: true, code: 'workspace_not_found', message: /^No apollo workspace found from \S+$/ },
  { name: 'a path that names no test', files: A, opts: { paths: ['nope.yaml'] }, code: 'test_not_found', message: /^test not found: nope\.yaml/ },
  { name: 'a glob that matches no test', files: A, opts: { paths: ['zzz*.yaml'] }, code: 'no_test_matched', message: /^no tests matched "zzz\*\.yaml" in / },
  { name: 'a directory with no test', files: { ...A, '.apollo/tests/empty/readme.txt': 'x' }, opts: { paths: ['empty'] }, code: 'no_test_matched', message: /^no YAML tests under "empty" in / },
  { name: 'an empty tests dir', files: { '.apollo/tests/readme.txt': 'x' }, code: 'no_test_matched', message: /^no YAML tests found under / },
  { name: 'a path that is not a YAML file', files: { ...A, '.apollo/tests/notes.txt': 'x' }, opts: { paths: ['notes.txt'] }, code: 'test_selection_invalid', message: /must be a \.yaml or \.yml file/ },
  { name: 'a test file that does not compile', files: { ...A, '.apollo/tests/bad.yaml': 'name: bad\n' }, code: 'test_invalid', message: /bad\.yaml/ },
  { name: 'an env that does not exist', files: A, opts: { env: 'nope' }, code: 'env_not_found', message: /^env "nope" not found in / },
  {
    name: 'several envs and none named',
    files: { ...A, '.apollo/env/staging.yaml': 'app:\n  android: com.example.a\n', '.apollo/env/prod.yaml': 'app:\n  android: com.example.b\n' },
    code: 'env_not_found',
    message: /^several envs in .*; pass --env <name>/,
  },
  { name: 'an env file that is not there', files: A, opts: { env: './missing-env.yaml' }, code: 'env_not_found', message: /missing-env\.yaml/ },
  { name: 'an env file that does not load', files: { ...A, '.apollo/env/dev.yaml': 'app: [not, a, map]\n' }, code: 'env_invalid', message: /dev\.yaml/ },
  { name: 'a suite that does not exist', files: A, opts: { suite: 'nope' }, code: 'suite_invalid', message: /nope/ },
  {
    name: 'a secret whose variable is not set',
    files: { '.apollo/env/dev.yaml': 'secrets:\n  password: ${APP_PASSWORD}\n', '.apollo/tests/s.yaml': 'name: S\nsteps:\n  - Type ${secrets.password} into the field\n' },
    code: 'secret_not_set',
    message: /environment variable APP_PASSWORD is not set/,
  },
  { name: 'tag filters that leave no test', files: A, opts: { tags: ['nope'] }, code: 'no_test_matched', message: /^no test matches --tag nope/ },
  { name: 'a models file that does not exist', files: A, opts: { models: 'no-models.yaml' }, code: 'models_config_invalid', message: /no-models\.yaml/ },
  { name: 'shards that are not a positive integer', files: A, opts: { shards: 0 }, code: 'settings_invalid', message: /shards must be a positive integer/ },
  { name: '--capture-network without mitmdump', files: A, opts: { captureNetwork: true }, code: 'network_capture_unavailable', message: /network capture needs mitmdump/ },
];

for (const c of LOADER_CASES) {
  test(`a run's problem has the code of what went wrong: ${c.name} is ${c.code}`, async (t) => {
    const w = await runWorld(t, c.files ?? {});
    const cwd = c.noWorkspace ? path.join(w.dir, 'elsewhere') : w.root;
    if (c.noWorkspace) await mkdir(cwd);
    const result = await w.run(c.opts, { cwd });
    assert.deepEqual(result.problems.map((p) => p.code), [c.code], w.stderr.text);
    assert.match(result.problems[0]!.message, c.message);
    assert.equal(result.exitCode, ERROR_CODES[c.code].exitCode);
    assert.deepEqual(w.poolCalls.filter((call) => call !== 'list'), [], 'no device is asked for');
  });
}

test('no model for the planner is model_not_configured; a user config that does not load is user_config_invalid', async (t) => {
  // The real model client (no injected one): the planner needs a model before any device work.
  const none = await runWorld(t, A);
  const { llm: _llm, ...real } = none.deps;
  const result = await none.run({}, { ...real, llm: undefined } as never);
  assert.deepEqual(result.problems.map((p) => [p.kind, p.code]), [['config', 'model_not_configured']], none.stderr.text);
  assert.match(result.problems[0]!.message, /^No model for role "planner"/);

  const limits = await runWorld(t, A);
  await writeFile(limits.userConfigPath, 'limits:\n  max_cost_usd: -1\n');
  assert.deepEqual((await limits.run()).problems.map((p) => p.code), ['user_config_invalid']);
  const allow = await runWorld(t, A);
  await writeFile(allow.userConfigPath, 'allow: [no-such-opt-in]\n');
  assert.deepEqual((await allow.run()).problems.map((p) => p.code), ['user_config_invalid']);
});

test('a loader message the runner does not know gets the general code of the stage that failed', () => {
  const reworded = new Error('something the loader says in a later version');
  assert.equal(loaderErrorCode('workspace', reworded), 'workspace_invalid');
  assert.equal(loaderErrorCode('env', reworded), 'env_invalid');
  assert.equal(loaderErrorCode('suite', reworded), 'suite_invalid');
  assert.equal(loaderErrorCode('plan', reworded), 'test_selection_invalid');
  // A SpecError (told by its name: the catalogue imports nothing) is a file that does not load.
  const spec = Object.assign(new Error('a.yaml: steps: required'), { name: 'SpecError', issues: [{ message: 'steps: required' }] });
  assert.equal(loaderErrorCode('plan', spec), 'test_invalid');
  assert.equal(loaderErrorCode('env', spec), 'env_invalid');
  assert.equal(loaderErrorCode('plan', 'not even an error'), 'test_selection_invalid');
});

test('a missing workspace: the message says where it looked, and the hint says what to do, once', () => {
  const err = new Error('No apollo workspace found from /work/app: run "apollo-run init" in the project root to start one (or create .apollo/ or apollo.config.yaml there yourself).');
  assert.deepEqual(loaderError('workspace', err), {
    code: 'workspace_not_found',
    message: 'No apollo workspace found from /work/app',
    hint: 'Run "apollo-run init" in the project root to start one (or create .apollo/ or apollo.config.yaml there yourself), or run the command from inside the project.',
    retryable: false,
  });
  // Any other loader error keeps its message whole.
  assert.equal(loaderError('plan', new Error('test not found: a: run "apollo-run init"')).message, 'test not found: a: run "apollo-run init"');
});

// ---- The docs table ----

test('docs/machine-readable-output.md lists every code with its meaning, exit code and whether it is retryable', () => {
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  const docs = readFileSync(path.join(repo, 'docs/machine-readable-output.md'), 'utf8');
  const rows = [...docs.matchAll(/^\| `([a-z_]+)` \| ([^|]+) \| ([^|]+) \| ([^|]+) \|$/gm)].map((m) => [m[1]!, m[2]!.trim(), m[3]!.trim(), m[4]!.trim()]);
  assert.deepEqual(
    rows,
    entries().map(([code, e]) => [code, e.meaning, e.exitCode === null ? 'none (a warning)' : String(e.exitCode), e.retryable ? 'yes' : 'no']),
    'the table of error codes in docs/machine-readable-output.md is the catalogue (packages/runner/src/error-codes.ts)',
  );
});
