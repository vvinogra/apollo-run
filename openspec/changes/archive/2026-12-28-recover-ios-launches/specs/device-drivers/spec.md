## ADDED Requirements

### Requirement: A failed iOS launch is recovered and explained
The iOS driver SHALL stop the app and replace the runner when a launch does not return in time, and SHALL say that the app is not installed when a launch failed for that, except for Apple's own apps on a real iPhone. An `act_on_device` call that launches an app SHALL be given longer than the launch's own limit, so that the recovery runs.

#### Scenario: An app that hangs as it starts
- **WHEN** the agent launches an app whose main thread never returns from starting
- **THEN** the action fails, and the next one is served

#### Scenario: An app that is not installed
- **WHEN** the agent launches a bundle id that is not installed
- **THEN** the action fails and says it is not installed

### Requirement: A restarted iOS runner keeps what its session set
A runner that replaces another of the same driver SHALL keep the locale it was told, and what the appearance and orientation were before the first change.

#### Scenario: A restart between a change and its restore
- **WHEN** the runner is replaced after it set the appearance or orientation
- **THEN** putting it back gives the value from before the change
