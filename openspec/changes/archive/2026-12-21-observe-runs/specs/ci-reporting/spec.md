## ADDED Requirements

### Requirement: Progress on stderr
While a run executes, `apollo-run run` SHALL write one self-contained line to stderr when the run starts its tests, when a test starts, when a failed attempt is retried and when a test finishes. A test's lines SHALL carry its position in the run's order and the total (`[3/12]`), its id and its device; a finish line SHALL also carry the status, the time and the cost over every attempt, and for anything but a pass the result's message. stdout SHALL be what it was.

#### Scenario: A passing test
- **WHEN** the third of twelve tests runs on `emulator-5554` and passes
- **THEN** stderr has `[3/12] auth/login: started on emulator-5554 (android)` and later `[3/12] auth/login: passed in 42s, $0.01 on emulator-5554 (android)`

#### Scenario: A retry
- **WHEN** a test's first attempt fails and it has a retry left
- **THEN** a line with the same position says which retry starts, on which device, and why the attempt before it failed, and the finish line says `flaky` when that retry passes

#### Scenario: Shards
- **WHEN** two tests run at once
- **THEN** their lines interleave whole, and each can be read on its own: none depends on the line before it

#### Scenario: A test that did not start
- **WHEN** the run is cancelled or reaches its cost limit before a test starts
- **THEN** that test has one line, with status `skipped` and why

#### Scenario: The MCP server's runs
- **WHEN** a run is started with `run_tests`
- **THEN** no progress line is produced, the run's `log` is what it was, and `get_run` reports progress as before

### Requirement: Progress lines are plain text
Every progress line SHALL be scrubbed with the run's secrets, be one line, and hold no control character or escape sequence taken from a test id, a device name or a message. The lines SHALL hold no ANSI code unless stderr is a terminal, `NO_COLOR` is unset or empty and `TERM` is not `dumb`.

#### Scenario: Piped output
- **WHEN** stderr is not a terminal
- **THEN** no line has an ANSI code, a carriage return or a cursor movement

#### Scenario: NO_COLOR
- **WHEN** stderr is a terminal and `NO_COLOR` is set to a non-empty value
- **THEN** no line has a colour code

#### Scenario: A message with escape sequences
- **WHEN** a failed test's message holds a newline and an ANSI escape sequence
- **THEN** its finish line is one line and holds neither

#### Scenario: A secret in a message
- **WHEN** a failed test's message holds the value of a secret the env file declares
- **THEN** its finish line holds the secret's placeholder, not the value

### Requirement: Transient status line
On a terminal `apollo-run run` MAY keep one transient last line on stderr that names the step each running test is on. It SHALL be written only when stderr is a terminal and `TERM` is not `dumb`, SHALL be erased before any other line is written to the terminal and SHALL NOT be written with `--quiet` or `--debug`.

#### Scenario: Not a terminal
- **WHEN** stderr is a pipe or a file
- **THEN** nothing is written for the status line

#### Scenario: A line is printed while a status is shown
- **WHEN** a progress line or a warning is written while the status line is on screen
- **THEN** the status line is erased first and drawn again after, so the line is whole

### Requirement: Quiet runs
`apollo-run run --quiet` (`-q`) SHALL suppress the progress lines, the status line and the informational lines the run prints before its tests (`models:`, `allow:`, `skipped <id>:`, app install notices, the `--last-failed` selection). It SHALL NOT suppress a warning, a problem, the notices on Ctrl-C, the budget summary, the report paths or the exit code line.

#### Scenario: A quiet failing run
- **WHEN** `apollo-run run --quiet` runs a test that fails and a device is quarantined
- **THEN** stderr has the quarantine warning and no progress line, and stdout has the budget summary, the report paths and `exit code 1`

### Requirement: summary.json during the run
Once a run of `apollo-run run` is past configuration, `summary.json` SHALL be written when the run starts and again after every test finishes, each time as a whole file put in place atomically. Every such file SHALL validate against the schema for its `schemaVersion`, which stays 2. Writes MAY be spaced at least 200 ms apart, the file then catching up within that time. A write during the run that fails SHALL NOT fail the run.

