<!-- Beads epic: appolo-biy (`bd show appolo-biy`); each task group below is a child bead. -->

## 1. Biometrics (appolo-biy.1)

- [x] 1.1 `biometric` driver action: Android `adb emu finger touch`, iOS notifyutil via `simctl spawn`
- [x] 1.2 `EmuConsolePolicy` allowlist for `adb emu`
- [x] 1.3 `biometric` intent behind `allowBiometrics`
- [x] 1.4 Tests: unit tests with recorded commands, fake app biometric prompt end to end (runner e2e-biometric.test.ts; on-device checks in devices environment.device.test.ts)

## 2. Push notifications (appolo-biy.2)

- [x] 2.1 `send_push` driver action: `simctl push` with stdin JSON; Android notification post or broadcast to the locked app
- [x] 2.2 Tests: argument arrays, payload validation, fakes

## 3. Network shaping and offline mode (appolo-biy.3)

- [x] 3.1 `set_network` driver action: Android svc wifi/data and emulator speed/delay; iOS unsupported error
- [x] 3.2 `set_network` intent as a device setting
- [x] 3.3 Tests: commands per mode, policy refusal, fake app offline banner end to end

## 4. OTP and email inbox helpers (appolo-biy.4)

- [x] 4.1 `@appolo/otp`: TOTP (RFC 6238) and Mailpit/Mailosaur inbox providers
- [x] 4.2 Runtime secrets in a per-test vault overlay (`setRuntime`); every per-test sink scrubs through the scoped vault
- [x] 4.3 Tests: RFC vectors, local HTTP inbox fake, no code or key in logs

## 5. Camera and QR injection (appolo-biy.5)

- [x] 5.1 `inject_image` driver action: emulator virtual scene, gallery on both platforms
- [x] 5.2 Tests: path validation, commands, fakes

## 6. DSL step (appolo-biy.6)

- [x] 6.1 `device:` step in the schema and compiler, `save_as` adds runtime secret names
- [x] 6.2 Runner executes `device:` steps without the model and scrubs events, logs and reports with the test's scoped vault
- [x] 6.3 Tests: compile errors, end to end with FakeApp and fake inbox
