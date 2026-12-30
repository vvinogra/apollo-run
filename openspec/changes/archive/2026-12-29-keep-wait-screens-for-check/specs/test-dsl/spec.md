## MODIFIED Requirements

### Requirement: The check is shown what the last action produced
When the check-only step follows a plain-language step, it SHALL also be shown the screens before and after that step's last action other than a wait, and those seen while waiting since, if they say more than the current one. A short-lived message SHALL count, though gone since, only when it was on a screen from after that action, was not on the screen before it, and nothing on the current screen contradicts it.

#### Scenario: A toast from the last step
- **WHEN** the last step's last action shows a toast that is gone when the check looks, and `expected_state` asks for it
- **THEN** the check is shown the screen with the toast

#### Scenario: A toast gone during the last step's wait
- **WHEN** the last step taps, a toast is on screen, and it is gone after the step's own wait
- **THEN** the check is shown the screen with the toast as one from after the tap

#### Scenario: A toast an earlier step showed
- **WHEN** a toast was already on the screen before the last step's last action
- **THEN** it is shown to the check only as there before that action

#### Scenario: Another kind of step comes last
- **WHEN** `steps` ends with a `device:`, `assert:` or `remember:` step
- **THEN** the check is not shown the screens of an earlier step's action
