## MODIFIED Requirements

### Requirement: Two profiles
The agent SHALL support `flash` and `pro` profiles, selectable per run.

#### Scenario: Fast smoke run
- **WHEN** a run uses `--profile flash`
- **THEN** no separate verifier call is made per step

## ADDED Requirements

### Requirement: Only actions the device can do
The planner SHALL NOT be offered an action the step's device cannot do, whatever the run's opt-ins: the action SHALL be left out of the action catalog and the reply schema, and the policy lines of the prompt SHALL NOT say it is allowed.

#### Scenario: iOS simulator
- **WHEN** a step runs on an iOS simulator with device settings allowed
- **THEN** `set_network` is not in the planner's actions, and `biometric` and `set_permissions` are

#### Scenario: Real iOS device
- **WHEN** a step runs on a real iOS device
- **THEN** `set_network`, `biometric` and `set_permissions` are not in the planner's actions

#### Scenario: Physical Android device
- **WHEN** a step runs on a physical Android device
- **THEN** `biometric` is not in the planner's actions and `set_network` is
