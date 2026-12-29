## ADDED Requirements

### Requirement: A cancel ends the command an operation waits on
A driver operation SHALL end the `adb` or `simctl` command it waits on when the operation is cancelled. Cleanups, restores and a command whose output alone names what it created SHALL run to their end, within their time limits. Clearing the log before a capture, which cannot be cancelled, SHALL give up after 15 seconds.

#### Scenario: A cancelled start
- **WHEN** a run is cancelled while a driver start waits on a command
- **THEN** the command ends at once
