## ADDED Requirements

### Requirement: Leaving the app under test
In a test run the agent SHALL be able to act outside the app under test, unless the test sets `stay_in_app: true`. With `stay_in_app`, while another app is in the foreground the only action allowed SHALL be launching the app under test, and the step SHALL NOT pass. When another app comes to the foreground the planner SHALL be told, and the remaining actions of its last turn SHALL NOT be performed.

#### Scenario: Permission dialog
- **WHEN** a step opens the camera and the system asks for permission in its own app
- **THEN** the agent taps Allow and the step goes on

#### Scenario: Check right after the step
- **WHEN** a step's own action brings a permission dialog up, and before the next agent step on that device an `assert:`, `remember:` or the check-only step follows that would not hold on this screen
- **THEN** the planner is told to answer the dialog before it ends the step, and is not told what the test checks

#### Scenario: Something else is about the dialog
- **WHEN** the next step on the device is an action step such as `Tap "Don't allow"`, or the checks before it hold with the dialog open
- **THEN** the planner is told only that another app is in front, and may leave the dialog open

#### Scenario: Alert on iOS
- **WHEN** an iOS system alert lies over the app, which the driver still reports as the foreground app
- **THEN** it counts as another app in front, for the planner's note, for `stay_in_app` and for a replay

#### Scenario: Test that stays in its app
- **WHEN** a test with `stay_in_app: true` has another app in the foreground and the planner taps in it
- **THEN** the tap is not performed and the step fails
