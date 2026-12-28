## MODIFIED Requirements

### Requirement: Stable screen wait
`waitForStable` SHALL wait until the screen stops changing or the cap is reached, and SHALL report which happened, how long it waited and how many frames it compared. With a driver that advertises `observe_when_stable` the wait SHALL run on the device in one call and its settled frame SHALL be the observation's screenshot; otherwise the host SHALL poll screenshots until two consecutive hashes match.

#### Scenario: Settled on the device
- **WHEN** the driver advertises `observe_when_stable` and the screen stops changing after an action
- **THEN** one driver call waits until the UI sent no accessibility event for 200 ms and two consecutive frames match, and returns that frame with the hierarchy

#### Scenario: Animation never stops
- **WHEN** the screen keeps changing
- **THEN** the wait returns at the cap with `stable: false`

#### Scenario: Blinking caret in a focused field
- **WHEN** the only change between frames is a text caret blinking, on a driver with `observe_when_stable`
- **THEN** the wait returns `stable: true` without waiting for the cap

#### Scenario: Driver without the RPC
- **WHEN** the driver does not advertise `observe_when_stable`, or answers it with UNIMPLEMENTED
- **THEN** the host polls screenshots as before and does not ask that driver again

## ADDED Requirements

### Requirement: Typing without shell processes
The Android driver SHALL type, paste and delete by injecting key events, and SHALL NOT start a shell `input` process for them.

#### Scenario: Typing an email address
- **WHEN** the agent types `qa@example.com` into a focused field
- **THEN** the driver injects the key events itself and no `input text` command runs
