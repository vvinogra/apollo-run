## ADDED Requirements

### Requirement: acquire_device waits as long as the driver may take to start
The time limit of `acquire_device` SHALL be 180 seconds, plus 300 seconds (or the readiness budget, if longer) when it may lease an iOS simulator, plus what `APOLLO_READINESS_TIMEOUT_MS` raises the readiness budget above 60 seconds.

#### Scenario: A slow iOS simulator launch
- **WHEN** `acquire_device` leases an iOS simulator whose runner takes 230 s to launch
- **THEN** the session starts

#### Scenario: A raised readiness budget
- **WHEN** `APOLLO_READINESS_TIMEOUT_MS` is 400000 and `acquire_device` leases an Android device
- **THEN** it waits up to 520 seconds
