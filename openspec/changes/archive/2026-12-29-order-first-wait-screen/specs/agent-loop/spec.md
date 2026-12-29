## ADDED Requirements

### Requirement: Waited screens are given in the order seen
A check's planner and the verifier SHALL be given the screen after a check's own first wait after the listed screens seen before it and ahead of those seen since. A screen seen again keeps the place where it was first listed, but one the check's own first wait shows again is given at that later place.

#### Scenario: An error the app got past
- **WHEN** the step before a check saw an error while waiting and the check's own first wait then sees the success
- **THEN** both prompts give the error before the success
