## MODIFIED Requirements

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
