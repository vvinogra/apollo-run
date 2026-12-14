## Context

The simulator adapter (`IosSimulatorDriver`) and the native runner exist. The ADR in
`docs/adr/0001-ios-real-device-transport.md` compares WebDriverAgent with our own runner and picks our own runner.

Supported versions: macOS with Xcode 15 or newer (devicectl), and devices on iOS/iPadOS 18 or newer: the runner's
`IPHONEOS_DEPLOYMENT_TARGET` is 18.0 (devicectl itself lists iOS 17+ devices). libusbmuxd 2.0.2 or newer for `iproxy` and libimobiledevice 1.3.0 or
newer for `idevicesyslog` (Homebrew `libimobiledevice` installs both).

## Goals / Non-Goals

**Goals:** run the same tests on a USB-connected, paired iPhone or iPad with the same agent, selectors and reports;
fail early and clearly when the device or the app file cannot work; keep the host's security rules (argument arrays,
loopback bind, session token, consent and checksums for helpers).

**Non-Goals:** video recording on devices, Wi-Fi-only devices (usbmux needs a cable), devices below iOS 18, device
farms.

## Decisions

- **One device id.** `DeviceInfo.id` is `hardwareProperties.udid` from devicectl (the usbmux UDID, e.g.
  `00008110-…`), not the CoreDevice `identifier`. The same value goes to `devicectl --device`,
  `xcodebuild -destination id=`, `iproxy -u` and the runner's `appoloDeviceId`.
- **Discovery readiness.** Only `hardwareProperties.reality == "physical"` devices with platform iOS (iPadOS reports
  iOS). A device is `ready` when `connectionProperties.pairingState == "paired"`,
  `connectionProperties.transportType == "wired"` and `deviceProperties.developerModeStatus` is not `"disabled"`
  (devicectl can leave it out while the tunnel is down; if Developer Mode is really off, xcodebuild fails at start
  with a hint). The tunnel
  state is not required, because devicectl brings the tunnel up on demand. Not paired → `unauthorized`; below iOS 18 →
  `unsupported` (the runner cannot install there, so the pool fails at once instead of waiting); Wi-Fi only or
  Developer Mode off → `needs_action` (also not waited for: a person must act), with a `stateReason`. Devices without a transport (paired once, not connected)
  are left out. The default pool lists physical devices only once the device runner build exists, and warns once
  per process when devicectl fails.
- **Starting the runner.** For each session the host writes a private copy (mode 0600, in the driver's temp dir) of
  the `.xctestrun` produced by the device build. Because the copy lives elsewhere, every `__TESTROOT__` (which
  xcodebuild resolves to the directory of the `.xctestrun` file) and every relative path is resolved against the
  absolute build-products directory (`__TESTHOST__`-relative paths stay as they are; xcodebuild resolves them from
  the test host). Both FormatVersion 1 (one dict per test target at the top level) and
  FormatVersion 2 (`TestConfigurations[].TestTargets[]`) are handled. The copy has `port`, `appoloToken` and `appoloDeviceId` added to the test
  target's `EnvironmentVariables` and `TestingEnvironmentVariables`. It runs
  `xcodebuild test-without-building -xctestrun <copy> -destination id=<udid> -resultBundlePath <temp>`. Writing the
  values into the `.xctestrun` does not depend on `TEST_RUNNER_*` forwarding, which has been unreliable in some Xcode
  versions; the temp dir, with the token, is deleted on cleanup. The per-session result bundle path lets two devices
  run at once.
- **Ports.** The host port comes from the shared `PortAllocator`. The device port is chosen per session from a
  private range, so a runner left over from an earlier session never answers on the new one.
- **Forward.** `iproxy -s 127.0.0.1 <hostPort>:<devicePort> -u <udid>`. If iproxy exits, setup fails with
  `DriverNotReadyError` reason `process_exited` and iproxy's output tail.
- **Leftover runners.** Before starting and on cleanup, the host lists processes with
  `devicectl device info processes` and terminates any whose executable path contains the runner
  bundle's path on the device, which comes from the runner app's `url` in `devicectl device info apps` (matched by its
  bundle id, `app.appolo.iosUITests.xctrunner`), with `devicectl device process terminate --pid`. Killing `xcodebuild` alone does not always end the runner.
- **Device management:** `devicectl` for listing devices, installing (`.ipa` or `.app`), uninstalling, listing apps
  and processes. Its JSON goes to a private temp file (`--json-output <file>`), which is read and deleted.
- **App metadata:** a small zip reader and a binary/XML plist parser in TypeScript (no new dependencies) read
  `Payload/*.app/Info.plist` from an `.ipa` or `Info.plist` from an `.app`. The check runs on every OS, so it is unit
  tested on Linux. `installApp(path, { expectedBundleId })` on both iOS adapters validates first.
- **Logs.** `idevicesyslog -u <udid>` streams the device log to the capture file. If it is missing, log capture fails
  with a named `DriverActionError`.
- **Readiness through the forward.** iproxy accepts a host connection before the device port listens and then
  closes it, so the readiness poll treats connection resets and early EOF as "not ready yet", not as a failure.
- **Checksums.** The user signs the device runner, so its hash cannot be pinned in the repo. The build writes the
  sidecar manifest as for simulators; it only catches products that changed or got corrupted between build and run.
- **Identity.** After readiness the host checks the session token (gRPC `UNAUTHENTICATED` → `identity_mismatch`) and
  the device id the runner reports. The id is the one the host passed in, so it proves which session started the
  runner, not which hardware it runs on; the per-UDID forward is what ties the port to the device.

### Device behaviour of host-side actions

On the simulator these actions run on the host through simctl. On a device:

| Action | Device behaviour |
| --- | --- |
| `deep_link` | runner `OpenDeepLink` (after `assertDeepLink`) |
| `set_appearance` | runner `SetAppearance` |
| `set_locale` | runner `SetLocale` (applies to apps launched from then on) |
| `kill_app` | runner `KillApp` (`XCUIApplication.terminate`) |
| `launch_app` | runner `LaunchApp`; then installed app ids are re-sent from `devicectl device info apps` |
| `launch_app` with `clearState` | uninstall and reinstall when this driver installed the app from a file, or adopted (`adoptInstalledApp`, no device command) the install an earlier lease's driver made from a file in the same run (the pool creates a driver per lease); otherwise `DriverActionError`. Keychain items survive a reinstall on iOS, as on the simulator path |
| `launch_app` with `permissions`, `set_permissions` | `DriverActionError` (no `simctl privacy`; XCTest can only reset, not grant) |
| `set_location` | runner `SetLocation` (`XCUIDevice.location`, iOS 16.4+); coordinates checked on the host first |
| `startRecording` | `DriverActionError` (no supported capture path) |
| `startLogCapture` | `idevicesyslog` |

## Risks / Trade-offs

- `xcodebuild` start-up is slow; the readiness budget for devices is larger (default 120 s) and shared across one
  restart, as for simulators.
- Common start failures (device locked, developer profile not trusted, Developer Disk Image not mounted, signing
  errors) surface as `process_exited` with xcodebuild's output tail; known messages are mapped to a hint (unit tested
  with output fixtures), and
  `docs/ios-real-devices.md` lists them under troubleshooting.
- `devicectl` JSON is not a stable public schema: the parser reads only the fields it needs and treats missing ones as
  "not ready" instead of crashing.
- No real device in CI: covered by fakes, a macOS compile of the device build, and a manual checklist.
