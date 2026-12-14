<!-- Beads epic: appolo-tkx (`bd show appolo-tkx`); appolo-tkx.1 is split into one child bead per task group. -->

## 1. Capture process

- [x] 1.1 `@appolo/network`: mitmdump preflight, lifecycle with readiness and cleanup
- [x] 1.2 Tests: fake mitmdump process, real mitmdump capture when installed

## 2. Redaction and summary

- [x] 2.1 HAR redaction (headers, vault values in plain, URL-encoded and JSON forms, token keys) and summary
- [x] 2.2 Tests: every redaction rule, body caps, a TOTP code in a request body is redacted

## 3. Device hooks

- [x] 3.1 Android proxy (`http_proxy` + `adb reverse`, a crashed run's leftover cleared on attach, reset on detach and cleanup) and iOS simulator CA
- [x] 3.2 Tests: commands, cleanup on abort, allowlist

## 4. CLI and report (with the main thread)

- [x] 4.1 Runner capture hook (`RunTestInput.networkCapture`, `TestResult.network`, `network` run problem), `RunNetworkCapture` in `@appolo/network`, and the report's Network tab (a Network panel on the test page)
- [x] 4.2 Tests: artifact written per test, tab renders the summary
- [x] 4.3 `--capture-network` flag: wire `RunNetworkCapture` into the shared run orchestration (run-from-options), list `network.har` as a test artifact, end-to-end CLI test
