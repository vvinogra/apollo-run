## MODIFIED Requirements

### Requirement: The look at a replayed step
The look SHALL be shown the screens around the last replayed action other than a wait, with those seen around the waits after it, as the check after the last step is, and what it writes down SHALL NOT count as a value the step kept. A wait made live after a replay stopped SHALL add to those screens.

#### Scenario: A toast from a replayed action
- **WHEN** a replayed step shows a toast that is gone when the look is made
- **THEN** the look is shown the screen with the toast

#### Scenario: A wait after the replay stopped
- **WHEN** a replayed tap shows a toast, the replay then misses, and the live turn waits until the toast is gone
- **THEN** the check is still shown the toast as one from after that tap

#### Scenario: The look writes a value down
- **WHEN** the look at a replayed step answers with something to keep
- **THEN** the later steps still replay
