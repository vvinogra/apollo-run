## MODIFIED Requirements

### Requirement: Expected state is judged after the steps
The text entries of `expected_state` SHALL be judged after every step of `steps` has run: in `pro` together with the last step when that is a plain-language step, else (and always in `flash`) by a check-only step after the steps, which only looks and runs also when the steps used every action of the test. The `assert:` entries SHALL run after that.

#### Scenario: A device step at the end
- **WHEN** `steps` ends with `device: { network: offline }` and `expected_state` says the offline banner is shown
- **THEN** the banner is judged after the network was turned off

#### Scenario: No actions left for the check
- **WHEN** the model asks for an action other than a wait during the check
- **THEN** the action is not performed and the test fails

#### Scenario: Waiting with no actions left
- **WHEN** the steps used every action of the test and the check waits for the screen
- **THEN** it waits, the wait is not counted, and the check is judged; at most five waits are made, and asking for a sixth fails the test
