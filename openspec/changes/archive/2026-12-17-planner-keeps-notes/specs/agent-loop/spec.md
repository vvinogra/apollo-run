## ADDED Requirements

### Requirement: Planner keeps notes across turns
On each later turn of a step, the planner SHALL be shown the plan it wrote on its last turn and its notes, which a new string replaces and null keeps. Both SHALL be scrubbed and cut (plan 2,000, notes 4,000 characters), labelled as data and not instructions, and never shown to the verifier. When the prompt is over the budget, the plan SHALL be left out and the notes cut only after every other reduction.

#### Scenario: Value read before leaving the app
- **WHEN** the planner writes the recipes it read in a file into its notes and then opens another app
- **THEN** its next turns' prompts hold those notes

#### Scenario: Null keeps the notes
- **WHEN** a later reply's notes is null
- **THEN** the next prompt shows the earlier notes again
