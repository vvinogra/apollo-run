## ADDED Requirements

### Requirement: An absent replay target is looked for again
When no element of the screen matches a cached action's selector, replay SHALL observe again for about 2.5 s before it misses. It SHALL go on only when a later screen passes the same checks and the selector is re-found on it.

#### Scenario: A dialog that draws late
- **WHEN** the button of a permission dialog draws after the screen was judged settled
- **THEN** the replay taps it once it is there

#### Scenario: Gone for good
- **WHEN** the target does not come back
- **THEN** nothing is tapped and the step runs live
