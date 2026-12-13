<!-- Beads epic: appolo-tkx (`bd show appolo-tkx`); appolo-tkx.1 is split into one child bead per task group. -->

## 1. Capture process

- [ ] 1.1 `@appolo/network`: mitmdump preflight, lifecycle with readiness and cleanup
- [ ] 1.2 Tests: fake mitmdump process, real mitmdump capture when installed

## 2. Redaction and summary

- [ ] 2.1 HAR redaction (headers, vault values in plain, URL-encoded and JSON forms, token keys) and summary
- [ ] 2.2 Tests: every redaction rule, body caps, a TOTP code in a request body is redacted

## 3. Device hooks

- [ ] 3.1 Android proxy (`http_proxy` + `adb reverse`, reset on lease and cleanup) and iOS simulator CA
- [ ] 3.2 Tests: commands, cleanup on abort, allowlist

## 4. CLI and report (with the main thread)

- [ ] 4.1 `--capture-network` flag and the report's Network tab
- [ ] 4.2 Tests: artifact written per test, tab renders the summary
