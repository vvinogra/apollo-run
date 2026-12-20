## Why
Three loose ends in what a run leaves behind for CI and for agents, all found in the review of the CLI and MCP server before 1.0:

- A run whose configuration fails (no workspace, a test path that does not exist, a bad env, suite or models file, no test matched: exit 2) still creates the artifacts directory and writes `junit.xml`, `summary.md` and `summary.json`. That replaces the previous run's reports with an empty one, so a typo in the command destroys the results a developer was about to read, and a CI step that publishes `summary.md` shows an empty table instead of the error.
- `summary.json` has a `schemaVersion` but no schema: consumers read the TypeScript type or guess, and nothing says which changes keep the version.
- The doctor report (`apollo-run doctor --json`, the MCP `diagnose` tool) is JSON that scripts parse, with no version at all.

## What Changes
- **BREAKING** A run whose configuration fails writes nothing: no artifacts directory is created, no report file is written or replaced, nothing is deleted. The problem still goes to stderr and the exit code stays 2. A run that got past configuration writes its reports as before, whatever its outcome.
- `summary.json` gets a published JSON Schema (draft 2020-12), `packages/runner/schemas/summary.v2.schema.json`, generated from the same model the runner's types come from, shipped in the npm package as `schemas/summary.v2.schema.json`, and described in `docs/summary-json.md` with the compatibility rule.
- **BREAKING** The doctor report carries `schemaVersion: 1` as its first key, in `apollo-run doctor --json` and in the `diagnose` tool's result (its output schema requires it).

## Decisions
- **Where configuration ends: at the first request for a device.** Everything a run checks before its first test asks for a device is configuration: the workspace, the test selection and compilation (paths, suite, tags, env), the models config, the user-level `limits:` and `allow:`, the run's own settings (shards, cost limits), the `--capture-network` preconditions (Android only, a usable mitmdump), and a selection that leaves no test because of the command or the files. A `spec` or `config` problem there makes the run a config error (outcome `config_error`, exit 2) and it writes nothing.
- **Not configuration**, so the reports are written as before: every selected test skipped because no usable device of its platform is connected (`no-device`, exit 3: the reports list the skipped tests), a cancel before the first test with a valid configuration (exit 4: the reports list the tests as not started), and anything after the first device request, including the rare `config` problem of a retry (exit 2 with reports).
- **The check lives in `runSuite`**, the one place that writes the reports: it writes nothing when the run ends with exit code 2 and no test asked for a device. `runFromOptions` already starts no test when it has a problem, so the CLI and the MCP server get the rule from the same code. The result says so (`configFailed`), and still carries the summary in memory.
- **MCP runs.** `get_run` reads the run's outcome, problems and totals from memory, so it reports a config error as before, with `reports: null`. The server reserves `artifacts/mcp/<run id>` before a run starts; when the run's configuration failed it removes that (empty) directory again, its `next` hint no longer points at report files, and `inspect_trace` says the run has no trace.
- **`summary.json` carries no `$schema` key.** `schemaVersion` already names the schema (`summary.v<N>.schema.json`). A `$schema` value would have to be a URL, and the only one available is a GitHub raw URL tied to a branch and a path, frozen into every report ever written; the project has no domain of its own to make it stable. Reports are written and read by programs, so the editor support `$schema` buys for hand-edited files does not apply. The schema does not forbid unknown keys, so the key can be added later without a version bump.
- **Compatibility rule.** Adding a field, or a value to an open string field (`type`, `reason`, `budgetScope`, a problem's `kind`), keeps `schemaVersion`; consumers ignore fields they do not know. Removing or renaming a field, changing its type or meaning, or changing a closed set (`status`, `outcome`, `exitCode`) increases it, with a new schema file beside the old one. The doctor report follows the same rule.
- **One model, three outputs.** The `summary.json` types, the schema file and the validation in tests come from one zod model (`zod` is already a dependency of the runner), so they cannot drift: a test fails when the checked-in schema is not what the model generates, and another validates the summaries `runSummaryJson` produces against the schema file.
- **The doctor version requirement sits in `ci-reporting`**, next to the `summary.json` one, as the capability for machine-readable output: `cli-setup` and `mcp-server` are being edited by other changes in flight.

## Out of scope
- CLI help and error messages, progress output and incremental summaries during a run, `--json` for `run`.
- A JSON Schema for the doctor report or for `events.jsonl`.

## Impact
- Code: `packages/runner` (run-suite, run-from-options, reports, a new summary schema module and schema file, doctor), `packages/mcp` (runs: the reserved directory and the `next` hint; `inspect_trace`; `diagnose` output), `scripts/pack-npm.mjs`.
- Specs: `ci-reporting`.
- Docs: `docs/summary-json.md` (new), `docs/how-it-works.md` (reports), `examples/ci/README.md`.
- Users: a script that reads `summary.json` after an exit code 2 must check the exit code first (or that the file is newer than the run); `doctor --json` consumers see one new key.
