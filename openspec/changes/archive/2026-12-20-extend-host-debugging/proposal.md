## Why
Host mode now gives a coding agent logs, the view tree, network requests, installs and saved tests. The agent still cannot reliably reproduce timing and backend bugs or hand a bug over to a person:
- It acts and then sees one snapshot, so a toast three seconds later or a request finishing after a spinner is missed.
- It can only reproduce backend failures that really happen.
- Obfuscated or unsymbolicated stack traces don't point at source.
- It has no video, no way to look at what the app stored, and no performance numbers.
- On iOS it sees no network traffic at all.
- Every observe resends the whole element list.

## What Changes
- **`wait_for`:** block until one condition holds, then return what matched, when, and a fresh observation. The condition is a log line, a request, an element that appears, or an element that is gone, with a timeout of up to 60 s.
- **`observe { changes: true }`:** return only the elements added and removed since the previous observation. The full list comes back when the screen changed completely.
- **`export_report`:** write one Markdown bug report into the workspace, with screenshots and secrets masked. It holds the device and app build, numbered steps, crashes (symbolicated), the relevant log lines, failed requests, recordings and the session as test YAML.
- **Crash to source:**
  - On Android, `logs` crashes are retraced with the build's R8/ProGuard `mapping.txt`.
  - On iOS, frames are symbolicated with the build's dSYM through `atos` (macOS only).
  - Symbol files come from the env's new optional `symbols:` per platform, from next to `app_file`, or from `install_app { symbols }`.
- **`record`:** start and stop a screen recording of the host session, saved under the workspace and stopped at release.
- **`network_fault`:** while capture is on, make matching requests fail. A failure is a status code, a delay, a dropped connection or a replaced body. It needs the user's `network-faults` opt-in, the rules are listed in `network` results, and they are cleared at release.
- **iOS network capture, optional:** it needs the user's `ios-network-capture` opt-in, plus a setup guide (docs/ios-network-capture.md) for simulators and real devices.
  - On a simulator: mitmdump local capture of the app's process, with mitmproxy's CA added to the simulator keychain.
  - On a real iPhone: mitmdump listens on the LAN, and the user sets the Wi-Fi proxy and trusts the certificate by hand.
- **`app_state`:** read-only and masked. It lists the app's files, reads shared preferences or plists and text files, and runs read-only SQLite queries on a copy of a database.
  - Android: `run-as`, so debuggable builds only.
  - iOS: the simulator's app data container.
- **`perf`:** frame stats (total frames, janky frames, frame-time percentiles) and memory (PSS) for the session's app on Android, with `reset` to measure one flow. iOS reports memory only, on simulators.
- **Skills:** `apollo-reproduce-bug` and `apollo-fix-app` use the new tools.

## Out of scope
- iOS fault injection on real devices: same proxy as capture, so it works where capture works, but it is not tested on CI.
- Apps that pin certificates.
- Writing app state.
- iOS frame stats.
- Symbolicating on Linux for iOS.

## Impact
- Code: `packages/mcp` (host tools), `packages/network` (fault rules addon, local and LAN modes), `packages/devices` (perf, app state, recording hooks), `packages/security` (adb allowlist: `run-as`, `dumpsys gfxinfo/meminfo`), `packages/spec` (env `symbols:`), `skills/`, `docs/`.
- Spec: `mcp-server`.
