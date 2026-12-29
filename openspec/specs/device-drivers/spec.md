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

#### Scenario: Port taken after the start
- **WHEN** another session's driver comes to answer on this driver's port, after its runner died or the adb server dropped its forward
- **THEN** a call refused for the token counts as a lost driver: the driver is restarted, on another port where that one is taken, and the restart leaves the other session's forward in place
- **AND** a refused read, the wait for a stable screen included, is made again, and a refused action fails without being replayed, since a restart may change the screen

### Requirement: Helper install consent
The host SHALL install the driver helpers only with explicit consent and only when their SHA-256 matches the value pinned at build time.

#### Scenario: Unpinned or modified helper
- **WHEN** a helper APK or runner bundle has a different hash than the pinned one, or no pinned hash while unverified helpers are not explicitly allowed
- **THEN** setup fails with `install_failed` before anything is installed

### Requirement: Stable screen wait
`waitForStable` SHALL wait until the screen stops changing or the cap is reached, and SHALL report which happened, how long it waited and how many frames it compared. With a driver that advertises `observe_when_stable` the wait SHALL run on the device in one call and its settled frame SHALL be the observation's screenshot; otherwise the host SHALL poll screenshots until two consecutive hashes match.

#### Scenario: Settled on the device
- **WHEN** the driver advertises `observe_when_stable` and the screen stops changing after an action
- **THEN** one driver call waits until the UI sent no accessibility event for 200 ms and two consecutive frames match, and returns that frame with the hierarchy

#### Scenario: Animation never stops
- **WHEN** the screen keeps changing
- **THEN** the wait returns at the cap with `stable: false`

#### Scenario: Blinking caret in a focused field
- **WHEN** the only change between frames is a text caret blinking, on a driver with `observe_when_stable`
- **THEN** the wait returns `stable: true` without waiting for the cap

#### Scenario: Driver without the RPC
- **WHEN** the driver does not advertise `observe_when_stable`, or answers it with UNIMPLEMENTED
- **THEN** the host polls screenshots as before and does not ask that driver again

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
- **WHEN** the field sends what stands before a line break, or makes a tag of what stands before a comma or a space, and holds only the rest
- **THEN** the driver does not type again

#### Scenario: A field drops characters of a text with a line break
- **WHEN** a field that filters or trims holds less than a text with a line break, which goes in in one go
- **THEN** the driver does not type again and leaves the field as the app made it

#### Scenario: A lost space or comma at the start
- **WHEN** what arrived lacks only spaces and commas at the start of the text, as ` world` typed after `hello` reads `world`
- **THEN** the driver types the text again

#### Scenario: A key is lost after a tag
- **WHEN** a tag field has made a tag of what stands before a comma or a space and a key typed after it is lost
- **THEN** the action fails with counts only, and nothing is typed again

#### Scenario: No field has focus
- **WHEN** no field has focus as the agent types, and text fields hold the text or part of it afterwards
- **THEN** what is new in them is judged together: keys out of order in one field are set right, and from API 26 the action fails when only part of the text is there, unless a line break or the field's own dropping of spaces, brackets, dashes, plus signs or commas explains it; a field that was not there before and holds half of the text or less is left alone

#### Scenario: No field has focus and nothing takes the text
- **WHEN** no field has focus as the agent types, no text field holds anything new and the screen looks as it did
- **THEN** the action fails with counts only

#### Scenario: No field has focus and the screen takes the keys
- **WHEN** no field has focus as the agent types, no text field holds anything new and the screen changes, as a game's or a terminal's does
- **THEN** the driver does not check the text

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

### Requirement: Screenshot and elements of the same screen
A settled observation from an Android driver with `observe_when_stable` SHALL hold a screenshot and an element tree of the same screen. When the screen changes while they are read, the driver SHALL read both again within the cap.

#### Scenario: A tap opens a screen slowly
- **WHEN** a tap's accessibility events end within a second and the new screen is drawn within half a second of the last one
- **THEN** the screenshot and the elements are both from the old screen or both from the new one

#### Scenario: Small updates that never stop
- **WHEN** a screen's accessibility events come less than 200 ms or more than half a second apart and its frames match
- **THEN** the wait returns `stable: true` before the cap plus one read

#### Scenario: Updates a few hundred milliseconds apart
- **WHEN** a screen's accessibility events come 200 to 500 ms apart and its frames match
- **THEN** the wait can end at its cap with `stable: false`, as its read of the elements waits for half a second without an event

#### Scenario: A screen that loads in steps
- **WHEN** a screen repaints several times and stops changing two seconds or more before the cap
- **THEN** the wait returns `stable: true`

#### Scenario: A single reading of a changing screen
- **WHEN** a wait with a cap too short to settle ends on a screen that keeps changing
- **THEN** the last read of the elements does not wait for a quiet screen

### Requirement: Repeated taps
A tap with `repeat` above 1 SHALL reach the app as that many taps at one point. A driver with `tap_repeat` SHALL make them from one request. Unless the request names a delay, less than 150 ms SHALL pass from one lift to the next touch. For a driver without it, the host SHALL send one request per tap.

#### Scenario: Double tap
- **WHEN** a step taps with `repeat: 2` on an Android emulator or an iOS simulator
- **THEN** the app receives two taps less than 150 ms apart and recognises a double tap

#### Scenario: Driver without the capability
- **WHEN** the running driver does not advertise `tap_repeat`
- **THEN** the host sends one tap request for each tap

### Requirement: Typing without shell processes
The Android driver SHALL NOT start a shell `input` process to type, paste or delete. It SHALL send typed characters, pastes and counted deletes as injected key events, and SHALL set the field's text in one call (`ACTION_SET_TEXT`) to clear a whole field and to put a long text into an empty one.

#### Scenario: Typing an email address
- **WHEN** the agent types `qa@example.com` into a focused field
- **THEN** the driver injects the key events itself and no `input text` command runs

### Requirement: iOS observation cost
The iOS driver SHALL settle on the device (`observe_when_stable`), SHALL look the foreground app up once per observation, and SHALL query SpringBoard for alerts, sheets and popovers in one query, fetching them only when one is shown.

