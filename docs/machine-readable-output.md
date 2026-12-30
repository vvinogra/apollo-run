# Machine-readable output

`apollo-run` is made to be run by a program as well as by a person: a CI job, a script, a coding
agent. This page is the contract for that: what each command prints with `--json`, the plan of
`run --dry-run`, the error codes, where the schemas are and what may change.

## The rule

With `--json`, `apollo-run run`, `list`, `devices` and `doctor` write **exactly one JSON document
to stdout**, when the command ends, and nothing else. It is so whether the command succeeds or
fails, a mistyped flag included.

- Everything a person reads goes to **stderr**: progress lines, warnings, errors, next steps. With
  `run --json` that includes what `run` prints on stdout without it (the `models:` line, the
  totals, the report paths). `--quiet` drops the progress and informational lines.
- The **exit code** is what it is without `--json`.
- A document either is the command's own (below) or is the [error document](#the-error-document),
  which is the only one with an `error` key.
- Every document has a `schemaVersion`. Read it first ([compatibility](#compatibility)).

```bash
apollo-run run --tag smoke --quiet --json > result.json   # stdout: the result, and only that
code=$?                                                   # 0 passed, 1 failed, 2 config, 3 infra, 4 stopped
jq -r '.outcome // .error.code, (.notPassed[]? | "\(.id): \(.message)")' result.json
```

| Command | The document | Schema |
| --- | --- | --- |
| `apollo-run run --json` | The [result of the run](#the-result-of-a-run-run---json) | `run-result.v1.schema.json` |
| `apollo-run run --dry-run --json` | The [plan](#the-plan-of-a-run-run---dry-run) | `run-plan.v1.schema.json` |
| any of them, when it cannot print its own | The [error document](#the-error-document) | `cli-error.v1.schema.json` |
| `apollo-run list --json` | The [tests and suites](#list---json) | none yet |
| `apollo-run devices --json` | The [devices](#devices---json) | none yet |
| `apollo-run doctor --json` | The [checks](#doctor---json) | none yet |
| (a file) `summary.json` | [Every test of a run](summary-json.md), written by every run | `summary.v2.schema.json` |

## The result of a run (`run --json`)

What a program needs to decide its next step, and pointers to the rest. It is not a copy of
`summary.json`: passed tests are counted, not listed, and each test that did not pass has one line
of message and the directory of its last attempt. `summary.json` in the artifacts directory has
every test, every attempt's files, costs and cache counts.

One of three tests failed, after a retry:

```json
{
  "schemaVersion": 1,
  "message": "4 tests: 2 passed, 1 failed, 1 skipped",
  "outcome": "failed",
  "exitCode": 1,
  "cancelled": false,
  "totals": { "tests": 4, "passed": 2, "flaky": 0, "failed": 1, "errors": 0, "skipped": 1, "platformSkipped": 1 },
  "durationMs": 84210,
  "cost": { "usedUsd": 0.07, "limitUsd": 20 },
  "notPassed": [
    {
      "id": "cart/add",
      "file": ".apollo/tests/cart/add.yaml",
      "status": "failed",
      "type": "step",
      "message": "step 1 (Tap Next): the cart shows 1 item, expected 2",
      "attempts": 2,
      "devices": [{ "id": "emulator-5554", "platform": "android", "role": null }],
      "artifactsDir": "artifacts/attempts/2/cart/add"
    }
  ],
  "problems": [],
  "reports": {
    "junit": "artifacts/junit.xml",
    "summary": "artifacts/summary.md",
    "json": "artifacts/summary.json"
  },
  "artifactsDir": "artifacts",
  "next": [
    "Results: artifacts/summary.md (for a program: artifacts/summary.json)",
    "Open the report: apollo-run report artifacts",
    "Rerun what did not pass: apollo-run run --last-failed (with your other flags)"
  ]
}
```

| Field | Type | What |
| --- | --- | --- |
| `schemaVersion` | 1 | The version of this format. A change that only adds fields or values keeps it; a change that breaks a reader increases it. |
| `message` | string | The run in one sentence, for a log line: `3 tests: 2 passed, 1 failed`. For a person: its wording may change. |
| `outcome` | one of `passed`, `failed`, `config_error`, `infra_error`, `stopped` | The run's outcome, the name of `exitCode`: `passed` (0), `failed` (1), `config_error` (2), `infra_error` (3), `stopped` (4). |
| `exitCode` | number | The exit code of the command: 0 every test passed, 1 a test failed, 2 a usage or configuration error, 3 an infrastructure error (a device, driver, install or provider), 4 the run was stopped (its cost limit, or a cancel). When several apply, the first of 2, 4, 3, 1 wins. |
| `cancelled` | boolean | Whether the run was cancelled (Ctrl-C, SIGTERM, SIGHUP, or the reader of its output left). |
| `totals` | object | How many tests ended how. The same numbers as `totals` in `summary.json`. |
| `totals.tests` | integer | Every test of the run: `passed` + `failed` + `errors` + `skipped`. |
| `totals.passed` | integer | Tests that passed, the flaky ones included. |
| `totals.flaky` | integer | Of the passed tests, those that failed first and passed on a retry. |
| `totals.failed` | integer | Tests with status `failed`. |
| `totals.errors` | integer | Tests with status `error`. |
| `totals.skipped` | integer | Tests that did not run: those the run did not start, and the `platformSkipped` ones. |
| `totals.platformSkipped` | integer | Of the skipped tests, those skipped for their platform, the run's or one with no connected device. They are not in `notPassed`, and change the exit code only with `--fail-on-no-device`. |
| `durationMs` | number or null | How long the run took, in milliseconds. Null when there was no run: `--last-failed` with nothing to rerun. |
| `cost` | object | The run's model spend against its cost limit. |
| `cost.usedUsd` | number | What the run spent on model calls, in USD, teardown and every attempt included. |
| `cost.limitUsd` | number or null | The run's cost limit in USD. Null when it has none. |
| `notPassed` | array of notPassed | The tests that did not pass, in the run's order: failed and errored tests, tests the run did not start, and with `--strict` the flaky ones. `apollo-run run --last-failed` runs these again, and the tests skipped for lack of a connected device (`noDevice` in `summary.json`). Passed tests are counted in `totals`, not listed. |
| `problems` | array of problem | The run's problems, each with its code: what failed before or outside a test, and why a stopped run stopped (`cancelled_by_signal`, `cost_limit_reached`). Empty when there were none. |
| `reports` | object or null | The report files this run wrote. Paths are relative to the directory the command ran in when they are inside it, else absolute. Null when the run wrote none: its configuration failed, it had nothing to run, or the files could not be written. |
| `reports.junit` | string | `junit.xml`. |
| `reports.summary` | string | `summary.md`. |
| `reports.json` | string | `summary.json`: every test's verdict, cost and artifacts (docs/summary-json.md). |
| `artifactsDir` | string | The run's artifacts directory (`--artifacts`), as a path like those in `reports`. It may not exist when `reports` is null. |
| `next` | array of string | What to do next, at most three lines: where the summary is, the command that opens the report, the command that reruns what did not pass. Empty after a run that passed or did not start. |

A test in `notPassed`:

| Field | Type | What |
| --- | --- | --- |
| `id` | string | The test id, as in `summary.json`: the test file's path under the tests dir without its extension, with `[n]` for row n of a test with `params`. |
| `file` | string or null | The test file, relative to the workspace root, with `/` separators. Null when it is not known. |
| `status` | one of `flaky`, `failed`, `error`, `skipped` | `failed`: a verdict against the test or the app; `error`: no verdict (a limit, a cancel, a device, driver or model problem); `skipped`: the run did not start it (`type` says why); `flaky`: failed, then passed on a retry, listed only when the run was `--strict`. |
| `type` | string or null | What decided the status: the same value as the test's `type` in `summary.json`. For `failed`: `assertion`, `stuck`, `verifier`, `max-actions` or `step`. For `error`: `timeout`, `budget`, `setup`, `cancelled`, `infra`, `assertion` or `error`. For `skipped`: `budget`, `cancelled` or `aborted`. Null for `flaky`. New values may be added. |
| `message` | string | The result in one line, secrets masked: the verdict's reason, the error, or why the test did not start. Cut at 500 characters; `summary.json` has it whole. |
| `attempts` | integer or null | How many attempts ran: 1 unless the test was retried. Null when it did not start. |
| `devices` | array of device | The devices of the test's last attempt that leased any, one per role. Empty when it never got a device. |
| `artifactsDir` | string or null | The directory of the test's last attempt that ran: its `events.jsonl`, screenshots and video. Null when no attempt ran. `summary.json` lists every attempt's files. |

A device in `devices`:

| Field | Type | What |
| --- | --- | --- |
| `id` | string | The device id, as `apollo-run devices` lists it and `--device` takes it. |
| `platform` | one of `android`, `ios` | The device's platform. |
| `role` | string or null | The device role, for a multi-device test. Null for a one-device test. |

A problem in `problems`:

| Field | Type | What |
| --- | --- | --- |
| `code` | string | The stable code of what went wrong: one of the [error codes](#error-codes). New codes may be added: treat one you do not know by `retryable` and the exit code. |
| `message` | string | What went wrong, in a sentence or a few lines, secrets masked. For a person: its wording may change. |
| `hint` | string or null | What to do next: a command to run or a file to fix. Null when there is nothing to say. |
| `retryable` | boolean | true: running the same command again, with nothing changed, can succeed (a device that dropped, a cancelled run). false: something must be fixed first. |
| `testId` | string or null | The test it happened in. Null for a problem of the run. |
| `warning` | boolean | true: the run recovered (a device set aside after its reset failed), and the exit code did not change for it. false: it is counted in the exit code. |

How to read it:

- **`exitCode` and `outcome`** say how the run ended. `notPassed` is what
  `apollo-run run --last-failed` would run again, together with the tests skipped for lack of a
  connected device.
- **`problems`** is what went wrong outside a test's own result. Branch on `code`, never on
  `message`. `retryable: true` means the same command may succeed if you run it again as it is;
  `false` means something must be fixed first, and `hint` says what.
- A run that **did not start** (a configuration error, exit 2) still prints a result: `outcome` is
  `config_error`, the totals are zero, `reports` is null and `problems` says why. Nothing was
  written to disk.
- A run that was **stopped** (exit 4) has a problem that says why: `cancelled_by_signal` (Ctrl-C, SIGTERM,
  SIGHUP, or the reader of its output left; retryable) or `cost_limit_reached` (not retryable: raise the limit or run less).
- `apollo-run run --last-failed --json` with **nothing to rerun** prints a result with `outcome`
  `passed`, zero totals, `durationMs` null and a `message` that says so. With no usable
  `summary.json` it prints the error document, code `no_previous_run`.
- After a **second Ctrl-C** (exit 130) the process exits at once and stdout may be empty.
- Secrets of the env are masked in every text, as in the reports.

## The plan of a run (`run --dry-run`)

`apollo-run run --dry-run` resolves everything a run resolves before its first test asks for a
device, through the same code, and prints it: the workspace and the env, the tests selected (after
the paths, `--suite`, the tag filters and `--last-failed`) and the tests skipped with the reason,
the model of each role, the limits in effect, the devices, and for each selected test whether a
usable device is connected now.

It leases no device, installs nothing, calls no model and writes nothing: no artifacts directory,
no replay cache entry, no report. With `--capture-network` it checks mitmdump's version without
starting it. Model keys are not checked.

Its exit code is 0 when a run could start, else the code a run of the same command would end with
before its first test, with the same problems:

| Exit code | When |
| --- | --- |
| 0 | A run could start. Some tests may have no usable device now: each test's `device` says so. With `--fail-on-no-device`, see 3. |
| 2 | A usage or configuration error: the run's own problems (a path that names no test, an env that does not load, no model, ...). |
| 3 | No selected test has a usable device (`no_usable_device`), the devices could not be listed (`device_listing_failed`), an app build cannot be installed (`app_file_invalid`), or the artifacts directory cannot be written (`reports_write_failed`). Also, with `--fail-on-no-device`, when a test would be skipped for lack of a connected device (`no_usable_device`; the other tests would still run). |
| 4 | The dry run itself was cancelled. |

Without `--json` the plan is a table for a person, on stdout, and its problems are errors on
stderr, in the form a run prints them:

```text
Dry run: no device is leased, nothing is installed, no model is called and nothing is written.

workspace  /work/shop (tests: .apollo/tests; config: none)
env        dev (.apollo/env/dev.yaml)
app        android com.example.shop
platform   android
models     /home/me/.config/apollo/config.yaml (user, trusted)
  planner    anthropic/claude-sonnet-5-5
  grounder   anthropic/claude-sonnet-5-5
  verifier   anthropic/claude-sonnet-5-5
  summarizer anthropic/claude-haiku-5-5
limits     the run $20.00; each test its own or the defaults
options    profile flash; shards 1; cache replay; install the app: yes
artifacts  artifacts (not created by a dry run)

3 tests would run:
ID          FILE                           RETRIES  LIMITS                     DEVICE
auth/login  .apollo/tests/auth/login.yaml  0        600 s, $1.00, 200 actions  emulator-5554
cart/add    .apollo/tests/cart/add.yaml    1        600 s, $1.00, 200 actions  emulator-5554
cart/pay    .apollo/tests/cart/pay.yaml    0        600 s, $1.00, 200 actions  emulator-5554

1 skipped:
  face-id: test runs on ios only; the device is android

Devices:
ID             PLATFORM  KIND      NAME     STATE  USABLE
emulator-5554  android   emulator  Pixel_8  ready  yes

3 tests would run, 1 skipped
```

With `--json` it is one document (`apollo-run run --dry-run --tag smoke auth --json`):

```json
{
  "schemaVersion": 1,
  "dryRun": true,
  "message": "1 test would run",
  "ready": true,
  "exitCode": 0,
  "workspace": { "root": "/work/shop", "testsDir": ".apollo/tests", "config": null },
  "env": {
    "name": "dev",
    "file": ".apollo/env/dev.yaml",
    "app": { "android": "com.example.shop", "ios": null },
    "appFile": { "android": null, "ios": null }
  },
  "platform": "android",
  "tests": [
    {
      "id": "auth/login",
      "name": "Login",
      "file": ".apollo/tests/auth/login.yaml",
      "tags": ["smoke"],
      "platforms": null,
      "retries": 0,
      "limits": { "timeoutS": 600, "maxCostUsd": 1, "maxActions": 200 },
      "needs": [{ "role": null, "platform": "android" }],
      "device": { "usable": true, "ids": ["emulator-5554"], "reason": null }
    }
  ],
  "skipped": [],
  "excludedByTags": 0,
  "models": {
    "source": { "kind": "user", "file": "/home/me/.config/apollo/config.yaml", "trusted": true },
    "roles": {
      "planner": { "model": "anthropic/claude-sonnet-5-5", "provider": "anthropic" },
      "grounder": { "model": "anthropic/claude-sonnet-5-5", "provider": "anthropic" },
      "verifier": { "model": "anthropic/claude-sonnet-5-5", "provider": "anthropic" },
      "summarizer": { "model": "anthropic/claude-haiku-5-5", "provider": "anthropic" }
    }
  },
  "limits": { "maxRunCostUsd": 20, "maxCostUsd": null, "timeoutS": null, "maxActions": null },
  "options": {
    "profile": "flash",
    "strict": false,
    "shards": 1,
    "cache": "replay",
    "install": true,
    "captureNetwork": false,
    "recordVideo": false,
    "allow": [],
    "lastFailed": false
  },
  "artifactsDir": "artifacts",
  "devices": [
    { "id": "emulator-5554", "platform": "android", "kind": "emulator", "name": "Pixel_8", "state": "ready", "usable": true }
  ],
  "problems": []
}
```

| Field | Type | What |
| --- | --- | --- |
| `schemaVersion` | 1 | The version of this format. A change that only adds fields or values keeps it; a change that breaks a reader increases it. |
| `dryRun` | true | Always true: nothing was leased, installed, called or written. |
| `message` | string | The plan in one sentence. For a person: its wording may change. |
| `ready` | boolean | `exitCode` is 0: a run of the same command could start its tests now and, with `--fail-on-no-device`, would skip none for lack of a device. |
| `exitCode` | number | The exit code of the command: 0 when a run could start, else what that run would end with before its first test: 2 a usage or configuration error, 3 no selected test has a usable device or the devices could not be listed, 4 the dry run itself was cancelled. |
| `workspace` | object or null | The workspace the run would use. Null when none was found. |
| `workspace.root` | string | The workspace root, absolute. |
| `workspace.testsDir` | string | The tests dir, relative to the root. |
| `workspace.config` | string or null | The workspace config file, relative to the root. Null when it has none. |
| `env` | object or null | The env the tests are compiled with. Null when the run could not be planned. |
| `env.name` | string | The env's name (`none` without env files). |
| `env.file` | string or null | The env file. Null without env files. |
| `env.app` | object | The app under test, per platform. Null where the env names none. |
| `env.app.android` | string or null | The Android application id. |
| `env.app.ios` | string or null | The iOS bundle id. |
| `env.appFile` | object | The app build the run would install, per platform. Null where the env names none. |
| `env.appFile.android` | string or null | The Android build. |
| `env.appFile.ios` | string or null | The iOS build. |
| `platform` | one of `android`, `ios` or null | The run's platform: `--platform`, else the `--device`'s. Null: each test leases a device of its own platform. |
| `tests` | array of plannedTest | The tests the run would start, in order, after the paths, `--suite`, the tag filters and `--last-failed`. Empty when there is a problem. |
| `skipped` | array of object | The tests the run would list as skipped for their platform. They change the exit code only with `--fail-on-no-device`. |
| `skipped[].id` | string | The test id. |
| `skipped[].file` | string | The test file, relative to the workspace root. |
| `skipped[].reason` | string | Why it is skipped: its platform is not the run's, or no usable device of its platform is connected. |
| `excludedByTags` | integer | How many tests of the selection the tag filters leave out. |
| `models` | object | The models the run would call. Keys and credentials are not checked and never shown. |
| `models.source` | object or null | The models config in use. Null when it did not load. |
| `models.source.kind` | string | Where the models config comes from: `flag` (`--models`), `user` (the user-level config), `workspace` or `none`. |
| `models.source.file` | string or null | The config file. Null for `none`. |
| `models.source.trusted` | boolean | Whether the file is trusted (SECURITY.md, "LLM credentials"). |
| `models.roles` | object | The model of each role (`planner`, `grounder`, `verifier`, `summarizer`). Null for a role with none. |
| `models.roles.<role>.model` | string | The model, as `provider/model`. |
| `models.roles.<role>.provider` | string | The provider. |
| `limits` | object | The limits in effect over each test's own: the flags', lowered to the user config's `limits:`. |
| `limits.maxRunCostUsd` | number or null | The run's cost limit in USD: reaching it stops the run. Null when it has none. |
| `limits.maxCostUsd` | number or null | The cap on each test's cost in USD. Null: each test's own or the default. |
| `limits.timeoutS` | number or null | The cap on each test's time limit in seconds. Null: each test's own or the default. |
| `limits.maxActions` | number or null | The cap on each test's device actions. Null: each test's own or the default. |
| `options` | object | How the run would go. |
| `options.profile` | string | The agent profile: `flash` or `pro`. |
| `options.strict` | boolean | Whether a flaky test counts as failed. |
| `options.shards` | integer | How many tests run at once, each on its own device. |
| `options.cache` | string | The replay cache mode: `replay`, `update` or `off`. |
| `options.install` | boolean | Whether the env's app build is installed on each leased device. |
| `options.captureNetwork` | boolean | Whether each test's traffic is captured. |
| `options.recordVideo` | boolean | Whether each attempt's screen is recorded. |
| `options.allow` | array of string | The agent opt-ins granted: `--allow` and the user config's `allow:`. |
| `options.lastFailed` | boolean | Whether `--last-failed` narrowed the selection. |
| `artifactsDir` | string | Where the run would write its reports (`--artifacts`). The dry run does not create it. |
| `devices` | array of object or null | The devices listed for the run (of its platform, when it has one). Null when they were not listed: there was a problem before, or the listing failed. |
| `problems` | array of problem | What keeps the run from starting, each with its code: the problems a run of the same command would report before its first test. Empty when `ready` is true. |

A test in `tests`:

| Field | Type | What |
| --- | --- | --- |
| `id` | string | The test id. |
| `name` | string | The test's `name`. |
| `file` | string | The test file, relative to the workspace root, with `/` separators. |
| `tags` | array of string | The test's tags. |
| `platforms` | array of one of `android`, `ios` or null | The platforms the test runs on. Null: any. |
| `retries` | integer | How often a failed attempt is retried: `--retries`, else the test's own. |
| `limits` | object or null | The limits in effect for the test: its own or the defaults, lowered to the caps in `limits`. Null when its own values are invalid (the run would report the test as an error). |
| `limits.timeoutS` | number | The test's time limit in seconds. |
| `limits.maxCostUsd` | number | The test's cost limit in USD. |
| `limits.maxActions` | number | The most device actions the test may take. |
| `needs` | array of object | The devices the test leases, one per role. |
| `needs[].role` | string or null | The device role, for a multi-device test. Null for a one-device test. |
| `needs[].platform` | one of `android`, `ios` or null | The platform the device must be. Null: any. |
| `device` | object | Whether the test can get its devices now. |
| `device.usable` | boolean | Whether devices that fit `needs` are connected and usable now (ready, or booting, offline or busy, which a run waits for). One behind an adb server on another computer is not. |
| `device.ids` | array of string | The usable devices that fit, by id. A run leases one per role among them. |
| `device.reason` | string or null | Why not, and what to do. Null when `usable` is true. |

A problem in `problems` has the fields of a result's problem, above.

A dry run also reads each `app_file` the run would install (the file, that it is an app build, and
its app id) and checks that the artifacts directory can be made and written.

What a dry run cannot know: whether a device that is connected now is still there when the run
leases it, whether the app build installs on that device, and whether the model's key works. A device counts as
usable when a run would lease it or wait for it (`ready`, `booting`, `offline`). One behind an adb
server on another computer, or behind one reached through a tunnel, is `needs_action` and not
usable, though a run still tries it: the server's name may reach this computer.

When a run would lease devices on its own (no test names a platform and there is no `--platform`),
it does not list them first, and a missing device shows up as each test's result (`not run: no
device`, exit 3). The dry run lists them in every case, so the same situation is the problem
`no_usable_device` here: the same exit code, said before anything runs.

## The error document

When a command with `--json` cannot print its own document, it prints this one, and the same error
as text on stderr:

```json
{
  "schemaVersion": 1,
  "exitCode": 2,
  "error": {
    "code": "usage_error",
    "message": "unknown option \"--jsno\". Did you mean \"--json\"?",
    "hint": "Run \"apollo-run run --help\" for usage.",
    "retryable": false
  }
}
```

| Field | Type | What |
| --- | --- | --- |
| `schemaVersion` | 1 | The version of this format. A change that only adds fields or values keeps it; a change that breaks a reader increases it. |
| `exitCode` | integer | The exit code the command ends with: the same as without `--json`. |
| `error` | error | The error. Only this document has an `error` key: its presence tells it from a command's own document. |
| `error.code` | string | The stable code of what went wrong: one of the [error codes](#error-codes). New codes may be added: treat one you do not know by `retryable` and the exit code. |
| `error.message` | string | What went wrong, in a sentence or a few lines, secrets masked. For a person: its wording may change. |
| `error.hint` | string or null | What to do next: a command to run or a file to fix. Null when there is nothing to say. |
| `error.retryable` | boolean | true: running the same command again, with nothing changed, can succeed (a device that dropped, a cancelled run). false: something must be fixed first. |

When each command prints it:

| Command | Prints the error document for | Its own document covers |
| --- | --- | --- |
| `run --json` | A usage error; `--last-failed` with no usable summary (`no_previous_run`); an unexpected error | Everything else, a configuration error included: the result's `problems` |
| `run --dry-run --json` | The same | Everything else: the plan's `problems` |
| `list --json` | A usage error; no workspace; a path that names no test; an unexpected error | A file that does not compile, an env that does not load: the listing's `problems` (exit 2) |
| `devices --json` | A usage error; devices that cannot be listed (`device_listing_failed`, exit 3); an unexpected error | A device that is not ready: its `state` |
| `doctor --json` | A usage error; checks that could not run (`doctor_failed`); an unexpected error | A failing check: the report (exit 1) |

`--help` wins over `--json`: the help page is printed as text.

## Error codes

Every way a command can fail outside a test's own result has a code: a usage error, the problems
of a run, a stopped run. The code is in the error document and in each problem of a result or a
plan, with three more fields:

- `message`: what went wrong. For a person: its wording may change, so do not parse it.
- `hint`: what to do next, or null.
- `retryable`: `true` only when running the same command again, with nothing changed, can succeed.

| Code | Meaning | Exit code | Retryable |
| --- | --- | --- | --- |
| `usage_error` | A command, flag or flag value the CLI does not take. | 2 | no |
| `internal_error` | An unexpected error: a bug in apollo-run. | 2 | no |
| `workspace_not_found` | No apollo workspace at or above the current directory. | 2 | no |
| `workspace_invalid` | The workspace config (apollo.config.yaml) does not load. | 2 | no |
| `env_not_found` | The env that --env names does not exist, or there are several and none was named. | 2 | no |
| `env_invalid` | The env file does not load. | 2 | no |
| `secret_not_set` | A selected test uses a secret whose environment variable is not set. | 2 | no |
| `suite_invalid` | The suite that --suite names does not exist or does not load. | 2 | no |
| `test_not_found` | A path names no test file. | 2 | no |
| `test_selection_invalid` | A path that cannot name a test: outside the tests dir, not a YAML file, or a glob that does not parse. | 2 | no |
| `no_test_matched` | The selection leaves no test to run: the paths, the suite, the tag filters, the platform or --last-failed. | 2 | no |
| `test_invalid` | A selected test file, or a flow it uses, does not compile. | 2 | no |
| `models_config_invalid` | The models config does not load. | 2 | no |
| `model_not_configured` | No model is set for the planner. | 2 | no |
| `user_config_invalid` | The limits: or allow: section of the user-level config is invalid. | 2 | no |
| `network_capture_unavailable` | --capture-network cannot work: mitmdump is missing or too old, or the run is for iOS. | 2 | no |
| `settings_invalid` | A setting of the run is invalid: the shards, a cost, time or action limit. | 2 | no |
| `no_previous_run` | --last-failed found no usable summary.json in the artifacts dir. | 2 | no |
| `doctor_failed` | The checks of "apollo-run doctor" could not run. | 2 | no |
| `no_usable_device` | No usable device is connected for the selected tests. | 3 | no |
| `device_listing_failed` | The devices could not be listed (adb, simctl or devicectl failed). | 3 | no |
| `device_unavailable` | A retry of a test could not lease a device: it dropped or is busy. | 3 | yes |
| `device_setup_failed` | A leased device could not be prepared for a retry: the app build did not install. | 3 | no |
| `app_file_invalid` | A dry run found an app build it cannot install: the file is missing, is not a build, or is another app. | 3 | no |
| `device_release_failed` | A device could not be released or reset after a test. | 3 | yes |
| `device_quarantined` | A warning: a device was set aside after its reset failed, and the run went on with the others. | none (a warning) | yes |
| `artifacts_write_failed` | A test's events or artifacts could not be written. | 3 | no |
| `reports_write_failed` | The reports (junit.xml, summary.md, summary.json) could not be written. | 3 | no |
| `network_capture_incomplete` | A test's network capture is incomplete or missing; the test's own result stands. | 3 | yes |
| `retry_incomplete` | A retry of a failed test ended in an error, not a verdict, so the failed result stands. Exit 4 when the retry was stopped with the run. | 3 | yes |
| `push_not_delivered` | A warning: a push step without android_action passed on Android, but only the shell posted a notification; the app never received the push. | none (a warning) | no |
| `load_warning` | A warning: a test file loaded, but a step of it does less than it reads like, such as a flow call that checks nothing on a platform, or the run's platform refuses it. | none (a warning) | no |
| `teardown_failed` | A warning: a test's teardown did not pass; the test's own result stands. | none (a warning) | no |
| `cancelled_by_signal` | The run was cancelled (Ctrl-C, SIGTERM, SIGHUP, or the reader of its output left) before it finished. | 4 | yes |
| `cost_limit_reached` | The run reached its cost limit before it finished. | 4 | no |

Notes:

- `retry_incomplete` has exit code 4, not 3, when the retry was stopped with the run (its cost
  limit or a cancel).
- A run's exit code is the worst of its tests and its problems: the first of 2, 4, 3, 1 wins.
- In `summary.json` a problem has a `kind` (`"spec"`, `"config"`, `"no-device"`, `"device"`,
  `"sink"`, `"reports"`, `"network"`, `"retry"`), not a code: the kinds are coarser. `run --json`
  gives the code.

**Stability.** A code is never removed or renamed, and its exit code and `retryable` never change,
without a breaking release; a test in the repository fails on such a change. New codes may be
added in any release: treat a code you do not know by its `retryable` and the exit code.

The catalogue is one table in code, `packages/runner/src/error-codes.ts`; `apollo-run help json`
prints it, and a test holds this page's table and the help's to it.

### Errors as text

Without `--json`, an error is `apollo-run <command>: <message>` on stderr, followed by its hint on
a line of its own when it has one:

```text
apollo-run run: test not found: nope.yaml
Run "apollo-run list" to see the tests; a path is relative to the tests dir (.apollo/tests).
```

The code is not shown: text is for people, and a program that wants the code uses `--json`.
`--debug` adds a line per error with its code, exit code and whether it is retryable. A warning
(the run went on) is `warning: <message>`. The exit code is the process's exit status; it is not
printed.

After a run that did not pass and wrote its reports, stderr ends with at most three lines: where
the summary is, how to open the report viewer, and how to rerun what did not pass. They are the
result's `next`. `--quiet` drops them.

## The other documents

### `list --json`

The tests and suites `run` would select, without running anything or reading a secret.

```json
{
  "schemaVersion": 1,
  "workspace": "/work/shop",
  "testsDir": ".apollo/tests",
  "env": "dev",
  "tests": [
    {
      "id": "auth/login",
      "name": "Login",
      "file": ".apollo/tests/auth/login.yaml",
      "description": null,
      "tags": ["smoke"],
      "platforms": null,
      "devices": null,
      "params": null,
      "retries": 0,
      "steps": 1
    }
  ],
  "omittedTests": 0,
  "suites": ["smoke"],
  "suiteDetails": [
    { "id": "smoke", "file": ".apollo/suites/smoke.yaml", "name": "Smoke", "description": null }
  ],
  "problems": [],
  "warnings": []
}
```

`platforms` null means any platform; `devices` lists the roles of a multi-device test. `suites`
names every suite file; `suiteDetails` has the `name` and `description` of each one that loads.
`problems` (`file`, `message`; `file` is null for the env the tests were compiled with) has each
test file the selection takes that does not compile, two files with one test id, and an env that
could not be loaded; without paths, `--suite`, `--tag`, `--exclude-tag` or `--platform`, also every
suite, flow and env file that does not load and every suite that names no test. In a folder that
holds more than one kind of file (the workspace root, or one folder for two of tests, flows, env
and suites), only a file with a `tests:` key is a suite and env files are not checked on their
own. Flows are checked there only when the folder is shared just with suites or env files, and
only the files with a `steps:` key. With any problem the listing is still printed and the
command exits 2. `warnings` (`file`, `message`) names steps of the listed tests that pass but do
less than they read like, such as a `push` without `android_action`; they do not change the exit
code, and are also written to stderr.

### `devices --json`

```json
{
  "schemaVersion": 1,
  "devices": [
    {
      "id": "emulator-5554",
      "platform": "android",
      "kind": "emulator",
      "name": "Pixel_8",
      "osVersion": "15",
      "state": "ready",
      "stateReason": null
    }
  ]
}
```

`state` is `ready`, `booting`, `offline`, `shutdown`, `unauthorized`, `needs_action` or
`unsupported`; `stateReason` says what to do when it is not `ready`. Pass a ready device's `id` to
`apollo-run run --device`. A ready, booting or offline Android device of an adb server on another
computer, or of one reached through a tunnel, is `needs_action`: the driver's port opens over there.

### `doctor --json`

`schemaVersion` (1), `checks` (each with `id`, `title`, `platform`, `status`: `ok`, `warn`, `fail`
or `skip`, `summary` and `fix`), `ok` and `counts`. The MCP server's `diagnose_setup` tool returns the
same report. Exit 0 when no check failed, 1 when one did.

### `summary.json`

Written by every run into the artifacts directory, with or without `--json`: every test with its
verdict, attempts, cost and artifacts, and while the run goes, what is known so far. It has its own
page: [summary-json.md](summary-json.md).

## The schemas

The result, the plan, the error document and `summary.json` each have a JSON Schema (draft
2020-12), with a description on every field:

| Document | In the repository | In the npm package |
| --- | --- | --- |
| The result of `run --json` | [`packages/runner/schemas/run-result.v1.schema.json`](../packages/runner/schemas/run-result.v1.schema.json) | `schemas/run-result.v1.schema.json` |
| The plan of `run --dry-run --json` | [`packages/runner/schemas/run-plan.v1.schema.json`](../packages/runner/schemas/run-plan.v1.schema.json) | `schemas/run-plan.v1.schema.json` |
| The error document | [`packages/runner/schemas/cli-error.v1.schema.json`](../packages/runner/schemas/cli-error.v1.schema.json) | `schemas/cli-error.v1.schema.json` |
| `summary.json` | [`packages/runner/schemas/summary.v2.schema.json`](../packages/runner/schemas/summary.v2.schema.json) | `schemas/summary.v2.schema.json` |

After `npm install apollo-run` they are under `node_modules/apollo-run/schemas/`. Any draft 2020-12
validator reads them; [summary-json.md](summary-json.md#the-schema) has an example with Ajv.

Each schema, the TypeScript types the code builds the document with and the field lists on this
page come from one model (`packages/runner/src/cli-output-schema.ts`). Tests fail when a checked-in
schema file is not what its model generates, and validate what the CLI prints against the files:
the result of a passing run, a failing run, a configuration error, a cancelled run and a run with
nothing to rerun, a plan that is ready and one that is not, and the error document.

## Compatibility

Read `schemaVersion` first. For a given `schemaVersion` of a document:

**May change in any release, without a new version** (additions):

- a new field, at any level. Ignore fields you do not know: no schema forbids them;
- a new value of a field typed as a plain string: a problem's `code`, a test's `type`, a device's
  `state` or `kind`;
- the wording of `message`, `hint`, `reason` and `next`. They are for people: do not parse them.

**Only with a new `schemaVersion`** (anything that can break a reader):

- removing or renaming a field, or changing its type or what it means;
- changing a closed set, which the schema lists as an `enum`: `outcome`, `exitCode`, a test's
  `status`.

A new version gets a new schema file beside the old one. The error codes have their own, stricter
rule ([above](#error-codes)): a code, its exit code and its `retryable` do not change at all
without a breaking release.

The exit codes of `apollo-run run` (0, 1, 2, 3, 4 and 130) are part of the same contract.

## For a script

A CI step that fails the job on a failed test, retries once when the failure can be retried, and
prints what did not pass:

```bash
set -u
run() { apollo-run run --suite smoke --platform android --quiet --json > result.json; }

run; code=$?
if [ "$code" -ne 0 ] && jq -e '[.problems[]? | select(.warning | not)] | length > 0 and all(.[]; .retryable)' result.json > /dev/null; then
  run; code=$?          # every problem can be retried: a dropped device, a cancelled run
fi

jq -r 'if .error then "error \(.error.code): \(.error.message)\n\(.error.hint // "")"
       else .message, (.notPassed[] | "  \(.id) (\(.status)): \(.message)"), (.problems[] | "  \(.code): \(.message)") end' result.json
exit "$code"
```

Check a selection before spending a device or a model call on it:

```bash
apollo-run run --suite smoke --dry-run --json > plan.json || jq -r '.problems[]? | "\(.code): \(.message)\n  \(.hint // "")"' plan.json
```
