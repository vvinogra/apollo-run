## Why
`apollo-run run` cannot be driven by a program. Its stdout is prose (`models: ...`, a budget table, `reports:`, `exit code 1`), so a CI script or a coding agent has to scrape it or go and read `artifacts/summary.json`. There is no way to check a run before starting it: a wrong path, a missing key or a device that is not connected is found only once the run is under way. And its errors are free text (`problem (spec): ...`), in a form no other command uses, with nothing that says whether running the same command again can help (a device that dropped) or whether something must be fixed first (a path that names no test).

## What Changes
- **`apollo-run run --json`**: stdout carries exactly one JSON document, written when the run ends: the outcome and exit code, totals, duration and cost, the tests that did not pass, the run's problems, the report paths and what to do next. Everything a person reads goes to stderr. It has a `schemaVersion` and a published JSON Schema.
- **`apollo-run run --dry-run`**: resolves everything a run resolves before its first device request and prints the plan: workspace, env, the tests selected and skipped, the model of each role, the limits, the shards, and for each selected test whether a usable device is connected now. It leases nothing, installs nothing, calls no model and writes nothing. Its exit code is 0 when a run could start, else the code that run would end with (2 or 3). With `--json` the plan is one JSON document with its own schema.
- **Error codes**: every way `run`, `list`, `devices` and `doctor` can fail outside a test has a stable snake_case `code`, a `message`, a `hint` (what to do next, when there is something to do) and `retryable`. The catalogue is one table in code, documented, and pinned by a test.
- **`--json` always prints one JSON document**, on `run`, `list`, `devices` and `doctor`, also when the command fails: `{ "schemaVersion": 1, "exitCode": ..., "error": { "code", "message", "hint", "retryable" } }`, a usage error included. The person-readable lines still go to stderr and the exit code is the same.
- **`list --json` and `devices --json` carry `schemaVersion: 1`** as their first key.
- **BREAKING** Without `--json`, a run's problems are printed in the CLI's own form, `apollo-run run: <message>` and a hint line, not as `problem (<kind>): <message>`.
- **BREAKING** `apollo-run run` no longer prints `exit code <n>`: the process's exit status carries it, and so do `--json` and `summary.json`.
- **BREAKING** `apollo-run run` no longer prints `run cancelled` on stdout: a stopped run (cancelled, or at its cost limit) is reported on stderr like any other error.
- **BREAKING** `--last-failed` without a usable `summary.json` ends with a hint that says what to do, not with `Run "apollo-run run --help" for usage.`
- **Next steps**: after a run that did not pass, at most three lines on stderr say where the summary is, how to open the report and how to rerun what did not pass. None with `--quiet`.
- **A help topic, `apollo-run help json`**: the documents, where their schemas are, and the code table.

## Decisions

