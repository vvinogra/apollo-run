## ADDED Requirements

### Requirement: Steps limited to one platform
A step written as an object (`do`, `assert`, `remember`, `device`, `flow`) MAY carry `platform: android|ios`. It SHALL run only on a device of that platform and be left out of the attempt otherwise; on a `flow` call it limits every step of the flow. The load-time checks of a limited step SHALL use its platform.

#### Scenario: Android-only step in a cross-platform test
- **WHEN** a test has `{device: {network: offline}, platform: android}` and runs on an iOS simulator
- **THEN** the step is not run and the rest of the test is

#### Scenario: Step that can never run
- **WHEN** a step written in the test says `platform: ios` and the test or its device role only runs on Android
- **THEN** loading fails and names the step

#### Scenario: Flow shared between platforms
- **WHEN** a flow holds an iOS-only step and an Android-only test calls it
- **THEN** the test loads and that step is left out

#### Scenario: Nothing left to run
- **WHEN** every step of `steps` is limited to one platform and the test can also run on the other
- **THEN** loading fails and says to list `platforms`

#### Scenario: Value saved on one platform only
- **WHEN** a `remember` step is limited to Android and a step that runs on both uses the value
- **THEN** loading fails

### Requirement: Per-test waits and limits
A test MAY set `assert_timeout_s` (how long its `assert:` and `remember` steps wait, at most 600), `teardown_timeout_s` (the time its teardown may take, at most 600) and `max_actions_per_step`. Unset values SHALL keep the run's defaults.

#### Scenario: Slow screen
- **WHEN** a test sets `assert_timeout_s: 30` and the element appears after 20 seconds
- **THEN** the assertion passes
