# multi-device Specification

## Purpose

Multi-device tests drive two or more devices in one test (chat, calls, pairing). A test declares device roles, each step names the role it runs on, and the runner runs the steps one at a time in file order (lockstep), each on its role's device. A `remember` step reads a value on one device into the test's shared memory, and later steps on any device use it as `${memory.x}`. The device pool leases all of a test's devices or none, and the replay cache is off for these tests.

## Requirements

### Requirement: Device roles
A test file MAY declare `devices:`, a map of role names to an optional platform; such a test is a multi-device test, even with one role. A test without `devices:` SHALL run on one device exactly as before. The first declared role SHALL be the default for steps that do not name one.

#### Scenario: Two roles
- **WHEN** a test declares `devices: {alice: {platform: android}, bob: {platform: android}}`
- **THEN** the runner leases two Android devices for it and releases both when it ends

#### Scenario: No devices declared
- **WHEN** a test has no `devices:` key
- **THEN** it compiles and runs on a single device as before, and its steps carry no device

### Requirement: Per-step device targeting
A step SHALL be able to name its role with `on:` beside `do`, `assert`, `flow` or `remember`. Steps inside a flow called with `on:` SHALL run on that role unless they name their own. Naming an undeclared role, or using `on:` in a test without `devices:`, SHALL be a compile error that lists the declared roles.

#### Scenario: Step on the second device
- **WHEN** a step is `{on: bob, do: "Open the chat with Alice"}`
- **THEN** it runs on bob's driver and its report record names bob

#### Scenario: Unknown role
- **WHEN** a step says `on: carol` and only alice and bob are declared
- **THEN** compiling the test fails with an error naming alice and bob

### Requirement: Shared memory
A `remember` step SHALL read the text of the one element its selector matches on its device and store it under its `as` name for the rest of the test attempt. `${memory.name}` in step text, flow `with:` values, params rows and assertion fields SHALL be replaced with the stored value when the step starts. Using a name that no earlier `remember` step stores SHALL be a compile error. A `remember` step whose selector matches no element or several elements SHALL fail.

#### Scenario: Code shown on one device, typed on the other
- **WHEN** alice remembers `code` from a pairing screen and a later step on bob says `Type ${memory.code} into the pairing field`
- **THEN** bob's step receives the code alice's screen showed

#### Scenario: Memory used before it is stored
- **WHEN** a step uses `${memory.code}` before any `remember` step stores `code`
- **THEN** compiling the test fails

### Requirement: Lockstep execution
The runner SHALL run a multi-device test's steps one at a time in file order, each on its role's device, under one test budget. Verdicts, assertions, teardown and reports SHALL behave as for a one-device test. When any device may still have a driver call running after an abort, every device of the test SHALL be released for reset. The replay cache SHALL NOT be read or written for a multi-device test.

#### Scenario: Failure on one device
- **WHEN** an assertion on bob fails in a two-device test
- **THEN** the test fails with the assertion's message, later setup, steps and expected_state entries on either device do not run, and teardown still runs

### Requirement: Leasing several devices
The device pool SHALL lease all of a test's devices or none. Multi-device leases in one process SHALL NOT each hold part of the devices another needs while waiting.

#### Scenario: Not enough devices yet
- **WHEN** two multi-device tests each need two devices and only two are connected
- **THEN** one test gets both devices and the other waits until they are released, with no deadlock

#### Scenario: Not enough devices connected
- **WHEN** a test needs two Android devices and one is connected
- **THEN** the acquire fails at once saying two are needed and one is connected

#### Scenario: Unpinned role would take the only matching device
- **WHEN** roles alice (any platform) and bob (android) need devices and one Android and one iOS device are connected
- **THEN** bob gets the Android device and alice the iOS device

#### Scenario: Lease fails part-way
- **WHEN** the second of two devices cannot be leased (its driver fails to start, or the signal aborts)
- **THEN** the first device is released before the acquire rejects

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

### Requirement: Targeting through flows and expected state
Steps of a flow called with `on:` SHALL run on that role unless they name their own. Text entries of `expected_state` SHALL be judged on the role of the last action step of `steps`, or the default role when there is none; `expected_state` asserts SHALL accept `on:`.

#### Scenario: Flow on a role
- **WHEN** `{on: bob, flow: login}` calls a flow whose steps have no `on:`
- **THEN** every step of the flow runs on bob

#### Scenario: Step overrides the flow's role
- **WHEN** a step inside that flow says `on: alice`
- **THEN** that step runs on alice and the others on bob

#### Scenario: on without devices
- **WHEN** a test without `devices:` has a step with `on: bob`
- **THEN** compiling the test fails

### Requirement: Platforms of roles
A role's `platform` SHALL be one of the test's `platforms:` when both are set. When `platforms:` lists more than one platform, every role SHALL name its platform. A role without a platform SHALL take the run's platform; without one, the test's single `platforms:` entry; without that, any platform. A run limited to one platform SHALL skip a test with a role pinned to another platform and say which role.

#### Scenario: Role without a platform in a two-platform test
- **WHEN** `platforms: [android, ios]` and role alice names no platform
- **THEN** compiling the test fails

#### Scenario: Role platform not allowed
- **WHEN** `platforms: [android]` and role bob says `platform: ios`
- **THEN** compiling the test fails

#### Scenario: Run limited to Android
- **WHEN** `apollo-run run --platform android` selects a test whose role bob is pinned to ios
- **THEN** the test is skipped with a reason naming bob

