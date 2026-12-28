# apollo-run

[![ci](https://github.com/vvinogra/apollo-run/actions/workflows/ci.yml/badge.svg)](https://github.com/vvinogra/apollo-run/actions/workflows/ci.yml)
[![devices](https://github.com/vvinogra/apollo-run/actions/workflows/devices.yml/badge.svg)](https://github.com/vvinogra/apollo-run/actions/workflows/devices.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

**Give your coding agent a phone.** apollo-run is an MCP server that lets Claude Code, Codex, Cursor, VS Code, Windsurf or Gemini CLI open your Android or iOS app, tap through it, read its logs and network traffic, and check its own fixes. It works on emulators, simulators and real devices.

You can ask your agent something like this:

> Users say the app crashes when they apply a promo code. Reproduce it on the emulator, fix it and add a test.

The agent leases a device, taps through checkout until the app crashes, and reads the stack trace and the server's reply. It saves the steps as a test, then fixes the code, installs the new build and runs the test to show the crash is gone. Your agent uses its own model for all of this, so you don't need an extra API key.

apollo-run is also a test runner. The tests the agent saves are plain YAML, and they run in CI with JUnit output, retries and cost limits. See [QA testing](#qa-testing).

## Set it up

You need Node 22.12+. For Android you need the Android SDK (`adb`), and for iOS a Mac with Xcode 16+.

```bash
npm install -g apollo-run                                   # once per machine
apollo-run init                                             # in your app's repo; finds your app ids
apollo-run mcp install --client claude-code --with-skills   # or codex, cursor, vscode, windsurf, gemini
```

**Or install the plugin**, which adds the MCP server and the skills in one step (it runs the server with `npx`, so skip `mcp install`):

```
/plugin install apollo-run --marketplace vvinogra/apollo-run   # in Claude Code
```

```sh
codex plugin marketplace add vvinogra/apollo-run               # for Codex
codex plugin add apollo-run@apollo-run
```

[![Add to Cursor](https://cursor.com/deeplink/mcp-install-dark.svg)](https://cursor.com/en/install-mcp?name=apollo&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsImFwb2xsby1ydW4iLCJtY3AiLCJzZXJ2ZSIsIi0td29ya3NwYWNlIiwiJHt3b3Jrc3BhY2VGb2xkZXJ9Il19)

The Cursor button adds only the MCP server; the skills come with the plugin from the Cursor Marketplace. Details are in [plugins/apollo-run](plugins/apollo-run/README.md).

Restart your agent and ask it to call `diagnose_setup`, which checks the machine and tells you how to fix whatever is missing. apollo-run installs its driver on the device by itself the first time.

`mcp install` adds an `apollo` entry to your agent's user config and leaves the other entries alone. Use a global install rather than `npx`, because the entry points at the installed copy. Every tool is exposed by default; `--tools tests` (or `device`, or `tests,device`) gives the agent fewer to load, see [Fewer tools](docs/mcp.md#fewer-tools). To add the entry by hand, or to see each client's config file, read [docs/mcp.md](docs/mcp.md#set-it-up).

## MCP tools

Your agent can work in two ways, and it picks whichever fits the task. In host mode it drives the device itself with its own model. Or it can run your YAML tests: with the model you configured, or, if you have no API key, by answering apollo's questions about each step itself. See [Tests without an API key](docs/mcp.md#tests-without-an-api-key).

**Host mode: drive the device**

| Tool | What it does |
| --- | --- |
| `list_devices` | Lists devices and simulators, whether they are ready, and who is using them |
| `acquire_device` | Leases a device for the session and starts capturing logs (and network traffic, if asked) |
| `observe_device` | Returns the screen as a numbered list of elements, with a screenshot when it helps |
| `act_on_device` | Performs one action: tap, type, swipe, back, launch. Anything beyond your app needs your opt-in |
| `wait_for_condition` | Waits up to 60 s for a log line, a request, or an element to appear or go away |
| `get_app_logs` | Returns the app's own log lines, with crashes and ANRs pulled out and secrets masked |
| `get_ui_tree` | Returns the full view hierarchy |
| `get_network_requests` | Lists the app's requests (on Android, plain HTTP only) |
| `set_network_faults` | Makes matching requests fail or slow down (opt-in) |
| `get_app_state` | Reads the app's stored files, preferences and SQLite data, without writing anything |
| `get_app_performance` | Reports frame timings and memory use |
| `install_app` | Installs a new build of the app and relaunches it |
| `record_screen` | Starts or stops a screen recording |
| `save_as_test` | Saves what the session did as a YAML test |
| `export_bug_report` | Writes the session up as a Markdown bug report |
| `release_device` | Gives the device back |

**YAML tests**

| Tool | What it does |
| --- | --- |
| `list_tests` | Lists the workspace's tests and suites, and any files that don't compile |
| `run_tests` | Starts a run of a suite, some tests or all of them, in the background |
| `get_run` | Returns a run's progress and the verdict for each test |
| `answer_run` | Answers a run's question when your agent decides the steps (no API key) |
| `stop_run` | Cancels a run |
| `inspect_trace` | Shows one test attempt step by step, with screenshots |

**Both modes:** `diagnose_setup` checks the machine, and `get_server_info` reports the server and tool versions and which tool groups are on.

When a call fails, the message starts with a code (`busy`, `invalid`, `not_allowed` and so on) that tells the agent what to do next. The [MCP guide](docs/mcp.md) explains each tool, the skills, the opt-ins you control, and why this works better than letting the agent run `adb` itself. Arguments and limits for every tool are in [packages/mcp/README.md](packages/mcp/README.md).

## Skills

`--with-skills` adds skills that walk the agent through a whole task:

- `apollo-explore-app` walks the app's screens, finds bugs and saves each one as a failing test.
- `apollo-reproduce-bug` turns a bug report into evidence and a failing test.
- `apollo-fix-app` fixes the code, installs the build and proves the fix.
- `apollo-generate-test` writes YAML tests from a feature description.
- `apollo-test-and-fix` runs tests and fixes what fails.
- `apollo-use-cli` covers the command line.

## QA testing

The same engine runs plain-language tests from the command line or in CI. You describe what a user does, and an LLM agent finds the buttons.

```yaml
name: Log in with a valid account
steps:
  - Tap "Sign in"
  - Enter ${secrets.email} in the email field
  - Enter ${secrets.password} in the password field
  - Tap "Continue"
  - assert:
      visible: "Home"
```

```bash
export ANTHROPIC_API_KEY=...   # or any supported provider's key
apollo-run doctor
apollo-run run
apollo-run report              # serves the results; open the printed URL
```

`assert:` steps don't use a model, and a failed one fails the test no matter what the model says. Steps that passed before replay from a cache without calling the model (a step that asks to check something is still looked at once). Runs produce JUnit, retry flaky tests, spread across devices and stop at a cost limit. To see a run without your own app, try [examples/try-it](examples/try-it).

For CI jobs, scripts and agents, `apollo-run run` also takes:

- `--dry-run`: shows what the run would do (the tests, env, models, limits, and a usable device for each test) without leasing a device, calling a model or writing a file.
- `--json`: prints one JSON document on stdout when the run ends, with the outcome, the tests that did not pass and each problem with a stable error code.
- `--last-failed`: reruns only the tests that did not pass in the previous run.
- `--debug` (or `APOLLO_DEBUG=1`, on any command): diagnostic lines on stderr about what was loaded, leased and called.

[docs/machine-readable-output.md](docs/machine-readable-output.md) describes the JSON documents, the error codes and their schemas.

[docs/testing.md](docs/testing.md) covers writing tests, running them, CI and models.

## Learn more

- [Using it from a coding agent](docs/mcp.md): setup for each client, both modes, an example session, and what you control
- [QA testing](docs/testing.md): the test format, the CLI and CI
- [How it works](docs/how-it-works.md): the system from a YAML test to the reports
- [How it compares](docs/comparison.md) to Maestro, Appium and other tools
- [Flutter and React Native](docs/flutter-and-react-native.md): ids, custom-drawn widgets, builds, with sample apps
- [iOS real devices](docs/ios-real-devices.md): signing the runner for an iPhone or iPad
- [CLI reference](packages/cli/README.md), [MCP reference](packages/mcp/README.md), [drivers](drivers/README.md)
- [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md)

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
