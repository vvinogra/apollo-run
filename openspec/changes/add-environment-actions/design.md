## Context

Device actions are a `DriverAction` union in `@appolo/devices`; each adapter performs some on the
host (`performOnHost`) and sends the rest over gRPC. Every `adb shell` command passes
`AdbShellPolicy`; `simctl` is called with argument arrays. `@appolo/agent` mirrors every driver
action as a planner intent (a compile-time check) and gates risky ones with `ActionPolicy`.

## Goals / Non-Goals

Goals: each action works on the emulator/simulator in CI, fails loudly where a platform cannot do
it, and never builds a shell string. Secrets (TOTP seeds, inbox API keys, the codes) never reach a
prompt, log, event or report. Non-goals: physical-device biometrics, iOS network shaping.

## Decisions

**Actions.**

| Action | Android emulator | iOS simulator |
| --- | --- | --- |
| `biometric enroll` | cannot enroll from the host: succeeds as a no-op when `dumpsys fingerprint` shows an enrolled finger, otherwise fails with instructions to enroll finger 1 in the AVD (the CI job does) | `notifyutil -s com.apple.BiometricKit.enrollmentChanged 1` + `-p` (via `simctl spawn`) |
| `biometric match` / `no_match` | `adb emu finger touch 1` / `finger touch 10` (finger 10 is never enrolled), held 300 ms, then `finger remove`; first `dumpsys fingerprint` must show a finger enrolled for the current user (`am get-current-user`), else `DriverActionError` (a touch with nothing enrolled does nothing) | `notifyutil -p com.apple.BiometricKit_Sim.{pearl,fingerTouch}.{match,nomatch}` (both posted; the one the device has answers) |
| `set_network offline` / `online` | `svc wifi` + `svc data` disable/enable; refused on wireless-adb serials (`ip:port`), where it would cut the session | unsupported (host network) |
| `set_network` profile | `adb emu network speed <preset>` + `network delay <preset>`; speed `gsm hscsd gprs edge umts hsdpa lte evdo full`, delay `gprs edge umts none` | unsupported |
| `send_push` | `cmd notification post -t <title> appolo <body>` (shell notification), or with `android_action` an `am broadcast -p <app> -a <action> --es title … --es body … --es <k> <v>` to the app's debug receiver | `simctl push <udid> <bundle> -` with the APNs JSON on stdin |
| `inject_image camera` | `adb emu virtualscene-image wall <abs path>`; the AVD's back camera must be `virtualscene` (`hw.camera.back=virtualscene`, set by the CI AVD and documented; the host cannot query it, so an end-to-end QR decode test on the emulator proves it). The path is read by the emulator on the adb host, so a remote adb server (`ADB_SERVER_HOST`) is refused | unsupported (no camera) |
| `inject_image gallery` | `adb push <copy> /sdcard/Pictures/appolo/appolo-<sha256/16>.<ext>`, then MediaProvider `content call … scan_volume` (API 29+) or the scan broadcast pinned to `com.android.providers.media` (older), then `content query` until the provider lists the name (5 s) | `simctl addmedia <udid> <copy>` |

Every image is read once (realpath, no final symlink, regular file, at most 10 MB, PNG/JPEG magic) and written to a 0700 temp directory owned by the driver; only that private copy reaches adb, simctl or the emulator, so the file cannot be swapped after the check. The directory is removed when the driver is disposed. Pushed gallery images stay on the device: they are content-addressed, so a rerun reuses the same name.

`adb emu` takes host-side arguments that the emulator console parses, so it gets its own
allowlist (`EmuConsolePolicy`) with fixed command shapes and validated operands; emulators only
(serial `emulator-<port>`), else `DriverActionError`. Image paths must be absolute, exist, be a
PNG or JPEG under 10 MB and hold no console metacharacters (whitespace, quotes, `;`, `|`).

**Intents and policy.** `biometric` (`result: match | no_match`) and `set_network` (`mode:
online | offline`) are planner intents. `set_network` joins `DEVICE_SETTINGS_ACTIONS`; `biometric`
needs the new `allowBiometrics` flag, because a hostile screen could ask the model to approve a
payment. `send_push` and `inject_image` stay test-author only: the compile-time link lists them in
`AUTHOR_ONLY_ACTIONS`. Intents use required-or-null fields to stay within Anthropic's limit of ten
optional properties per schema.

