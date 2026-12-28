## ADDED Requirements

### Requirement: Misspelled references
Loading a test or an env variable SHALL fail when text holds a near miss of a `${variables.x}`, `${params.x}`, `${secrets.x}` or `${memory.x}` reference, naming the file, line and field and the reference that was probably meant. Text that resembles none of them, such as `${user.name}`, `${HOME}`, `${memory_size}` or `$${params.price}`, SHALL stay as written, and a test's `description` SHALL NOT be checked.

#### Scenario: Singular namespace
- **WHEN** a step types `${secret.password}`
- **THEN** `list` and `run` fail at load, naming the step and suggesting `${secrets.password}`

#### Scenario: Next to a reference
- **WHEN** a step types `${secret.password}${secrets.pin}`
- **THEN** loading fails and suggests `${secrets.password}`

#### Scenario: Alias without braces or dollar sign
- **WHEN** a step holds `$vars.user` or `{secret.password}`
- **THEN** loading fails and suggests the reference meant

#### Scenario: Missing dollar sign
- **WHEN** a step holds `{secrets.password}`
- **THEN** loading fails and suggests `${secrets.password}`

#### Scenario: Ordinary text
- **WHEN** a step holds `Hello ${user.name}`
- **THEN** the test loads and the text is unchanged

### Requirement: Selectors checked at load
Loading a test SHALL fail on an `assert:` or `remember` selector that is empty or malformed after its references are substituted, and on an empty `app_in_foreground` app id.

#### Scenario: Empty value
- **WHEN** a test asserts `visible: "id:"`
- **THEN** the loader rejects the file and names the assert and its line

### Requirement: Push content checked at load
Loading a test SHALL fail on push content that no driver can send: a blank, multi-line or over-long title or body, a bad data key or value, too many data entries, or a malformed `android_action`.

#### Scenario: Action without a dot
- **WHEN** a push has `android_action: OPEN`
- **THEN** loading the test fails with an error naming the step

### Requirement: Steps the platform cannot run
When a `setup`, `steps` or `expected_state` step can only run on one platform (its role names it, or the test's `platforms` lists just that one), loading SHALL fail on a `device:` action that platform does not support, or a push payload over the APNs limit on iOS. A step whose platform is not fixed, and a `teardown` step, SHALL NOT be rejected for that reason.

#### Scenario: Network change on an iOS-only test
- **WHEN** a test with `platforms: [ios]` has `device: { network: offline }`
- **THEN** loading fails and says iOS simulators cannot change the network

#### Scenario: Cross-platform test
- **WHEN** the same step is in a test with `platforms: [android, ios]`
- **THEN** the test loads

### Requirement: Inbox settings checked at load
Loading a test whose email one-time-code step reads an inbox SHALL fail when that inbox's env settings are incomplete or belong to another provider. An inbox no selected test reads SHALL NOT fail the load.

#### Scenario: API key on a mailpit inbox
- **WHEN** an env gives a mailpit inbox an `api_key` and a test reads codes from it
- **THEN** loading the test fails, naming the env file, the inbox and the setting

#### Scenario: Unused broken inbox
- **WHEN** no selected test reads from that inbox
- **THEN** the tests load

### Requirement: Workspace configuration warnings
A top-level section of the workspace's `apollo.config.yaml` that apollo does not read SHALL be reported as a warning naming the file, line and section, and `limits:` in that file or in a `--models` file SHALL be reported as ignored. Warnings SHALL NOT change what runs or the exit code.

#### Scenario: Misspelled section
- **WHEN** `apollo.config.yaml` has a `path:` section
- **THEN** `list` and `run` warn and suggest `paths:`

#### Scenario: Limits in the workspace
- **WHEN** `apollo.config.yaml` sets `limits.max_run_cost_usd`
- **THEN** `run` warns that the section is ignored there and names the user config file

### Requirement: One YAML document per file
A workspace file with more than one YAML document SHALL be rejected with a message that says a file holds one document and what starts a new one.

#### Scenario: Two documents
- **WHEN** a test file contains a second document after `---`
- **THEN** the error says to keep one document per file

### Requirement: Test selectors
A selector list SHALL split at commas, except commas inside a brace group or a character class. A selector that is a test id followed by `[n]` SHALL select params row `n` of that test.

#### Scenario: Brace pattern
- **WHEN** a run selects `{auth,pay}/*`
- **THEN** the tests of both folders run

#### Scenario: One row
- **WHEN** a run selects `auth/rows[1]`, an id that `list` prints
- **THEN** only that row runs

#### Scenario: Row that does not exist
- **WHEN** a run selects `auth/rows[9]` and the test has two rows
- **THEN** the run fails with exit code 2 and names the rows it has