#### Scenario: No system overlay
- **WHEN** an app screen is observed and SpringBoard shows no alert, sheet or popover
- **THEN** the observation makes one SpringBoard query and no alert, sheet or popover lookups

#### Scenario: Permission alert
- **WHEN** SpringBoard shows a permission alert
- **THEN** the alert is in the hierarchy as before

### Requirement: Input clear of the Home key's deadline
The Android driver SHALL NOT have a gesture, tap or key going on 500 ms after a Home key that it pressed, because Android may drop input at that moment. It SHALL wait only when the input would overlap that moment.

#### Scenario: Swipe right after Home
- **WHEN** a swipe is requested right after Home
- **THEN** the driver starts it once the deadline has passed, and Android does not refuse it

#### Scenario: Swipe after an observation
- **WHEN** a swipe is requested more than 600 ms after Home
- **THEN** it starts at once

### Requirement: Session settings are restored
A driver SHALL restore, when it is released, the appearance, language, rotation and app permissions its session changed, whether the test passed, failed or was interrupted. It SHALL NOT touch a setting the session did not change, or a device whose lease was lost. A setting that cannot be restored SHALL be reported as a release warning. On Ctrl-C, a driver that died SHALL first be replaced where a restore needs it, and what could not be restored SHALL be printed.

#### Scenario: Dark mode in one test
- **WHEN** a test switches the device to dark mode and passes
- **THEN** the appearance it had before the test is set again before the next test uses the device

#### Scenario: Language and rotation
- **WHEN** a test changes the language and rotates the device, then fails
- **THEN** the earlier languages and rotation are set again, and on iOS an app launched with the test's language is stopped

#### Scenario: Permission on Android
- **WHEN** a test grants a permission the app did not have
- **THEN** release returns it to its earlier state, granted or not and asked or never asked

#### Scenario: Permission on the iOS simulator
- **WHEN** a test grants or denies a permission
- **THEN** release resets it to not asked, since the simulator cannot report the earlier state

#### Scenario: Nothing changed
- **WHEN** a test changes no setting
- **THEN** release reads and writes none

#### Scenario: Ctrl-C after the runner died
- **WHEN** the iOS runner that must put the rotation back has died and the user presses Ctrl-C
- **THEN** a new runner puts it back, and a restore that fails is printed
- **AND** where the signal ends the process, waiting for that runner leaves time to clean up the rest

#### Scenario: A restore that fails on Ctrl-C
- **WHEN** a setting cannot be put back as `apollo-run run` is cancelled with Ctrl-C
- **THEN** it is reported once, by the release of the device

### Requirement: A permission reported granted is granted
A `set_permissions` grant that succeeds SHALL leave the app with the permission. Where the platform's own command reports a grant the app does not get, the driver SHALL finish it, or fail the action and name what to do instead.

#### Scenario: Photos on the iOS simulator
- **WHEN** a test grants `photos`
- **THEN** the app reads full access and is not asked
- **AND** where the grant cannot be finished, the action fails and says to allow it in the dialog

### Requirement: A hung iOS runner is replaced at release
On iOS, a runner that no longer answers at release SHALL be replaced when restores need it, and a changed language with no app launched in it SHALL start none.

#### Scenario: A hung runner at release
- **WHEN** the runner stopped answering and the session had changed the appearance
- **THEN** release starts another and restores the appearance

#### Scenario: A language changed and no app launched
- **WHEN** a real iPhone's session changed the language, launched nothing and its runner died
- **THEN** release starts no runner

### Requirement: iOS text clearing
On iOS, `input_text` with `clear` and `erase_text` without a count SHALL remove all text of the focused field, whatever its length and cursor position, and SHALL fail when they cannot confirm the field is empty; the empty line a web editor keeps is empty. `input_text` with `clear` SHALL NOT type when clearing failed. A given `count` SHALL delete exactly that many characters before the cursor.

#### Scenario: Retype with clear
- **WHEN** a field holds `wrong@example.com` and the test types `right@example.com` with `clear`
- **THEN** the field holds `right@example.com`

#### Scenario: Long text
- **WHEN** `erase_text` without a count runs on a field with more than 100 characters
- **THEN** the field is empty

#### Scenario: No field has focus
- **WHEN** `erase_text` without a count runs while no field has the keyboard
- **THEN** the action fails and says so

#### Scenario: A web editor
- **WHEN** `erase_text` without a count runs on a `contenteditable` editor, which then reads one line break
- **THEN** the action succeeds

### Requirement: iOS text needs a field
On iOS, `input_text` with text, `erase_text` with a count, and `press_key` with Return or Delete SHALL fail and say so where a text field is on screen and nothing is seen to have the keyboard. Where there is no field to tap either, as an input an app hides looks, they SHALL be sent, and the action SHALL note that nothing was seen to take them.

#### Scenario: Typing with nothing focused
- **WHEN** the agent types while a text field is on screen and nothing has the keyboard
- **THEN** the action fails and asks for a tap on the field

#### Scenario: An input the app hides
- **WHEN** the agent types into a hidden field that has the keyboard, with no keyboard up and no other field on screen
- **THEN** the text reaches it and the action notes that it saw nothing take it

### Requirement: iOS keys nothing is seen to take are said to be
With the home screen in front, typed keys SHALL NOT be refused, and SHALL carry the note that nothing was seen to take them unless a keyboard is up, the home screen's search included. On a screen too deep for XCTest to query, `input_text` SHALL carry it when a whole read shows neither a focused field nor a keyboard. A refusal to clear a field that cannot be read SHALL also say to erase a count of characters, for an input the app hides.

#### Scenario: Keys on the home screen
- **WHEN** the agent presses Return on the home screen with no keyboard up
- **THEN** the action notes that it saw nothing take it

#### Scenario: A home screen that does not say it is in front
- **WHEN** no installed app, SpringBoard included, says it is in front, as on iOS 18.5
- **THEN** the keys are judged as on the home screen

#### Scenario: Typing in the home screen's search
- **WHEN** the agent types while the search opened from the home screen has the keyboard
- **THEN** the action succeeds without the note

#### Scenario: Typing on a deep screen with nothing focused
- **WHEN** the agent types on a screen 90 views deep that shows no keyboard and has no focused field
- **THEN** the action notes that it saw nothing take the text

