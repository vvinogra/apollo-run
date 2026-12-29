## ADDED Requirements

### Requirement: The previous screenshot is not sent twice
When the screenshot from before the last action is drawn exactly as another screenshot the planner is sent, it SHALL NOT be sent again: the other screenshot's heading SHALL say it is the previous screenshot too.

#### Scenario: An action that drew nothing
- **WHEN** the screen looks as it did before the last action
- **THEN** the planner is sent one screenshot, said to be both the current and the previous one

## MODIFIED Requirements

### Requirement: Waited screens are given in the order seen
A check's planner and the verifier SHALL be given the screen after a check's own first wait after the listed screens seen before it and ahead of those seen since. A screen seen again keeps its first place, but one the check's own first wait shows again is given at that later place. Of a listed screen seen again after one listed below it, both prompts SHALL say the app came back to it, unless it is the current screen.

#### Scenario: An error the app got past
- **WHEN** the step before a check saw an error while waiting and the check's own first wait then sees the success
- **THEN** both prompts give the error before the success

#### Scenario: Back to where the action ended
- **WHEN** an action ends on a screen, a wait sees an error, then that screen again and then another one
- **THEN** both prompts say the app came back to the screen the action ended on
