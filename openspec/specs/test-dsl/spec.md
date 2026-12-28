# test-dsl Specification

## Purpose

The test DSL is the YAML format of apollo tests: one schema-checked file per test with tags, platforms, params rows, budgets, retries and setup, steps, expected state and teardown made of natural-language steps, `assert:` blocks and reusable `flow:` calls. Env files supply app ids, variables and secrets, which reach the device only when typed and appear everywhere else as placeholders; suites, tags and platforms select what a run executes.

## Requirements

### Requirement: Test file schema
The loader SHALL validate every test file against one Zod schema and report the file, line and field of each error.

#### Scenario: Invalid field
- **WHEN** a test has `retries: -1`
- **THEN** the loader rejects the file and names `retries` and its line

### Requirement: Data-driven tests
A test with `params` SHALL run once per row, with `${params.x}` substituted, and each row SHALL be reported as its own test case.

#### Scenario: Two rows
- **WHEN** a test has two params rows
- **THEN** two results appear, named with the row values

### Requirement: Reusable flows
A step `flow: <name>` SHALL inline the named flow file with its `with:` values, and a flow SHALL NOT include itself directly or indirectly.

#### Scenario: Cycle
- **WHEN** flow A calls B and B calls A
- **THEN** the loader fails with the cycle path

### Requirement: Secret placeholders
Secrets SHALL be resolved only when text is typed on the device, and SHALL never appear in prompts, logs, reports or screenshots metadata.

#### Scenario: Typing a password
- **WHEN** a step enters `${secrets.password}`
- **THEN** the prompt shows the placeholder and the device receives the real value

#### Scenario: Secret the test does not reference
- **WHEN** text typed for a test contains `${secrets.other}` and the test never references `other`
- **THEN** typing fails instead of resolving the secret

#### Scenario: Unset secret not used by the run
- **WHEN** an env declares a secret whose environment variable is unset and no selected test references it
- **THEN** the run is not failed by that secret

### Requirement: Tag and platform filters
The runner SHALL select tests by `--tag`, `--exclude-tag` and platform, and skip tests whose `platforms` exclude the device: the platform `--platform` names, else that of the device `--device` names. A run left with no test to run SHALL say why.

#### Scenario: iOS-only test on Android
- **WHEN** a test lists `platforms: [ios]` and the device is Android (`--platform android`, or `--device` naming an Android device)
- **THEN** the test is reported as skipped, with its reason, on stdout and in `junit.xml`, `summary.json` and `summary.md`, and it does not change the exit code

#### Scenario: CLI tag with a suite
- **WHEN** a suite selects tests tagged `smoke` and the run also passes `--tag fast`
- **THEN** only tests tagged both `smoke` and `fast` run

#### Scenario: Tags that match no test
- **WHEN** `--tag nosuch` leaves out every test the run would select
- **THEN** exit code is 2, an error on stderr (code `no_test_matched`) names the filter and how many tests it left out, and nothing is written

### Requirement: Platform with no device
Without `--platform` and `--device`, a test whose `platforms` lists one platform SHALL run only on a device of it, and SHALL be skipped as for `--platform` when the device pool lists no usable device of that platform when the run is planned. A usable device is one a lease takes or waits for: ready, booting or offline, busy or not; a shut-down simulator, an unauthorized or needs-action device, or one the pool quarantined is not. A cancel during that listing SHALL cancel the run.

#### Scenario: iOS-only test with no iOS device
- **WHEN** a test lists `platforms: [ios]`, the run names neither a platform nor a device, and the device pool knows only Android devices
- **THEN** the test is reported as skipped as for `--platform android`, with a reason that says no iOS device is connected, and it does not change the exit code
- **AND** when every selected test is skipped so, no test runs, exit code is 3 and a problem (code `no_usable_device`) says why, naming only the platforms with no usable device

#### Scenario: Only shut-down simulators
- **WHEN** a test lists `platforms: [ios]`, the run names neither a platform nor a device, and every iOS device the pool lists is a shut-down simulator or an unauthorized phone
- **THEN** the test is skipped as when no iOS device is listed, with a reason that names why none is usable and what to do (boot the simulator, trust the phone)
- **AND** the reason names at most three devices, by id and never by name, and suggests `--platform android` only when an Android device is usable

#### Scenario: Booting simulator
- **WHEN** the only iOS device is a simulator that is still booting when the run is planned
- **THEN** the iOS-only test waits for it and runs there

### Requirement: App id from the build
When an env file names a build (`app_file.<platform>`) but no app id (`app.<platform>`), `apollo-run run` and the MCP host session SHALL use the id the build holds: an APK's package name, an `.app` or `.ipa`'s bundle id. A build that cannot be read SHALL leave the id unset with a warning that says why.

