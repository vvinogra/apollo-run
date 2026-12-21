## ADDED Requirements

### Requirement: Error codes
Every way `apollo-run run`, `list`, `devices` and `doctor` can fail outside a test's own result, a usage error and an unexpected error of any command, and a stopped run SHALL have a stable snake_case code with a meaning, an exit code, a default hint and a `retryable` flag, listed in one catalogue in code. `retryable` SHALL be true only when running the same command again with nothing changed can succeed.

#### Scenario: What may change
- **WHEN** a release is not a breaking one
- **THEN** it removes or renames no code and changes no code's exit code or `retryable`; it may add codes

#### Scenario: The catalogue is pinned
- **WHEN** a code is removed or renamed, or its exit code or `retryable` changes
- **THEN** a test fails

#### Scenario: The catalogue is documented
- **WHEN** a code is in the catalogue
- **THEN** the docs table lists it with its meaning, exit code and whether it is retryable, and a test fails when the table and the catalogue differ

#### Scenario: A kind is split where the fix differs
- **WHEN** a run finds no workspace, a path that names no test, a selection that leaves no test, an env that does not exist, an env file that does not load, or no model for the planner
- **THEN** its problems have the codes `workspace_not_found`, `test_not_found`, `no_test_matched`, `env_not_found`, `env_invalid` and `model_not_configured`

#### Scenario: What can be retried
- **WHEN** a problem is a device that could not be leased for a retry, a device that could not be released, an incomplete network capture, a retry that ended in an error, or a cancelled run
- **THEN** its `retryable` is true, and it is false for every code the caller must fix, a run with no usable device and a run at its cost limit included

#### Scenario: A loader message the runner does not know
- **WHEN** the test loader fails with a message the runner has no specific code for
- **THEN** the problem has the general code of the stage that failed, not an unstable or empty one

### Requirement: JSON output is one document
With `--json`, `apollo-run run`, `list`, `devices` and `doctor` SHALL write exactly one JSON document to stdout, also when the command fails, and nothing else to stdout. When the command cannot produce its own document it SHALL print the error document, the only document with an `error` key. The person-readable lines SHALL still go to stderr and the exit code SHALL be what it is without `--json`.

#### Scenario: The error document
- **WHEN** a command prints the error document
- **THEN** it has `schemaVersion` (1), `exitCode` and `error` with `code`, `message`, `hint` (a string or null) and `retryable`

#### Scenario: A usage error
- **WHEN** the user runs `apollo-run run --jsno --json`
- **THEN** stdout is the error document with code `usage_error`, a hint that names `apollo-run run --help` and `retryable` false, stderr has the two usage lines, and the command exits 2

#### Scenario: No workspace
- **WHEN** `apollo-run list --json` runs outside a workspace
- **THEN** stdout is the error document with code `workspace_not_found` and the command exits 2

#### Scenario: The devices cannot be listed
- **WHEN** `apollo-run devices --json` runs and the listing fails
- **THEN** stdout is the error document with code `device_listing_failed` and the command exits 3

#### Scenario: The checks cannot run
- **WHEN** `apollo-run doctor --json` runs and the checks themselves fail to run
- **THEN** stdout is the error document with code `doctor_failed` and the command exits 2

#### Scenario: An unexpected error
- **WHEN** a command run with `--json` hits an unexpected error
- **THEN** stdout is the error document with code `internal_error`, and stderr has what it has without `--json`

#### Scenario: A failing check is not an error document
- **WHEN** `apollo-run doctor --json` finds a failing check, or `apollo-run list --json` a file that does not compile
- **THEN** stdout is the command's own document (the report, the listing with its problems) and the exit code is the command's

#### Scenario: Help wins
- **WHEN** `--help` is given with `--json`
- **THEN** the help page is printed, as without `--json`

### Requirement: Errors in text
Without `--json`, an error of `run`, `list`, `devices` or `doctor` SHALL be written to stderr as `apollo-run <command>: <message>`, followed by its hint on a line of its own when it has one. The code SHALL NOT be printed, except with `--debug`, where a debug line gives each error's code, exit code and `retryable`. A warning SHALL be written as `warning: <message>`.

#### Scenario: A problem of a run
- **WHEN** `apollo-run run nope.yaml` names a test that does not exist
- **THEN** stderr has `apollo-run run: test not found: nope.yaml` and a hint that names `apollo-run list`, and no line starts with `problem (`

#### Scenario: No code in text
- **WHEN** a run ends with a problem and `--debug` was not given
- **THEN** no line of its output holds the problem's code

#### Scenario: The code with --debug
- **WHEN** the same run is made with `--debug`
- **THEN** a debug line names the code, its exit code and whether it is retryable

