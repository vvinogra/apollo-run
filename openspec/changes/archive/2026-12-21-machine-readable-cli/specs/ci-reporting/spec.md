## ADDED Requirements

### Requirement: Result of a run as JSON
`apollo-run run --json` SHALL write exactly one JSON document to stdout, when the run ends, and nothing else to stdout: everything the run prints for a person SHALL go to stderr. The document SHALL be a concise result with a `schemaVersion`: the outcome and exit code, totals, duration and cost, the tests that did not pass, the run's problems, the report paths and what to do next. Passed tests SHALL be counted, not listed.

#### Scenario: The fields
- **WHEN** a run with `--json` ends
- **THEN** the document has `schemaVersion` (1), a one-sentence `message`, `outcome`, `exitCode`, `cancelled`, `totals`, `durationMs`, `cost` (spend and limit), `notPassed` (each test's `id`, `status`, `type`, a one-line `message`, `attempts`, `devices` and `artifactsDir`), `problems` (each with `code`, `message`, `hint`, `retryable`, `testId` and `warning`), the `reports` paths or null, and `next`

#### Scenario: What goes to stderr
- **WHEN** a run with `--json` prints its informational lines, its budget summary, its report paths, its errors and its next steps
- **THEN** each of them is on stderr, with the progress lines unless `--quiet` was given

#### Scenario: A second Ctrl-C
- **WHEN** a second Ctrl-C ends the process with exit code 130
- **THEN** stdout may be empty

#### Scenario: A passing run
- **WHEN** `apollo-run run --json` runs three tests that pass
- **THEN** stdout parses as one JSON document with `outcome: passed`, `exitCode: 0`, `totals.passed: 3`, an empty `notPassed`, an empty `problems` and the three report paths, and no other byte is written to stdout

#### Scenario: A failing run
- **WHEN** one of three tests fails after a retry
- **THEN** `notPassed` has that test only, with its status, its type, a one-line message, `attempts: 2`, the device it ran on and the directory of its last attempt, `exitCode` is 1, and `next` names the summary, the report viewer and `--last-failed`

#### Scenario: A configuration error
- **WHEN** `apollo-run run nope.yaml --json` names a test that does not exist
- **THEN** stdout is a result with `outcome: config_error`, `exitCode: 2`, zero totals, `reports: null` and one problem with code `test_not_found`, and nothing was written to disk

#### Scenario: A cancelled run
- **WHEN** a run with `--json` is cancelled with Ctrl-C
- **THEN** stdout is a result with `outcome: stopped`, `exitCode: 4`, `cancelled: true`, the tests that did not start in `notPassed`, and a problem with code `cancelled_by_signal` that is retryable

#### Scenario: The run cost limit
- **WHEN** a run reaches its cost limit before its last tests start
- **THEN** the result has a problem with code `cost_limit_reached` that is not retryable

#### Scenario: Nothing to rerun
- **WHEN** `apollo-run run --last-failed --json` runs after a run in which every test passed
- **THEN** stdout is a result with `outcome: passed`, `exitCode: 0`, zero totals and a `message` that says no test of the previous run failed

#### Scenario: No summary to rerun from
- **WHEN** `apollo-run run --last-failed --json` runs and the artifacts directory has no usable `summary.json`
- **THEN** stdout is the error document with code `no_previous_run`, and the command exits 2

#### Scenario: Strict flaky
- **WHEN** a test is flaky and the run is `--strict`
- **THEN** `notPassed` lists it, as `--last-failed --strict` would rerun it

#### Scenario: Secrets
- **WHEN** a problem's or a test's message would hold a secret of the env
- **THEN** the document holds the masked text, as the reports do

### Requirement: Published schemas of the CLI's documents
The result of `run --json`, the plan of `run --dry-run --json` and the error document SHALL each conform to a published JSON Schema (draft 2020-12) for its `schemaVersion`, with a description for every field, generated from the model the code's types come from, checked in next to the schema of `summary.json` and shipped in the npm package. A change that only adds SHALL keep `schemaVersion`.

#### Scenario: A new code
- **WHEN** a code is added to the catalogue
- **THEN** no schema changes: a problem's `code` is typed as a string

#### Scenario: Where the schemas are
- **WHEN** a consumer looks for the schema of a document
- **THEN** it is `packages/runner/schemas/run-result.v1.schema.json`, `run-plan.v1.schema.json` or `cli-error.v1.schema.json` in the repository, and under `schemas/` in the npm package

#### Scenario: Every document validates
- **WHEN** the CLI prints a result for a passing run, a failing run, a configuration error, a cancelled run and a run with nothing to rerun, a plan for a run that could start and for one that could not, and an error document
- **THEN** each validates against the schema for its `schemaVersion`

#### Scenario: The schema files match the code
- **WHEN** a model changes
- **THEN** a test fails until the checked-in schema file is regenerated from it

#### Scenario: The package has them
- **WHEN** the npm package is packed
- **THEN** it holds the three schema files, and packing fails when one is missing

### Requirement: Next steps after a run that did not pass
After a run that did not pass and wrote its reports, `apollo-run run` SHALL write at most three lines to stderr that say where the summary is, how to open the report viewer and, when a test did not pass, how to rerun what did not pass. It SHALL write none with `--quiet`, none after a passing run and none after a configuration error, whose problems say what to do. The same lines SHALL be the result's `next` with `--json`.

#### Scenario: A failed test
- **WHEN** a run ends with a failed test
- **THEN** stderr ends with three lines: the path of `summary.md`, `apollo-run report` with the artifacts directory, and `apollo-run run --last-failed`

#### Scenario: Quiet
- **WHEN** the same run is made with `--quiet`
- **THEN** stderr has none of those lines

#### Scenario: A passing run
- **WHEN** every test passed
- **THEN** stderr has none of those lines

### Requirement: The exit code is not printed
`apollo-run run` SHALL NOT print its exit code as a line of text: the process's exit status carries it, and so do the result with `--json` and `summary.json`. A stopped run SHALL be reported on stderr as an error of the run, with why it stopped. The MCP server's run log is not part of this: it keeps its own lines.

#### Scenario: A failing run
- **WHEN** a run ends with a failed test
- **THEN** the process exits 1 and no line of its output is `exit code 1`

#### Scenario: A cancelled run
- **WHEN** a run is cancelled with Ctrl-C
- **THEN** stderr has `apollo-run run: the run was cancelled` with how many tests did not start, and stdout has no `run cancelled` line

#### Scenario: The MCP run log
- **WHEN** a run started by `run_tests` ends
- **THEN** `get_run`'s `log` has the lines it had before, `exit code <n>` and `problem (<kind>): ...` among them

## MODIFIED Requirements

### Requirement: Progress on stderr
While a run executes, `apollo-run run` SHALL write one self-contained line to stderr when the run starts its tests, when a test starts, when a failed attempt is retried and when a test finishes. A test's lines SHALL carry its position in the run's order and the total (`[3/12]`), its id and its device; a finish line SHALL also carry the status, the time and the cost over every attempt, and for anything but a pass the result's message. No progress line SHALL go to stdout.

#### Scenario: A passing test
- **WHEN** the third of twelve tests runs on `emulator-5554` and passes
- **THEN** stderr has `[3/12] auth/login: started on emulator-5554 (android)` and later `[3/12] auth/login: passed in 42s, $0.01 on emulator-5554 (android)`

#### Scenario: A retry
- **WHEN** a test's first attempt fails and it has a retry left
- **THEN** a line with the same position says which retry starts, on which device, and why the attempt before it failed, and the finish line says `flaky` when that retry passes

#### Scenario: Shards
- **WHEN** two tests run at once
- **THEN** their lines interleave whole, and each can be read on its own: none depends on the line before it

#### Scenario: A test that did not start
- **WHEN** the run is cancelled or reaches its cost limit before a test starts
- **THEN** that test has one line, with status `skipped` and why

#### Scenario: The MCP server's runs
- **WHEN** a run is started with `run_tests`
- **THEN** no progress line is produced, the run's `log` is what it was, and `get_run` reports progress as before

### Requirement: Quiet runs
`apollo-run run --quiet` (`-q`) SHALL suppress the progress lines, the status line, the informational lines the run prints before its tests (`models:`, `allow:`, `skipped <id>:`, app install notices, the `--last-failed` selection) and the next-step lines after a run that did not pass. It SHALL NOT suppress a warning, an error, the notices on Ctrl-C, the budget summary or the report paths.

#### Scenario: A quiet failing run
- **WHEN** `apollo-run run --quiet` runs a test that fails and a device is quarantined
- **THEN** stderr has the quarantine warning, no progress line and no next-step line, and stdout has the budget summary and the report paths

### Requirement: Rerun the tests that did not pass
`apollo-run run --last-failed` SHALL run only the tests that did not pass in the previous run, read from `summary.json` in the artifacts directory (`--artifacts`): those with status `failed` or `error`, `flaky` when `--strict` is given, and `skipped` with a type other than `platform` (not finished, or not started). Paths, `--suite`, `--tag` and `--exclude-tag` SHALL narrow that set further. The rerun SHALL write its reports as any run does.

#### Scenario: Two failures
- **WHEN** the previous run had ten tests of which two failed, and `apollo-run run --last-failed` is run
- **THEN** only those two tests run, and the reports list two tests

#### Scenario: A second rerun
- **WHEN** one of the two passes in the rerun and `--last-failed` is run again
- **THEN** only the test that still fails runs

#### Scenario: Flaky and strict
- **WHEN** the previous run had a flaky test and no failure
- **THEN** `--last-failed` runs nothing, and `--last-failed --strict` runs the flaky test

#### Scenario: A killed run
- **WHEN** the previous run was killed after two of five tests, one of which failed
- **THEN** `--last-failed` runs the failed test and the three that never finished

#### Scenario: Narrowed by a tag
- **WHEN** three tests failed, one of them tagged `checkout`, and `apollo-run run --last-failed --tag checkout` is run
- **THEN** only that one runs

#### Scenario: No summary
- **WHEN** the artifacts directory has no `summary.json`, or it is not valid JSON, not a summary, or has another `schemaVersion`
- **THEN** the command exits 2 with an error (code `no_previous_run`) that names the file, followed by a hint that says to run the tests once without `--last-failed`, and nothing is written

#### Scenario: Everything passed
- **WHEN** every test of the previous run passed
- **THEN** the command says so, runs nothing, exits 0 and leaves every file in the artifacts directory as it was

#### Scenario: A test that is gone
- **WHEN** one of the tests that failed has since been deleted
- **THEN** a warning names it and the others run

#### Scenario: Nothing left after narrowing
- **WHEN** no test that did not pass is in the selection
- **THEN** the run is a configuration error: exit 2, and nothing is written
