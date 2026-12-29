## ADDED Requirements

### Requirement: apollo-run runs one adb
apollo-run SHALL run `adb` by the full path of `$ANDROID_HOME/platform-tools/adb`, else `$ANDROID_SDK_ROOT`'s, else the one on `PATH`, and SHALL give that path to a program that runs `adb` itself (`ADB` for `scrcpy`). Every `adb` process SHALL get the environment by which apollo-run judged where the server is.

#### Scenario: A recording with an SDK adb
- **WHEN** `ANDROID_HOME` has an `adb` and `PATH` has another
- **THEN** `scrcpy` gets the SDK's `adb` in `ADB`

#### Scenario: A recording with the adb on PATH
- **WHEN** neither SDK variable is set
- **THEN** `scrcpy` gets the full path of the `adb` on `PATH`

### Requirement: The driver's forwarded port is reached on this computer
apollo-run SHALL connect to the Android driver on `127.0.0.1` and never through an HTTP proxy. When the driver does not answer and the adb server counts as on another computer, the error SHALL say that `adb forward` opened the driver's port on that computer.

#### Scenario: Nothing answers behind a server on another computer
- **WHEN** `ADB_SERVER_HOST` is `10.0.0.2` and nothing answers on the driver's port
- **THEN** the error names that computer, the port and `127.0.0.1`

#### Scenario: A proxy in the environment
- **WHEN** `http_proxy` is set
- **THEN** the driver is still reached directly

## MODIFIED Requirements

### Requirement: An Android recording asks the same adb server
apollo-run SHALL start `scrcpy` so that its `adb` asks the server apollo-run's own commands ask. When apollo-run passes `-H` or `-P`, `scrcpy` SHALL get the same in `ANDROID_ADB_SERVER_ADDRESS` and `ANDROID_ADB_SERVER_PORT`, without `ADB_SERVER_SOCKET`. For a server on another computer, a recording that fails, or writes no video, SHALL fail saying that the server is on another computer.

#### Scenario: A port beside a socket
- **WHEN** a recording starts with `ADB_SERVER_SOCKET` naming one server and `ANDROID_ADB_SERVER_PORT` set
- **THEN** `scrcpy` gets the port and no `ADB_SERVER_SOCKET`

#### Scenario: A host named by ADB_SERVER_HOST
- **WHEN** a recording starts with `ADB_SERVER_HOST` set
- **THEN** `scrcpy` gets that host in `ANDROID_ADB_SERVER_ADDRESS`

#### Scenario: A recorder that gives up behind a server on another computer
- **WHEN** `scrcpy` fails and the server counts as on another computer
- **THEN** the error names that computer and says to run apollo-run on it

#### Scenario: A stop before the recorder has given up
- **WHEN** a recording through a server on another computer stops cleanly with no video file
- **THEN** stopping fails, saying no video was written and why