### Requirement: iOS back navigation
On iOS, `back` SHALL tap only a navigation bar's back button, and SHALL fail without tapping anything when none is on screen.

#### Scenario: Pushed screen
- **WHEN** `back` runs on a screen pushed onto a navigation stack
- **THEN** the previous screen is shown

#### Scenario: Other button first in the bar
- **WHEN** the navigation bar's first button is Cancel, Menu or a button on the right, and there is no back button
- **THEN** nothing is tapped and the action fails

### Requirement: Deferred effects are reported
When a driver accepts an action that takes effect only later, the result given to the agent and to an MCP host SHALL say so.

#### Scenario: iOS language change
- **WHEN** `set_locale` runs on iOS while the app is running
- **THEN** the step history and the `act_on_device` result say the app shows the language once it is launched again

### Requirement: Launch after clearing state
The Android driver SHALL NOT launch an app after `launch_app` with `clearState` while Android is still acting on the clear: taking the app's task down kills the app's processes, and a force-stop queued by the clear removes a screen started before it. Each wait for this SHALL be bounded: 10 s for screens to close, 5 s for the queued force-stop.

#### Scenario: Cleared while the app was open
- **WHEN** `launch_app` with `clearState` follows a step that left the app open
- **THEN** the driver force-stops the app and waits until no task holds a screen of it before it clears the data, and the launched app stays in front

#### Scenario: Cleared while another app's screen was on top
- **WHEN** the app's task also holds a screen of another app, such as a permission dialog or a picker
- **THEN** after clearing, the driver waits until the tasks that held the app hold no screen before it launches the app

#### Scenario: Cleared while the app was closed
- **WHEN** no task holds an activity of the app
- **THEN** the driver clears without waiting for any screen to close

#### Scenario: The clear's force-stop is still queued
- **WHEN** `pm clear` returns before the force-stop it queued has run, as on a busy device right after an install
- **THEN** the driver waits for that force-stop before it launches, and the launched screen stays

#### Scenario: A log that does not show force-stops
- **WHEN** the device log cannot be read, or lacks the line `pm clear` writes before it returns
- **THEN** the driver launches without waiting for the queued force-stop

### Requirement: Location mocking failures are reported
On Android, `set_location` SHALL fail with `DriverActionError` when the device did not accept the mock location, naming the reason, and SHALL NOT report success.

#### Scenario: Mock location not allowed
- **WHEN** the driver app is not allowed to mock locations and a test sets a location
- **THEN** the action fails and says the driver could not be allowed to mock locations

#### Scenario: Mocking allowed
- **WHEN** the driver app is allowed to mock locations
- **THEN** the action succeeds after the first mock location was posted

### Requirement: No unimplemented clipboard calls
The driver protocol SHALL NOT declare a clipboard call, since no driver implements one.

#### Scenario: Protocol
- **WHEN** `proto/apollo/driver.proto` is read
- **THEN** it declares neither `CopyText` nor `PasteText`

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

### Requirement: Launch starts a new process
`launch_app` SHALL start the app in a new process on Android and iOS, stopping a running one first, so nothing the app held only in memory survives it. Data the app stored SHALL survive unless `clearState` is asked for.

#### Scenario: A value kept only in memory
- **WHEN** the app is running, holds a value it never stored, and `launch_app` runs
- **THEN** the app starts without that value

### Requirement: A mocked location and added images are removed
When an Android session is released, the driver SHALL remove the mock location provider it added, put the mock location app-op back to what it was before the session set a location, delete the gallery images the session pushed, and put the default image back on an emulator camera the session showed an image to. A session that sets no location SHALL NOT change the app-op. A cleanup that fails SHALL be reported as a release warning. Nothing is restored after a lost lease.

#### Scenario: Location in one test
- **WHEN** a test sets a location and the session is released
- **THEN** the next test on the device does not see the mocked location

#### Scenario: Gallery image in one test
- **WHEN** a test adds an image to the gallery and the session is released
- **THEN** the image is neither in the media library nor on storage

#### Scenario: Camera image in one test
- **WHEN** a test shows an image to the emulator camera and the session is released
- **THEN** the camera shows its default image again

#### Scenario: A phone that refuses appops set
- **WHEN** `appops set` is refused, so a location step fails, and the session is released
- **THEN** the release reports no failure

#### Scenario: The driver died before release
- **WHEN** an Android test sets a location and the on-device driver dies before the session is released
- **THEN** the driver is started again and removes the mock location provider

### Requirement: Emulators attached over the network are recognised
Device discovery SHALL list an Android device whose properties say it is an emulator as an emulator, whatever its serial is. An action that needs the emulator console on a serial that is not emulator-NNNN, and `network: offline` on a serial reached over the network, SHALL be refused; for an emulator the error SHALL say it needs its own emulator-NNNN serial.

#### Scenario: adb connect
- **WHEN** an emulator is attached with `adb connect 127.0.0.1:5555`
- **THEN** it is listed as an emulator, and a fingerprint step on it says it needs the emulator's own serial

### Requirement: A uid-wide app-op override fails a location
On Android, `set_location` SHALL take a uid-wide mock location mode, when there is one, over the package's: unless that mode is `allow` (a stored `default` included), the action SHALL fail, name the mode and say how to clear it.

#### Scenario: Uid mode ignore
- **WHEN** `appops get` reports `Uid mode: MOCK_LOCATION: ignore` and `MOCK_LOCATION: allow`
- **THEN** `set_location` fails and no location is sent to the device

### Requirement: A quiet Android call keeps its connection
The Android driver SHALL accept the host's keepalive pings during a call, however long the call sends nothing.

#### Scenario: A call longer than half a minute
- **WHEN** a call to the driver takes 45 seconds
- **THEN** it returns its result and the connection stays open

### Requirement: iOS elements under the keyboard are not visible
The iOS driver SHALL mark an element of the app as not visible to the user when what of it is on the screen lies wholly inside the area the on-screen keyboard covers: the keyboard, and for a docked one everything below its top edge. The keyboard's own elements, anything whose on-screen part is only partly inside the area, and windows drawn above the keyboard SHALL stay visible.

