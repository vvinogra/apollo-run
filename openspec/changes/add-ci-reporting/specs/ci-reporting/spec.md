## ADDED Requirements

### Requirement: Exit codes
The CLI SHALL exit 1 if any test failed and 2 on config or infrastructure errors.

#### Scenario: One failure
- **WHEN** one of ten tests fails
- **THEN** exit code is 1

### Requirement: JUnit
Each run SHALL write JUnit XML with one testcase per test (and per params row), including failure reason and artifact paths.

#### Scenario: CI upload
- **WHEN** the run ends
- **THEN** `artifacts/junit.xml` exists and parses

### Requirement: Flaky tagging
A test that fails then passes on retry SHALL be reported as flaky, and `--strict` SHALL treat flaky as failed.

#### Scenario: Retry pass
- **WHEN** first attempt fails, second passes
- **THEN** report says flaky and exit code is 0

### Requirement: Sharding
`--shards N` SHALL split tests across N leased devices and merge results into one report.

#### Scenario: Two emulators
- **WHEN** two devices are free
- **THEN** tests run in parallel and one JUnit file is written
