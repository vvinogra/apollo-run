## ADDED Requirements

### Requirement: Which adb servers are on another computer
A server SHALL count as on another computer when `-H` or `ADB_SERVER_HOST` names a host that is not loopback, when `ADB_SERVER_SOCKET` is not a loopback `tcp:` address, or when `ANDROID_ADB_SERVER_ADDRESS` names one and `adb` reads it (no `-H`; and no `ADB_SERVER_SOCKET`, or a `-P`). For such a server a capture SHALL make no `adb forward`.

#### Scenario: A server named by ANDROID_ADB_SERVER_ADDRESS
- **WHEN** `ANDROID_ADB_SERVER_ADDRESS` names another computer and neither `-H` nor `ADB_SERVER_SOCKET` is given
- **THEN** apollo-run treats the server as on another computer

#### Scenario: ADB_SERVER_SOCKET without -P
- **WHEN** `ADB_SERVER_SOCKET` names a loopback `tcp:` address and no `-P` is given
- **THEN** `ANDROID_ADB_SERVER_ADDRESS` is not read
