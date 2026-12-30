## ADDED Requirements

### Requirement: Devices of an adb server on another computer
`list_devices` SHALL NOT call a device ready when its adb server counts as on another computer and no host session drives it: its state is `needs_action`, with why. `acquire_device` SHALL prefer any other ready device, and SHALL still try such a one when it is the only one or is named, since that name may reach this computer.

#### Scenario: Listed
- **WHEN** `ANDROID_ADB_SERVER_ADDRESS` names another computer and `list_devices` is called
- **THEN** its Android devices are `needs_action`, with a reason naming the computer

#### Scenario: The only device
- **WHEN** such a device is the only one and `acquire_device` is called
- **THEN** its driver is started
