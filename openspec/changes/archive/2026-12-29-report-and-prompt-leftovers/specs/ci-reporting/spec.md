## MODIFIED Requirements

### Requirement: summary.md lists the run's warnings
`summary.md` SHALL list under Warnings each problem of the run that is marked as a warning, with its test, as `summary.json` and `junit.xml` do. It SHALL show at most 50 and count the rest. Over 50, it SHALL list each distinct message once before any is listed again.

#### Scenario: A test that loads with a warning
- **WHEN** a run's test loads with a warning and passes
- **THEN** `summary.md`, and so the CI step summary, names the test and the warning

#### Scenario: A warning that many tests share
- **WHEN** 60 tests have the same warning and the run has one more
- **THEN** `summary.md` shows both, and counts what it leaves out
