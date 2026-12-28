# environment-actions Specification

## Purpose

Environment actions let a test change the device around the app, not only tap and type in it: biometric match and no-match (`biometric`), push notifications (`send_push`), network shaping (`set_network`), camera and gallery image injection (`inject_image`), and one-time codes from TOTP seeds or an email inbox. Authors call them through the `device:` DSL step; the model is offered only the safe ones, behind the run's allow flags, and secrets they use stay in the run's vault.

## Requirements

### Requirement: Biometric simulation
The driver SHALL simulate a biometric match or non-match on Android emulators reached by their own emulator-NNNN serial and on iOS simulators, and enroll biometrics on iOS simulators. Where a platform cannot do it the action SHALL fail with `DriverActionError` naming the reason.

#### Scenario: Face ID match on the simulator
- **WHEN** a test runs `device: { biometric: match }` on an iOS simulator
- **THEN** the match notification is posted through `simctl spawn <udid> notifyutil` with an argument array

#### Scenario: No finger enrolled on the emulator
- **WHEN** a test runs `biometric: match`, `no_match` or `enroll` on an Android emulator with no enrolled finger
- **THEN** the step fails with an error saying how to enroll a finger in the AVD

#### Scenario: Enroll on an emulator that has a finger
- **WHEN** a test runs `biometric: enroll` on an Android emulator whose finger 1 is enrolled
- **THEN** the step passes without sending a command

#### Scenario: Fingerprint on a physical Android device
- **WHEN** the device is not an emulator, or is reached by another serial
- **THEN** the step fails with an error saying it needs an emulator reached by its emulator-NNNN serial

### Requirement: Push notifications
The driver SHALL deliver a push notification with a title and body: on iOS simulators to the app under test with `simctl push` and the payload (at most 4 KB) on stdin; on Android either as a notification posted by the shell (notification UI only, no `data`) or, with `android_action`, as a broadcast with title, body and string data to the locked app's exported receiver.

#### Scenario: Simulator push
- **WHEN** a test runs `device: { push: { title: Hi, body: Sale } }` on iOS
- **THEN** `simctl push <udid> <bundle id> -` receives `{"aps":{"alert":{"title":"Hi","body":"Sale"},"sound":"default"}}` on stdin

#### Scenario: Broadcast outside the app
- **WHEN** an Android push names a broadcast action and the driver is locked to another app
- **THEN** the allowlist refuses it

### Requirement: Network conditions
The driver SHALL switch an Android device offline and back online, refusing offline on a serial reached over the network, and apply speed and latency presets on an emulator-NNNN serial. On iOS simulators it SHALL fail with an unsupported error.

#### Scenario: Offline banner
- **WHEN** a test runs `device: { network: offline }` then checks an offline banner
- **THEN** wifi and mobile data are disabled and the banner assertion runs on the new screen

#### Scenario: Offline while network capture is on
- **WHEN** capture is on and a test runs `network: offline`
- **THEN** the device proxy is cleared too, so requests fail instead of reaching the host through the adb tunnel

#### Scenario: Test ends while offline
- **WHEN** a test ends, fails or is aborted with the device offline or a link preset applied
- **THEN** the driver's cleanup turns wifi and data back on, restores the parked proxy if nothing replaced it, and resets the presets, so the next lease starts online

#### Scenario: Model asks to go offline without permission
- **WHEN** the planner picks `set_network` and the policy does not allow device settings
- **THEN** the action is refused and nothing reaches the device

### Requirement: Environment actions on a physical iPhone
On a physical iPhone or iPad the driver SHALL fail `biometric`, `set_network`, `inject_image` and `send_push` with a `DriverActionError` saying the action is not supported on ios physical devices. `otp` SHALL work there, since it needs nothing from the device.

#### Scenario: Biometric on a real iPhone
- **WHEN** a test runs `device: { biometric: match }` on a physical iPhone
- **THEN** the step fails with an error saying biometrics are not supported on ios physical devices

### Requirement: One-time codes
The runner SHALL obtain a one-time code from a TOTP seed or an email inbox and store it as a runtime secret named by `save_as`, visible only to that test run. The code, the seed and inbox API keys SHALL never appear in prompts, logs, events or reports.

#### Scenario: TOTP login
- **WHEN** a test runs `device: { otp: { totp: mfa_seed, save_as: code } }` and then types `${secrets.code}`
- **THEN** the device receives the current RFC 6238 code and every report shows `${secrets.code}`

#### Scenario: Email never arrives
- **WHEN** no matching email arrives before `timeout_s`
- **THEN** the step fails with a timeout that names the inbox but not its key

