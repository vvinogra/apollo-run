## ADDED Requirements

### Requirement: Typing into a focused field
When the planner's `input_text` names a target that grounds to an element the hierarchy marks focused and editable, the agent SHALL type without tapping it first, so the action costs one device action. Any other target SHALL be tapped before typing, as before.

#### Scenario: Field already focused
- **WHEN** the planner types into the Name field, which the element list marks focused
- **THEN** only the typing reaches the device

#### Scenario: Field not focused
- **WHEN** the planner types into a field that is not focused, or that only a point locates
- **THEN** the field is tapped first, then the text is typed
