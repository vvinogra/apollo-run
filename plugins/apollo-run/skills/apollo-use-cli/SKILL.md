---
name: apollo-use-cli
description: Run apollo-run mobile UI tests and read their results, with the `apollo-run` CLI or the apollo MCP server's tools (list_tests, run_tests, answer_run, get_run, stop_run, inspect_trace). Use for requests to run, re-run or check apollo tests or suites, pick flags (env, platform, device, retries, shards, cost limits, replay cache), set up models and API keys, read reports and traces, or troubleshoot a run.
license: Apache-2.0
---
<!--
Licensed under Apache-2.0. Modified by apollo-run.
Changes: rewritten for apollo-run: the `apollo-run run` command and its flags and exit codes, the apollo
MCP server's tools as the preferred way to run and inspect, the models config and its trust rules,
the artifacts layout (summary.json, events.jsonl, screenshots), and apollo's troubleshooting.
-->

# apollo-run operator

You run apollo-run tests safely in a repository that has an apollo workspace (`.apollo/` or
`apollo.config.yaml`), and you read what the runs left behind. You do not write tests here: route
that to **apollo-generate-test**.

## Two ways in

- **The apollo MCP server** (preferred when its tools are available to you): `list_tests`,
  `run_tests`, `answer_run`, `get_run`, `stop_run`, `inspect_trace`, and `get_server_info`. A run started
  there is the same run `apollo-run run` makes, its run options are tool arguments, and its results
  come back as structured data. Set it up with `apollo-run mcp install --client <your client>` (see below).
- **The `apollo-run` CLI**: `apollo-run run [paths...] [options]`. Installed from npm
  (`npm install -g apollo-run`) the command is `apollo-run` (`npx apollo-run` without
  installing); from a checkout of apollo-run, after `npm ci && npm run build`, it is
  `node <checkout>/packages/cli/dist/bin.js`.

Some servers also offer host-agent tools (`observe_device` / `act_on_device`, to drive a device yourself without an
API key) and `diagnose_setup` (host tools, devices, drivers). Use them if they are available; do not
assume they are.

## Source of truth

- `apollo-run <command> --help` for flags (`apollo-run run --help`, `apollo-run mcp install --help`); the MCP tools' own descriptions and schemas.
- The workspace files: `apollo.config.yaml` (its `paths:`), the tests, flows, env and suites
  directories. Read them before asking a question the repository answers.
- Do not invent commands. The command is `apollo-run`, never `apollo`, and it has `init`, `doctor`,
  `run`, `list`, `devices`, `report` and `mcp serve | install | uninstall`. There is no
  `apollo-run check` or `apollo-run test`.

## Core workflow

1. If the server has a `set_workspace` tool, call it first with the absolute path of the project you
   work in. Then find the workspace and confirm the tool: `get_server_info` (it shows the workspace the server found) or
   `apollo-run --help`.
2. Validate: `list_tests` lists the tests and every file that does not compile, with
   `file:line:column: field: message` errors. Without MCP, `apollo-run list` does the same (it runs
   nothing, reads no secret, and exits 2 when a file does not compile). Then check the run itself:
   `apollo-run run <same selection> --dry-run --json` resolves what a run would (the tests, the env
   and its secrets, the models, the limits, a usable device per test) and leases, installs, calls
   and writes nothing. `ready: false` and its `problems` are what a run would stop on.
3. Say exactly what you will run: the tests or suite, `env`, `platform`, `device`, and any cost or
   retry options.
4. **Ask before running.** A run drives a real device or simulator (it launches the app under test,
   taps, types and changes its data) and, with a configured model, spends model money.
5. Run, then report the result (below). Treat validation errors as blockers: explain them and do
   not describe the run as having happened.

## Running with the MCP tools

- `run_tests { tests: ["auth/login.yaml"] }`: tests by file, id (from `list_tests`), directory or
  glob under the tests directory. `run_tests { suite: "smoke" }` runs a suite by name (`tests`
  narrows it; no suite runs every test).
- Options: `tags` / `excludeTags` (only tests with one of these tags / none of
  these; `["smoke"]`, as `--tag` / `--exclude-tag`), `env`, `platform` (`android`/`ios`), `device` (adb serial or simulator
  UDID), `profile` (`flash`, default, or `pro`: slower and more expensive), `retries` (0-10),
  `shards` (tests at once, one device each), `strict` (flaky counts as failed), `maxCostUsd`
  (per test), `maxRunCostUsd` (per run; default and ceiling are the user's limit, 20 USD unless
  raised), `timeoutS`, `maxActions`, `cache` (`replay`, `update`, `off`), `install` (false when the
  app is already installed).
