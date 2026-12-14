# Testing on real iPhones and iPads

appolo-run drives a USB-connected iPhone or iPad with its own XCUITest runner, the same runner the simulator uses.
`xcodebuild` starts it, `iproxy` forwards its port to the host, and `xcrun devicectl` lists, installs and stops apps.
The ADR [0001](adr/0001-ios-real-device-transport.md) explains why it is not WebDriverAgent.

You sign the runner with your own Apple team. The repository holds no certificates, profiles or team ids, and CI
fails if one is committed (`npm run check:signing`).

## What you need

| Item | Version | Why |
| --- | --- | --- |
| macOS with Xcode | Xcode 16 or newer (devicectl needs 15+) | builds and starts the runner, `xcrun devicectl` |
| iPhone or iPad | iOS / iPadOS 18 or newer | the runner's deployment target is 18.0 |
| USB cable | | devices on Wi-Fi only are not used (usbmux needs a cable) |
| `iproxy` | libusbmuxd 2.0.2 or newer | port forward (`-s` bind address) |
| `idevicesyslog` | libimobiledevice 1.3.0 or newer | device log capture |
| Apple developer account | free or paid | signs the runner |
| `protoc`, `protoc-gen-swift`, `protoc-gen-grpc-swift-2` | as in `scripts/build-drivers-ios.sh` | Swift gRPC code is generated at build time |

```bash
brew install libimobiledevice    # installs iproxy and idevicesyslog
iproxy --version                 # must be 2.0.2 or newer
xcrun devicectl list devices     # the device should be listed as connected
```

A free (personal) team works, with Apple's limits: profiles expire after 7 days (rebuild the runner), only a few app
ids per week, and the bundle ids must be unique to you, so set `APPOLO_IOS_BUNDLE_ID_PREFIX`.

## Prepare the device (once per device)

1. Connect it with a cable, unlock it and tap **Trust** on "Trust This Computer?".
2. Turn on Developer Mode: **Settings > Privacy & Security > Developer Mode**, then restart and confirm. The option
   appears only after the device has been connected to Xcode once.
3. Open **Xcode > Window > Devices and Simulators** with the device connected and wait until Xcode has finished
   preparing it (it copies debug symbols and mounts the Developer Disk Image).
4. Register the device in your team. With automatic signing, Xcode does this when you run any app on it from Xcode
   once, or add the UDID at developer.apple.com > Certificates, Identifiers & Profiles > Devices. A build for a team
   with no registered devices fails with "no devices from which to generate a provisioning profile".
5. Find its UDID (the id appolo-run uses): `xcrun devicectl list devices` shows the CoreDevice identifier; the
   `hardwareProperties.udid` in `xcrun devicectl list devices --json-output -` is the one to pass to `--device`.

## Build and sign the runner

Find your 10-character team id in **Xcode > Settings > Accounts** (select the team) or at
developer.apple.com/account > Membership details. Sign in to that account in Xcode, then:

```bash
APPOLO_IOS_TEAM_ID=ABCDE12345 scripts/build-drivers-ios.sh --device
# free team, or ids taken by someone else:
APPOLO_IOS_TEAM_ID=ABCDE12345 APPOLO_IOS_BUNDLE_ID_PREFIX=com.yourname.appolo scripts/build-drivers-ios.sh --device
```

The build uses automatic signing with `-allowProvisioningUpdates`, so Xcode creates the certificate and development
profile it needs. On a machine without an Xcode account (CI, a build host), pass an App Store Connect API key
instead, all three or none:

```bash
APPOLO_IOS_ASC_KEY_PATH=~/keys/AuthKey_KEY1234567.p8 \
APPOLO_IOS_ASC_KEY_ID=KEY1234567 \
APPOLO_IOS_ASC_KEY_ISSUER_ID=69a6de70-03db-47e3-e053-5b8c7c11a4d1 \
APPOLO_IOS_TEAM_ID=ABCDE12345 scripts/build-drivers-ios.sh --device
```

Keep the key outside the repository. The build writes to `drivers/ios/.derived-data-device/` (gitignored):

- `Build/Products/*.xctestrun`, which appolo-run finds there by default. Set `APPOLO_IOS_DEVICE_XCTESTRUN` to use
  a build elsewhere.
- `Build/Products/Debug-iphoneos/appolo-ios-test-Runner.app` and `appolo-checksums.json`, the runner's SHA-256.
  The host refuses a runner that changed since the build. `APPOLO_IOS_DEVICE_RUNNER_SHA256` overrides the hash.

The runner's bundle id is read from the `.xctestrun`, so a custom prefix needs no other setting.
`scripts/build-drivers-ios.sh --device --unsigned` only compiles (CI uses it); its output goes to
`.derived-data-device-unsigned/` and cannot run on a device.

## Run tests

```bash
APPOLO_ALLOW_HELPER_INSTALL=1 appolo run --platform ios --device <udid>
```

