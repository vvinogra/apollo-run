# How apollo-run works

This page walks through a run from the YAML file to the reports, then covers the two ways a coding
agent can use apollo-run over MCP. Each section links to the package README that has the details,
and `openspec/specs/` holds the requirements each part implements.

```
 .apollo/tests/*.yaml ──► @apollo-run/spec ──► @apollo-run/runner ──► @apollo-run/agent ──► @apollo-run/devices ──► drivers/
  tests, flows, env,       load, compile,    plan the run,      observe, plan,     Driver interface,    gRPC servers on
  suites                   secrets vault     lease devices,     ground, act,       device pool          the device or
                                             budgets, replay,   verify                                  simulator
                                             reports
                                                 │                  │
                                                 ▼                  ▼
                                    junit.xml, summary.json,   @apollo-run/providers
                                    events.jsonl, video, HAR   (any LLM, per role)
```

## 1. The workspace

A workspace is the nearest directory, walking up from where you run `apollo-run`, that holds `.apollo/`
or `apollo.config.yaml`:

```
.apollo/
  tests/    test files (*.yaml), any depth
  flows/    reusable sub-flows
  env/      env files: app ids, app builds, variables, secrets
  suites/   named selections of tests
  cache/    the replay cache (written by runs)
```

`apollo.config.yaml` can move the tests, flows, env and suites folders (`paths:`; the cache stays
in `.apollo/cache`) and hold a `models:` section. The full
example workspace is in [`examples/`](../examples).

## 2. The test DSL

A test is a YAML file. Steps are plain language for the agent, or deterministic objects that run
with no model call.

```yaml
name: Log in with a valid account
tags: [smoke, auth]
platforms: [android, ios]     # omit for both
timeout_s: 180                # wall-clock limit per attempt
max_cost_usd: 0.30            # model spend limit per attempt
retries: 1
setup:
  - flow: open-app            # inline .apollo/flows/open-app.yaml
steps:
  - Tap "Sign in"
  - Enter ${secrets.email} in the email field
  - Enter ${secrets.password} in the password field
  - Tap "Continue"
  - assert: { visible: "Home" }
expected_state:
  - The home screen greets the signed-in user by first name
teardown:
  - Sign out
```

| Step | What it does |
| --- | --- |
| `- Tap "Sign in"` or `- do: Tap "Sign in"` | A goal for the agent loop (section 5). |
| `- assert: {...}` | A deterministic check on the live UI hierarchy: `visible`, `not_visible`, `text_equals {target, value}`, `app_in_foreground` (one app id, or `{android, ios}`), `checked`, `unchecked`, `enabled`, `disabled`. It waits for the screen to settle, and if it fails the test fails, whatever any model says. |
| `- device: {...}` | A deterministic device action, one per step (below). |
| `- remember: {as: code, text_of: "Invite code"}` | Reads the text of the one matching element into `${memory.code}` for later steps. |
| `- flow: login` with `with: {...}` | Inlines a sub-flow with parameters. Flows can call flows; cycles are an error. |

