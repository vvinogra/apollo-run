# ci-reporting Specification

## Purpose

CI reporting makes a run usable as a CI gate: `apollo-run run` writes JUnit XML and a JSON and Markdown summary per run, retries failed tests and tags those that pass on a retry as flaky, shards tests across leased devices into one merged report, and exits 0 when every test passed, 1 when a test failed and 2 on config or infrastructure errors.

## Requirements

### Requirement: Exit codes
The CLI SHALL exit 0 when every test passed, 1 if any test failed, 2 on a usage or config error, 3 when a test errored outside its verdict (infrastructure), and 4 when the run was stopped by its cost limit or cancelled. A test stopped by its own limits counts as failed, and a test skipped for the platform does not count. When several apply, the first of 2, 4, 3, 1 wins.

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
- **WHEN** a run without `--platform` skips a test whose one platform has no usable device connected, and every other test passes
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
- **THEN** the earlier failed result is reported, a run problem is added, and exit code is 2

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
- **THEN** that test is not run: no device, naming why each reset failed, and exit code is 2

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
- **THEN** the user config is judged against the directory the workspace would be loaded from and the cwd's checkout: its `allow:` grants nothing in a run, host mode or diagnose, with a warning saying why, and its models config is untrusted; outside any checkout it is trusted as before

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
The doctor report, as `apollo-run doctor --json` prints it and as the MCP `diagnose` tool returns it, SHALL carry `schemaVersion` as its first key, `1` for the current shape, under the same compatibility rule as `summary.json`.

#### Scenario: doctor --json
- **WHEN** `apollo-run doctor --json` runs
- **THEN** the first key of the JSON it prints is `schemaVersion`, with value 1

#### Scenario: diagnose
- **WHEN** an agent calls `diagnose`
- **THEN** the result has `schemaVersion: 1`, and the tool's output schema requires it
