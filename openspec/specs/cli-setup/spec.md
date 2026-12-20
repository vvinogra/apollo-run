# cli-setup Specification

## Purpose

CLI setup gets a new machine and project from install to a first run: `apollo-run init` starts a workspace with an env file and a smoke test, and `apollo-run doctor` checks the machine and says how to fix each problem. It also covers how the CLI explains itself: its help pages, its usage errors and how fast it starts.

## Requirements

### Requirement: Doctor command
`apollo-run doctor` SHALL run the same readiness checks as the MCP server's `diagnose` tool and print each check with its status (ok, warn, fail, skip), what it found and, for a warning or failure, its fix. It SHALL change nothing on the machine or a device and SHALL name environment variables, never their values.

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
`apollo-run list [paths...]` SHALL print the tests and suites `run` would select (with `--tag`, `--platform`, `--env` and `--json`) without running anything or reading a secret, and `apollo-run devices` SHALL print the devices the run's pool lists (with `--platform` and `--json`).

#### Scenario: A file that does not compile
- **WHEN** one test file has a YAML error
- **THEN** `apollo-run list` lists the other tests and that file with its error, and exits 2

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
The help page for `run` SHALL be for `run` only: its usage line, every flag, four to six examples, the public environment variables and the exit codes. The pages for `list`, `devices` and `doctor` SHALL name `--json`.

#### Scenario: Help for run
- **WHEN** the user runs `apollo-run run --help`
- **THEN** run's usage line, flags, examples, environment variables and exit codes are printed, and no other command's options

### Requirement: Help topics
`apollo-run help <topic>` SHALL print the explanations that are not one command's options: `cache` (the replay cache), `install` (app install), `allow` (agent opt-ins), `reset` (device reset), `video`, `signals` (Ctrl-C and SIGTERM), `exit-codes` and `environment`. A name that is neither a command nor a topic SHALL exit 2 with a line that names it and the closest command or topic when one is close.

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
Every message the CLI writes about itself (usage errors, the notices on Ctrl-C, an unexpected error) SHALL start with `apollo-run` or `apollo-run <command>:`, and SHALL name commands as `apollo-run <command>`.

#### Scenario: The first Ctrl-C
- **WHEN** the user presses Ctrl-C during a run
- **THEN** stderr says `apollo-run: cancelling the run (stopping the devices, writing reports); press Ctrl-C again to exit now`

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
`--version`, every help page, an unknown command or subcommand, and a flag that does not exist or is malformed SHALL be answered without loading the runner, the device drivers, the model clients or the MCP server: the entry loads node's own modules, the help pages and the argument parser, and each command loads the rest after its flags are checked.

#### Scenario: Version with nothing else installed
- **WHEN** the CLI's own modules are copied to a directory where no other package can be resolved and `--version` is run there
- **THEN** the version is printed and the command exits 0

#### Scenario: A mistyped flag for run
- **WHEN** the user runs `apollo-run run --platfrom ios`
- **THEN** the error is printed without the runner being loaded
