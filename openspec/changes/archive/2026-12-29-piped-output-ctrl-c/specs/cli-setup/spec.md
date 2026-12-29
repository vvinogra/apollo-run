## ADDED Requirements

### Requirement: A lost pipe does not cut a stop short
When a signal stops `apollo-run run`, a write to stdout or stderr that fails because the pipe's reader is gone SHALL NOT end the run: the devices SHALL still be released and the reports written. Without such a signal the failure SHALL end the command as before.

#### Scenario: Ctrl-C with piped output
- **WHEN** Ctrl-C reaches `apollo-run run 2>&1 | tee log`, ending `tee` too
- **THEN** the drivers' processes are stopped and the run exits 4

#### Scenario: The reader goes without a signal
- **WHEN** a write fails with EPIPE and no signal stops the run
- **THEN** the command ends as before
