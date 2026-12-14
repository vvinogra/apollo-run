# @appolo/mcp

The appolo-run MCP server. A coding agent (Claude Code, Codex, Cursor, ...) starts it over stdio
and calls its tools to run, inspect and fix mobile tests. Requirements:
`openspec/changes/add-mcp-server/specs/mcp-server/spec.md`.

## Run

The host starts `appolo-mcp` (`dist/bin.js`) in the project directory. The server finds the appolo
workspace upward from there, as `appolo run` does (the nearest `.appolo/` or `appolo.config.yaml`).

```json
{ "mcpServers": { "appolo": { "command": "appolo-mcp" } } }
```

It serves the 2025 protocol (`initialize`) and 2026-07-28 from the same tools. It exits 0 when the
host goes away: stdin closes or fails, stdout breaks (`EPIPE`), or the connection closes itself (a
line over the 10 MiB limit). It exits 129 on SIGHUP (the terminal or session went away), 130 on
SIGINT and 143 on SIGTERM. Shutdown aborts every running tool's signal, then waits up to 5 s for
those calls to finish their cleanup before it exits; calls that arrive meanwhile are refused. A
second signal exits at once. A write to a closed stdout or stderr is never a crash: logs stop and
the shutdown above runs. An uncaught exception or unhandled rejection is logged to stderr
(redacted) and always exits 1, within a second: it aborts every running tool's signal first, so
their abort listeners run, but does not wait for their cleanup.

## Tools

| Tool | Does | Hints |
| --- | --- | --- |
| `version` | Server and Node.js version, tool names, the workspace found (or why none was) | read-only, idempotent, closed-world |
| `list_tests` | The workspace's tests (id, name, file, tags, platforms, device roles, params rows), suite names, files that do not compile | read-only, idempotent, closed-world |
| `run_test` | Start a run of tests (files, ids, directories or globs); returns its run id at once | destructive, open-world |
| `run_suite` | Start a run of a suite by name, or of every test; `tests` narrows it | destructive, open-world |
| `get_run` | A run's state, progress, per-test verdicts, cost, problems, artifacts dir and log; `waitS` waits for it to end | read-only, idempotent, closed-world |
| `stop_run` | Cancel a run gracefully (current step ends, reports are written) | not destructive, idempotent, closed-world |
| `inspect_trace` | One test attempt of a run, step by step: verdicts and their source, actions, cache use, cost, the screen a step saw, its screenshot (optionally inline) | read-only, idempotent, closed-world |
| `list_devices` | Android devices and emulators, iOS simulators and devices: state, why not ready, and whether a run or the host session uses them | read-only, idempotent, closed-world |
| `acquire_device` | Host-agent mode: lease a device for `observe` / `act` (from the runs' pool); returns a session id | not destructive, closed-world |
| `observe` | The session's screen: the agent's compact element list and the screenshot as an image | read-only, idempotent, closed-world |
| `act` | One action of the planner's schema (an element by `[index]` or a point), under the planner's policy; returns a fresh observation | destructive, open-world |
| `release_device` | End the host session and give its device back | not destructive, idempotent, closed-world |
| `diagnose` | What testing on this machine needs: each check `ok`, `warn`, `fail` or `skip`, with a fix | read-only, idempotent, closed-world |

Planned (later beads): `generate_test`.

### Runs

A run is the run `appolo run` makes: `runFromOptions` in `@appolo/runner`, which the CLI calls too,
with the same options (profile, platform, device, env, retries, shards, strict, per-test caps, run
cost limit, replay cache, app install: `install: false` is `--no-install`), validated by strict zod
schemas with bounds. As from the CLI, a run leases one device per role for a multi-device test and
installs the env's `app_file` on each leased device whose driver can, once per device per run. Two CLI options are not
tool arguments: `--artifacts` (each run writes to `artifacts/mcp/<run id>/` in the workspace,
created before the run starts and never reused: an id whose directory exists, from an earlier
server say, is replaced by a new one, so runs never overwrite each other) and `--models` (a models file outside the workspace is trusted
with the user's credentials, so only the user chooses it; runs use the user-level or workspace
models config, as `appolo run` does without the flag). Envs and suites are taken by name only,
tests by paths that stay inside the tests directory.

- **Asynchronous.** `run_test` / `run_suite` return a run id (`20261214-093000-a1b2c3`) as soon as
  the run is started. `get_run` polls it; with `waitS` (0 to 300) it holds the call until the run
  ends or the time is up. While a call waits (`run_*` or `get_run` with `waitS`), the server sends
  MCP progress notifications if the client gave a `progressToken`: an increasing counter and a line
  such as `1/2 tests finished; running login (step 3: Tap Login)`. Notifications stop when the
  call returns, as the protocol requires; after that, poll.
- **Results.** State (`running`, `stopping`, `done`), outcome and `appolo run`'s exit code (0
  passed, 1 failed, 2 error or cancelled), per-test verdicts as in `summary.json` (status, failure
  type, message, time, cost), totals, the run's spend against its cost limit, problems, report
  paths and the last 100 output lines. A test's artifacts are listed compactly: its `events.jsonl`
  (one per attempt, at most 3: the first attempt's and the last two, as the last one decides the
  verdict) and `omittedArtifacts`, the count of the rest (screenshots next to it, attempts in
  between); all of them are under `artifactsDir`. Paths are relative to the
  workspace root. Messages are scrubbed with the env's vault, then go through the server's
  redactor.
