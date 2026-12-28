## ADDED Requirements

### Requirement: A written check is made again on replay
A step whose text asks to check, verify or wait to see something SHALL NOT pass on replay on its actions alone. When all of the check can be seen at the end of the step, the entry SHALL say so, and a replay SHALL ask the model to look at the screen after the replayed actions; that answer SHALL be the step's verdict. When part of the check could only be seen between two of the step's actions, the step SHALL NOT be stored and SHALL run live every time.

#### Scenario: A check inside an action step
- **WHEN** `Tap Next and check the count is 1` passed once, the app now shows 5, and the test runs again
- **THEN** the tap is replayed, the model looks at the screen, and the test fails

#### Scenario: A Verify step that only waited
- **WHEN** a `Verify ...` step passed after one wait and the test runs again
- **THEN** the screen is looked at by the model, and a wrong value fails the test

#### Scenario: A check between two actions
- **WHEN** a step checks a toast and then taps on
- **THEN** the step is not cached, and the next run runs it live

#### Scenario: A step that only acts
- **WHEN** a step asks for no check and `expected_state` is not judged with it
- **THEN** its replay makes no model call

### Requirement: The look at a replayed step
The look SHALL be shown the screens around the last replayed action, as the check after the last step is, and what it writes down SHALL NOT count as a value the step kept.

#### Scenario: A toast from a replayed action
- **WHEN** a replayed step shows a toast that is gone when the look is made
- **THEN** the look is shown the screen with the toast

#### Scenario: The look writes a value down
- **WHEN** the look at a replayed step answers with something to keep
- **THEN** the later steps still replay

## MODIFIED Requirements

### Requirement: The last action step heals only after the expected state was checked
When `expected_state` has text, the last action step of `steps` SHALL heal only if the expected-state check and the `expected_state` assertions pass, also when the check is a step of its own after it.

#### Scenario: A wrong action caught by the check-only step
- **WHEN** `steps` ends with an `assert:` or `device:` step, the last action step misses, runs live and does the wrong thing, and the check fails
- **THEN** nothing is healed, the old entry stays and the next run runs that step live again

#### Scenario: The check-only step acts
- **WHEN** the check-only step asks for an action other than a wait
- **THEN** nothing is done on the device, the test does not pass and nothing is healed

#### Scenario: A failing check after replayed steps
- **WHEN** steps were replayed from the cache and the check-only step fails
- **THEN** its message says so and suggests `--cache update`
