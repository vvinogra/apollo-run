## MODIFIED Requirements

### Requirement: Live progress
While a run is in progress the report SHALL update without reload. A run with per-test events and no `summary.json` yet SHALL be listed as in progress, or as unfinished once none of its events has changed for 10 minutes. A `summary.json` that says `state: running` (what `apollo-run run` writes while its run goes) is not the run's result: the report SHALL treat such a run as one with no `summary.json` yet.

#### Scenario: Running test
- **WHEN** a step finishes
- **THEN** it appears within 2 seconds

#### Scenario: Run completes
- **WHEN** `summary.json` appears while the run is shown
- **THEN** the page shows the finished run and stops following it

#### Scenario: Killed run
- **WHEN** a run has no `summary.json` and none of its events has changed for 10 minutes
- **THEN** it is listed as unfinished and the page stops following it

#### Scenario: Unfinished run written to again
- **WHEN** a run shown as unfinished in a visible tab is written to again
- **THEN** the page follows it again within a minute

#### Scenario: A summary of a run still going
- **WHEN** a run's `summary.json` says `state: running` and its events are being written
- **THEN** the run is listed as in progress and followed, not shown as a finished run, and the page shows the finished run once the `summary.json` that says `state: done` replaces it

#### Scenario: A killed run that left its summary
- **WHEN** a run's `summary.json` says `state: running` and none of its events has changed for 10 minutes
- **THEN** it is listed as unfinished