- **Limits.** Every run has a cost limit, and it is per run: by default 20 USD (the CLI's
  default), and a call may set a lower one but not a higher one: the call is refused. Each run
  gets the whole limit again, so a host that starts runs one after another can spend it many
  times over; for a cap on everything a server spends, set `max_server_cost_usd`. Then a run's
  limit is lowered to what is left of that total (the spend of ended runs and the limits of
  running ones count; a run whose runner failed counts with its whole limit, as its spend is not
  known). A call asking for more than is left is refused with the most it may ask for, rounded
  down to 4 decimals so that asking for it is accepted; leaving `maxRunCostUsd` out gets the
  smaller of the run limit and what is left. Once less than 0.01 USD is left every run is
  refused: if running runs hold it, until one of them ends (what it does not spend becomes
  available again, and the refusal names the run to wait for), else until the server restarts or
  the user raises it. The total is per server process. Limits are checked as model calls are
  charged: the call that reaches a limit, and calls already in flight (one per running test), are
  still charged, so a run can end somewhat over its limit, and the server's total can be overshot
  by as much. One run at a time: a second `run_*` call is refused while a run is
  running. Only the user changes these, in the `mcp:`
  section of the user-level config (`$XDG_CONFIG_HOME/appolo/config.yaml`, else
  `~/.config/appolo/config.yaml`, the file `appolo run` reads its trusted models config from):

  ```yaml
  mcp:
    max_run_cost_usd: 50     # default and ceiling of a run's cost limit, up to 1000
    max_concurrent_runs: 2   # runs at once, 1 to 8
    max_server_cost_usd: 200 # optional: all runs of this server together, up to 10000 (unset: no total)
    allow:                   # host-agent only (see Host-agent mode); every key defaults to false
      clear_state: true      # launch_app with clearState
      # deep_links, set_permissions (also: more than back on a permission prompt), leave_app (home,
      # touches in the system bars, staying outside the app, a session with no app), device_settings,
      # biometrics, other_apps (a session for an app no workspace env names, a system app or browser,
      # or with no app)
  ```

  The section is validated strictly (a typo is an error). A user config inside the workspace (HOME
  in the checkout) is not trusted and its section is ignored; the workspace's
  `appolo.config.yaml` is never read for limits. The limits are read when a run starts, so edits
  apply without a restart.
- **Devices.** One device pool per server, created when the first test (or `list_devices`,
  `acquire_device`) needs a device and shared by every run and the host session; each test
  releases its device when it ends, so an idle server holds none. A run whose every matching device
  (the one it names, else every device of its platform, else of the platforms its env names an
  app for: the env the run loads, read without secrets) is the one the host session holds is
  refused, naming `release_device`, instead of waiting for it in silence.
