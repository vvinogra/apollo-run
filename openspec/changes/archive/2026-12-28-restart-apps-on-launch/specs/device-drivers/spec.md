## ADDED Requirements

### Requirement: Launch starts a new process
`launch_app` SHALL start the app in a new process on Android and iOS, stopping a running one first, so nothing the app held only in memory survives it. Data the app stored SHALL survive unless `clearState` is asked for.

#### Scenario: A value kept only in memory
- **WHEN** the app is running, holds a value it never stored, and `launch_app` runs
- **THEN** the app starts without that value
