## Why
Host-agent mode lets a coding agent drive a device (`acquire_device`, `observe`, `act`, `release_device`), but it only sees the screen. To fix a mobile bug the agent also needs what the app logged, what the full view tree looks like, what the app sent over the network, a way to put a fresh build on the device, and a way to keep the reproduction as a regression test. Today it has to leave apollo for adb, simctl and hand-written YAML, outside the session's boundary and its secret masking.

## What Changes
- `logs`: the session's device log since the session began or since the last act, filtered to the session's app (another scope needs the user's opt-in), with crashes and ANRs pulled out, secrets and token-like values masked.
- `save_as_test`: the session's performed actions as a YAML test (natural-language steps, `device:` steps for network and biometrics, optional `assert: visible` checks), validated with the test DSL and written under the tests directory; never overwrites without asking.
- `ui_tree`: the whole view hierarchy of a fresh observation (ids, roles, texts, bounds, flags, window package), masked like `observe`, for mapping screens to source.
- `network`: opt-in capture for a session (`acquire_device` `captureNetwork`, Android), and a redacted summary of the requests since the session began or the last act.
- `install_app`: install a build of the session's app (the env's `app_file`, or a file inside the workspace) and relaunch it. Restarting without a new build stays `act launch_app`.
- Device state (deep links, permissions, locale, appearance, location, network, biometrics) stays `act`'s, under the same opt-ins; the skills say how.
- Skills: `apollo-reproduce-bug` (bug report to repro, evidence and a saved test) and `apollo-fix-app` (fix with host mode: logs, ui_tree, install_app, re-check, save_as_test).

## Impact
- `packages/mcp` (host sessions and tools), `packages/devices` (Android app process ids for log filtering), `packages/network` (live capture for a host session), `skills/`.
- Spec: `mcp-server`.
