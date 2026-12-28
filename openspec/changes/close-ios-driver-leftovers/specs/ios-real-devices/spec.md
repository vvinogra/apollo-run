## ADDED Requirements

### Requirement: The runner is told the apps that may be in front
On a real device the driver SHALL tell the runner the app ids of the run's environment (or of an MCP device session), the ids it launched or installed, the apps `devicectl` lists and a short list of system apps, so that any of them in front is read as itself and not as the home screen.

#### Scenario: A deep link opens Safari
- **WHEN** a test's deep link brings Safari to the front on an iPhone
- **THEN** the screen read is Safari's

#### Scenario: A store install named by the environment
- **WHEN** the app under test is in no list `devicectl` returns, and the environment names its app id
- **THEN** the runner is told that id before the first step
