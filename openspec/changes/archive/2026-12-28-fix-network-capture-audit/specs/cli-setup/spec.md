# Spec Delta

## ADDED Requirements

### Requirement: Doctor checks that mitmdump starts
When mitmdump is installed in a usable version, `doctor` SHALL start and stop it as a capture does, with a private temporary certificate directory it removes, and SHALL report a warning naming the reason when it does not start.

#### Scenario: Installed but cannot start
- **WHEN** `mitmdump --version` answers but mitmdump does not become ready
- **THEN** the mitmdump check is a warning that says it did not start and why
