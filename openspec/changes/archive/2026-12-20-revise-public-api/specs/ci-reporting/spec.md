## MODIFIED Requirements

### Requirement: Exit codes
The CLI SHALL exit 0 when every test passed, 1 if any test failed, 2 on a usage or config error, 3 when a test errored outside its verdict (infrastructure), and 4 when the run was stopped by its cost limit or cancelled. A test stopped by its own limits counts as failed, and a test skipped for the platform does not count. When several apply, the first of 2, 4, 3, 1 wins.

#### Scenario: Outcome in summary.json
- **WHEN** the run ends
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

## ADDED Requirements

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