### Requirement: Camera and gallery images
The driver SHALL put a PNG or JPEG image in front of the Android emulator's virtual scene camera, and into the photo library on Android and iOS simulators. Paths SHALL be validated before any command runs.

#### Scenario: QR code on the emulator camera
- **WHEN** a test runs `device: { image: { file: qr.png, to: camera } }` on an Android emulator
- **THEN** `adb emu virtualscene-image wall <absolute path>` runs with a private checked copy of that file

#### Scenario: Image into the photo library
- **WHEN** a test runs `device: { image: { file: avatar.jpg, to: gallery } }`
- **THEN** on Android the copy is pushed under a content-hash name and the step waits until the media provider lists it, failing if it never does; on iOS it is added with `simctl addmedia`

#### Scenario: Camera where the emulator cannot read the file
- **WHEN** the target is `camera` on an Android device without an emulator-NNNN serial, or through a remote adb server
- **THEN** the step fails before any command runs

#### Scenario: Not an image
- **WHEN** the file is not a PNG or JPEG, is over 10 MB, or is not a regular file
- **THEN** the step fails before any command runs

#### Scenario: Camera on the iOS simulator
- **WHEN** the target is `camera` on iOS
- **THEN** the step fails and suggests `to: gallery`

### Requirement: Deterministic device steps
A `device:` step SHALL run without a model call and SHALL accept exactly one action key. Schema errors SHALL name the file and line.

#### Scenario: Two keys in one step
- **WHEN** a step is `{ device: { biometric: match, network: offline } }`
- **THEN** loading the test fails with an error naming the step

#### Scenario: Saved code used later
- **WHEN** a step `{ device: { otp: { totp: login_seed, save_as: code } } }` is followed by a step that types `${secrets.code}`
- **THEN** the code is typed on the device, and events, logs and the report show `${secrets.code}` instead of it

#### Scenario: Saved code used before it is saved
- **WHEN** a step uses `${secrets.code}` before the step that saves `code`
- **THEN** loading the test fails with an unknown-secret error naming that step

#### Scenario: Device steps and the replay cache
- **WHEN** a `device:` step of a recorded test is changed, added or removed
- **THEN** the steps before it replay and the steps after it run live

### Requirement: Simulated location and enrollment are undone
On an iOS simulator, a driver that set a location SHALL clear it on release, and one that enrolled Face ID or Touch ID on a simulator without enrollment SHALL remove the enrollment on release.

#### Scenario: Location in one test
- **WHEN** a test sets the location and ends
- **THEN** the simulator has no simulated location for the next test

#### Scenario: Enrollment that was already there
- **WHEN** a test runs `biometric: enroll` on a simulator that is already enrolled
- **THEN** the simulator stays enrolled after release

### Requirement: Portable permission names
Permission names SHALL mean the same on both platforms where the platform has the permission. A name a platform cannot set SHALL fail naming the ones it can, and the docs SHALL list which names work where.

#### Scenario: Name one platform lacks
- **WHEN** a test grants `notifications` on an iOS simulator
- **THEN** the step fails and lists the names the simulator takes

#### Scenario: Shared name
- **WHEN** a test grants `location_when_in_use` on Android
- **THEN** the fine and coarse location permissions are granted, and background location is not

### Requirement: A push step says how it was delivered
The message of a passed push step SHALL say the notification was sent to the app only when it was delivered to the app. On Android without `android_action` it SHALL say the shell posted a notification that does not reach the app.

#### Scenario: Android shell notification
- **WHEN** an Android push step has no `android_action`
- **THEN** the step's message says the notification was posted by the shell, not delivered to the app, and names `android_action`

#### Scenario: Delivered push
- **WHEN** a push goes to an iOS simulator, or to an Android receiver named by `android_action`
- **THEN** the step's message says it was sent to the app id

### Requirement: A push that cannot reach the app is announced
A `push` step without `android_action` that can run on Android SHALL be named in a warning when tests are listed and before a run, and a run in which only the shell posted it SHALL report a warning problem in its summary. Neither SHALL change a verdict or an exit code.

#### Scenario: Listing
- **WHEN** a test pushes without `android_action` and is not limited to iOS
- **THEN** `apollo-run list` and a dry run name the file and line in a warning

#### Scenario: Run on Android
- **WHEN** that test runs on Android and passes
- **THEN** the run exits 0 and its summary has a warning that the app never received the push

#### Scenario: A push Android refuses
- **WHEN** a push without `android_action` carries `data`, or its title or body starts with `-`, and it can run on Android
- **THEN** the warning says the step fails on Android, not that it passes
