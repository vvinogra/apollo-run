<!-- Beads epic: appolo-a2g (`bd show appolo-a2g`); each task group below names its bead. -->

## 1. Transport decision (appolo-a2g.1)

- [x] 1.1 ADR comparing WebDriverAgent with our runner + devicectl + xcodebuild (`docs/adr/0001-ios-real-device-transport.md`)
- [x] 1.2 Test: `npm run spec:validate` passes for this change

## 2. Device tools and discovery (appolo-a2g.1)

- [ ] 2.1 `Devicectl` wrapper (list devices, install, uninstall, list apps) with JSON through a private temp file
- [ ] 2.2 Discovery of physical iOS devices with readiness from pairing, connection and Developer Mode
- [ ] 2.3 Tests: parser fixtures, missing tool, temp file removed, discovery states

## 3. App metadata validation (appolo-a2g.3)

- [ ] 3.1 Zip reader and plist parser (binary and XML) without new dependencies
- [ ] 3.2 `readIosAppMetadata` and `validateIosApp` for `.ipa` and `.app`
- [ ] 3.3 `installApp` on the iOS adapters that validates first
- [ ] 3.4 Tests: generated `.ipa` and `.app` fixtures, wrong platform, min OS, bundle id, corrupt files

## 4. Real device adapter (appolo-a2g.1)

- [ ] 4.1 Runner reports the device id from `appoloDeviceId` when not on a simulator
- [ ] 4.2 `IosDeviceDriver`: xcodebuild start, iproxy forward, readiness, identity, restart, cleanup
- [ ] 4.3 Device-only behaviour: clear state by reinstall, log capture with idevicesyslog, honest unsupported actions
- [ ] 4.4 Default pool picks the adapter by device kind
- [ ] 4.5 Tests: fake processes for setup, readiness failures, identity mismatch, cleanup on abort, unsupported actions

## 5. Signing, provisioning and checklist (appolo-a2g.2)

- [ ] 5.1 `scripts/build-drivers-ios.sh --device` with `APPOLO_IOS_TEAM_ID`, writing an `.xctestrun` and checksums
- [ ] 5.2 `docs/ios-real-devices.md`: signing, provisioning, Developer Mode, tools, troubleshooting, manual checklist
- [ ] 5.3 Test: build script refuses a device build without a team id; macOS CI compiles the device build unsigned
