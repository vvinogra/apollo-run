## ADDED Requirements

### Requirement: Later steps know the earlier ones
Each action step, teardown included, SHALL be shown the text of the action and device steps of the attempt that ran before it, failed ones marked, and the notes their planners ended with. The planner SHALL get both, and in `pro` the verifier too. Each attempt SHALL start with none.

#### Scenario: Value compared later
- **WHEN** one step is asked to remember a time shown on screen and a later step to verify an answer quotes it
- **THEN** the later step's prompts hold the note with that time

#### Scenario: Teardown after a failure
- **WHEN** a step fails after an earlier one added an item
- **THEN** the teardown step is told both steps, the second marked failed, and the first one's notes

#### Scenario: Retry
- **WHEN** an attempt fails and the test is retried
- **THEN** the first step of the new attempt is told no earlier steps and no notes

### Requirement: Earlier steps are bounded data
What a step is told of earlier ones SHALL be scrubbed, then cut: 6,000 characters of steps, the oldest lines first, and 4,000 of notes, the longest first. Notes SHALL be shown as JSON strings labelled as data. Over the prompt budget, the steps' text SHALL go before the current step's notes are cut, and the earlier notes after them.

#### Scenario: A short value among long notes
- **WHEN** an early step noted a time and later steps wrote more than 4,000 characters of notes
- **THEN** the time is still shown whole

## MODIFIED Requirements

### Requirement: Planner keeps notes across turns
On each later turn of a step, the planner SHALL be shown its last plan and its notes, which new text replaces and blank or "nothing new" text keeps. Both SHALL be scrubbed, cut (plan 2,000, notes 4,000 characters), shown as JSON strings labelled as data, and never shown to that step's verifier. Over the budget, the plan SHALL go before the element list is trimmed, and the notes only after every other reduction of the step.

#### Scenario: Value read before leaving the app
- **WHEN** the planner writes the recipes it read in a file into its notes and then opens another app
- **THEN** its next turns' prompts hold those notes

#### Scenario: Empty notes keep the earlier ones
- **WHEN** a later reply's notes are empty
- **THEN** the next prompt shows the earlier notes again
