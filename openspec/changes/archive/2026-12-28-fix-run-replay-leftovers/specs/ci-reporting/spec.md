## ADDED Requirements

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
