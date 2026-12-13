# ADR 0001: How appolo-run drives real iOS devices

- Status: accepted
- Date: 2026-12-13
- Bead: `appolo-a2g.1` (epic `appolo-a2g`), OpenSpec change `add-ios-real-devices`
- Upstream reference: google/artemis PR #175 (native iOS through simctl, WebDriverAgent and devicectl; not merged)

## Context

appolo-run drives iOS simulators with its own XCUITest runner (`drivers/ios/appolo-ios-test`), which serves the
gRPC protocol in `proto/appolo/driver.proto`. The host adapter (`IosSimulatorDriver`) installs the runner with
`simctl install`, starts it with `simctl launch`, and talks to it on `127.0.0.1:<port>` with a per-session token.

A real iPhone or iPad differs from a simulator in four ways that matter here:

1. **No simctl.** Install, launch, app listing and data containers need other tools.
2. **Code signing.** The runner and the app under test must be signed for the device with a development team and a
   provisioning profile. An unsigned simulator build does not install.
3. **XCTest needs Xcode to start it.** A UI test bundle on a device only runs inside an XCTest session that Xcode
   tooling starts (`xcodebuild test-without-building`, or the private testmanagerd protocol).
4. **The runner's loopback is the device's loopback.** `127.0.0.1` on the device is not reachable from the Mac.

We compared two ways to cover this.

### Option A: WebDriverAgent (Appium's runner)

WebDriverAgent (WDA, BSD-3) is the XCUITest runner Appium uses on real devices. It speaks W3C WebDriver over HTTP.

- For: years of real-device use; handles many device edge cases; prebuilt and documented signing flow.
- Against:
  - A second wire protocol and hierarchy format beside our gRPC driver. The agent, the selector engine and the
    replay cache would need an adapter for WDA's XML source, and every action would exist twice.
  - It still needs the same signing, the same `xcodebuild` start and the same port forward, so it saves none of the
    hard parts.
  - It is a large third-party dependency to vendor, sign and keep in step with Xcode releases.
  - Simulator and device would run different native code, so a bug fixed on one stays on the other.

### Option B: our own XCUITest runner, started with xcodebuild, managed with devicectl

Build the same `appolo-ios-test` runner for `iphoneos`, sign it with the user's team, and use Apple's tools:

- `xcrun devicectl list devices --json-output <file>`: discover paired devices (Xcode 15+). The hardware UDID, OS
  version, Developer Mode state and connection state are all in the JSON.
- `xcrun devicectl device install app --device <udid> <path>`: install the app under test (`.ipa` or `.app`).
- `xcrun devicectl device uninstall app --device <udid> <bundle id>` and `device info apps`: clear state by reinstall,
  and list installed apps for the runner's foreground detection.
- `xcodebuild test-without-building -xctestrun <file> -destination id=<udid>`: start the runner in an XCTest session.
  `TEST_RUNNER_<name>` variables reach the runner as `<name>`, so the port and session token stay out of `argv`.
- `iproxy <host port>:<device port> -u <udid>` (libimobiledevice, over usbmux): forward a Mac loopback port to the
  runner's loopback port on the device. The runner keeps binding `127.0.0.1` only.

- For: one native runner and one protocol for simulator and device; the agent, selectors, replay and reports work
  unchanged; devicectl and xcodebuild are Apple's supported tools; the security properties we already have (loopback
  bind, session token, identity check, consent and checksums for helpers) carry over.
- Against: `xcodebuild` start-up is slow (tens of seconds) and must stay alive for the session; `iproxy` is an extra
  host dependency (Homebrew `libimobiledevice`); video recording has no simctl equivalent.

### Transport alternatives considered inside option B

- **CoreDevice tunnel address (iOS 17+).** devicectl brings up an IPv6 tunnel to the device. The runner would have to
  bind a non-loopback interface, which also exposes it on the device's Wi-Fi network. The token makes that safe in
  principle, but traffic would be plaintext gRPC and the attack surface grows. Rejected for now; revisit if Apple
  documents a supported port-forward over the tunnel.
- **Private testmanagerd / DTX protocol** (as go-ios and pymobiledevice3 do) to start XCTest without Xcode.
  Rejected: undocumented, breaks with iOS releases, and much more code to own.

## Decision

**Option B.** Real devices use the same `appolo-ios-test` runner as simulators, started with
`xcodebuild test-without-building`, reached through an `iproxy` loopback forward, and managed with `devicectl`.

Details that follow from it:

- A new host adapter, `IosDeviceDriver`, implements the `Driver` contract beside `IosSimulatorDriver`. Discovery
  reports physical iOS devices with `kind: 'physical'`, and the default pool picks the adapter by `kind`.
- The runner reports the device id it was started for (`TEST_RUNNER_appoloDeviceId`), and the host still checks the
  session token and the id after readiness. The forward is bound to one UDID, so a mismatch means a stale forward.
- Every command is an argument array through the existing runner (`Runner`/`Spawner`); no shell strings.
- Actions that have no device equivalent fail with a named `DriverActionError` (for example simulator-only
  `set_location`, `simctl privacy` permissions and video recording); they never report a fake success.
- `launch_app` with `clearState` uninstalls and reinstalls the app when the driver installed it from a known file,
  and fails clearly otherwise; there is no data container to empty on a device.
- Before any install, the app file's metadata is checked against the target (finalrun-agent #103/#112): bundle id,
  device vs simulator build, minimum OS version against the device's OS.
- Signing stays with the user: the repo documents how to build and sign the runner with their team
  (`docs/ios-real-devices.md`) and never stores certificates or profiles.

## Consequences

- Cloud sessions and the Linux CI job cannot reach a real device. Unit tests cover the adapter with fake processes,
  the macOS CI job compiles the device build of the runner without signing, and a manual real-device checklist in
  `docs/ios-real-devices.md` is run before a release.
- `iproxy` and `idevicesyslog` (libimobiledevice) become documented requirements for real devices only.
- Video recording on real devices is out of scope until there is a supported capture path.
