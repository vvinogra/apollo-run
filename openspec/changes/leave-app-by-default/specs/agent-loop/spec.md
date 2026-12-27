## ADDED Requirements

### Requirement: Leaving the app under test
In a test run the agent SHALL be able to act outside the app under test, unless the test sets `stay_in_app: true`. With `stay_in_app`, while another app is in the foreground the only action allowed SHALL be launching the app under test, and the step SHALL NOT pass. When another app comes to the foreground the planner SHALL be told, and the remaining actions of its last turn SHALL NOT be performed.

#### Scenario: Permission dialog
- **WHEN** a step opens the camera and the system asks for permission in its own app
- **THEN** the agent taps Allow and the step goes on

#### Scenario: Test that stays in its app
- **WHEN** a test with `stay_in_app: true` has another app in the foreground and the planner taps in it
- **THEN** the tap is not performed and the step fails
