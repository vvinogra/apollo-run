## ADDED Requirements

### Requirement: Test timeout
A test SHALL be aborted when it exceeds `timeout_s`, and its artifacts SHALL still be written.

#### Scenario: Slow test
- **WHEN** a test runs past its timeout
- **THEN** it is marked error with reason timeout and has a report

### Requirement: Cost limit
A test SHALL stop when its spend reaches `max_cost_usd`, and a run SHALL stop starting new tests at the run limit.

#### Scenario: Expensive test
- **WHEN** spend hits the limit
- **THEN** the test stops with reason budget

### Requirement: Action limits
Each step SHALL be limited to a per-step number of device actions, and a test SHALL be limited to a running total of device actions across its steps, set by `max_actions` in the test file. Each step SHALL get the smaller of the per-step limit and what the test has left. When the test's total runs out, the test SHALL end as error with reason budget and scope actions.

#### Scenario: Per-step limit
- **WHEN** a step uses up its own per-step action limit while the test still has actions left
- **THEN** the step fails and the test fails

#### Scenario: Per-test total runs out
- **WHEN** a test with `max_actions: 30` has used 30 actions and a step still needs to act
- **THEN** the test stops with reason budget and scope actions

### Requirement: Teardown budget
Teardown SHALL run after the test's steps whatever the outcome, and SHALL NOT change the test's verdict. After a timeout or cost stop, teardown SHALL run under its own time limit and its own dollar cap, charged apart from the test's spend. After a run cancel, teardown SHALL be skipped. Teardown's actions, time and spend SHALL be reported apart from the test's own.

#### Scenario: Teardown after a cost stop
- **WHEN** a test stops at its cost limit and has teardown steps
- **THEN** teardown runs with its own capped budget and its spend is reported separately

#### Scenario: Run cancelled
- **WHEN** the run is cancelled while a test with teardown steps is running
- **THEN** the test ends as error with reason cancelled and its teardown is skipped

### Requirement: Spend against budget report
The runner SHALL report each test's time, cost and actions used against their limits (used, limit, fraction, and whether the limit was reached), its stop reason and scope, per-step cost, actions and duration, and cost per model role. Teardown spend SHALL be listed separately. The report SHALL contain no free text other than test ids and reason codes.

#### Scenario: Test stopped at its cost limit
- **WHEN** a test with `max_cost_usd: 1` stops after spending $1.00 and 31 of 200 actions
- **THEN** the summary line shows `$1.00 / $1.00 (100%)`, `31/200 actions` and `STOPPED: budget (test)`

### Requirement: Run spend report
The runner SHALL report the run's total spend against the run limit, the number of tests not started because of the run limit, and the top spenders. The plain-text summary SHALL be deterministic for a given report.

#### Scenario: Run limit reached
- **WHEN** the run reaches its cost limit with two tests not yet started
- **THEN** the run report shows the run spend against its limit and two tests not started because of the run limit
