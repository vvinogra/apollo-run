# Spec Delta

## MODIFIED Requirements

### Requirement: List and devices commands
`apollo-run list [paths...]` SHALL print the tests and suites `run` would select (with `--suite`, `--tag`, `--exclude-tag`, `--platform`, `--env` and `--json`) without running anything or reading a secret, and `apollo-run devices` SHALL print the devices the run's pool lists (with `--platform` and `--json`). The JSON of both SHALL carry `schemaVersion` as its first key, `1` for the current shape.

#### Scenario: A file that does not compile
- **WHEN** one test file has a YAML error
- **THEN** `apollo-run list` lists the other tests and that file with its error, and exits 2

#### Scenario: The version of the listing
- **WHEN** `apollo-run list --json` or `apollo-run devices --json` runs
- **THEN** the first key of the JSON it prints is `schemaVersion`, with value 1

## ADDED Requirements

### Requirement: List selects what run selects
With the same paths, `--suite`, `--tag`, `--exclude-tag` and `--env`, `apollo-run list` SHALL list the tests `run` would start. A suite or env given as a file path SHALL be relative to the current directory, as for `run`. A suite that does not load, and paths or a suite that name no test, SHALL be errors with the code `run` gives them; tag and platform filters that leave nothing SHALL list no tests.

#### Scenario: Preview a suite
- **WHEN** the user runs `apollo-run list --suite smoke --exclude-tag slow`
- **THEN** exactly the tests of suite `smoke` without the tag `slow` are listed, without a model, a secret or a device

#### Scenario: An env file from a subfolder
- **WHEN** the user runs `apollo-run list --env my.yaml` in a subfolder that holds `my.yaml`
- **THEN** the tests are compiled with that file

#### Scenario: An empty value
- **WHEN** the user runs `apollo-run list --tag ''` or `apollo-run list --env ''`
- **THEN** the command exits 2 with a usage error

### Requirement: List agrees with run on what is valid
`apollo-run list` SHALL report as a problem, and exit 2 for, two test files with the same test id, and SHALL NOT report a test file that the tag filters or the platform leave out, as `run` does not fail on it.

#### Scenario: Two files with one id
- **WHEN** `b.yaml` and `b.yml` are both listed
- **THEN** the listing has a problem saying test id `b` is used by both, and the command exits 2

#### Scenario: A broken test the tag filter leaves out
- **WHEN** a test tagged `slow` does not compile and the user runs `apollo-run list --tag smoke`
- **THEN** it is not reported and the command exits 0

### Requirement: A full listing checks the whole workspace
`apollo-run list` with no paths, `--suite`, `--tag`, `--exclude-tag` or `--platform` SHALL also report every suite file that does not load or names no test, every flow file that does not load and every env file that does not load, and SHALL show each suite's name and description.

#### Scenario: A broken suite, flow and env file
- **WHEN** a suite file, a flow no test uses and an env file other than the one listed are broken
- **THEN** `apollo-run list` reports each of them once and exits 2

#### Scenario: Suite names
- **WHEN** a suite file has `name:` and `description:` and the user runs `apollo-run list`
- **THEN** both are printed beside the suite's file name, and `--json` has them in `suiteDetails`

### Requirement: A repeated single-value flag is a usage error
A flag that takes one value SHALL NOT be given twice: on every command the second one SHALL be a usage error that names the flag. Flags that add to a list (`--tag`, `--exclude-tag`, `--device`, `--allow`, `--tools`) and flags without a value MAY be repeated.

#### Scenario: Two suites
- **WHEN** the user runs `apollo-run run --suite a --suite b`
- **THEN** the command exits 2 saying `--suite` is given more than once, and nothing runs

### Requirement: Help inside grouped short flags
A group of short flags that holds `h` (`-qh`, `-hq`) SHALL show the command's help page, as `-h` does, and run nothing.

#### Scenario: Quiet and help
- **WHEN** the user runs `apollo-run run -qh`
- **THEN** run's help page is printed, the command exits 0 and no device is leased

### Requirement: Host-mode opt-ins in a run
`apollo-run run` SHALL warn when `--allow` names an opt-in that only the MCP server's host mode reads (`other-apps`, `network-faults`, `ios-network-capture`), and `run --help` SHALL say that those names change nothing in a run.

#### Scenario: A host-mode name on a run
- **WHEN** the user runs `apollo-run run --allow network-faults,deep-links`
- **THEN** stderr has a `warning:` line naming `network-faults` only, and the run goes on

### Requirement: Init next steps match the workspace
`apollo-run init` SHALL build its next steps from the files that are there: it SHALL ask for an app id only when it will write one, tell the user to replace the placeholder only when the env file holds it, and tell them to name a model only when none is configured for the planner. A `.yml` env file or smoke test SHALL count as the `.yaml` file init would write, so init never adds a second file of one name.

#### Scenario: Run again in a set-up project
- **WHEN** `dev.yaml` names a real app id and the user config names a model
- **THEN** `apollo-run init` keeps both files and its next steps mention neither the placeholder nor naming a model

#### Scenario: A flag the kept file cannot take
- **WHEN** `dev.yaml` exists and the user runs `apollo-run init --android com.other`
- **THEN** init says the file was kept and the id was not written

### Requirement: Doctor checks the user config
`apollo-run doctor` SHALL check the `limits:` section and `allow:` list of the user-level config as a run reads them: a check that fails on an unknown key or name, and warns when a section is ignored.

#### Scenario: A misspelled key
- **WHEN** the user config has `limits:` with `max_run_cost` and the user runs `apollo-run doctor`
- **THEN** the user-config check fails, naming the key, and the command exits 1
