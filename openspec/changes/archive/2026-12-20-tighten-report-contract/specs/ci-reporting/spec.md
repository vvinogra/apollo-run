## ADDED Requirements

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

## MODIFIED Requirements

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
