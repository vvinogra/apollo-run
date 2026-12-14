# ci-reporting Specification

## Purpose

CI reporting makes a run usable as a CI gate: `appolo run` writes JUnit XML and a JSON and Markdown summary per run, retries failed tests and tags those that pass on a retry as flaky, shards tests across leased devices into one merged report, and exits 0 when every test passed, 1 when a test failed and 2 on config or infrastructure errors.

## Requirements

### Requirement: Exit codes
The CLI SHALL exit 0 when every test passed, 1 if any test failed and 2 on config or infrastructure errors. A test stopped by its own timeout, cost limit or action total counts as failed. Tests not started, a stop by the run's cost limit, a cancelled run, an empty suite, spec load, device and sink errors, and an assertion that cannot be evaluated count as infrastructure errors. When both apply, 2 wins. A test skipped for the run's platform does not count.

#### Scenario: One failure
- **WHEN** one of ten tests fails
- **THEN** exit code is 1

#### Scenario: Exit code table
- **WHEN** the run ends
- **THEN** the exit code is the highest that applies:

| Outcome | Exit |
| --- | --- |
| passed; flaky without `--strict` | 0 |
| failed (step verdict, stuck, verifier, max-actions, assertion); flaky with `--strict` | 1 |
| error: `timeout`, or `budget` with scope `test` or `actions` | 1 |
| error: `setup`, the setup step that stopped it failed | 1 |
| error: `setup`, that step errored or was inconclusive | 2 |
| error: `budget` with scope `run`, `cancelled`, `infra`, or no reason | 2 |
| error: an assertion that could not be evaluated | 2 |
| not started (run cost limit, cancel, or an earlier runner error); run cancelled | 2 |
| spec load, config, no device, device release, sink or report write error, or a retry that ended in an error | 2 |
| no tests | 2 |

#### Scenario: Timeout is a test result
- **WHEN** a test stops at its own `timeout_s` or `max_cost_usd` and every other test passes
- **THEN** exit code is 1

#### Scenario: No device
- **WHEN** no device can be leased for one test
- **THEN** that test is an error with reason `infra`, the other tests still run, the reports are written, and exit code is 2

#### Scenario: Run cost limit
- **WHEN** the run reaches its cost limit before the last tests start
- **THEN** those tests are reported as skipped and exit code is 2

#### Scenario: Failure and infrastructure error
- **WHEN** one test fails and another could not get a device
- **THEN** exit code is 2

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
Each run SHALL write JUnit XML with one testcase per test (and per params row), including failure reason and artifact paths. A test that did not start or was skipped for the run's platform (or for a platform no usable device is connected for) SHALL be a skipped testcase with its reason, and `summary.json` and `summary.md` SHALL list and count it too.

#### Scenario: CI upload
- **WHEN** the run ends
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
- **THEN** the test is not retried, its message says so, and the device is released for reset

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
