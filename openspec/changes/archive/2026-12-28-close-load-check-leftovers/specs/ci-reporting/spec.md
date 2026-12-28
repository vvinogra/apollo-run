## ADDED Requirements

### Requirement: Unread keys of the user config
A top-level key of the user-level config that nothing reads SHALL be a config error, also in a run given `--models`, so a misspelled `limits:` never drops a ceiling in silence.

#### Scenario: Misspelled limits with --models
- **WHEN** the user-level config holds only `limts:` and the run passes `--models`
- **THEN** the run fails as a configuration error naming the key

### Requirement: Load warnings in the run
A run SHALL print the load warnings of the tests it takes and list them in `summary.json` and `junit.xml` as warnings, without changing what runs or the exit code. In `run --json` each has the code `load_warning`.

#### Scenario: Flow that checks nothing
- **WHEN** a run takes a test whose flow leaves out its only assert
- **THEN** `summary.json` lists a problem marked `warning` for that test and a passing run exits 0
