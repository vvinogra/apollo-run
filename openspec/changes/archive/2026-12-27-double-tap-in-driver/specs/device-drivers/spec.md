## ADDED Requirements

### Requirement: Repeated taps
A tap with `repeat` above 1 SHALL reach the app as that many taps at one point. A driver with `tap_repeat` SHALL make them from one request. Unless the request names a delay, less than 150 ms SHALL pass from one lift to the next touch. For a driver without it, the host SHALL send one request per tap.

#### Scenario: Double tap
- **WHEN** a step taps with `repeat: 2` on an Android emulator or an iOS simulator
- **THEN** the app receives two taps less than 150 ms apart and recognises a double tap

#### Scenario: Driver without the capability
- **WHEN** the running driver does not advertise `tap_repeat`
- **THEN** the host sends one tap request for each tap
