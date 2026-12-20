## ADDED Requirements

### Requirement: Speed preset
The models config SHALL accept `speed: default | fast`, with `APOLLO_SPEED` over it. With `fast`, a role that sets no reasoning effort SHALL get `low`, and with an Anthropic default model a grounder that names no model SHALL get the small Anthropic model. A role's own settings SHALL win. With `default`, nothing SHALL change.

#### Scenario: Fast with an Anthropic default
- **WHEN** the config has `default: anthropic/claude-sonnet-5-5` and `speed: fast`, and no role settings
- **THEN** the planner uses Sonnet at low effort and the grounder uses `anthropic/claude-haiku-5-5` at low effort

#### Scenario: A role's own effort
- **WHEN** `speed: fast` and the verifier sets `reasoning_effort: high`
- **THEN** the verifier calls run at high effort