`APPOLO_ALLOW_HELPER_INSTALL=1` is your consent for appolo-run to install its runner on the device (xcodebuild
installs it on start). Without it the run stops with `install_failed`. Physical devices are listed only once the
device build exists. Install the app under test first, for example
`xcrun devicectl device install app --device <udid> MyApp.ipa`.

What works differently from the simulator:

| Action | On a device |
| --- | --- |
| deep links, appearance, locale, kill app, launch app | done by the runner |
| `launch_app` with `clearState` | uninstall and reinstall, only for an app appolo-run installed from a file |
| permissions (`set_permissions`, `launch_app` with `permissions`) | not supported |
| `set_location` | not supported |
| video recording | not supported |
| device log | `idevicesyslog` |

Unsupported actions fail the step with "not supported on real iOS devices".

## Device states

| State shown | Meaning | What to do |
| --- | --- | --- |
| ready | paired, on a cable, Developer Mode not off, iOS 18+ | nothing |
| unauthorized | not paired | unlock the device and tap Trust |
| needs_action | on Wi-Fi only, or Developer Mode off | connect a cable / turn on Developer Mode |
| unsupported | iOS older than 18 | update iOS |

A device that was paired once but is not connected now is not listed. Devices in `needs_action` or `unsupported`
are not waited for: the run fails at once with the reason.

## Troubleshooting

appolo-run maps known xcodebuild failures to a hint. Failures marked "no retry" stop at once because a retry
cannot help.

| Message contains | Fix | Retried |
| --- | --- | --- |
| device is locked, passcode protected | unlock the device and keep it unlocked (turn off Auto-Lock while testing) | no |
| has not been explicitly trusted, untrusted developer, invalid code signature | Settings > General > VPN & Device Management > your developer profile > Trust | no |
| Developer Disk Image, could not mount | open Xcode > Devices and Simulators with the device connected and wait | no |
| Developer Mode disabled | Settings > Privacy & Security > Developer Mode | no |
| No signing certificate, requires a development team, provisioning profile, errSecInternalComponent | rebuild with `APPOLO_IOS_TEAM_ID`; sign in to the team in Xcode; unlock the login keychain (over SSH: `security unlock-keychain`) | no |
| Unable to find a destination, device is busy, preparing for development | wait until Xcode has finished preparing the device | yes |

Other problems:

- **`iOS device runner not found`**: build it with `scripts/build-drivers-ios.sh --device` or set
  `APPOLO_IOS_DEVICE_XCTESTRUN`.
- **iproxy or idevicesyslog not found** (start or log capture fails naming the tool): `brew install libimobiledevice`.
- **`identity_mismatch`**: something else answered on the forwarded port, or a runner from another session is
  still running. Unplug and reconnect the device, or stop the runner app from Xcode, then retry.
- **The run hangs at start for about two minutes and then fails with `not_ready`**: the runner started but its port
  never answered through `iproxy`. Check `iproxy --version` (2.0.2+), that nothing else holds the usbmux
  connection, and that the device stays unlocked.
- **Profiles expired (free team)**: rebuild the runner; profiles of a personal team last 7 days.

## Manual checklist for a real device

CI has no real device: it covers the driver with fakes and compiles the device build unsigned. Run this checklist
before a release that changes the iOS runner, the device driver or the build script, and note the device, iOS
version and Xcode version in the PR.

1. `xcrun devicectl list devices` lists the device as connected.
2. `APPOLO_IOS_TEAM_ID=… scripts/build-drivers-ios.sh --device` succeeds and prints the `.xctestrun` path;
   `git status` shows nothing new (signed output is ignored) and `npm run check:signing` passes.
3. `appolo run --platform ios --device <udid>` on a short test (launch an app, tap, assert text) passes. This proves
   the runner received its three values from the per-session `.xctestrun`: the **port** (readiness reached the
   runner through iproxy), the **token** (every RPC carries it and the runner rejects others with
   `UNAUTHENTICATED`) and the **device id** (the host compares the id the runner reports with the UDID and fails
   with `identity_mismatch` otherwise).
4. Negative check for the token: while a run is going, find the forwarded host port
   (`lsof -nP -iTCP -sTCP:LISTEN -c iproxy`) and call the runner without the token, for example
   `grpcurl -plaintext 127.0.0.1:<host port> list`: it is refused.
5. After the run, no `appolo-ios-*` directory (it holds the `.xctestrun` copy with the token) is left in the system
   temp dir, no `iproxy` or
   `xcodebuild` process is left (`pgrep -fl 'iproxy|xcodebuild'`), and `xcrun devicectl device info processes
   --device <udid>` shows no runner.
6. Press Ctrl+C during a run: the run exits with code 130 and step 5 still holds.
7. Lock the device and start a run: it fails at once with the "unlock the device" hint.
8. Start a run with Wi-Fi only (cable unplugged): the device is reported as needs_action, without waiting.
9. A test with `clearState` on an app installed from a file reinstalls it; `set_location` fails with "not supported
   on real iOS devices".
10. The device log capture file has lines from the device.
11. Two devices at once (`--shards 2`) each get their own runner and port.
