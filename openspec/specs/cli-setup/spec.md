# cli-setup Specification

## Purpose

CLI setup gets a new machine and project from install to a first run: `apollo-run init` starts a workspace with an env file and a smoke test, and `apollo-run doctor` checks the machine and says how to fix each problem. It also covers how the CLI explains itself: its help pages, its usage errors and how fast it starts; and how a program drives it: one JSON document with `--json`, the dry run of `run`, and an error code, a hint and a retry flag for every error.

## Requirements

### Requirement: Doctor command
`apollo-run doctor` SHALL run the same readiness checks as the MCP server's `diagnose_setup` tool and print each check with its status (ok, warn, fail, skip), what it found and, for a warning or failure, its fix. It SHALL change nothing on the machine or a device and SHALL name environment variables, never their values.

#### Scenario: A required tool is missing
- **WHEN** adb is not installed and the user runs `apollo-run doctor --platform android`
- **THEN** the adb check is printed as FAIL with how to install it

### Requirement: Doctor exit codes and options
`apollo-run doctor` SHALL exit 0 when no check failed, 1 when a check failed and 2 on a usage error. `--platform android|ios` SHALL limit the checks to that platform and the common ones; `--json` SHALL print the report as JSON.

#### Scenario: Only optional problems
- **WHEN** every check passes except optional ones such as scrcpy
- **THEN** those are printed as warnings with their fixes, and the command exits 0

#### Scenario: A check failed
- **WHEN** any check has the status fail
- **THEN** the command exits 1

### Requirement: Init command
`apollo-run init` SHALL start a workspace in the current directory by writing an env file (`dev.yaml`, with the app ids given by `--android` and `--ios`, else the ids found in the project, else a placeholder id) and a smoke test into the workspace's env and tests folders, following the `paths:` of an `apollo.config.yaml` already there.

#### Scenario: Fresh project
- **WHEN** the user runs `apollo-run init --android com.acme.shop` in a directory with no workspace
- **THEN** `.apollo/env/dev.yaml` and `.apollo/tests/smoke/app-opens.yaml` are created, the test compiles against the env, and the next steps are printed

### Requirement: Init never overwrites
`apollo-run init` SHALL never overwrite an existing file and SHALL report each file as created or kept. With `--model <provider/model>` it SHALL write the user-level models config with that default model only when that file does not exist.

#### Scenario: Run again after editing
- **WHEN** the user edited the env file and runs `apollo-run init` again
- **THEN** the edited file is kept unchanged and reported as kept

### Requirement: Init refuses unsafe targets
`apollo-run init` SHALL exit 2 without writing anything for the home directory, a directory inside another workspace, or malformed flags.

#### Scenario: Inside another workspace
- **WHEN** the current directory is below a directory holding `.apollo/`
- **THEN** nothing is written and the command exits 2, naming that workspace

### Requirement: Init finds the app ids
Without `--android` or `--ios`, `apollo-run init` SHALL read the Android `applicationId` of the app module's Gradle file and the iOS bundle id of the Xcode project's app target, in native, Flutter and React Native layouts. Test targets, extensions and unresolved build variables SHALL be left out. With several candidates it SHALL ask which one on a terminal, else use the first and list the others.

#### Scenario: Flutter project
- **WHEN** the user runs `apollo-run init` in a Flutter project with `android/app/build.gradle.kts` and `ios/Runner.xcodeproj`
- **THEN** the env file names the Gradle `applicationId` and the Runner target's bundle id, not the RunnerTests one

#### Scenario: Flavors
- **WHEN** the app module declares flavors `dev` (suffix `.dev`) and `prod`
- **THEN** init offers both ids and writes the one picked

### Requirement: List and devices commands
`apollo-run list [paths...]` SHALL print the tests and suites `run` would select (with `--suite`, `--tag`, `--exclude-tag`, `--platform`, `--env` and `--json`) without running anything or reading a secret, and `apollo-run devices` SHALL print the devices the run's pool lists (with `--platform` and `--json`). The JSON of both SHALL carry `schemaVersion` as its first key, `1` for the current shape.

#### Scenario: A file that does not compile
- **WHEN** one test file has a YAML error
- **THEN** `apollo-run list` lists the other tests and that file with its error, and exits 2

#### Scenario: The version of the listing
- **WHEN** `apollo-run list --json` or `apollo-run devices --json` runs
- **THEN** the first key of the JSON it prints is `schemaVersion`, with value 1