- **Stop and shutdown.** `stop_run` aborts the run's signal: the current step finishes, no other
  test starts, the reports are written, the outcome is `cancelled`. Server shutdown does the same
  to every run and ends the host session (its device is released first), waits for them to end,
  then releases the device pool. The runs and the pool
  release are tracked like tool calls, so this happens within the shutdown's 5 s bound (after it
  the process exits anyway). If runs are still ending 1.5 s before that bound (3.5 s; half the
  bound when it is under 3 s), the pool's release starts anyway, so the release starts before the
  exit, and no pool is created after it. The release disposes the leased drivers and waits for
  drivers still being created for at most two thirds of that margin (1 s; the pool's
  `closeTimeoutMs`), so that wait ends before the exit. The pool does not bound a driver's
  dispose: one still going at the exit is cut short, and the device's lock, whose owner has
  exited, is taken over by the next process that wants the device.
- **Secrets.** When a run is planned, the values of its env file's secrets are added to the
  server's redactor (`ctx.addSecret`), so no later result, error or log line of any tool shows
  them. `list_tests` loads the env against an empty environment and reads no secret at all.
- **History.** The last 20 ended runs are kept in memory for `get_run`; their artifacts stay on disk.

### Traces

`inspect_trace { runId, testId, attempt?, step?, includeScreenshot? }` reads what a run left on disk
and answers in compact JSON. It reuses the report viewer's model (`@appolo/report-web`:
`parseSummary`, `testAttempts`, `findReportedAttempt`, `buildTimeline`, `testVerdict`), so the
agent sees what the viewer shows: the same verdict sources (`assertion`, `verifier`, `step`,
`replay`, `budget`, `infra`), replay-cache and cost fields, and remember steps' values hidden the
same way.

- **Which run.** `runId` is an MCP run's id (`artifacts/mcp/<run id>/`, from this server or an
  earlier one) or `cli`: the last `appolo run` started from the workspace root with the default
  `--artifacts` (`artifacts/summary.json`). CLI runs written elsewhere (`--artifacts out/`, or from
  another directory) have no id the server can name safely and are not read; open them with the
  report viewer. `appolo run` does not clear `artifacts/`, so while a newer run writes it,
  `summary.json` is still the last finished run's: when an events.jsonl of the test written after
  `summary.json` (or as it was) does not agree with it (an attempt the summary does not list, no
  result line, or for the attempt the summary reports another status, via `reportedResultStatus`,
  or message; for an earlier one a message not in its `flakyFailures`), the summary is ignored, only
  the attempts that new are listed, and `runState` is `unfinished` (the test too). Copied artifacts,
  whose times are all new, still read as the finished run they are.
- **Which attempt and step.** `attempt` defaults to the one the summary's result comes from, as the
  viewer picks it (`findReportedAttempt`: the last attempt whose result has the status the summary
  implies, else the last; a retry that ended in an error keeps the failed attempt before it), and
  to the last attempt before summary.json is written (1 is the first run of the test; retries are
  `attempts/<n>/` dirs). `step` (an index from `steps[].index`) defaults to the first
  step that did not pass, else the last, as the viewer opens it.
- **What comes back.** The test's status, verdict and its source, type, message, time, cost and
  attempt count; the attempt's result line (status, verdict, message, cost), its events.jsonl path
  and whether it is complete; every step's index, kind, text, device role, status, verdict source,
  `run` (`cached`: replayed from the replay cache, `live`: the agent ran it, null for assert and
  remember steps), action counts and the first actions, cost, model calls, time and failure reason;
  and for the selected step its message, planner reasoning, verifier verdict, cache lookup, cost
  and models, actions (40), assertions (10), the screen its last observation recorded as the
  agent's compact element list (`[12] button "Sign in" id="login" @(40,900,1000,120)`, at most 60
  elements) and its last screenshot's path, relative to the workspace root; `unmaskedMemory`, the
  keys of remembered values it could not find to mask (see below). `next` says what to pass to see
  more.
- **Screenshots.** With `includeScreenshot: true` the selected step's last screenshot is sent as an
  MCP image content block after the JSON, when it is a PNG or JPEG of at most 1.5 MiB; otherwise
  `screenshot.note` says why and the path is all there is. A screenshot the run left out (a secret
  may have been on screen) stays left out. Pixels cannot be masked, and a value can be on screen in
  a form text masking does not see (a code typed one digit per box, shown as `493 817`), so it is
  not sent either when the step's records hold a secret or remembered value (masked here or by the
  runner, `***` or `${memory.x}`, or a `${memory.x}` / `${secrets.x}` placeholder the step uses),
  nor for any later step on the same device (or after a passed remember step there), as the
  runner's sink omits every screenshot after a secret; nor when the attempt has a remembered value
  that could not be found (see below). The registry also drops a call's images whenever its
  redaction masked any string of the result.
