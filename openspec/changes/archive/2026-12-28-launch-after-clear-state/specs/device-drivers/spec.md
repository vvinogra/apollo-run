## ADDED Requirements

### Requirement: Launch after clearing state
The Android driver SHALL NOT launch an app after `launch_app` with `clearState` while Android is still acting on the clear: taking the app's task down kills the app's processes, and a force-stop queued by the clear removes a screen started before it. Each wait for this SHALL be bounded: 10 s for screens to close, 5 s for the queued force-stop.

#### Scenario: Cleared while the app was open
- **WHEN** `launch_app` with `clearState` follows a step that left the app open
- **THEN** the driver force-stops the app and waits until no task holds a screen of it before it clears the data, and the launched app stays in front

#### Scenario: Cleared while another app's screen was on top
- **WHEN** the app's task also holds a screen of another app, such as a permission dialog or a picker
- **THEN** after clearing, the driver waits until the tasks that held the app hold no screen before it launches the app

#### Scenario: Cleared while the app was closed
- **WHEN** no task holds an activity of the app
- **THEN** the driver clears without waiting for any screen to close

#### Scenario: The clear's force-stop is still queued
- **WHEN** `pm clear` returns before the force-stop it queued has run, as on a busy device right after an install
- **THEN** the driver waits for that force-stop before it launches, and the launched screen stays

#### Scenario: A log that does not show force-stops
- **WHEN** the device log cannot be read, or lacks the line `pm clear` writes before it returns
- **THEN** the driver launches without waiting for the queued force-stop
