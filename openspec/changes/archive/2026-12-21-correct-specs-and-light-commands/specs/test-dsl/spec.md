## MODIFIED Requirements

### Requirement: Tag and platform filters
The runner SHALL select tests by `--tag`, `--exclude-tag` and platform, and skip tests whose `platforms` exclude the device: the platform `--platform` names, else that of the device `--device` names. A run left with no test to run SHALL say why.

#### Scenario: iOS-only test on Android
- **WHEN** a test lists `platforms: [ios]` and the device is Android (`--platform android`, or `--device` naming an Android device)
- **THEN** the test is reported as skipped, with its reason, on stdout and in `junit.xml`, `summary.json` and `summary.md`, and it does not change the exit code

#### Scenario: CLI tag with a suite
- **WHEN** a suite selects tests tagged `smoke` and the run also passes `--tag fast`
- **THEN** only tests tagged both `smoke` and `fast` run

#### Scenario: Tags that match no test
- **WHEN** `--tag nosuch` leaves out every test the run would select
- **THEN** exit code is 2, an error on stderr (code `no_test_matched`) names the filter and how many tests it left out, and nothing is written

### Requirement: Platform with no device
Without `--platform` and `--device`, a test whose `platforms` lists one platform SHALL run only on a device of it, and SHALL be skipped as for `--platform` when the device pool lists no usable device of that platform when the run is planned. A usable device is one a lease takes or waits for: ready, booting or offline, busy or not; a shut-down simulator, an unauthorized or needs-action device, or one the pool quarantined is not. A cancel during that listing SHALL cancel the run.

#### Scenario: iOS-only test with no iOS device
- **WHEN** a test lists `platforms: [ios]`, the run names neither a platform nor a device, and the device pool knows only Android devices
- **THEN** the test is reported as skipped as for `--platform android`, with a reason that says no iOS device is connected, and it does not change the exit code
- **AND** when every selected test is skipped so, no test runs, exit code is 3 and a problem (code `no_usable_device`) says why, naming only the platforms with no usable device

#### Scenario: Only shut-down simulators
- **WHEN** a test lists `platforms: [ios]`, the run names neither a platform nor a device, and every iOS device the pool lists is a shut-down simulator or an unauthorized phone
- **THEN** the test is skipped as when no iOS device is listed, with a reason that names why none is usable and what to do (boot the simulator, trust the phone)
- **AND** the reason names at most three devices, by id and never by name, and suggests `--platform android` only when an Android device is usable

#### Scenario: Booting simulator
- **WHEN** the only iOS device is a simulator that is still booting when the run is planned
- **THEN** the iOS-only test waits for it and runs there
