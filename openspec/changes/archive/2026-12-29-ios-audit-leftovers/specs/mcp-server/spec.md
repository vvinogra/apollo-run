## ADDED Requirements

### Requirement: Giving a device back and stopping a recording report progress
While `release_device`, or `record_screen` with `stop`, runs for a request that carries a progress token, the server SHALL send progress notifications for that request, the first at once and then at least every 10 seconds, each saying what the call is doing.

#### Scenario: A release that starts a driver again
- **WHEN** a client asks for progress and giving the device back takes 90 s
- **THEN** it receives notifications with increasing progress while the call runs

#### Scenario: A recorder that does not stop
- **WHEN** a client asks for progress and the recorder takes 55 s to stop
- **THEN** it receives notifications with increasing progress while the call runs
