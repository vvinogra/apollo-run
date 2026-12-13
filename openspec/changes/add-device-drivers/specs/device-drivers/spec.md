## ADDED Requirements

### Requirement: Single driver contract
Android and iOS drivers SHALL implement the same `Driver` interface, and the agent SHALL NOT import platform code.

#### Scenario: Same test on both
- **WHEN** one test runs on an Android emulator and an iOS simulator
- **THEN** both runs use the same agent code path

### Requirement: Readiness check
A driver SHALL report ready only after a real hierarchy read succeeds, and SHALL fail within 30 seconds otherwise with a named cause.

#### Scenario: Stale UiAutomation
- **WHEN** the second run reuses a dead UiAutomation binding
- **THEN** the readiness check fails and the driver restarts the instrumentation

### Requirement: Resource cleanup
A driver SHALL release port forwards, recordings and temp files on success, failure and SIGINT.

#### Scenario: Ctrl-C during setup
- **WHEN** the user presses Ctrl-C while the driver installs
- **THEN** no adb forward or temp file remains

### Requirement: Device leases
The pool SHALL give each device to at most one test at a time and SHALL release it when the test ends for any reason.

#### Scenario: Two shards
- **WHEN** two shards ask for Android devices and two are free
- **THEN** each shard gets a different device

### Requirement: Stable screen wait
`waitForStable` SHALL poll screenshots until two consecutive hashes match or the cap is reached, and SHALL report which happened.

#### Scenario: Animation never stops
- **WHEN** the screen keeps changing
- **THEN** the wait returns at the cap with `stable: false`