#### Scenario: A button behind the keyboard
- **WHEN** a button sits at the bottom of the screen and the keyboard is up over it
- **THEN** `assert: visible` of the button fails and the agent's element list leaves it out

#### Scenario: Partly covered
- **WHEN** an element starts above the keyboard and reaches under it
- **THEN** it is visible

### Requirement: Typed text is checked on iOS
On iOS, after `input_text` into a focused text field the driver SHALL compare what the field holds with what it held before, and type lost or swapped characters once more in place of what arrived; a password field that held text fails instead. What the field does the same way twice SHALL stay. A field it cannot read, or one that moves the keyboard on, SHALL be left unchecked.

#### Scenario: A key is lost in a field with text
- **WHEN** the agent types ` world` after `hello` and one character does not arrive
- **THEN** the field holds `hello world`

#### Scenario: The app formats the text
- **WHEN** the field adds or changes characters as they are typed
- **THEN** the driver leaves the field as the app made it

#### Scenario: Focus arrives late
- **WHEN** the field takes the keyboard shortly after the action starts
- **THEN** the driver waits for it and types all of the text

### Requirement: Typing again repeats nothing
On iOS the driver SHALL NOT type again what the app may have acted on. These SHALL fail without typing again: a field holding only part of what followed the last space or comma; a multi-line field where a text with a line break lost more than line breaks; and a field holding a start of the text, two words or more, that also ends it, unless after a line break. Otherwise a field holding only what followed a line break, space or comma SHALL be left alone. CR LF SHALL be typed as one line break.

#### Scenario: A composer sends on return
- **WHEN** the field sends the first line at the line break and holds the second
- **THEN** that line is sent once and the action succeeds

#### Scenario: A tag field takes the first tag
- **WHEN** a comma or a space turns what was typed so far into a tag
- **THEN** each tag is added once

#### Scenario: A tag field keeps the space after the last comma
- **WHEN** the text ends in a comma and a space and the field holds only the space
- **THEN** each tag is added once

#### Scenario: A tag field loses a key in the last tag
- **WHEN** the tags before it were taken and one character of the last does not arrive
- **THEN** no tag is added twice and the action fails

#### Scenario: A key is lost in a text with a line break
- **WHEN** the agent types two lines into a multi-line field and one letter does not arrive
- **THEN** the text is not typed again and the action fails with the counts

#### Scenario: Return ends editing
- **WHEN** the field takes the trailing line break as "done" and holds the rest
- **THEN** the action succeeds

### Requirement: iOS fails a text it could not get in
`input_text` on iOS SHALL fail when a length limit cut the text short, and when a password field, read only as a count of characters, then holds fewer than were typed. A field that reads empty or as before, and a text that is not checked, SHALL be left alone, and the result of one that reads as before SHALL say so. The message SHALL carry counts and never the text.

#### Scenario: Field limits the length
- **WHEN** the agent types 10 characters into an empty field that allows at most 6
- **THEN** the action fails saying the field kept only the first 6 of the 10 characters

#### Scenario: A password field drops a character
- **WHEN** a password field takes 7 of the 8 characters typed, twice
- **THEN** the action fails with those counts

#### Scenario: Nothing arrives
- **WHEN** the field reads after typing as it did before
- **THEN** the action succeeds with a note saying so, and nothing is typed again

### Requirement: A quiet iOS call keeps its connection
The iOS runner SHALL accept the host's keepalive pings during a call, however long the call sends nothing.

#### Scenario: A call longer than half a minute
- **WHEN** a call to the runner takes 45 seconds
- **THEN** it returns its result and the connection stays open

### Requirement: A simulator recording is stopped only once it records
`startRecording` on an iOS simulator SHALL return once `simctl` says it records, waiting at most a few seconds for that. A stop SHALL NOT signal a recorder that has not said so until it does or 20 s more pass, and SHALL give it 30 s to write the video. A release SHALL end a recorder within 5 s. A test run and `record_screen` SHALL wait for a stop longer than the driver may take. A stop that is not clean SHALL say how the recorder ended.

#### Scenario: A slow machine
- **WHEN** `simctl` takes several seconds to start recording and the recording is stopped at once
- **THEN** it is signalled only after it records, and the video is written

#### Scenario: A slow write
- **WHEN** `simctl` takes 12 seconds to write the video out after the stop
- **THEN** the stop succeeds, and a test run keeps the video

#### Scenario: The slowest stop the driver allows
- **WHEN** a stop takes as long as the driver allows
- **THEN** a test run and `record_screen` keep the video

#### Scenario: A recorder that does not stop
- **WHEN** the driver is released while the recorder ignores the stop
- **THEN** the recorder is killed within 5 seconds

### Requirement: Deep iOS screens are read
The iOS driver SHALL read a view tree that XCTest cannot take in one snapshot in pieces, with each element's parent, attributes and bounds as a shallower screen would give them. It reads at most 200 pieces after the first; past that, or where a piece cannot be read, the tree ends there and the observation SHALL be marked as holding only part of the screen. Where no piece can be read, it SHALL give the windows, keyboard and alert that one read each holds, marked the same way.

#### Scenario: A screen 70 views deep
- **WHEN** the app's content sits under 70 nested views
- **THEN** the hierarchy holds the content, and `assert: visible` of a field on it passes

#### Scenario: More branches than are read
- **WHEN** a deep screen needs more than 200 further reads
- **THEN** the observation holds what was read and says it is only part of the screen

### Requirement: iOS Home waits for the app to leave
A Home press SHALL wait, up to 5 seconds, until XCTest no longer says that the app that was in front is in front, so that the next observation and the next keys are less often judged against it.

#### Scenario: A slow transition
- **WHEN** the agent presses Home and XCTest still says the app is in front
- **THEN** the press returns once it no longer says so, or after 5 seconds

### Requirement: The iOS runner starts on an iPad simulator
The iOS simulator runner SHALL be built with a launch screen, without which XCTest cannot put it in the background on an iPad, and under a bundle id of its own, so that what an iPad simulator remembers of a runner built without one does not reach it. A runner an older version left running under the earlier id SHALL be stopped at the start. A real device's runner SHALL keep the id it is signed under.

