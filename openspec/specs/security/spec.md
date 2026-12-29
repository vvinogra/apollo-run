# security Specification

## Purpose

The security baseline keeps the runner from being turned against the machine it runs on: processes are spawned with argument arrays and never through a shell (a lint rule enforces it), device commands go through an allowlist, run ids and artifact paths cannot leave the artifacts root, and every local HTTP surface binds to loopback and requires a per-session token.

## Requirements

### Requirement: No shell interpolation
The code SHALL NOT call a shell with interpolated input; a lint rule SHALL fail the build on `shell: true` or `exec(` with a template.

#### Scenario: Package name with `;`
- **WHEN** an app id contains `; rm -rf /`
- **THEN** the call fails as an invalid argument and nothing runs

### Requirement: Path safety
Run ids and artifact paths SHALL be validated so no read or write leaves the artifacts root.

#### Scenario: Traversal
- **WHEN** a run id is `../../etc`
- **THEN** it is rejected

### Requirement: Local HTTP auth
The report and any API server SHALL bind to 127.0.0.1 and require a per-session token.

#### Scenario: No token
- **WHEN** a request has no token
- **THEN** it gets 401

### Requirement: A handled signal kills no command
When the application has its own listener for SIGINT, SIGTERM, SIGHUP or SIGQUIT, the process runner SHALL NOT kill commands on that signal. With no such listener it SHALL kill every command under way and let the process die of the signal. Commands still running when the process exits SHALL be killed.

#### Scenario: Cleanup after a signal
- **WHEN** a signal arrives while a command runs, and the application's handler runs a command to put a setting back
- **THEN** that command runs to its end

#### Scenario: A second signal
- **WHEN** SIGHUP arrives again while a cleanup command runs
- **THEN** that command runs to its end

#### Scenario: No listener
- **WHEN** a signal arrives that the application does not handle
- **THEN** the commands are killed and the process dies of the signal

### Requirement: A restore that a stop signal ends is run again
A signal sent to the process group can still end a command in the moment it starts. A command that puts a setting back, cleans up or resets a device, and that SIGHUP, SIGINT, SIGTERM or SIGQUIT ends, SHALL be run again, at most twice. Other commands SHALL NOT be run again.

#### Scenario: SIGHUP as a restore starts
- **WHEN** SIGHUP reaches the process group as the command that puts a setting back starts
- **THEN** the command is run again and the setting is put back

#### Scenario: A time limit
- **WHEN** such a command is ended by its own time limit
- **THEN** it is not run again
