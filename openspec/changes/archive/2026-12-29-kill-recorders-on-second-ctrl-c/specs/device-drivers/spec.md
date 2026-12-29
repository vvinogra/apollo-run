## MODIFIED Requirements

### Requirement: A second Ctrl-C leaves no runner running
After a second Ctrl-C during `apollo-run run`, a runner or port-forward process the run started that does not exit on SIGTERM SHALL get SIGKILL within 300 ms. Before the run exits, each process a driver runs (runner, port forward, screen recorder, log stream) that is still running SHALL get SIGKILL, also where the cleanup has not reached it. The exit SHALL NOT wait for this. No process the run did not start SHALL be signalled.

#### Scenario: The runner ignores SIGTERM
- **WHEN** the runner does not exit on SIGTERM and the user presses Ctrl-C twice
- **THEN** it is killed within 300 ms of SIGTERM, not at the end of its usual grace

#### Scenario: The cleanup has not reached the runner
- **WHEN** the second Ctrl-C ends the run while the cleanup still waits for something before the runner
- **THEN** the runner is killed before the process exits

#### Scenario: A recording is still on
- **WHEN** the second Ctrl-C ends the run while a screen recorder or a log stream still runs
- **THEN** it is killed before the process exits
