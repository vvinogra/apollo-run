## ADDED Requirements

### Requirement: A part-read screen gives no not_visible verdict
A `not_visible` assertion SHALL NOT pass on an observation that holds only part of the screen: with no match in that part it is no reading, and a match in it fails as usual. A wait that gets no whole reading before its timeout SHALL be an error, not a failure.

#### Scenario: A screen too large to read whole
- **WHEN** `not_visible` is checked on a screen that is only ever read in part, without a match
- **THEN** the step is error with cause assertion

#### Scenario: The element is in the part that was read
- **WHEN** the part that was read holds the element
- **THEN** the assertion fails as on a whole screen
