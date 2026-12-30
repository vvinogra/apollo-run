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
An assertion SHALL retry until it passes or its timeout expires. The timeout SHALL be a runner option (`assertionTimeoutMs`), default 5 s; a value that is not a finite number > 0 SHALL be rejected with a RangeError before the test runs.

#### Scenario: Slow screen
- **WHEN** the element appears after 2 seconds
- **THEN** the assertion passes

#### Scenario: Default timeout
- **WHEN** no `assertionTimeoutMs` is given and the element never appears
- **THEN** the assertion fails after 5 seconds

#### Scenario: Bad timeout
- **WHEN** `assertionTimeoutMs` is zero, negative, NaN or infinite
- **THEN** the run rejects with a RangeError and no step or device call runs

### Requirement: Assertions win
If an assertion fails, the test SHALL fail regardless of any model verdict.

#### Scenario: Model disagrees
- **WHEN** the verifier says pass and an assert fails
- **THEN** the test is failed

### Requirement: Failed versus error
An assertion that read the screen and did not hold SHALL make the test `failed` with cause `assertion` and a diff. An assertion that could not be evaluated SHALL make the test `error` with cause `assertion` and no verdict: a malformed selector, a runner that throws, no reading before the timeout, a final attempt that was no reading (the message says how many earlier readings succeeded), or a final reading that passed but could not be confirmed in time (see Stable readings).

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

### Requirement: Confirmation near the deadline
While a pass waits for its confirming reading the poll interval SHALL NOT be shortened, so the wait MAY run past the timeout by at most one poll interval to take that reading (plus the final-reading budget for that observation). A pass still unconfirmed when time runs out SHALL be an error ("could not confirm"), not a failure.

#### Scenario: Pass at the deadline
- **WHEN** an assertion first passes on its last reading before the timeout and cannot be confirmed
- **THEN** the test is error with cause assertion and no diff

### Requirement: Final reading at the deadline
Every observation SHALL get at least a final-reading budget before it is abandoned, even at or near the deadline: `finalReadingMs` (default 1000 ms), raised to 1.5 times the slowest earlier observation of that wait, up to 15 s (0: only the time left). It MAY end past the timeout by at most that budget, and its settle wait SHALL still be capped by the time left.

#### Scenario: Slow capture at the deadline
- **WHEN** an assertion never holds and each capture takes 300 ms, with a 1 s timeout
- **THEN** the test is failed with a diff, not error

#### Scenario: A screen that takes seconds to read
- **WHEN** an assertion never holds and each capture takes 1.8 s, with a 5 s timeout
- **THEN** the test is failed with a diff, not error

### Requirement: Settle waits fit the timeout
Each settle wait (`waitForStable`) SHALL be capped to the time left before the observation's deadline, less a margin for the final observe, so a screen that keeps animating yields its latest frame (`stable: false`) instead of an aborted observation.

#### Scenario: Screen keeps animating
- **WHEN** every frame is `stable: false` and shows the asserted element, with a 1 s timeout
- **THEN** the assertion passes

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

### Requirement: Control state checks
`unchecked: <selector>` SHALL pass only when exactly one element matches and it is a checkbox, switch or radio button that reports unchecked. `enabled: <selector>` and `disabled: <selector>` SHALL pass only when exactly one element matches and it reports that state. An element is disabled when it or an element above it reports disabled.

#### Scenario: Switch turned off
- **WHEN** a test asserts `unchecked: role:switch` and the switch is off
- **THEN** the assertion passes

#### Scenario: Element that cannot be checked
- **WHEN** `unchecked:` matches a text label
- **THEN** the test is failed and the message says it is not a checkbox, switch or radio button

#### Scenario: Text inside a disabled control
- **WHEN** `Pay` is the text of an element that reports enabled, inside a button that reports disabled
- **THEN** `disabled: "Pay"` passes and `enabled: "Pay"` fails

#### Scenario: Greyed-out button
- **WHEN** a test asserts `disabled: "Pay"` and the button is disabled
- **THEN** the assertion passes and `enabled: "Pay"` would fail

