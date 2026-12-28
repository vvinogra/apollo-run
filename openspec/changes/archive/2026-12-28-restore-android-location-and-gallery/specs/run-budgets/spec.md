## ADDED Requirements

### Requirement: A test may set its teardown cost limit
`teardown_max_cost_usd` in a test SHALL replace the default dollar cap of its teardown, which is the test's own cost limit. It SHALL NOT lift a cap of the run: the run's cap on a test's cost also caps what a test asks for, and the run's cost limit still stops teardown.

#### Scenario: A teardown with little to spend
- **WHEN** a test sets `teardown_max_cost_usd: 0.05` and its teardown's model calls reach that
- **THEN** teardown stops at its cost limit and the test's verdict is unchanged

#### Scenario: Capped by the run
- **WHEN** a test sets `teardown_max_cost_usd: 5` and the run caps a test's cost at 1 dollar
- **THEN** its teardown may spend 1 dollar
