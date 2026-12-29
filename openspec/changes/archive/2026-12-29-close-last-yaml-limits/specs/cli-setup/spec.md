## MODIFIED Requirements

### Requirement: A listing reads a shared folder by what a file can only be
In a folder that holds more than one kind of file, `apollo-run list` SHALL name as suites only the files with a `tests:` key. When the flows folder is shared only with the suites or env folder, a listing without a selection SHALL still check the files with a `steps:` key, at its top and in its subfolders.

#### Scenario: Suite names
- **WHEN** the suites folder is also the tests or flows folder, or the workspace root
- **THEN** `apollo-run list` names no flow, test or unrelated YAML file as a suite

#### Scenario: A broken flow below the top
- **WHEN** `paths.flows` is also `paths.suites` or `paths.env` and a flow in a subfolder of it does not load
- **THEN** `apollo-run list` without a selection reports it and exits 2

#### Scenario: A suite or an env file below the top
- **WHEN** such a subfolder holds a suite or an env file that a run takes by path
- **THEN** `apollo-run list` reports nothing about it

#### Scenario: A broken flow at the top
- **WHEN** `paths.flows` is also `paths.suites` or `paths.env` and a file with a `steps:` key at its top does not load as a flow
- **THEN** `apollo-run list` without a selection reports it and exits 2

### Requirement: Debug lines hold no base URL credentials
A provider's base URL in a debug line or a config error SHALL be written without its user, password, query and fragment, and with `***` for a path segment that reads like a key or token. A model error SHALL hold no URL with a user or password, nor such a segment of the base URL.

#### Scenario: Credentials in a base URL
- **WHEN** a provider's `base_url` holds a user, a password and a query token
- **THEN** the debug line of each role shows the scheme, host and path only

#### Scenario: Credentials in a failed request
- **WHEN** a model request to such a base URL fails with an error that quotes the URL
- **THEN** the error message holds the URL without the user and password

#### Scenario: A key in the path of a base URL
- **WHEN** a gateway's `base_url` holds its token as a path segment
- **THEN** debug lines, config errors and model errors show `***` in its place and keep the rest of the path
