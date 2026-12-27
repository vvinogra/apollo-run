---
name: apollo-fix-app
description: Fix a mobile app bug and prove the fix on a device through the apollo MCP server's host-mode tools - change the code, rebuild, install_app, re-check the screen, logs, network, stored data and performance (wait_for_condition, set_network_faults, get_app_state, get_app_performance), then run the regression test. Use for "fix this crash and check it on the emulator", "the login button does nothing, fix it", or after apollo-reproduce-bug found the cause.
license: Apache-2.0
---

# Fix an app bug and check it on the device

You change the app's code, rebuild it, install the new build on the device with `install_app` and
check that the bug is gone: the same steps, the screen, the log and the requests. You finish with a
test run, so the fix is proven by a passing test and not only by your own look.

Start from evidence. If you do not yet know how to trigger the bug or where it comes from, use
**apollo-reproduce-bug** first: it ends with the cause and a failing test.

## Principles

- **Fix the cause the evidence points at.** A crash trace, a failed request or a wrong value on the
  screen tells you where. Keep the change narrow: no refactors around it, no defensive branches
  for cases that cannot happen.
- **Never weaken the test to get green.** The regression test describes the expected behaviour. If
  you believe the test is wrong, say why with evidence and ask the user before changing it.
- **Ask before rebuilding** when the build is slow or the build command is not obvious. Use the
  project's own build (Gradle task, `xcodebuild` scheme, React Native / Flutter command) and say
  which one you ran.
- **Check on the same device** the bug reproduced on, then on the other platform if the fix
  touches shared code and a device is free.
- Host mode's limits still hold: only the session's app, only the opt-ins the user gave, no
  secrets typed. Release the device when you are done.

## Workflow

### 1. Know the bug

You need: the steps that trigger it, the evidence (crash trace, failed request, log lines, screen),
the code location, and a regression test (or the steps to save one). If any is missing, get it with
**apollo-reproduce-bug**.

### 2. Change the code

Edit the app in this repository. When the cause is in the backend or a third-party service, say so
and stop: a fix in the app that hides a server error is not a fix.

### 3. Rebuild and install

1. Build the app for the device's platform: a debug .apk for Android, a simulator .app or a signed
   .ipa for iOS (a real iPhone needs a build for devices). A host session is released after 10
   minutes without a host tool call, so `release_device` before a long build (or expect
   that release) and acquire the device again afterwards.
2. In the host session (`acquire_device` again if you released it, with `captureNetwork: true` again
   if you will need `get_network_requests` or `set_network_faults`), `install_app { file }` with the
   build's path relative to the workspace root. For a release or minified build, add `symbols`
   (its `mapping.txt` or `.app.dSYM`) so any crash comes back with source names and lines. Without `file` it installs the env's `app_file`.
   It launches the app after installing (`launch: false` to only install); `clearState: true`
   starts fresh and needs the user's clear-state opt-in.
3. A refusal names the reason: another app's id, a build for another platform or for the
   simulator on a real device, a minimum OS above the device's, a session app no workspace env
   names. Fix the build, not the check.
   An install can take minutes; a client with a short request timeout may give up first.

### 4. Check on the device

Repeat the reproduction steps with `observe_device` and `act_on_device`. Where the app answers later, use
`wait_for_condition` (`{ element: "Order placed" }`, `{ gone: "Loading" }`) rather than observing in a loop.
Then:

- `get_app_logs { since: "session" }`: no crash in `crashes`, no error lines for the path you fixed. A
  crash's stack names the source file and line when symbols are known; go there.
- `get_network_requests { failedOnly: true }` (with `captureNetwork`): the request that failed now succeeds, or
  the app handles its failure. On Android only plain HTTP is recorded: an HTTPS request is never listed
  (`warnings` names the servers), so check those in `get_app_logs` and on screen, and fault rules cannot reach them.
- When the fix is about handling a backend failure, make that failure happen again with
  `set_network_faults` (the user's `network-faults` opt-in; each `match` starts with the server's host,
  for example `api.example.com/checkout`) and check the app now shows an error or retries instead
  of crashing or hanging. Clear the rules with `rules: []` afterwards.
- `get_app_state` when the fix changes what the app stores: read the preference, file or table
  (`{ kind: "db", path: "app.db", query: "SELECT ..." }`) and confirm the value. It only reads, and
  needs a debuggable build on Android.
- `get_app_performance` when the fix is about jank or memory: `get_app_performance { reset: true }`, repeat the action, `get_app_performance`,
  and compare janky frames, frame-time percentiles and memory with the numbers from before.
- `observe_device` (`includeScreenshot: true` when you need to see it) or `get_ui_tree`: the screen shows the expected state.

If the bug is still there, go back to step 2 with the new evidence. Two or three rounds without
progress means the cause is elsewhere: re-read the evidence rather than piling on changes.

### 5. Prove it with a test

1. If there is no regression test yet, save one now: `save_as_test { name, file, steps, assert }`
   from this session's steps, with the expected end state as `assert` checks (see
   **apollo-reproduce-bug** step 4).
2. If the user wants proof to attach to the issue or pull request, `export_bug_report { session,
   title }` before releasing: a Markdown report of the fixed build with its steps, logs and a final
   screenshot. For a video too, wrap the check in step 4 with `record_screen { command: "start" }` and
   `record_screen { command: "stop" }`; the report lists the recording.
3. `release_device`, so the test run can lease the device.
4. Ask the user before running: a test run drives the device again and, if a model is configured, spends money (without one you
   answer its questions with `answer_run`). Then
   run the regression test, and the tests around the changed code: `run_tests { tests: [...] }`, and
   `get_run { runId, waitS: 45 }` until it is done (see **apollo-use-cli**). A run installs the env's
   `app_file` first. To test the new build, either keep it installed from step 3 and run with
   `install: false, device: <the device you installed it on>` and the same `env` (a run otherwise
   leases any free device, which may not have the build), or ask the user before pointing the env's `app_file` at it.
5. If it fails, read the trace (`inspect_trace`) and follow **apollo-test-and-fix**: fix the app,
   or the test only when the evidence says the test is wrong.

### 6. Report

Tell the user, briefly: the cause, the change (files), the build you installed, what you checked on
the device (including any fault you injected and the perf numbers before and after), and the test
run's result with its report path, plus the `export_bug_report` path if you wrote one. Name anything left unchecked (the other
platform, a real device, a backend change that is still needed).

## What this skill does not do

- Find a bug's cause from scratch: **apollo-reproduce-bug**.
- Write broad test coverage: **apollo-generate-test**.
- Change tests or checks to make a run green without the user's say.
