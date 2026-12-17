## ADDED Requirements

### Requirement: Planner reads long editable text
The planner's element list SHALL show an editable field's text up to 4,000 characters with its line breaks, and never more than a third of the list's character budget; other text MAY be cut shorter. Line breaks SHALL NOT start a new line of the list.

#### Scenario: Long note
- **WHEN** the screen shows an editor holding a 3,000-character note
- **THEN** the planner's element list holds the whole note, line breaks included

#### Scenario: Trimmed list
- **WHEN** the context budget trims the list to 3,000 characters
- **THEN** the editor's text is cut to 1,000 characters, ending with an ellipsis
