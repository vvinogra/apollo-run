# device-drivers Specification

## Purpose

Device drivers let apollo-run drive Android emulators and devices and iOS simulators through one `Driver` interface in `@apollo-run/devices`, backed by native gRPC drivers (Kotlin UiAutomator, Swift XCUITest). They handle the driver lifecycle (readiness, cleanup, port forwards), install helpers only with consent and a pinned checksum, refuse a driver whose session token does not match, wait for a stable screen before observing, and hand devices out through a pool with per-device leases. CI exercises them on a real Android emulator and an iOS simulator.

## Requirements

### Requirement: Single driver contract
Android and iOS drivers SHALL implement the same `Driver` interface, and the agent SHALL NOT import platform code.

#### Scenario: Same test on both
- **WHEN** one test runs on an Android emulator and an iOS simulator
- **THEN** both runs use the same agent code path

### Requirement: Readiness check
A driver SHALL report ready only after a real hierarchy read succeeds, and SHALL otherwise fail with a named cause within the readiness budget: 60 seconds, 120 on a real iOS device, or `APOLLO_READINESS_TIMEOUT_MS`, which the error of a late driver SHALL name. On an iOS simulator the budget SHALL count only the time the XCTest runner has been running; its launch SHALL be waited for at most 5 minutes, or the budget if that is longer.

#### Scenario: Stale UiAutomation
- **WHEN** the second run reuses a dead UiAutomation binding
- **THEN** the readiness check fails and the driver restarts the instrumentation

#### Scenario: Restart within the same deadline
- **WHEN** the driver never becomes ready, even after its one restart
- **THEN** setup fails within the readiness budget in total, not per attempt

#### Scenario: Slow launch on a just-booted simulator
- **WHEN** the simulator takes 100 seconds to launch the runner, which then answers within seconds
- **THEN** setup succeeds with the default budget, and the launch is not stopped and started again

#### Scenario: Launch that never finishes
- **WHEN** the simulator has not launched the runner within the launch limit
- **THEN** setup fails, saying the runner did not start

#### Scenario: The timeout says how to wait longer
- **WHEN** a driver is not ready within its readiness budget
- **THEN** the error names `APOLLO_READINESS_TIMEOUT_MS` and the value to set it above

#### Scenario: Budget of a real iOS device
- **WHEN** `APOLLO_READINESS_TIMEOUT_MS` is set and the device is a real iPhone or iPad
- **THEN** that value is the readiness budget, in place of the 120 seconds

### Requirement: Resource cleanup
A driver SHALL release port forwards, recordings and temp files on success, failure and SIGINT.

#### Scenario: Ctrl-C during setup
- **WHEN** the user presses Ctrl-C while the driver installs
- **THEN** no adb forward or temp file remains

### Requirement: Device leases
The pool SHALL give each device to at most one test at a time and SHALL release it when the test ends for any reason.

#### Scenario: Two shards
- **WHEN** two shards ask for Android devices and two are free
- **THEN** each shard gets a different device

#### Scenario: Stale lock seen by many runners at once
- **WHEN** several runner processes find the same lock left by a dead process at the same moment
- **THEN** exactly one of them takes the device

#### Scenario: Holder stopped while holding a device
- **WHEN** the process holding a device lock is stopped (SIGSTOP, sleep) and misses heartbeats, and its start time is known
- **THEN** no other runner takes the device; where the lock is taken anyway, the holder's lease signal aborts on its next heartbeat and its driver stops driving the device

#### Scenario: No usable device
- **WHEN** the only matching device is unauthorized or shut down
- **THEN** acquire fails at once and names the reason instead of waiting

### Requirement: Driver identity
The host SHALL drive only a driver it launched: every RPC carries a per-session token the driver checks, and after readiness the driver SHALL report the device it serves, which the host verifies.

#### Scenario: Port taken by another runner
- **WHEN** another runner process holds the forward or the loopback port this driver picked
- **THEN** the driver moves to another port or fails with `identity_mismatch`, and never drives the other runner's device

### Requirement: Helper install consent
The host SHALL install the driver helpers only with explicit consent and only when their SHA-256 matches the value pinned at build time.

#### Scenario: Unpinned or modified helper
- **WHEN** a helper APK or runner bundle has a different hash than the pinned one, or no pinned hash while unverified helpers are not explicitly allowed
- **THEN** setup fails with `install_failed` before anything is installed

### Requirement: Stable screen wait
`waitForStable` SHALL poll screenshots until two consecutive hashes match or the cap is reached, and SHALL report which happened.

#### Scenario: Animation never stops
- **WHEN** the screen keeps changing
- **THEN** the wait returns at the cap with `stable: false`

