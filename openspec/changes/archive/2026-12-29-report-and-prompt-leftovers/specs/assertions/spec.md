## MODIFIED Requirements

### Requirement: A screen read in part is not said to lack an element
When nothing matches on a screen read only in part, `visible`, `text_equals`, the state checks and `remember` SHALL say the element was not found in the part of the screen that was read, and SHALL fail as on a whole screen.

#### Scenario: A large screen
- **WHEN** `visible` matches nothing and part of the screen was not read
- **THEN** the message says so and the test is failed

#### Scenario: A value to remember on a large screen
- **WHEN** `remember` finds no element and part of the screen was not read
- **THEN** the message says so rather than that the element is not visible
