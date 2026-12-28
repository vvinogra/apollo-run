# ios-real-devices Specification

## Purpose

Run tests on USB-connected iPhones and iPads with the same runner, agent and reports as on simulators: discovery, the runner's start and identity, app installs with metadata checks, honest device actions, and signing kept out of the repository.

## Requirements

### Requirement: Real device discovery
The device list SHALL include physical iOS devices found with `devicectl`, with `kind: 'physical'` and the hardware
UDID as id, and SHALL mark a device `ready` only when it is paired, connected by cable, does not report Developer Mode
as disabled and runs iOS/iPadOS 18 or newer.

#### Scenario: Phone without Developer Mode
- **WHEN** a paired iPhone is connected by cable but Developer Mode is off
- **THEN** discovery lists it as `needs_action` with the reason, and an acquire fails at once instead of waiting

#### Scenario: Paired over Wi-Fi only
- **WHEN** a paired iPhone with Developer Mode on is reachable only over the local network
- **THEN** discovery lists it as `needs_action` (connect a cable), and an acquire fails at once instead of waiting

#### Scenario: Cabled phone whose tunnel is down
- **WHEN** a paired iPhone is connected by cable and its CoreDevice tunnel is disconnected, so devicectl does not report
  its Developer Mode state
- **THEN** discovery lists it as `ready`

#### Scenario: Not paired
- **WHEN** a connected iPhone has not trusted this Mac
- **THEN** discovery lists it as `unauthorized`

#### Scenario: iOS too old for the runner
- **WHEN** a paired, cabled iPhone with Developer Mode on runs iOS 17.5
- **THEN** discovery lists it as `unsupported` with the reason, and an acquire fails at once instead of waiting for it

#### Scenario: Paired before but not connected now
- **WHEN** devicectl lists a phone that was paired once but is not connected
- **THEN** discovery leaves it out

#### Scenario: Xcode tools missing
- **WHEN** `xcrun devicectl` is not installed
- **THEN** discovery returns no physical iOS devices and does not fail

### Requirement: Same runner on devices and simulators
Real iOS devices SHALL be driven by the same XCUITest runner and gRPC protocol as simulators, started with
`xcodebuild test-without-building` and reached through a loopback port forward, with the session token and the device
id checked after readiness. The port, token and device id SHALL reach the runner through a per-session `.xctestrun`
copy, never through command-line arguments.

#### Scenario: Forward reaches another session's runner
- **WHEN** the runner behind the forwarded port rejects this session's token or reports another device id
- **THEN** setup fails with `DriverNotReadyError` reason `identity_mismatch`

#### Scenario: Runner never starts
- **WHEN** `xcodebuild` exits before the runner answers
- **THEN** setup fails with `DriverNotReadyError` reason `process_exited` and the xcodebuild output tail in the message,
  and a hint when the output matches a known cause (device locked, developer profile not trusted, Developer Disk
  Image not mounted, signing), and the forward, the processes and the session's temp files are removed

#### Scenario: Paths in the session copy
- **WHEN** the host writes the per-session `.xctestrun` copy
- **THEN** it contains no `__TESTROOT__` placeholder, and every path that is neither absolute nor `__TESTHOST__`-relative
  is resolved against the build-products directory

#### Scenario: Runner left over from an earlier session
- **WHEN** a runner process from an earlier session is still running on the device
- **THEN** it is terminated before the new runner starts

#### Scenario: Token not on the command line
- **WHEN** the host starts xcodebuild and iproxy
- **THEN** neither argument list contains the session token

### Requirement: Honest device actions
Each action the simulator adapter handles on the host SHALL have a defined device behaviour (a runner RPC, a host tool
command or an error). An action with no device equivalent SHALL fail with a `DriverActionError` that names the action
and says it is not supported on real iOS devices, and SHALL NOT report success.

#### Scenario: Granting a permission on a phone
- **WHEN** a test asks for `set_permissions` with `camera: grant` on a real device
- **THEN** the step fails with a `DriverActionError` saying the action is not supported on real iOS devices

#### Scenario: Deep link on a phone
- **WHEN** a test opens a deep link on a real device
- **THEN** the link goes to the runner's `OpenDeepLink` RPC, not to simctl

