## ADDED Requirements

### Requirement: Steps that pass notes on run live
A step that ended with notes and has a later step or a teardown step after it SHALL NOT be stored in the replay cache, and a passing run SHALL drop an entry it had: a replay makes no model call and would write no notes for the later steps. A last step's notes SHALL NOT keep it from being stored.

#### Scenario: Second run of a test that remembers a value
- **WHEN** a test passed once, its first step having written notes
- **THEN** the next run runs that step with the model and replays the steps that wrote none
