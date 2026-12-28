# Testing on real iPhones and iPads

apollo-run drives a USB-connected iPhone or iPad with its own XCUITest runner, the same runner the simulator uses.
`xcodebuild` starts it, `iproxy` forwards its port to the host, and `xcrun devicectl` lists, installs and stops apps.
The ADR [0001](adr/0001-ios-real-device-transport.md) explains why it is not WebDriverAgent.

You sign the runner with your own Apple team. The repository holds no certificates, profiles or team ids, and CI
fails if one is committed (`npm run check:signing`).

## What you need

| Item | Version | Why |
| --- | --- | --- |
| macOS with Xcode | Xcode 16 or newer (devicectl needs 15+) | builds and starts the runner, `xcrun devicectl` |
| iPhone or iPad | iOS / iPadOS 18 or newer | the runner's deployment target is 18.0 (gRPC Swift 2 needs iOS 18) |
| USB cable | | devices on Wi-Fi only are not used (usbmux needs a cable) |
| `iproxy` | libusbmuxd 2.0.2 or newer | port forward (`-s` bind address) |
| `idevicesyslog` | libimobiledevice 1.3.0 or newer | device log capture |
| Apple developer account | free or paid | signs the runner |
| `protoc`, `protoc-gen-swift`, `protoc-gen-grpc-swift-2` | the generators at the versions `scripts/build-drivers-ios.sh` checks | Swift gRPC code is generated at build time |

```bash
brew install libimobiledevice    # installs iproxy and idevicesyslog
iproxy --version                 # must be 2.0.2 or newer
xcrun devicectl list devices     # the device should be listed as connected
```

A free (personal) team works, with Apple's limits: profiles expire after 7 days (rebuild the runner), only a few app
ids per week, and the bundle ids must be unique to you, so set `APOLLO_IOS_BUNDLE_ID_PREFIX`.

## Prepare the device (once per device)

1. Connect it with a cable, unlock it and tap **Trust** on "Trust This Computer?".
2. Turn on Developer Mode: **Settings > Privacy & Security > Developer Mode**, then restart and confirm. The option
   appears only after the device has been connected to Xcode once.
3. Open **Xcode > Window > Devices and Simulators** with the device connected and wait until Xcode has finished
   preparing it (it copies debug symbols and mounts the Developer Disk Image).
4. Register the device in your team. With automatic signing, Xcode does this when you run any app on it from Xcode
   once (the only way for a free team); a paid team can also add the UDID at developer.apple.com > Certificates,
   Identifiers & Profiles > Devices. A build for a team
   with no registered devices fails with "no devices from which to generate a provisioning profile".
5. Find its UDID, the id to pass to `--device`. `xcrun devicectl list devices` shows the CoreDevice identifier,
   which is a different id. Use one of:
   - `xcrun devicectl list devices --json-output /tmp/devices.json`, then `result.devices[].hardwareProperties.udid`;
   - Finder: select the device and click the line under its name until the UDID shows;
   - the Identifier field in Xcode's device window.

## Build and sign the runner

Find your 10-character team id at developer.apple.com/account > Membership details (paid teams). For any team,
including a free personal one, it is the OU of your Apple Development certificate (Xcode creates the certificate
when you sign in under Xcode > Settings > Accounts and run an app once):

```bash
security find-certificate -c 'Apple Development' -p | openssl x509 -noout -subject   # OU = <team id>
```

Sign in to that account in Xcode, then:

```bash
APOLLO_IOS_TEAM_ID=ABCDE12345 scripts/build-drivers-ios.sh --device
# free team, or ids taken by someone else:
APOLLO_IOS_TEAM_ID=ABCDE12345 APOLLO_IOS_BUNDLE_ID_PREFIX=com.yourname.apollo scripts/build-drivers-ios.sh --device
```

The build uses automatic signing with `-allowProvisioningUpdates`, so Xcode creates the certificate and development
profile it needs. On a machine without an Xcode account (CI, a build host), pass an App Store Connect API key
instead, all three or none (API keys need a paid membership):

