## MODIFIED Requirements

### Requirement: Invalidation
Editing a step SHALL invalidate that step's cache entry and the entries after it, whatever its kind: the text of a plain-language step, an `assert:`, a `remember` or a `device:` step. An image a `device:` step names SHALL count by the path the test writes, so that two checkouts of a test share entries.

#### Scenario: Edited step 3
- **WHEN** step 3 changes
- **THEN** steps 1-2 replay and 3 onward run live

#### Scenario: New app build or screen
- **WHEN** the app version, platform or screen size differs from the recorded run
- **THEN** no cached entry matches and every step runs live

#### Scenario: Edited device step
- **WHEN** `device: { network: offline }` is changed to `online`
- **THEN** the steps after it run live
