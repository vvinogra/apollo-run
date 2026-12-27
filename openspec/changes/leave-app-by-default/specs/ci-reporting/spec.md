## ADDED Requirements

### Requirement: Leaving the app needs no opt-in in a run
A run's tests SHALL be able to leave the app under test with no opt-in. `leave-app` SHALL apply to the MCP server's host mode only, and SHALL NOT override a test's `stay_in_app`.

#### Scenario: Run and host session without leave-app
- **WHEN** neither `--allow` nor the user config names `leave-app` and the test does not set `stay_in_app`
- **THEN** the test's agent may act outside the app under test, and a host session may not
