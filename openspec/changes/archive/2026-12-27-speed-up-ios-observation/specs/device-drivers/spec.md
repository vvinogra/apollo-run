## ADDED Requirements

### Requirement: iOS observation cost
The iOS driver SHALL settle on the device (`observe_when_stable`), SHALL look the foreground app up once per observation, and SHALL query SpringBoard for alerts, sheets and popovers in one query, fetching them only when one is shown.

#### Scenario: No system overlay
- **WHEN** an app screen is observed and SpringBoard shows no alert, sheet or popover
- **THEN** the observation makes one SpringBoard query and no alert, sheet or popover lookups

#### Scenario: Permission alert
- **WHEN** SpringBoard shows a permission alert
- **THEN** the alert is in the hierarchy as before
