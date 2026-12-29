## ADDED Requirements

### Requirement: A handled signal kills no command
When the application has its own listener for SIGINT, SIGTERM or SIGHUP, the process runner SHALL NOT kill commands on that signal. With no such listener it SHALL kill every command under way and let the process die of the signal. Commands still running when the process exits SHALL be killed.

#### Scenario: Cleanup after a signal
- **WHEN** a signal arrives while a command runs, and the application's handler runs a command to put a setting back
- **THEN** that command runs to its end

#### Scenario: A second signal
- **WHEN** SIGHUP arrives again while a cleanup command runs
- **THEN** that command runs to its end

#### Scenario: No listener
- **WHEN** a signal arrives that the application does not handle
- **THEN** the commands are killed and the process dies of the signal
