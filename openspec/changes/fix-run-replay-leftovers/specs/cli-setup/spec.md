## ADDED Requirements

### Requirement: A dry run that is not ready says so
When a dry run found a problem, its text SHALL say the tests are selected and SHALL NOT say they would run.

#### Scenario: No device
- **WHEN** `apollo-run run --dry-run` finds no usable device
- **THEN** the list of tests is headed by the number selected
