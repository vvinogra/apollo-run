## MODIFIED Requirements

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