### Requirement: Android app checks before install
Before installing the app under test on Android, the host SHALL read the APK's manifest and native libraries and
SHALL refuse the install, before any device command, naming every problem: not an installable APK (`.aab`, `.apks`,
split APK, a base APK that requires its splits), a minimum SDK above the device's API level, no native code for the device's ABIs, or a package name that
differs from the expected one or is not a valid app id.

#### Scenario: App bundle instead of an APK
- **WHEN** the app file is an `.aab` bundle
- **THEN** the install is refused with a message saying a bundle cannot be installed directly and an APK is needed

#### Scenario: App needs a newer Android
- **WHEN** the APK's minSdkVersion is 35 and the device has API level 34
- **THEN** the install is refused with a message naming both levels, and no adb command runs

#### Scenario: Native code for another CPU
- **WHEN** the APK has native libraries only for `x86_64` and the device supports `arm64-v8a` and `armeabi-v7a`
- **THEN** the install is refused with a message naming both lists

#### Scenario: Obfuscated manifest
- **WHEN** the manifest's attribute names were stripped by a resource shrinker
- **THEN** the version and SDK values are still read by their framework attribute ids

#### Scenario: Base APK of a split set
- **WHEN** the APK's manifest sets `isSplitRequired`, `requiredSplitTypes` or the Play splits-required meta-data
- **THEN** the install is refused with a message to build a universal APK

### Requirement: Typed text arrives whole
On Android, `input_text` SHALL leave what the app makes of the whole text at the cursor or selection, or fail. A long text SHALL NOT be typed key by key into an empty field. A wrong order SHALL be set right. Missing characters SHALL be typed once more, unless the app may have acted on the text; those dropped twice stay out. If none arrives, it SHALL be typed again, then fail. A default put back by clearing SHALL be typed over. Text cut by a length limit SHALL fail with counts only.

#### Scenario: Long text
- **WHEN** the agent types a 109-character text into an empty field
- **THEN** the field holds all 109 characters

#### Scenario: A key is lost
- **WHEN** the second key typed into an empty field does not arrive, so that `qa@example.com` reads `q@example.com`
- **THEN** the field holds `qa@example.com`

#### Scenario: The field refuses a character
- **WHEN** the agent types `qa@example.com` into an empty field that refuses every typed `a`
- **THEN** the field holds `q@exmple.com` and the text is not set past the field's rule

#### Scenario: Emptying the field moves focus
- **WHEN** characters are missing and the field moves focus away when it is emptied to type again
- **THEN** the action fails, and nothing is typed into the other field

#### Scenario: Emptying the field puts a value back
- **WHEN** characters are missing and the field fills itself with a default when emptied to type again
- **THEN** the driver selects the default and types over it, so the field's key rules still apply

#### Scenario: Clearing puts a default back
- **WHEN** the agent types with `clear` into a field that fills itself with a default when emptied
- **THEN** the field holds only what was typed, and the action fails when the default cannot be selected and the text lands next to it

#### Scenario: Clearing leaves a prefix
- **WHEN** the agent types with `clear` into a field that puts a prefix back over the first keys typed over it
- **THEN** the field holds the prefix followed by the whole text, or the text alone when the text starts with the prefix

#### Scenario: The field takes the start of the text
- **WHEN** the field sends what stands before a line break, or makes a tag of what stands before a comma, and holds only the rest
- **THEN** the driver does not type again

#### Scenario: A text with a line break loses characters
- **WHEN** characters other than line breaks and spaces at the end are missing from a text with a line break
- **THEN** the action fails, and nothing is typed again

#### Scenario: No field has focus
- **WHEN** no field has focus as the agent types, and one holds the text or part of it afterwards
- **THEN** keys out of order are set right, and from API 26 the action fails when only part of the text, but more than half, is there

#### Scenario: No character arrives
- **WHEN** the field reads as before and reports no change of its text
- **THEN** the driver types once more, and the action fails when nothing arrives again

#### Scenario: The field takes the text and empties itself
- **WHEN** a code field submits and empties itself once it has all its characters
- **THEN** the driver does not type again

#### Scenario: A field that holds text
- **WHEN** a key is lost while typing into a field that already holds text
- **THEN** the driver puts the field back as it was and types again

#### Scenario: A password field
- **WHEN** a password field shows fewer characters than were typed into it
- **THEN** the driver types again, judging by their number, and fails when the field already held text

#### Scenario: The field cannot be cleared
- **WHEN** characters are missing and the field refuses to be emptied, or claims to be emptied and then set and changes nothing
- **THEN** the action fails with how many characters arrived

#### Scenario: The field ignores or cuts the set text
- **WHEN** the driver sets the text and the field says it did, but still reads as before or keeps only the start up to its limit
- **THEN** the action fails with counts only

