## ADDED Requirements

### Requirement: This computer however its address is written
A host SHALL count as this computer when it is `localhost` in any case, with or without a final dot, or any way of writing an address in `127.0.0.0/8`, `::1` or `0.0.0.0`, whether `-H`, `ADB_SERVER_HOST`, `ANDROID_ADB_SERVER_ADDRESS` or a `tcp:` socket names it.

#### Scenario: A short loopback address
- **WHEN** `ANDROID_ADB_SERVER_ADDRESS` is `127.1`
- **THEN** apollo-run treats the server as on this computer

#### Scenario: A name that only starts like loopback
- **WHEN** the host is `127.example.com` or `localhost.example.com`
- **THEN** apollo-run treats the server as on another computer
