## MODIFIED Requirements

### Requirement: Init command
`apollo-run init` SHALL start a workspace in the current directory by writing an env file (`dev.yaml`, with the app ids given by `--android` and `--ios`, else the ids found in the project, else a placeholder id) and a smoke test into the workspace's env and tests folders, following the `paths:` of an `apollo.config.yaml` already there.

#### Scenario: Fresh project
- **WHEN** the user runs `apollo-run init --android com.acme.shop` in a directory with no workspace
- **THEN** `.apollo/env/dev.yaml` and `.apollo/tests/smoke/app-opens.yaml` are created, the test compiles against the env, and the next steps are printed

## ADDED Requirements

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
