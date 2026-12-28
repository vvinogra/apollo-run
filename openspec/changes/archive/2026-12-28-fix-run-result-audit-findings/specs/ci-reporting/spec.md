## MODIFIED Requirements

### Requirement: Rerun the tests that did not pass
`apollo-run run --last-failed` SHALL run only the tests that did not pass in the previous run, read from `summary.json` in the artifacts directory (`--artifacts`): `failed` or `error`, `flaky` with `--strict`, and `skipped` except for the platform asked for (not finished, not started, or `noDevice`). Paths, `--suite`, `--tag` and `--exclude-tag` SHALL narrow that set further. The rerun SHALL write its reports as any run does.

#### Scenario: Two failures
- **WHEN** the previous run had ten tests of which two failed, and `apollo-run run --last-failed` is run
- **THEN** only those two tests run, and the reports list two tests

#### Scenario: A second rerun
- **WHEN** one of the two passes in the rerun and `--last-failed` is run again
- **THEN** only the test that still fails runs

#### Scenario: Flaky and strict
- **WHEN** the previous run had a flaky test and no failure
- **THEN** `--last-failed` runs nothing, and `--last-failed --strict` runs the flaky test

#### Scenario: A killed run
- **WHEN** the previous run was killed after two of five tests, one of which failed
- **THEN** `--last-failed` runs the failed test and the three that never finished

#### Scenario: Narrowed by a tag
- **WHEN** three tests failed, one of them tagged `checkout`, and `apollo-run run --last-failed --tag checkout` is run
- **THEN** only that one runs

#### Scenario: No summary
- **WHEN** the artifacts directory has no `summary.json`, or it is not valid JSON, not a summary, or has another `schemaVersion`
- **THEN** the command exits 2 with an error (code `no_previous_run`) that names the file, followed by a hint that says to run the tests once without `--last-failed`, and nothing is written

#### Scenario: Everything passed
- **WHEN** every test of the previous run passed
- **THEN** the command says so, runs nothing, exits 0 and leaves every file in the artifacts directory as it was

#### Scenario: A test that is gone
- **WHEN** one of the tests that failed has since been deleted
- **THEN** a warning names it and the others run

#### Scenario: Nothing left after narrowing
- **WHEN** no test that did not pass is in the selection
- **THEN** the run is a configuration error: exit 2, and nothing is written

#### Scenario: Skipped for lack of a device
- **WHEN** a run skipped an iOS test because no iOS device was connected, and `--last-failed` runs with none connected
- **THEN** that test is selected, no test runs, and the command exits 3

## ADDED Requirements

### Requirement: Skips for lack of a device are marked
A test skipped because no usable device of its platform is connected SHALL be listed in `summary.json` with status `skipped`, type `platform` and `noDevice: true`. A test skipped for the platform the run asked for SHALL NOT have the field.

#### Scenario: Both kinds of skip
- **WHEN** one run skips a test for lack of an iOS device and another run skips it for `--platform android`
- **THEN** only the first run's `summary.json` marks it `noDevice: true`

### Requirement: A rerun does not skip a test that had not passed
Under `--last-failed`, a test listed for any other reason than a missing device SHALL NOT be skipped for one: it SHALL end as an error with reason `infra` that says no device was there.

#### Scenario: A failed test whose device is gone
- **WHEN** an Android test and an iOS test failed, and `--last-failed` runs with only an Android device connected
- **THEN** the Android test runs, the iOS test ends as not run for lack of a device, and the command exits 3

### Requirement: A rerun finds params rows by their values
`--last-failed` SHALL find a params row by its values, not by its position. When no row has the values it had, the rows the previous run did not list SHALL run instead, with a warning; with none, the row is one that no longer exists.

#### Scenario: Reordered params rows
- **WHEN** the second of three params rows failed and the rows are then reordered
- **THEN** `--last-failed` runs the row with the failed row's values

#### Scenario: Edited params row
- **WHEN** the values of the failed row are edited
- **THEN** a warning says so and the edited row runs
