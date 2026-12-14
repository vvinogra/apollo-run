# device-drivers Specification

## Purpose

Device drivers let appolo-run drive Android emulators and devices and iOS simulators through one `Driver` interface in `@appolo/devices`, backed by native gRPC drivers (Kotlin UiAutomator, Swift XCUITest) ported from finalrun-agent. They fix finalrun's lifecycle bugs (readiness, cleanup, port-forward leaks), install helpers only with consent and a pinned checksum, refuse a driver whose session token does not match, wait for a stable screen before observing, and hand devices out through a pool with per-device leases. CI exercises them on a real Android emulator and an iOS simulator.

## Requirements

### Requirement: Single driver contract
Android and iOS drivers SHALL implement the same `Driver` interface, and the agent SHALL NOT import platform code.

#### Scenario: Same test on both
- **WHEN** one test runs on an Android emulator and an iOS simulator
- **THEN** both runs use the same agent code path

### Requirement: Readiness check
A driver SHALL report ready only after a real hierarchy read succeeds, and SHALL fail within the readiness budget otherwise (default 60 seconds, set by `APPOLO_READINESS_TIMEOUT_MS`) with a named cause.

#### Scenario: Stale UiAutomation
- **WHEN** the second run reuses a dead UiAutomation binding
- **THEN** the readiness check fails and the driver restarts the instrumentation

#### Scenario: Restart within the same deadline
- **WHEN** the driver never becomes ready, even after its one restart
- **THEN** setup fails within the readiness budget in total, not per attempt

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

#### Scenario: Stale lock seen by many runners at once
- **WHEN** several runner processes find the same lock left by a dead process at the same moment
- **THEN** exactly one of them takes the device

#### Scenario: Holder stopped while holding a device
- **WHEN** the process holding a device lock is stopped (SIGSTOP, sleep) and misses heartbeats, and its start time is known
- **THEN** no other runner takes the device; where the lock is taken anyway, the holder's lease signal aborts on its next heartbeat and its driver stops driving the device

#### Scenario: No usable device
- **WHEN** the only matching device is unauthorized or shut down
- **THEN** acquire fails at once and names the reason instead of waiting

### Requirement: Driver identity
The host SHALL drive only a driver it launched: every RPC carries a per-session token the driver checks, and after readiness the driver SHALL report the device it serves, which the host verifies.

#### Scenario: Port taken by another runner
- **WHEN** another runner process holds the forward or the loopback port this driver picked
- **THEN** the driver moves to another port or fails with `identity_mismatch`, and never drives the other runner's device

### Requirement: Helper install consent
The host SHALL install the driver helpers only with explicit consent and only when their SHA-256 matches the value pinned at build time.

#### Scenario: Unpinned or modified helper
- **WHEN** a helper APK or runner bundle has a different hash than the pinned one, or no pinned hash while unverified helpers are not explicitly allowed
- **THEN** setup fails with `install_failed` before anything is installed

### Requirement: Stable screen wait
`waitForStable` SHALL poll screenshots until two consecutive hashes match or the cap is reached, and SHALL report which happened.

#### Scenario: Animation never stops
- **WHEN** the screen keeps changing
- **THEN** the wait returns at the cap with `stable: false`
