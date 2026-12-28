## ADDED Requirements

### Requirement: Replay outside the app under test
Unless the test sets `stay_in_app`, a replay SHALL perform cached actions while another app is in the foreground, but one aimed at a point only when it has a selector. A replay that ends outside the app under test SHALL be a miss.

#### Scenario: Permission dialog replayed
- **WHEN** a cached step tapped Allow on a permission dialog and the dialog is shown again
- **THEN** the tap is replayed with no model call

#### Scenario: App closed during a replay
- **WHEN** the app closes to the home screen on the last replayed action
- **THEN** the step is not a hit and the live agent judges it

### Requirement: Live run after a partial replay
When a replay stops after performing some actions, the live agent that finishes the step SHALL be told which actions were performed.

#### Scenario: Permission already granted
- **WHEN** a cached step tapped "Take photo" and Allow, and this time no dialog appears
- **THEN** nothing is tapped for Allow, and the live planner sees in its history that "Take photo" was tapped