### Requirement: Foreground app per platform
`app_in_foreground` SHALL also take a mapping with an `android` and an `ios` app id, and SHALL compare the id of the platform of the device the step runs on. Loading SHALL fail when the mapping lacks a platform the step can run on.

#### Scenario: Different ids
- **WHEN** a test asserts `app_in_foreground: { android: com.example.app, ios: com.example.App }` on an iOS device
- **THEN** it passes when `com.example.App` is in the foreground

#### Scenario: Missing platform
- **WHEN** a test that runs on both platforms gives only the `android` id
- **THEN** loading the test fails and names the missing platform

### Requirement: Portable role names
A `role:` selector SHALL find the same kind of control on both platforms for `checkbox`, `radio`, `image`, `slider`, `progress`, `text_field` and `toggle` (also written `check_box`, `radio_button`, `image_view`, `seek_bar`, `progress_bar`, `edit_text`, `toggle_button`), and a label for `text`; `role:button` SHALL also find an Android image button, and `role:text` an Android `text_view`.

#### Scenario: Android checkbox
- **WHEN** a test asserts `not_visible: role:checkbox` on an Android screen with a CheckBox
- **THEN** the assertion fails

### Requirement: Misspelled role names
Loading a test SHALL fail on a role name of four or more characters that is one edit away from a known role name of four or more, and suggest it. Other unknown names SHALL be accepted, since Android roles follow view class names.

#### Scenario: Typo
- **WHEN** a test asserts `not_visible: role:checkbx`
- **THEN** loading fails and suggests `checkbox`

#### Scenario: Custom view
- **WHEN** a test asserts `visible: role:story_ring_view`
- **THEN** the test loads

### Requirement: Password fields
`role:secure_text_field` SHALL find an iOS secure text field and an Android password field. `role:text_field` SHALL still find an Android password field.

#### Scenario: Android password field
- **WHEN** a test asserts `visible: role:secure_text_field` on an Android screen with a password field
- **THEN** the assertion passes

### Requirement: Roles that make not_visible pass
Loading SHALL warn about `not_visible: role:<role>` when no control is known to have the role (a misspelling of a known role fails loading instead), and when the step can run on a platform where none has it.

#### Scenario: Made-up role
- **WHEN** a test asserts `not_visible: role:password`
- **THEN** the test loads with a warning

#### Scenario: Role of one platform
- **WHEN** a test that runs on both platforms asserts `not_visible: role:image_button`
- **THEN** the warning says it always passes on ios

### Requirement: Text views
`role:text` SHALL find a label on both platforms and an Android `text_view`. `role:text_view` SHALL find only a node of that role, so it does not find an iOS label.

#### Scenario: iOS label
- **WHEN** a test asserts `visible: role:text_view` on an iOS screen with only labels
- **THEN** the assertion fails

### Requirement: A part-read screen gives no not_visible verdict
A `not_visible` assertion SHALL NOT pass on an observation that holds only part of the screen: with no match in that part it is no reading, and a match in it fails as usual. A wait that gets no whole reading before its timeout SHALL be an error, not a failure.

#### Scenario: A screen too large to read whole
- **WHEN** `not_visible` is checked on a screen that is only ever read in part, without a match
- **THEN** the step is error with cause assertion

#### Scenario: The element is in the part that was read
- **WHEN** the part that was read holds the element
- **THEN** the assertion fails as on a whole screen

### Requirement: A screen read in part is not said to lack an element
When nothing matches on a screen read only in part, `visible`, `text_equals`, the state checks and `remember` SHALL say the element was not found in the part of the screen that was read, and SHALL fail as on a whole screen.

#### Scenario: A large screen
- **WHEN** `visible` matches nothing and part of the screen was not read
- **THEN** the message says so and the test is failed

#### Scenario: A value to remember on a large screen
- **WHEN** `remember` finds no element and part of the screen was not read
- **THEN** the message says so rather than that the element is not visible
