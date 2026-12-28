## ADDED Requirements

### Requirement: The limit of acquire_device fits a slow driver start
`acquire_device` SHALL wait for a device and its driver to start for at most 180 seconds, plus 300 seconds (or the readiness budget, if longer) when it may lease an iOS simulator, plus the amount by which `APOLLO_READINESS_TIMEOUT_MS` exceeds 60000 milliseconds.

#### Scenario: A slow iOS simulator launch
- **WHEN** `acquire_device` leases an iOS simulator whose runner takes 230 s to launch
- **THEN** the session starts

#### Scenario: A raised readiness budget
- **WHEN** `APOLLO_READINESS_TIMEOUT_MS` is 400000 and `acquire_device` can lease only an Android device
- **THEN** it waits up to 520 seconds
