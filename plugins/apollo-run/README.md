# apollo-run plugin

**Give your coding agent a phone.** This plugin adds the apollo-run MCP server and six skills to Claude Code, Cursor and Codex. Your agent can then open your Android or iOS app on an emulator, simulator or real device, tap through it, read its logs and network traffic, check its own fixes, and save what it did as a plain YAML test that runs in CI.

Ask your agent something like:

> Users say the app crashes when they apply a promo code. Reproduce it on the emulator, fix it and add a test.

Or, when you don't know of a bug yet:

> Explore my app and find bugs.

## Install

Claude Code:

```
/plugin install apollo-run --marketplace vvinogra/apollo-run
```

Cursor: install **apollo-run** from the Cursor Marketplace, or add this repository's marketplace.

Codex:

```sh
codex plugin marketplace add vvinogra/apollo-run
codex plugin add apollo-run@apollo-run
```

## What you need

- Node 22.12 or later.
- For Android: the Android SDK (`adb`) and an emulator or a device with USB debugging.
- For iOS: a Mac with Xcode 16 or later.
- An apollo workspace in your app's repository. Run `npx apollo-run init` there once; it finds your app ids.

After installing, ask the agent to call `diagnose_setup`. It checks the machine and says how to fix whatever is missing.

## What's in it

- **MCP server `apollo`**: installed from this repository, it is started with `npx -y apollo-run@<version> mcp serve`, pinned to the release this plugin was built with. The plugin from the Codex directory holds the server itself, in `server/`, and starts it with `node`. Device tools (`acquire_device`, `observe_device`, `act_on_device`, `save_as_test`, logs, network, install) and test tools (`run_tests`, `answer_run`, `get_run`, `inspect_trace`).
- **Skills**: `apollo-explore-app`, `apollo-test-and-fix`, `apollo-reproduce-bug`, `apollo-fix-app`, `apollo-generate-test` and `apollo-use-cli`, which teach the agent these workflows.

## What it runs, sends and stores

- `npx` downloads the [`apollo-run`](https://www.npmjs.com/package/apollo-run) package from the npm registry the first time. The plugin from the Codex directory downloads nothing: the server and its dependencies are in it. The source is this repository, under Apache-2.0.
- The server runs `adb` (Android) and `xcrun`/`xcodebuild` (iOS) on your machine. The first time, it installs apollo's driver app on the device you test on.
- Driving the device yourself (host mode) uses your agent's own model. apollo-run sends nothing to any model provider and needs no API key.
- Running YAML tests (`run_tests`) needs no API key either: without a configured model, your agent decides each step and sees the test's screens. If you configure a model, a run sends screenshots and the screen's text to the model provider you configure (Anthropic, OpenAI and Google by default, or Vertex, Bedrock or a base URL you set), with your own key from the environment (for example `ANTHROPIC_API_KEY`; apollo-run reads no `.env` file). Nothing is sent to a provider if you don't configure one.
- Reports, screenshots and traces stay on your machine, under the workspace's `artifacts/` folder.
- apollo-run has no telemetry and no apollo-run server.

## Privacy

apollo-run runs locally. It collects no data about you and has no service of its own that receives data. What leaves your machine is listed above: the npm download (not with the plugin from the Codex directory), and, only for `run_tests` with a model you configured, the requests to the model provider you choose, under that provider's terms. Questions: [open an issue](https://github.com/vvinogra/apollo-run/issues).

## More

- Full documentation: [github.com/vvinogra/apollo-run](https://github.com/vvinogra/apollo-run#readme)
- MCP tools and setup: [docs/mcp.md](https://github.com/vvinogra/apollo-run/blob/main/docs/mcp.md)
- License: Apache-2.0