```bash
APOLLO_IOS_ASC_KEY_PATH=~/keys/AuthKey_KEY1234567.p8 \
APOLLO_IOS_ASC_KEY_ID=KEY1234567 \
APOLLO_IOS_ASC_KEY_ISSUER_ID=69a6de70-03db-47e3-e053-5b8c7c11a4d1 \
APOLLO_IOS_TEAM_ID=ABCDE12345 scripts/build-drivers-ios.sh --device
```

Keep the key outside the repository. The build writes to `drivers/ios/.derived-data-device/` (gitignored):

- `Build/Products/*.xctestrun`, which apollo-run finds there by default. Set `APOLLO_IOS_DEVICE_XCTESTRUN` to use
  a build elsewhere; the runner bundle and `apollo-checksums.json` must sit in `Debug-iphoneos/` beside it.
- `Build/Products/Debug-iphoneos/apollo-ios-test-Runner.app` and `apollo-checksums.json`, the runner's SHA-256.
  The host refuses a runner that changed since the build. `APOLLO_IOS_DEVICE_RUNNER_SHA256` overrides the hash.

The runner's bundle id is read from the `.xctestrun`, so a custom prefix needs no other setting.
`scripts/build-drivers-ios.sh --device --unsigned` only compiles (CI uses it); its output goes to
`drivers/ios/.derived-data-device-unsigned/` and cannot run on a device.

## Run tests

```bash
apollo-run run --platform ios --device <udid>
```

apollo-run installs its runner on the device (xcodebuild installs it on start). Physical devices are listed only once the
device build exists. Install the app under test first, for example
`xcrun devicectl device install app --device <udid> MyApp.ipa`. An app installed by hand cannot be reset with
`clearState`: that needs apollo-run to have installed it from the file itself.

What works differently from the simulator:

| Action | On a device |
| --- | --- |
| deep links, appearance, locale, kill app, launch app | done by the runner |
| `launch_app` with `clearState` | uninstall and reinstall, only for an app apollo-run installed from a file |
| permissions (`set_permissions`, `launch_app` with `permissions`) | not supported |
| `set_location` | done by the runner (`XCUIDevice.location`) |
| putting settings back on release | appearance and rotation are restored, and apps launched in a changed language are stopped |
| video recording | not supported |
| `device: { biometric: ... }` | not supported |
| `device: { network: ... }` | not supported |
| `device: { push: ... }` | not supported |
| `device: { image: ... }` | not supported, to the camera and to the gallery |
| device log | `idevicesyslog` |

A location set with `set_location` ends when the runner stops, which is when the device is released: after
each test, or at `release_device` in an MCP session.

An unsupported action fails the step with an error that says so: "not supported on real iOS devices" for
permissions, "... not supported on ios physical devices" for biometrics, network, push and images. Some
steps do not get that far: outside `teardown`, a `device: { network: ... }` step or a camera image step
(`to: camera`) that can only run on iOS is rejected when the test loads. Video is not a failure:
`--record-video` only adds a warning. The other `device:` action, `otp`, works: the host makes or reads
the code.

## Which app is read

The runner sees only the apps it is told about, and asks them in turn which one is in front: the env's app ids, the
apps the run launched or installed, what `devicectl` lists and a short list of system apps (Safari, Settings, Photos,
Camera, Messages, Mail, Maps, the App Store, Files, Calendar, Contacts, Phone, Notes). Anything else in front reads as
the home screen: name it in the env's app ids, or start it with `launch_app`.

## Device states

| State shown | Meaning | What to do |
| --- | --- | --- |
| ready | paired, on a cable, Developer Mode not off, iOS 18+ | nothing |
| unauthorized | not paired | unlock the device and tap Trust |
| needs_action | on Wi-Fi only, or Developer Mode off | connect a cable / turn on Developer Mode |
| unsupported | iOS older than 18 | update iOS |
| offline | devicectl did not report the iOS version | waited for; reconnect the device if it persists |

A device that was paired once but is not connected now is not listed. Only `offline` devices are waited for; for
the other states the run fails at once with the reason.

## Troubleshooting

