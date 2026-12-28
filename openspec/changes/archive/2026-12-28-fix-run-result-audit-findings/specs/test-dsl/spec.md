## ADDED Requirements

### Requirement: Each device is given its own platform's app
Every step on a leased device SHALL use the app id of that device's platform (`app.<platform>`, or the id read from `app_file.<platform>`), whether or not the run names a platform. The id of the other platform SHALL NOT be used; a step that needs an id the platform does not have SHALL fail and name the env file key.

#### Scenario: Push with both ids and no --platform
- **WHEN** the env file sets `app.android` and `app.ios`, and a `device: push` step runs on an iOS device without `--platform`
- **THEN** the notification goes to `app.ios`

#### Scenario: No id for the platform
- **WHEN** only `app.android` is set and a `device: push` step runs on an iOS device
- **THEN** the step fails saying to set `app.ios`, and nothing is sent

### Requirement: Expected state is judged after the steps
The text entries of `expected_state` SHALL be judged after every step of `steps` has run: together with the last step when that is a plain-language step, else by a check-only step after the steps, which runs also when the steps used every action of the test, then judging without acting. The `assert:` entries SHALL run after that.

#### Scenario: A device step at the end
- **WHEN** `steps` ends with `device: { network: offline }` and `expected_state` says the offline banner is shown
- **THEN** the banner is judged after the network was turned off

#### Scenario: No actions left for the check
- **WHEN** the steps used every action of the test and the model asks for an action other than a wait during the check
- **THEN** the action is not performed and the test ends as error with reason budget and scope actions

#### Scenario: Waiting with no actions left
- **WHEN** the steps used every action of the test and the check waits for the screen
- **THEN** it waits, the wait is not counted, and the check is judged