### Requirement: Driver install needs no opt-in
apollo-run SHALL install its own on-device driver when it first uses a device, with no environment variable or flag to allow it, and only after the driver's SHA-256 matches the pinned value.

#### Scenario: First run on a new emulator
- **WHEN** a run leases an emulator that has no apollo driver
- **THEN** the driver is installed after its checksum matches, and `doctor` has no consent check

### Requirement: Short top-level help
`apollo-run --help`, `apollo-run -h` and `apollo-run help` SHALL print a short page to stdout and exit 0: one line that says what apollo-run is, the commands, two or three examples, how to get a command's help, the help topics, the public environment variables, a docs link and an issues link. It SHALL NOT list the options of `run` or any other command. `apollo-run` with no arguments SHALL print the same page to stderr and exit 2.

#### Scenario: No arguments
- **WHEN** the user runs `apollo-run` with no arguments
- **THEN** the short help is printed to stderr, nothing to stdout, and the command exits 2

### Requirement: Per-command help
Every command (`init`, `doctor`, `run`, `list`, `devices`, `report`, `mcp`) and every `mcp` subcommand (`serve`, `install`, `uninstall`) SHALL have its own help page with its usage line, its options and an Examples section. `apollo-run <command> --help`, `-h` or `--help` anywhere after the command, and `apollo-run help <command>` (also `apollo-run help mcp <subcommand>`) SHALL print that page to stdout and exit 0, whatever other arguments are there.

#### Scenario: Help wins over other arguments
- **WHEN** the user runs `apollo-run doctor --bogus --help`
- **THEN** doctor's help page is printed and the command exits 0

#### Scenario: Help for a subcommand
- **WHEN** the user runs `apollo-run help mcp install`
- **THEN** the page for `mcp install` is printed, with its options, examples and config files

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

### Requirement: Usage errors are one line
A command, subcommand or flag that does not exist, a flag whose value is missing or that takes none, an unexpected argument and a flag value that is not valid SHALL exit 2 with one line on stderr that starts with `apollo-run` (and the command, when one was named) and quotes what the user typed, followed by one line that names the `--help` to run. The usage text and the argument parser's own message SHALL NOT be printed.

#### Scenario: Nothing close
- **WHEN** the user runs `apollo-run doctor --bogus`
- **THEN** stderr is `apollo-run doctor: unknown option "--bogus"` and `Run "apollo-run doctor --help" for usage.`, and the command exits 2

#### Scenario: A flag without its value
- **WHEN** the user runs `apollo-run run --env`
- **THEN** stderr says `apollo-run run: --env needs a value` and the command exits 2

### Requirement: Usage errors suggest the closest name
When a command, subcommand or flag that does not exist is within a small edit distance of a real one, or is the start of only one, the error line SHALL ask whether that one was meant. With nothing close it SHALL suggest nothing.

#### Scenario: A mistyped command
- **WHEN** the user runs `apollo-run rnu`
- **THEN** stderr is `apollo-run: unknown command "rnu". Did you mean "run"?` and `Run "apollo-run --help" for the commands.`, and the command exits 2

#### Scenario: A mistyped flag
- **WHEN** the user runs `apollo-run run --platfrom ios`
- **THEN** stderr is `apollo-run run: unknown option "--platfrom". Did you mean "--platform"?` and `Run "apollo-run run --help" for usage.`, and the command exits 2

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

### Requirement: Version flags
`apollo-run --version`, `-V`, `-v` and `apollo-run version` SHALL print the version on one line and exit 0.

#### Scenario: Capital V
- **WHEN** the user runs `apollo-run -V`
- **THEN** the version is printed and the command exits 0

### Requirement: No-workspace error names init
When a command needs a workspace and none is found from the current directory, the error SHALL name the directory it looked from and tell the user to run `apollo-run init` in the project root.

#### Scenario: Listing outside a workspace
- **WHEN** the user runs `apollo-run list` in a directory with no `.apollo/` or `apollo.config.yaml` above it
- **THEN** the error says no apollo workspace was found from that directory and to run `apollo-run init` in the project root, and the command exits 2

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

### Requirement: Debug output of a run
`apollo-run run --debug`, and any run with `APOLLO_DEBUG` set to `1` or `true`, SHALL write diagnostic lines to stderr, each starting with `debug:` and the time since the command started: what was loaded and from where, the model of each role, devices and leases, each test's attempts, steps and model calls, each retry and each write of the reports. `--debug` SHALL win over `--quiet` for these lines. Without it no such line is written and no listener is attached for them.

