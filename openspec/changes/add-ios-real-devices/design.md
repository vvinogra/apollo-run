## Context

The simulator adapter (`IosSimulatorDriver`) and the native runner exist. The ADR in
`docs/adr/0001-ios-real-device-transport.md` compares WebDriverAgent with our own runner and picks our own runner.

## Goals / Non-Goals

**Goals:** run the same tests on a paired iPhone with the same agent, selectors and reports; fail early and clearly
when the device or the app file cannot work; keep the host's security rules (argument arrays, loopback bind, session
token, consent and checksums for helpers).

**Non-Goals:** video recording on devices, Wi-Fi-only devices, device farms.

## Decisions

- **Transport:** `xcodebuild test-without-building -xctestrun <file> -destination id=<udid>` starts the runner;
  `TEST_RUNNER_port`, `TEST_RUNNER_appoloToken` and `TEST_RUNNER_appoloDeviceId` reach it through the environment.
  `iproxy <hostPort>:<devicePort> -u <udid>` forwards a host loopback port to the runner's loopback port.
- **Device management:** `devicectl` for listing devices, installing, uninstalling and listing apps. Its JSON goes to
  a private temp file (`--json-output <file>`), which is read and deleted.
- **Discovery:** only devices with `hardwareProperties.reality == "physical"` and platform iOS/iPadOS. State `ready`
  needs a paired, connected device with Developer Mode on; otherwise `offline` or `unauthorized`, so the pool never
  leases it.
- **App metadata:** a small zip reader and a binary/XML plist parser in TypeScript (no new dependencies) read
  `Payload/*.app/Info.plist` from an `.ipa` or `Info.plist` from an `.app`. The check runs on every OS, so it is unit
  tested on Linux.
- **Unsupported actions** on a device throw `DriverActionError` with the reason; nothing is faked.

## Risks / Trade-offs

- `xcodebuild` start-up is slow; the readiness budget for devices is larger (default 120 s) and shared across one
  restart, as for simulators.
- `devicectl` JSON is not a stable public schema: the parser reads only the fields it needs and treats missing ones as
  "not ready" instead of crashing.
- No real device in CI: covered by fakes, a macOS compile of the device build, and a manual checklist.
