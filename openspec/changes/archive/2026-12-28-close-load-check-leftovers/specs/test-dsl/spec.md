## ADDED Requirements

### Requirement: Flow calls that do nothing
Loading SHALL fail when a `flow:` call of a test has a `platform:` and keeps no step that can run. Loading SHALL warn, naming the call, when a `flow:` call keeps no step that can run in the test, and when the flow holds asserts and, on some platform the call runs on, none of them runs.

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
A backslash before text that loading would otherwise refuse or substitute SHALL be removed and the text kept as written. A backslash anywhere else SHALL stay. An escaped `${secrets.x}` or `${memory.x}`, and an escape that joins the text before it into a reference, SHALL be refused. A `description` is shown, not typed: its backslashes and near misses SHALL stay as written, while its `${...}` references are still resolved.

#### Scenario: Typing a shell variable
- **WHEN** a step types `\${env.HOME}`
- **THEN** the step holds `${env.HOME}`

#### Scenario: Through a params row
- **WHEN** a params row holds `\${variables.x}` and a step types `${params.cmd}`
- **THEN** the step holds `${variables.x}`

#### Scenario: Secret
- **WHEN** a step types `\${secrets.password}`
- **THEN** loading fails and says it cannot be written literally

### Requirement: A backslash inside a word
Before a real `${...}` reference a backslash SHALL be an escape only where a word starts: at the start of the text, or after a space, a quote or backtick, an opening bracket or `=`. Elsewhere it SHALL stay and the reference SHALL be filled in.

#### Scenario: A domain login or a Windows path
- **WHEN** a step types `CORP\${variables.user}` and `user` is `ann`
- **THEN** the step holds `CORP\ann`

### Requirement: Unclosed alias
Loading SHALL fail on `{` followed by an alias or typo of a namespace, a dot and a name, when the name ends the text.

#### Scenario: Never closed
- **WHEN** a step types `{secret.password`
- **THEN** loading fails and suggests `${secrets.password}`

#### Scenario: Code
- **WHEN** a step types `run({env.prod && x)`
- **THEN** the test loads and the text is unchanged

### Requirement: Steps a run cannot reach
Loading SHALL fail when flow calls' `platform:` limits leave a test no step. A secret only a step no run can reach reads SHALL NOT be required. A value saved on each platform a role can be SHALL count as saved for every role.

#### Scenario: Nested limits that contradict
- **WHEN** a test's only flow calls a second flow `platform: ios` and every step of that one is `platform: android`
- **THEN** loading fails

#### Scenario: A limited call with steps on another role
- **WHEN** a flow call is `platform:` limited away from its own role and a step inside is `on:` a role that can run it
- **THEN** the test requires the secrets that step reads

#### Scenario: iOS-only secret in an Android test
- **WHEN** an Android-only test calls a flow whose `platform: ios` step types a secret whose variable is unset
- **THEN** the test does not require that secret

### Requirement: Devices that leave nothing to run
A test whose leased devices leave out every step of `steps` SHALL NOT pass: it is not run, and reported as an error.

#### Scenario: Unpinned role on the other platform
- **WHEN** role `a` (no `platform:`) has only `platform: ios` steps, role `b` only `platform: android` steps, `a` gets an Android device and `b` an iOS one
- **THEN** the test is an error and no step is performed

### Requirement: References built around another
Loading SHALL fail on a `{ns.` or `$ns.` with a reference where its name should be, as on a `${ns.` with one, even with a backslash before the `$` or `{`. Where a reference is built around another, or a brace carries a name on, no part of that name SHALL be suggested, and a near miss inside SHALL be reported too.

#### Scenario: A reference as the name
- **WHEN** a step types `$secrets.${memory.a}`
- **THEN** loading fails and says a reference cannot be built around another

#### Scenario: A misspelled reference inside
- **WHEN** a step types `${secrets.otp_${memry.a}}`
- **THEN** loading suggests `${memory.a}` and no secret name
