## ADDED Requirements

### Requirement: Control state checks
`unchecked: <selector>` SHALL pass only when exactly one element matches and it is a checkbox or switch that reports unchecked. `enabled: <selector>` and `disabled: <selector>` SHALL pass only when exactly one element matches and it reports that state. An element is disabled when it or an element above it reports disabled.

#### Scenario: Switch turned off
- **WHEN** a test asserts `unchecked: role:switch` and the switch is off
- **THEN** the assertion passes

#### Scenario: Element that cannot be checked
- **WHEN** `unchecked:` matches a text label
- **THEN** the test is failed and the message says it is not a checkbox or switch

#### Scenario: Text inside a disabled control
- **WHEN** `Pay` is the text of an element that reports enabled, inside a button that reports disabled
- **THEN** `disabled: "Pay"` passes and `enabled: "Pay"` fails

#### Scenario: Greyed-out button
- **WHEN** a test asserts `disabled: "Pay"` and the button is disabled
- **THEN** the assertion passes and `enabled: "Pay"` would fail

### Requirement: Foreground app per platform
`app_in_foreground` SHALL also take a mapping with an `android` and an `ios` app id, and SHALL compare the id of the platform of the device the step runs on. Loading SHALL fail when the mapping lacks a platform the step can run on.

#### Scenario: Different ids
- **WHEN** a test asserts `app_in_foreground: { android: com.example.app, ios: com.example.App }` on an iOS device
- **THEN** it passes when `com.example.App` is in the foreground

#### Scenario: Missing platform
- **WHEN** a test that runs on both platforms gives only the `android` id
- **THEN** loading the test fails and names the missing platform