- The call returns a `runId` at once. Poll with `get_run { runId, waitS: 45 }` (waitS up to 300;
  30 to 60 seconds per call keeps you within client timeouts) until `state` is `done`. Cancel with
  `stop_run { runId }`: the current step finishes and the reports are written.
- **No API key: you are the model.** Without a configured model (or with `model: "host"`, when the
  user asks for it), a result holds a `question`: the step, the screen and how to answer. Pass
  `waitS: 60` to `run_tests`, read `question.instructions` once, then answer each question with
  `answer_run { runId, questionId, answer }` until `state` is `done`. `get_run` repeats the current
  question in full if you lost the instructions. Decide only from the screen, and answer `failed`
  when the app does not do what the step says: never pass a step to get to the end. Run few tests
  at a time, since each question is a turn of yours.
- One run at a time by default: a second run is refused while one is running.
- The run's cost limit and the server's total are the user's to raise (`limits:` in the user-level
  config). Never try to get around a refused run by splitting it into many runs.

## Running with the CLI

```sh
apollo-run run                                    # every test
apollo-run run auth/login.yaml checkout/          # files, ids, directories or globs under the tests dir
apollo-run run auth --env staging --platform ios
apollo-run run --suite smoke --tag fast --exclude-tag slow
apollo-run run --retries 2 --shards 2 --strict
apollo-run run --last-failed                      # only the tests that did not pass in the previous run
apollo-run run --suite smoke --dry-run --json     # what would run, and whether it could start; runs nothing
apollo-run run --suite smoke --quiet --json       # stdout: one JSON document, the result
apollo-run list --json                            # the tests and suites, without running anything
apollo-run devices --json                         # the devices this machine can test on
apollo-run report                                 # serve the last run's reports; prints a URL, Ctrl-C stops
```

