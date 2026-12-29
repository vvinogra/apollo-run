## ADDED Requirements

### Requirement: An exiting server leaves no driver process running
However `apollo-run mcp serve` comes to exit (its shutdown done or out of time, a second signal, a closed connection, a crash), each process a driver runs for it (runner, port forward, screen recorder, log stream) that is still running SHALL get SIGKILL first. The exit SHALL NOT wait for this. No process the server did not start SHALL be signalled.

#### Scenario: A second signal
- **WHEN** a recording is on and the server gets a signal twice
- **THEN** the recorder is killed before the server exits
