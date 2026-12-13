# assertions Specification

## Purpose

Deterministic `assert:` checks (visible, not_visible, text_equals, app_in_foreground, checked) that the runner evaluates against the live UI hierarchy without a model, waiting for the screen to settle, so a failed assertion fails the test whatever any model verdict says.

## Requirements

### Requirement: Deterministic check
An `assert:` step SHALL be evaluated against the hierarchy without calling a model.

#### Scenario: No LLM call
- **WHEN** a test has only assert steps
- **THEN** the run makes zero model calls

### Requirement: Wait before failing
An assertion SHALL retry until it passes or its timeout expires. The timeout SHALL be a runner option (`assertionTimeoutMs`), default 5 s; a value that is not a finite number >= 0 SHALL be rejected with a RangeError before the test runs.

#### Scenario: Slow screen
- **WHEN** the element appears after 2 seconds
- **THEN** the assertion passes

#### Scenario: Default timeout
- **WHEN** no `assertionTimeoutMs` is given and the element never appears
- **THEN** the assertion fails after 5 seconds

#### Scenario: Bad timeout
- **WHEN** `assertionTimeoutMs` is negative, NaN or infinite
- **THEN** the run rejects with a RangeError and no step or device call runs

### Requirement: Assertions win
If an assertion fails, the test SHALL fail regardless of any model verdict.

#### Scenario: Model disagrees
- **WHEN** the verifier says pass and an assert fails
- **THEN** the test is failed

### Requirement: Failed versus error
An assertion that read the screen and did not hold SHALL make the test `failed` with cause `assertion` and a diff. An assertion that could not be evaluated SHALL make the test `error` with cause `assertion` and no verdict: a malformed selector, a runner that throws, no reading before the timeout, or a final attempt that was no reading (the message says how many earlier readings succeeded).

#### Scenario: Element missing
- **WHEN** every reading shows a screen without the asserted element
- **THEN** the test is failed with cause assertion and a diff of expected and actual

#### Scenario: Driver fails at the end
- **WHEN** one reading succeeds and every later observe fails until the timeout
- **THEN** the test is error with cause assertion and the message notes the earlier reading

### Requirement: Stable readings
A pass SHALL rest on more than one frame when one frame could mislead. A `not_visible` assertion SHALL pass only after two consecutive readings at least one poll interval apart both lack the element. Any assertion that passes on a frame the driver reports as not stable SHALL pass only once the next reading passes too.

#### Scenario: Element flickers away
- **WHEN** a not_visible element is absent in one reading and back in the next
- **THEN** the assertion does not pass on the first reading

#### Scenario: Unstable frame
- **WHEN** a visible assertion matches on a frame with `stable: false` and the next reading lacks the element
- **THEN** the assertion does not pass on that frame

### Requirement: Empty hierarchy is no reading
An observation with an empty hierarchy SHALL NOT count as a reading, except for `app_in_foreground`, which does not read the hierarchy. A screen that never yields a reading before the timeout SHALL make the assertion an error, not a failure.

#### Scenario: Screen never loads
- **WHEN** every observation has an empty hierarchy until the timeout
- **THEN** the test is error with cause assertion

#### Scenario: Foreground check on an empty screen
- **WHEN** an app_in_foreground assertion observes the right app with an empty hierarchy
- **THEN** the assertion passes

### Requirement: Setup assertions
An assertion in `setup` that fails or cannot be evaluated SHALL end the test as `error` with reason `setup` and cause `assertion`, and the test's steps SHALL NOT run.

#### Scenario: Setup precondition missing
- **WHEN** a setup assert does not hold
- **THEN** the test is error with reason setup and cause assertion, and no step runs

### Requirement: Teardown assertions
An assertion in `teardown` SHALL be reported in the teardown result and SHALL NOT change the test's verdict.

#### Scenario: Teardown assert fails after a pass
- **WHEN** a test passes and a teardown assert fails
- **THEN** the test is passed and teardown is failed

### Requirement: Secrets in assertions
`${secrets.x}` placeholders in an assertion SHALL be resolved with the vault scoped to the test before evaluation, and every message and diff SHALL be scrubbed, including secret values that appear on screen with surrounding whitespace. Quoted screen text SHALL be cut to 200 characters with "…".

#### Scenario: Secret placeholder
- **WHEN** a text_equals assertion expects `${secrets.user}` and the screen shows that value
- **THEN** the assertion passes and no output contains the value
