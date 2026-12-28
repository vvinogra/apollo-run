## ADDED Requirements

### Requirement: A quiet Android call keeps its connection
The Android driver SHALL accept the host's keepalive pings during a call, however long the call sends nothing.

#### Scenario: A call longer than half a minute
- **WHEN** a call to the driver takes 45 seconds
- **THEN** it returns its result and the connection stays open
