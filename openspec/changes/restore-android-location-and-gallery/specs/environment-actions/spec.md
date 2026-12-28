# Spec Delta

## ADDED Requirements

### Requirement: A push that cannot reach the app is announced
A `push` step without `android_action` that can run on Android SHALL be named in a warning when tests are listed and before a run, and a run in which only the shell posted it SHALL report a warning problem in its summary. Neither SHALL change a verdict or an exit code.

#### Scenario: Listing
- **WHEN** a test pushes without `android_action` and is not limited to iOS
- **THEN** `apollo-run list` and a dry run name the file and line in a warning

#### Scenario: Run on Android
- **WHEN** that test runs on Android and passes
- **THEN** the run exits 0 and its summary has a warning that the app never received the push