- **Runs in progress.** Before summary.json is written the attempts are found where the runner
  writes them, only complete lines of events.jsonl are read (a last line still being written is
  ignored, lines that do not parse are counted in `badLines`), `runState` is `running` (or
  `stopping`) for a run of this server and `unfinished` otherwise, and the test is `running` /
  `unfinished`.
- **Bounds.** The result is at most 64 KiB of JSON, measured once redacted and with 1 KiB to spare:
  texts are clipped, and when the steps do not all fit, a window of them around the selected step
  is listed (at most 500) and the rest counted in `omittedSteps`. summary.json is read up to
  32 MiB, events.jsonl up to its first 32 MiB (`truncated`), a hierarchy up to 5000 nodes. At most
  2 calls read at once in a server process; the others wait their turn (a cancelled call stops
  waiting).
- **Files.** Run and test ids are checked first (`runId`: a run id or `cli`; `testId`: `/`-separated
  names, none empty or starting with `.`, no backslash or control character, at most 256
  characters; `attempt` 1-11). The run's directory must be a real directory that stays inside the
  workspace once symlinks are resolved; every file below it is opened with `openInside`
  (`@appolo/security`: no `..`, no symlink that leaves the run directory, `O_NOFOLLOW` on the last
  component) and non-blocking, so a symlink or FIFO is refused, not followed or waited on; finding
  the attempts before summary.json is written opens each candidate the same way. A file that
  cannot be read is named by its run-relative path and a fixed reason or errno code, never an
  absolute path.
- **Secrets.** The trace files were scrubbed with the run's vault when they were written. Right
  after parsing, every string of summary.json and of the attempt's events goes through the server's
  redactor (credential-like env values, URL passwords, and the env secrets of runs this server
  started), before any text is cut to a length, so a cut never leaves a secret's prefix; the
  result then passes through it again like every tool result.
- **Remembered values.** A remember step shows its key, never its value or the runner's message, as
  in the viewer. The runner does not write the value itself, but a later step that uses it
  (`${memory.code}`) types it, reasons about it and sees it on screen, so inspect_trace finds the
  values and masks them as `${memory.<key>}` everywhere (plain and encoded forms, before any text
  is cut). A passed remember step's value is a text of the length its message gives that a later
  remember or assert step's selector filled in (as its message or assertion diff quotes it), that a
  later step using `${memory.<key>}` typed, or that its selector (as its message quotes it, with the
  values found so far filled into any `${memory.x}` a newer runner writes back) reads on the last
  screen recorded on its device before it and the first after it, once confirmed: read on both,
  read on one while the other shows `${memory.<key>}` (the newer runner masked it), or found in a
  later step that uses the value. A text read but not confirmed (a `------` placeholder) is masked
  all the same, and the value counts as not found. Values shorter than 3 characters are not masked.
  A value not found (or past the 128 masked per call) may stay in the text: its key is listed in
  `unmaskedMemory`, `next` says so, and the attempt's screenshots are not sent.

### Host-agent mode

