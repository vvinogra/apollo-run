## ADDED Requirements

### Requirement: This computer's own name is not another computer
An adb server SHALL count as on this computer when it is named by a loopback address, this computer's host name exactly, one of this computer's addresses, or a Unix socket. Any other name, also one made from the host name, SHALL count as another computer.

#### Scenario: Own name or address
- **WHEN** `ANDROID_ADB_SERVER_ADDRESS` is what `hostname` prints, or an address of this computer
- **THEN** its devices are `ready` and `run --dry-run` counts them

#### Scenario: A name made from the host name
- **WHEN** `ADB_SERVER_HOST` is the host name with `.local` added
- **THEN** the server counts as on another computer

### Requirement: A remote server's device is the last choice
The pool SHALL lease a device of an adb server that counts as remote only when no other matching device can be leased, also while another is busy. It SHALL still lease it when it is the only match or is asked for by id.

#### Scenario: A test with no platform
- **WHEN** a remote server's Android device and a booted iOS simulator are connected
- **THEN** the test runs on the simulator

#### Scenario: A role that needs Android
- **WHEN** a role's platform is `android` and only a remote server has one
- **THEN** that device is leased
