## ADDED Requirements

### Requirement: A listing accepts shared folders
`apollo-run list` SHALL NOT report a file as a broken flow, env or suite file only because its folder also holds another kind of file: the workspace root, or a folder configured for two of tests, flows, env and suites.

#### Scenario: Flows with the tests
- **WHEN** `paths.flows` and `paths.tests` are one folder, or `paths.flows` is the workspace root, and `apollo-run list` runs without a selection
- **THEN** no test or unrelated YAML file is reported as a broken flow, and the exit code is 0 as for `run`

#### Scenario: A broken suite in a shared folder
- **WHEN** a file with a `tests:` key in a shared suites folder does not load as a suite
- **THEN** it is reported once

## MODIFIED Requirements

### Requirement: A full listing checks the whole workspace
`apollo-run list` with no paths, `--suite`, `--tag`, `--exclude-tag` or `--platform` SHALL also report every suite file that does not load or names no test, every flow file that does not load and every env file that does not load, and SHALL show each suite's name and description. In a folder that holds more than one kind of file (the workspace root, or one folder for two of tests, flows, env and suites) it SHALL NOT check env files on their own, SHALL check flow files on their own only when they have a `steps:` key and sit in a subfolder of a flows folder shared just with the suites or env folder, and SHALL check as suites only the files with a `tests:` key.

#### Scenario: A broken suite, flow and env file
- **WHEN** a suite file, a flow no test uses and an env file other than the one listed are broken, each in a folder of its own kind
- **THEN** `apollo-run list` reports each of them once and exits 2

#### Scenario: Suite names
- **WHEN** a suite file has `name:` and `description:` and the user runs `apollo-run list`
- **THEN** both are printed beside the suite's file name, and `--json` has them in `suiteDetails`
