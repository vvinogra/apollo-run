## ADDED Requirements

### Requirement: A screen read in part is not said to lack an element
When nothing matches on a screen read only in part, `visible`, `text_equals` and the state checks SHALL say the element was not found in the part of the screen that was read, and SHALL fail as on a whole screen.

#### Scenario: A large screen
- **WHEN** `visible` matches nothing and part of the screen was not read
- **THEN** the message says so and the test is failed

## MODIFIED Requirements

### Requirement: Final reading at the deadline
Every observation SHALL get at least a final-reading budget before it is abandoned, even at or near the deadline: `finalReadingMs` (default 1000 ms), raised to 1.5 times the slowest earlier observation of that wait, up to 15 s (0: only the time left). It MAY end past the timeout by at most that budget, and its settle wait SHALL still be capped by the time left.

#### Scenario: Slow capture at the deadline
- **WHEN** an assertion never holds and each capture takes 300 ms, with a 1 s timeout
- **THEN** the test is failed with a diff, not error

#### Scenario: A screen that takes seconds to read
- **WHEN** an assertion never holds and each capture takes 1.8 s, with a 5 s timeout
- **THEN** the test is failed with a diff, not error