### Requirement: Replay cache off for multi-device and memory tests
The runner SHALL NOT read or write the replay cache for a multi-device test, or for a test that remembers or uses memory values.

#### Scenario: Memory in a one-device test
- **WHEN** a one-device test types `${memory.code}` and the cache is on
- **THEN** no step of it is replayed or recorded

### Requirement: Releasing every device
With `--device`, each role of a multi-device test SHALL lease one of the named devices; when fewer devices are named than the test has roles, the test errors with reason infra before any device is leased. When a multi-device test ends, the suite runner SHALL release every device of the test, even if releasing one fails, and SHALL release all of them with reset when any device may still have a driver call running.

#### Scenario: Device still busy after an abort
- **WHEN** a step on bob is still running after the grace period of a timeout
- **THEN** both alice's and bob's devices are released with `reset: true`

#### Scenario: --device with a multi-device test
- **WHEN** `apollo-run run --device emulator-5554 --device emulator-5556` selects a test that declares two `devices:` roles
- **THEN** each role leases one of the two named devices

#### Scenario: Too few --device for the roles
- **WHEN** `apollo-run run --device emulator-5554` selects a test that declares two `devices:` roles
- **THEN** that test errors with reason infra and a message saying to name one `--device` per role, or none

### Requirement: Remembered values are masked in reports
The runner SHALL replace every value a `remember` step stored in any attempt of the test (3 or more characters, a replaced one too) with its `${memory.<name>}` placeholder in everything it reports: messages, run problems, assertion diffs, step results, the network summary, agent events and, once the attempts end, every attempt's saved events and HAR, with or without a vault. `remember` messages SHALL NOT quote screen text. The model SHALL still get the values in its goals.

#### Scenario: Value typed on bob and checked by a failing assertion
- **WHEN** alice remembers `code`, bob types it, and a `text_equals` on bob with `${memory.code}` fails
- **THEN** the result, its records and every event show `${memory.code}` and never the value

#### Scenario: Ambiguous remember
- **WHEN** a `remember` selector matches two elements until the timeout
- **THEN** the step fails with a message listing the matches' roles and ids, not their texts

#### Scenario: Value on screen before it is remembered
- **WHEN** a step before the `remember` step shows the value and its agent reasons about it
- **THEN** the test result masks the value there too; events sent before the read keep it as they were sent, events from the read on mask it, and once the attempt finishes its saved events.jsonl holds the value nowhere, on every device

#### Scenario: Screenshot of the value before it is remembered
- **WHEN** a screen observed before the `remember` step held the value as text in its recorded hierarchy
- **THEN** its screenshot is deleted when the attempt finishes and its event records `omitted: memory`; a screenshot whose hierarchy did not hold the value is kept

#### Scenario: Recording of the value
- **WHEN** the attempt was recorded with `--record-video` and one of its screenshots is deleted for showing a remembered value
- **THEN** its video is deleted too (it holds the same frames) and its `video` event records `omitted: memory`, which the report shows as a recording left out

#### Scenario: Value shown in an attempt that never read it
- **WHEN** attempt 1 fails before its `remember` step with the code on screen, and attempt 2 remembers it and passes
- **THEN** once the attempts end, attempt 1's saved events, screenshots and HAR are masked with attempt 2's values as attempt 2's are, both result lines say `memoryMasked: ["code"]` (keys, never values), and the rerun failure in summary.json and JUnit shows `${memory.code}`

#### Scenario: Retry error quoting a remembered value
- **WHEN** attempt 1 remembers the code and fails, and the retry errors before its `remember` step with a message quoting the code
- **THEN** the retry problem in summary.json, JUnit and stderr, and the rerun failure, show `${memory.code}`; the retry's sink gets its result masked with attempt 1's values already

#### Scenario: Attempts that remembered the same value
- **WHEN** both attempts remember the same code
- **THEN** each is masked once, when it finishes, and neither is rewritten again

#### Scenario: Value in a request
- **WHEN** a test with `--capture-network` sends a remembered value in a request URL
- **THEN** the test's network summary and its `network.har` show `${memory.<name>}` in its place; a value the app sent URL-encoded (a value with spaces) is not masked there

#### Scenario: Runner error after a remember step
- **WHEN** a runner error ends the attempt after a `remember` step stored a value
- **THEN** the sink is still finished with the attempt's values, so its saved events are masked and `memoryMasked` names their keys; before any value is stored nothing is marked

#### Scenario: Process exits before the attempt finishes
- **WHEN** the process exits before the attempt finishes, or while its events are rewritten, or the rewrite fails
- **THEN** events.jsonl stays as it was written, its `memoryMasked` naming only the keys of an earlier rewrite (none before one), and may hold the value (a documented residual); a half-written copy is deleted when that attempt's directory is next used

#### Scenario: Short value
- **WHEN** the remembered value has fewer than 3 characters
- **THEN** it is not masked, since masking it would garble ordinary text; matching is exact (case and spacing included)

### Requirement: Secrets in a remember selector
A `${secrets.x}` in a `remember` selector SHALL be resolved for the read only, as in an assertion's selector. Messages and records SHALL keep the placeholder.

#### Scenario: A secret in the selector
- **WHEN** a step is `remember: { as: name, text_of: "${secrets.who}" }` and the screen shows that secret's value
- **THEN** the value is remembered, and the step's message shows `${secrets.who}`
