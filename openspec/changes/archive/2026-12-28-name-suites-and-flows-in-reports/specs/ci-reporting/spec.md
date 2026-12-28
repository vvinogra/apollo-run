## ADDED Requirements

### Requirement: Reports name the suite and the flows
The reports of a run SHALL carry the `name` and `description` of the suite it ran with `--suite` and of the flows its tests call, without changing what any existing field means: `suiteName` SHALL stay the name of the workspace directory. Secret values in these texts SHALL be masked.

#### Scenario: A run of a suite
- **WHEN** `apollo-run run --suite nightly` ends
- **THEN** `summary.json` has `suite` with the file's `name` and `description`, `summary.md` shows them under its heading, `junit.xml` has them as `suite.name` and `suite.description` properties of its testsuite, and `suiteName` is the workspace directory's name

#### Scenario: A run without a suite
- **WHEN** a run takes no `--suite`
- **THEN** `summary.json` has no `suite` key

#### Scenario: Flows
- **WHEN** the run's tests call a flow, directly or through another flow
- **THEN** `summary.json` lists it once in `flows` with its `flow` id, `name` and `description` (null where the file has none), and `summary.md` and `junit.xml` show those that have a name or a description
