## Why

When a mobile test fails, the cause is often a request: a 500, a slow endpoint, a wrong payload.
finalrun #75 asks for mitmproxy capture, HAR files and a Network tab in the report. Neither source
has it.

## What Changes

- New `@appolo/network` package: starts `mitmdump` on 127.0.0.1 with its built-in HAR export for
  one test, stops it after the test and writes a redacted `network.har` next to the test's other
  artifacts.
- Redaction before anything is written: `Authorization`, `Cookie`, `Set-Cookie`, `Proxy-Authorization`
  and configured headers are masked, vault secret values (including runtime OTP codes) are scrubbed from URLs, headers and bodies,
  and bodies are capped in size.
- Device wiring: Android runs `adb reverse tcp:<port> tcp:<port>` and sets
  `settings put global http_proxy 127.0.0.1:<port>`, and clears both on cleanup; iOS simulators trust the mitmproxy CA through
  `simctl keychain <udid> add-root-cert`.
- A per-test summary (count, failures, slowest requests) for the report's Network tab and the CLI
  flag `--capture-network` (both owned by the main thread; wired with its agreement).

## Out of scope

- Installing the CA as a system certificate on Android (needs root and a writable system image);
  apps trust it through a debug `network_security_config` that allows user CAs, documented here.
- Routing the iOS simulator through the proxy automatically (it uses the host's proxy settings);
  documented as a manual step.
- Request mocking or rewriting.

## Capabilities

### New Capabilities

- `network-capture`

## Impact

New `packages/network`; `packages/security` (allowlist shape for `http_proxy`);
`packages/devices` (proxy and CA hooks); `packages/cli` and `packages/report-web` (main thread).
Upstream: finalrun #75. Tracked in beads under epic `appolo-tkx`.
