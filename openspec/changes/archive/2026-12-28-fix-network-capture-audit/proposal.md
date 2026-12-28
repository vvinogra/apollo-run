# Proposal

## Why

An audit of 0.2.1 (bead appolo-n2y.2) found that network capture hurts or misleads more than it records: on
Android it intercepts HTTPS with a certificate no device can trust, so the app's HTTPS calls fail while capture
is on; with a mitmdump whose output stays buffered on a pipe (Homebrew 12.3.1) capture never starts while
`doctor` says mitmdump is ok; and a multi-device test records only its first device without saying so.

## What Changes

- Android capture no longer decrypts TLS. HTTPS connections pass through mitmdump untouched, so the app works
  as without capture; plain HTTP is recorded as before. The run warns once, and each test says which hosts'
  HTTPS was not recorded. iOS host capture, where apollo or the user installs the CA, still decrypts.
- mitmdump's readiness comes from an apollo addon running inside it, not from its log line.
- `doctor` starts and stops mitmdump once, as a run does, and warns when it does not start.
- A multi-device test captures every Android device into the test's one `network.har`; a device that cannot
  be captured is named in the result.

Out of scope: installing a CA on an Android device (needs root or a person at the device), an option to decrypt
Android HTTPS with a CA the user installed, and an emulator app's requests to `10.0.2.2`.

## Capabilities

### Modified Capabilities
- `network-capture`: what is recorded on Android, how capture starts, multi-device tests.
- `mcp-server`: host capture and network faults on Android see plain HTTP only.
- `cli-setup`: `doctor` checks that mitmdump starts.

## Impact

`packages/network` (new mitmdump addon, run capture), `packages/runner` (capture wiring, warning, doctor),
`packages/mcp` (host capture notes and descriptions), `packages/report-web` (the Network panel's note),
`packages/cli` help text, docs. `TestResult.network` gains `httpsNotCaptured` and `devicesNotCaptured`.
