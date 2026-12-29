## ADDED Requirements

### Requirement: Which adb servers are on another computer
A server SHALL count as on another computer when `-H` or `ADB_SERVER_HOST` names a host that is not loopback, when `ADB_SERVER_SOCKET` is not a loopback `tcp:` address, or when `ANDROID_ADB_SERVER_ADDRESS` names one and `adb` reads it (no `-H`; and no `ADB_SERVER_SOCKET`, or a `-P`). For such a server a capture SHALL make no `adb forward`.

#### Scenario: A server named by ANDROID_ADB_SERVER_ADDRESS
- **WHEN** `ANDROID_ADB_SERVER_ADDRESS` names another computer and neither `-H` nor `ADB_SERVER_SOCKET` is given
- **THEN** apollo-run treats the server as on another computer

#### Scenario: ADB_SERVER_SOCKET without -P
- **WHEN** `ADB_SERVER_SOCKET` names a loopback `tcp:` address and no `-P` is given
- **THEN** `ANDROID_ADB_SERVER_ADDRESS` is not read

## MODIFIED Requirements

### Requirement: An adb server on another computer is warned about
When a capture routes an Android device reached through an adb server on another computer, apollo-run SHALL warn that the app's requests to its own `localhost`, the ports `adb reverse` forwards included, go to the computer running apollo-run.

#### Scenario: A run
- **WHEN** `run --capture-network` starts a capture for a device of such a server
- **THEN** stderr holds that warning once for the run

#### Scenario: A host session
- **WHEN** `acquire_device` with `captureNetwork` leases a device of such a server
- **THEN** its result, and each `get_network_requests` result of the session, holds that warning

#### Scenario: A local adb server
- **WHEN** adb's server is on this computer
- **THEN** there is no such warning
