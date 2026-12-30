## ADDED Requirements

### Requirement: Listings and an adb server on another computer
`apollo-run devices` SHALL show an Android device that a run would lease or wait for as `needs_action`, with why, when its adb server counts as on another, named computer, and `run --dry-run` SHALL count it as not usable. A run SHALL still lease it, since the server's name may reach this computer.

#### Scenario: Devices
- **WHEN** `ANDROID_ADB_SERVER_ADDRESS` names another computer and `apollo-run devices` runs
- **THEN** its devices are `needs_action`, with a reason naming the computer

#### Scenario: A dry run with no other device
- **WHEN** the same server holds the only devices and `run --dry-run` runs
- **THEN** no test has a usable device, the reason names the computer and says what to do, and the exit code is 3