A step in its object form also takes `platform: android` or `platform: ios`, to run on that platform
only ([platform-limited steps](../packages/spec/README.md#platform-limited-steps)).

`expected_state` text entries are judged after every step of `steps` has run. In `flash` the planner
judges them, in a step of their own that only looks: it may wait for the screen (at most five
times), and any other action it asks for fails the test. When the last step is a plain-language one,
that look is also shown the screens around the step's last action other than a wait, so a toast or
snackbar that action produced still counts after it is gone. The screens seen while waiting since,
in that step and in the look itself, are kept beside them, so a message that was up only during a
wait counts too. With `--verify-expected` the verifier judges them as well. In `pro` the independent
verifier judges them together with the last step when that is a plain-language one, else in such a
look-only step. From the waits, screens whose elements differ are kept, and of those that differ only
in pixels (a toast drawn outside the element tree) the two newest, sent as screenshots with the one
from before the action. The screen the action ended on is sent the same way when only its pixels
differ. The prompt budget drops those compared screenshots before anything else; the screen the action
ended on and the newest one seen while waiting keep theirs for longer.
The `assert:` entries are checked deterministically after that.

References: `${variables.x}` and `${params.x}` are filled in when the file loads. `${secrets.x}` is
never filled in at load time: prompts, logs and reports only ever hold the placeholder, and the
real value is typed on the device only. `params:` turns one file into one test per data row.
Unknown fields are errors that name the file, line and field, so a typo such as `retry:` fails
loudly.

### Device steps

A `device:` step changes the device around the app, without the model:

```yaml
steps:
  - device: { biometric: match }                  # enroll | match | no_match (enroll: see below)
  - device: { network: offline }                  # online | offline | {mode, speed, delay} (Android)
  - device: { push: { title: "Sale", body: "50% off today" } }
  - device: { image: { file: fixtures/receipt.png, to: gallery } }   # camera | gallery; path relative to this file
  - device: { otp: { totp: login_seed, save_as: code } }             # or {email: {inbox: ...}, save_as}
  - Enter ${secrets.code} in the verification code field
```

A one-time code (`otp`) comes from a TOTP seed held as a secret, or from a Mailpit or Mailosaur
inbox declared under `inboxes:` in the env file. It is stored as a runtime secret for that test
attempt only, so it is masked everywhere like any other secret.

`biometric: enroll` enrolls on an iOS simulator only. On an Android emulator it enrolls nothing: it
passes when a fingerprint is already enrolled (`match` touches finger 1), and otherwise fails saying
how to enroll one in the AVD.
Which device can do what (for example, network shaping on Android only, camera images on the Android
emulator, only `otp` on a real iPhone) is in `openspec/specs/environment-actions/spec.md`.

### Multi-device tests

A test that declares `devices:` drives two or more devices, for chat, calls or pairing flows:

```yaml
name: Invite a friend
devices:
  alice: { platform: android }
  bob: {}                          # any platform the run allows
steps:
  - Open the invite screen         # no on: runs on the first role (alice)
  - remember: { as: code, text_of: "Invite code" }
  - on: bob
    do: Enter ${memory.code} in the "Join with a code" field and tap "Join"
  - on: alice
    assert: { visible: "Bob joined" }
```

The runner leases all of the test's devices or none, then runs the steps one at a time in file
order, each on its role's device, under one test budget. `${memory.x}` values are masked in every
report. The replay cache is off for multi-device tests and for tests that use `remember`.

### Env files and suites

An env file (`.apollo/env/dev.yaml`, chosen with `--env`) holds the app id per platform, the app
build under test (`app_file`), plain `variables`, `secrets` as `${ENV_VAR}` references and email
`inboxes`. A suite file (`.apollo/suites/smoke.yaml`) selects tests by path, glob and tag.

Details: [packages/spec/README.md](../packages/spec/README.md).

## 3. Devices and drivers

`apollo-run run` finds devices through the device pool in `@apollo-run/devices`. Each one is driven by a
small gRPC server that runs on the device and speaks `proto/apollo/driver.proto`:

| Device | Driver | Started with | Notes |
| --- | --- | --- | --- |
| Android emulator or device | Kotlin instrumentation server (`drivers/android`) | `adb install`, `am instrument`, `adb forward` | Video with scrcpy, logs with logcat. |
| iOS simulator | Swift XCUITest runner (`drivers/ios`) | `simctl launch` | Video with `simctl io recordVideo`. |
| iPhone or iPad on USB, iOS 18+ | the same XCUITest runner, signed with your Apple team | `xcodebuild`, `iproxy`, `devicectl` | No video, permissions, biometrics, network, push or image steps. Setup: [ios-real-devices.md](ios-real-devices.md). |

Android uses the `adb` under `ANDROID_HOME`, else under `ANDROID_SDK_ROOT`, else the one on
`PATH`, and `scrcpy` runs that same one. An adb server on another computer (`ADB_SERVER_HOST`,
`ANDROID_ADB_SERVER_ADDRESS` or `ADB_SERVER_SOCKET` naming one) does not work yet: the ports
`adb forward` and `adb reverse` open are on that computer, while the driver is reached and `scrcpy`
listens on this one. `doctor`, `apollo-run devices`, `run --dry-run`, the MCP server's `list_devices`
and the errors of a driver that does not answer and of a failed recording say so; run apollo-run on
the computer the devices are on. Forwarding the driver's port here with `ssh -L` does not help, since
apollo-run takes a port nothing listens on. Any way of writing this computer (`localhost`, `127.1`,
`[::1]`), one of its addresses and its host name exactly as `hostname` prints it count as this
computer, and so does a socket file (`ADB_SERVER_SOCKET=localfilesystem:...`). A test that runs on
either platform takes a device of a remote server only when there is no other it could lease, and
the MCP server's `acquire_device` chooses the same way.

So a server reached through a tunnel (`ssh -L` of its port or socket) counts as this computer and
does not work either. `doctor`, `apollo-run devices`, `run --dry-run` and `list_devices` find that
out: on one ready device they have adb forward a port of its choice, try it on this computer and
remove the forward. When nothing listens here although the server still lists the forward, its
devices are `needs_action`; a server on this computer is not taken for a tunneled one. A run does
not look, so a test with no platform may still take such a device: it shows when its driver does
not answer, and the error says first to run apollo-run where the server runs.

How a device is chosen:

- `--platform android|ios` uses only devices of that platform. Tests for the other platform are
  skipped, with the reason in every report.
- `--device <serial or udid>` uses that device. An emulator attached with `adb connect` (an `ip:port`
  serial) works like any other, but the `biometric` step, camera images, `network: offline` (it would
  cut the connection; the agent is not offered `set_network` there and is told not to go offline
  through the Settings app either) and the network `speed` and `delay` presets need the emulator's own
  `emulator-NNNN` serial.
- With neither, a test that runs on one platform only leases a device of that platform. If none is
  connected it is skipped, with a reason that says what to connect or boot. The run can still exit 0;
  with `--fail-on-no-device` it exits 3, so CI does not read it as a full pass.
- `--shards N` runs up to N tests at once, each on its own device, with one merged report.

Leases use lock files, so two `apollo-run` processes on one machine never drive the same device. A
test that stopped part-way (a timeout, a cancel, an error) resets its device when it gives it
back; a device whose reset fails is not used again in that run.

What a test changes is also put back when it gives the device back, whether it passed or not: the
appearance, language, rotation and app permissions, a location set with `set_location`, images it
added to the Android gallery, an image it showed to the Android emulator's camera (the default image
comes back, not an earlier custom one), and on the iOS simulator a Face ID / Touch ID enrollment made
with `biometric: enroll`. A setting the test did not change is not read or written, and one that cannot be
restored is a warning. What is not put back: the iOS simulator cannot report a permission, so a changed
one goes back to "never asked", also one a script had granted before the run (a later test that needs it
can grant it in a plain-language step, with `--allow set-permissions`); a simulator's location is cleared,
not set to an earlier one; images added to the iOS gallery stay, as do the app's own data and the
capture's root certificate on a simulator; and a process that is killed outright restores nothing.

A system dialog left open on an iOS simulator, such as a permission prompt a killed run never answered,
blocks the driver there. The next run closes it by restarting the simulator's home screen, which adds
about 40 s to its start, and resets the permission so the app asks again; one that cannot be reset is a
warning. On a real iPhone or iPad, answer the dialog yourself.

Permission names (the `set_permissions` action) mean the same on both platforms where the platform has
the permission. A name it lacks fails the action and lists the names it takes. Real iPhones cannot set
permissions.

| Name | Android | iOS simulator |
| --- | --- | --- |
| `calendar`, `camera`, `contacts`, `medialibrary`, `microphone`, `motion`, `photos` | yes | yes |
| `location` | precise, approximate and background | always |
| `location_when_in_use` | precise and approximate | while in use |
| `reminders`, `siri` | no | yes |
| `bluetooth`, `notifications`, `phone`, `sms`, `storage` | yes | no |

Android also takes full names such as `android.permission.RECORD_AUDIO`.

apollo installs its driver on the device when it first uses it, with no opt-in.
Its SHA-256 must match the pinned value before it is installed. Build the drivers with
`scripts/build-drivers-android.sh` and `scripts/build-drivers-ios.sh`
([drivers/README.md](../drivers/README.md)). When the env file names `app_file`, `apollo-run run`
installs that build once on each device it leases (skip it with `--no-install`).

Details: [packages/devices/README.md](../packages/devices/README.md).

## 4. Models

Every model call goes through `@apollo-run/providers`, which picks a model per role: `planner`,
`grounder` and `verifier` (`models.roles` also accepts `summarizer`, which nothing calls yet). There
is no built-in default: set `models.default` (or `APOLLO_MODEL`), or `apollo-run run` stops with a config error (over MCP the calling agent answers instead, see [The MCP server](#10-the-mcp-server)). Model ids are `provider/model`: `anthropic/...`,
`openai/...`, `google/...`, `google-vertex/...`, `amazon-bedrock/...`, `ollama/...`, or any
OpenAI-compatible endpoint you name. API keys come from environment variables, never from a file.

```yaml
# ~/.config/apollo/config.yaml (trusted) or the workspace apollo.config.yaml (untrusted)
models:
  default: anthropic/claude-sonnet-5-5
  roles:
    grounder: { model: google/gemini-2.5-flash }
```

`speed: fast` (or `APOLLO_SPEED=fast`) trades some accuracy for quicker model calls. Every role
that sets no `reasoning_effort` gets `low`. With an Anthropic default model, the grounder also gets
`anthropic/claude-haiku-5-5` when it names no model. Whatever a role sets for itself wins. The
default, `speed: default`, leaves the models' own defaults alone. Each run's summary shows time per
action phase, so you can compare both settings on your own tests.

`batch_actions: 4` (or `APOLLO_BATCH_ACTIONS=4`, 1 to 4, default 1) is an experiment: the planner may
give a short run of actions in one turn, such as typing into every field of a form and then tapping
Save. Only taps, typing, keys, hiding the keyboard and back may follow the first action, each naming
its element by index. A later action runs only while its element is still where the planner saw it
and above the keyboard, and only after the action before it went through and, unless it was a tap,
changed the screen;
otherwise the rest is dropped and the planner looks again. Every action still counts against the
budget.

Every call has a timeout and the test's abort signal, its output is schema-checked (with one repair
retry), and its tokens and dollar cost are charged to the test and the run. The workspace config
arrives through pull requests, so it cannot point a built-in key at another host or grant agent
opt-ins. Details: [packages/providers/README.md](../packages/providers/README.md).

## 5. The agent loop

Each plain-language step is one goal for the agent (`@apollo-run/agent`). The loop repeats:

1. **Observe.** Wait until the screen is stable (screenshot hashes stop changing), then read the
   screenshot, the UI hierarchy and the foreground app. The hierarchy becomes a compact element
   list: `[12] Button "Sign in" id="login" @(40,900,1000,120)`.
2. **Plan.** The planner model sees the goal, the screen and a compressed history of earlier turns,
   and returns either one action (tap, input_text, swipe, drag, pinch, back, launch_app, and so on)
   or a verdict: done or failed.
3. **Ground.** The action names its target by description and, when one line clearly matches, by
   its `[index]` in the element list. Without an index, the grounder model finds the element or a
   point on the screenshot.
4. **Act.** The action passes the action policy first: actions that need an opt-in (`--allow`) are
   refused. A test may leave the app under test, for example to tap Allow on a permission dialog or
   to change something in Settings; `stay_in_app: true` in the test file forbids it. Typed `${secrets.x}` placeholders are
   resolved only here, for the device.

**What a step knows about earlier ones.** A step is its own goal, but the agent is also told what
the steps of the same test that already ran were asked to do, and what they kept for later, so a
later step can refer to them: `Delete the item you added`. A step keeps a value when its goal asks
for it (`Open the event and remember its title`, then `Verify the first card shows the remembered
title`), or the name of an item it picked that the goal does not name. Nothing else of its screens
or working notes is passed on. A kept value is what the model read off the screen: when it must be
exact and has a selector, use a `remember:` step instead. Each attempt starts with nothing, and in a
long test the oldest step lines and the longest kept values are cut (6,000 characters of steps,
4,000 of kept values).

Two profiles, chosen with `--profile`:

- **flash** (the default): the loop above. The planner's own verdict ends the step. With
  `--verify-expected` the verifier model also judges `expected_state` text, as in pro: one more
  model call for each test that has it.
- **pro**: before each action, a validator checks the target against a fresh observation and
  re-grounds it if it moved or vanished. When the planner says done, an independent verifier
  model, which did not choose the actions, judges the final screen against the goal. It is told the
  earlier steps and what they kept too, never anything the planner wrote in the step it judges.

Guards in both profiles: a no-progress guard fails a step as `stuck` after repeated actions that
do not change the screen, the prompt stays under a token budget by folding older turns into a
short summary (with no model call), and each step has an action limit.

## 6. Budgets

| Limit | Set in the test | Capped from the CLI | When reached |
| --- | --- | --- | --- |
| Test time | `timeout_s` | `--timeout-s` | the test stops with reason `timeout` (exit 1) |
| Test cost | `max_cost_usd` | `--max-cost-usd` | the test stops with reason `budget` (exit 1) |
| Device actions | `max_actions` | `--max-actions` | the test stops with reason `budget`, scope `actions` (exit 1) |
| Run cost | | `--max-run-cost-usd` (default $20, or `limits.max_run_cost_usd`) | running tests stop and no new test starts (exit 4) |

A CLI cap only lowers a test's own limit, never raises it. Each step also has its own limit of 25
actions, or the test's `max_actions_per_step`; in a test with a single step and a larger
`max_actions`, that step may use the test's whole total, so a long task written as one goal is not
cut off at 25. Each tap counts as an action
(a repeated tap once per tap), and typing right after a single tap counts with it: tapping a field
and typing into it is one action.

Teardown runs under its own budget: the test's `max_cost_usd` again, or its `teardown_max_cost_usd`,
and 30 seconds, or its `teardown_timeout_s`. Every step of it runs, also after one that failed. A failed teardown does not
change the test's verdict or the exit code; it is a warning on stderr and in the reports. Spend
against each limit is in the reports.

## 7. Replay cache and self-heal

When a test passes, the runner stores each step's resolved actions in `.apollo/cache/`, under a key
that chains the step texts with the test, platform, screen size and the sha256 of the app build
(`app_file`). The next run replays those actions with no model call (a written check is still
looked at, below):

- Every cached target must be found again on the live screen (visible, with the same ids, text,
  label and hint), and every action must pass the same action policy as a live one. A target that is
  not on the screen yet is looked for again for about 2.5 s.
- When a target is gone or renamed, that step runs live from the current screen. If it passes, only
  that step's entry is rewritten. This is the self-heal.
- On iOS, typing or a key that nothing on the screen is seen to take is sent, and the step then runs
  live too, so that a model judges the screen. An input the app hides looks like this, so such a step
  calls the model on every run.
- A step that also asks to check something (`Verify ...`, `Tap Next and check ...`) is looked at
  again after its replayed actions, with one model call that may only look. When part of the check
  could only be seen between two of its actions, the step is not cached and runs live every time.
  `expected_state` text is judged by a model on every run too. An `assert:` step is checked with no
  model call.
- Editing a step invalidates that step and the steps after it, a `device:` step included.
- A step that kept a value for later steps, and every step after it in the test, runs live every
  time and is not stored: a replay calls no model, so it would keep nothing and could not use what
  was kept.
- The cache is read only when the env file names `app_file`, so a cached step never replays on a
  different build. `--cache off` turns it off and `--cache update` re-records every step live.
- A step that typed a real secret value is never stored. A bad or unwritable cache only warns.

Details: [packages/replay/README.md](../packages/replay/README.md).

## 8. Reports

`apollo-run run` writes to `--artifacts` (default `./artifacts`):

| File | What |
| --- | --- |
| `junit.xml` | One testcase per test, with skips, failures, flaky reruns and warnings. |
| `summary.json` | Totals, each test's status, verdict source, reason, cost and artifacts, and run problems. Its fields, JSON Schema and compatibility rule: [summary-json.md](summary-json.md). |
| `summary.md` | The same as a Markdown table, with the run's warnings, for a CI job summary. |
| `tests/<id>/events.jsonl` | Every step, action, grounding, verdict and model call of an attempt, plus its screenshots. A retried test's attempts are in `attempts/<n>/<id>/`. |
| `video.mp4` | With `--record-video`, next to the attempt's `events.jsonl`: its screen, in step with the events (`video-<role>.mp4` per role of a multi-device test). |
| `network.har` | With `--capture-network` (Android), next to the attempt's `events.jsonl`: its plain HTTP traffic through mitmdump, redacted (see [Network capture](#network-capture)). |

`junit.xml` and `summary.md` are written once, when the run ends, whatever its outcome.
`apollo-run run` also keeps `summary.json` up to date while the run goes: it is written when the run's first test
asks for a device, with every test listed as not finished, and again after every test finishes,
each time as a whole file put in place atomically. Until the run ends it says `"state": "running"`
and has no `outcome` or `exitCode`; the final file says `"state": "done"`. So a watcher can poll
it, and a run that is killed leaves a summary that says how far it got. When a run starts, the
previous run's `junit.xml` and `summary.md` are removed (neither can say "still running"), so the
directory never holds one run's `summary.json` next to another run's reports. A run the MCP
server starts writes its three reports once, at the end (`get_run` is how it is followed).

The exception is a run whose configuration fails (exit `2`: no workspace, a test, env, suite or
models file that does not load, no test matched): it writes nothing. No artifacts directory is
created and an earlier run's reports stay as they were; the problem is on stderr. The exit codes
are in [9. The CLI](#9-the-cli). A test that passes on a retry is reported as flaky; `--strict`
counts it as failed.

**Report viewer.** `@apollo-run/report-web` serves an artifacts directory on 127.0.0.1 with a random
token: the runs, each test's step timeline with screenshots, the video in step with the steps, the
Network panel, and live progress of a run still going. Open it with:

```bash
apollo-run report               # ./artifacts; or name a dir: apollo-run report ci-artifacts/run-42
```

It prints the URL to open (with the token) and serves until Ctrl-C. `--port <n>` picks the port.

**Secret masking.** Secret values are replaced with their placeholders in prompts, logs, events,
JUnit, summaries and HAR files, including URL-encoded, JSON-escaped, HTML-escaped and base64 forms.
Screenshots and video cannot be scrubbed, so once a test's events reference a secret its later
screenshots are not written, and a test that uses secrets is not recorded at all. Remembered
values (`${memory.x}`) are masked in every attempt's saved events and HAR once the test ends.

### Network capture

`apollo-run run --capture-network` (Android) starts a `mitmdump` per device of each test attempt,
points the device's proxy at it over `adb reverse`, and writes what went through to the attempt's
`network.har`. A multi-device test captures every Android role into the one file, each entry naming
its role (`_device`); a role that cannot be captured (an iOS simulator) is listed in
`network.devicesNotCaptured`.

**Only plain HTTP is recorded.** An Android app trusts a certificate authority the capture could
add only if its network security config says so (or, on a rooted device, a system certificate),
and apollo installs neither. So the capture leaves TLS alone: HTTPS connections pass through to the
server unchanged and the app behaves as it does without capture. The run warns about this once, and
each test's `network.httpsNotCaptured` and the report's Network panel name the servers whose
connections were not recorded, with how many. That is expected and does not change a test's status
or the exit code. To record an app's API calls, run it against a build or backend that speaks plain
HTTP.

**An app that ignores the system proxy is not captured at all**, not even its plain HTTP: Dart's and
Flutter's `HttpClient` do by default. A request is recorded once it is answered or fails, so one
still waiting when the test ends is not in the capture either. So an empty list does not mean the
app sent nothing. A test that recorded no request is named in a warning at the end of the run, and
the report's Network panel and `get_network_requests` say the same.

A run that may put a test on an iOS device (no `--platform`) warns before it starts: iOS traffic is
not captured, and a test with no Android device ends as an error. When the device already uses the
proxy's port, the capture takes another one (three tries).

**A dev server on your computer.** An emulator app reaches it at `10.0.2.2` (or a name that resolves
to it) during capture as without it, and the requests are recorded under the address the app used.

**The app's `localhost`** goes through the proxy too, and means what it means without capture. A port
`adb reverse` forwards leads to your computer: after `adb reverse tcp:3000 tcp:8081` the app's
`localhost:3000` reaches port 8081 there. Any other port is the device's own, so a server running on
the device answers (the capture reaches it over an `adb forward`, which it removes with the proxy).
Both are recorded as the app asked. To reach a server on your computer through `localhost`, set the
`adb reverse` up, as you would without capture; the same goes for a name that only your computer
resolves to loopback (a hosts-file entry). The list is read when the capture starts (for each
test attempt of a run, and at `acquire_device`); a forward added later works too, but a forward
removed or changed later is not noticed. With an adb server on another computer, both lead to the
computer that runs apollo-run (a port with no forward to the same port, a forwarded one to the
forward's port); a run and a host session with capture warn of this. The server is on another
computer when the host `adb` goes by (`ADB_SERVER_HOST`, else `ANDROID_ADB_SERVER_ADDRESS`) is not
loopback. With neither `ADB_SERVER_HOST` nor `ANDROID_ADB_SERVER_PORT` set, `adb` goes by
`ADB_SERVER_SOCKET` instead, if set: any socket but a loopback (or `0.0.0.0`) `tcp:` address
counts as remote.

Details: [packages/report-web/README.md](../packages/report-web/README.md),
[packages/network/README.md](../packages/network/README.md),
[packages/cli/README.md](../packages/cli/README.md).

## 9. The CLI

```bash
apollo-run run                                   # every test, default env (dev)
apollo-run run auth/login.yaml --env staging     # one test
apollo-run run --suite smoke --platform android  # a suite on Android only
apollo-run run --tag smoke --exclude-tag slow --shards 2 --retries 1
apollo-run run --profile pro --record-video --capture-network
apollo-run run --allow biometrics,deep-links     # agent opt-ins for this run
apollo-run run --device emulator-5554 --device emulator-5556 --cache update
apollo-run run --last-failed                     # only what did not pass in the previous run
apollo-run run --quiet                           # no progress lines; or --debug for diagnostics
apollo-run run --suite smoke --dry-run           # the plan: tests, models, limits, devices; nothing runs
apollo-run run --tag smoke --quiet --json        # stdout is one JSON document: the result
apollo-run list --tag smoke --json               # the tests and suites, as JSON
apollo-run devices --platform android            # what it can run on
```

Help is per command: `apollo-run --help` is a short overview, and `apollo-run <command> --help`
(or `apollo-run help <command>`, `apollo-run help mcp install`) lists that command's flags with
examples. `apollo-run run --help` has every run flag, the environment variables and the exit codes.
The longer explanations are also help topics, so the terminal has them too:

| `apollo-run help <topic>` | What it explains |
| --- | --- |
| `cache` | The replay cache and the `--cache` modes ([7](#7-replay-cache-and-self-heal)) |
| `install` | How `app_file` is installed on each device, and `--no-install` |
| `allow` | What the agent may not do by default, `--allow` and the user config's `allow:` |
| `reset` | When a device is reset after a test, and what a failed reset does |
| `video` | `--record-video`: what is recorded, with what, and when a video is left out |
| `signals` | Ctrl-C and SIGTERM |
| `json` | `--json`, the dry run and the error codes ([below](#for-a-program)) |
| `exit-codes`, `environment` | The two lists below |

A mistyped command or flag is one line with the closest match
(`apollo-run run: unknown option "--platfrom". Did you mean "--platform"?`) and exit code 2.
`apollo-run -V` (or `--version`) prints the version.

**Errors.** Every error has one form: `apollo-run <command>: <message>` on stderr, and on the next
line a hint that says what to do, when there is one. A warning (the command went on) is
`warning: <message>`. The exit code is the process's exit status and is not printed.

```text
apollo-run run: test not found: nope.yaml
Run "apollo-run list" to see the tests; a path is relative to the tests dir (.apollo/tests).
```

After a run that did not pass, stderr ends with up to three next steps: where the summary is, how
to open the report (`apollo-run report`) and how to rerun what did not pass
(`apollo-run run --last-failed`). `--quiet` leaves them out.

### For a program

`apollo-run run --json` writes exactly one JSON document to stdout when the run ends, and
everything a person reads to stderr. The document is the run's result: `outcome`, `exitCode`, the
totals, the tests that did not pass (id, status, a one-line message, attempts, device, the
directory of its artifacts), the problems, the report paths and what to do next. Passed tests are
counted, not listed; `summary.json` has every test.

`apollo-run run --dry-run` resolves what a run resolves before its first device request, through
the same code, and prints the plan: the workspace and env, the selected and the skipped tests, the
model of each role, the limits, the devices and whether each test has a usable one now. It leases
no device, installs nothing, calls no model and writes nothing, and it exits with the code the run
would end with before its first test (0, 2 or 3). It also reads the app builds the run would
install and checks that the artifacts directory can be written, and exits 3 when not. With
`--json` the plan is one JSON document.

Every failure outside a test's own result has a stable `code` with a `message`, a `hint` and a
`retryable` flag: in the result's and the plan's `problems`, and in the error document
(`{ "schemaVersion": 1, "exitCode": 2, "error": { ... } }`) that `run`, `list`, `devices` and
`doctor` print with `--json` when they cannot print their own document, a mistyped flag included.
Text output does not show the code: it is for people, and `--debug` adds it.

The documents, their JSON Schemas, the code table and the compatibility rule are in
[machine-readable-output.md](machine-readable-output.md); `apollo-run help json` is the short
version.

**Watching a run.** While the tests run, `apollo-run run` writes one line to stderr when a test
starts, when a failed attempt is retried and when a test finishes:

```text
running 12 tests, up to 2 at once
[3/12] auth/login: started on emulator-5554 (android)
[3/12] auth/login: retry 1 of 2 on emulator-5554 (android); attempt 1 failed after 40s: no Sign in button
[3/12] auth/login: flaky (passed on attempt 2) in 1m25s, $0.03 on emulator-5554 (android)
[4/12] cart/add: failed (assertion) in 12s, $0.01 on emulator-5556 (android): expected "2 items", got "1 item"
[5/12] cart/pay: error (infra): not run: no device: none connected
```

Every line stands on its own (the test's place in the run's order and the total, its id, what
happened, where), so the lines of shards running at once can be told apart. They are plain text:
a colour for the status word, and one transient last line with the step each running test is on,
are written only when stderr is a terminal (`NO_COLOR` turns the colour off, `TERM=dumb` both).
stdout has the `models:` and `skipped` lines before the tests, and the totals and the report
paths after them (with `--json` those go to stderr and stdout is the result). `--quiet` (`-q`)
drops the progress lines, the informational lines and the next steps, never a warning, an error or
the result. To follow a run from a script while it goes, read `summary.json` ([8](#8-reports)).

**Rerunning failures.** `apollo-run run --last-failed` runs only the tests that did not pass in
the previous run, which it reads from `summary.json` in the artifacts directory (`--artifacts`):
the failed and errored ones, the ones a killed or stopped run never finished or started, the ones
skipped for lack of a connected device, and with `--strict` the flaky ones. A test that had not
passed is not skipped for a missing device in the rerun: it is an error. Rows of `params` are found
by their values, so reordering them does not rerun the wrong one. Paths, `--suite`, `--tag` and `--exclude-tag` narrow it further. The
rerun writes its own reports, so the next `--last-failed` reruns what still does not pass, the
failures a narrowed rerun left out included (`notRerun` in `summary.json`); when
nothing is left it says so and exits 0 without touching the reports. With no usable `summary.json`
(none, or one another version wrote) it is an error (exit 2, code `no_previous_run`). A test that
has been deleted since is a warning.

**Debugging.** `--debug` on any command (or `APOLLO_DEBUG=1`) writes diagnostic lines to stderr,
each starting with `debug:` and the time since the command started. For a run: which workspace,
env file, models config, limits and allow config were loaded and from where, the model of each
role, the devices and each lease, every step with its actions and verdict and whether the replay
cache hit, every model call (role, model, time, tokens, cost), retries and report writes. Never a
prompt, the model's reasoning, a screenshot or what a step types, and every line goes through the
run's secret scrubber. `doctor --debug` logs each host command it runs with its exit code;
`devices`, `list`, `init` and `mcp serve` log what they loaded. With it, an unexpected error also
prints its stack trace (without it: the message, and how to get the trace).

Ctrl-C (or SIGTERM) cancels the run: the devices stop at once, so the step in progress is cut
short, the reports are still written and the run exits 4. A driver that died is replaced where
a setting needs it, while the rest is released; what could not be put back or cleaned up is said
once. A second one, or one while the devices are released at the end, exits 130. It replaces no
driver, waits at most 1 second for one that hangs, says what stayed changed (and whether the driver
on the device may still be running), and kills the runners, screen recorders and log streams still
running before it exits. Those never receive the signal a terminal sends: they are started outside
its process group, so the first Ctrl-C can put the settings back through them. SIGHUP, as when
the terminal closes, does what the first one does; a repeat changes nothing. A reader of the
output that leaves without a signal (`apollo-run run | head -1`) cancels the run too, and a signal
after it still counts as the first.

Exit codes: 0 passed, 1 a test failed, 2 usage or config error, 3 a test errored outside its
verdict (no device, a device, driver or install failure, a refused action), 4 stopped (the run cost
limit or a cancel), 130 a second Ctrl-C. `summary.json` and the result of `run --json` carry the
same as `outcome` and `exitCode`.

Environment variables. These are the public ones; any other `APOLLO_*` variable is internal and
may change without notice.

| Variable | What it does |
| --- | --- |
| `APOLLO_MODEL`, `APOLLO_MODEL_<ROLE>` | The default model, or one role's (`PLANNER`, `GROUNDER`, `VERIFIER`, `SUMMARIZER`), over the models config |
| `APOLLO_SPEED` | `fast` or `default`, over the models config's `speed` |
| `APOLLO_BATCH_ACTIONS` | Experimental: most actions per planner turn (1 to 4), over the models config's `batch_actions` |
| `APOLLO_LLM_TIMEOUT_MS` | The default timeout of one model request |
| `APOLLO_READINESS_TIMEOUT_MS` | How long the driver on the device has to get ready, in milliseconds (60000; on a real iPhone or iPad 120000). An iOS simulator's time to launch it is not counted. MCP `acquire_device` gives a driver longer to start by what this adds to 60000 |
| `APOLLO_TRUSTED_CREDENTIAL_ENVS` | Env var names the workspace config may name as credentials (comma-separated) |
| `APOLLO_ANDROID_DRIVER_APK`, `APOLLO_ANDROID_TEST_APK`, `APOLLO_ANDROID_DRIVER_SHA256`, `APOLLO_ANDROID_TEST_SHA256` | Your own Android driver build and its checksums |
| `APOLLO_IOS_RUNNER_APP`, `APOLLO_IOS_RUNNER_SHA256` | Your own iOS simulator runner build and its checksum |
| `APOLLO_IOS_DEVICE_XCTESTRUN`, `APOLLO_IOS_TEAM_ID` | The signed runner for real iPhones and iPads, and the team that signs it |
| `APOLLO_ALLOW_UNVERIFIED_HELPERS=1` | Install a local driver build that has no pinned checksum (a mismatching checksum always fails) |
| `APOLLO_DEBUG=1` | What `--debug` gives, on any command: diagnostic lines on stderr, and the stack trace of an unexpected error |

Next to those, apollo-run reads your model provider's key from the provider's usual variable
(`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, ...) or the one the models config names (`api_key_env`), and
`XDG_CONFIG_HOME` to find the user config (`$XDG_CONFIG_HOME/apollo/config.yaml`, default
`~/.config/apollo/config.yaml`). `apollo-run help environment` prints the same list.

Install it with `npm install -g apollo-run` (or `npx apollo-run`),
or build from a checkout (`npm ci && npm run build`) and run `node <checkout>/packages/cli/dist/bin.js`. Inside the
checkout `npm exec --no -- apollo-run` works once `npm ci` has run again after the first build, which links the
bin.
For CI, see [examples/ci](../examples/ci/README.md).

## 10. The MCP server

`apollo-run mcp serve` runs an MCP server on stdio that a coding agent (Claude Code, Codex, Cursor, VS
Code, Windsurf, Gemini CLI) starts. Install it into the agent's config from a built checkout:

```bash
apollo-run mcp install --client claude-code                  # or codex, cursor, vscode, windsurf, gemini
apollo-run mcp install --client claude-code --with-skills    # also copy the skills/ for tests and host-mode bug fixing
apollo-run mcp uninstall --client claude-code
```

The entry points at this machine's node and checkout, so it goes in your user config by default.

The server has two modes.

**YAML tests.** The agent writes or edits tests and runs them. The configured model decides each step. Without one
(or with `model: "host"`), the calling agent does: each planner, grounder and verifier call becomes a question it
answers with `answer_run`, checked against the same schema, and the test's clock is paused while a question waits:

| Tool | Does |
| --- | --- |
| `list_tests` | The workspace's tests, suites, and files that do not compile. |
| `run_tests` | Start a run, the same run `apollo-run run` makes; returns a run id at once. |
| `get_run` | State, progress, verdicts, cost and problems; can wait for the end. |
| `answer_run` | Answer the run's open question and get the next one, when the calling agent is the model. |
| `stop_run` | Cancel a run; its reports are still written. |
| `inspect_trace` | One attempt step by step: verdicts, actions, cache use, cost and screenshots. |

**Host-agent mode, with the agent's own model.** The coding agent drives the device itself, with no
apollo model, provider key or budget:

| Tool | Does |
| --- | --- |
| `list_devices` | Devices and simulators, their state, and whether a run or a session uses them. |
| `acquire_device` | Lease a device for the app named in an env file; returns a session id. |
| `observe_device` | The screen as the agent's element list plus a screenshot; `changes: true` returns only what was added, moved or removed since the last observation. |
| `act_on_device` | One action from the planner's schema (`action`), or up to 10 run in order (`actions`), on an element `[index]` or a point. Each is judged under the same action policy as a run, except that here leaving the app needs the `leave-app` opt-in and tapping a permission prompt needs `set-permissions`. The call returns a new observation. |
| `release_device` | End the session and give the device back. |
| `wait_for_condition` | Wait up to 60 s for a log line, a request, or an element to appear or go, instead of observing again and again. An element counts as gone once two readings in a row lack it, and a screen read only in part, or with no element, never counts. |
| `get_app_logs` | The device log since the last action (or the session), only the app's lines, with crashes pulled out and secrets masked. Crashes are mapped back to source when the build's symbols are known (Android `mapping.txt`, iOS dSYM: the env's `symbols:` or `install_app`'s `symbols`). |
| `save_as_test` | What the session did, as a YAML test in the tests directory, to keep a reproduced bug fixed. |
| `get_ui_tree` | Every node on screen with its id, to find the code that renders it. |
| `get_network_requests` | The app's requests since the last action (when `acquire_device` had `captureNetwork`), redacted. On Android only plain HTTP ([Network capture](#network-capture)); iOS simulators and iPhones need an opt-in and some setup: [ios-network-capture.md](ios-network-capture.md). |
| `install_app` | Install a fresh build of the session's app and relaunch it, to check a fix; `symbols` names its mapping file or dSYM. |
| `set_network_faults` | Make matching requests fail (a status, a delay, a dropped connection, a replaced body), with the user's `network-faults` opt-in. Rules affect every app on the device, so each must name the server's host (a path alone only on an iOS simulator). |
| `get_app_state` | Read, never write, the app's own data: files, preferences, a text file, or one read-only SQLite query. Secret-looking values are masked. Android needs a debuggable build; iOS works on simulators. |
| `get_app_performance` | Frame statistics (Android) and memory, to measure jank or a leak around an action. |
| `record_screen` | Start and stop a screen recording into `.apollo/recordings/`. |
| `export_bug_report` | Write the session as one Markdown bug report in `.apollo/reports/`: device and build, steps, crashes, errors, failed requests, recordings, a final screenshot and the test YAML. |

`get_server_info` and `diagnose_setup` (checks for Node, adb, Xcode, devices, driver builds and model
keys, each with a fix) work in both modes. Agent opt-ins come only from the user-level config's
`allow:` list, never from tool input.

Details: [packages/mcp/README.md](../packages/mcp/README.md).

## 11. Security defaults

No shell strings (processes get argument arrays), an allowlist for every `adb shell` command,
artifact paths that cannot leave the artifacts root, a token and loopback binding for every local
HTTP server, driver installs only with a matching hash, and an untrusted workspace
config. See [SECURITY.md](../SECURITY.md).
