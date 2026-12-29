## ADDED Requirements

### Requirement: The reports hold what a run's platform refuses
A step a run warns about because its platform refuses it SHALL be a `load_warning` of a test that has it in `summary.json`, `junit.xml` and `summary.md`, once a run, whether the platform is the one of `--platform` or `--device` or that of the leased device.

#### Scenario: A run without --platform
- **WHEN** a test that can run on both platforms turns Wi-Fi off and is leased an iOS device
- **THEN** the warnings of the run's reports name the test and the refused step

#### Scenario: A run with --platform
- **WHEN** the same test runs with `--platform ios`
- **THEN** the reports hold the same warning
