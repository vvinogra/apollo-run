# ci-reporting Specification

## Purpose

CI reporting makes a run usable as a CI gate: `apollo-run run` writes JUnit XML and a JSON and Markdown summary per run, retries failed tests and tags those that pass on a retry as flaky, shards tests across leased devices into one merged report, and exits 0 when every test passed, 1 when a test failed, 2 on usage or config errors, 3 on infrastructure errors and 4 when the run was stopped (cost limit or a cancel). With `--json` a run prints its result as one JSON document, with a published schema.

## Requirements

### Requirement: Exit codes
The CLI SHALL exit 0 when every test passed, 1 if any test failed, 2 on a usage or config error, 3 when a test errored outside its verdict (infrastructure), and 4 when the run was stopped by its cost limit or cancelled. A test stopped by its own limits counts as failed, and a test skipped for the platform does not count (for a skip with no device connected, see `--fail-on-no-device`). When several apply, the first of 2, 4, 3, 1 wins.

#### Scenario: Outcome in summary.json
- **WHEN** a run that got past configuration ends
- **THEN** `summary.json` (`schemaVersion` 2) has the code as `exitCode` and its name as `outcome`: `passed`, `failed`, `config_error`, `infra_error` or `stopped`

#### Scenario: One failure
- **WHEN** one of ten tests fails
- **THEN** exit code is 1

#### Scenario: Exit code table
- **WHEN** the run ends
- **THEN** the exit code is the first of 2, 4, 3, 1, 0 that applies:

| Outcome | Exit |
| --- | --- |
| passed; flaky without `--strict` | 0 |
| failed (step verdict, stuck, verifier, max-actions, assertion); flaky with `--strict` | 1 |
| error: `timeout`, or `budget` with scope `test` or `actions` | 1 |
| error: `setup`, the setup step that stopped it failed | 1 |
| spec load or config error, a bad flag, no tests | 2 |
| error: `setup`, that step errored or was inconclusive | 3 |
| error: `infra`, an assertion that could not be evaluated, or no reason | 3 |
| no device, device release, sink, report write or network capture error, or a retry that ended in an error | 3 |
| error: `budget` with scope `run`, or `cancelled`; not started; run cancelled; a retry stopped by the run cost limit | 4 |

#### Scenario: Timeout is a test result
- **WHEN** a test stops at its own `timeout_s` or `max_cost_usd` and every other test passes
- **THEN** exit code is 1

#### Scenario: No device
- **WHEN** no device can be leased for one test
- **THEN** that test is an error with reason `infra`, the other tests still run, the reports are written, and exit code is 3

#### Scenario: Run cost limit
- **WHEN** the run reaches its cost limit before the last tests start
- **THEN** those tests are reported as skipped, exit code is 4 and `summary.json` has `outcome: stopped`

#### Scenario: Failure and infrastructure error
- **WHEN** one test fails and another could not get a device
- **THEN** exit code is 3

#### Scenario: Empty suite
- **WHEN** the selection holds no tests
- **THEN** exit code is 2

#### Scenario: Test skipped for the platform
- **WHEN** `--platform android` skips a test whose `platforms` is `[ios]` and every other test passes
- **THEN** exit code is 0

#### Scenario: Every test skipped for the platform
- **WHEN** `--platform android` skips every test the run selects
- **THEN** no test runs and exit code is 2, as for an empty suite, with a problem that says why

#### Scenario: Test skipped for a platform with no device
- **WHEN** a run without `--platform` or `--fail-on-no-device` skips a test whose one platform has no usable device connected, and every other test passes
- **THEN** exit code is 0, and the test is reported as skipped for the platform

#### Scenario: Strict flaky
- **WHEN** a flaky test is the only non-pass and `--strict` is set
- **THEN** exit code is 1

### Requirement: JUnit
Each run that got past configuration SHALL write JUnit XML with one testcase per test (and per params row), including failure reason and artifact paths. A test that did not start or was skipped for the run's platform (or for a platform no usable device is connected for) SHALL be a skipped testcase with its reason, and `summary.json` and `summary.md` SHALL list and count it too.

#### Scenario: CI upload
- **WHEN** a run that got past configuration ends
- **THEN** `artifacts/junit.xml` exists and parses

