## MODIFIED Requirements

### Requirement: Readiness check
A driver SHALL report ready only after a real hierarchy read succeeds, and SHALL otherwise fail with a named cause within the readiness budget: 60 seconds, 120 on a real iOS device, or `APOLLO_READINESS_TIMEOUT_MS`, which the error of a late driver SHALL name. On an iOS simulator the budget SHALL count only the time the XCTest runner has been running; its launch SHALL be waited for at most 5 minutes, or the budget if that is longer.

#### Scenario: Stale UiAutomation
- **WHEN** the second run reuses a dead UiAutomation binding
- **THEN** the readiness check fails and the driver restarts the instrumentation

#### Scenario: Restart within the same deadline
- **WHEN** the driver never becomes ready, even after its one restart
- **THEN** setup fails within the readiness budget in total, not per attempt

#### Scenario: Slow launch on a just-booted simulator
- **WHEN** the simulator takes 100 seconds to launch the runner, which then answers within seconds
- **THEN** setup succeeds with the default budget, and the launch is not stopped and started again

#### Scenario: Launch that never finishes
- **WHEN** the simulator has not launched the runner within the launch limit
- **THEN** setup fails, saying the runner did not start

#### Scenario: The timeout says how to wait longer
- **WHEN** a driver is not ready within its readiness budget
- **THEN** the error names `APOLLO_READINESS_TIMEOUT_MS` and the value to set it above

#### Scenario: Budget of a real iOS device
- **WHEN** `APOLLO_READINESS_TIMEOUT_MS` is set and the device is a real iPhone or iPad
- **THEN** that value is the readiness budget, in place of the 120 seconds
