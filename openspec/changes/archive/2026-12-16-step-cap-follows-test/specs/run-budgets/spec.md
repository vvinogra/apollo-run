## ADDED Requirements

### Requirement: Per-step limit follows the test's max_actions
When the run's configuration sets no per-step action limit and a test with its own `max_actions` has a single agent step (setup included), that step's limit SHALL be the built-in limit raised to the test's action total (after caps) when that is larger. Tests with several agent steps SHALL keep the built-in limit for each. A per-step limit from the run's configuration SHALL be used as it is, and the run's caps SHALL clamp the result either way.

#### Scenario: One long step
- **WHEN** a one-step test sets `max_actions: 40`, the run sets no per-step limit, and the step needs 30 actions
- **THEN** the step may take all 30, since the built-in per-step limit of 25 is raised to the test's 40

#### Scenario: Several steps
- **WHEN** a test with `max_actions: 60` has two agent steps and the first never finishes
- **THEN** that step fails after the built-in 25 actions instead of using up the test's 60

#### Scenario: Run configuration sets the per-step limit
- **WHEN** a test sets `max_actions: 60` and the run's configuration sets a per-step limit of 10
- **THEN** each step of that test is limited to 10 actions