#### Scenario: Platform skip in the reports
- **WHEN** `--platform android` skips a test whose `platforms` is `[ios]`
- **THEN** `junit.xml` has a testcase for it with `<skipped message="...">` saying why, counted in the suite's `skipped`
- **AND** `summary.json` lists it with status `skipped`, type `platform` and that reason, counted in `totals.skipped` and `totals.platformSkipped`, and `summary.md` and the run's totals line count it
- **AND** the reason is scrubbed of secret values like every other message

### Requirement: Flaky tagging
A test that fails then passes on retry SHALL be reported as flaky, and `--strict` SHALL treat flaky as failed. A test is retried up to its `retries` count (at most 10); `--retries N` (0 to 10) overrides that count for every test. Reports SHALL count the cost and time of every attempt.

#### Scenario: Retry pass
- **WHEN** first attempt fails, second passes
- **THEN** report says flaky and exit code is 0

#### Scenario: What is retried
- **WHEN** a test with retries left ends as a test failure (failed, timeout, its own cost or action limit, a failed setup step)
- **THEN** it runs again with a fresh test budget and device lease, unless the run is cancelled or at its cost limit
- **AND** any other result (an infra or other error, a cancel, a run-limit stop) is not retried

#### Scenario: Retry ends in an infra error
- **WHEN** a retry cannot get a device, or ends in an error that is not a test failure
- **THEN** the earlier failed result is reported, a run problem is added, and exit code is 3 (4 when the retry was stopped by the run's cost limit or a cancel)

#### Scenario: Device still busy
- **WHEN** a failed attempt leaves a driver call running on the device
- **THEN** the device is released with reset, and the retry leases a device only once that reset is done

#### Scenario: Retries exhausted
- **WHEN** every attempt fails
- **THEN** the last attempt is reported as failed, with the earlier attempts' messages as rerun failures, and exit code is 1

### Requirement: Sharding
`--shards N` (1 to 32, default 1) SHALL run up to N tests at once, each on its own leased device, and merge results into one report in suite order. The run cost limit and cancel SHALL apply across shards: once either stops the run, no shard starts a test. With fewer free devices than shards, shards SHALL wait for a device.

#### Scenario: Two emulators
- **WHEN** two devices are free and the run uses `--shards 2`
- **THEN** tests run in parallel and one JUnit file is written, listing tests in suite order

#### Scenario: Cancel with shards in flight
- **WHEN** the run is cancelled while two shards run tests
- **THEN** both tests stop as cancelled and the remaining tests are reported as not started

#### Scenario: One device, two shards
- **WHEN** only one device is free and the run uses `--shards 2`
- **THEN** every test still runs, one at a time

### Requirement: Device reset after a stopped test
A test attempt that stopped part-way or may have left a driver call running (an error, timeout, cancel, cost or action limit, or a teardown that stopped part-way) SHALL release its device with reset. A pass or a failed verdict SHALL release it without reset. A device whose reset fails, or whose on-device driver cannot be confirmed stopped, SHALL NOT be leased again in that run.

#### Scenario: Timeout
- **WHEN** a test times out
- **THEN** its device is released with reset before any later lease of it

#### Scenario: Failed verdict
- **WHEN** a test fails on an assertion or the agent's verdict
- **THEN** its device is released without reset

#### Scenario: Teardown stopped part-way
- **WHEN** a test passes but its teardown ends in an error
- **THEN** its device is released with reset

#### Scenario: Reset fails
- **WHEN** a device's reset fails, or its driver did not stop
- **THEN** the device is quarantined, a warning naming it is in stderr, summary.json and JUnit, and the exit code does not change for it

#### Scenario: No device left
- **WHEN** every matching device is quarantined and a test waits for one
- **THEN** that test is not run: no device, naming why each reset failed, and exit code is 3

### Requirement: Agent opt-ins with trust rules
`apollo-run run --allow <names>` and an `allow:` list in the user-level config SHALL grant the agent's opt-ins, named in one list (clear-state, device-settings, biometrics, deep-links, set-permissions, leave-app, other-apps). MCP runs and host mode SHALL read that same `allow:`. An `allow:` in the workspace config, a `--models` file, or a user-level config inside the workspace or its git checkout SHALL grant nothing and SHALL be warned about. MCP tool input SHALL NOT grant opt-ins.

#### Scenario: Flag
- **WHEN** a run uses `--allow clear-state`
- **THEN** a `launch_app` with clearState runs, and without it the policy refuses it

#### Scenario: Unknown name
- **WHEN** `--allow` names something not in the list
- **THEN** it is a usage error listing the valid names

#### Scenario: Config in the checkout
- **WHEN** HOME or XDG_CONFIG_HOME points into the git checkout that holds the workspace, or the config is a symlink into it
- **THEN** its `allow:` is ignored with a warning and its models config is untrusted

#### Scenario: Workspace config that does not load
- **WHEN** HOME is in the git checkout and the checkout's `apollo.config.yaml` does not load (`paths: 5`)
- **THEN** the user config is judged against the directory the workspace would be loaded from and the cwd's checkout: its `allow:` grants nothing in a run, host mode or diagnose_setup, with a warning saying why, and its models config is untrusted; outside any checkout it is trusted as before

#### Scenario: Checkout without apollo files
- **WHEN** the cwd is in a git checkout with no `.apollo/` or `apollo.config.yaml` and HOME is inside it
- **THEN** the user config's `allow:` grants nothing, with a warning saying why, and its models config is untrusted; a user config outside the checkout grants its opt-ins

#### Scenario: Home that is a copy of the checkout
- **WHEN** HOME is, or is inside, a copy of the repository without `.git` (a container image): `apollo.config.yaml` in it, its `.apollo/` holding `tests/`, `flows/`, `env/` or `suites/`, or either marker above it, whatever the cwd
- **THEN** a user config under it grants nothing, with a warning, and its models config is untrusted, though `~/.apollo/` alone still makes no workspace; a home whose `.apollo/` holds only user state is trusted

#### Scenario: Legacy mcp.allow
- **WHEN** the user-level config still has an `allow:` map under `mcp:`
- **THEN** it is an error saying the opt-ins moved to the top-level `allow:` list with kebab-case names (`clear_state` is `clear-state`)

#### Scenario: allow in a --models file
- **WHEN** the `--models` file has an `allow:` key
- **THEN** the file still loads as models config, and the `allow:` is ignored with a warning

#### Scenario: MCP tool input
- **WHEN** an MCP run tool call passes `allow`
- **THEN** the call is refused as an unknown argument

#### Scenario: One list for runs and host mode
- **WHEN** the user-level config has `allow: [clear-state, other-apps]`
- **THEN** a run's and a host session's clearState launch both reach the device and a host session may be for another app; the same list in the workspace config grants neither, with a warning

#### Scenario: Unknown name in the config
- **WHEN** the user-level `allow:` names something not in the list
- **THEN** `apollo-run run`, an MCP run and acquire_device fail with the same message listing the valid names

### Requirement: Run limits in the user config
The `limits:` section of the user-level config (`max_run_cost_usd`, `max_cost_usd`, `timeout_s`, `max_actions`, and for the MCP server `max_concurrent_runs` and `max_server_cost_usd`) SHALL set ceilings for `apollo-run run` and the MCP server's runs alike; a flag or tool argument SHALL only lower them. A section in a user config inside the workspace or its git checkout SHALL be ignored with a warning, and an invalid section SHALL be a config error.

#### Scenario: Flag above the ceiling
- **WHEN** `limits.max_cost_usd` is 0.5 and the run passes `--max-cost-usd 2`
- **THEN** each test's cost limit is 0.5

### Requirement: Repeatable device selection
`--device` SHALL be repeatable: the run leases only the devices named, and a multi-device test leases one of them per role. A multi-device test with fewer devices named than roles SHALL be an error for that test, naming how many it needs.

#### Scenario: Two devices for a two-role test
- **WHEN** a test declares two device roles and the run passes two `--device` flags
- **THEN** each role leases one of the named devices

### Requirement: No files on a configuration error
A run whose configuration fails SHALL write nothing: it SHALL NOT create the artifacts directory, write or replace a report file, or delete any file. Configuration is everything the run checks before its first test asks for a device. The run's problems SHALL still go to stderr and its exit code SHALL be 2. A run that got past configuration SHALL write its reports whatever its outcome.

#### Scenario: What configuration covers
- **WHEN** the workspace, the test selection or compilation (paths, suite, tags, env), the models config, the user-level `limits:` or `allow:`, the run's own settings (shards, cost limits) or a `--capture-network` precondition is wrong, or the selection leaves no test because of the command or the files
- **THEN** the run is a configuration error: no test starts, nothing is written and exit code is 2

#### Scenario: Earlier reports are kept
- **WHEN** `apollo-run run` names a test path that does not exist and the artifacts directory holds an earlier run's reports and per-test files
- **THEN** stderr names the problem, exit code is 2, and every file in the artifacts directory is byte for byte what it was

#### Scenario: No artifacts directory is created
- **WHEN** the run's env, suite or models file does not load and the `--artifacts` directory does not exist
- **THEN** exit code is 2 and the directory still does not exist

#### Scenario: Capture precondition
- **WHEN** `--capture-network` is given and mitmdump is missing, or the run's platform is iOS
- **THEN** no device is leased, no earlier `network.har` is removed, nothing is written and exit code is 2

#### Scenario: No usable device is not a configuration error
- **WHEN** every selected test is for a platform with no usable device connected
- **THEN** the reports are written, listing those tests as skipped, and exit code is 3

#### Scenario: Cancelled before the first test
- **WHEN** a run with a valid configuration is cancelled before its first test starts
- **THEN** the reports are written, listing its tests as not started, and exit code is 4

#### Scenario: Configuration problem after tests started
- **WHEN** a run has leased a device for a test and a later problem of kind `config` makes its exit code 2
- **THEN** the reports are written, and `summary.json` has `outcome: config_error`

#### Scenario: MCP run
- **WHEN** `run_tests` names a test that does not exist
- **THEN** `get_run` reports outcome `config_error`, exit code 2 and the problem, its `reports` is null, and no directory for the run is left under `artifacts/mcp/`

### Requirement: summary.json schema
`summary.json` SHALL conform to a published JSON Schema (draft 2020-12) for its `schemaVersion`, with a description for every field, checked into the repository and shipped in the npm package. A change that only adds to the format SHALL keep `schemaVersion`; a change that breaks a reader SHALL increase it and publish a new schema file beside the old one. `summary.json` SHALL NOT carry a `$schema` key: `schemaVersion` names its schema.

#### Scenario: Where the schema is
- **WHEN** a consumer looks for the schema of `schemaVersion` 2
- **THEN** it is `packages/runner/schemas/summary.v2.schema.json` in the repository and `schemas/summary.v2.schema.json` in the npm package

#### Scenario: What keeps the version
- **WHEN** a release adds a field, or a value to a field the schema types as a plain string
- **THEN** `schemaVersion` stays the same, and the published schema, which does not forbid unknown fields, still accepts the document

#### Scenario: What increases the version
- **WHEN** a release removes or renames a field, changes its type or meaning, or changes a set the schema lists as an `enum`
- **THEN** `schemaVersion` increases and a new schema file is published beside the old one

#### Scenario: Every summary validates
- **WHEN** a run writes `summary.json`, with passed, flaky, failed, errored, not-started and skipped tests and run problems
- **THEN** the document validates against the schema for its `schemaVersion`

#### Scenario: The schema file matches the code
- **WHEN** the model the runner's summary types come from changes
- **THEN** a test fails until the checked-in schema file is regenerated from it

### Requirement: Doctor report version
The doctor report, as `apollo-run doctor --json` prints it and as the MCP `diagnose_setup` tool returns it, SHALL carry `schemaVersion` as its first key, `1` for the current shape, under the same compatibility rule as `summary.json`.

#### Scenario: doctor --json
- **WHEN** `apollo-run doctor --json` runs
- **THEN** the first key of the JSON it prints is `schemaVersion`, with value 1

#### Scenario: diagnose
- **WHEN** an agent calls `diagnose_setup`
- **THEN** the result has `schemaVersion: 1`, and the tool's output schema requires it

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

### Requirement: Progress lines are plain text
Every progress line SHALL be scrubbed with the run's secrets, be one line, and hold no control character or escape sequence taken from a test id, a device name or a message. The lines SHALL hold no ANSI code unless stderr is a terminal, `NO_COLOR` is unset or empty and `TERM` is not `dumb`.

#### Scenario: Piped output
- **WHEN** stderr is not a terminal
- **THEN** no line has an ANSI code, a carriage return or a cursor movement

#### Scenario: NO_COLOR
- **WHEN** stderr is a terminal and `NO_COLOR` is set to a non-empty value
- **THEN** no line has a colour code

#### Scenario: A message with escape sequences
- **WHEN** a failed test's message holds a newline and an ANSI escape sequence
- **THEN** its finish line is one line and holds neither

#### Scenario: A secret in a message
- **WHEN** a failed test's message holds the value of a secret the env file declares
- **THEN** its finish line holds the secret's placeholder, not the value

### Requirement: Transient status line
On a terminal `apollo-run run` MAY keep one transient last line on stderr that names the step each running test is on. It SHALL be written only when stderr is a terminal and `TERM` is not `dumb`, SHALL be erased before any other line is written to the terminal and SHALL NOT be written with `--quiet` or `--debug`.

#### Scenario: Not a terminal
- **WHEN** stderr is a pipe or a file
- **THEN** nothing is written for the status line

#### Scenario: A line is printed while a status is shown
- **WHEN** a progress line or a warning is written while the status line is on screen
- **THEN** the status line is erased first and drawn again after, so the line is whole

### Requirement: Quiet runs
`apollo-run run --quiet` (`-q`) SHALL suppress the progress lines, the status line, the informational lines the run prints before its tests (`models:`, `allow:`, `skipped <id>:`, app install notices, the `--last-failed` selection) and the next-step lines after a run that did not pass. It SHALL NOT suppress a warning, an error, the notices on Ctrl-C, the budget summary or the report paths.

#### Scenario: A quiet failing run
- **WHEN** `apollo-run run --quiet` runs a test that fails and a device is quarantined
- **THEN** stderr has the quarantine warning, no progress line and no next-step line, and stdout has the budget summary and the report paths

### Requirement: summary.json during the run
Once a run of `apollo-run run` is past configuration, `summary.json` SHALL be written when the run starts and again after every test finishes, each time as a whole file put in place atomically. Every such file SHALL validate against the schema for its `schemaVersion`, which stays 2. Writes MAY be spaced at least 200 ms apart, the file then catching up within that time. A write during the run that fails SHALL NOT fail the run.

#### Scenario: A reader during a write
- **WHEN** a reader opens `summary.json` while the run writes it again
- **THEN** it reads the file as it was or the new one whole, never part of one

#### Scenario: Every intermediate file validates
- **WHEN** a run with passed, failed, flaky, errored and not-started tests writes `summary.json` as it goes
- **THEN** every file it wrote validates against `summary.v2.schema.json`

#### Scenario: Configuration error
- **WHEN** a run's configuration fails
- **THEN** no `summary.json` is written at any point, as before

#### Scenario: A run started by the MCP server
- **WHEN** a run is started with `run_tests`
- **THEN** its `summary.json` is written once, when the run ends, with `state: done`; while it goes its directory has none, `get_run` reports its progress and `inspect_trace` reads its trace from the events, as before

### Requirement: State of a run in summary.json
`summary.json` SHALL carry `state`: `running` in every file written before the run ends, `done` in the run's final file. While `state` is `running`, `outcome` and `exitCode` SHALL be null, each test that has finished SHALL be listed with its verdict, and each test that has not SHALL be listed with status `skipped` and type `not-finished` and counted in `totals.notFinished`.

#### Scenario: The run starts
- **WHEN** the first test of a run of three asks for a device
- **THEN** `summary.json` has `state: running`, null `outcome` and `exitCode`, and its three tests as `skipped` with type `not-finished`

#### Scenario: A test finishes
- **WHEN** the first of three tests has passed and the second is running
- **THEN** `summary.json` lists the first as `passed` and the other two as not finished, with `totals.passed` 1 and `totals.notFinished` 2

#### Scenario: A killed run
- **WHEN** the process is killed while the second test runs
- **THEN** the artifacts directory holds a `summary.json` that parses, has `state: running`, and lists the first test's verdict

#### Scenario: The run ends
- **WHEN** the run ends
- **THEN** `summary.json` has `state: done`, its `outcome` and `exitCode`, `totals.notFinished` 0 and no test of type `not-finished`

### Requirement: junit.xml and summary.md of a run in progress
`junit.xml` and `summary.md` SHALL be written only when a run ends. When a run of `apollo-run run` gets past configuration it SHALL remove the previous run's `junit.xml` and `summary.md` before it puts its own `summary.json` in place, so no file in the artifacts directory describes the previous run once `summary.json` describes the new one. Nothing SHALL be removed before the run is past configuration.

#### Scenario: While a run goes
- **WHEN** a run has started its first test in an artifacts directory that held an earlier run's reports
- **THEN** the directory has the new run's `summary.json` and no `junit.xml` or `summary.md`

#### Scenario: A killed run
- **WHEN** the process is killed mid-run
- **THEN** the directory has no `junit.xml` or `summary.md`, and `summary.json` says `state: running`

#### Scenario: The run ends
- **WHEN** the run ends
- **THEN** `junit.xml`, `summary.md` and `summary.json` are written as before

### Requirement: Rerun the tests that did not pass
`apollo-run run --last-failed` SHALL run only the tests that did not pass in the previous run, read from `summary.json` in the artifacts directory (`--artifacts`): `failed` or `error`, `flaky` with `--strict`, and `skipped` except for the platform asked for (not finished, not started, or `noDevice`). Paths, `--suite`, `--tag` and `--exclude-tag` SHALL narrow that set further. The rerun SHALL write its reports as any run does.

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

#### Scenario: Skipped for lack of a device
- **WHEN** a run skipped an iOS test because no iOS device was connected, and `--last-failed` runs with none connected
- **THEN** that test is selected, no test runs, and the command exits 3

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

### Requirement: Time per action phase
The agent and the replay cache SHALL report how long each phase of an action took (`plan`, `ground`, `validate`, `perform`, `settle`, `verify`), the runner SHALL sum them per test, and the run summary (Markdown and `summary.json`) SHALL show, per phase, how often it ran, its average, longest and total time, and for `settle` how much of it was waiting and how many settles hit the cap. Timings SHALL hold numbers only.

#### Scenario: Slow settles are visible
- **WHEN** a run's settles hit their cap on a screen that keeps changing
- **THEN** the summary's `settle` line counts them as hitting the cap

### Requirement: Skips for lack of a device are marked
A test skipped because no usable device of its platform is connected SHALL be listed in `summary.json` with status `skipped`, type `platform` and `noDevice: true`. A test skipped for the platform the run asked for SHALL NOT have the field.

#### Scenario: Both kinds of skip
- **WHEN** one run skips a test for lack of an iOS device and another run skips it for `--platform android`
- **THEN** only the first run's `summary.json` marks it `noDevice: true`

### Requirement: A rerun does not skip a test that had not passed
Under `--last-failed`, a test listed for any other reason than a missing device SHALL NOT be skipped for one: it SHALL end as an error with reason `infra` that says no device was there.

#### Scenario: A failed test whose device is gone
- **WHEN** an Android test and an iOS test failed, and `--last-failed` runs with only an Android device connected
- **THEN** the Android test runs, the iOS test ends as not run for lack of a device, and the command exits 3

### Requirement: A rerun finds params rows by their values
`--last-failed` SHALL find a params row by its values, not by its position. When no row has the values it had, the rows the previous run did not list SHALL run instead, with a warning; with none, the row is one that no longer exists.

#### Scenario: Reordered params rows
- **WHEN** the second of three params rows failed and the rows are then reordered
- **THEN** `--last-failed` runs the row with the failed row's values

#### Scenario: Edited params row
- **WHEN** the values of the failed row are edited
- **THEN** a warning says so and the edited row runs

### Requirement: Reports name the suite and the flows
The reports of a run SHALL carry the `name` and `description` of the suite it ran with `--suite` and of the flows its tests call, without changing what any existing field means: `suiteName` SHALL stay the name of the workspace directory. Secret values in these texts SHALL be masked.

#### Scenario: A run of a suite
- **WHEN** `apollo-run run --suite nightly` ends
- **THEN** `summary.json` has `suite` with the file's `name` and `description`, `summary.md` shows them under its heading, `junit.xml` has them as `suite.name` and `suite.description` properties of its testsuite, and `suiteName` is the workspace directory's name

#### Scenario: A run without a suite
- **WHEN** a run takes no `--suite`
- **THEN** `summary.json` has no `suite` key

#### Scenario: Flows
- **WHEN** the run's tests call a flow, directly or through another flow
- **THEN** `summary.json` lists it once in `flows` with its `flow` id, `name` and `description` (null where the file has none), and `summary.md` and `junit.xml` show those that have a name or a description

### Requirement: Unread keys of the user config
A top-level key of the user-level config that nothing reads SHALL be a config error, also in a run given `--models`, so a misspelled `limits:` never drops a ceiling in silence.

#### Scenario: Misspelled limits with --models
- **WHEN** the user-level config holds only `limts:` and the run passes `--models`
- **THEN** the run fails as a configuration error naming the key

### Requirement: Load warnings in the run
A run SHALL print the load warnings of the tests it takes and list them in `summary.json` and `junit.xml` as warnings, without changing what runs or the exit code. In `run --json` each has the code `load_warning`.

#### Scenario: Flow that checks nothing
- **WHEN** a run takes a test whose flow leaves out its only assert
- **THEN** `summary.json` lists a problem marked `warning` for that test and a passing run exits 0

### Requirement: A narrowed rerun keeps what it left out
When `--last-failed` is narrowed by paths, a suite, tags or `--platform`, `summary.json` SHALL list under `notRerun` the previous run's tests that did not pass and are not rerun. They SHALL NOT affect the exit code or be part of its tests or totals, except that one skipped for `--platform` is also listed in `tests` and counted in `totals` as skipped. The next `--last-failed` SHALL run them with its own.

#### Scenario: Two failures, one rerun
- **WHEN** `a` and `b` failed, and `apollo-run run --last-failed a.yaml` passes `a`
- **THEN** the run exits 0, and the next `--last-failed` runs `b`

#### Scenario: Another platform
- **WHEN** an Android test and an iOS test failed, and the rerun is for `--platform android`
- **THEN** the next `--last-failed` still runs the iOS test

### Requirement: Failing when a test has no device
With `apollo-run run --fail-on-no-device`, a run that skips a test because no usable device of its platform is connected SHALL run its other tests and exit 3 with a problem of code `no_usable_device`. A test skipped for the platform the run asked for SHALL NOT count. Without the flag such a skip SHALL NOT change the exit code while another test runs.

#### Scenario: No iOS device
- **WHEN** a run without `--platform` has an iOS test, no iOS device, and `--fail-on-no-device`
- **THEN** the Android tests run and the exit code is 3

#### Scenario: The platform was asked for
- **WHEN** the run has `--platform android --fail-on-no-device` and an iOS-only test
- **THEN** the exit code is 0 when the other tests pass

### Requirement: summary.md lists the run's warnings
`summary.md` SHALL list under Warnings each problem of the run that is marked as a warning, with its test, as `summary.json` and `junit.xml` do. It SHALL show at most 50 and count the rest. Over 50, it SHALL list each distinct message once before any is listed again.

#### Scenario: A test that loads with a warning
- **WHEN** a run's test loads with a warning and passes
- **THEN** `summary.md`, and so the CI step summary, names the test and the warning

#### Scenario: A warning that many tests share
- **WHEN** 60 tests have the same warning and the run has one more
- **THEN** `summary.md` shows both, and counts what it leaves out

### Requirement: The reports hold what a run's platform refuses
A step a run warns about because its platform refuses it SHALL be a `load_warning` of each test that has it in `summary.json`, `junit.xml` and `summary.md`, once a test, whether the platform is the one of `--platform` or `--device` or that of the leased device. The line on stderr SHALL be printed once a run.

#### Scenario: A run without --platform
- **WHEN** a test that can run on both platforms turns Wi-Fi off and is leased an iOS device
- **THEN** the warnings of the run's reports name the test and the refused step

#### Scenario: A run with --platform
- **WHEN** the same test runs with `--platform ios`
- **THEN** the reports hold the same warning

#### Scenario: A flow that two tests share
- **WHEN** two tests call a flow with a refused step
- **THEN** the reports hold the warning under each, and stderr says it once
