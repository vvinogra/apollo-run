## Context

The simulator adapter (`IosSimulatorDriver`) and the native runner exist. The ADR in
`docs/adr/0001-ios-real-device-transport.md` compares WebDriverAgent with our own runner and picks our own runner.

Supported versions: macOS with Xcode 15 or newer (devicectl), and devices on iOS/iPadOS 17 or newer (CoreDevice;
devicectl does not list older devices). libimobiledevice 1.3.0 or newer for `iproxy` and `idevicesyslog`.

## Goals / Non-Goals

**Goals:** run the same tests on a USB-connected, paired iPhone or iPad with the same agent, selectors and reports;
fail early and clearly when the device or the app file cannot work; keep the host's security rules (argument arrays,
loopback bind, session token, consent and checksums for helpers).

**Non-Goals:** video recording on devices, Wi-Fi-only devices (usbmux needs a cable), devices below iOS 17, device
farms.

## Decisions

- **One device id.** `DeviceInfo.id` is `hardwareProperties.udid` from devicectl (the usbmux UDID, e.g.
  `00008110-…`), not the CoreDevice `identifier`. The same value goes to `devicectl --device`,
  `xcodebuild -destination id=`, `iproxy -u` and the runner's `appoloDeviceId`.
- **Discovery readiness.** Only `hardwareProperties.reality == "physical"` devices with platform iOS (iPadOS reports
  iOS). A device is `ready` when `connectionProperties.pairingState == "paired"`,
  `connectionProperties.transportType == "wired"` and `deviceProperties.developerModeStatus == "enabled"`. The tunnel
  state is not required, because devicectl brings the tunnel up on demand. Not paired → `unauthorized`; anything else
  (Wi-Fi only, Developer Mode off or unknown, missing fields) → `offline`. A device below iOS 17 is never `ready`.
- **Starting the runner.** For each session the host writes a private copy (mode 0600, in the driver's temp dir) of
  the `.xctestrun` produced by the device build, with `port`, `appoloToken` and `appoloDeviceId` added to the test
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
  `devicectl device info processes` and terminates any whose executable is inside the runner bundle
  (`devicectl device process terminate --pid`). Killing `xcodebuild` alone does not always end the runner.
- **Device management:** `devicectl` for listing devices, installing (`.ipa` or `.app`), uninstalling, listing apps
  and processes. Its JSON goes to a private temp file (`--json-output <file>`), which is read and deleted.
- **App metadata:** a small zip reader and a binary/XML plist parser in TypeScript (no new dependencies) read
  `Payload/*.app/Info.plist` from an `.ipa` or `Info.plist` from an `.app`. The check runs on every OS, so it is unit
  tested on Linux. `installApp(path, { expectedBundleId })` on both iOS adapters validates first.
- **Logs.** `idevicesyslog -u <udid>` streams the device log to the capture file. If it is missing, log capture fails
  with a named `DriverActionError`.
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
| `launch_app` with `clearState` | uninstall and reinstall when this driver installed the app from a file; otherwise `DriverActionError` |
| `launch_app` with `permissions`, `set_permissions` | `DriverActionError` (no `simctl privacy`; XCTest can only reset, not grant) |
| `set_location` | `DriverActionError` (follow-up: `XCUIDevice.location` in the runner) |
| `startRecording` | `DriverActionError` (no supported capture path) |
| `startLogCapture` | `idevicesyslog` |

## Risks / Trade-offs

- `xcodebuild` start-up is slow; the readiness budget for devices is larger (default 120 s) and shared across one
  restart, as for simulators.
- Common start failures (device locked, developer profile not trusted, Developer Disk Image not mounted, signing
  errors) surface as `process_exited` with xcodebuild's output tail; known messages are mapped to a hint, and
  `docs/ios-real-devices.md` lists them under troubleshooting.
- `devicectl` JSON is not a stable public schema: the parser reads only the fields it needs and treats missing ones as
  "not ready" instead of crashing.
- No real device in CI: covered by fakes, a macOS compile of the device build, and a manual checklist.