#### Scenario: A new iPad simulator
- **WHEN** a session starts on an iPad simulator that never ran the runner
- **THEN** the driver starts

#### Scenario: An iPad simulator that ran an older runner
- **WHEN** a session starts on an iPad simulator where a runner without a launch screen failed to start
- **THEN** the driver starts, without the simulator being erased

### Requirement: A runner XCTest cannot background is explained
Where XCTest cannot put the runner in the background, the start SHALL fail and say to restart the simulator first, as an open system dialog may cause it, and only then to erase it, saying what that deletes. It SHALL do so also with the default readiness budget.

#### Scenario: XCTest cannot background the runner
- **WHEN** XCTest reports it could not background the runner, 30 seconds after the runner started
- **THEN** the error says to shut the simulator down and boot it, and to erase it only if that does not help

### Requirement: An iOS action that XCTest cannot do leaves the runner up
The iOS driver SHALL keep serving after XCTest records a failure, other than from launching or switching apps. A tap, swipe, drag or long press SHALL NOT depend on XCTest finding an element. An action that does, and cannot, SHALL fail instead of retrying without end. On a screen too deep for that, back, pinch and dismissing the keyboard SHALL find their controls in the tree read in pieces and touch them there, and SHALL fail without touching when the tree cannot show what to touch.

#### Scenario: Swiping a deep screen
- **WHEN** the agent swipes on a screen 70 views deep
- **THEN** the swipe is made and the action returns

#### Scenario: Back on a deep screen
- **WHEN** the agent goes back on a pushed screen 90 views deep
- **THEN** the previous screen is shown

#### Scenario: No keyboard on a deep screen
- **WHEN** the agent hides the keyboard on a deep screen that shows none
- **THEN** the action succeeds

### Requirement: iOS touches land in an app drawn turned
The iOS driver SHALL touch the screen where the view tree places an element, in an app drawn in any orientation.

#### Scenario: A tap in a landscape-only app
- **WHEN** the app is drawn in landscape on a device held upright and the agent taps the back button where the tree has it
- **THEN** the app goes back

### Requirement: An iOS action XCTest records a failure for is answered as failed
The iOS driver SHALL answer as failed, with XCTest's reason, a Home press, `rotate`, back, pinch, deep link, or appearance or location change that XCTest records a failure for. A launch or a switch of app that XCTest cannot do SHALL fail and end the runner, so that the host starts it again, rather than leave it answering nothing.

#### Scenario: A deep link nothing opens on a real iPhone
- **WHEN** the agent opens a deep link and XCTest records that it could not
- **THEN** the action fails and gives XCTest's reason

#### Scenario: Launching an app that is not installed
- **WHEN** the agent launches an app that is not installed
- **THEN** the action fails and the next one is served

### Requirement: A failed iOS launch is recovered and explained
The iOS driver SHALL stop the app and replace the runner when a launch does not return in time. It SHALL say that the app is not installed when a launch failed for that, and otherwise pass on what XCTest said of why it could not open the app. An `act_on_device` call that launches an app SHALL be given longer than the launch's own limit, so that the recovery runs.

#### Scenario: An app that hangs as it starts
- **WHEN** the agent launches an app whose main thread never returns from starting
- **THEN** the action fails, and the next one is served

#### Scenario: An app that is not installed
- **WHEN** the agent launches a bundle id that is not installed
- **THEN** the action fails and says it is not installed

#### Scenario: An app that exits as it starts
- **WHEN** the agent launches an installed app that XCTest reports as having exited
- **THEN** the error says that it could not be launched and gives XCTest's reason

### Requirement: Apple's apps on a real iPhone are looked for among all apps
To deal with a launch of one of Apple's apps on a real iPhone, the driver SHALL ask for all apps, and SHALL stop a hung one that is listed. Of one that is still not listed it SHALL say the app may not be installed.

#### Scenario: A hung system app
- **WHEN** the launch of a system app that is listed does not return in time
- **THEN** the app is stopped and the runner replaced

#### Scenario: A system app that is not listed
- **WHEN** the launch of one of Apple's apps that no list names takes the driver with it
- **THEN** the error says it may not be installed

### Requirement: A restarted iOS runner keeps what its session set
A runner that replaces another of the same driver SHALL keep the locale it was told, and what the appearance and orientation were before the first change. On a real iPhone the simulated location the session set SHALL be set again on it, and the call that needed the runner SHALL fail when it cannot be.

#### Scenario: A restart between a change and its restore
- **WHEN** the runner is replaced after it set the appearance or orientation
- **THEN** putting it back gives the value from before the change

#### Scenario: A location over a restart on a real iPhone
- **WHEN** the runner is replaced after the session set a location
- **THEN** the location is set on the new runner before the call goes on

### Requirement: A network serial offers no network switch
An Android driver whose device is reached over the network (an `adb connect` address or a wireless debugging serial) SHALL list `set_network` among the actions the device cannot do.

#### Scenario: Wireless debugging
- **WHEN** the leased Android device's serial is `192.168.1.20:5555`
- **THEN** the planner is not offered `set_network`

#### Scenario: A USB device
- **WHEN** the leased Android device's serial is a USB serial
- **THEN** `set_network` stays offered

### Requirement: Text that arrived twice is not a success
On Android, `input_text` SHALL wait for a field to stop changing before it judges what arrived, so that keys still on their way are not typed again. A field that holds keys of the text before or after the whole text SHALL be set to the text, or the action SHALL fail with counts only. This is not asked of a password field, which shows only a length, nor of a text with a line break.

#### Scenario: Keys are late
- **WHEN** only `qa@` of `qa@example.com` has arrived when the driver first reads, and the rest follows
- **THEN** nothing is typed again and the field holds `qa@example.com`

#### Scenario: The start arrives twice
- **WHEN** the field reads `qa@qa@example.com` after `qa@example.com` was typed
- **THEN** the driver sets the text, and the field holds `qa@example.com`

#### Scenario: Keys arrive again after the text
- **WHEN** the field reads `qa@example.comqa@` after `qa@example.com` was typed
- **THEN** the driver sets the text, and the field holds `qa@example.com`

