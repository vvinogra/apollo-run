## ADDED Requirements

### Requirement: The last action step heals only after the expected state was checked
When `expected_state` has text, the last action step of `steps` SHALL heal only if the expected-state check and the `expected_state` assertions pass, also when the check is a step of its own after it.

#### Scenario: A wrong action caught by the check-only step
- **WHEN** `steps` ends with an `assert:` or `device:` step, the last action step misses, runs live and does the wrong thing, and the check fails
- **THEN** nothing is healed, the old entry stays and the next run runs that step live again

#### Scenario: The check-only step acts
- **WHEN** the check-only step performs an action other than a wait and passes
- **THEN** the last action step is neither healed nor recorded

#### Scenario: A failing check after replayed steps
- **WHEN** steps were replayed from the cache and the check-only step fails
- **THEN** its message says so and suggests `--cache update`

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
