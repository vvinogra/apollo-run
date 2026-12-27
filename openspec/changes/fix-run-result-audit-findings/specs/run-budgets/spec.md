## ADDED Requirements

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