### The result of `run --json`
- **Concise, not a copy of `summary.json`.** A program that started a run needs to decide its next step: did it pass, what failed and why, can it retry. The result has that and points at the rest (`reports`, each test's `artifactsDir`, `next`). Passed tests are counted in `totals`, not listed; a test's steps, cache counts and every artifact path stay in `summary.json`.
- **`notPassed` is exactly what `--last-failed` would rerun**: failed and errored tests, tests the run did not start, and flaky ones when the run was `--strict` (the same function decides both). A test skipped for its platform is counted in `totals.platformSkipped` and not listed.
- **A test's `type` and `status` are `summary.json`'s**, so the two files can be read together. `message` is one line (whitespace collapsed, cut at 500 characters). `artifactsDir` is the directory of the last attempt that ran, where its `events.jsonl` and screenshots are; null when no attempt ran. `devices` are those of the last attempt that leased any, as `{ id, platform, role }`.
- **`message`**: one sentence about the run (`3 tests: 2 passed, 1 failed`), so a reader that wants one line has it.
- **A stopped run has a problem that says why**: `cancelled_by_signal` or `cost_limit_reached`. Neither is a problem in `summary.json` (there the tests that did not start say it); in the result an agent must not have to infer it from the tests.
- **Warnings are listed too**, marked `warning: true` (a device set aside after its reset failed). They never changed the exit code.
- **A run that ends in a configuration error still prints the result**, with `outcome: config_error`, zero totals, its problems and `reports: null`. The error document is for the cases with no run at all: a usage error, `--last-failed` without a summary, an unexpected error.
- **`--last-failed` with nothing to rerun** prints a result with `outcome: passed`, zero totals and a `message` that says so.
- **Paths** are relative to the directory the command ran in when they are inside it (as `summary.json`'s artifact paths are), else absolute.
- **A second Ctrl-C** (exit 130) prints nothing on stdout: the process is leaving at once.
- **Where the text goes with `--json`**: everything `run` prints for a person (the `models:` line, skipped tests, the budget summary, the report paths, errors, next steps) goes to stderr, so stdout is the document and nothing else.

### `--dry-run`
- **One code path.** `runFromOptions` is split in two: `resolveRun` does everything up to the first device request (workspace, env, plan, `--last-failed`, models, devices listed for the platform, limits, opt-ins, the capture precondition) and both a run and a dry run call it. The settings `runSuite` checks first (shards, the run's budget) come from one function, `openRunBudget`, that both call. A test runs a dry run and a real run on the same broken inputs and compares their problems.
- **Devices.** A run lists the devices only when a test needs one platform, and a test left without a usable device of its platform is skipped with the reason; a dry run does the same, through the same code, and then lists the devices in every case, to say for each remaining test whether a usable device is connected now. When none of the selected tests has one, the dry run exits 3 with `no_usable_device`: a real run would start and end 3, each test `not run: no device`. When the devices cannot be listed at all it exits 3 with `device_listing_failed`. When some tests have a device and some do not it exits 0 (the run can start), and each test says which it is.
- **`--capture-network`**: a dry run checks that mitmdump is installed and new enough (`mitmdump --version`) and does not start it: starting it creates the run's CA directory, and a dry run writes nothing.
- **Each test's limits** are resolved as the run resolves them (`RunBudget.resolve`), so the plan shows the time, cost and action limits in effect for each test, under the caps of the flags and the user config.
- **The exit code** is 0, or what the run would end with before its first test: 2 for a configuration error, 3 with no usable device, 4 when the dry run itself is cancelled.
- **Nothing is written**: no artifacts dir, no report, no cache entry, no CA; the previous `summary.json` is read for `--last-failed` and nothing else is touched.
- **Text or JSON.** Without `--json` the plan is text on stdout; with it, one JSON document (`schemaVersion` 1, `dryRun: true`).
- **`--last-failed` with nothing to rerun.** A run ends there, before it resolves anything (it says so and exits 0), so the dry run does too: the plan has no tests, `ready: true` and the same message, and `workspace`, `env`, the models' source and the devices are null or empty.
- **The plan's problems are the run's problems**, printed the same way: as errors on stderr in text mode, and in `problems` with `--json`.

### Error codes
- **The catalogue is in `packages/runner/src/error-codes.ts`**, a module with no imports: the runner assigns a code when it creates a problem, and the CLI reads the meaning, exit code, retry flag and default hint from the same table. The CLI's two entries that must work before anything is loaded (`usage_error`, `internal_error`) are repeated in `packages/cli/src/args.ts`; a test holds them to the catalogue.
- **A kind is split where one code would hide what to do.** `spec` becomes `workspace_not_found`, `workspace_invalid`, `env_not_found`, `env_invalid`, `secret_not_set`, `suite_invalid`, `test_not_found`, `test_selection_invalid`, `no_test_matched`, `test_invalid`; `config` becomes `models_config_invalid`, `model_not_configured`, `user_config_invalid`, `network_capture_unavailable`, `settings_invalid`; `no-device` becomes `no_usable_device` (nothing connected: not retryable) and `device_unavailable` (a retry could not lease one: retryable); `device` becomes `device_setup_failed`, `device_release_failed` and the warning `device_quarantined`. `sink`, `reports`, `network` and `retry` are `artifacts_write_failed`, `reports_write_failed`, `network_capture_incomplete` and `retry_incomplete`.
- **How a spec error gets its code.** The loader (`packages/spec`) throws plain errors, and this change does not edit it. The runner loads in stages (workspace, env, suite, plan), so the stage names the code, and within the plan stage it reads the loader's own message for the few cases the stage does not tell apart (`test not found:`, `no tests matched`). A message it does not know gets the stage's general code, so a new loader message is still a stable code. A test runs each case through the real loader, so a changed message fails there.
- **`retryable`** is true only when running the same command again, with nothing changed, can succeed: `device_unavailable`, `device_release_failed`, `device_quarantined`, `network_capture_incomplete`, `retry_incomplete`, `cancelled_by_signal`. Everything the caller must fix is false, `no_usable_device` and `cost_limit_reached` included.
- **`kind` stays** on a run's problems and in `summary.json`, unchanged: the code is finer, and a reader of `summary.json` is not broken. `summary.json` itself does not change in this change.
- **The code is not shown in text mode.** Text is for a person: the message says what happened and the hint what to do, and a snake_case token after every error is noise they cannot act on. A program should not scrape stderr, whose wording is not a contract; `--json` gives it the code as a field. `--debug` adds a line with the code, exit code and retry flag of each error, for the person who is writing that program.
- **One text form for every error**: `apollo-run <command>: <message>`, then the hint on its own line when there is one. A usage error already had it. Warnings keep `warning: <message>`. Consecutive errors with the same hint (ten test files that do not compile) share one hint line, after the last of them.
- **A hint is part of the code, a message is part of the case.** Each code has a default hint; a problem may carry its own (the previous summary that cannot be read says which file to write again). Where a loader's message ended in advice (`...: run "apollo-run init"`), the advice moved to the hint and the message keeps what happened.
- **What is not changed**: the `problem:` lines inside the text listing of `apollo-run list` (a file that does not compile is part of the listing, not an error of the command, and the command's document has it under `problems`), and the lines of `init`, `report` and `mcp`.
- **Scope.** Codes cover the commands that have `--json` (`run`, `list`, `devices`, `doctor`) and the two errors every command shares (usage, unexpected). `init`, `report` and `mcp` print text only and keep their messages.

### Next steps
- **At most three lines on stderr, after a run that did not pass and wrote its reports**: the summary's path, `apollo-run report <dir>`, and `apollo-run run --last-failed` when a test did not pass. A configuration error prints none: nothing was written, and each problem's hint says what to do. `--quiet` prints none. The same strings are the result's `next`.
- **The rerun line names `--artifacts` when the run did, and says `(with your other flags)`**: the command line is not echoed back (it may hold paths and values that do not belong in a log), and `--last-failed` alone would otherwise read as the whole command.
- **The order of a run's end in text mode**: the budget summary and the report paths (stdout), then the errors (stderr), then the next steps (stderr), so the last thing on the terminal is what to do.

### Schemas and versions
- **Three schema files next to `summary.v2.schema.json`**, generated from zod models in `packages/runner/src/cli-output-schema.ts` and shipped in the npm package's `schemas/`: `run-result.v1.schema.json`, `run-plan.v1.schema.json`, `cli-error.v1.schema.json`. The same compatibility rule as `summary.json`: a change that only adds keeps `schemaVersion`.
- **`code` is an open string in the schemas**, with the known values listed in its description: adding a code is not a breaking change. Removing or renaming one, or changing its exit code or `retryable`, is; a test fails on any of those.

### Start-up
- **A usage error with `--json` loads nothing new.** The entry looks for `--json` among the arguments itself (the flags did not parse), and the error document is built from the two fields in `args.ts`. `--version` and `--help` are untouched.

## Out of scope
- Codes or a JSON mode for `init`, `report` and `mcp`.
- Any change to `summary.json`, `junit.xml`, the MCP server's tools or its run log (it keeps `problem (<kind>): ...` and `exit code <n>`).
- A streaming format (one JSON line per event): `summary.json` during the run already serves a watcher.
- Changes to `packages/spec`: its errors get codes in the runner.

## Impact
- Code: `packages/runner` (new `error-codes.ts`, `cli-output-schema.ts`, `json-schema.ts`, `run-result.ts`, `dry-run.ts`; `run-from-options.ts` split into `resolveRun` and the run; `run-suite.ts` gives its problems codes and reports each test's devices; two subpath exports, `@apollo-run/runner/error-codes` for a command that names a code without loading the runner and `@apollo-run/runner/testing` for the schema validator and the fake run world its tests and the CLI's share), `packages/cli` (`--json` and `--dry-run` on `run`, the error document on `list`, `devices`, `doctor`, help, `run-plan-text.ts`), `scripts/pack-npm.mjs` and the package smoke test (the new schema files).
- Specs: `cli-setup` and `ci-reporting`.
- Docs: a new `docs/machine-readable-output.md`; `docs/how-it-works.md`, `docs/summary-json.md`, `docs/testing.md`, `examples/ci`.
- Users: a script that greps a run's output for `problem (` or `exit code` must read the exit status or use `--json`. The MCP server's run log is unchanged.
