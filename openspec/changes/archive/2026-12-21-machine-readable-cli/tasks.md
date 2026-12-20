Bead tracking: none (this checkout has no beads database).

## 1. Error codes
- [x] 1.1 `packages/runner/src/error-codes.ts`: the catalogue (code, meaning, exit code, retryable, default hint), no imports; the classifier that names a loader error's code by its stage
- [x] 1.2 `RunProblem` carries `code` and `hint`; `runFromOptions` and `runSuite` set them where each problem is made
- [x] 1.3 CLI: one text form for every error (`apollo-run <command>: <message>` and the hint), the code on a `--debug` line; `usage_error` and `internal_error` in `args.ts`
- [x] 1.4 Tests: the pinned catalogue; each loader error through the real loader; the docs table and the help topic against the catalogue

## 2. run --json
- [x] 2.1 `packages/runner/src/cli-output-schema.ts`: zod models of the result, the plan and the error document; the three schema files; the schema script writes all four
- [x] 2.2 `packages/runner/src/run-result.ts`: the result from a run's outcome; `runSuite` reports each test's devices
- [x] 2.3 `runFromOptions`: the caller may print the run's end itself (`ending: 'caller'`); the MCP server's log is unchanged
- [x] 2.4 CLI: `--json`, stdout is the document only, text to stderr; no `exit code` line, no `run cancelled` line; next steps
- [x] 2.5 Error document on `run`, `list`, `devices`, `doctor`, an unexpected error and a usage error; `schemaVersion` on `list --json` and `devices --json`
- [x] 2.6 Tests: the printed document validates for a passing run, a failing run, a configuration error, a cancelled run and nothing to rerun; the error documents; the MCP run log

## 3. run --dry-run
- [x] 3.1 `runFromOptions` split: `resolveRun` (everything before the first device request) and the run; `openRunBudget` shared with `runSuite`
- [x] 3.2 `packages/runner/src/dry-run.ts`: the plan, each test's limits and device check, the exit code
- [x] 3.3 CLI: `--dry-run`, the plan as text and as JSON
- [x] 3.4 Tests: nothing written, leased or called; the same problems as a run on the same broken inputs; device cases; the plan validates

## 4. Help, docs, packaging
- [x] 4.1 `run --help`: `--json`, `--dry-run`, examples; the `json` help topic; the `exit-codes` topic
- [x] 4.2 `docs/machine-readable-output.md`; `docs/how-it-works.md`, `docs/summary-json.md`, `docs/testing.md`, `examples/ci`
- [x] 4.3 `scripts/pack-npm.mjs` ships the schema files and fails without them; the package smoke test checks them
- [x] 4.4 Tests: the help test, the docs table test, the package smoke test