#### Scenario: A warning
- **WHEN** a device is set aside after its reset failed
- **THEN** stderr has one line that starts with `warning:`

### Requirement: Dry run
`apollo-run run --dry-run` SHALL resolve everything a run resolves before its first device request, through the same code, and print the plan. It SHALL lease no device, install nothing, call no model and write nothing, the artifacts directory included. Its exit code SHALL be 0 when a run could start, else the code that run would end with before its first test, with the same problems. With `--json` the plan SHALL be one JSON document.

#### Scenario: What the plan holds
- **WHEN** a dry run prints its plan
- **THEN** it has the workspace and env, the tests selected (after paths, `--suite`, the tag filters and `--last-failed`), the tests skipped with the reason, the model of each role, the limits in effect, the shards, the devices listed, and for each selected test whether a usable device is connected now

#### Scenario: The exit code of a run that could not start
- **WHEN** a dry run finds a configuration error, or no selected test has a usable device, or the devices cannot be listed
- **THEN** it exits 2 for the configuration error and 3 for the other two

#### Scenario: A valid selection
- **WHEN** `apollo-run run --dry-run --tag smoke` runs in a workspace with two smoke tests and a connected device
- **THEN** the plan lists the two tests, the env, the models and the limits, says a usable device is connected for each, and the command exits 0

#### Scenario: Nothing is written
- **WHEN** a dry run ends, with any exit code
- **THEN** no artifacts directory was created, no file in an existing one changed, no device was leased and no model was called

#### Scenario: The same problems as a run
- **WHEN** the same command is run with and without `--dry-run` on a path that names no test, a missing workspace, an env that does not exist, a models file that does not load or a platform with no usable device
- **THEN** both report the same problems, with the same codes and messages, and exit with the same code

#### Scenario: No device at all
- **WHEN** no device is connected and the selected tests run on any platform
- **THEN** the plan says so for each test and the command exits 3 with `no_usable_device`

#### Scenario: Some tests have a device
- **WHEN** an Android device is connected and the selection holds an Android test and an iOS-only test
- **THEN** the iOS test is listed as skipped with the reason, as a run would skip it, and the command exits 0

#### Scenario: Last failed
- **WHEN** `apollo-run run --dry-run --last-failed` runs after a run in which two tests failed
- **THEN** the plan lists those two tests and the previous summary is not changed

#### Scenario: Last failed with nothing to rerun
- **WHEN** `apollo-run run --dry-run --last-failed` runs after a run in which every test passed
- **THEN** the command says there is nothing to run and exits 0, as the run would, and with `--json` stdout is a plan with no tests, `ready` true and a `message` that says so

#### Scenario: A cancelled dry run
- **WHEN** the dry run is cancelled with Ctrl-C while it lists the devices
- **THEN** it exits 4 and its problems say it was cancelled

#### Scenario: Network capture
- **WHEN** `--dry-run --capture-network` is given and mitmdump is not installed
- **THEN** the command exits 2 with `network_capture_unavailable`, and mitmdump was not started

#### Scenario: Plan as JSON
- **WHEN** `apollo-run run --dry-run --json` runs
- **THEN** stdout is one JSON document with `schemaVersion` 1 and `dryRun: true` that validates against its published schema

### Requirement: Machine-readable output is documented
The docs SHALL have one page for the machine-readable output of the CLI: the result of `run --json`, the plan of `run --dry-run --json`, the error document, `list --json`, `devices --json`, `doctor --json` and `summary.json`, with where each schema is, the compatibility rule and the table of error codes. `apollo-run help json` SHALL give the same in short.

#### Scenario: The help topic
- **WHEN** the user runs `apollo-run help json`
- **THEN** the documents, where their schemas are and every error code with its exit code and whether it is retryable are printed

#### Scenario: The topic and the catalogue
- **WHEN** a code is added to the catalogue
- **THEN** a test fails until the help topic lists it

## MODIFIED Requirements

### Requirement: List and devices commands
`apollo-run list [paths...]` SHALL print the tests and suites `run` would select (with `--tag`, `--platform`, `--env` and `--json`) without running anything or reading a secret, and `apollo-run devices` SHALL print the devices the run's pool lists (with `--platform` and `--json`). The JSON of both SHALL carry `schemaVersion` as its first key, `1` for the current shape.

#### Scenario: A file that does not compile
- **WHEN** one test file has a YAML error
- **THEN** `apollo-run list` lists the other tests and that file with its error, and exits 2

#### Scenario: The version of the listing
- **WHEN** `apollo-run list --json` or `apollo-run devices --json` runs
- **THEN** the first key of the JSON it prints is `schemaVersion`, with value 1