#### Scenario: Location on a phone
- **WHEN** a test sets the location to valid coordinates on a real device
- **THEN** the runner's `SetLocation` RPC sets it with `XCUIDevice.location`; coordinates out of range fail on the host
  without reaching the runner

### Requirement: Clear state on a device
`launch_app` with `clearState` on a real device SHALL uninstall and reinstall the app when the driver installed it from
a file, or adopted an install that an earlier lease's driver made from a file in the same run, and SHALL fail with a
`DriverActionError` otherwise. Adopting an install SHALL run no device command.

#### Scenario: App installed by the driver
- **WHEN** the driver installed `com.example.app` from an `.ipa` and a test launches it with `clearState`
- **THEN** the app is uninstalled and installed again from that file before launch

#### Scenario: Later lease adopts the run's install
- **WHEN** an earlier lease's driver installed `com.example.app` from an `.ipa` in this run, a later lease's new driver
  adopts that install, and a test on the later lease launches the app with `clearState`
- **THEN** adopting runs no device command, and the app is uninstalled and installed again from that `.ipa` before launch

#### Scenario: App not installed by the driver
- **WHEN** a test launches a preinstalled app with `clearState` on a real device
- **THEN** the step fails with a `DriverActionError` that says how to make clearState work

### Requirement: Device log capture
Log capture on a real device SHALL stream `idevicesyslog` output to the capture file, and SHALL fail with a named
error when `idevicesyslog` is not installed.

#### Scenario: idevicesyslog missing
- **WHEN** log capture starts on a real device and `idevicesyslog` is not on the PATH
- **THEN** it fails with a `DriverActionError` that names the missing tool

### Requirement: App metadata validation before install
Before installing the app under test on an iOS simulator or device, the host SHALL read the app's `Info.plist` and SHALL refuse
the install, with a message naming the problem, when the file is not a valid `.ipa` or `.app`, the build targets the
other kind of device (simulator vs device), the app's minimum OS version is above the device's OS version, or the
bundle id differs from the expected one or is not a valid app id.

#### Scenario: Simulator build on a phone
- **WHEN** a `.app` built for `iphonesimulator` is installed on a physical iPhone
- **THEN** the install is refused before any device command runs

#### Scenario: Minimum OS too high
- **WHEN** the app needs iOS 26.0 and the device runs iOS 18.5
- **THEN** the install is refused and the message names both versions

#### Scenario: Bundle id mismatch
- **WHEN** the caller expects bundle id `com.example.app` and the file contains `com.example.other`
- **THEN** the install is refused

#### Scenario: Bundle id that is not an app id
- **WHEN** the file's bundle id is `com.example.app;rm`
- **THEN** the install is refused before any device command runs

#### Scenario: Corrupt archive
- **WHEN** the `.ipa` is truncated or has no `Payload/*.app/Info.plist`
- **THEN** the install is refused with a message saying the file is not a valid iOS app

### Requirement: Signing stays with the user
The repository SHALL document how to sign the runner and the app for a device and SHALL NOT store signing
certificates, provisioning profiles or a development team id.

#### Scenario: Building the device runner
- **WHEN** a user builds the runner for a device without setting a development team
- **THEN** the build script stops with a message that names the variable to set

#### Scenario: Signing material committed by mistake
- **WHEN** a commit adds a `.mobileprovision`, `.p12` or `.cer` file, or a non-empty `DEVELOPMENT_TEAM` in the Xcode
  project
- **THEN** CI fails

### Requirement: The runner is told the apps that may be in front
On a real device the driver SHALL tell the runner the app ids of the run's environment (or of an MCP device session), the ids it launched or installed, the apps `devicectl` lists and a short list of system apps, so that any of them in front is read as itself and not as the home screen.

#### Scenario: A deep link opens Safari
- **WHEN** a test's deep link brings Safari to the front on an iPhone
- **THEN** the screen read is Safari's

#### Scenario: A store install named by the environment
- **WHEN** the app under test is in no list `devicectl` returns, and the environment names its app id
- **THEN** the runner is told that id before the first step
