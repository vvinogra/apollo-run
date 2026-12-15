# appolo-run

AI agentic QA testing for Android and iOS apps. Write tests in plain language, let an LLM agent drive real devices, and get results you can trust in CI.

It runs today on Android emulators and devices, iOS simulators, and iPhones and iPads on iOS 18 or newer. Install it from npm as [`appolo-run`](https://www.npmjs.com/package/appolo-run) (see [Install](#install)).

**[How it works](docs/how-it-works.md)** explains the whole path from a YAML test to the reports.

## What you get

- **YAML tests** with plain-language steps, deterministic `assert:` checks, device steps (biometrics, network, push, images, one-time codes), sub-flows, data-driven params, tags, suites, env files and secrets that never reach a prompt or a report.
- **Multi-device tests**: two or more devices in one test, each step on its role's device, with values shared between them.
- **An agent loop** that observes, plans, grounds and acts, in a fast `flash` profile or a `pro` profile with pre-action validation and an independent verifier.
- **Any model provider**: Anthropic, OpenAI, Google, Vertex AI, Bedrock, Ollama or any OpenAI-compatible endpoint, chosen per role.
- **A replay cache**: passing steps replay with no model call, and a step whose screen changed runs live and heals its own entry.
- **CI output**: JUnit XML, `summary.json`, `summary.md`, CI exit codes, retries with flaky tagging, sharding across devices, time, cost and action budgets.
- **Reports**: a local report viewer with step timelines, screenshots, video in step with the steps and Android network capture (HAR), with secrets masked.
- **An MCP server** for coding agents: run YAML tests, or let the agent drive the device itself (host-agent mode, no API key).

## A test

```yaml
name: Log in with a valid account
tags: [smoke, auth]
timeout_s: 180
max_cost_usd: 0.30
steps:
  - Tap "Sign in"
  - Enter ${secrets.email} in the email field
  - Enter ${secrets.password} in the password field
  - Tap "Continue"
  - assert:
      visible: "Home"
expected_state:
  - The home screen greets the signed-in user by first name
```

The full DSL is in [docs/how-it-works.md](docs/how-it-works.md#2-the-test-dsl) and [packages/spec](packages/spec/README.md). [examples/](examples) is a complete workspace.

## Install

Requirements: Node 22.12+; for Android the Android SDK (`adb` on `PATH`); for iOS Xcode 16+.

```bash
npm install -g appolo-run               # the `appolo-run` and `appolo` commands
npx appolo-run --help                   # or run it without installing
export APPOLO_ALLOW_HELPER_INSTALL=1    # consent to install the on-device driver
export ANTHROPIC_API_KEY=...            # or another provider's key
```

The npm package ships the Android driver APKs and the iOS simulator runner (Apple silicon and Intel), with their SHA-256 compiled in, so Android emulators and devices and iOS simulators need no build. Real iPhones and iPads need a runner signed with your own Apple team: build it on your Mac from a checkout (`scripts/build-drivers-ios.sh --device`, which needs `protoc`, `protoc-gen-swift` and `protoc-gen-grpc-swift-2`) and point to it with `APPOLO_IOS_DEVICE_XCTESTRUN`; see [docs/ios-real-devices.md](docs/ios-real-devices.md).

Name the model to use. There is no default, so without this `appolo run` stops with `No model for role "planner"` (exit 2). Put it in your user config, `~/.config/appolo/config.yaml`:

```yaml
models:
  default: anthropic/claude-sonnet-5-5   # any provider/model; see packages/providers
```

`APPOLO_MODEL=anthropic/claude-sonnet-5-5` in the environment works too. Then, from your app's appolo workspace, `appolo run --platform android`. The examples below write `appolo`; `appolo-run` is the same command.

**From a checkout** (to change appolo itself, or to try unreleased code):

```bash
git clone https://github.com/vvinogra/appolo-run && cd appolo-run
npm ci && npm run build
scripts/build-drivers-android.sh        # and/or scripts/build-drivers-ios.sh on macOS
node packages/cli/dist/bin.js run --platform android
```

Inside the checkout, `npm exec --no -- appolo run ...` works too once `npm ci` has run again after the first build (npm links the `appolo` bin only when `dist/bin.js` exists; `--no` stops npm from fetching an unrelated `appolo` package from the registry instead).

**Only `appolo-run` is ours on npm.** The workspace packages are named `@appolo/*`, but the `@appolo` scope on the npm registry belongs to an unrelated project. Never install `@appolo/*` (or `npx @appolo/...`) from the registry. Every workspace package is `"private": true`, and CI checks it; the published package bundles them ([docs/releasing.md](docs/releasing.md)).

## Run

```bash
appolo run                                   # every test, default env
appolo run auth/login.yaml --env staging     # one test, another env
appolo run --suite smoke --platform ios      # a suite on iOS only
appolo run --tag smoke --shards 2 --retries 1 --record-video
```

`appolo run` writes `junit.xml`, `summary.md`, `summary.json` and per-test events, screenshots and videos to `./artifacts`, and exits 0 (passed), 1 (a test failed), 2 (config or infrastructure error, or a cancelled run) or 130 (a second Ctrl-C). `appolo --help` lists every flag. [examples/ci](examples/ci/README.md) has a GitHub Actions workflow for an Android emulator, and [packages/cli](packages/cli/README.md) has the details of selection, opt-ins, device reset and video.

## Coding agents

```bash
appolo mcp install --client claude-code      # or codex, cursor, vscode, windsurf, gemini
appolo mcp install --client claude-code --with-skills
```

This adds the appolo MCP server to your agent's user config, and `--with-skills` adds the [skills](skills/) for writing, running and fixing tests. The agent can then run YAML tests (`run_test`, `run_suite`, `get_run`, `inspect_trace`) or drive a device itself (`acquire_device`, `observe`, `act`, `release_device`). Run it from a global install (`npm install -g appolo-run`) or a checkout, not through `npx`: the entry points at this machine's node and that copy of appolo, so keep it out of committed project files (`--scope project` warns). See [packages/mcp/README.md](packages/mcp/README.md).

## Where it comes from

appolo-run combines two Apache-2.0 projects and fixes what both were missing:

- From **finalrun-agent**: YAML tests, native Android and iOS gRPC drivers, video-synced reports, secret placeholders, coding-agent skills.
- From **google/artemis** (ideas, no code): Flash and Pro agent profiles, pre-action validation, an independent verdict, context compression, an MCP server, a device pool.
- New here: deterministic assertions, record and replay with self-healing, time and cost budgets, JUnit and correct exit codes, sharding, multi-device tests, environment actions, iOS real devices, host-agent mode, provider-neutral models and secure defaults.

## Repository layout

| Path | What |
| --- | --- |
| `packages/spec` | YAML test DSL, env files, secrets |
| `packages/agent` | agent loop: Flash and Pro profiles, planner, grounder, validator, verifier |
| `packages/devices` | `Driver` interface, Android and iOS adapters, device pool |
| `packages/providers` | model routing per role, timeouts, cost |
| `packages/assertions` | deterministic `assert:` checks |
| `packages/replay` | replay cache |
| `packages/runner` | runs, budgets, retries, sharding, reports, exit codes |
| `packages/otp`, `packages/network`, `packages/security` | one-time codes, network capture, secure defaults |
| `packages/cli`, `packages/mcp`, `packages/report-web` | the `appolo` command, the MCP server, the report viewer |
| `drivers/`, `proto/appolo` | native on-device gRPC drivers and their protocol |
| `openspec/specs` | the requirements each part implements |

## Contributing

```bash
npm ci && npm run build && npm test
npm run lint && npm run spec:validate
npm i -g @beads/bd @fission-ai/openspec @colbymchenry/codegraph   # project tooling, once per machine
```

| Tool | Role here |
|---|---|
| [beads](https://github.com/gastownhall/beads) (`bd`) | Issue tracker for agents: `bd ready` lists open work. |
| [OpenSpec](https://github.com/Fission-AI/OpenSpec) | Requirements in `openspec/specs/`; new behaviour starts as a change proposal in `openspec/changes/`. |
| [CodeGraph](https://github.com/colbymchenry/codegraph) | Local code graph for agents (`codegraph init .`; `.codegraph/` is gitignored). |
| [Orca](https://github.com/stablyai/orca) | Runs coding agents in parallel worktrees; configured by `orca.yaml`. |

Agent configuration is committed: `.mcp.json` and `.codex/config.toml` wire up the CodeGraph MCP server, `.claude/settings.json` primes beads at session start, OpenSpec skills are in `.claude/skills` and `.agents/skills`. [AGENTS.md](AGENTS.md) has the workflow, and [SECURITY.md](SECURITY.md) the threat model.

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
