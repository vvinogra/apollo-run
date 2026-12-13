## ADDED Requirements

### Requirement: Replay without LLM
A step with a valid cache entry SHALL replay its actions with no model call when every selector is found.

#### Scenario: Second run
- **WHEN** a test passed once and nothing changed
- **THEN** the second run makes no model calls for its steps

### Requirement: Self-heal
When a cached selector is missing, the agent SHALL run that step live and replace its cache entry only if the step passes.

#### Scenario: Button renamed
- **WHEN** a cached button text changed
- **THEN** only that step calls the model and the cache is updated

### Requirement: Invalidation
Editing a step's text SHALL invalidate that step's cache entry and the entries after it.

#### Scenario: Edited step 3
- **WHEN** step 3 changes
- **THEN** steps 1-2 replay and 3 onward run live
