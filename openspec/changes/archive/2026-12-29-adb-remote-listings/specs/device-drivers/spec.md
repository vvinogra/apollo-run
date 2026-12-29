## ADDED Requirements

### Requirement: An adb command that timed out says so
When an `adb` command does not finish within its time limit, the error SHALL say that it timed out and after how long.

#### Scenario: A server that does not answer
- **WHEN** listing the devices of an adb server that does not answer reaches its time limit
- **THEN** the error says `timed out after` and the number of seconds
