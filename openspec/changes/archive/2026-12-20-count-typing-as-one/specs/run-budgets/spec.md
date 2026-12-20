## ADDED Requirements

### Requirement: Typing after a tap counts with the tap
Against `max_actions` and the per-step limit, typing that directly follows a single tap in the same step SHALL count as part of that tap, so tapping a field and typing into it costs one action, live and on replay (a replay that misses after a cached tap hands the live loop a fresh count). A repeated tap SHALL count once per tap, and typing that follows anything else SHALL count as one action.

#### Scenario: Typing into a field
- **WHEN** the planner types into the Email field, which the agent taps and then types into
- **THEN** the step has used one action

#### Scenario: Repeated tap
- **WHEN** the planner taps a button three times in one action
- **THEN** the step has used three actions
