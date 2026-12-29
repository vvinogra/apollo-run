## ADDED Requirements

### Requirement: A closed terminal stops a run
SIGHUP SHALL do to `apollo-run run` what the first Ctrl-C does: cancel the run, release the devices and write the reports. A further SIGHUP SHALL change nothing. A write that fails because the terminal hung up SHALL NOT end the run.

#### Scenario: SIGHUP
- **WHEN** the run gets SIGHUP while a test is running
- **THEN** its drivers' processes are stopped, the devices are released and the run exits 4

#### Scenario: SIGHUP twice
- **WHEN** a closing terminal sends SIGHUP twice
- **THEN** the run does not exit 130

#### Scenario: The terminal is gone
- **WHEN** a write to stderr or stdout fails with EIO
- **THEN** the run goes on
