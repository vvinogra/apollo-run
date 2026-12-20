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
