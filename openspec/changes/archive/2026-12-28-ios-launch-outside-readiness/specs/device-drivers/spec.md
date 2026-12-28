## MODIFIED Requirements

### Requirement: Readiness check
A driver SHALL report ready only after a real hierarchy read succeeds, and SHALL fail within the readiness budget otherwise (default 60 seconds, set by `APOLLO_READINESS_TIMEOUT_MS`; a real iOS device has 120 seconds) with a named cause. On an iOS simulator the budget SHALL count only the time the XCTest runner has been running: a simulator that has just booted can take minutes to launch it. The launch itself SHALL be waited for at most 5 minutes, or the budget if that is longer.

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
