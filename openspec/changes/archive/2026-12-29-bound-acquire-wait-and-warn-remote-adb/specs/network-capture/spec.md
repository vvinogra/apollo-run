## ADDED Requirements

### Requirement: An adb server on another computer is warned about
When a capture routes an Android device reached through an adb server on another computer, apollo-run SHALL warn that the app's requests to its own `localhost`, the ports `adb reverse` forwards included, go to the computer running apollo-run. A server named by a host that is not loopback, or an `ADB_SERVER_SOCKET` that is not a loopback `tcp:` address, counts as on another computer.

#### Scenario: A run
- **WHEN** `run --capture-network` starts a capture for a device of such a server
- **THEN** stderr holds that warning once for the run

#### Scenario: A host session
- **WHEN** `acquire_device` with `captureNetwork` leases a device of such a server
- **THEN** its result, and each `get_network_requests` result of the session, holds that warning

#### Scenario: A local adb server
- **WHEN** adb's server is on this computer
- **THEN** there is no such warning