| Flag | Meaning |
| --- | --- |
| `--suite <name\|file>` | Run a suite: a name in the suites dir (`smoke` is `.apollo/suites/smoke.yaml`), or a suite file path relative to the current directory (`smoke.yaml` is `./smoke.yaml`); paths and tags narrow it |
| `--tag <list>` | Only tests with one of these tags (comma-separated, repeatable) |
| `--exclude-tag <list>` | Leave out tests with any of these tags; wins over `--tag` |
| `--env <name>` | Env file (default: `dev`, or the only one) |
| `--platform android\|ios` | Only devices of this platform; tests for the other are skipped |
| `--device <serial>` | Use only this device or simulator (repeat to allow several: shards and multi-device tests lease among them); without `--platform`, the run is planned for their platform when they share one |
| `--profile flash\|pro` | Agent profile (default flash) |
| `--retries <n>` | Retry a failed test up to n times (0-10; overrides the test's `retries`) |
| `--shards <n>` | Up to n tests at once, each on its own device (1-32) |
| `--strict` | Flaky tests count as failed |
| `--fail-on-no-device` | A test skipped because no device of its platform is connected makes the run exit 3 |
| `--verify-expected` | With `flash`, the verifier model judges `expected_state` text too |
| `--max-cost-usd <usd>` / `--timeout-s <s>` / `--max-actions <n>` | Caps on each test's budget |
| `--max-run-cost-usd <usd>` | Cost limit for the whole run (default 20); reaching it stops the run (exit 4) |
| `--artifacts <dir>` | Reports and per-test artifacts (default `./artifacts`) |
| `--models <file>` | Models config (trusted unless it is inside the workspace or its git checkout) |
| `--cache replay\|update\|off` | Replay cache mode: `off` skips it, `update` runs every step live and rewrites it |
| `--no-install` | Do not install the env's `app_file` (the app is already installed) |
| `--allow <list>` | Let the agent do what it may not by default, comma-separated: `clear-state`, `device-settings`, `biometrics`, `deep-links`, `set-permissions`, `leave-app` (added to the user config's `allow:`) |
| `--record-video` | Record each device's screen per test attempt, for the report viewer |
| `--capture-network` | Record each test's plain HTTP traffic (Android; HTTPS passes through unrecorded) into a redacted `network.har`; needs `mitmdump` |
| `--last-failed` | Only the tests that did not pass in the previous run (read from `summary.json` in the artifacts dir); paths, `--suite` and tags narrow it, and what they leave out is run by a later one |
| `--dry-run` | Resolve and print the plan; lease, install, call and write nothing |
| `--json` | stdout is one JSON document when the command ends; everything else goes to stderr |
| `-q`, `--quiet` | No progress or informational lines on stderr |
| `--debug` | Diagnostic lines on stderr (any command; also `APOLLO_DEBUG=1`) |

Exit codes: **0** passed, **1** a test failed, **2** usage or config error (a bad flag, test, env,
suite or models file, or no test matched: fix the command or the files), **3** a test errored
outside its verdict (no device, a device, driver or install failure, a refused action), **4**
stopped (the run cost limit, or a cancel), **130** interrupted by a second Ctrl-C. `summary.json`
carries the same as `outcome` and `exitCode`. The first Ctrl-C cancels the run: the devices stop at
once, so the step in progress is cut short, and the reports are still written (exit 4).

**Read the JSON, not the text.** With `--json`, stdout is one document (`apollo-run help json` and
docs/machine-readable-output.md in the apollo-run repository describe them). An `error` key means
the command could not run (`error.code`, `.message`, `.hint`, `.retryable`); otherwise it is the
result: `outcome`, `exitCode`, `totals`, `notPassed` (each test's `id`, `message`, `artifactsDir`),
`problems` (each with `code`, `message`, `hint`, `retryable`) and `next`. Branch on `code`, never on
the message's wording. Run the same command again only when every problem that is not a `warning`
is `retryable: true` (a device that dropped, a cancelled run); otherwise do what `hint` says. A test
in `notPassed` is a verdict, not a problem: read why it failed (below) before running it again. Text
errors are `apollo-run <command>: <message>` with the hint on the next line; the exit code is not
printed.

Without `--platform` or `--device`, a test whose `platforms:` lists one platform runs on a device
of it; when no usable device of that platform is connected (ready, booting or offline count; a
shut-down simulator or an unauthorized phone does not), it is skipped with why and what to do
(`skipped <id>: ...; no usable ios device (sim-1 is shut down: boot it first); connect or boot
one, ...`), not failed. A run where nothing is left to run (every test skipped, or left out by the tag
filters) stops with an error that says why: `no_test_matched` (exit 2) when the filters or files
leave nothing, `no_usable_device` (exit 3) when no device can run what is left.

## Models and API keys

`apollo-run run` needs a model; over MCP you can answer for it (above). The models config is read from exactly one place:

1. `--models <file>` (CLI only);
2. the user-level config, `$XDG_CONFIG_HOME/apollo/config.yaml` (default
   `~/.config/apollo/config.yaml`), its `models:` section;
3. the `models:` section of the workspace's `apollo.config.yaml`, which is untrusted: it cannot
   send a built-in API key to a host it picks, and may only name credential variables the user
   allowlisted in `APOLLO_TRUSTED_CREDENTIAL_ENVS`.

```yaml
# ~/.config/apollo/config.yaml
models:
  default: anthropic/claude-sonnet-5-5
```

Keys come from the environment, never from files: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`,
`GOOGLE_GENERATIVE_AI_API_KEY` or `GEMINI_API_KEY`, AWS credentials for `amazon-bedrock/...`,
application default credentials for `google-vertex/...`, nothing for `ollama/...`. When a key is
missing, name the exact variable and let the user set it; never ask for the key itself, and never
write it into a file.

## Results

### On success

Say so plainly, with the summary (tests passed, time, cost) and the report paths. Stop: do not
suggest more runs.

### On failure

Read before you summarize:

1. The run's verdicts: `get_run` (per-test status, failure type, message, cost) or, after a CLI
   run, its `--json` result (`notPassed`) or `summary.json` / `summary.md` in the artifacts
   directory.
2. The trace of each failed test: `inspect_trace { runId, testId }` (for the last CLI run from the
   workspace root with the default artifacts dir, `runId: "cli"`). It shows every step's status,
   **verdict source**, actions, cache use, cost and failure reason, and the first step that did not
   pass in detail: the planner's reasoning, the actions, the assertions and the screen's elements.
   Pass `step` for another step, `attempt` for another attempt, and `includeScreenshot: true` to
   see the screen (screenshots of steps that touched a secret are never sent).
3. Without MCP, read the files: `summary.json` lists each test's `events.jsonl` (under
   `<artifacts>/tests/<test id>/`, the id's `/` as subdirectories; one JSON event per line: steps,
   actions, assertions, verdicts) and the screenshots next to it; retries are under
   `<artifacts>/attempts/<n>/<test id>/`. MCP runs write to `artifacts/mcp/<run id>/` in the
   workspace. `apollo-run report [dir]` serves the same files in the local viewer: it prints a URL and
   runs until Ctrl-C.

Then explain what the test tried to do, where it failed, what the screen showed, and whether the
app, the test or the environment is at fault (see **apollo-test-and-fix**). Do not ask the user to
find artifact files: the paths are in the results.

| Verdict source | Means |
| --- | --- |
| `assertion` | an `assert:` failed (or could not be evaluated): deterministic, the screen did not match |
| `verifier` | the verifier model (`pro` profile) judged an expected state false |
| `step` | the agent could not complete a step: element not found, stuck, the step's action cap, a refused action, a model or device error. In the default `flash` profile also a false expected state |
| `replay` | a step replayed from the cache with no model call |
| `budget` | a time, cost or action limit was reached, or the run was cancelled |
| `infra` | no device, a driver, install or config failure |

## Safety

Safe without asking: `apollo-run --help`, `apollo-run list`, `apollo-run devices`, `apollo-run doctor`,
`apollo-run run --dry-run`, `get_server_info`, `list_tests`, `list_devices`, `diagnose_setup`, `get_run`,
`inspect_trace`, reading artifacts, `stop_run` on a run you started.

Ask first: `apollo-run run` (`--last-failed` included), `run_tests` (a real device, and model spend when a model is configured),
anything that installs the app or changes the user's config, and any `--allow` opt-in (say which, and why).

Never: print or write secret values, change the user-level config's limits or `allow:` list, or work
around a cost limit.

## Troubleshooting

Diagnose from the actual output first. For a setup problem (no device, adb or Xcode missing, a key
unset), `diagnose_setup` or `apollo-run doctor` checks the machine and says how to fix each problem; both
change nothing. To see what a command did, add `--debug` (or set `APOLLO_DEBUG=1`): stderr gets what it
loaded and from where (workspace, env, models config and its trust, the model of each role), devices
and leases, each step and model call, and an unexpected error's stack trace. It never shows a
prompt, a screenshot or a secret.

- **No workspace** (`get_server_info` shows none, or the CLI says so): tests live under `.apollo/` (or where
  `apollo.config.yaml` points). `apollo-run init`, run in the app's repository, starts one: an env
  file for the app and a first smoke test (it keeps files that exist). More tests:
  **apollo-generate-test**. A client that
  starts the MCP server outside the project needs `--workspace <dir>` in the server's arguments.
- **Spec errors** (`tests/login.yaml:9:5: steps[1].assert: ...`): fix the named file and line, or
  route to **apollo-generate-test**.
- **Env file:** "no env" or several env files without `dev`: pass `env` / `--env <name>`.
- **Secret not set** (`secrets.password: environment variable APP_PASSWORD is not set`): the user
  must export that variable. Name it; never fill it in.
- **Models config or API key:** over MCP, `run_tests` works without one: you answer. For the CLI, name
  the missing variable or the config file to create (above).
- **No device:** Android needs a running emulator or a device in `adb devices`; iOS needs a booted
  simulator (`xcrun simctl list devices booted`) or a paired device. `apollo-run devices` /
  `list_devices` shows each device's state and why one is not ready. Use `--device` /
  `device` to pick one.
- **App not installed or wrong build:** set `app_file` in the env file (the run installs it once on
  each device it leases, Android and iOS, before that device's first test), or install it yourself
  and run with `--no-install` / `install: false`.
- **Replay cache:** cached steps replay without a model call only when the env names the build
  (`app_file`); a step that asks to check something is still looked at once. If the app changed and replays fail, rerun with `--cache update` /
  `cache: "update"`; to rule the cache out, `--cache off` / `cache: "off"`.
- **Budget stops:** raise the test's `max_cost_usd` / `timeout_s` / `max_actions` only when the flow
  really needs it; a step that loops is usually a test or app problem.

## Setting up the MCP server for a coding agent

```sh
apollo-run mcp install --client claude-code      # also: codex, cursor, vscode, windsurf, gemini
apollo-run mcp install --client codex --dry-run
apollo-run mcp install --client claude-code --with-skills   # also copies these skills (Claude Code)
apollo-run mcp uninstall --client cursor
```

The install adds one `apollo` entry to the client's MCP config (user scope by default; `--scope
project` writes a file in the project, which then holds this machine's absolute paths: do not
commit it), keeps every other byte of the file and backs it up to `~/.apollo/backups/`. Run it from
a global install (`npm install -g apollo-run`) or a checkout, not through `npx`. The only package
apollo publishes is `apollo-run`: `@apollo-run/*` on the npm registry is not owned by this project, so never
install it from there.

## Coordination

- Writing or changing tests, flows, suites or env files: **apollo-generate-test**.
- A failing feature to make pass (run, diagnose, fix, re-run): **apollo-test-and-fix**.
- No known bug, and the user wants the app explored for some: **apollo-explore-app**.
- A reported app bug to reproduce on a device yourself (host mode): **apollo-reproduce-bug**; to fix
  and re-check it on the device: **apollo-fix-app**.
