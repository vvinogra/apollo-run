# run-budgets Specification

## Purpose

Run budgets bound what a test run can cost: each test has a time limit, a dollar limit and device-action limits (per step and per test), and the run has a dollar limit: reaching it stops the tests still running (reason `budget`, scope `run`) and no new test starts. A test stopped by its budget ends as `error` with a reason (`timeout`, `budget` with scope `test`, `run` or `actions`, or `cancelled`) and still writes its artifacts; a test whose own verdict is `failed` keeps `failed` and also records the budget stop. Teardown runs under its own budget, and the runner reports each test's and the run's spend against its limits.

## Requirements

### Requirement: Test timeout
A test SHALL be aborted when it exceeds `timeout_s`, and its artifacts SHALL still be written.

#### Scenario: Slow test
- **WHEN** a test runs past its timeout
- **THEN** it is marked error with reason timeout and has a report

### Requirement: Cost limit
A test SHALL stop when its spend reaches `max_cost_usd`, and when the run's spend reaches its limit, tests already running SHALL stop with reason budget and scope run, and no new test SHALL start. The run's limit SHALL default to $20 and SHALL be set by the CLI flag `--max-run-cost-usd <usd>` (a positive decimal).

#### Scenario: Expensive test
- **WHEN** spend hits the limit
- **THEN** the test stops with reason budget

#### Scenario: Run limit from the CLI
- **WHEN** `apollo-run run --max-run-cost-usd 0.05` runs three tests and the second test's spend takes the run past $0.05
- **THEN** the second test stops with reason budget and scope run, the third is not started, and the run exits 4

#### Scenario: Run limit reached mid-test
- **WHEN** the run's spend reaches its limit while tests are still running
- **THEN** each running test stops with reason budget and scope run, and the remaining tests are not started

### Requirement: Action limits
Each step SHALL be limited to a per-step number of device actions, and a test SHALL be limited to a running total of device actions across its steps, set by `max_actions` in the test file. Each step SHALL get the smaller of the per-step limit and what the test has left. When the test's total runs out, the test SHALL end as error with reason budget and scope actions.

#### Scenario: Per-step limit
- **WHEN** a step uses up its own per-step action limit while the test still has actions left
- **THEN** the step fails and the test fails

#### Scenario: Per-test total runs out
- **WHEN** a test with `max_actions: 30` has used 30 actions and a step still needs to act
- **THEN** the test stops with reason budget and scope actions

#### Scenario: Per-step limit equals what the test has left
- **WHEN** a step's per-step limit equals the test's remaining actions and the step uses them all and still needs to act
- **THEN** the test's total has run out, so the test stops with reason budget and scope actions rather than failing the step

### Requirement: Teardown budget
Teardown SHALL run after the test's steps whatever the outcome, and SHALL NOT change the test's verdict. Teardown SHALL always run under its own time limit and its own dollar cap, charged apart from the test's spend, whether the test finished normally or was stopped. After a run cancel, teardown SHALL be skipped, and a run cancel that arrives while teardown is running SHALL stop it. Teardown's actions, time, spend and stop reason SHALL be reported apart from the test's own.

#### Scenario: Teardown after a cost stop
- **WHEN** a test stops at its cost limit and has teardown steps
- **THEN** teardown runs with its own capped budget and its spend is reported separately

#### Scenario: Run cancelled
- **WHEN** the run is cancelled while a test with teardown steps is running
- **THEN** the test ends as error with reason cancelled and its teardown is skipped

#### Scenario: Run cancelled during teardown
- **WHEN** the run is cancelled while a test's teardown is running, including after the test timed out
- **THEN** teardown stops and is reported with reason cancelled

#### Scenario: Teardown after a normal finish
- **WHEN** a test passes and its teardown spends more than the test had left of its cost limit
- **THEN** the test's spend and report exclude teardown, and the test is not reported as reaching its limit

### Requirement: Spend against budget report
The runner SHALL report each test's time, cost and actions used against their limits (used, limit, fraction, and whether the limit was reached), its stop reason and scope, per-step cost, actions and duration, and cost per model role. Teardown spend SHALL be listed separately. The report SHALL contain no free text other than test ids and reason codes.

#### Scenario: Test stopped at its cost limit
- **WHEN** a test with `max_cost_usd: 1` stops after spending $1.00 and 31 of 200 actions
- **THEN** the summary line shows `$1.00 / $1.00 (100%)`, `31/200 actions` and `STOPPED: budget (test)`

#### Scenario: Failed verdict with a budget stop
- **WHEN** a test's failed verdict stands while the run's cost limit also stopped it
- **THEN** the summary shows `FAILED (budget: run)` and the test is not counted as stopped by the run limit