#### Scenario: The app cuts the text after it showed whole
- **WHEN** a second typing reads whole and the field then holds less of it
- **THEN** the driver does not type or set it again

#### Scenario: The field does not take the text set
- **WHEN** keys arrived twice and the field refuses to have the text set
- **THEN** the action fails with counts only

### Requirement: Typed text is checked on iOS as far as it can be
A tab, a delete character and, for a one-line field, a line break end what can be read back from a field. The iOS driver SHALL check the text before such a key, send the key on its own, wait for the keyboard's focus to settle, and check what follows in the field that then has the keyboard. Where no field that can be read has it, the rest SHALL be sent unchecked. A screen too deep for XCTest to find the focused field SHALL be checked from the tree read in pieces.

#### Scenario: A form moved through with tabs
- **WHEN** the agent types a name, a tab and an email, and a character of the name does not arrive
- **THEN** the name is made whole before the tab is typed

#### Scenario: The next field keeps only part
- **WHEN** the agent types a name, a Return and seven characters, and Return moves to a field that takes five
- **THEN** the action fails and says that of what followed only five of seven characters were kept

#### Scenario: A field on a deep screen
- **WHEN** the agent types into a field under 90 nested views
- **THEN** the field is checked as on any other screen

### Requirement: An iOS launch the caller gave up on is recovered
When the caller gives up on a launch and the runner does not answer, the iOS driver SHALL end the app and replace the runner before it serves the next call.

#### Scenario: The caller stops waiting
- **WHEN** a launch that hangs is cancelled before the launch's own limit
- **THEN** the app is ended and the runner replaced, and the next call is served

### Requirement: A driver lost while restoring is replaced
A driver that dies or stops answering while release restores settings through it SHALL be replaced and the restore made again. Ctrl-C during a release SHALL wait for the restore under way. Once a replacement fails during release, no other SHALL be tried. After Ctrl-C this applies where the process goes on, and what needs no driver SHALL NOT wait for it; a second Ctrl-C ends the wait within 1 s, for a driver that hangs too. A process the signal ends has no time to start a driver.

#### Scenario: A driver dies during a restore
- **WHEN** the driver dies as release puts the orientation back
- **THEN** another driver is started and puts it back

#### Scenario: No replacement starts
- **WHEN** two settings need the driver and no new one can start
- **THEN** one replacement is tried, and release reports what stayed changed

#### Scenario: A second Ctrl-C while a driver is replaced
- **WHEN** the driver that must put a setting back has died, and the user presses Ctrl-C twice during `apollo-run run`
- **THEN** the settings that need no driver were put back at the first, and the second ends the wait for the driver and releases the rest

#### Scenario: A second Ctrl-C while a driver hangs
- **WHEN** the driver does not answer as it puts a setting back, and the user presses Ctrl-C twice during `apollo-run run`
- **THEN** the driver is waited for at most 1 s more and then stopped with the rest, and each setting that stayed changed is printed

### Requirement: Saved password dots are not taken for typed text
On Android, when `input_text` started with no field focused, a password field that shows as many dots as before SHALL count as typed into only when it has the focus. When no field holds anything new, the only filled password field, if focused, SHALL be judged by all its dots where they are more than half of the text and fewer than it has besides spaces and punctuation a field may drop; from API 26, for a text without a tab or line break.

#### Scenario: A saved password beside the field typed into
- **WHEN** a field took only part of the text and an untouched password field without focus shows as many dots as the text has characters
- **THEN** the password is not taken for the text

#### Scenario: The keys replace a saved password
- **WHEN** the focused password field showed 8 dots and shows 5 after `abcdef` was typed, with nothing new anywhere else
- **THEN** from API 26 the action fails with counts only

#### Scenario: As many dots as before
- **WHEN** the focused password field shows 5 dots, as before, after `abcdef` was typed, with nothing new anywhere else
- **THEN** from API 26 the action fails with counts only

### Requirement: A number filled from the right is not failed
On Android, when `input_text` started with no field focused, a field that showed a number with a separator SHALL hold a typed number when it shows the same separator with as many digits after it, and its digits are the old ones followed by the typed ones, or the typed ones alone where these do not start with the old ones, leading zeros aside. A typed decimal part SHALL count only where the field shows as many digits, at most two.

#### Scenario: A field that fills from the right
- **WHEN** a field reading `0.00` reads `5.00` after `500` was typed
- **THEN** the action succeeds

#### Scenario: The keys replace what such a field held
- **WHEN** a field reading `12.00` reads `5.00` after `500` was typed
- **THEN** the action succeeds

#### Scenario: A key is lost in such a field
- **WHEN** a field reading `0.00` reads `0.50` after `500` was typed
- **THEN** from API 26 the action fails with counts only

#### Scenario: A separator moves
- **WHEN** a field reading `0` reads `.125` after `1.25` was typed
- **THEN** it is not taken for filled from the right, and the driver sets the text

### Requirement: A second typing short of one or two keys is set right
After `input_text` on Android typed a text a second time, a field holding a start of the text and then all of it but one key SHALL be set to the text, or the action SHALL fail with counts only. So SHALL one holding two keys or more of the start and then all but two of a text of five keys or more, unless it differs only in characters other than letters and digits, or that rest is itself a start of the text. Password fields and texts with a line break are not asked.

#### Scenario: The first try arrives ahead of a second one that lost a key
- **WHEN** the field reads `qa@q@example.com` after `qa@example.com` was typed twice
- **THEN** the driver sets the text, and the field holds `qa@example.com`

#### Scenario: The second try lost two keys
- **WHEN** the field reads `qa@q@exmple.com` after `qa@example.com` was typed twice
- **THEN** the driver sets the text, and the field holds `qa@example.com`

#### Scenario: A field doubles a mark
- **WHEN** the field reads `00  a1 b0` after `00 a1 b0` was typed twice
- **THEN** the field is left as it is

#### Scenario: A field adds a prefix of its own and cuts the end
- **WHEN** the field reads `+1+155501` after `+15550100` was typed twice
- **THEN** the field is left as it is

