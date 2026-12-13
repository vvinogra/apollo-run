# Native drivers

- `android/`: Kotlin instrumentation app that serves `proto/appolo/driver.proto` over gRPC. Ported from finalrun-agent (Apache-2.0), with the session-lifecycle fixes listed in beads epic "Device drivers".
- `ios/`: XCUITest runner serving the same protocol, simulator first, then real devices.

Both get unit tests and an on-emulator smoke test in CI.
