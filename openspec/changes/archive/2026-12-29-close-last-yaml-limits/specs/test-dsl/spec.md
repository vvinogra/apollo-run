## MODIFIED Requirements

### Requirement: A run platform's refused steps are warned about
When `list` or a run, dry or not, has a run platform, it SHALL warn about each step, `teardown` included, that runs on a platform that refuses it, naming the platform and the reason. A run without one SHALL warn the same way, once, when a test has its devices. The warning SHALL change neither which tests load or run nor the exit code.

#### Scenario: Cross-platform test listed for iOS
- **WHEN** a test that can run on both platforms has `device: { network: offline }` and is listed with `--platform ios`
- **THEN** the test is listed, and a warning says that step fails on iOS

#### Scenario: No run platform
- **WHEN** the same test is listed without `--platform`
- **THEN** there is no such warning

#### Scenario: A run without a run platform
- **WHEN** the same test runs without `--platform` or `--device` and gets an iOS device
- **THEN** stderr says once that the step fails on iOS
