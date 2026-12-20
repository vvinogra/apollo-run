# cli-setup Specification

## Purpose

CLI setup gets a new machine and project from install to a first run: `apollo-run init` starts a workspace with an env file and a smoke test, and `apollo-run doctor` checks the machine and says how to fix each problem.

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
`apollo-run init` SHALL start a workspace in the current directory by writing an env file (`dev.yaml`, with the app ids given by `--android` and `--ios`, else a placeholder id) and a smoke test into the workspace's env and tests folders, following the `paths:` of an `apollo.config.yaml` already there.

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
