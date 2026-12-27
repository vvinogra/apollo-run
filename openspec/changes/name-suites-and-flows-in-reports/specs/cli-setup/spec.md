## ADDED Requirements

### Requirement: A listing accepts shared folders
`apollo-run list` SHALL NOT report a file as a broken flow, env or suite file only because its folder also holds another kind of file: the workspace root, or a folder configured for two of tests, flows, env and suites.

#### Scenario: Flows with the tests
- **WHEN** `paths.flows` and `paths.tests` are one folder, or `paths.flows` is the workspace root, and `apollo-run list` runs without a selection
- **THEN** no test or unrelated YAML file is reported as a broken flow, and the exit code is 0 as for `run`

#### Scenario: A broken suite in a shared folder
- **WHEN** a file with a `tests:` key in a shared suites folder does not load as a suite
- **THEN** it is reported once
