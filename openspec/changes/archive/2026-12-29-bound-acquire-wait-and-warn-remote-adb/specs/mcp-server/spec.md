## MODIFIED Requirements

### Requirement: The limit of acquire_device fits a slow driver start
`acquire_device` SHALL wait at most 180 seconds for a device to lease. From when it holds one, it SHALL give that device's driver at most 180 seconds to start, plus 300 seconds (or the readiness budget, if longer) for an iOS simulator, plus the amount by which `APOLLO_READINESS_TIMEOUT_MS` exceeds 60000 milliseconds.

#### Scenario: A slow iOS simulator launch
- **WHEN** `acquire_device` leases an iOS simulator whose runner takes 230 s to launch
- **THEN** the session starts

#### Scenario: A raised readiness budget
- **WHEN** `APOLLO_READINESS_TIMEOUT_MS` is 400000 and `acquire_device` leases an Android device
- **THEN** its driver may take up to 520 seconds to start

#### Scenario: A device another process holds
- **WHEN** the only iOS simulator stays locked by another process
- **THEN** `acquire_device` fails after 180 seconds

#### Scenario: A wait before the start
- **WHEN** `acquire_device` waits 170 seconds for an iOS simulator whose runner then takes 230 s to launch
- **THEN** the session starts

## ADDED Requirements

### Requirement: acquire_device reports progress
While `acquire_device` runs for a request that carries a progress token, the server SHALL send progress notifications for that request, the first at once and then at least every 10 seconds, each saying what the call is doing.

#### Scenario: A slow driver start
- **WHEN** a client asks for progress and the driver takes 60 s to start
- **THEN** it receives notifications with increasing progress while the call runs

#### Scenario: No progress token
- **WHEN** the request carries no progress token
- **THEN** no notification is sent
