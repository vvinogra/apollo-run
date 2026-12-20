# apollo-run

[![ci](https://github.com/vvinogra/apollo-run/actions/workflows/ci.yml/badge.svg)](https://github.com/vvinogra/apollo-run/actions/workflows/ci.yml)
[![devices](https://github.com/vvinogra/apollo-run/actions/workflows/devices.yml/badge.svg)](https://github.com/vvinogra/apollo-run/actions/workflows/devices.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

**AI agentic QA testing for Android and iOS apps.** Write tests in plain language. An LLM agent runs them on real devices and simulators, and your CI gets results it can trust.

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

- **No selectors or page objects to maintain.** Describe what a user does, and the agent finds the buttons.
- **Cheap to run again.** Steps that passed last time replay with no model call (once the env file names your app build).
- **Made for CI.** It writes JUnit, exits with the right code, retries flaky tests, splits tests across devices, and stops at a cost limit.

[Quickstart](#quickstart) · [Try it with no app](examples/try-it) · [Why apollo-run](#why-apollo-run) · [How it compares](docs/comparison.md) · [MCP server](#use-it-from-your-coding-agent-mcp) · [How it works](docs/how-it-works.md)

## Why apollo-run

| | |
| --- | --- |
| **Reruns cost almost nothing** | Steps that passed before replay from a cache with no model call. When the screen changed, that step runs live and updates its own cache entry. The cache is tied to the exact app build, so it is used when the env file names that build (`app_file`). ([replay cache](docs/how-it-works.md#7-replay-cache-and-self-heal)) |
| **A pass means it passed** | `assert:` checks (visible, text equals, and more) run without a model, and a failed one fails the test whatever the model says. The `pro` profile checks each action before it runs and has a separate verifier judge the result. ([agent loop](docs/how-it-works.md#5-the-agent-loop)) |
| **Built for CI** | JUnit XML, `summary.json`, `summary.md` and exit codes 0, 1 and 2. Retries mark flaky tests. `--shards` spreads tests across devices into one report. Each test can cap its time, cost and number of actions, and each run is capped at $20 by default. ([budgets](docs/how-it-works.md#6-budgets)) |
| **Use any model** | Anthropic, OpenAI, Google, Vertex AI, Bedrock, Ollama or any OpenAI-compatible endpoint. You can choose a model for each role (planner, grounder, verifier). ([models](docs/how-it-works.md#4-models)) |
| **Real devices, both platforms** | Android emulators and phones, iOS simulators, and iPhones and iPads on iOS 18 or newer. One test can use several devices at once, for example a chat between two phones. ([devices](docs/how-it-works.md#3-devices-and-drivers)) |
| **More than taps** | Deterministic device steps for biometrics, network conditions, push notifications, camera and gallery images and one-time codes (TOTP or email inbox). If you allow it, the agent can also rotate the screen and change location, dark mode and locale. Tests can use reusable flows, data-driven params, tags and suites. ([test DSL](docs/how-it-works.md#2-the-test-dsl)) |
| **Works inside your coding agent** | One command adds it to Claude Code, Codex, Cursor, VS Code, Windsurf or Gemini CLI. Your agent can run tests, or drive the phone itself with no API key. ([MCP](#use-it-from-your-coding-agent-mcp)) |
| **Reports you can debug from** | A local report viewer with step timelines, screenshots, video in step with the steps (`--record-video`) and Android network capture (HAR, `--capture-network`). ([reports](docs/how-it-works.md#8-reports)) |
| **Secrets stay secret** | The model only ever sees `${secrets.email}`, never the value. Values are masked in every report, and a test that uses secrets is not recorded on video. Processes start without a shell, and device commands go through an allowlist. ([security](SECURITY.md)) |
| **Measured in public** | 69.4% of Google's AndroidWorld benchmark (116 tasks) with one off-the-shelf model and no benchmark tuning, about $0.29 a task. The harness and every kind of failure are in the repo. ([results](benchmarks/androidworld/RESULTS.md)) |

## Quickstart

You need Node 22.12+ and, for Android, the Android SDK (`adb`). For iOS simulators you need a Mac with Xcode 16+.

Want to see a run before you point it at your app? [examples/try-it](examples/try-it) runs two tests on the Settings app every emulator and simulator already has.

**1. Install** (once per machine):

```bash
npm install -g apollo-run     # the `apollo-run` command; or run `npx apollo-run ...`
```

The package ships the Android driver and the iOS simulator runner, so there is nothing to build. Real iPhones and iPads need a runner signed with your own Apple team: see [iOS real devices](docs/ios-real-devices.md). To run unreleased code from a checkout instead, see [CONTRIBUTING.md](CONTRIBUTING.md). Only `apollo-run` is ours on npm: never install `@apollo-run/*` from the registry, that scope is not owned by this project .

**2. Set up your project**, from your app's repository:

```bash
apollo-run init --android com.acme.shop --model anthropic/claude-sonnet-5-5
export ANTHROPIC_API_KEY=...            # the key for the provider you picked
export APOLLO_ALLOW_HELPER_INSTALL=1    # lets apollo install its driver on the device
```

`init` creates `.apollo/env/dev.yaml` (your app) and `.apollo/tests/smoke/app-opens.yaml` (a first test), and saves the model in `~/.config/apollo/config.yaml` (or under `$XDG_CONFIG_HOME`). It never overwrites a file. Add `artifacts/` and `.apollo/cache/` to your `.gitignore`.

Install your app on the device yourself, or set `app_file:` in `dev.yaml` to your APK or app build. apollo then installs it before the first test, and the replay cache starts working.

**3. Check and run:**

```bash
apollo-run doctor     # checks tools, devices, the driver, the model and keys, and says how to fix each problem
apollo-run run        # with an emulator, simulator or phone connected
```

Results land in `./artifacts`: `junit.xml`, `summary.md`, `summary.json`, and per-test events and screenshots (and videos with `--record-video`). `apollo-run report` opens them in the [report viewer](docs/how-it-works.md#8-reports): step timelines, screenshots and video.

## Writing tests

```yaml
name: Check out with a promo code
tags: [checkout]
timeout_s: 300
max_cost_usd: 0.60
setup:
  - flow: open-app                     # reusable sub-flows
  - flow: login
    with: { email: "${secrets.email}", password: "${secrets.password}" }
steps:
  - Add the first product on the home screen to the cart
  - Open the cart and tap "Checkout"
  - Enter ${variables.promo_code} in the promo code field
  - Tap "Apply"
  - assert:
      text_equals: { target: "Discount", value: "-10%" }
expected_state:
  - The order total reflects the 10% discount
```

Plain-language steps go to the agent. `assert:` and `device:` steps are deterministic and use no model. [examples/](examples) is a complete workspace with env files, flows, suites, a multi-device test and Face ID. The full DSL is in [docs/how-it-works.md](docs/how-it-works.md#2-the-test-dsl).

## Running

```bash
apollo-run run                                   # every test, default env
apollo-run run auth/login.yaml --env staging     # one test, another env
apollo-run run --suite smoke --platform ios      # a suite on iOS only
apollo-run run --tag smoke --shards 2 --retries 1 --record-video
apollo-run run --profile pro                     # validate each action, independent verifier
```

Exit codes: 0 means passed, 1 means a test failed, 2 means a config or infrastructure error (also a cancelled run, or one where every test was skipped), and 130 means a second Ctrl-C. `apollo-run --help` lists every flag.

**In CI**, [examples/ci](examples/ci/README.md) has a ready GitHub Actions workflow. It boots an Android emulator, runs the tests, uploads the reports and fails the job when a test fails.

## Use it from your coding agent (MCP)

apollo-run includes an MCP server, so Claude Code, Codex, Cursor, VS Code, Windsurf or Gemini CLI can test your app while it writes the code.

**Set it up with one command** (after the Quickstart install):

```bash
apollo-run mcp install --client claude-code                # or codex, cursor, vscode, windsurf, gemini
apollo-run mcp install --client claude-code --with-skills  # also add skills for writing and fixing tests
apollo-run mcp install --client cursor --dry-run           # show the change first
```

This adds an `apollo` entry to your agent's user config and keeps every other entry. It backs the file up first, and running it again changes nothing. Restart the agent afterwards.

**The environment:** set `APOLLO_ALLOW_HELPER_INSTALL=1` (and, for mode 1 below, your provider key) in the entry's `env`. Many agents don't pass your shell's exports on to MCP servers, and an app started from the dock never sees them. A key in `env` is stored in plain text in that config file (for example `~/.claude.json`). If you'd rather not, use mode 2, which needs no key. `apollo-run mcp install` keeps an `env` you add to the entry.

Install apollo globally for this (`npm install -g apollo-run`), not through `npx`: the entry points at the installed copy, and a copy `npx` cached can be removed later.

**Or add it by hand.** The entry runs the installed CLI (or a checkout's) with `mcp serve`, using absolute paths, because the agent may not have your `PATH`. For Claude Code, Cursor, Windsurf and Gemini CLI it looks like this:

```json
{
  "mcpServers": {
    "apollo": {
      "command": "/usr/local/bin/node",
      "args": ["/usr/local/lib/node_modules/apollo-run/dist/bin.js", "mcp", "serve"],
      "env": { "APOLLO_ALLOW_HELPER_INSTALL": "1" }
    }
  }
}
```

VS Code uses `servers` instead of `mcpServers`, and Codex uses TOML (`[mcp_servers.apollo]`). [packages/mcp/README.md](packages/mcp/README.md#install) lists each client's file and format. The server finds the apollo workspace from the directory the agent starts it in. The Cursor entry and VS Code's project entry pass `--workspace ${workspaceFolder}` for you. These paths are specific to your machine, so keep the entry in your user config and out of committed project files.

**What your agent can do with it:**

| Mode | Tools | What happens |
| --- | --- | --- |
| **1. Run YAML tests** | `list_tests`, `run_test`, `run_suite`, `get_run`, `stop_run`, `inspect_trace` | Your agent writes or edits tests, then apollo's agent runs them with your model, within your budgets. `inspect_trace` shows a failed attempt step by step with screenshots, so the agent can fix the test or the app. |
| **2. Drive the device itself** (host mode) | `list_devices`, `acquire_device`, `observe`, `act`, `release_device` | Your coding agent uses its own model to tap through the app: it reproduces a bug, explores a screen or checks a fix. No apollo API key or budget is needed. |
| Host-mode debugging | `logs`, `ui_tree`, `network`, `install_app`, `save_as_test` | Read the app's own log lines and crashes, the full view tree and the app's HTTP requests; install a new build; save what the agent did as a YAML test. |
| Both | `diagnose`, `version` | `diagnose` checks the machine and says how to fix each problem. |

**Skills** (added by `--with-skills`) tell the agent how to use the tools for a whole task: `apollo-reproduce-bug` turns a bug report into evidence and a failing test, `apollo-fix-app` fixes the code, installs the new build and proves the fix with a passing run. `apollo-generate-test`, `apollo-test-and-fix` and `apollo-use-cli` cover writing tests, fixing failures and the CLI.

**A typical session.** You ask *"users say the app crashes when they apply a promo code; reproduce it on the emulator, fix it and add a test"*. The agent:

1. `acquire_device`, launches the app with `act` and taps through checkout with `observe` and `act`, until the app crashes.
2. `logs` returns the stack trace, `network` shows the server's reply, and the agent finds the cause in the code.
3. `save_as_test` writes `.apollo/tests/checkout/promo-code.yaml` from the steps it took.
4. It fixes the code, rebuilds, `install_app`, repeats the steps and checks the screen and the log.
5. `release_device`, then `run_test` on the new test: it passes, and it runs in CI from now on.

The full walkthrough, with the tool calls, is in [docs/mcp.md](docs/mcp.md#example-from-a-bug-report-to-a-tested-fix).

**Why not let the agent run `adb` or `simctl` itself?** A coding agent with a shell can tap coordinates and pull screenshots, but:

- **It taps the right thing.** `observe` gives a short numbered element list with the screenshot, so the agent taps `[12] "Sign in"`, not a guessed pixel. Before each action `act` looks at the screen again: a target that moved is followed, one that is gone is refused, and nothing is sent.
- **It stays inside your app.** Leaving the app, deep links, clearing data, permissions, device settings and biometrics are refused unless you allow them in your own config. There is no device shell: commands go through an allowlist, and on Android they are locked to your app.
- **No collisions.** Devices are leased with locks, so two agents, or an agent and a test run, never drive the same phone.
- **Useful, safe output.** `logs` keeps your app's lines and pulls out crashes; `network` lists its requests with no proxy setup. Secrets, tokens and JWTs are masked, and every result has a size limit.
- **One interface for both platforms**: Android emulators and phones, iOS simulators and iPhones (network capture is Android only).
- **The work is kept.** `save_as_test` turns a debugging session into a regression test that runs in CI.

[docs/mcp.md](docs/mcp.md#why-not-let-the-agent-run-adb-or-simctl-itself) compares the two point by point, and covers setup per client and what you control.

Opt-ins such as clearing app data or answering Face ID prompts come only from your user config's `allow:` list, never from the agent. Host mode never types secrets: tests that log in run through `run_test`. See [packages/mcp/README.md](packages/mcp/README.md) for every tool's arguments and limits.

## How it compares

apollo-run started from two Apache-2.0 projects, [finalrun-agent](https://github.com/final-run/finalrun-agent) and [google/artemis](https://github.com/google/artemis), and adds what both were missing:

| | finalrun-agent | artemis | apollo-run |
| --- | :---: | :---: | :---: |
| YAML tests with env files and secrets | ✓ | | ✓ |
| Android and iOS simulators | ✓ | Android only | ✓ |
| Real iPhones and iPads | | | ✓ |
| Fast and thorough agent profiles, independent verifier | | ✓ | ✓ |
| Deterministic assertions | | | ✓ |
| Replay cache with self-healing | | | ✓ |
| Time and cost budgets | | | ✓ |
| JUnit, correct exit codes, retries, sharding | | | ✓ |
| Multi-device tests | | | ✓ |
| MCP server, host-agent mode with no API key | | MCP only | ✓ |

The table compares the two projects as they were in December 2026, when apollo-run started. apollo-run reuses finalrun-agent's test format, its drivers and its report design. From artemis it takes ideas only, rewritten from scratch, with no copied code. [NOTICE](NOTICE) has the attributions.

## Learn more

- [How it works](docs/how-it-works.md): from a YAML test to the reports, part by part.
- [Using it from a coding agent](docs/mcp.md): MCP setup, both modes, skills, an example session, and why it beats raw `adb`.
- [iOS real devices](docs/ios-real-devices.md): signing the runner for an iPhone or iPad.
- [Releasing](docs/releasing.md): how the npm package is built and published.
- [CLI reference](packages/cli/README.md), [MCP server](packages/mcp/README.md), [drivers](drivers/README.md).
- [CONTRIBUTING.md](CONTRIBUTING.md): building, testing, the repository layout and the project tooling.
- [SECURITY.md](SECURITY.md): the threat model.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
