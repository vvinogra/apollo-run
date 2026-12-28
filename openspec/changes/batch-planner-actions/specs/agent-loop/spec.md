## ADDED Requirements

### Requirement: Batched actions
With `batch_actions` above 1 (models config, or `APOLLO_BATCH_ACTIONS`), a planner turn MAY give up to that many actions, and the loop SHALL perform them in order with no planner turn in between, each counting against the step's action budget as usual. With `batch_actions` 1 (the default) nothing SHALL change.

#### Scenario: A form filled in one turn
- **WHEN** `batch_actions` is 3 and the planner gives typing into two fields of the current screen and a tap on Save, each with its index
- **THEN** the three actions run with no planner or grounder call in between, and the next planner turn sees one history line for each

### Requirement: A batch stops when the screen is not as planned
The loop SHALL perform a later action of a batch only when the action before it went through and, unless it was a tap, changed the screen, the app under test is in front, and each of its targets, named by an element index of the planning turn, is still on screen as that turn showed it and above the keyboard. Otherwise it SHALL drop the rest, count none of it, tell the planner on its next turn, and plan again.

#### Scenario: The screen changed under the batch
- **WHEN** a later action's element is no longer on screen as the planning turn showed it
- **THEN** that action and the rest are not performed, a `batch-dropped` event says why, and the planner gets a turn

### Requirement: The policy covers the whole batch
The action policy SHALL be checked on every action of a batch before any of them runs.

#### Scenario: A policy violation in a batch
- **WHEN** any action of a batch is one the policy refuses
- **THEN** no action of the turn is performed and the step ends as for a single refused action
