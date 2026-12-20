## ADDED Requirements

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
An unexpected error (a bug, not a usage error) SHALL print its message, then one line that says how to get its stack trace and where to report it, and exit 2. With `--debug` or `APOLLO_DEBUG` it SHALL print the stack trace and those of its causes instead of that hint.

#### Scenario: Without debug
- **WHEN** a command fails with an unexpected error
- **THEN** stderr has `apollo-run: unexpected error: <message>`, a line that says to run it again with `--debug` for the stack trace, and the issues link, and no stack frame

#### Scenario: With debug
- **WHEN** the same command is run with `--debug`
- **THEN** stderr has the error's stack trace

## MODIFIED Requirements

### Requirement: Fast start
`--version`, every help page, an unknown command or subcommand, and a flag that does not exist or is malformed SHALL be answered without loading the runner, the device drivers, the model clients or the MCP server: the entry loads node's own modules, the help pages, the argument parser and the CLI's own output helpers (the debug log, the run's progress output), and each command loads the rest after its flags are checked. `--debug` SHALL NOT change that.

#### Scenario: Version with nothing else installed
- **WHEN** the CLI's own modules are copied to a directory where no other package can be resolved and `--version` is run there
- **THEN** the version is printed and the command exits 0

#### Scenario: A mistyped flag for run
- **WHEN** the user runs `apollo-run run --platfrom ios`
- **THEN** the error is printed without the runner being loaded

#### Scenario: A mistyped flag with --debug
- **WHEN** the user runs `apollo-run --debug doctor --jsno` where no other package can be resolved
- **THEN** the usage error is printed, after the debug line that names the command, and the command exits 2

### Requirement: One message prefix
Every message the CLI writes about itself (usage errors, the notices on Ctrl-C, an unexpected error) SHALL start with `apollo-run` or `apollo-run <command>:`, and SHALL name commands as `apollo-run <command>`. A run's progress lines and the debug lines are not such messages: a progress line starts with the test's position or `running`, a debug line with `debug:`.

#### Scenario: The first Ctrl-C
- **WHEN** the user presses Ctrl-C during a run
- **THEN** stderr says `apollo-run: cancelling the run (stopping the devices, writing reports); press Ctrl-C again to exit now`

#### Scenario: A debug line
- **WHEN** a command runs with `--debug`
- **THEN** each line it adds to stderr starts with `debug:` and the time since the command started
