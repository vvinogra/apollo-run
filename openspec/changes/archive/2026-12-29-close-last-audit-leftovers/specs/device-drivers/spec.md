## ADDED Requirements

### Requirement: A network serial offers no network switch
An Android driver whose device is reached over the network (an `adb connect` address or a wireless debugging serial) SHALL list `set_network` among the actions the device cannot do.

#### Scenario: Wireless debugging
- **WHEN** the leased Android device's serial is `192.168.1.20:5555`
- **THEN** the planner is not offered `set_network`

#### Scenario: A USB device
- **WHEN** the leased Android device's serial is a USB serial
- **THEN** `set_network` stays offered
