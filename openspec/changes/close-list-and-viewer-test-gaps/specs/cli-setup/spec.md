## ADDED Requirements

### Requirement: A listing reads a shared folder by what a file can only be
In a folder that holds more than one kind of file, `apollo-run list` SHALL name as suites only the files with a `tests:` key. When the flows folder is shared only with the suites or env folder, a listing without a selection SHALL still check the files in its subfolders that have a `steps:` key.

#### Scenario: Suite names
- **WHEN** the suites folder is also the tests or flows folder, or the workspace root
- **THEN** `apollo-run list` names no flow, test or unrelated YAML file as a suite

#### Scenario: A broken flow below the top
- **WHEN** `paths.flows` is also `paths.suites` or `paths.env` and a flow in a subfolder of it does not load
- **THEN** `apollo-run list` without a selection reports it and exits 2

#### Scenario: A suite or an env file below the top
- **WHEN** such a subfolder holds a suite or an env file that a run takes by path
- **THEN** `apollo-run list` reports nothing about it
