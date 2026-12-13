## ADDED Requirements

### Requirement: Test timeout
A test SHALL be aborted when it exceeds `timeout_s`, and its artifacts SHALL still be written.

#### Scenario: Slow test
- **WHEN** a test runs past its timeout
- **THEN** it is marked error with reason timeout and has a report

### Requirement: Cost limit
A test SHALL stop when its spend reaches `max_cost_usd`, and a run SHALL stop starting new tests at the run limit.

#### Scenario: Expensive test
- **WHEN** spend hits the limit
- **THEN** the test stops with reason budget
