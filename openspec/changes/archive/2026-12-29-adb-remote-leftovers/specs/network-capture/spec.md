## MODIFIED Requirements

### Requirement: Which adb servers are on another computer
A server SHALL count as on another computer when what `adb` goes by is not this computer. Without `-H` and `-P` that is `ADB_SERVER_SOCKET`, if set, unless it is a loopback `tcp:` address (`0.0.0.0` included) or a Unix socket such as `localfilesystem:`. Otherwise it is a host that is not loopback, from `-H` or `ADB_SERVER_HOST`, else from `ANDROID_ADB_SERVER_ADDRESS`. For such a server a capture SHALL make no `adb forward`.

#### Scenario: A server named by ANDROID_ADB_SERVER_ADDRESS
- **WHEN** `ANDROID_ADB_SERVER_ADDRESS` names another computer and neither `-H` nor `ADB_SERVER_SOCKET` is given
- **THEN** apollo-run treats the server as on another computer

#### Scenario: ADB_SERVER_SOCKET without -P
- **WHEN** `ADB_SERVER_SOCKET` names a loopback `tcp:` address and neither `-H` nor `-P` is given
- **THEN** `ANDROID_ADB_SERVER_ADDRESS` is not read

#### Scenario: ADB_SERVER_SOCKET passed over
- **WHEN** `ADB_SERVER_SOCKET` names another computer, `ANDROID_ADB_SERVER_PORT` is set and no host is named
- **THEN** apollo-run treats the server as on this computer, as `adb` uses the local one

#### Scenario: A socket on 0.0.0.0
- **WHEN** `ADB_SERVER_SOCKET` is `tcp:0.0.0.0:5037` and neither `-H` nor `-P` is given
- **THEN** apollo-run treats the server as on this computer

#### Scenario: A Unix socket
- **WHEN** `ADB_SERVER_SOCKET` is `localfilesystem:/tmp/adb.sock` and neither `-H` nor `-P` is given
- **THEN** apollo-run treats the server as on this computer
