## ADDED Requirements

### Requirement: Planner reads long editable text
The planner's element list, and the verifier's lists of the screen it judges, SHALL show an editable field's text up to 4,000 characters with its line breaks, never more than a third of the list's character budget, and cut shorter rather than left out when the rest of the budget is smaller. Line breaks SHALL NOT start a new line of the list.

#### Scenario: Long note
- **WHEN** the screen shows an editor holding a 3,000-character note
- **THEN** the planner's element list holds the whole note, line breaks included

#### Scenario: Trimmed list
- **WHEN** the context budget trims the list to 3,000 characters
- **THEN** the editor's text is cut to 1,000 characters, ending with an ellipsis
