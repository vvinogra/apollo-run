## ADDED Requirements

### Requirement: Real device discovery
The device list SHALL include paired physical iOS devices found with `devicectl`, with `kind: 'physical'`, and SHALL
mark a device `ready` only when it is paired, connected and has Developer Mode enabled.

#### Scenario: Phone without Developer Mode
- **WHEN** a paired iPhone is connected but Developer Mode is off
- **THEN** discovery lists it as not ready and the pool does not lease it

#### Scenario: Xcode tools missing
- **WHEN** `xcrun devicectl` is not installed
- **THEN** discovery returns no physical iOS devices and does not fail

### Requirement: Same runner on devices and simulators
Real iOS devices SHALL be driven by the same XCUITest runner and gRPC protocol as simulators, started with
`xcodebuild test-without-building` and reached through a loopback port forward, with the session token and the device
id checked after readiness.

#### Scenario: Forward reaches another device
- **WHEN** the runner behind the forwarded port reports a different device id
- **THEN** setup fails with cause `identity_mismatch`

#### Scenario: Runner never starts
- **WHEN** `xcodebuild` exits before the runner answers
- **THEN** setup fails with cause `process_exited` and the xcodebuild output tail in the message, and the forward and
  processes are stopped

### Requirement: Honest device actions
An action that has no equivalent on a real device SHALL fail with a `DriverActionError` that names the action and the
reason, and SHALL NOT report success.

#### Scenario: Simulated location on a phone
- **WHEN** a test asks for `set_location` on a real device
- **THEN** the step fails with an error saying the action is not supported on real iOS devices

### Requirement: App metadata validation before install
Before installing an app on an iOS simulator or device, the host SHALL read the app's `Info.plist` and SHALL refuse
the install, with a message naming the problem, when the file is not a valid `.ipa` or `.app`, the build targets the
other kind of device (simulator vs device), or the app's minimum OS version is above the device's OS version
(finalrun-agent #103, #112).

#### Scenario: Simulator build on a phone
- **WHEN** a `.app` built for `iphonesimulator` is installed on a physical iPhone
- **THEN** the install is refused before any device command runs

#### Scenario: Minimum OS too high
- **WHEN** the app needs iOS 18.0 and the device runs iOS 17.5
- **THEN** the install is refused and the message names both versions

#### Scenario: Bundle id mismatch
- **WHEN** the caller expects bundle id `com.example.app` and the file contains `com.example.other`
- **THEN** the install is refused

### Requirement: Signing stays with the user
The repository SHALL document how to sign the runner and the app for a device and SHALL NOT store signing
certificates, provisioning profiles or team ids.

#### Scenario: Building the device runner
- **WHEN** a user builds the runner for a device without setting a development team
- **THEN** the build script stops with a message that names the variable to set
