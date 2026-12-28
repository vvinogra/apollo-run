# apollo-run

An MCP server that gives your coding agent an Android or iOS device. Claude Code, Codex, Cursor, VS Code, Windsurf or Gemini CLI can open your app, tap through it, read its logs and requests, and check their own fixes. The same tool runs plain-language YAML tests in CI.

Source, docs and issues: https://github.com/vvinogra/apollo-run

## Install

Node 22.12 or newer.

```bash
npx apollo-run --help          # run without installing
npm install -g apollo-run      # or install the `apollo-run` command
```

For Android you need the Android SDK (`adb` on `PATH`); for iOS simulators Xcode 16+. The Android driver APKs and the iOS simulator runner ship in this package with their SHA-256 checksums compiled in, so nothing has to be built. To use your own Android driver build instead, set `APOLLO_ANDROID_DRIVER_APK`, `APOLLO_ANDROID_TEST_APK` and their checksums (`APOLLO_ANDROID_DRIVER_SHA256`, `APOLLO_ANDROID_TEST_SHA256`). Real iPhones and iPads need a runner signed with your own Apple team, so it cannot ship here: build it on your Mac from a checkout (`scripts/build-drivers-ios.sh --device`) and point to it with `APOLLO_IOS_DEVICE_XCTESTRUN`; see [docs/ios-real-devices.md](https://github.com/vvinogra/apollo-run/blob/main/docs/ios-real-devices.md).

```bash
export ANTHROPIC_API_KEY=...                 # or another provider's key
export APOLLO_MODEL=anthropic/claude-sonnet-5-5
```

## Run

From your app's apollo workspace:

```bash
apollo-run run --platform android
apollo-run run auth/login.yaml --env staging
apollo-run run --suite smoke --platform ios
```

`apollo-run` writes `junit.xml`, `summary.md`, `summary.json` and per-test screenshots (and, with `--record-video`, videos) to `./artifacts`, and exits 0 (passed), 1 (a test failed), 2 (usage or config error), 3 (a test errored: no device, or a device, driver or install failure), 4 (stopped: the run cost limit, or Ctrl-C) or 130 (a second Ctrl-C). `apollo-run run --help` lists every flag with examples; `apollo-run --help` lists the commands and the help topics.

```bash
apollo-run run --suite smoke --dry-run         # what would run, on which devices; leases, calls and writes nothing
apollo-run run --tag smoke --quiet --json      # one JSON document on stdout: outcome, what did not pass, error codes
apollo-run run --last-failed                   # only the tests that did not pass last time
apollo-run run --debug                         # diagnostic lines on stderr (APOLLO_DEBUG=1 on any command)
```

[docs/machine-readable-output.md](https://github.com/vvinogra/apollo-run/blob/main/docs/machine-readable-output.md) describes the JSON documents, the error codes and their schemas (`apollo-run help json` prints the codes).

## Coding agents

```bash
npm install -g apollo-run
apollo-run mcp install --client claude-code --with-skills   # or codex, cursor, vscode, windsurf, gemini
```

Install globally first: the MCP entry points at this installed copy, and a copy that `npx` cached can be removed later. The agent gets every tool by default; `--tools tests` (or `device`, or `tests,device`) gives it fewer to load.

## The `@apollo-run` scope is not ours

This project's internal packages are named `@apollo-run/*`, but the `@apollo-run` scope on the npm registry is not owned by this project . The only package this project publishes is `apollo-run`. Never install `@apollo-run/*` packages expecting this tool.

## License

Apache-2.0. See LICENSE and NOTICE.
