## MODIFIED Requirements

### Requirement: Expected state is judged after the steps
The text entries of `expected_state` SHALL be judged after every step of `steps` has run: in `pro` together with the last step when that is a plain-language step, else (and always in `flash`) by a check-only step after the steps, which only looks and runs also when the steps used every action of the test. The `assert:` entries SHALL run after that.

#### Scenario: A device step at the end
- **WHEN** `steps` ends with `device: { network: offline }` and `expected_state` says the offline banner is shown
- **THEN** the banner is judged after the network was turned off

#### Scenario: No actions left for the check
- **WHEN** the model asks for an action other than a wait during the check
- **THEN** the action is not performed and the test does not pass

#### Scenario: Waiting with no actions left
- **WHEN** the steps used every action of the test and the check waits for the screen
- **THEN** it waits, the wait is not counted, and the check is judged; at most five waits are made, and asking for a sixth fails the test

## ADDED Requirements

### Requirement: The check is shown what the last action produced
When the check-only step follows a plain-language step whose last action (a wait included) changed the screen, it SHALL also be shown the screens before and after that action, if they say more than the current one. A short-lived message the action produced SHALL count, though gone since, only when it was not on the screen before the action and nothing on the current screen contradicts it.

#### Scenario: A toast from the last step
- **WHEN** the last step's last action shows a toast that is gone when the check looks, and `expected_state` asks for it
- **THEN** the check is shown the screen with the toast

#### Scenario: Another kind of step comes last
- **WHEN** `steps` ends with a `device:`, `assert:` or `remember:` step
- **THEN** the check is shown only the current screen
