## ADDED Requirements

### Requirement: Listings and doctor with a tunneled adb server
When a local adb server is found to be tunneled, `apollo-run devices` SHALL show an Android device that a run would lease or wait for as `needs_action`, with why, `run --dry-run` SHALL count it as not usable, and the Android device check of `doctor` SHALL fail, saying to run apollo-run where the server runs.

#### Scenario: Devices
- **WHEN** the adb server lists a forward while nothing listens on its port here
- **THEN** `apollo-run devices` shows its devices as `needs_action`, naming a tunnel

#### Scenario: A dry run with no other device
- **WHEN** such a server holds the only devices and `run --dry-run` runs
- **THEN** no test has a usable device and the exit code is 3

#### Scenario: Doctor
- **WHEN** `doctor` runs with such a server
- **THEN** its Android device check fails and calls none ready
