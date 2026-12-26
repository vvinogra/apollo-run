## ADDED Requirements

### Requirement: Steps that use step memory run live
A step that kept a value for later steps, and a step that was given one, SHALL NOT be stored in the replay cache, and a passing run SHALL drop an entry it had. A step that was given one SHALL NOT be looked up, and SHALL be counted and reported as a miss. A replay makes no model call: it would keep nothing and could not use what was kept. What the check after a cache hit keeps SHALL NOT drop the entry that was replayed.

#### Scenario: Second run of a test that remembers a value
- **WHEN** a test passed once, its second step having kept a value
- **THEN** the next run replays the first step and runs the second and every later one with the model

#### Scenario: The value changes between runs
- **WHEN** the screen shows another value on the next run
- **THEN** later steps are told the new value, and nothing of the old one is typed or compared