The host's own model drives a device: no appolo model, provider key or budget is involved, so it
works with no models config at all (artemis's host-agent idea, written from scratch here).
`acquire_device { platform?, deviceId?, app?, env? }` leases a device and starts its driver;
`observe { session, includeScreenshot? }` and `act { session, action, includeScreenshot? }` drive
it; `release_device { session }` gives it back.

- **Sessions.** One at a time per server (a second `acquire_device` is refused, naming the session
  that holds a device). The device comes from the pool the runs use, so a run and the host session
  never hold one device at once: a device a run of this server leases is refused (`list_devices`
  marks it `inUse: run`), and acquire picks another matching device when one is free. A device
  locked by another process is waited for, at most 180 s. A session ends on `release_device`,
  after 10 minutes without an `observe` or `act` call, or at shutdown (before the pool's release);
  a call on an ended session says why it ended. One `observe` or `act` runs at a time per session,
  for at most 60 s: then it is cancelled (a tool error). The driver call it was waiting for may
  still run: the next `observe` or `act` waits up to 5 s for it, else is refused ("the previous
  action is still running"), so nothing is sent to the device behind it. `release_device` cancels
  a call still running and gives the device back at once; after a call was cut short the device is
  reset when it is given back.
- **Observe.** Waits for the screen to be stable, then returns the foreground app, the screen size
  and the agent's own element list (`formatObservation`, grounder mode: every visible element with
  text, a label, an id or a role worth acting on, at most 200 lines and 12,000 characters, then
  `(n more elements not listed)`), as `[12] Button "Sign in" id="login" @(40,900,1000,120)`. The
  screenshot follows as an image block (PNG or JPEG, at most 1.5 MiB; otherwise `screenshot.note`
  says why). Every observation has a `seq`; indices refer to the latest one.
- **Act.** `action` is the planner's action schema (`ACTION_VARIANTS` in `@appolo/agent`: tap,
  long_press, input_text, erase_text, swipe (a scroll: the finger's direction), drag, pinch, back,
  home, hide_keyboard, press_key, rotate, deep_link, launch_app, kill_app, set_location,
  set_appearance, set_locale, set_permissions, set_network, biometric, wait), strict, with each
  `target` / `to` an element `{ index }` or a point `{ x, y }` in screen units. It becomes device
  actions as the live loop does (`intentToAction`: input_text with a target taps the field first, a
  swipe without one scrolls the whole screen). Before anything is performed, `act` observes the
  screen afresh, and judges the action on that observation, never on the last one the host saw
  (which may be stale, or missing): the foreground app, the system bars, and its targets. An index
  must be listed in the latest observation, and is checked against the fresh one
  (`validateTarget`, as pro does): found in place or moved, the action uses where it is now; gone or
  ambiguous, the call is refused and nothing is done. A point outside the screen is refused. A device error stops the action's remaining device actions
  and is returned in `error`; a fresh observation always follows (its screenshot only with
  `includeScreenshot`).
- **The session's app.** `app` must be the `app:` of one of the workspace's env files for the
  device's platform (default: the session env's app, and only devices of the platforms it names an
  app for are leased). A session needs an app: with none (no env, or none naming an app for the
  platform) `acquire_device` is refused before any device is leased, unless the user's
  `mcp.allow.other_apps` or `leave_app` allows a session without one (then nothing may be launched
  and no secret typed). Any other app is refused unless `other_apps` allows it, and so are system
  apps and browsers (`SYSTEM_APP_IDS`: Android's settings, System UI, launchers, Play Store, phone,
  shell, permission and install prompts, Play services, Chrome, Firefox and other browsers, and
  Apple's `com.apple.*` apps) even when an env names them, since env files come with the workspace.
  So releasing and acquiring again cannot widen the boundary. On Android the driver's device
  commands are locked to the app for the lease (`setLockedPackage`: adb commands on other packages
  are refused, and deep links open in the app only).
- **Policy.** The planner's ActionPolicy (`policyViolation`), with its defaults: `launch_app`,
  `kill_app` and `set_permissions` only for the session's app, and deep links, `set_permissions`,
  `clearState`, leaving the app (`home`, keys such as `app_switch`), device settings and biometrics
  refused unless the user's `mcp.allow` grants them (see the `mcp:` section above; read at acquire).
  No tool argument can widen it. No touch point of an action may lie in the system bars: a tap
  (repeated or not), a long press, input_text's tap on its field, the start of a swipe or drag, a
  pinch's centre and its two fingers (where the Android driver puts them: on a horizontal line
  through the centre, up to 90% of the way to the nearest edge). From the status bar a drag opens
  the notification shade and quick settings; from the navigation bar or home indicator a touch goes
  home or to the app switcher. A bar the observation shows is taken from it (Android's
  `statusBarBackground` / `navigationBarBackground` views and System UI's bars, iOS's status bar
  element); one it does not show is estimated: the top 8% of the screen height and the bottom 8%,
  each at least 60 units (an iPhone's status bar is 54-62 of 852 pt, Android's 24 dp is 5.8% of a
  landscape phone's height), and on Android in landscape also 6% of the width at each side (where a
  phone's 3-button bar goes). An element named by index whose tap point is in a bar but that
  reaches out of it is acted on at the middle of its part outside the bars. The foreground app of
  the fresh observation is judged as the live loop does: outside the session's app, only `back` or
  `launch_app` of the app is performed until it is back (the observation's `leftApp` says so).
  Permission and install prompts and system dialogs (`android`: app not responding) are inside
  (`HOST_SYSTEM_PACKAGES`), but only `tap` and `back` are performed on them; on a permission prompt
  only `back` (which dismisses it, denying the permission) unless the user allows
  `set_permissions`, since a tap may grant it. A keyboard is not a foreground app. These rules but
  the permission prompt's are lifted by `leave_app`. A refused action is a tool error; nothing
  reaches the device.
- **Secrets.** The session's env is `env` (a name that does not exist is refused), else the
  workspace's default (dev, or the only one); its secret values are added to the server's redactor
  at acquire (a name is listed only once its value is), and `acquire_device` lists the names that
  are set. `input_text` text may use `${secrets.name}`: resolved from the vault as the runner does
  (`secretsForStep`), the device gets the value, the result keeps the placeholder. Refused before
  anything is typed: a secret that is not set, any placeholder in a session without an env, any
  placeholder in a `deep_link` url (a url leaves the app), and any placeholder while the fresh
  observation's foreground is not the session's app (with `leave_app` too, and on a system
  dialog). If an earlier device action of the same `act` (the tap that focuses the field) brings
  another app to the front, the text is not typed and `error` says so. A secret typed into an
  in-app browser's or WebView's URL bar, or a search field, leaves the app as a deep link's would
  (history, suggestions, search requests, server logs): a placeholder is refused for a field that
  looks like one (`looksLikeUrlBar`, a heuristic on what the hierarchy shows: an id with `url`,
  `omnibox`, `address_bar`, `location_bar` or `search` in it, a search or URL role, a hint or label
  naming a URL, a web address or search; the field is the one the target names, the one under the
  target point, or the focused one). A URL bar the hierarchy does not expose (a WebView drawing its
  own) is not recognised: do not type secrets into web pages' address or search fields. Element
  lists and errors are scrubbed with the vault, then redacted; an observation whose text had
  anything masked sends no screenshot. Masking only finds whole values, a field keeps part of one
  after `erase_text`, and one-time-code boxes show one character each: so once a secret was typed
  on a device, every observation of it shows `[hidden: may hold a secret]` for editable fields'
  text, label and hint and for any text or label of 1 or 2 characters, and sends no screenshot.
  The server remembers the device, in `$XDG_STATE_HOME/appolo/host-secret-devices.json` (else
  `~/.local/state/appolo/`; mode 0600, device ids and app ids only, never a value), so a restart
  does not forget it (a file that does not parse is logged and read as empty; one that cannot be
  written keeps the mark in memory): later sessions on it (`acquire_device` says `secretOnDevice`)
  do the same, and it is reset when given back, until a `launch_app` with clearState of each app
  the secret may be in succeeds. A clearState launch of the session's own app is allowed for that
  without the user's `clear_state` opt-in while the device holds a secret.

### Diagnose

`diagnose { platform? }` checks the machine as this server's runs and host sessions see it (its
working directory, HOME, environment and user config) and returns `checks` in a fixed order, each
`{ id, title, platform, status, summary, fix }`, plus `ok` (no check failed), `counts` and `next`.
`platform` keeps that platform's checks and the common ones. The checks are `runDoctor` from
`@appolo/runner` (`src/doctor.ts`), so a CLI `appolo doctor` can print the same list; this tool
adds `mcp-config`.

| Check | Fails or warns when, and the fix names |
| --- | --- |
| `node` | Node.js older than 22.12 (fail) |
| `workspace`, `env-files` | No workspace (warn), `appolo.config.yaml` does not parse (fail), an env file does not load (fail), a secret's variable is unset (warn: the secret and variable names) |
| `models` | No model configured (warn: runs need one, observe and act do not), a role's provider key is unset (fail: the variable's name), the models config does not load (fail) |
| `helper-consent` | `APPOLO_ALLOW_HELPER_INSTALL` is not set, so no driver can be installed (fail) |
| `adb`, `android-sdk` | adb missing, failing or timing out (platform-tools install or `adb kill-server`); `ANDROID_HOME` unset or without an emulator (warn) |
| `android-devices` | None connected, or none ready: unauthorized (accept the prompt), offline, booting; listed per device |
| `android-driver` | The driver APKs are not built (`scripts/build-drivers-android.sh`), or no checksum is pinned |
| `scrcpy` | Missing or failing (warn: no video) |
| `xcode`, `ios-simulators`, `ios-devices` | macOS only (`skip` elsewhere, `fail` for `xcode` when `platform: ios`): Xcode missing, older than 16, pointed at the Command Line Tools or its license not accepted; no simulator installed or booted (`xcrun simctl boot <udid>`); devicectl missing or a real device not ready (warn) |
| `ios-runner`, `ios-device-runner` | The XCUITest runner is not built or not pinned; no signed runner for real devices (warn, says whether `APPOLO_IOS_TEAM_ID` is set) |
| `mitmdump` | Missing or older than 10.1 (warn: only network capture needs it) |
| `mcp-config` | The user config's `mcp:` section is invalid (fail) or ignored (warn); else the limits and the `allow:` grants in force |

A platform's blocking problems (no adb, no ready device, no driver build, checks that timed out)
fail when that platform was asked for, or for Android off macOS; otherwise they warn, unless no
platform is usable (a ready device and none of its blocking problems), when they fail: an Android
device without driver APKs and no booted simulator on a Mac is `ok: false`. iOS is usable when one
kind of target is: a booted simulator with the simulator runner, or a ready real device with the
signed device runner. Then what blocks only the other kind (no booted simulator, no simulator
runner) is a warning, also when iOS was asked for: a real iPhone with its runner needs no
simulator. Every host command is
a version or list call through the devices package's Runner (`@appolo/security` `run`: argument
arrays, no shell), with a timeout (15 s, the device listing's getprop calls at most 10 s) and the
call's signal; adb runs through `Adb` and its shell allowlist, and devices are listed the way the
pool lists them. The whole diagnosis has a 60 s deadline: then the commands still running are
cancelled, the checks that finished are returned, and each unfinished group adds a
`<group>-timed-out` check (`android-timed-out` blocks Android). Nothing on the machine or a device
is changed, and the device pool is not created. Environment variables are named, never shown; the
registry redacts the result like any other.

### Adding a tool

Write it with `defineTool` (`src/tools/<name>.ts`) and append it to `BUILTIN_TOOLS`
(`src/tools/index.ts`). The registry (`src/registry.ts`) then:

- registers `input` strict: unknown keys and wrong types are a tool error before `run` is called.
  The top level is made strict for you; a nested object must be `z.strictObject(...)`, or
  registration fails and names its path;
- requires `input` and `output` to convert to JSON Schema, as `tools/list` does (no transforms in
  `output`, no dates; a recursive schema goes through one shared `z.lazy`);
- redacts every string value of the result first, then validates it against `output` and drops
  keys `output` does not declare. Keys are never renamed: a key with a secret in it, or a result
  that no longer matches `output` once its secrets are masked, is a generic tool error (the details,
  redacted, go to stderr);
- turns a thrown error into `isError` with a redacted message (never a stack), logged to stderr;
- passes `ctx.signal`, aborted when the client cancels the call or the server shuts down. At
  shutdown the process waits for `run` to settle (at most 5 s), so clean up after the abort, then
  return or throw;
- passes `ctx.addSecret(value)`: a secret the tool loads (from the workspace's secrets file, say) is
  masked from then on in every result, error and log line;
- passes `ctx.progress(update)` when the client sent a `progressToken` (undefined otherwise): it
  sends redacted progress notifications with an increasing `progress`, and nothing once the call
  has returned;
- passes `ctx.attachImage({ data, mimeType })`: an image content block sent after the JSON text (at
  most 4 per call, 2 MiB each; dropped when the call fails, and when redaction masked any string
  of the result, since the masked value may be on the image too). It is not redacted, so attach
  only images that may be shown;
- passes `ctx.runs`, the server's `RunService` (runs and the device pool), one per process.
  `createServer` builds one unless `deps.runs` is given, and then requires `deps.shutdown` (in its
  type and at runtime): that signal is what cancels the runs and releases the pool.

Names are lower snake case. All four hints (`readOnlyHint`, `destructiveHint`, `idempotentHint`,
`openWorldHint`) are required, so every tool states what it changes.

## Trust model

- **Who can call tools.** Only the host agent that started the process: stdio, no network
  listener, no auth. The caller is a local process running as the same OS user with the same
  rights. A remote HTTP transport is out of scope until it has authentication.
- **Arguments are untrusted.** A model chooses them. Every tool validates its input with zod
  (strict objects; at most 10,000 array elements and object members per call). Tools that take
  paths confine them to the workspace (`safeJoin`; `inspect_trace` reads only below the run's
  directory, through `openInside`); processes are spawned with argument
  arrays, never shell strings, and device commands go through the adb allowlist
  (`@appolo/security`).
- **Gating.** `run_test` and `run_suite` drive a real device (launch the app under test, tap,
  type, change its state) and spend model money, so they declare `destructiveHint: true` and `openWorldHint: true`:
  hosts ask the user before calling them unless the user allowed the tool. That permission is the
  opt-in. There is no `confirm: true` argument: the model fills in arguments, so it would gate
  nothing. What the server enforces itself, whatever the host does: every run has a cost limit no
  higher than the user's (default 20 USD), the runs of one server spend no more than the user's
  `max_server_cost_usd` together (when set), at most one run at a time, no models-config path, no
  agent opt-ins (`appolo run --allow`: a run gets only the user-level config's `allow:`, under the
  CLI's trust rule), and env, suite and test arguments that cannot name a file outside the
  workspace. `act` taps and types in the app, so it is destructive and open-world too (the app may
  reach the network); it spends nothing, and the planner's policy, widened only by the user's
  `mcp.allow`, keeps it inside the session's app. `acquire_device` and `release_device` are not
  destructive (a lease, the driver's helper apps). `stop_run` is not marked destructive (stopping is
  the safe direction) and `get_run`, `list_tests`, `inspect_trace`, `list_devices` and `observe` are
  read-only.
  Hints are not a security boundary.
- **Secrets.** Tools never return env or secret values, and results are filtered to their declared
  schema. Every string of a tool result, tool error text and stderr logs (crashes included) pass
  through one redactor. It masks the values (8 chars or more) of credential-like env vars: names
  containing `KEY`, `TOKEN`, `SECRET`, `PASS`, `PWD`, `AUTH`, `SESSION`, `COOKIE`, `PRIVATE`,
  `CREDENTIAL`, `DSN`, or a `PAT` word (`GITHUB_PAT`), but not `PWD`, `OLDPWD`, `*_PATH`,
  `GIT_AUTHOR_*` or `GIT_CONFIG_KEY_<n>`. It also masks the password of any `scheme://user:password@`
  URL, in any text (the password never runs past `"`, `,`, whitespace or `/`, so JSON and lists
  around it stay intact; the match is linear in the text's length) and, taken from any env var's
  URL value, wherever it appears. Tools add
  secrets learned at runtime with `ctx.addSecret(value)` (8 chars or more, like env values).
- **stdout is the protocol.** Only JSON-RPC goes to stdout. Logs go to stderr, `console.*` is
  rerouted to stderr, and the SDK's own diagnostics are sent to stderr.

## Design notes

- SDK: `@modelcontextprotocol/server` v2, the stable line that replaces `@modelcontextprotocol/sdk`
  (v1 is in maintenance and does not implement the 2026-07-28 spec). `serveStdio` picks the protocol
  era per connection and builds the server with `createServer`. `@modelcontextprotocol/client` is a
  dev dependency, for tests only.
- The tool set follows the ideas of artemis's MCP server (run, manage, device state, inspect trace,
  diagnose, host-agent observe and act). It is written from scratch in TypeScript; no artemis code
  is used. Where artemis has one `manage_task` tool with an action argument (status, stop), this
  server has `get_run` (read-only) and `stop_run`, so hosts can allow polling without allowing
  anything else.
