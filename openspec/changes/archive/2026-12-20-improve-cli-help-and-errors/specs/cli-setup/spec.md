## ADDED Requirements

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
