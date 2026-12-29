## MODIFIED Requirements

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
