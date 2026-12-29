## ADDED Requirements

### Requirement: An Android recording asks the same adb server
apollo-run SHALL start `scrcpy` so that its `adb` asks the server apollo-run's own commands ask. When apollo-run passes `-H` or `-P`, `scrcpy` SHALL get the same in `ANDROID_ADB_SERVER_ADDRESS` and `ANDROID_ADB_SERVER_PORT`, without `ADB_SERVER_SOCKET`.

#### Scenario: A port beside a socket
- **WHEN** a recording starts with `ADB_SERVER_SOCKET` naming one server and `ANDROID_ADB_SERVER_PORT` set
- **THEN** `scrcpy` gets the port and no `ADB_SERVER_SOCKET`

#### Scenario: A host named by ADB_SERVER_HOST
- **WHEN** a recording starts with `ADB_SERVER_HOST` set
- **THEN** `scrcpy` gets that host in `ANDROID_ADB_SERVER_ADDRESS`
