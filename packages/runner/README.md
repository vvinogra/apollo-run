# @apollo-run/runner

Runs tests and suites: budgets, retries and flake tagging, sharding across devices, artifacts, JUnit XML and exit codes.

See `openspec/specs/` for the requirements this package implements.

`runFromOptions` (`src/run-from-options.ts`) is one whole `apollo-run run`: find the workspace, plan the
run, load the models config, wire the replay cache, lease devices from the caller's pool (one per
role for a multi-device test), install the env's app build on them, run the suite and write the
reports. The CLI and the MCP server both call it, so a run started by an agent is the same run as
one started from a terminal. A run whose configuration fails (exit code 2 before any test asks for a
device) writes nothing: no artifacts directory, no report file, nothing deleted (`configFailed` in
the result, which still has the summary and the problems). The models config loader (`loadModelsConfig`), the per-test events
sink (`jsonlSink`), `hashAppBuild` and the app installer (`appInstaller`, `AppInstallError`) live
here for the same reason.

A run can be watched while it goes. `runSuite` tells a `progress` hook when the run starts its
tests, when an attempt starts and when a test is over, with the test's place in the run's order,
its device and its verdict over every attempt; `src/progress.ts` turns those into the lines
`apollo-run run` writes to stderr, each one line, sanitized and scrubbed. For a caller that asks
(`liveSummary`: the CLI does, the MCP server does not, as `inspect_trace` and `get_run` take a
`summary.json` in a run's dir to mean the run is over), `summary.json` is written
(atomically) when the first test asks for a device and after every test, with `state: running` and
the tests without a result listed as `skipped` / `not-finished`; the previous `junit.xml` and
`summary.md` are removed at that first write and the three reports are written at the end.
`src/last-failed.ts` reads a previous summary for `--last-failed`, and `runFromOptions` keeps only
those tests of the plan. `src/debug.ts` builds the `--debug` lines (never a prompt, a model's
reasoning or what a step types); `runFromOptions` passes each through the run's scrubber. All of
it is off unless the caller passes `progress`, `debug` or `liveSummary`: the MCP server passes none.

`summary.json` has one model (`src/summary-schema.ts`, zod): the `RunSummaryJson` types and the
published JSON Schema, `schemas/summary.v2.schema.json`, come from it, and `summary-schema.test.ts`
validates the summaries the runner produces against that file. After changing the model, run
`npm run schema -w @apollo-run/runner` and commit the file. The fields and the compatibility rule
(additions keep `schemaVersion`, breaking changes increase it) are in
[docs/summary-json.md](../../docs/summary-json.md).

**For a program.** Three more documents have a model, a published schema and tests in the same
way (`src/cli-output-schema.ts`, `cli-output-schema.test.ts`; the same `npm run schema` writes
them): the result `apollo-run run --json` prints (`runResultJson` in `src/run-result.ts`,
`schemas/run-result.v1.schema.json`), the plan `apollo-run run --dry-run --json` prints
(`dryRunFromOptions` in `src/dry-run.ts`, `schemas/run-plan.v1.schema.json`) and the error document
(`errorDocument`, `schemas/cli-error.v1.schema.json`).
[docs/machine-readable-output.md](../../docs/machine-readable-output.md) describes them.

`resolveRun` (`src/run-from-options.ts`) is everything a run does before its first test asks for a
device: the workspace, the plan, the models config, the user config's limits and allow, the
`--capture-network` preflight, the listing of the devices a filter needs, the run's budget.
`runFromOptions` calls it and goes on; `dryRunFromOptions` calls it and stops, so a dry run reports
the problems a run would, by construction (`run-from-options.test.ts` runs every configuration
error through both). A dry run then lists the devices and says, per test, whether a usable one is
connected; it leases, installs, calls and writes nothing.

`src/error-codes.ts` is the catalogue of error codes: every way a command can fail outside a test's
own result has a stable snake_case code with its exit code, whether it is retryable, a meaning and
a default hint. `RunProblem` carries `code` and `hint`; `loaderError` maps what the spec and
models loaders throw. The file imports nothing and has its own subpath
(`@apollo-run/runner/error-codes`), so `apollo-run list` or `devices` can name a code without
loading the runner. `error-codes.test.ts` pins every code's exit code and `retryable`: removing a
code or changing either fails it, and so does a docs table or a help page that disagrees.
`runFromOptions` ends its log with `problem (<kind>): ...` and `exit code <n>` lines by default,
which the MCP server's run log keeps; the CLI passes `ending: 'caller'` and prints the errors in
its own form. `@apollo-run/runner/user-config-path` is `defaultUserConfigPath` alone (where the
user-level config is), for `apollo-run init`, which writes that file and loads nothing else of the
runner. `@apollo-run/runner/testing` has the schema validator and a fake run world the tests
of this package and the CLI share; it is not part of the npm bundle.

`runDoctor` (`src/doctor.ts`) checks what testing on this machine needs (Node.js, workspace and env
files, models and provider keys by name, driver install consent, adb, the Android SDK, devices,
driver builds, scrcpy, Xcode, simulators, devicectl, the iOS runners, mitmdump) and returns each
check as ok, warn, fail or skip with a fix. It only runs version and list commands, through the
injected Runner with argument arrays and timeouts, and the whole diagnosis has a deadline (60 s):
what finished by then is returned, and each unfinished group adds a `<group>-timed-out` check. With
`debug` it logs the workspace and models config it loaded and every host command with its exit code and time. The
report's first key is `schemaVersion` (1), under the same compatibility rule as `summary.json`.
`apollo-run doctor` and the MCP `diagnose_setup` tool call it.