#### Scenario: What was loaded
- **WHEN** `apollo-run run --debug` starts
- **THEN** stderr names the workspace root, the env file, the models config file and whether it is trusted, and the model of each role

#### Scenario: A step
- **WHEN** a step of a test runs
- **THEN** debug lines give the step, each action it took, its verdict, and whether the replay cache hit or missed

#### Scenario: A lease
- **WHEN** a test asks for a device and gets one
- **THEN** debug lines name the test, the device it leased and how long the lease took, and later its release

#### Scenario: A model call
- **WHEN** the planner is called during a step
- **THEN** a debug line gives the role, the model, the duration, the tokens in and out and the cost, and not the prompt or the reply

#### Scenario: Quiet and debug
- **WHEN** `apollo-run run --quiet --debug` runs
- **THEN** stderr has the debug lines and no progress line

#### Scenario: The variable
- **WHEN** `APOLLO_DEBUG=1 apollo-run run` runs
- **THEN** the debug lines are written as with `--debug`

### Requirement: Debug lines hold no secret
Every debug line of a run SHALL go through the run's scrubber and SHALL NOT hold a prompt, a model's reasoning, an observation, a screenshot or what a step types.

#### Scenario: A secret in the env
- **WHEN** the env file declares a secret and a test types it
- **THEN** no debug line holds the secret's value

