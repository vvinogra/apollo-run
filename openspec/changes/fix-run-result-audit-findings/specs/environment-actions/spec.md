## MODIFIED Requirements

### Requirement: Deterministic device steps
A `device:` step SHALL run without a model call and SHALL accept exactly one action key. Schema errors SHALL name the file and line.

#### Scenario: Two keys in one step
- **WHEN** a step is `{ device: { biometric: match, network: offline } }`
- **THEN** loading the test fails with an error naming the step

#### Scenario: Saved code used later
- **WHEN** a step `{ device: { otp: { totp: login_seed, save_as: code } } }` is followed by a step that types `${secrets.code}`
- **THEN** the code is typed on the device, and events, logs and the report show `${secrets.code}` instead of it

#### Scenario: Saved code used before it is saved
- **WHEN** a step uses `${secrets.code}` before the step that saves `code`
- **THEN** loading the test fails with an unknown-secret error naming that step

#### Scenario: Device steps and the replay cache
- **WHEN** a `device:` step of a recorded test is changed, added or removed
- **THEN** the steps before it replay and the steps after it run live
