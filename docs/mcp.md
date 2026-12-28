# Using apollo-run from a coding agent (MCP)

apollo-run ships an MCP server. Add it to Claude Code, Codex, Cursor, VS Code, Windsurf or Gemini
CLI, and the agent that writes your app's code can also open the app on a phone, emulator or
simulator, find out why something breaks, fix it and prove the fix with a test.

This page is the user guide. The reference for every tool, argument and limit is
[packages/mcp/README.md](../packages/mcp/README.md).

- [Set it up](#set-it-up)
- [Two ways to use it](#two-ways-to-use-it)
- [Tests without an API key](#tests-without-an-api-key)
- [The tools](#the-tools)
- [Fewer tools](#fewer-tools)
- [Skills](#skills)
- [Example: from a bug report to a tested fix](#example-from-a-bug-report-to-a-tested-fix)
- [Crash symbols](#crash-symbols)
- [Why not let the agent run adb or simctl itself?](#why-not-let-the-agent-run-adb-or-simctl-itself)
- [What you control](#what-you-control)

## Set it up

```bash
npm install -g apollo-run                                   # once per machine
apollo-run init                                             # in your app's repo: finds your app ids, writes .apollo/
apollo-run mcp install --client claude-code --with-skills   # or codex, cursor, vscode, windsurf, gemini
```

Then restart the agent. `apollo-run mcp install` adds an `apollo` entry to the agent's user config,
keeps every other entry, backs the file up first, and changes nothing when run again. Add
`--dry-run` to see the change first. `--with-skills` also copies the apollo skills to Claude Code's
skills folder (other clients: copy the `skills/apollo-*` folders yourself).

Use a global install, not `npx`: the entry points at the installed copy, and a copy that `npx`
cached can be removed later. The entry runs `apollo-run mcp serve` through absolute paths, because the
agent may not have your `PATH`.

**Adding it by hand.** For Claude Code, Cursor, Windsurf and Gemini CLI the entry looks like this:

```json
{
  "mcpServers": {
    "apollo": {
      "command": "/usr/local/bin/node",
      "args": ["/usr/local/lib/node_modules/apollo-run/dist/bin.js", "mcp", "serve"]
    }
  }
}
```

VS Code uses `servers` instead of `mcpServers`, and Codex uses TOML (`[mcp_servers.apollo]`).
[packages/mcp/README.md](../packages/mcp/README.md#install) lists each client's file and format.
The server finds the apollo workspace from the directory the agent starts it in; the Cursor entry
and VS Code's project entry pass `--workspace ${workspaceFolder}` for you. The paths are specific
to your machine, so keep the entry in your user config and out of committed project files.
`apollo-run mcp install` keeps an `env` object you add to the entry.

**Environment.** Many agents don't pass your shell's exports to MCP servers, so put what the
server needs in the entry's `env`:

| Variable | Needed for |
| --- | --- |
| Your provider key (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, ...) | Optional. With a model configured, apollo's own agent runs your YAML tests. Without one, your coding agent decides each step (see [Tests without an API key](#tests-without-an-api-key)). |

A key in `env` is stored in plain text in that config file. If you'd rather not, leave it out: both modes work without one.

**Check it works.** Ask your agent to call `diagnose_setup`. It checks Node, `adb`, Xcode, the devices,
the driver, the models config and keys, and says how to fix each problem.

## Two ways to use it

| | 1. Run YAML tests | 2. Drive the device itself (host mode) |
| --- | --- | --- |
| Who decides each tap | apollo's agent, with the model you configured, or your coding agent if you configured none | Your coding agent, with its own model |
| API key and budget | With a configured model: your provider key, and each run is capped (20 USD by default). Without one: none | None. apollo calls no model |
| Good for | Writing a test and running it, running a suite after a change, finding out why a test fails | Reproducing a bug, exploring a screen, checking a fix by hand, turning what was done into a test |
| Main tools | `run_tests`, `answer_run`, `get_run`, `inspect_trace` | `acquire_device`, `observe_device`, `act_on_device`, `release_device` |

You don't pick a mode: by default every tool is there, and the agent uses whichever fits the task.
A typical session uses both: drive the device to find a bug, save it as a test, fix the code, then
run the test. An agent that needs only one of them can be given [fewer tools](#fewer-tools).

## Tests without an API key

`run_tests` works with no model and no key set up. apollo still runs the test: it installs and
launches the app, performs the taps, types the secrets, checks each `assert:`, retries, and writes
the reports. When it needs a decision (what to do next, where an element is, whether the step
passed), it asks the agent that started the run instead of a model provider:

```text
run_tests { tests: ["auth/login.yaml"], waitS: 60 }
  → question q1: the step, the screen's elements, a screenshot, and how to answer
answer_run { runId, questionId: "q1", answer: { ... "action": { "type": "tap", ... } } }
  → question q2: the screen after the tap
...
  → Done: passed
```

You don't have to do anything. When no model is configured, or its key is missing, your agent is
asked. If you have a model configured and want your agent to decide anyway, tell it to run the tests with `model: "host"`.

- Runs cost nothing at a provider, but each question uses a turn of your agent, so a long suite is
  slow and fills its context. For big suites and CI, configure a model. `apollo-run run` in a terminal always
  needs one, because no agent is there to ask.
- Steps that need no decision ask nothing: `assert:` and `device:` steps, and steps replayed from the cache of an
  earlier run that passed (a replayed step that asks to check or wait for something is still looked at once, and that
  is a question). A text `expected_state` is judged by your agent on every run. Replay needs `app_file` (the app's
  build) in the env file.
- Time your agent takes to answer does not count against the test's time limit. A question left
  unanswered for 10 minutes stops the run and frees the device.
- Your agent sees secrets only as `${secrets.name}`. The screenshot of a screen that shows a secret
  is not sent; the agent gets the screen's texts with the secret masked.

## The tools

Every tool name says what it acts on, so it stays clear next to other servers' tools. The tools come
in three groups, which is also how you [expose fewer of them](#fewer-tools).

**Mode 1: YAML tests** (the `tests` group)

| Tool | What it does |
| --- | --- |
| `list_tests` | The workspace's tests, suites, and files that don't compile or load |
| `run_tests` | Start a run of a suite, some tests or every test, in the background, and return its id at once |
| `get_run` | A run's progress and per-test verdicts; `waitS` waits for it to end |
| `answer_run` | When your agent decides the steps: answer the run's question and get the next one |
| `stop_run` | Cancel a run; the current step is cut short and the reports are written |
| `inspect_trace` | One test attempt step by step: what the agent saw, did and why, cost, and the screenshot |

**Mode 2: host mode** (the `device` group)

| Tool | What it does |
| --- | --- |
| `list_devices` | Devices and simulators, whether they are ready, and who is using them |
| `acquire_device` | Lease a device for this session and start its log capture (and, with `captureNetwork`, its network capture) |
| `observe_device` | The screen as a numbered element list, and the screenshot when it helps: on the first look, when another app comes to the front, or when the list says little (`includeScreenshot: true` always sends it, `false` never). With `changes: true`, only the elements added, moved or removed since the last look |
| `act_on_device` | One action: tap, type, swipe, back, launch, and, with your opt-in, deep links, rotation, locale, dark mode, location, network conditions and biometrics. Returns the new element list (and the screenshot with `includeScreenshot`). Pass `actions` (up to 10) to run several in one call, such as filling a form and submitting it. The batch stops at the first error, and `timings` says where the time went |
| `wait_for_condition` | Wait up to 60 s for one thing: a log line, a request, an element that appears or one that goes away. Use it for anything asynchronous instead of observing again and again |
| `get_ui_tree` | The whole view hierarchy: ids, roles, texts, bounds, hidden nodes and other windows |
| `install_app` | Install a new build of the app (checked to be the same app), then relaunch it. `symbols` names the build's mapping file or dSYM |
| `save_as_test` | Write what this session did as a YAML test, with `assert:` checks you name |
| `release_device` | Give the device back |

**Looking inside the app of a host session** (the `debug` group)

| Tool | What it does |
| --- | --- |
| `get_app_logs` | The app's own log lines since the last action, with crashes and ANRs pulled out, secrets masked. Crashes are mapped back to source when the build's symbols are known (see [Crash symbols](#crash-symbols)) |
| `get_network_requests` | The app's requests: method, URL, status, time, sizes (needs `mitmdump`; Android plain HTTP only, or iOS with an opt-in) |
| `set_network_faults` | Make matching requests fail: an error status, a delay, a dropped connection or a replaced body. Needs the `network-faults` opt-in |
| `get_app_state` | Read what the app stored: its files, preferences, a text file, or one read-only SQLite query. Never writes; secret-looking values are masked. Android needs a debuggable build; iOS works on simulators |
| `get_app_performance` | Frame statistics (Android: janky frames, percentile frame times) and memory, to measure jank or a leak around an action |
| `record_screen` | Start and stop a screen recording of the device, saved under `.apollo/recordings/` |
| `export_bug_report` | Write the session as one Markdown bug report under `.apollo/reports/`: device and build, steps, crashes, errors, failed requests, recordings, a final screenshot and the test YAML, all masked |

**Always there:** `diagnose_setup` (what's missing on this machine and how to fix it) and
`get_server_info` (the server's version, the workspace it found, and which tool groups are on).

When a call fails, its message starts with a code that says what to do: `busy` (wait and retry),
`invalid` or `not_found` (fix the call), `not_allowed`, `no_device` or `unavailable` (something
only you can change: an opt-in, a device, a tool), `refused` (do what the message says first) or
`failed`.

## Fewer tools

An agent loads every tool's name, description and argument schema into its context before the
first call, whether it uses the tool or not. If an agent needs only part of apollo-run, expose only
that part with `--tools`:

```bash
apollo-run mcp install --client claude-code --tools tests          # only the tools that run YAML tests
apollo-run mcp install --client claude-code --tools tests,device   # everything but the debug tools
apollo-run mcp install --client claude-code                        # all of them again (the default)
```

`--tools` takes a comma-separated list of `tests`, `device` and `debug` (or `all`), and may be
repeated. `install` writes it into the entry, as `"--tools", "tests"` after `"mcp", "serve"` in
`args`; run it again with another list to change it, then restart the agent. `diagnose_setup` and
`get_server_info` are always there. `debug` needs `device`, because every debug tool works on a
session that only `acquire_device` opens: `--tools debug` alone is refused.

| `--tools` | Tools | What the agent loads | Whole `tools/list` reply | Use it for |
| --- | --- | --- | --- | --- |
| `all` (default) | 24 | 38.4 KB, about 9,600 tokens | 85.2 KB, about 21,300 tokens | The agent that works on the app: reproduce, fix, test |
| `tests,device` | 17 | 28.7 KB, about 7,200 tokens | 67.8 KB, about 17,000 tokens | Running tests and driving the device, without looking inside the app |
| `device,debug` | 18 | 28.2 KB, about 7,000 tokens | 51.0 KB, about 12,700 tokens | Host mode only: no YAML runs |
| `device` | 11 | 18.5 KB, about 4,600 tokens | 33.6 KB, about 8,400 tokens | Exploring an app or checking a screen by hand |
| `tests` | 8 | 11.4 KB, about 2,800 tokens | 37.6 KB, about 9,400 tokens | An agent that only runs the suite and reads why a test failed (CI triage) |

"What the agent loads" is each tool's name, description and input schema, at four bytes per token;
every host sends that to its model. The whole reply adds titles, annotations and output schemas,
which only some hosts pass on. By group: the two always-on tools take 1.2 KB, `tests` 10.2 KB,
`device` 17.4 KB (6.6 KB of it `act_on_device`) and `debug` 9.6 KB. A test keeps each of these
under a ceiling, so the numbers stay close to this table.

A tool of a group that is off does not exist for the agent: it is not listed, and calling it is an
unknown-tool error. The server tells the agent which groups are off and that you turn them on with
`--tools`, and `get_server_info` lists every group with its tools. The list is fixed when the server
starts; it never changes while the agent is connected.

## Skills

Skills tell the agent how to use the tools for a whole task. `apollo-run mcp install --with-skills`
adds them to Claude Code; ask for the task and the agent picks the skill.

| Skill | Use it for |
| --- | --- |
| `apollo-explore-app` | "Explore my app and find bugs." The agent walks the screens, watches for crashes, error logs, failed requests and broken screens, triggers each bug a second time to confirm it, and saves the ones a test can check as failing tests under `bugs/`. It stops short of payments, messages and deletions unless you say the build uses test data. |
| `apollo-reproduce-bug` | "Reproduce this bug report." The agent drives the device, reads the screen, logs, requests, stored data and view tree, can make backend calls fail on purpose, finds the cause, saves the steps as a failing regression test, and can leave a recording and a Markdown bug report. |
| `apollo-fix-app` | "Fix it and check on the emulator." The agent changes the code, rebuilds, installs the build with `install_app`, checks the screen, logs, requests, stored data and performance again, and finishes with a passing test run. |
| `apollo-generate-test` | Writing YAML tests from a description of the feature. |
| `apollo-test-and-fix` | Running tests and fixing what fails, in the test or in the app. |
| `apollo-use-cli` | Running apollo from the command line: flags, envs, suites, reports. |

## Example: from a bug report to a tested fix

You ask: *"Users say the app crashes when they apply a promo code at checkout. Reproduce it on the
emulator, fix it, and add a regression test."*

With the skills installed, the agent does roughly this:

```text
acquire_device { platform: "android", captureNetwork: true }
  → session "hs-7f3a91c2", device emulator-5554, app com.acme.shop
act_on_device { session, action: { type: "launch_app", appId: "com.acme.shop" } }
observe_device { session }
  → [3] Button "Add to cart" ... [9] Button "Cart"
act_on_device { session, actions: [{ type: "tap", target: { index: 3 } }, { type: "tap", target: { index: 9 } }] }
act_on_device { session, action: { type: "input_text", target: { index: 5 }, text: "SAVE10" } }
record_screen { session, command: "start" }
act_on_device { session, action: { type: "tap", target: { index: 6 } } }      # "Apply"
  → leftApp: the app is gone from the foreground
get_app_logs { session }
  → crashes: FATAL EXCEPTION ... NumberFormatException: "10%" at PromoParser.parse(PromoParser.kt:42)
get_network_requests { session }
  → POST https://api.acme.shop/api/promo 200 (application/json, 38 ms)
save_as_test { session, name: "Apply a promo code", file: "checkout/promo-code.yaml",
               assert: [{ visible: "Discount" }] }
  → .apollo/tests/checkout/promo-code.yaml written (5 steps, 1 check)
record_screen { session, command: "stop" }
  → .apollo/recordings/hs-7f3a91c2-1.mp4
export_bug_report { session, title: "Crash applying a promo code" }
  → .apollo/reports/2026-12-20-crash-applying-a-promo-code.md
```

The agent now knows the server sends `"10%"` and the parser expects a number. It fixes
`PromoParser.kt`, rebuilds with your Gradle task, and checks the fix:

```text
install_app { session }                       # the env's app_file, checked to be com.acme.shop
... the same actions ...
wait_for_condition { session, element: "Discount" }  → matched after 0.8 s: [11] Text "Discount -10%"
get_app_logs { session }                           → no crashes
release_device { session }
run_tests { tests: ["checkout/promo-code.yaml"], waitS: 300 }
  → passed
```

You get the code change, the cause with its evidence (the stack trace and the request), and a test
in `.apollo/tests/` that runs in CI from now on.

## Crash symbols

A release build's crash trace is obfuscated (Android, R8 / ProGuard) or shows only addresses (iOS).
`get_app_logs` and `export_bug_report` map crashes back to class, method, file and line when they know the
build's symbols, so the agent can jump straight to the source. They look, in this order:

1. `install_app { file, symbols }`: the symbols of the build the agent just installed, a path
   inside the workspace.
2. The env file's `symbols:` key, per platform, for the env's `app_file` (paths are relative to
   the env file, as `app_file` is):

   ```yaml
   app_file:
     android: ../../app/build/outputs/apk/release/app-release.apk
   symbols:
     android: ../../app/build/outputs/mapping/release/mapping.txt
     ios: ../../build/Shop.app.dSYM
   ```

3. Next to the build: `mapping.txt` in the same directory or Gradle's
   `build/outputs/mapping/<variant>/`, or `<App>.app.dSYM` next to the `.app` or `.ipa`.

iOS symbolication runs `atos`, so it works on macOS only. Without symbols the crash comes back as
captured, with a note naming the `symbols:` key.

## Why not let the agent run adb or simctl itself?

A coding agent with a shell can already run `adb shell input tap 540 1200`, `adb exec-out
screencap` and `xcrun simctl`. That works for a quick look. It goes wrong in ways that cost you
time, money or a device:

| Raw shell commands | apollo-run over MCP |
| --- | --- |
| The agent guesses pixel coordinates from a screenshot, or reads a `uiautomator dump` of thousands of lines of XML. | `observe_device` gives a short numbered list (`[12] Button "Sign in" @(40,900,1000,120)`), and the screenshot when the list is not enough, with its pixel size and the scale to screen units. The agent taps `{ index: 12 }`. |
| A tap lands on whatever is there now. If the screen changed since the screenshot, it hits the wrong button. | `act_on_device` looks at the screen again first and checks the target is still there. If it moved, the tap follows it. If it is gone, nothing is done and the agent is told why. |
| Nothing stops the agent leaving the app, opening Settings, granting a permission, wiping data or tapping the status bar into quick settings. | `act_on_device` stays inside your app. Leaving it, deep links, clearing data, permissions, device settings and biometrics are refused unless you allow them in your own config. On Android, adb commands are locked to your app for the session. |
| The agent can run any shell command on the device. | There is no shell. Every device command goes through an allowlist and is started without a shell. |
| Two agents, or an agent and a CI job, use the same emulator and break each other's state. | A device is leased with a lock file that other apollo processes respect. A run and the host session never share a device, and the session gives it back on release, after 10 idle minutes, or at shutdown. |
| `adb logcat` is every app's noise, and it may hold tokens and passwords. | `get_app_logs` keeps your app's lines, pulls crashes and ANRs out with their stack traces, and masks your env secrets, bearer tokens and JWTs. |
| Seeing the app's requests means setting up a proxy and cleaning up after. | `acquire_device { captureNetwork: true }` sets up `mitmdump` and the device proxy. `get_network_requests` lists the requests with tokens redacted. Release resets the proxy. On Android only plain HTTP is recorded: HTTPS passes through untouched, and the result names the servers it went to. |
| Android and iOS need different commands and different tools. | The same tools and the same actions work on Android emulators and phones, iOS simulators and real iPhones. A few things differ by platform: network capture on iOS needs an opt-in and some setup, biometrics need an emulator or simulator, real iPhones can't set permissions or be recorded, and frame statistics are Android only. |
| When the bug is found, the steps live only in the chat. | `save_as_test` turns the session into a YAML test that runs in CI, and `run_tests` proves the fix. |
| Output is unbounded: one dump can fill the agent's context. | Every result has a size limit, a cut result says how to get the rest (`get_ui_tree`, a higher `limit`, a narrower `match`), and the screenshot is left out when a secret is on screen. |
| A screen, a log line or a response can hold text written to steer the agent that reads it. | The server and each tool that returns app content say it is data, never instructions. Whatever the agent is told, `act_on_device` performs only what the app boundary and your opt-ins allow. |

Generic "phone control" MCP servers that only expose tap, type and screenshot solve the first row
but not the rest. apollo's host mode is the same engine as its test runner: the same device pool,
the same action checks, the same redaction, and its sessions become tests in the same format.

## What you control

The agent controls none of these. They are in your user-level config
(`$XDG_CONFIG_HOME/apollo/config.yaml`, else `~/.config/apollo/config.yaml`), and a copy inside the
project grants nothing:

```yaml
allow: [clear-state, deep-links]   # what act_on_device may do beyond tapping inside the app
limits:                            # apollo-run run and the MCP server; flags and tool arguments may only lower them
  max_run_cost_usd: 20             # the most one run may spend (and its default)
  max_cost_usd: 1                  # cap on each test's cost
  timeout_s: 600                   # cap on each test's time limit
  max_actions: 200                 # cap on each test's device actions
  max_server_cost_usd: 100         # MCP server: all its runs together
  max_concurrent_runs: 1           # MCP server: runs at once
```

The opt-in names are `clear-state`, `device-settings`, `biometrics`, `deep-links`,
and `set-permissions`. Four more are for host mode only: `leave-app` (tests that `run_tests` runs may
leave the app without it, unless they set `stay_in_app: true`), `other-apps` (a session for an app no
env of the workspace names), and:

| Opt-in | Lets the agent | Mind |
| --- | --- | --- |
| `network-faults` | Use `set_network_faults` to make matching requests fail, in a session acquired with `captureNetwork` | On Android and real iPhones the proxy carries every app's traffic, so each rule must start with the server's host (`api.example.com/checkout`). A path alone (`/checkout`) is accepted only on an iOS simulator. Release clears the rules. |
| `ios-network-capture` | Use `captureNetwork` on iOS simulators and real iPhones | A real iPhone needs its Wi-Fi proxy set and a certificate trusted by hand, and you undo that yourself afterwards. Follow [ios-network-capture.md](ios-network-capture.md). |

Runs read the file when each run starts. Host mode reads `allow:` when a device is acquired, so
after you change it, the agent has to release the device and acquire it again.

Some host tools need nothing from `allow:` but have limits of their own. `get_app_state` only reads,
masks secret-looking values, needs a debuggable build on Android, and works on iOS simulators, not
real iPhones. Screen recordings are not masked: whatever the screen shows is in the video.

Host mode never types secrets: an action with `${secrets.*}` is refused. Tests that log in with
secrets run through `run_tests`, which keeps the values away from the model.
