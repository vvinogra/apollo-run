## MODIFIED Requirements

### Requirement: Host-agent mode
`observe` SHALL return the screen's compact element list, with its screenshot when the call asks for it or the image tells more than the list, and `act` SHALL perform one action, with no model configured. A host session SHALL lease its device from the pool the runs use, `act` SHALL apply the planner's action policy with opt-ins from the user-level config's `allow:` only, and a session SHALL be released on request, when idle and at shutdown.

#### Scenario: No API key
- **WHEN** no provider key is set
- **THEN** observe and act still work

#### Scenario: Stale index
- **WHEN** act names an element index and the screen no longer shows that element as the last observation did
- **THEN** the call is a tool error and nothing is performed

#### Scenario: Outside the app
- **WHEN** act launches an app other than the session's, or asks for clearState without the user's opt-in
- **THEN** the call is refused and nothing reaches the device

#### Scenario: Device used by a run
- **WHEN** a run of the server holds the only usable matching device (a shut-down simulator, or a device the server's pool quarantined after a failed reset, is none) and the agent calls acquire_device
- **THEN** the call is refused, saying a run uses the device

#### Scenario: Quarantined device
- **WHEN** two matching devices are ready, the server's pool quarantined one after its reset failed, and the agent calls acquire_device
- **THEN** the session leases the other device

#### Scenario: Run behind the host session
- **WHEN** the host session holds every device one of a new run's tests could use (of the run's platform, else of the test's one platform, else of the platforms its env names an app for; a shut-down simulator, an unauthorized phone or a quarantined device is none)
- **THEN** the run is refused, naming release_device

#### Scenario: Call cut short
- **WHEN** an act call was cancelled after its time limit and its device action is still running
- **THEN** the next observe or act waits briefly for it, else is refused, and nothing else reaches the device meanwhile

#### Scenario: Idle session
- **WHEN** a host session has no observe or act call for 10 minutes
- **THEN** its device is released and later calls on it say the session ended

### Requirement: Tool interface version
`version` SHALL return `apiVersion`, a number that changes only when a tool is renamed or removed or an argument or result field changes incompatibly. It SHALL be 3: `observe` decides about the screenshot when `includeScreenshot` is left out, and no longer sends one with every call (2 was apollo-run 0.2.0).

#### Scenario: Skill checks the interface
- **WHEN** an agent calls version
- **THEN** the result holds apiVersion 3 next to the package version

## ADDED Requirements

### Requirement: Flat act action
`act`'s `action` SHALL be one flat object: `type` and that action's fields. Its schema SHALL be generated from the planner's action variants, define every field once, as optional, saying which actions use it, and hold no `oneOf`, `anyOf`, `allOf`, `const` or `$ref`. A `null` in an optional field SHALL count as left out. The schema and the per-type check SHALL each be one exported piece, so a tool that takes several actions uses the same. What `save_as_test` records SHALL NOT change.

#### Scenario: Schema without unions
- **WHEN** a host lists the tools
- **THEN** act's input schema holds none of oneOf, anyOf, allOf, const and $ref, act requires session and action, and action requires only type

#### Scenario: Every action and field
- **WHEN** the planner has an action type, or a field of one
- **THEN** the action's `type` lists it with its description, and the field is defined once, saying which actions use it

#### Scenario: Field sent as null
- **WHEN** an action holds null in a field its type takes optionally or does not take
- **THEN** the action is handled as if the field were left out

#### Scenario: Several actions
- **WHEN** a tool takes a list of actions
- **THEN** each item is the same flat object and is checked by the same function, which looks at no session and no device

### Requirement: Invalid act calls say how to fix them
`act` SHALL check the action against its type's own rule, as strictly as the planner's schema, before the session is looked up. A field the type does not use, a required field left out, a bad target or a value out of range SHALL fail with `invalid:`, naming the action type and the field, with a one-line example of a valid call. A field no action has, an unknown `type` or a value of the wrong kind SHALL be an input validation error.

#### Scenario: Field of another action
- **WHEN** act is called with type tap and a text
- **THEN** the call fails with invalid, saying text is not a field of tap and which fields tap takes, with a valid tap call, and nothing is performed

#### Scenario: Required field left out
- **WHEN** act is called with type input_text and no text
- **THEN** the call fails with invalid, naming text, with a valid input_text call

#### Scenario: Target that is both or neither
- **WHEN** a target holds an index and a point, half a point, or nothing
- **THEN** the call fails with invalid, saying a target is one element or one point

#### Scenario: Field no action has
- **WHEN** the action holds a field that no action has, or the action's fields are given next to session instead of inside action
- **THEN** the call is an input validation error

### Requirement: Refusals say what to do next
A refusal SHALL say what was refused, why, and what to do next. One that an opt-in would lift SHALL name that opt-in and say that the user sets it in the `allow:` list of the user-level config. Tool descriptions SHALL NOT say where opt-ins are set, and only the server instructions SHALL say that host mode needs no model.

#### Scenario: Action behind an opt-in
- **WHEN** act asks for an action that needs an opt-in the user did not give
- **THEN** the refusal says nothing was performed, names the one opt-in that would allow it and the user-level config, and says to acquire the session again

#### Scenario: Another app
- **WHEN** act launches an app that is not the session's
- **THEN** the refusal names the session's app and says to acquire a session for the other app

#### Scenario: Install with clearState
- **WHEN** install_app asks for clearState without the user's opt-in
- **THEN** the refusal says nothing was installed, names clear-state and the user-level config, and says to leave clearState out

#### Scenario: Descriptions without policy
- **WHEN** a host lists the tools
- **THEN** no description or argument description says where an opt-in is set or that the tool needs no model

### Requirement: Tool text budget
The name, description and input schema of the tools, as `tools/list` sends them, SHALL stay within a byte budget that a test checks, for all tools together and for `act` alone. Going over it SHALL fail the test with a message that says to shorten the text or to raise the ceiling on purpose. Output schemas SHALL carry no descriptions.

#### Scenario: Text over the budget
- **WHEN** the tools' names, descriptions and input schemas together, or act's alone, take more bytes than the ceiling
- **THEN** the budget test fails, saying the size, the ceiling and to shorten the text or raise the ceiling on purpose

#### Scenario: Output schemas
- **WHEN** a host lists the tools
- **THEN** no output schema holds a description

### Requirement: Screenshot size and scale
Every screenshot `observe`, `act` and `wait_for` send SHALL come with the image's pixel `width` and `height`, read from its PNG or JPEG header, and `scale`, the factor that turns a position in the image into `screen` units: the screen size over the image size, never a constant. A value that cannot be told SHALL be null, and the image still sent. `inspect_trace` SHALL report the same for a screenshot it sends inline. The descriptions of `observe` and `act` SHALL say how to convert.

#### Scenario: Image at half the screen's size
- **WHEN** the screen is 1080 x 2400 and the screenshot sent is a 540 x 1200 PNG
- **THEN** the result holds width 540, height 1200 and scale 2

#### Scenario: Progressive JPEG
- **WHEN** the screenshot is a progressive or greyscale JPEG, or one with an embedded thumbnail before its frame header
- **THEN** its own width and height are read

#### Scenario: Header that cannot be read
- **WHEN** the screenshot is a PNG or JPEG whose size cannot be read
- **THEN** it is sent with width, height and scale null

#### Scenario: Image of another shape than the screen
- **WHEN** the image's width and height give factors that differ by more than 1%
- **THEN** its width and height are reported and scale is null

#### Scenario: Screenshot of act and wait_for
- **WHEN** act or wait_for is called with includeScreenshot
- **THEN** its screenshot comes with width, height and scale too

#### Scenario: Screenshot of a trace step
- **WHEN** inspect_trace sends a step's screenshot inline
- **THEN** the step's screenshot holds its width and height and the scale to the step's recorded screen

### Requirement: A smaller screenshot instead of none
A screenshot over the inline limit (1.5 MiB) SHALL be taken once more at JPEG quality 40, through the driver's `observeAtQuality`, and sent when that one is within the limit, with `quality` 40 and a note. The observation taken again SHALL be checked for masked values first. When the retake cannot be made or sent, no screenshot SHALL be sent and the note SHALL say why. A screenshot that is not going to be sent SHALL NOT be taken again.

#### Scenario: Taken again smaller
- **WHEN** the screenshot is over the limit and the driver returns one within it at quality 40
- **THEN** that one is sent, and the result says quality 40 and that the first was over the limit

#### Scenario: Driver without a lower quality
- **WHEN** the screenshot is over the limit and the driver cannot take it at a lower quality
- **THEN** no screenshot is sent and the note says so, naming the element list and ui_tree

#### Scenario: Still over the limit
- **WHEN** the screenshot taken again is still over the limit, or taking it fails
- **THEN** no screenshot is sent, the driver is not asked a third time, and the observation is still returned

#### Scenario: Secret on the screen taken again
- **WHEN** the screen shows a secret value by the time the screenshot is taken again
- **THEN** no screenshot is sent

#### Scenario: Not going to be sent
- **WHEN** observe decides on its own not to send the screenshot
- **THEN** the driver is not asked for it again

### Requirement: Automatic screenshot in observe
`observe` with `includeScreenshot` left out SHALL send the screenshot when the session has sent none yet, when the foreground app is not the one the last screenshot the session sent showed (whichever tool sent it), and when the element list is sparse; otherwise the element list alone. `screenshot.note` SHALL say why it was sent, or that it was not and to pass `includeScreenshot: true`. `true` SHALL always send it and `false` never. `act` and `wait_for` SHALL send one only when asked.

#### Scenario: First observation
- **WHEN** a session's first observe leaves includeScreenshot out
- **THEN** the screenshot is sent and the note says it is the first, and when later ones come

#### Scenario: List that describes the screen
- **WHEN** the foreground app is the one the last screenshot showed and the list has 5 or more elements with a text or label
- **THEN** no image is sent, and the note says to pass includeScreenshot true to get it

#### Scenario: Foreground app changed
- **WHEN** another app has come to the front since the last screenshot, even when act or wait_for observed it in between
- **THEN** the screenshot is sent and the note names the app the last one showed

#### Scenario: Sparse list
- **WHEN** the element list is sparse and the foreground app is the one the last screenshot showed
- **THEN** the screenshot is sent and the note says the list is sparse and to aim by the image

#### Scenario: Asked for or refused
- **WHEN** observe is called with includeScreenshot true, or false
- **THEN** the screenshot is always sent, or never, whatever the list says

#### Scenario: Screenshot another tool sent
- **WHEN** act sent a screenshot of the app and observe then leaves includeScreenshot out
- **THEN** observe does not send the same app's screenshot again as a first one

### Requirement: Sparse element list
The element list of an observation SHALL count as sparse when fewer than 5 of its listed elements carry a text, a label or a hint in the foreground app's own window. An id alone SHALL NOT count, nor on Android an element of another package's window (System UI, a keyboard), nor on iOS an element inside the status bar.

#### Scenario: Four lines of text and a grid of images
- **WHEN** the list holds 4 elements with a text and a dozen that have only an id
- **THEN** it is sparse; with a fifth element that has a text it is not

#### Scenario: Canvas
- **WHEN** no listed element has a text, a label or a hint
- **THEN** the list is sparse

#### Scenario: System UI and the status bar
- **WHEN** the only labelled elements belong to System UI or a keyboard on Android, or sit inside the status bar on iOS
- **THEN** they do not count, and the list is sparse

