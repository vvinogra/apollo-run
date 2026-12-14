## Why

Real apps gate flows behind things a tap cannot reach: a fingerprint or Face ID prompt, a push
notification, a lost connection, a one-time code sent by email, or a QR code in front of the
camera. finalrun's maintainer lists these as blockers (finalrun #137: biometrics, camera/QR, OTP,
network conditions), and neither finalrun nor artemis supports them. Tests need deterministic steps
for them, and the agent needs safe intents for the two it can sensibly pick itself.

## What Changes

- New driver actions with Android and iOS adapters and fakes: `biometric` (enroll, match, no match),
  `set_network` (offline, online, speed and latency profiles), `send_push` (title, body, data) and
  `inject_image` (camera feed or photo library).
- Device commands for them go through the allowlist with argument arrays: a new emulator-console
  (`adb emu`) allowlist, new `adb shell` shapes, `simctl` argument arrays and JSON on stdin.
- Agent intents `biometric` and `set_network`, refused unless the action policy allows them
  (`allowBiometrics`, `allowDeviceSettings`). `send_push` and `inject_image` are test-author only.
- A deterministic `device:` step in the YAML DSL for every action above plus `otp:`, run without
  the model.
- New `@appolo/otp` package: RFC 6238 TOTP and email inbox providers (Mailpit, Mailosaur). Codes
  become runtime secrets: typed through `${secrets.<name>}`, scrubbed from prompts, logs and
  reports, never written in clear.

## Out of scope

- Real iOS devices (thread "Support iOS real devices"); physical Android biometrics.
- iOS simulator network shaping and offline mode: the simulator uses the host's network stack.
  Steps fail with a clear "unsupported" error; the network-capture proxy may add it later.
- SMS OTP from a real SIM. An inbox provider interface allows adding SMS gateways later.
- Camera injection on the iOS simulator (it has no camera); `inject_image` with `to: gallery` works.

## Capabilities

### New Capabilities

- `environment-actions`

## Impact

`packages/devices` (types, Android and iOS adapters, fakes), `packages/security` (allowlists),
`packages/agent` (intents, policy), `packages/spec` (`device:` step, runtime secrets),
`packages/runner` (runs `device:` steps; owned by the main thread), new `packages/otp`.
Upstream: finalrun #137 (blockers list). Tracked in beads under epic `appolo-biy`.