**`device:` step.** A test step `{ device: { <action>: <args> } }` with exactly one key:
`biometric: enroll|match|no_match`, `network: offline|online|{speed, delay}`,
`push: {title, body, data?, android_action?}` (app from the env file),
`image: {file, to: camera|gallery}` (file relative to the test file),
`otp: {totp: <secret name>, save_as: <name>}` or
`otp: {email: {inbox, to?, subject?, pattern?, timeout_s?}, save_as: <name>}` (`inbox` names an
`inboxes:` entry of the env file, which holds the provider and its `${secrets.x}` credentials).
Compiled to `ResolvedStep { kind: 'device' }`. The runner performs it without the model and keeps
it out of the replay cache key chain (it is never cached, and its absolute image paths and device
settings would make keys machine-dependent; so a cached action replays whatever the device
settings are, e.g. after `network: offline` changes to `online`). Device steps use no actions
from the test's action budget. TOTP seeds and inbox credentials are `CompiledTest.deviceSecrets`,
outside the typing scope `secrets`, so no agent step can type them. A failure
fails the step like a failed assertion. `save_as` names a runtime secret; the compiler adds it to
the test's secret names so later steps may write `${secrets.<name>}`.

**Push payloads.** On Android without `android_action` the notification comes from the shell package, not the app: it tests notification UI only, and `data` is refused there. iOS payloads are capped at 4 KB (APNs limit).

**OTP.** `@appolo/otp` exports `totp(seed, {digits, period, algorithm, now})` (RFC 6238, base32
seed, tested against the RFC vectors) and `InboxProvider` with `waitForCode({to?, subject?,
pattern, since, timeoutMs, signal})`. Providers: Mailpit (`GET /api/v1/search?query=...` to find the message, then
`GET /api/v1/message/{ID}` for its body; self-hosted, used in tests with a local HTTP fake;
messages created up to 2 s before `since` count, to allow for clock skew) and Mailosaur, polled
as its official SDK (`mailosaur` 11.x) does: `POST /api/messages/search?server=<id>&receivedAfter=<since>&page=0&itemsPerPage=50`
with `{sentTo, subject, match: "ALL"}` in the body, waiting the `x-ms-delay` response header's
delays (bounded by the time left) while nothing new matches, then `GET /api/messages/{id}` for
the full message; API key from the vault. Both providers track message ids: one read without a
code is not fetched again in that wait, and one already returned is never returned again. Every
request, body included, is bounded by the time left in the wait, so a hung server ends in the
timeout error. TOTP waits for the next period when fewer than 5 s are left in the current one,
and the seed's name is added to the test's secret names like any other secret.
Inbox config lives in the env file under `inboxes:`; API keys are `${secrets.x}` references. The
default pattern is the first 4-8 digit run. The compiler lists `save_as` names separately as
`CompiledTest.runtimeSecrets`; `vault.forTest(secrets, { runtime })` accepts them without a value.
`setRuntime(name, value)` writes into a per-test overlay of that scoped vault (never the shared
state), so codes do not leak across tests or shards, and the overlay is dropped with the scoped
vault. Resolving a runtime name before it is set is a clear error. Every per-test sink (step events, logs,
the report, HAR redaction) scrubs through the test's scoped vault: base values plus overlay.
`secretsForStep` takes that scoped vault and reads runtime values on each call; the overlay keeps
its own pattern cache, cleared by `setRuntime`. So a code set mid-test is redacted from then on
(tested, including a code sent in a captured request). The default pattern
needs at least 4 digits, above the vault's minimum scrubbable length.

## Risks / Trade-offs

- Android fingerprint enrollment cannot be scripted from the host on every API level; the CI job
  enrolls through Settings, and the error message tells local users how.
- `cmd notification post` shows a notification from the shell package, not from the app; tests
  that need the app's own handler use `android_action` and a debug receiver.
- Short OTP codes can collide with on-screen text when scrubbing; scrubbing only redacts, so the
  cost is a redacted number in a report.
- Offline mode and network capture: with capture on, traffic goes through `adb reverse`, which
  survives `svc wifi/data disable`. `set_network offline` therefore also clears `http_proxy`, and
  `online` restores it, so offline is really offline (see add-network-capture).
