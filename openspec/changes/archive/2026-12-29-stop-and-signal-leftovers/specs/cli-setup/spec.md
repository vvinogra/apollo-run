## MODIFIED Requirements

### Requirement: A lost pipe does not cut a stop short
When the reader of `apollo-run run`'s stdout or stderr is gone, the run SHALL NOT end abruptly. With no signal stopping it, it SHALL be cancelled as by a first Ctrl-C: devices released, reports written, exit 4. A signal that comes after SHALL count as the first. A reader that goes once the run is over SHALL change nothing.

#### Scenario: Ctrl-C with piped output
- **WHEN** Ctrl-C reaches `apollo-run run 2>&1 | tee log`, ending `tee` too
- **THEN** the drivers' processes are stopped and the run exits 4

#### Scenario: The reader goes without a signal
- **WHEN** `head -1` leaves while `apollo-run run | head -1` is still writing
- **THEN** the devices are released, the reports written and the run exits 4

#### Scenario: The reader goes at the end
- **WHEN** only the last write of a finished run fails
- **THEN** the exit code is the run's own
