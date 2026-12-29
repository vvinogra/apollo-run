## ADDED Requirements

### Requirement: A terminal signal reaches only apollo-run
On macOS and Linux, the processes a driver keeps running (instrumentation, runner, recorders, log streams) SHALL NOT receive the signal a terminal sends to the job of `apollo-run`. They SHALL NOT outlive it when it exits, or when SIGINT, SIGTERM, SIGHUP or SIGQUIT ends it.

#### Scenario: Ctrl-C after a change of language
- **WHEN** a test changed the language and permissions and the user presses Ctrl-C in the terminal
- **THEN** the driver still runs and puts both back

#### Scenario: The host is killed by a signal nothing handles
- **WHEN** a stop signal ends the process that started a driver
- **THEN** what the driver kept running ends too

### Requirement: A driver that cannot change the device is replaced
An Android driver that lost its instrumentation or its UiAutomation connection SHALL be replaced before a restore that needs it, and SHALL NOT report a permission change it cannot read back as done. Rotation SHALL be restored again once the driver stopped, and SHALL be reported when it stays changed.

#### Scenario: The instrumentation exited mid-run
- **WHEN** `am instrument` ended during a run that changed the language
- **THEN** release starts another driver, which puts the language back

#### Scenario: Auto-rotate after a rotation
- **WHEN** a test rotated the device and passed
- **THEN** auto-rotate is as before after the driver stopped

### Requirement: A forced exit says what was not restored
An exit that does not wait for a device release SHALL print each restore that failed or did not finish, and that the driver on the device may still be running.

#### Scenario: A slow device and a second Ctrl-C
- **WHEN** a restore has not finished when the second signal's time runs out
- **THEN** `apollo-run run` and `mcp serve` print it before they exit
