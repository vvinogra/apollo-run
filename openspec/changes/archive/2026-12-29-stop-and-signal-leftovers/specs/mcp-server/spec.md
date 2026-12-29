## ADDED Requirements

### Requirement: A first signal lets the calls finish
On a first SIGINT or SIGTERM, `apollo-run mcp serve` SHALL stop its drivers' processes at once and SHALL exit only once its calls under way have ended or the shutdown's time is up. A driver released sooner SHALL NOT end the process.

#### Scenario: A call that ends after its driver is released
- **WHEN** SIGTERM comes while a call takes longer to end than its driver takes to be released
- **THEN** the call ends before the server exits

## MODIFIED Requirements

### Requirement: A gone wait takes two readings
`wait_for_condition` with `gone` SHALL match only when the element is missing on two readings in a row, at least one poll apart. A screen read only in part, or with no element, is not a reading. When the first of them comes at the timeout, one more SHALL be taken.

#### Scenario: A list caught while it reloads
- **WHEN** one reading lacks the element and the next one shows it
- **THEN** the wait does not match on the first

#### Scenario: A screen with no element
- **WHEN** the screen reads with no element until the timeout
- **THEN** `gone` does not match, and the result says no element was read
