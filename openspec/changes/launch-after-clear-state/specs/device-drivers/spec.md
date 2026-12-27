## ADDED Requirements

### Requirement: Launch after clearing state
The Android driver SHALL NOT launch an app after clearing its data for `launch_app` with `clearState` while Android is still taking the app's task down, because the end of that kills the app's processes. It SHALL stop the app and wait until no task holds an activity of it, clear the data, and then wait until the tasks that held the app hold no activity, each wait for at most 10 s.

#### Scenario: Cleared while the app was open
- **WHEN** `launch_app` with `clearState` follows a step that left the app open
- **THEN** the driver closes the app before it clears the data, and the launched app stays in front

#### Scenario: Cleared while another app's screen was on top
- **WHEN** the app's task also holds a screen of another app, such as a permission dialog or a picker
- **THEN** the driver waits until that screen has closed before it launches the app

#### Scenario: Cleared while the app was closed
- **WHEN** no task holds an activity of the app
- **THEN** the driver clears and launches without waiting