#### Scenario: Lines written before the env is loaded
- **WHEN** a debug line is produced before the env file is loaded (the run's options, the workspace)
- **THEN** it is written once the env is loaded, scrubbed with its secrets like every later line

#### Scenario: A typed value
- **WHEN** a step types text into a field
- **THEN** the debug line of that action gives the text's length, not the text

### Requirement: Debug flag on every command
Every command SHALL accept `--debug`, also before the command name, and SHALL honour `APOLLO_DEBUG`. `doctor`, `devices`, `list`, `init` and `mcp serve` SHALL log at least what they loaded and which external tools they started: `doctor` every host command it runs with how it ended, `devices` the commands of the listing, `list` and `init` the workspace and the files they read or write, `mcp serve` the workspace directory and the server start.

#### Scenario: Doctor
- **WHEN** `apollo-run doctor --debug` runs
- **THEN** stderr has a debug line for each host command the checks ran, with its exit code and time, and the report on stdout is what it is without the flag

#### Scenario: Before the command
- **WHEN** the user runs `apollo-run --debug list`
- **THEN** the listing is printed and the debug lines are on stderr

#### Scenario: JSON output stays JSON
- **WHEN** `apollo-run devices --json --debug` runs
- **THEN** stdout is the same JSON, and the debug lines are on stderr only

### Requirement: Debug flag is documented
The help page of every command SHALL document `--debug`, and `APOLLO_DEBUG` SHALL be in the Environment section of the help and in the docs' table of public variables.

#### Scenario: A command's help
- **WHEN** the user runs `apollo-run doctor --help`
- **THEN** the page lists `--debug` and names `APOLLO_DEBUG=1`

#### Scenario: The public variables
- **WHEN** the Environment section of the help and the docs' table of public variables are compared
- **THEN** both list `APOLLO_DEBUG`, and neither lists a variable the other does not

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

### Requirement: MCP tool groups flag
`apollo-run mcp serve` and `apollo-run mcp install` SHALL take `--tools <list>`: a comma-separated list of the tool groups `tests`, `device` and `debug`, or `all` (the default), repeatable. An unknown group, an empty list, or `debug` without `device` SHALL be a usage error (exit code 2) in the CLI's error style that lists the valid groups, before the server starts or anything is written. The help pages of both subcommands SHALL document the flag, name every group and show an example.

#### Scenario: Serve a selection
- **WHEN** the user runs `apollo-run mcp serve --tools tests`
- **THEN** the server on stdio lists exactly the two always-on tools and the tests group

#### Scenario: Repeated and combined
- **WHEN** the user passes `--tools tests --tools device`, or `--tools tests,device`
- **THEN** both name the same selection

#### Scenario: Unknown group
- **WHEN** the user runs `apollo-run mcp serve --tools devices`
- **THEN** the command prints `apollo-run mcp serve:` with the unknown group, the closest valid one and the list of groups, exits 2 and starts no server

#### Scenario: Help names the groups
- **WHEN** the user runs `apollo-run mcp serve --help` or `apollo-run mcp install --help`
- **THEN** the page documents `--tools` with every group and an example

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

### Requirement: Setup commands load only what they use
`apollo-run init` SHALL load the workspace code and the user config's path, not the runner, the device drivers or the model clients. `apollo-run mcp install` and `mcp uninstall` SHALL load the installer and the tool groups, which use only Node's own modules, not the MCP server, its SDK or the runner. `apollo-run mcp serve` SHALL load the server.

#### Scenario: init
- **WHEN** `apollo-run init` runs in a new project
- **THEN** it loads the CLI, the workspace code (with yaml and zod) and the module that names the user config's path, and no other module of the runner

#### Scenario: mcp install
- **WHEN** `apollo-run mcp install --client claude-code --tools tests --dry-run` runs
- **THEN** it loads the CLI, the installer and the tool groups, and no third-party package

#### Scenario: mcp uninstall
- **WHEN** `apollo-run mcp uninstall --client cursor --dry-run` runs
- **THEN** it loads the CLI and the installer, and no third-party package

#### Scenario: mcp serve
- **WHEN** `apollo-run mcp serve` starts
- **THEN** it loads the MCP server and its SDK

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
- **WHEN** a suite file, a flow no test uses and an env file other than the one listed are broken, each in a folder of its own kind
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

### Requirement: Dry run checks the app build
When the run would install an app (no `--no-install`), a dry run SHALL read the `app_file` of each platform a selected test could lease. It SHALL exit 3 with `app_file_invalid` when one is missing, is not an app build, or holds another app id than `app.<platform>`.

#### Scenario: A missing build
- **WHEN** `app_file.android` names a file that does not exist and an Android device is connected
- **THEN** the dry run exits 3 with `app_file_invalid`

#### Scenario: No install
- **WHEN** the same command also has `--no-install`
- **THEN** the build is not read and the dry run exits 0

### Requirement: Dry run checks the artifacts directory
A dry run SHALL exit 3 with `reports_write_failed` when the artifacts directory cannot be made or written, and SHALL still write nothing.

#### Scenario: Artifacts path is a file
- **WHEN** `--artifacts` names an existing file
- **THEN** the dry run exits 3 with `reports_write_failed`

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

### Requirement: Doctor checks that mitmdump starts
When mitmdump is installed in a usable version, `doctor` SHALL start and stop it as a capture does, with a private temporary certificate directory it removes, and SHALL report a warning naming the reason when it does not start.

#### Scenario: Installed but cannot start
- **WHEN** `mitmdump --version` answers but mitmdump does not become ready
- **THEN** the mitmdump check is a warning that says it did not start and why

### Requirement: A listing accepts shared folders
`apollo-run list` SHALL NOT report a file as a broken flow, env or suite file only because its folder also holds another kind of file: the workspace root, or a folder configured for two of tests, flows, env and suites. In such a folder it SHALL NOT check env files on their own, and SHALL check flow files on their own only where "A listing reads a shared folder by what a file can only be" says so.

#### Scenario: Flows with the tests
- **WHEN** `paths.flows` and `paths.tests` are one folder, or `paths.flows` is the workspace root, and `apollo-run list` runs without a selection
- **THEN** no test or unrelated YAML file is reported as a broken flow, and the exit code is 0 as for `run`

#### Scenario: A broken suite in a shared folder
- **WHEN** a file with a `tests:` key in a shared suites folder does not load as a suite
- **THEN** it is reported once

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

#### Scenario: A broken flow that only its text tells apart
- **WHEN** a flow in a shared folder does not parse, and starts with a byte order mark or writes its key as `"steps":`
- **THEN** `apollo-run list` reports it

### Requirement: A dry run that is not ready says so
A dry run whose problems keep the run from starting SHALL NOT say its tests would run: a list of them is headed by the number selected. When the only error is the one `--fail-on-no-device` adds, the run does start, and the text SHALL say what would run and the exit code it would end with.

#### Scenario: No device
- **WHEN** `apollo-run run --dry-run --platform android` finds no usable device
- **THEN** the list of tests is headed by the number selected

### Requirement: Doctor and an adb server on another computer
When the adb server counts as on another computer, the Android device check of `doctor` SHALL call no device ready: it SHALL say that Android tests cannot drive the devices and why, as a problem that keeps Android from running. For a server that counts as on another computer, no fix of `doctor` SHALL advise restarting it.

#### Scenario: A server named on another computer
- **WHEN** `ANDROID_ADB_SERVER_ADDRESS` is `10.0.0.2` and it lists a device
- **THEN** the check names the computer and the device, says it cannot be driven, and calls none ready

#### Scenario: A server on a socket file
- **WHEN** `ADB_SERVER_SOCKET` is `localfilesystem:/tmp/adb.sock` and it lists a device
- **THEN** the device is ready

#### Scenario: A server on another computer that does not answer
- **WHEN** `ANDROID_ADB_SERVER_ADDRESS` names another computer and listing its devices fails
- **THEN** the check names the computer and its fix does not advise `adb kill-server`

### Requirement: Doctor and an adb server port that is not a number
When `ANDROID_ADB_SERVER_PORT` is not a port number, `doctor` SHALL still make its report, with a failed `adb` check that names the variable and its value.

#### Scenario: A bad port
- **WHEN** `ANDROID_ADB_SERVER_PORT` is `abc`
- **THEN** the report holds every other check and the `adb` check fails, naming the variable and `abc`

### Requirement: A closed terminal stops a run
SIGHUP SHALL do to `apollo-run run` what the first Ctrl-C does: cancel the run, release the devices and write the reports. A further SIGHUP SHALL change nothing. A write that fails because of the hang-up, to the terminal or to a pipe that lost its reader, SHALL NOT end the run.

#### Scenario: SIGHUP
- **WHEN** the run gets SIGHUP while a test is running
- **THEN** its drivers' processes are stopped, the devices are released and the run exits 4

#### Scenario: SIGHUP twice
- **WHEN** a closing terminal sends SIGHUP twice
- **THEN** the run does not exit 130

#### Scenario: The terminal is gone
- **WHEN** after SIGHUP a write to stderr or stdout fails with EIO or EPIPE
- **THEN** the run goes on

### Requirement: Listings and an adb server on another computer
`apollo-run devices` SHALL show an Android device that a run would lease or wait for as `needs_action`, with why, when its adb server counts as on another, named computer, and `run --dry-run` SHALL count it as not usable. A run SHALL still lease it, since the server's name may reach this computer.

#### Scenario: Devices
- **WHEN** `ANDROID_ADB_SERVER_ADDRESS` names another computer and `apollo-run devices` runs
- **THEN** its devices are `needs_action`, with a reason naming the computer

#### Scenario: A dry run with no other device
- **WHEN** the same server holds the only devices and `run --dry-run` runs
- **THEN** no test has a usable device, the reason names the computer and says what to do, and the exit code is 3

### Requirement: A lost pipe does not cut a stop short
When the reader of `apollo-run run`'s stdout or stderr is gone, the run SHALL NOT end abruptly. With no signal stopping it, it SHALL be cancelled as by a first Ctrl-C: devices released, reports written, exit 4. A signal that comes after SHALL count as the first. A reader that goes once the run is over SHALL change nothing.

#### Scenario: Ctrl-C with piped output
- **WHEN** Ctrl-C reaches `apollo-run run 2>&1 | tee log`, ending `tee` too
- **THEN** the drivers' processes are stopped and the run exits 4

#### Scenario: The reader goes without a signal
- **WHEN** `head -1` leaves while `apollo-run run | head -1` is still writing
- **THEN** the devices are released, the reports written and the run exits 4

#### Scenario: The reader goes at the end
- **WHEN** only the last write of a finished run fails
- **THEN** the exit code is the run's own

### Requirement: Listings and doctor with a tunneled adb server
When a local adb server is found to be tunneled, `apollo-run devices` SHALL show an Android device that a run would lease or wait for as `needs_action`, with why, `run --dry-run` SHALL count it as not usable, and the Android device check of `doctor` SHALL fail, saying to run apollo-run where the server runs.

#### Scenario: Devices
- **WHEN** the adb server lists a forward while nothing listens on its port here
- **THEN** `apollo-run devices` shows its devices as `needs_action`, naming a tunnel

#### Scenario: A dry run with no other device
- **WHEN** such a server holds the only devices and `run --dry-run` runs
- **THEN** no test has a usable device and the exit code is 3

#### Scenario: Doctor
- **WHEN** `doctor` runs with such a server
- **THEN** its Android device check fails and calls none ready
