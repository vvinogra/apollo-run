## ADDED Requirements

### Requirement: Two profiles
The agent SHALL support `flash` and `pro` profiles selectable per run and per test.

#### Scenario: Fast smoke run
- **WHEN** a run uses `--profile flash`
- **THEN** no separate verifier call is made per step

### Requirement: Pre-action validation
In `pro`, before an action the agent SHALL check the target element still exists in the live hierarchy and SHALL re-ground once if it does not.

#### Scenario: Element moved
- **WHEN** a list scrolled between observe and act
- **THEN** the agent re-grounds instead of tapping the old point

### Requirement: Independent verdict
A step's final verdict in `pro` SHALL come from a verifier call that did not choose the action.

#### Scenario: Planner claims success
- **WHEN** the planner says done but the screen still shows an error
- **THEN** the verifier returns fail

### Requirement: No-progress guard
The agent SHALL stop a step after N actions with no screen change or repeated identical actions, and report it as failed with cause `stuck`. The planner SHALL get one verdict-only turn first, as after the last allowed action.

#### Scenario: Tap loop
- **WHEN** the agent taps the same point 4 times with no change
- **THEN** the step fails as stuck

### Requirement: Bounded context
Prompts SHALL stay under the configured token budget by summarising older turns.

#### Scenario: Long test
- **WHEN** a test runs 60 actions
- **THEN** no prompt exceeds the budget
