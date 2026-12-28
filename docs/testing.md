# QA testing with apollo-run

apollo-run runs mobile app tests written in plain language. An LLM agent carries out each step on
an emulator, simulator or real device, and your CI gets JUnit, summary files and exit codes it can
act on. The tests are the same YAML files a coding agent saves with `save_as_test` over
[MCP](mcp.md).

- [What you get](#what-you-get)
- [Set it up](#set-it-up)
- [Writing tests](#writing-tests)
- [Running tests](#running-tests)
- [In CI](#in-ci)

## What you get

| | |
| --- | --- |
| **No selectors to maintain** | Steps say what a user does ("Tap Sign in"), and the agent finds the element. |
| **Cheap reruns** | Steps that passed before replay from a cache with no model call (a step that asks to check something is still looked at once). When the screen has changed, that step runs live and updates its cache entry. The cache is tied to the app build, so it only works when the env file names that build (`app_file`). ([replay cache](how-it-works.md#7-replay-cache-and-self-heal)) |
| **Passes you can trust** | `assert:` checks (visible, text equals and others) run without a model, and a failed one fails the test whatever the model says. The `pro` profile checks each action before it runs and has a separate verifier judge the result. ([agent loop](how-it-works.md#5-the-agent-loop)) |
| **CI output** | JUnit XML, `summary.json`, `summary.md` and meaningful exit codes. Retries mark flaky tests, and `--shards` spreads tests across devices into one report. Each test can cap its time, cost and number of actions, and a run is capped at 20 USD by default. ([budgets](how-it-works.md#6-budgets)) |
| **Any model** | Anthropic, OpenAI, Google, Vertex AI, Bedrock, Ollama or any OpenAI-compatible endpoint, with a separate model per role if you want (planner, grounder, verifier). ([models](how-it-works.md#4-models)) |
| **Both platforms** | Android emulators and phones, iOS simulators, and iPhones and iPads on iOS 18 or newer. One test can use several devices, for example a chat between two phones. ([devices](how-it-works.md#3-devices-and-drivers)) |
| **Device steps** | Deterministic steps for biometrics, network conditions, push notifications, camera and gallery images, and one-time codes (TOTP or an email inbox). With your opt-in the agent can also rotate the screen and change location, dark mode and locale. ([test DSL](how-it-works.md#2-the-test-dsl)) |
| **Reports** | A local report viewer with step timelines, screenshots, video synced to the steps (`--record-video`) and Android network capture as HAR (`--capture-network`). ([reports](how-it-works.md#8-reports)) |
| **Secrets stay hidden** | The model only sees `${secrets.email}`, never the value. Values are masked in every report, and a test that uses secrets is not recorded on video. ([security](../SECURITY.md)) |

## Set it up

You need Node 22.12+. For Android you need the Android SDK (`adb`), and for iOS simulators a Mac
with Xcode 16+.

```bash
npm install -g apollo-run
apollo-run init --model anthropic/claude-sonnet-5-5
export ANTHROPIC_API_KEY=...    # the key for the provider you picked
```

The package ships the Android driver and the iOS simulator runner, and installs the driver on the
device the first time. Real iPhones and iPads need a runner signed with your own Apple team: see
[iOS real devices](ios-real-devices.md). To run unreleased code from a checkout, see
[CONTRIBUTING.md](../CONTRIBUTING.md). Only `apollo-run` is ours on npm, so don't install
`@apollo-run/*` packages from the registry.

`init` finds your app's Android application id and iOS bundle id in the project (native, Flutter
or React Native; `--android` and `--ios` set them by hand). It creates `.apollo/env/dev.yaml` for
your app and a first test in
`.apollo/tests/smoke/app-opens.yaml`, and saves the model in `~/.config/apollo/config.yaml` (or
under `$XDG_CONFIG_HOME`). It never overwrites a file. Add `artifacts/` and `.apollo/cache/` to
your `.gitignore`.

Install your app on the device yourself, or set `app_file:` in `dev.yaml` to your APK or app build.
apollo then installs it before the first test, and the replay cache starts working.

```bash
apollo-run devices  # lists the devices you can test on
apollo-run doctor   # checks tools, devices, the driver, the model and keys, and says how to fix each problem
apollo-run run      # with an emulator, simulator or phone connected
apollo-run report   # serves the results; open the printed URL
```

Results go to `./artifacts`: `junit.xml`, `summary.md`, `summary.json`, and events and screenshots
for each test (plus videos with `--record-video`).

While the tests run, stderr gets one line when each test starts and when it finishes
(`[3/12] auth/login: passed in 42s, $0.01 on emulator-5554 (android)`), and `summary.json` is kept
up to date, so a long run can be watched. After a run with failures:

```bash
apollo-run run --last-failed   # only the tests that did not pass last time
apollo-run run --debug         # what was loaded, each step and each model call, on stderr
```

The run's last lines say the same: where the summary is, `apollo-run report` and
`apollo-run run --last-failed`. An error is `apollo-run run: <message>` with a hint on the next
line.

To see what a command would run before it leases a device or calls a model, and whether a device
is connected for each test:

```bash
apollo-run run --suite smoke --dry-run
```

For a script or a coding agent, `apollo-run run --json` prints the result as one JSON document on
stdout (the outcome, the tests that did not pass, each problem with a stable code), and
`--dry-run --json` the plan: [machine-readable-output.md](machine-readable-output.md).

To see a run before you point it at your own app, [examples/try-it](../examples/try-it) runs two
tests on the Settings app that every emulator and simulator already has.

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

Plain-language steps go to the agent. `assert:` and `device:` steps are deterministic and use no
model. Tests can also use data-driven params, tags and suites. [examples/](../examples) is a
complete workspace with env files, flows, suites, a multi-device test and Face ID. The full format
is in [how-it-works.md](how-it-works.md#2-the-test-dsl).

## Running tests

```bash
apollo-run run                                   # every test, default env
apollo-run run auth/login.yaml --env staging     # one test, another env
apollo-run run --suite smoke --platform ios      # a suite on iOS only
apollo-run run --tag smoke --shards 2 --retries 1 --record-video
apollo-run run --profile pro                     # check each action, independent verifier
apollo-run run --device emulator-5554            # only this device (repeat the flag for more)
apollo-run list                                  # list the tests without running them
```

Exit codes: 0 means everything passed, 1 means a test failed, 2 means a usage or config error, 3
means a test errored (no device, a device, driver or install failure, or an action you haven't
allowed), 4 means the run stopped (its cost limit or a cancel), and 130 means a second Ctrl-C.
`--cache replay|update|off` sets how the replay cache is used.
`apollo-run run --help` lists every flag with examples, `apollo-run help <topic>` explains the replay
cache, agent opt-ins, video and more (`apollo-run --help` names the topics), and the
[CLI reference](../packages/cli/README.md) has the details.

## In CI

[examples/ci](../examples/ci/README.md) has a ready GitHub Actions workflow. It boots an Android
emulator, runs the tests, uploads the reports and fails the job when a test fails.
