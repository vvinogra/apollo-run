## ADDED Requirements

### Requirement: Flow calls that do nothing
Loading SHALL fail when a `flow:` call of a test has a `platform:` and keeps no step that can run. Loading SHALL warn, naming the call, when a `flow:` call keeps no step that can run in the test, and when the flow holds asserts and none of them runs on a platform the call runs on.

#### Scenario: Limited call with only the other platform's steps
- **WHEN** a test calls `{ flow: face_id, platform: android }` and every step of the flow is `platform: ios`
- **THEN** loading fails and names the call

#### Scenario: Assert left out
- **WHEN** an Android-only test calls a flow whose only assert is `platform: ios`
- **THEN** the test loads with a warning that the flow checks nothing on android

#### Scenario: One assert for each platform
- **WHEN** a flow holds an iOS assert and an Android assert
- **THEN** there is no warning

### Requirement: Literal reference-like text
A backslash before text that loading would otherwise refuse or substitute SHALL be removed and the text kept as written. A backslash anywhere else SHALL stay. An escaped `${secrets.x}` or `${memory.x}`, and an escape that joins the text before it into a reference, SHALL be refused.

#### Scenario: Typing a shell variable
- **WHEN** a step types `\${env.HOME}`
- **THEN** the step holds `${env.HOME}`

#### Scenario: Through a params row
- **WHEN** a params row holds `\${variables.x}` and a step types `${params.cmd}`
- **THEN** the step holds `${variables.x}`

#### Scenario: Secret
- **WHEN** a step types `\${secrets.password}`
- **THEN** loading fails and says it cannot be written literally

### Requirement: Unclosed alias
Loading SHALL fail on `{` followed by an alias or typo of a namespace, a dot and a name, when the name ends the text.

#### Scenario: Never closed
- **WHEN** a step types `{secret.password`
- **THEN** loading fails and suggests `${secrets.password}`

#### Scenario: Code
- **WHEN** a step types `run({env.prod && x)`
- **THEN** the test loads and the text is unchanged
