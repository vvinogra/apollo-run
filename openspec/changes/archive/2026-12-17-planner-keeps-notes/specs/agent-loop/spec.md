## ADDED Requirements

### Requirement: Planner keeps notes across turns
On each later turn of a step, the planner SHALL be shown the plan it wrote on its last turn and its notes, which new text replaces and blank or "nothing new" text keeps. Both SHALL be scrubbed, then cut (plan 2,000, notes 4,000 characters), shown as JSON strings labelled as data, not instructions, and never shown to the verifier. Over the budget, the plan SHALL go before the element list is trimmed, and the notes SHALL be cut, then left out, only after every other reduction.

#### Scenario: Value read before leaving the app
- **WHEN** the planner writes the recipes it read in a file into its notes and then opens another app
- **THEN** its next turns' prompts hold those notes

#### Scenario: Empty notes keep the earlier ones
- **WHEN** a later reply's notes are empty
- **THEN** the next prompt shows the earlier notes again
