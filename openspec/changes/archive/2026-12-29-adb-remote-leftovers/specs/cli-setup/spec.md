## MODIFIED Requirements

### Requirement: Doctor and an adb server on another computer
When the adb server counts as on another, named computer, the Android device check of `doctor` SHALL call no device ready: it SHALL say that Android tests cannot drive the devices and why, as a problem that keeps Android from running. For a server that counts as on another computer, no fix of `doctor` SHALL advise restarting it.

#### Scenario: A server named on another computer
- **WHEN** `ANDROID_ADB_SERVER_ADDRESS` is `10.0.0.2` and it lists a device
- **THEN** the check names the computer and the device, says it cannot be driven, and calls none ready

#### Scenario: A server on a socket file
- **WHEN** `ADB_SERVER_SOCKET` is `localfilesystem:/tmp/adb.sock` and it lists a device
- **THEN** the device is ready

#### Scenario: A server on another computer that does not answer
- **WHEN** `ANDROID_ADB_SERVER_ADDRESS` names another computer and listing its devices fails
- **THEN** the check names the computer and its fix does not advise `adb kill-server`

## ADDED Requirements

### Requirement: Doctor and an adb server port that is not a number
When `ANDROID_ADB_SERVER_PORT` is not a port number, `doctor` SHALL still make its report, with a failed `adb` check that names the variable and its value.

#### Scenario: A bad port
- **WHEN** `ANDROID_ADB_SERVER_PORT` is `abc`
- **THEN** the report holds every other check and the `adb` check fails, naming the variable and `abc`
