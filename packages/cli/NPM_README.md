# appolo-run

AI agentic QA testing for Android and iOS apps. Write tests in plain language, let an LLM agent drive real devices, and get results you can trust in CI.

Source, docs and issues: https://github.com/vvinogra/appolo-run

## Install

Node 22.12 or newer.

```bash
npx appolo-run --help          # run without installing
npm install -g appolo-run      # or install the `appolo-run` and `appolo` commands
```

For Android you need the Android SDK (`adb` on `PATH`); for iOS simulators Xcode 16+. The Android driver APKs and the iOS simulator runner ship in this package with their SHA-256 checksums compiled in, so nothing has to be built. To use your own Android driver build instead, set `APPOLO_ANDROID_DRIVER_APK`, `APPOLO_ANDROID_TEST_APK` and their checksums (`APPOLO_ANDROID_DRIVER_SHA256`, `APPOLO_ANDROID_TEST_SHA256`). Real iPhones and iPads need a runner signed with your own Apple team, so it cannot ship here: build it on your Mac from a checkout (`scripts/build-drivers-ios.sh --device`) and point to it with `APPOLO_IOS_DEVICE_XCTESTRUN`; see [docs/ios-real-devices.md](https://github.com/vvinogra/appolo-run/blob/main/docs/ios-real-devices.md).

```bash
export APPOLO_ALLOW_HELPER_INSTALL=1         # consent to install the on-device driver
export ANTHROPIC_API_KEY=...                 # or another provider's key
export APPOLO_MODEL=anthropic/claude-sonnet-5-5
```

## Run

From your app's appolo workspace:

```bash
appolo-run run --platform android
appolo-run run auth/login.yaml --env staging
appolo-run run --suite smoke --platform ios
```

`appolo-run` writes `junit.xml`, `summary.md`, `summary.json` and per-test screenshots and videos to `./artifacts`, and exits 0 (passed), 1 (a test failed), 2 (config or infrastructure error) or 130 (interrupted). `appolo-run --help` lists every flag.

## Coding agents

```bash
npm install -g appolo-run
appolo mcp install --client claude-code --with-skills   # or codex, cursor, vscode, windsurf, gemini
```

Install globally first: the MCP entry points at this installed copy, and a copy that `npx` cached can be removed later.

## The `@appolo` scope is not ours

This project's internal packages are named `@appolo/*`, but the `@appolo` scope on the npm registry belongs to an unrelated project. The only package this project publishes is `appolo-run`. Never install `@appolo/*` packages expecting this tool.

## License

Apache-2.0. See LICENSE and NOTICE.
