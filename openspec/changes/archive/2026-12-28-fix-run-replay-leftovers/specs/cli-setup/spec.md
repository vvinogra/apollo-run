## ADDED Requirements

### Requirement: A dry run that is not ready says so
A dry run whose problems keep the run from starting SHALL NOT say its tests would run: a list of them is headed by the number selected. When the only error is the one `--fail-on-no-device` adds, the run does start, and the text SHALL say what would run and the exit code it would end with.

#### Scenario: No device
- **WHEN** `apollo-run run --dry-run --platform android` finds no usable device
- **THEN** the list of tests is headed by the number selected
