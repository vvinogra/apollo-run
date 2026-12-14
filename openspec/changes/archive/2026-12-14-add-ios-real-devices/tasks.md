<!-- Beads epic: appolo-a2g (`bd show appolo-a2g`); each task group below names its bead. -->

## 1. Transport decision (appolo-a2g.1)

- [x] 1.1 ADR comparing WebDriverAgent with our runner + devicectl + xcodebuild (`docs/adr/0001-ios-real-device-transport.md`)
- [x] 1.2 Test: `npm run spec:validate` passes for this change

## 2. Device tools and discovery (appolo-a2g.1)

- [x] 2.1 `Devicectl` wrapper (list devices, install, uninstall, list apps and processes, terminate) with JSON through a private temp file
- [x] 2.2 Discovery of physical iOS devices (opt-in `iosDevices` until group 4 wires the adapter): hardware UDID as id, readiness from pairing, wired transport and Developer Mode, iOS 18+
- [x] 2.3 Tests: parser fixtures (identifier differs from udid, tunnel down, Wi-Fi only, not paired, Developer Mode off, old iOS), missing tool, temp file removed

## 3. App metadata validation (appolo-a2g.3)

- [x] 3.1 Zip reader and plist parser (binary and XML) without new dependencies
- [x] 3.2 `readIosAppMetadata` and `validateIosApp` for `.ipa` and `.app`
- [x] 3.3 `installApp` on the iOS simulator adapter that validates first
- [x] 3.4 Tests: generated `.ipa` and `.app` fixtures, wrong platform, min OS, bundle id, corrupt and truncated files

## 4. Real device adapter (appolo-a2g.1)

- [x] 4.1 Runner reports the device id from `appoloDeviceId` when not on a simulator
- [x] 4.2 `IosDeviceDriver`: per-session `.xctestrun` copy (absolute paths, FormatVersion 1 and 2), hints for known xcodebuild failures, xcodebuild start, iproxy forward, leftover runner cleanup, readiness, identity, restart, cleanup
- [x] 4.3 Device behaviour table from design.md: runner RPCs, clear state by reinstall, `installApp`, log capture with idevicesyslog, `DriverActionError` for unsupported actions
- [x] 4.4 Default pool picks the adapter by device kind; discovery includes devices on macOS
- [x] 4.5 Tests: `.xctestrun` rewrite fixtures, xcodebuild output hint fixtures, forward resets before the runner listens, fake processes for setup, xcodebuild and iproxy exits, identity mismatch, leftover runner, token never in argv, cleanup on abort, each row of the behaviour table

## 5. Signing, provisioning and checklist (appolo-a2g.2)

- [x] 5.1 `scripts/build-drivers-ios.sh --device` with `APPOLO_IOS_TEAM_ID`, writing the `.xctestrun` and checksums
- [x] 5.2 `docs/ios-real-devices.md`: versions, signing, provisioning, Developer Mode, tools, troubleshooting, manual checklist (including a check that the runner gets port, token and device id)
- [x] 5.3 Tests: build script refuses a device build without a team id; a repo check fails on committed signing material; macOS CI compiles the device build unsigned

## 6. Follow-ups

- [x] 6.1 `set_location` on real devices through the runner (`XCUIDevice.location`) (appolo-a2g.6)