apollo-run maps known xcodebuild failures to a hint. Failures marked "no retry" stop at once because a retry
cannot help.

| Message contains | Fix | Retried |
| --- | --- | --- |
| device is locked, passcode protected | unlock the device and keep it unlocked (turn off Auto-Lock while testing) | no |
| has not been explicitly trusted, untrusted developer, invalid code signature | Settings > General > VPN & Device Management > your developer profile > Trust | no |
| Developer Disk Image, could not mount | open Xcode > Devices and Simulators with the device connected and wait | no |
| Developer Mode disabled | Settings > Privacy & Security > Developer Mode | no |
| No signing certificate, requires a development team, provisioning profile, errSecInternalComponent | rebuild with `APOLLO_IOS_TEAM_ID`; sign in to the team in Xcode; unlock the login keychain (over SSH: `security unlock-keychain`) | no |
| Unable to find a destination, device is busy, preparing for development | wait until Xcode has finished preparing the device | yes |

Other problems:

- **`iOS device runner not found`**: build it with `scripts/build-drivers-ios.sh --device` or set
  `APOLLO_IOS_DEVICE_XCTESTRUN`.
- **iproxy or idevicesyslog not found** (start or log capture fails naming the tool): `brew install libimobiledevice`.
- **`identity_mismatch`**: something else answered on the forwarded port, or a runner from another session is
  still running. Unplug and reconnect the device, or stop the runner app from Xcode, then retry.
- **The run hangs at start for about two minutes and then fails with `driver not ready (grpc_unreachable)`**: the runner started but its port
  never answered through `iproxy`. Check `iproxy --version` (2.0.2+), that nothing else holds the usbmux
  connection, and that the device stays unlocked.
- **Profiles expired (free team)**: rebuild the runner; profiles of a personal team last 7 days.

## Manual checklist for a real device

CI has no real device: it covers the driver with fakes and compiles the device build unsigned. Run this checklist
before a release that changes the iOS runner, the device driver or the build script, and note the device, iOS
version and Xcode version in the PR.

1. `xcrun devicectl list devices` lists the device as connected.
2. `APOLLO_IOS_TEAM_ID=… scripts/build-drivers-ios.sh --device` succeeds and prints the `.xctestrun` path;
   `git status` shows nothing new (signed output is ignored) and `npm run check:signing` passes.
3. `apollo-run run --platform ios --device <udid>` on a short test (launch an app, tap, assert text) passes. This proves
   the runner received its three values from the per-session `.xctestrun`: the **port** (readiness reached the
   runner through iproxy), the **token** (every RPC carries it and the runner rejects others with
   `UNAUTHENTICATED`) and the **device id** (the host compares the id the runner reports with the UDID and fails
   with `identity_mismatch` otherwise).
4. Negative check for the token: while a run is going, find the forwarded host port
   (`lsof -nP -iTCP -sTCP:LISTEN -c iproxy`) and call the runner without the token (the runner has no reflection,
   so pass the proto):
   `grpcurl -plaintext -import-path proto -proto apollo/driver.proto 127.0.0.1:<host port> apollo.driver.DriverService/GetDriverInfo`
   fails with `Unauthenticated`.
5. After the run, no `apollo-ios-*` directory (it holds the `.xctestrun` copy with the token) is left in the system
   temp dir, no `iproxy` or
   `xcodebuild` process is left (`pgrep -fl 'iproxy|xcodebuild'`), and `xcrun devicectl device info processes
   --device <udid>` shows no runner.
6. Press Ctrl+C once during a run: the step in progress is cut short, the reports are written and the run exits
   with code 4. Start again and press Ctrl+C twice: it exits at once with code 130. In both cases step 5 still
   holds.
7. Lock the device and start a run: it fails at once with the "unlock the device" hint.
8. Start a run with Wi-Fi only (cable unplugged): the device is reported as needs_action, without waiting.
9. A test with `clearState` on an app installed from a file reinstalls it; `set_location` to a far-away place shows
   that place in Maps.
10. The device log capture file has lines from the device.
11. Two devices at once (`--shards 2`) each get their own runner and port.