#### Scenario: A reader during a write
- **WHEN** a reader opens `summary.json` while the run writes it again
- **THEN** it reads the file as it was or the new one whole, never part of one

#### Scenario: Every intermediate file validates
- **WHEN** a run with passed, failed, flaky, errored and not-started tests writes `summary.json` as it goes
- **THEN** every file it wrote validates against `summary.v2.schema.json`

#### Scenario: Configuration error
- **WHEN** a run's configuration fails
- **THEN** no `summary.json` is written at any point, as before

#### Scenario: A run started by the MCP server
- **WHEN** a run is started with `run_tests`
- **THEN** its `summary.json` is written once, when the run ends, with `state: done`; while it goes its directory has none, `get_run` reports its progress and `inspect_trace` reads its trace from the events, as before

### Requirement: State of a run in summary.json
`summary.json` SHALL carry `state`: `running` in every file written before the run ends, `done` in the run's final file. While `state` is `running`, `outcome` and `exitCode` SHALL be null, each test that has finished SHALL be listed with its verdict, and each test that has not SHALL be listed with status `skipped` and type `not-finished` and counted in `totals.notFinished`.

#### Scenario: The run starts
- **WHEN** the first test of a run of three asks for a device
- **THEN** `summary.json` has `state: running`, null `outcome` and `exitCode`, and its three tests as `skipped` with type `not-finished`

#### Scenario: A test finishes
- **WHEN** the first of three tests has passed and the second is running
- **THEN** `summary.json` lists the first as `passed` and the other two as not finished, with `totals.passed` 1 and `totals.notFinished` 2

#### Scenario: A killed run
- **WHEN** the process is killed while the second test runs
- **THEN** the artifacts directory holds a `summary.json` that parses, has `state: running`, and lists the first test's verdict

#### Scenario: The run ends
- **WHEN** the run ends
- **THEN** `summary.json` has `state: done`, its `outcome` and `exitCode`, `totals.notFinished` 0 and no test of type `not-finished`

### Requirement: junit.xml and summary.md of a run in progress
`junit.xml` and `summary.md` SHALL be written only when a run ends. When a run of `apollo-run run` gets past configuration it SHALL remove the previous run's `junit.xml` and `summary.md` before it puts its own `summary.json` in place, so no file in the artifacts directory describes the previous run once `summary.json` describes the new one. Nothing SHALL be removed before the run is past configuration.

#### Scenario: While a run goes
- **WHEN** a run has started its first test in an artifacts directory that held an earlier run's reports
- **THEN** the directory has the new run's `summary.json` and no `junit.xml` or `summary.md`

#### Scenario: A killed run
- **WHEN** the process is killed mid-run
- **THEN** the directory has no `junit.xml` or `summary.md`, and `summary.json` says `state: running`

#### Scenario: The run ends
- **WHEN** the run ends
- **THEN** `junit.xml`, `summary.md` and `summary.json` are written as before

### Requirement: Rerun the tests that did not pass
`apollo-run run --last-failed` SHALL run only the tests that did not pass in the previous run, read from `summary.json` in the artifacts directory (`--artifacts`): those with status `failed` or `error`, `flaky` when `--strict` is given, and `skipped` with a type other than `platform` (not finished, or not started). Paths, `--suite`, `--tag` and `--exclude-tag` SHALL narrow that set further. The rerun SHALL write its reports as any run does.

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
- **THEN** the command exits 2 with a usage error that names the file and says what to do, and nothing is written

#### Scenario: Everything passed
- **WHEN** every test of the previous run passed
- **THEN** the command says so, runs nothing, exits 0 and leaves every file in the artifacts directory as it was

#### Scenario: A test that is gone
- **WHEN** one of the tests that failed has since been deleted
- **THEN** a warning names it and the others run

#### Scenario: Nothing left after narrowing
- **WHEN** no test that did not pass is in the selection
- **THEN** the run is a configuration error: exit 2, and nothing is written
