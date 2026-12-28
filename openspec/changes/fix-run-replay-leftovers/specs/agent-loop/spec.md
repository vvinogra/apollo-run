## ADDED Requirements

### Requirement: A check only looks
The check of a finished step (the check-only step of `expected_state`, and the check after a replayed step) SHALL perform no action other than a wait. A wait SHALL NOT count against the action limit, at most five SHALL be made, and the planner SHALL be told that limit. An action the model asks for SHALL NOT be performed, and the test SHALL fail, saying that the check may only look.

#### Scenario: The model tries to fix the screen
- **WHEN** the expected state is not shown and the model asks to tap during the check
- **THEN** nothing is tapped and the test fails

#### Scenario: A check that waits
- **WHEN** the screen is still loading and the steps used every action of the test
- **THEN** the check waits, and then passes or fails on what is shown

#### Scenario: A check that keeps waiting
- **WHEN** the model asks for a sixth wait
- **THEN** the test fails

### Requirement: Cleared data needs the opt-in
When the test's policy does not allow clearing app data, the planner SHALL be told so, and that a goal which needs the data cleared from outside the app fails, naming `--allow clear-state`; a reset through the app's own screens is an ordinary goal. In a turn that only checks, the planner SHALL be told that only waiting and a verdict are accepted.

#### Scenario: A clean launch without the opt-in
- **WHEN** a step says `Launch the app with cleared state` and clear-state is not allowed
- **THEN** the step fails and says the run needs `--allow clear-state`

### Requirement: The verifier in flash
With `apollo-run run --verify-expected`, a `flash` run SHALL judge `expected_state` text with the verifier model after the planner said the check is done, as `pro` does. Without the flag the planner's verdict SHALL stand. A run that asks for it and has no model for the verifier role SHALL be a configuration error.

#### Scenario: The planner passes a wrong screen
- **WHEN** the planner says the check passed, the verifier says it failed, and `--verify-expected` was given
- **THEN** the test fails with the verifier's reason
