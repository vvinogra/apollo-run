## ADDED Requirements

### Requirement: Doctor and an adb server on another computer
When the adb server counts as on another computer and that computer is named, the Android device check of `doctor` SHALL call no device ready: it SHALL say that Android tests cannot drive the devices and why, as a problem that keeps Android from running.

#### Scenario: A server named on another computer
- **WHEN** `ANDROID_ADB_SERVER_ADDRESS` is `10.0.0.2` and it lists a device
- **THEN** the check names the computer and the device, says it cannot be driven, and calls none ready

#### Scenario: A server on a socket file
- **WHEN** `ADB_SERVER_SOCKET` is `localfilesystem:/tmp/adb.sock` and it lists a device
- **THEN** the device is ready