#### Scenario: Flutter build without app id
- **WHEN** an env file sets `app_file.ios` to a Flutter `Runner.app` and no `app.ios`
- **THEN** the run and a host session use the bundle id in its `Info.plist`

### Requirement: Misspelled references
Loading a test or an env variable SHALL fail when text holds a near miss of a `${variables.x}`, `${params.x}`, `${secrets.x}` or `${memory.x}` reference, naming the file, line and field and the reference that was probably meant. Text that resembles none of them, such as `${user.name}`, `${HOME}` or `${memory_size}`, SHALL stay as written, and a test's `description` SHALL NOT be checked.

#### Scenario: Singular namespace
- **WHEN** a step types `${secret.password}`
- **THEN** `list` and `run` fail at load, naming the step and suggesting `${secrets.password}`

#### Scenario: Missing dollar sign
- **WHEN** a step holds `{secrets.password}`
- **THEN** loading fails and suggests `${secrets.password}`

#### Scenario: Ordinary text
- **WHEN** a step holds `Hello ${user.name}`
- **THEN** the test loads and the text is unchanged

#### Scenario: Next to a reference
- **WHEN** a step types `${secret.password}${secrets.pin}`
- **THEN** loading fails and suggests `${secrets.password}`

#### Scenario: Alias without braces or dollar sign
- **WHEN** a step holds `$vars.user` or `{secret.password}`
- **THEN** loading fails and suggests the reference meant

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

### Requirement: Each device is given its own platform's app
Every step on a leased device SHALL use the app id of that device's platform (`app.<platform>`, or the id read from `app_file.<platform>`), whether or not the run names a platform. The id of the other platform SHALL NOT be used; a step that needs an id the platform does not have SHALL fail and name the env file key.

#### Scenario: Push with both ids and no --platform
- **WHEN** the env file sets `app.android` and `app.ios`, and a `device: push` step runs on an iOS device without `--platform`
- **THEN** the notification goes to `app.ios`

#### Scenario: No id for the platform
- **WHEN** only `app.android` is set and a `device: push` step runs on an iOS device
- **THEN** the step fails saying to set `app.ios`, and nothing is sent

### Requirement: Expected state is judged after the steps
The text entries of `expected_state` SHALL be judged after every step of `steps` has run: together with the last step when that is a plain-language step, else by a check-only step after the steps, which runs also when the steps used every action of the test, then judging without acting. The `assert:` entries SHALL run after that.

#### Scenario: A device step at the end
- **WHEN** `steps` ends with `device: { network: offline }` and `expected_state` says the offline banner is shown
- **THEN** the banner is judged after the network was turned off

#### Scenario: No actions left for the check
- **WHEN** the steps used every action of the test and the model asks for an action other than a wait during the check
- **THEN** the action is not performed and the test ends as error with reason budget and scope actions

#### Scenario: Waiting with no actions left
- **WHEN** the steps used every action of the test and the check waits for the screen
- **THEN** it waits, the wait is not counted, and the check is judged

### Requirement: Steps limited to one platform
A step written as an object (`do`, `assert`, `remember`, `device`, `flow`) MAY carry `platform: android|ios`. It SHALL run only on a device of that platform and be left out of the attempt otherwise; on a `flow` call it limits every step of the flow. The load-time checks of a limited step SHALL use its platform.

#### Scenario: Android-only step in a cross-platform test
- **WHEN** a test has `{device: {network: offline}, platform: android}` and runs on an iOS simulator
- **THEN** the step is not run and the rest of the test is

#### Scenario: Step that can never run
- **WHEN** a step written in the test says `platform: ios` and the test or its device role only runs on Android
- **THEN** loading fails and names the step

#### Scenario: Flow shared between platforms
- **WHEN** a flow holds an iOS-only step and an Android-only test calls it
- **THEN** the test loads and that step is left out

#### Scenario: Nothing left to run
- **WHEN** every step of `steps` is limited to one platform and the test can also run on the other
- **THEN** loading fails and says to list `platforms`

#### Scenario: Value saved on one platform only
- **WHEN** a `remember` step is limited to Android and a step that runs on both uses the value
- **THEN** loading fails

### Requirement: Per-test waits and limits
A test MAY set `assert_timeout_s` (how long its `assert:` and `remember` steps wait, at most 600), `teardown_timeout_s` (the time its teardown may take, at most 600) and `max_actions_per_step`. Unset values SHALL keep the run's defaults.

#### Scenario: Slow screen
- **WHEN** a test sets `assert_timeout_s: 30` and the element appears after 20 seconds
- **THEN** the assertion passes
