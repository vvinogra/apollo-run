## ADDED Requirements

### Requirement: A return to a screen is told
A screen is listed once, so a check's planner and the verifier SHALL be told of each listed screen the app came back to after others, a last return to the current screen aside. When the screen changed again after the first such return, each listed screen's heading SHALL also say when it was on, counted from the oldest.

#### Scenario: An error that came back
- **WHEN** a wait sees an error, the app goes back to the screen the action ended on and the error shows again
- **THEN** both prompts say that the error was on after that screen was last

## MODIFIED Requirements

### Requirement: Waited screens are given in the order seen
A check's planner and the verifier SHALL be given the screen after a check's own first wait after the listed screens seen before it and ahead of those seen since. A screen seen again keeps its first place, but one the check's own first wait shows again is given at that later place.

#### Scenario: An error the app got past
- **WHEN** the step before a check saw an error while waiting and the check's own first wait then sees the success
- **THEN** both prompts give the error before the success

#### Scenario: Back to where the action ended
- **WHEN** an action ends on a screen, a wait sees an error, then that screen again and then another one
- **THEN** both prompts say the app came back to the screen the action ended on

### Requirement: A first-wait list is left out only when the prompt holds it
The element list of the screen after a check's own first wait SHALL be left out only when the prompt holds that same list. Of the current screen the planner's prompt holds the interactive elements only, so the elements with text of a first-wait screen still on display SHALL be listed too, unless none is missing. That list takes only room the prompt has left.

#### Scenario: Text that is no interactive element
- **WHEN** a check's own first wait ends on a screen that lists what the current screen does, a text among it
- **THEN** the planner is still given that text in a list

#### Scenario: A message that stays
- **WHEN** a check waits, after an action, an assert or an earlier step's wait, and its first wait ends on a message that is no control and stays on screen
- **THEN** the planner is given the message in a list
