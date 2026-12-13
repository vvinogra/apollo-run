## ADDED Requirements

### Requirement: Device roles
A test file MAY declare `devices:`, a map of role names to an optional platform. A test without `devices:` SHALL run on one device exactly as before. The first declared role SHALL be the default for steps that do not name one.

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
A `remember` step SHALL read the text of the one element its selector matches on its device and store it under its `as` name for the rest of the test attempt. `${memory.name}` in step text, flow `with:` values and assertion fields SHALL be replaced with the stored value when the step starts. Using a name that no earlier `remember` step stores SHALL be a compile error. A `remember` step whose selector matches no element or several elements SHALL fail.

#### Scenario: Code shown on one device, typed on the other
- **WHEN** alice remembers `code` from a pairing screen and a later step on bob says `Type ${memory.code} into the pairing field`
- **THEN** bob's step receives the code alice's screen showed

#### Scenario: Memory used before it is stored
- **WHEN** a step uses `${memory.code}` before any `remember` step stores `code`
- **THEN** compiling the test fails

### Requirement: Lockstep execution
The runner SHALL run a multi-device test's steps one at a time in file order, each on its role's device, under one test budget. Verdicts, assertions, teardown and reports SHALL behave as for a one-device test. When any device may still have a driver call running after an abort, every device of the test SHALL be released for reset. The replay cache SHALL NOT be read or written for a test with more than one role.

#### Scenario: Failure on one device
- **WHEN** an assertion on bob fails in a two-device test
- **THEN** the test fails with the assertion's message and later steps on either device do not run

### Requirement: Leasing several devices
The device pool SHALL lease all of a test's devices or none. Multi-device leases in one process SHALL NOT each hold part of the devices another needs while waiting.

#### Scenario: Not enough devices yet
- **WHEN** two multi-device tests each need two devices and only two are connected
- **THEN** one test gets both devices and the other waits until they are released, with no deadlock

#### Scenario: Lease fails part-way
- **WHEN** the second of two devices cannot be leased (no match, or the signal aborts)
- **THEN** the first device is released before the acquire rejects
