## ADDED Requirements

### Requirement: Launch after clearing state
Before the Android driver clears an app's data for `launch_app` with `clearState`, it SHALL stop the app and wait until no task holds an activity of it, for at most 10 s. Clearing while an activity is still closing makes Android kill the app's processes a second later, one launched meanwhile included.

#### Scenario: Cleared while the app was open
- **WHEN** `launch_app` with `clearState` follows a step that left the app open
- **THEN** the driver closes the app before it clears the data, and the launched app stays in front

#### Scenario: Cleared while the app was closed
- **WHEN** no task holds an activity of the app
- **THEN** the driver clears and launches without waiting
