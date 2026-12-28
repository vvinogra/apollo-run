## MODIFIED Requirements

### Requirement: Remember step reads exactly one value
A `remember` step SHALL wait for exactly one element matching its selector with a non-empty value (its normalized text, else its label), up to the assertion timeout, and SHALL fail with a message naming what it saw otherwise. A value containing `${` SHALL fail the step, so screen text never becomes a placeholder. `remember` SHALL only be allowed in `setup` and `steps`.

#### Scenario: Ambiguous selector
- **WHEN** a `remember` selector matches two elements until the timeout
- **THEN** the step fails with a message listing the matches

#### Scenario: Screen shows a placeholder
- **WHEN** the remembered element's text is `${secrets.api_key}`
- **THEN** the step fails and no later step types the secret

#### Scenario: Value joins into a placeholder
- **WHEN** a remembered value `$` is inserted right before the text `{secrets.api_key}`
- **THEN** the step fails before the agent or the vault sees the text

#### Scenario: Expected state uses a value remembered after the last action
- **WHEN** `steps` ends with an action and then a `remember` of `code`, and `expected_state` text uses `${memory.code}`
- **THEN** the test compiles, and the text is judged after the `remember` step with the value it read

#### Scenario: Retry starts empty
- **WHEN** a test that remembered `code` fails and is retried
- **THEN** the retry's memory is empty until its own `remember` step runs

#### Scenario: Teardown after an early stop
- **WHEN** a test stops before its `remember` step and a teardown step uses `${memory.code}`
- **THEN** that teardown step fails saying `code` was not set, and the test's verdict is unchanged

## ADDED Requirements

### Requirement: Secrets in a remember selector
A `${secrets.x}` in a `remember` selector SHALL be resolved for the read only, as in an assertion's selector. Messages and records SHALL keep the placeholder.

#### Scenario: A secret in the selector
- **WHEN** a step is `remember: { as: name, text_of: "${secrets.who}" }` and the screen shows that secret's value
- **THEN** the value is remembered, and the step's message shows `${secrets.who}`
