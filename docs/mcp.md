# Using apollo-run from a coding agent (MCP)

apollo-run ships an MCP server. Add it to Claude Code, Codex, Cursor, VS Code, Windsurf or Gemini
CLI, and the agent that writes your app's code can also open the app on a phone, emulator or
simulator, find out why something breaks, fix it and prove the fix with a test.

This page is the user guide. The reference for every tool, argument and limit is
[packages/mcp/README.md](../packages/mcp/README.md).

- [Set it up](#set-it-up)
- [Two ways to use it](#two-ways-to-use-it)
- [The tools](#the-tools)
- [Skills](#skills)
- [Example: from a bug report to a tested fix](#example-from-a-bug-report-to-a-tested-fix)
- [Why not let the agent run adb or simctl itself?](#why-not-let-the-agent-run-adb-or-simctl-itself)
- [What you control](#what-you-control)

## Set it up

```bash
npm install -g apollo-run                               # once per machine
apollo-run init --android com.acme.shop                     # in your app's repo: .apollo/ with an env file
apollo-run mcp install --client claude-code --with-skills   # or codex, cursor, vscode, windsurf, gemini
```

Then restart the agent. `apollo-run mcp install` adds an `apollo` entry to the agent's user config,
keeps every other entry, backs the file up first, and changes nothing when run again. Add
`--dry-run` to see the change first. `--with-skills` also copies the apollo skills to Claude Code's
skills folder (other clients: copy the `skills/apollo-*` folders yourself).

Use a global install, not `npx`: the entry points at the installed copy, and a copy that `npx`
cached can be removed later. The entry runs `apollo-run mcp serve` through absolute paths, because the
agent may not have your `PATH`. [The README](../README.md#use-it-from-your-coding-agent-mcp) shows
the entry for adding it by hand, and [packages/mcp/README.md](../packages/mcp/README.md#install)
lists each client's file and format.

**Environment.** Many agents don't pass your shell's exports to MCP servers, so put what the
server needs in the entry's `env`:

| Variable | Needed for |
| --- | --- |
| `APOLLO_ALLOW_HELPER_INSTALL=1` | Lets apollo install its driver on the device the first time. Both modes drive the device through that driver. |
| Your provider key (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, ...) | Mode 1 only: apollo's own agent runs your YAML tests. Mode 2 needs no key. |

A key in `env` is stored in plain text in that config file. If you'd rather not, use mode 2 only.

**Check it works.** Ask your agent to call `diagnose`. It checks Node, `adb`, Xcode, the devices,
the driver, the models config and keys, and says how to fix each problem.

## Two ways to use it

| | 1. Run YAML tests | 2. Drive the device itself (host mode) |
| --- | --- | --- |
| Who decides each tap | apollo's agent, with the model you configured | Your coding agent, with its own model |
| API key and budget | Your provider key; each run is capped (20 USD by default) | None. apollo calls no model |
| Good for | Writing a test and running it, running a suite after a change, finding out why a test fails | Reproducing a bug, exploring a screen, checking a fix by hand, turning what was done into a test |
| Main tools | `run_test`, `get_run`, `inspect_trace` | `acquire_device`, `observe`, `act`, `release_device` |

You don't pick a mode in the config: both are always there, and the agent uses whichever fits the
task. A typical session uses both: drive the device to find a bug, save it as a test, fix the code,
then run the test.

## The tools

**Mode 1: YAML tests**

| Tool | What it does |
| --- | --- |
| `list_tests` | The workspace's tests, suites, and files that don't compile |
| `run_test`, `run_suite` | Start a run in the background and return its id at once |
| `get_run` | A run's progress and per-test verdicts; `waitS` waits for it to end |
| `stop_run` | Cancel a run; the current step ends and the reports are written |
| `inspect_trace` | One test attempt step by step: what the agent saw, did and why, cost, and the screenshot |

**Mode 2: host mode**

| Tool | What it does |
| --- | --- |
| `list_devices` | Devices and simulators, whether they are ready, and who is using them |
| `acquire_device` | Lease a device for this session and start its log capture (and, with `captureNetwork`, its network capture) |
| `observe` | The screen as a numbered element list, plus the screenshot |
| `act` | One action: tap, type, swipe, back, launch, and, with your opt-in, deep links, rotation, locale, dark mode, location, network conditions and biometrics. Returns the new element list (and the screenshot with `includeScreenshot`) |
| `logs` | The app's own log lines since the last action, with crashes and ANRs pulled out, secrets masked |
| `ui_tree` | The whole view hierarchy: ids, roles, texts, bounds, hidden nodes and other windows |
| `network` | The app's HTTP(S) requests: method, URL, status, time, sizes (Android, needs `mitmdump`) |
| `install_app` | Install a new build of the app (checked to be the same app), then relaunch it |
| `save_as_test` | Write what this session did as a YAML test, with `assert:` checks you name |
| `release_device` | Give the device back |

**Both:** `diagnose` (what's missing on this machine and how to fix it) and `version`.

## Skills

Skills tell the agent how to use the tools for a whole task. `apollo-run mcp install --with-skills`
adds them to Claude Code; ask for the task and the agent picks the skill.

| Skill | Use it for |
| --- | --- |
| `apollo-reproduce-bug` | "Reproduce this bug report." The agent drives the device, reads the screen, logs, requests and view tree, finds the cause, and saves the steps as a failing regression test. |
| `apollo-fix-app` | "Fix it and check on the emulator." The agent changes the code, rebuilds, installs the build with `install_app`, checks the screen, logs and requests again, and finishes with a passing test run. |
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
act { session, action: { type: "launch_app", appId: "com.acme.shop" } }
observe { session }
  → [3] Button "Add to cart" ... [9] Button "Cart"
act { session, action: { type: "tap", target: { index: 3 } } }
act { session, action: { type: "tap", target: { index: 9 } } }
act { session, action: { type: "input_text", target: { index: 5 }, text: "SAVE10" } }
act { session, action: { type: "tap", target: { index: 6 } } }      # "Apply"
  → leftApp: the app is gone from the foreground
logs { session }
  → crashes: FATAL EXCEPTION ... NumberFormatException: "10%" at PromoParser.parse(PromoParser.kt:42)
network { session }
  → POST /api/promo 200 {"discount":"10%"}
save_as_test { session, name: "Apply a promo code", file: "checkout/promo-code.yaml",
               visible: ["Discount"] }
  → .apollo/tests/checkout/promo-code.yaml written (5 steps, 1 check)
```

The agent now knows the server sends `"10%"` and the parser expects a number. It fixes
`PromoParser.kt`, rebuilds with your Gradle task, and checks the fix:

```text
install_app { session }                       # the env's app_file, checked to be com.acme.shop
... the same acts ...
observe { session }  → [11] Text "Discount -10%"
logs { session }     → no crashes
release_device { session }
run_test { tests: ["checkout/promo-code.yaml"], waitS: 300 }
  → passed
```

You get the code change, the cause with its evidence (the stack trace and the request), and a test
in `.apollo/tests/` that runs in CI from now on.

## Why not let the agent run adb or simctl itself?

A coding agent with a shell can already run `adb shell input tap 540 1200`, `adb exec-out
screencap` and `xcrun simctl`. That works for a quick look. It goes wrong in ways that cost you
time, money or a device:

| Raw shell commands | apollo-run over MCP |
| --- | --- |
| The agent guesses pixel coordinates from a screenshot, or reads a `uiautomator dump` of thousands of lines of XML. | `observe` gives a short numbered list (`[12] Button "Sign in" @(40,900,1000,120)`) plus the screenshot. The agent taps `{ index: 12 }`. |
| A tap lands on whatever is there now. If the screen changed since the screenshot, it hits the wrong button. | `act` looks at the screen again first and checks the target is still there. If it moved, the tap follows it. If it is gone, nothing is done and the agent is told why. |
| Nothing stops the agent leaving the app, opening Settings, granting a permission, wiping data or tapping the status bar into quick settings. | `act` stays inside your app. Leaving it, deep links, clearing data, permissions, device settings and biometrics are refused unless you allow them in your own config. On Android, adb commands are locked to your app for the session. |
| The agent can run any shell command on the device. | There is no shell. Every device command goes through an allowlist and is started without a shell. |
| Two agents, or an agent and a CI job, use the same emulator and break each other's state. | A device is leased with a lock file that other apollo processes respect. A run and the host session never share a device, and the session gives it back on release, after 10 idle minutes, or at shutdown. |
| `adb logcat` is every app's noise, and it may hold tokens and passwords. | `logs` keeps your app's lines, pulls crashes and ANRs out with their stack traces, and masks your env secrets, bearer tokens and JWTs. |
| Seeing the app's requests means setting up a proxy and a certificate by hand, and cleaning up after. | `acquire_device { captureNetwork: true }` sets up `mitmdump` with a private certificate. `network` lists the requests with tokens redacted. Release resets the proxy and deletes the certificate. |
| Android and iOS need different commands and different tools. | The same tools and the same actions work on Android emulators and phones, iOS simulators and real iPhones. A few things differ by platform: network capture is Android only, biometrics need an emulator or simulator, and real iPhones can't set permissions. |
| When the bug is found, the steps live only in the chat. | `save_as_test` turns the session into a YAML test that runs in CI, and `run_test` proves the fix. |
| Output is unbounded: one dump can fill the agent's context. | Every result has a size limit, and the screenshot is left out when a secret is on screen. |

Generic "phone control" MCP servers that only expose tap, type and screenshot solve the first row
but not the rest. apollo's host mode is the same engine as its test runner: the same device pool,
the same action checks, the same redaction, and its sessions become tests in the same format.

## What you control

The agent controls none of these. They are in your user-level config
(`$XDG_CONFIG_HOME/apollo/config.yaml`, else `~/.config/apollo/config.yaml`), and a copy inside the
project grants nothing:

```yaml
allow: [clear-state, deep-links]   # what act may do beyond tapping inside the app
mcp:
  max_run_cost_usd: 20             # the most one run may spend (and its default)
  max_server_cost_usd: 100         # all runs of one server together
  max_concurrent_runs: 1
```

The opt-in names are `clear-state`, `device-settings`, `biometrics`, `deep-links`,
`set-permissions`, `leave-app` and `other-apps`. Runs read the file when each run starts. Host mode
reads `allow:` when a device is acquired, so after you change it, the agent has to release the
device and acquire it again.

Host mode never types secrets: an action with `${secrets.*}` is refused. Tests that log in with
secrets run through `run_test`, which keeps the values away from the model.
