## ADDED Requirements

### Requirement: A test may set its per-step action cap and teardown time
`max_actions_per_step` in a test SHALL replace the default cap of each of its steps, and `teardown_timeout_s` the default time of its teardown. Neither SHALL lift a cap of the run: a step still stops at what the test's action total has left, and the run's cap on a test's time also caps the teardown time a test asks for.

#### Scenario: Long step
- **WHEN** a test with two agent steps sets `max_actions_per_step: 40`
- **THEN** each step may take up to 40 actions, within the test's total

#### Scenario: Capped teardown
- **WHEN** a test sets `teardown_timeout_s: 600` and the run caps test time at 60 seconds
- **THEN** its teardown may take 60 seconds

### Requirement: A misspelled section of the user-level config is refused
The user-level config SHALL be refused when it has a top-level key apollo does not read beside `models:`, or a near miss of `limits` or `allow` without it, so that a typo never leaves a run on the default limits.

#### Scenario: limit instead of limits
- **WHEN** the user-level config has `models:` and `limit:`
- **THEN** the run does not start and names `limit` and the sections apollo reads