### Requirement: A second Ctrl-C leaves no runner running
After a second Ctrl-C during `apollo-run run`, a runner or port-forward process the run started that does not exit on SIGTERM SHALL get SIGKILL within 300 ms. Before the run exits, each process a driver runs (runner, port forward, screen recorder, log stream) that is still running SHALL get SIGKILL, also where the cleanup has not reached it. The exit SHALL NOT wait for this. No process the run did not start SHALL be signalled.

#### Scenario: The runner ignores SIGTERM
- **WHEN** the runner does not exit on SIGTERM and the user presses Ctrl-C twice
- **THEN** it is killed within 300 ms of SIGTERM, not at the end of its usual grace

#### Scenario: The cleanup has not reached the runner
- **WHEN** the second Ctrl-C ends the run while the cleanup still waits for something before the runner
- **THEN** the runner is killed before the process exits

#### Scenario: A recording is still on
- **WHEN** the second Ctrl-C ends the run while a screen recorder or a log stream still runs
- **THEN** it is killed before the process exits

### Requirement: An Android recording asks the same adb server
apollo-run SHALL start `scrcpy` so that its `adb` asks the server apollo-run's own commands ask. When apollo-run passes `-H` or `-P`, `scrcpy` SHALL get the same in `ANDROID_ADB_SERVER_ADDRESS` and `ANDROID_ADB_SERVER_PORT`, without `ADB_SERVER_SOCKET`. For a server on another computer, a recording that fails, or writes no video, SHALL fail saying that the server is on another computer.

#### Scenario: A port beside a socket
- **WHEN** a recording starts with `ADB_SERVER_SOCKET` naming one server and `ANDROID_ADB_SERVER_PORT` set
- **THEN** `scrcpy` gets the port and no `ADB_SERVER_SOCKET`

#### Scenario: A host named by ADB_SERVER_HOST
- **WHEN** a recording starts with `ADB_SERVER_HOST` set
- **THEN** `scrcpy` gets that host in `ANDROID_ADB_SERVER_ADDRESS`

#### Scenario: A recorder that gives up behind a server on another computer
- **WHEN** `scrcpy` fails and the server counts as on another computer
- **THEN** the error names that computer and says to run apollo-run on it

#### Scenario: A stop before the recorder has given up
- **WHEN** a recording through a server on another computer stops cleanly with no video file
- **THEN** stopping fails, saying no video was written and why

### Requirement: apollo-run runs one adb
apollo-run SHALL run `adb` by the full path of `$ANDROID_HOME/platform-tools/adb`, else `$ANDROID_SDK_ROOT`'s, else the one on `PATH`, and SHALL give that path to a program that runs `adb` itself (`ADB` for `scrcpy`). Every `adb` process SHALL get the environment by which apollo-run judged where the server is.

#### Scenario: A recording with an SDK adb
- **WHEN** `ANDROID_HOME` has an `adb` and `PATH` has another
- **THEN** `scrcpy` gets the SDK's `adb` in `ADB`

#### Scenario: A recording with the adb on PATH
- **WHEN** neither SDK variable is set
- **THEN** `scrcpy` gets the full path of the `adb` on `PATH`

### Requirement: The driver's forwarded port is reached on this computer
apollo-run SHALL connect to the Android driver on `127.0.0.1`, never through an HTTP proxy. When the driver does not answer and the adb server counts as on another computer, or lists that forward while nothing listens on the port here (a tunneled server), the error SHALL say first to run apollo-run where the server runs, then that `adb forward` opened its port elsewhere.

#### Scenario: Nothing answers behind a server on another computer
- **WHEN** `ADB_SERVER_HOST` is `10.0.0.2` and nothing answers on the driver's port
- **THEN** the error names that computer, the port and `127.0.0.1`

#### Scenario: A tunneled server
- **WHEN** the server counts as local, lists the forward, and nothing listens on its port here
- **THEN** the error says the server seems to be reached through a tunnel, and to run apollo-run where it runs

#### Scenario: A message cut at 200 characters
- **WHEN** such an error is shown in a progress line or in `summary.md`
- **THEN** what to do is in the part shown

#### Scenario: A proxy in the environment
- **WHEN** `http_proxy` is set
- **THEN** the driver is still reached directly

### Requirement: Settle wait ends at its cap
A settle wait on an Android driver with `observe_when_stable` SHALL end at its cap. Past it, the driver SHALL wait for a quiet screen only up to half a second before each read of the elements; the rest of the call SHALL be the time that capturing, reading and encoding take.

#### Scenario: A screen that is never idle
- **WHEN** a screen reports changes all the time and the cap is 5 s
- **THEN** once the cap is used up, each read of the elements waits half a second for quiet and no longer

#### Scenario: Events during a long poll
- **WHEN** events arrive between two frames taken long apart
- **THEN** the driver learns within a fraction of a second that the screen was not quiet

### Requirement: An element read waits briefly for a quiet screen
An Android driver SHALL wait at most two seconds for a quiet screen before it reads the elements for a `GetScreenshotAndHierarchy` or `GetHierarchy` call, and then read them. The wait one call makes SHALL NOT change how long another call's wait lasts.

#### Scenario: An animation that never ends
- **WHEN** a screen reports changes all the time and the host calls `GetScreenshotAndHierarchy`
- **THEN** the driver reads the elements after two seconds

#### Scenario: Two settle waits at once
- **WHEN** two settle waits with different caps run on one device
- **THEN** each read of the elements waits no longer than its own call allows

### Requirement: A second Ctrl-C waits for a release under way
A second Ctrl-C during `apollo-run run` SHALL wait for a device release already under way as for one it starts itself, at most 2 s in all, before the run exits.

#### Scenario: A release is under way
- **WHEN** a device is being released and the user presses Ctrl-C a second time
- **THEN** the run exits once that release has ended, or after 2 s

### Requirement: Keys on a screen that is never idle
An Android driver SHALL wait for a quiet screen for 5 s at most before Home, which no app sees, and before the Back that closes the keyboard, whose effect it checks. A Back action SHALL still wait up to 10 s, so that an app which ignores Back while it loads can finish.

#### Scenario: Home on a screen that is never idle
- **WHEN** Home is asked on a screen whose accessibility events never stop for half a second
- **THEN** the key is sent after 5 s of waiting and not 10