### Requirement: Run spend report
The runner SHALL report the run's total spend against the run limit, the number of tests not started because of the run limit, and the top spenders. The plain-text summary SHALL be deterministic for a given report.

#### Scenario: Run limit reached
- **WHEN** the run reaches its cost limit with two tests not yet started
- **THEN** the run report shows the run spend against its limit and two tests not started because of the run limit

### Requirement: Per-step limit follows the test's max_actions
When the run's configuration sets no per-step action limit and a test with its own `max_actions` has a single agent step (setup included), that step's limit SHALL be the built-in limit raised to the test's action total (after caps) when that is larger. Tests with several agent steps SHALL keep the built-in limit for each. A per-step limit from the run's configuration SHALL be used as it is, and the run's caps SHALL clamp the result either way.

#### Scenario: One long step
- **WHEN** a one-step test sets `max_actions: 40`, the run sets no per-step limit, and the step needs 30 actions
- **THEN** the step may take all 30, since the built-in per-step limit of 25 is raised to the test's 40

#### Scenario: Several steps
- **WHEN** a test with `max_actions: 60` has two agent steps and the first never finishes
- **THEN** that step fails after the built-in 25 actions instead of using up the test's 60

#### Scenario: Run configuration sets the per-step limit
- **WHEN** a test sets `max_actions: 60` and the run's configuration sets a per-step limit of 10
- **THEN** each step of that test is limited to 10 actions

### Requirement: Typing after a tap counts with the tap
Against `max_actions` and the per-step limit, typing that directly follows a single tap in the same step SHALL count as part of that tap, so tapping a field and typing into it costs one action, live and on replay (a replay that misses after a cached tap hands the live loop a fresh count). A repeated tap SHALL count once per tap, and typing that follows anything else SHALL count as one action.

#### Scenario: Typing into a field
- **WHEN** the planner types into the Email field, which the agent taps and then types into
- **THEN** the step has used one action

#### Scenario: Repeated tap
- **WHEN** the planner taps a button three times in one action
- **THEN** the step has used three actions

### Requirement: A failed teardown step does not stop teardown
A teardown step that does not pass SHALL NOT stop the steps after it. Only teardown's own stop (a run cancel, its time or cost limit) or a step still running on the device SHALL.

#### Scenario: A failing first step
- **WHEN** the first of two teardown steps fails after a test passed
- **THEN** the second step still runs and the test stays passed

### Requirement: A failed teardown is reported
A teardown that did not pass, other than one only a cancel stopped or one that never ran, SHALL be a warning of the run that names the test and the failed steps, in the problems, `summary.json`, `junit.xml` and on stderr. The verdict and the exit code SHALL NOT change.

#### Scenario: In the reports
- **WHEN** a teardown step fails after a test passed
- **THEN** the exit code is 0, and `summary.json` and `junit.xml` hold a warning naming that step

### Requirement: A test may set its per-step action cap and teardown time
`max_actions_per_step` in a test SHALL replace the default cap of each of its steps, and `teardown_timeout_s` the default time of its teardown. Neither SHALL lift a cap of the run: a step still stops at what the test's action total has left, and the run's cap on a test's time also caps the teardown time a test asks for.

#### Scenario: Long step
- **WHEN** a test with two agent steps sets `max_actions_per_step: 40`
- **THEN** each step may take up to 40 actions, within the test's total

#### Scenario: Capped teardown
- **WHEN** a test sets `teardown_timeout_s: 600` and the run caps test time at 60 seconds
- **THEN** its teardown may take 60 seconds

### Requirement: A misspelled section of the user-level config is refused
The user-level config SHALL be refused when it has a top-level key apollo does not read beside `models:`, or a near miss of `limits` or `allow` without it, so that a typo never leaves a run on the default limits.

#### Scenario: limit instead of limits
- **WHEN** the user-level config has `models:` and `limit:`
- **THEN** the run does not start and names `limit` and the sections apollo reads

### Requirement: A test may set its teardown cost limit
`teardown_max_cost_usd` in a test SHALL replace the default dollar cap of its teardown, which is the test's own cost limit. It SHALL NOT lift a cap of the run: the run's cap on a test's cost also caps what a test asks for, and the run's cost limit still stops teardown.

#### Scenario: A teardown with little to spend
- **WHEN** a test sets `teardown_max_cost_usd: 0.05` and its teardown's model calls reach that
- **THEN** teardown stops at its cost limit and the test's verdict is unchanged

#### Scenario: Capped by the run
- **WHEN** a test sets `teardown_max_cost_usd: 5` and the run caps a test's cost at 1 dollar
- **THEN** its teardown may spend 1 dollar
