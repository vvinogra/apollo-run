## ADDED Requirements

### Requirement: A restore that a stop signal ends is run again
A signal sent to the process group can still end a command in the moment it starts. A command that puts a setting back, cleans up or resets a device, and that SIGHUP, SIGINT or SIGTERM ends, SHALL be run again, at most twice. Other commands SHALL NOT be run again.

#### Scenario: SIGHUP as a restore starts
- **WHEN** SIGHUP reaches the process group as the command that puts a setting back starts
- **THEN** the command is run again and the setting is put back

#### Scenario: A time limit
- **WHEN** such a command is ended by its own time limit
- **THEN** it is not run again
