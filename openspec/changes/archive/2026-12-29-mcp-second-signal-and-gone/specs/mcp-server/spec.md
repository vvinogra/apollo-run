## ADDED Requirements

### Requirement: A signal during the shutdown lets the devices be released
When a signal comes while `apollo-run mcp serve` is shutting down, it SHALL release its devices at once and exit when they are released, or after 2 seconds. The signal after that SHALL exit at once. A repeated SIGHUP, as a closing terminal sends it, SHALL count as neither.

#### Scenario: A signal after stdin closed
- **WHEN** a host closes stdin and sends SIGTERM while a release is under way
- **THEN** the release finishes before the server exits

#### Scenario: A release that does not finish
- **WHEN** a second signal comes and a release never finishes
- **THEN** the server exits within 2 seconds

### Requirement: A gone wait takes two readings
`wait_for_condition` with `gone` SHALL match only when the element is missing on two complete readings in a row, at least one poll apart. When the first of them comes at the timeout, one more SHALL be taken.

#### Scenario: A list caught while it reloads
- **WHEN** one reading lacks the element and the next one shows it
- **THEN** the wait does not match on the first