### Requirement: Run help is complete
The help page for `run` SHALL be for `run` only: its usage line, every flag, four to eight examples, the public environment variables and the exit codes. It SHALL name `--json` and `--dry-run`, each with an example. The pages for `list`, `devices` and `doctor` SHALL name `--json`.

#### Scenario: Help for run
- **WHEN** the user runs `apollo-run run --help`
- **THEN** run's usage line, flags, examples, environment variables and exit codes are printed, and no other command's options

#### Scenario: The flags for a program
- **WHEN** the user reads `apollo-run run --help`
- **THEN** `--json` and `--dry-run` are among the options and each is in an example

### Requirement: Help topics
`apollo-run help <topic>` SHALL print the explanations that are not one command's options: `cache` (the replay cache), `install` (app install), `allow` (agent opt-ins), `reset` (device reset), `video`, `signals` (Ctrl-C and SIGTERM), `exit-codes`, `json` (machine-readable output and the error codes) and `environment`. A name that is neither a command nor a topic SHALL exit 2 with a line that names it and the closest command or topic when one is close.

#### Scenario: A topic
- **WHEN** the user runs `apollo-run help cache`
- **THEN** how the replay cache works and what each `--cache` mode does is printed, and the command exits 0

#### Scenario: A mistyped topic
- **WHEN** the user runs `apollo-run help cach`
- **THEN** stderr says there is no help for "cach" and asks whether "cache" was meant, and the command exits 2

### Requirement: One message prefix
Every message the CLI writes about itself (usage errors, the errors of a command, a run's problems, the notices on Ctrl-C, an unexpected error) SHALL start with `apollo-run` or `apollo-run <command>:`, and SHALL name commands as `apollo-run <command>`. A run's progress lines, its warnings, its next-step lines, the hint under an error and the debug lines are not such messages: a progress line starts with the test's position or `running`, a warning with `warning:`, a debug line with `debug:`.

#### Scenario: The first Ctrl-C
- **WHEN** the user presses Ctrl-C during a run
- **THEN** stderr says `apollo-run: cancelling the run (stopping the devices, writing reports); press Ctrl-C again to exit now`

#### Scenario: A debug line
- **WHEN** a command runs with `--debug`
- **THEN** each line it adds to stderr starts with `debug:` and the time since the command started

#### Scenario: A problem of a run
- **WHEN** a run ends with a problem
- **THEN** the problem's line on stderr starts with `apollo-run run:`

### Requirement: Fast start
`--version`, every help page, an unknown command or subcommand, and a flag that does not exist or is malformed SHALL be answered without loading the runner, the device drivers, the model clients or the MCP server: the entry loads node's own modules, the help pages, the argument parser and the CLI's own output helpers (the debug log, the run's progress output), and each command loads the rest after its flags are checked. `--debug` and `--json` SHALL NOT change that.

#### Scenario: Version with nothing else installed
- **WHEN** the CLI's own modules are copied to a directory where no other package can be resolved and `--version` is run there
- **THEN** the version is printed and the command exits 0

#### Scenario: A mistyped flag for run
- **WHEN** the user runs `apollo-run run --platfrom ios`
- **THEN** the error is printed without the runner being loaded

#### Scenario: A mistyped flag with --debug
- **WHEN** the user runs `apollo-run --debug doctor --jsno` where no other package can be resolved
- **THEN** the usage error is printed, after the debug line that names the command, and the command exits 2

#### Scenario: A mistyped flag with --json
- **WHEN** the user runs `apollo-run run --platfrom ios --json` where no other package can be resolved
- **THEN** stdout is the error document with code `usage_error`, and the command exits 2

### Requirement: Unexpected errors
An unexpected error (a bug, not a usage error) SHALL print its message, then one line that says how to get its stack trace and where to report it, and exit 2. With `--debug` or `APOLLO_DEBUG` it SHALL print the stack trace and those of its causes instead of that hint. With `--json` on a command that has it, stdout SHALL also get the error document, with code `internal_error`.

#### Scenario: Without debug
- **WHEN** a command fails with an unexpected error
- **THEN** stderr has `apollo-run: unexpected error: <message>`, a line that says to run it again with `--debug` for the stack trace, and the issues link, and no stack frame

#### Scenario: With debug
- **WHEN** the same command is run with `--debug`
- **THEN** stderr has the error's stack trace

#### Scenario: With --json
- **WHEN** `apollo-run run --json` fails with an unexpected error
- **THEN** stdout is the error document with code `internal_error`, and stderr is what it is without `--json`
