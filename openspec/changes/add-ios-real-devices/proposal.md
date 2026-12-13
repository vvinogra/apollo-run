## Why

finalrun-agent runs iOS on simulators only (no real devices, no `.ipa`), and google/artemis has no iOS driver at all
(its unmerged PR #175 sketches WebDriverAgent and devicectl). Teams ship to real iPhones, and some bugs (signing,
push, performance, hardware) only show up there. finalrun-agent #103 and #112 also asked to validate an app file's
metadata before installing it; both were closed without merging.

## What Changes

- Decide the real-device transport (ADR `docs/adr/0001-ios-real-device-transport.md`): our own XCUITest runner,
  started with `xcodebuild test-without-building`, reached through an `iproxy` loopback forward, managed with
  `devicectl`.
- Discover paired iOS devices with `devicectl` and report them as `kind: 'physical'`.
- Add an `IosDeviceDriver` adapter that implements the `Driver` contract for real devices.
- Validate `.ipa` and `.app` metadata (bundle id, device or simulator build, minimum OS) before installing, and add an
  app install entry point to the iOS adapters.
- Document signing, provisioning and a manual real-device checklist.

## Out of scope

- Video recording on real devices (no supported capture path).
- Android APK metadata validation (follow-up bead).
- Starting XCTest without Xcode (private testmanagerd protocol), Wi-Fi-only devices without usbmux, and cloud device
  farms.
- Wiring app install into `appolo run`: the CLI is owned by another change; this change provides the driver API.

## Capabilities

### New Capabilities

- `ios-real-devices`

## Impact

`packages/devices` (new `ios/devicectl.ts`, `ios/IosDeviceDriver.ts`, `ios/app-metadata.ts`, discovery and default
pool), `drivers/ios` (runner reports the device id it was started for), `scripts/build-drivers-ios.sh` (device build),
`docs/`. Tracked in beads under epic `appolo-a2g`.
