## ADDED Requirements

### Requirement: Later steps know the earlier ones
Each action step, teardown included, SHALL be shown what the action and device steps of the attempt that ran before it were told to do, failed ones marked, and what their planners kept for later. The planner SHALL get both, and in `pro` the verifier too. A step that never started SHALL NOT be listed. Each attempt SHALL start with none.

#### Scenario: Value compared later
- **WHEN** one step is asked to remember a time shown on screen and a later step to verify an answer quotes it
- **THEN** the later step's prompts hold the kept time

#### Scenario: Teardown after a failure
- **WHEN** a step fails after an earlier one kept the name of the item it added
- **THEN** the teardown step is told both steps, the second marked failed, and the kept name

#### Scenario: Retry
- **WHEN** an attempt fails and the test is retried
- **THEN** the first step of the new attempt is told nothing of earlier steps

### Requirement: Steps keep values for later ones
A planner reply's `keep` SHALL add to what its step keeps, blanks and "nothing new" or "nothing to keep" text adding nothing, and a repeated text becoming the latest one. Only that SHALL reach later steps: a step's notes and plan SHALL NOT.

#### Scenario: Scratch notes stay in their step
- **WHEN** a step writes notes and keeps nothing
- **THEN** later steps are shown none of them

### Requirement: Earlier steps are bounded data
What a step is told of earlier ones SHALL be scrubbed, then cut: 6,000 characters of steps, the oldest lines first, and 4,000 of kept values, the longest first. Kept values SHALL be shown as JSON strings labelled as data. Over the prompt budget, the steps' text SHALL go before the current step's notes are cut, and the kept values after them.

#### Scenario: A short value among long ones
- **WHEN** an early step kept a time and later steps kept more than 4,000 characters
- **THEN** the time is still shown whole

## MODIFIED Requirements

### Requirement: Planner keeps notes across turns
On each later turn of a step, the planner SHALL be shown its last plan and its notes, which new text replaces and blank or "nothing new" text keeps. Both SHALL be scrubbed, cut (plan 2,000, notes 4,000 characters), shown as JSON strings labelled as data, and never shown to that step's verifier. Over the budget, the plan SHALL go before the element list is trimmed, and the notes after every other reduction but the cut of earlier steps' kept values.

#### Scenario: Value read before leaving the app
- **WHEN** the planner writes the recipes it read in a file into its notes and then opens another app
- **THEN** its next turns' prompts hold those notes

#### Scenario: Empty notes keep the earlier ones
- **WHEN** a later reply's notes are empty
- **THEN** the next prompt shows the earlier notes again
