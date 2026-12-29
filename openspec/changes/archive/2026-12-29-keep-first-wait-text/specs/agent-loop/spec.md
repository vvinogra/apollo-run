## ADDED Requirements

### Requirement: A first-wait list is left out only when the prompt holds it
The element list of the screen after a check's own first wait SHALL be left out only when the prompt holds that same list. Of the current screen the planner's prompt holds the interactive elements only.

#### Scenario: Text that is no interactive element
- **WHEN** a check's own first wait ends on a screen that lists what the current screen does, a text among it
- **THEN** the planner is still given that text in a list

### Requirement: A check's planner is not sent the current image twice
When the screen the step before ended on (after its last action, or its first wait if it only waited) is drawn exactly as the current screen is, a check's planner SHALL be told so rather than be sent that screenshot again.

#### Scenario: Nothing was drawn since
- **WHEN** the screen the last action ended on is still the one on the device
- **THEN** the planner is sent its screenshot once, as the current screenshot
