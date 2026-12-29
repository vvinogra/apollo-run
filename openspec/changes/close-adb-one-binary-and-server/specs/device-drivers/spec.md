## ADDED Requirements

### Requirement: apollo-run runs one adb
apollo-run SHALL run `adb` by the full path of `$ANDROID_HOME/platform-tools/adb`, else `$ANDROID_SDK_ROOT`'s, else the one on `PATH`, and SHALL give that path to a program that runs `adb` itself (`ADB` for `scrcpy`). Every `adb` process SHALL get the environment by which apollo-run judged where the server is.

#### Scenario: A recording with an SDK adb
- **WHEN** `ANDROID_HOME` has an `adb` and `PATH` has another
- **THEN** `scrcpy` gets the SDK's `adb` in `ADB`

#### Scenario: A recording with the adb on PATH
- **WHEN** neither SDK variable is set
- **THEN** `scrcpy` gets the full path of the `adb` on `PATH`

### Requirement: Forwarded ports are reached on the adb server's computer
When the adb server is on another computer that `-H`, `ANDROID_ADB_SERVER_ADDRESS` or a `tcp:` `ADB_SERVER_SOCKET` names, the Android driver SHALL be reached on that computer, where `adb forward` opens its port. The connection SHALL never go through an HTTP proxy.

#### Scenario: A server on another computer
- **WHEN** `ADB_SERVER_HOST` is `10.0.0.2`
- **THEN** the driver connects to its forwarded port on `10.0.0.2`

#### Scenario: A server on this computer
- **WHEN** nothing names another computer
- **THEN** the driver connects to `127.0.0.1`

## MODIFIED Requirements

### Requirement: An Android recording asks the same adb server
apollo-run SHALL start `scrcpy` so that its `adb` asks the server apollo-run's own commands ask. When apollo-run passes `-H` or `-P`, `scrcpy` SHALL get the same in `ANDROID_ADB_SERVER_ADDRESS` and `ANDROID_ADB_SERVER_PORT`, without `ADB_SERVER_SOCKET`. For a server on another computer, `scrcpy` SHALL get an IPv4 address of it in `--tunnel-host`; when it has none, starting the recording SHALL fail and say so.

#### Scenario: A port beside a socket
- **WHEN** a recording starts with `ADB_SERVER_SOCKET` naming one server and `ANDROID_ADB_SERVER_PORT` set
- **THEN** `scrcpy` gets the port and no `ADB_SERVER_SOCKET`

#### Scenario: A host named by ADB_SERVER_HOST
- **WHEN** a recording starts with `ADB_SERVER_HOST` set
- **THEN** `scrcpy` gets that host in `ANDROID_ADB_SERVER_ADDRESS`

#### Scenario: A server on another computer, named
- **WHEN** a recording starts with the server on a computer named by a host name
- **THEN** `scrcpy` gets `--tunnel-host` with that computer's IPv4 address

#### Scenario: A server without an IPv4 address
- **WHEN** a recording starts with the server named by an IPv6 address
- **THEN** the start fails, naming IPv4, and no `scrcpy` is started