#### Scenario: Back while a screen loads
- **WHEN** Back is asked while an app that ignores it is still loading, for less than 10 s
- **THEN** the key is sent after the screen is quiet

#### Scenario: A keyboard that closes by itself
- **WHEN** the keyboard closes during the wait before hiding it
- **THEN** no Back is sent

### Requirement: An adb command that timed out says so
When an `adb` command does not finish within its time limit, the error SHALL say that it timed out and after how long.

#### Scenario: A server that does not answer
- **WHEN** listing the devices of an adb server that does not answer reaches its time limit
- **THEN** the error says `timed out after` and the number of seconds

### Requirement: This computer's own name is not another computer
An adb server SHALL count as on this computer when it is named by a loopback address, this computer's host name exactly, one of this computer's addresses, or a Unix socket. Any other name, also one made from the host name, SHALL count as another computer.

#### Scenario: Own name or address
- **WHEN** `ANDROID_ADB_SERVER_ADDRESS` is what `hostname` prints, or an address of this computer
- **THEN** its devices are `ready` and `run --dry-run` counts them

#### Scenario: A name made from the host name
- **WHEN** `ADB_SERVER_HOST` is the host name with `.local` added
- **THEN** the server counts as on another computer

### Requirement: A remote server's device is the last choice
The pool SHALL lease a device of an adb server that counts as remote only when no other matching device can be leased, also while another is busy. It SHALL still lease it when it is the only match or is asked for by id.

#### Scenario: A test with no platform
- **WHEN** a remote server's Android device and a booted iOS simulator are connected
- **THEN** the test runs on the simulator

#### Scenario: A role that needs Android
- **WHEN** a role's platform is `android` and only a remote server has one
- **THEN** that device is leased

### Requirement: A password typed twice is not a success
On Android, when `input_text` typed into a password field a second time and it then shows twice as many characters as were typed, the action SHALL fail with counts only and SHALL NOT write to the field again.

#### Scenario: The first try arrives after all
- **WHEN** the first try into a password field arrives along with the second one
- **THEN** the action fails with counts only, and the text is not set

#### Scenario: A password field that formats its value
- **WHEN** it shows more characters than were typed, but not twice as many
- **THEN** the field is left alone

### Requirement: A failure after two tries says the field may hold the text twice
On Android, when `input_text` typed a text a second time and the field still shows no change, the error SHALL say that it was typed twice and may be there twice.

#### Scenario: A field that draws its own text
- **WHEN** neither try changes what the field reads
- **THEN** the error tells to look at the field before typing again

### Requirement: Blind typing that no field was seen to hold says so
On Android, when `input_text` started with no field focused and passes without a field seen to hold the text, the action SHALL note that. The note SHALL NOT mark the action unseen, so a replay counts it.

#### Scenario: A screen that takes the keys itself
- **WHEN** the screen changes and no field holds anything new, as in a game
- **THEN** the action succeeds with the note

#### Scenario: A field holds the text
- **WHEN** a field that took focus holds the whole text
- **THEN** the action has no note

### Requirement: A cancel ends the command an operation waits on
A driver operation SHALL end the `adb` or `simctl` command it waits on when the operation is cancelled. Cleanups, restores and a command whose output alone names what it created SHALL run to their end, within their time limits. Clearing the log before a capture, which cannot be cancelled, SHALL give up after 15 seconds.

#### Scenario: A cancelled start
- **WHEN** a run is cancelled while a driver start waits on a command
- **THEN** the command ends at once

### Requirement: iOS toolbar buttons are listed
An element of no size inside a toolbar SHALL NOT take what it holds out of the iOS element tree.

#### Scenario: Done over the keyboard on iOS 26
- **WHEN** a field with a toolbar over its keyboard has the focus on iOS 26
- **THEN** the toolbar's Done button is listed once, with its bounds

### Requirement: A listing finds out a tunneled adb server
A listing made to tell a user of the devices SHALL forward a port adb chooses on one ready device of a server that counts as local, try it on this computer and remove the forward. The server SHALL count as tunneled only when the port refuses a connection while the server still lists the forward. A listing made to lease SHALL NOT do this.

#### Scenario: A server on this computer
- **WHEN** the forwarded port accepts a connection
- **THEN** the server is not counted as tunneled and the forward is removed

#### Scenario: In doubt
- **WHEN** the forward fails, or the server no longer lists it
- **THEN** the server is not counted as tunneled

#### Scenario: A check that was killed
- **WHEN** a forward of an earlier check is left and its process is gone
- **THEN** the next check removes it, and no other forward

### Requirement: A terminal signal reaches only apollo-run
On macOS and Linux, the processes a driver keeps running (instrumentation, runner, recorders, log streams) SHALL NOT receive the signal a terminal sends to the job of `apollo-run`. They SHALL NOT outlive it when it exits, or when SIGINT, SIGTERM, SIGHUP or SIGQUIT ends it.

#### Scenario: Ctrl-C after a change of language
- **WHEN** a test changed the language and permissions and the user presses Ctrl-C in the terminal
- **THEN** the driver still runs and puts both back

#### Scenario: The host is killed by a signal nothing handles
- **WHEN** a stop signal ends the process that started a driver
- **THEN** what the driver kept running ends too

### Requirement: A driver that cannot change the device is replaced
An Android driver that lost its instrumentation or its UiAutomation connection SHALL be replaced before a restore that needs it, and SHALL NOT report a permission change it cannot read back as done. Rotation SHALL be restored again once the driver stopped, and SHALL be reported when it stays changed.

#### Scenario: The instrumentation exited mid-run
- **WHEN** `am instrument` ended during a run that changed the language
- **THEN** release starts another driver, which puts the language back

#### Scenario: Auto-rotate after a rotation
- **WHEN** a test rotated the device and passed
- **THEN** auto-rotate is as before after the driver stopped

### Requirement: A forced exit says what was not restored
An exit that does not wait for a device release SHALL print each restore that failed or did not finish, and that the driver on the device may still be running.

#### Scenario: A slow device and a second Ctrl-C
- **WHEN** a restore has not finished when the second signal's time runs out
- **THEN** `apollo-run run` and `mcp serve` print it before they exit
