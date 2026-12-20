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

`runDoctor` (`src/doctor.ts`) checks what testing on this machine needs (Node.js, workspace and env
files, models and provider keys by name, driver install consent, adb, the Android SDK, devices,
driver builds, scrcpy, Xcode, simulators, devicectl, the iOS runners, mitmdump) and returns each
check as ok, warn, fail or skip with a fix. It only runs version and list commands, through the
injected Runner with argument arrays and timeouts, and the whole diagnosis has a deadline (60 s):
what finished by then is returned, and each unfinished group adds a `<group>-timed-out` check. With
`debug` it logs the workspace and models config it loaded and every host command with its exit code and time. The
report's first key is `schemaVersion` (1), under the same compatibility rule as `summary.json`.
`apollo-run doctor` and the MCP `diagnose_setup` tool call it.
