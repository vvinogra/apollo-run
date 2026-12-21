## MODIFIED Requirements

### Requirement: Trace inspection
`inspect_trace` SHALL return, for one attempt of one test of a run (default: the attempt the summary's result comes from, as the report viewer picks it, else the last), the test verdict and its source, each step's status, verdict source, actions, cache use, cost, time and failure reason, and for one step (default: the first that did not pass) its recorded screen and screenshot. It SHALL read only files inside the run's directory and SHALL cap its output.

#### Scenario: Agent inspects a failed test
- **WHEN** the agent calls inspect_trace for a failed test without a step
- **THEN** it gets every step's verdict source and failure reason, and the first step that did not pass with the screen's elements and its screenshot path

#### Scenario: Retried test
- **WHEN** the agent calls inspect_trace for a retried test without an attempt
- **THEN** the attempt the summary's result comes from is shown (the last, unless a retry ended in an error and the failed attempt before it was kept), and passing attempt 1 shows the first

#### Scenario: Run still running
- **WHEN** the agent calls inspect_trace while the run is running
- **THEN** it gets the trace so far, marked running, and a last line still being written is ignored

#### Scenario: CLI run in progress
- **WHEN** the agent calls inspect_trace with runId `cli` while a newer `apollo-run run` rewrites a test's events.jsonl and the older summary.json is still there
- **THEN** the summary is ignored for that test, only the newer attempts are shown, and the run is marked unfinished

#### Scenario: Path outside the run
- **WHEN** a run or test id holds `..`, or a file of the run is a symlink out of its directory
- **THEN** the call is a tool error and nothing outside the run's directory is read

#### Scenario: Screenshot inline
- **WHEN** the agent asks for the screenshot and it is at most 1.5 MiB
- **THEN** it is sent as an image; a larger one is given by path only

#### Scenario: CLI run with a running summary
- **WHEN** the agent calls inspect_trace with runId `cli` while `apollo-run run` is still writing a summary.json that says `running`
- **THEN** a finished test shows its verdict, a test the summary lists as not finished shows `running` with its trace so far, the run is marked running, and the result does not point to get_run

#### Scenario: CLI run that never finished
- **WHEN** summary.json says `running` and nothing in the run has changed for 10 minutes
- **THEN** the run and its not-finished tests are marked unfinished and the result says the run never finished
