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
- **WHEN** a step asks for no check
- **THEN** its replay makes no model call