#### Scenario: The field strips characters
- **WHEN** a key is lost in a field that removes spaces, so that the field reads the same once the whole text is set
- **THEN** the field is emptied and set again, and the action succeeds with the field's form of the text

#### Scenario: The app formats the text
- **WHEN** the field adds or changes characters as they are typed, as a phone number mask does
- **THEN** the driver leaves the field as the app made it

#### Scenario: Field limits the length
- **WHEN** the agent types 10 characters into an empty field that allows at most 6
- **THEN** the action fails saying the field kept only the first 6 of the 10 characters, and the field holds the first 6

#### Scenario: Focus moves on
- **WHEN** the field moves focus to the next field while the agent types (a code split over several boxes)
- **THEN** the driver does not check or change either field

### Requirement: Ids on wrapper nodes reach the control
An id on a node that carries nothing else (no text, label, hint, state or interaction flag) SHALL move to a node that directly follows it in document order with exactly its bounds, within its own subtree or its parent's: among that run of nodes, stopping at one with an id of its own, the first with a text, label, hint, checked state or editable flag.

#### Scenario: Flutter Semantics identifier on a checkbox
- **WHEN** a Flutter app wraps a `CheckboxListTile` in `Semantics(identifier: 'remember')`
- **THEN** `checked: "id:remember"` reads the checkbox's state on Android and iOS

### Requirement: Nodes that repeat their parent count once
A node that only repeats its parent (the same role, text, label, hint, bounds and state, and no id of its own) SHALL be left out of selector matches and of the element list.

#### Scenario: React Native text on iOS
- **WHEN** React Native's new architecture reports a `<Text>` as a text element with a child exactly like it
- **THEN** the text is listed once and `text_equals` on it is not ambiguous

### Requirement: iOS screenshot size
The iOS driver SHALL send every screenshot (an observation's, a stability poll's, a stream frame's) with a long edge of at most 1568 pixels: a capture within that limit as it is, a larger one scaled to a long edge of 1568 pixels, its other edge scaled by the same factor and rounded to the nearest pixel, drawn with high-quality interpolation. The same capture SHALL give the same bytes.

#### Scenario: iPhone 16
- **WHEN** an iOS simulator whose screen is 1179 x 2556 pixels (393 x 852 points) is observed
- **THEN** the screenshot is 723 x 1568 pixels

#### Scenario: Landscape
- **WHEN** the same device is observed in landscape
- **THEN** the screenshot is 1568 x 723 pixels

#### Scenario: Screen within the limit
- **WHEN** the screen is 750 x 1334 pixels
- **THEN** the screenshot is sent at 750 x 1334 pixels, encoded as before

#### Scenario: Stability poll
- **WHEN** `waitForStable` polls an iOS device whose screen does not change
- **THEN** each polled screenshot has the size the observation's screenshot has, and two in a row have the same bytes

### Requirement: Screen size is not the image size
A screenshot SHALL show the whole screen at a pixel size the driver chooses. The screen size reported with it SHALL stay in the units of taps and element bounds (points on iOS, pixels on Android), and no consumer SHALL take the image's pixel size for the screen size or a fixed multiple of it.

#### Scenario: Scaled screenshot
- **WHEN** the iOS driver sends a 723 x 1568 pixel screenshot of a 393 x 852 point screen
- **THEN** the reported screen size is 393 x 852, and element bounds and taps are in those points

#### Scenario: Point on a screenshot
- **WHEN** the grounder points at something on a screenshot
- **THEN** its answer is normalised per axis and converted with the reported screen size, so the tap lands on the same spot whatever the image's pixel size

### Requirement: Runner installed at every session
The host SHALL install its own iOS runner on a simulator every time a session starts, before launching it, so a session never uses a runner left by an earlier build.

#### Scenario: Simulator with an older runner
- **WHEN** a session starts on a simulator that has a runner from an earlier build
- **THEN** the host's runner is installed over it before it is launched, and the session's screenshots follow the current size rule

### Requirement: Launch arguments reach the app
`launch_app` `args` SHALL reach the app: on Android as String intent extras, on iOS as `-key value` launch arguments, with the text unchanged. The Android driver SHALL fail the action for an argument it cannot put in the intent, naming its key and type and not its value, and SHALL NOT start the app without it.

#### Scenario: Android arguments
- **WHEN** `launch_app` carries `args` on Android
- **THEN** the app's intent holds each as a String extra with the same text

#### Scenario: Unsupported type
- **WHEN** the Android driver is sent an argument of a type it does not know
- **THEN** the launch fails naming the key and the type

#### Scenario: iOS arguments
- **WHEN** `launch_app` carries `args` on iOS
- **THEN** the app is started with `-key value` for each
