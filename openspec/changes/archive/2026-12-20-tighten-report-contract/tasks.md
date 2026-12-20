## 1. A config-error run writes nothing
- [x] 1.1 `runSuite` writes no reports when the run ends with exit code 2 before any test asked for a device; the result has `configFailed`
- [x] 1.2 `runFromOptions`: comments and the `reports:` line say so; no artifacts directory, no HAR cleanup
- [x] 1.3 MCP: `get_run` reports the config error from memory, the reserved run directory is removed, `next` and `inspect_trace` do not point at files
- [x] 1.4 Tests: an existing artifacts directory stays byte for byte, none is created when there was none; runSuite, CLI and MCP cases

## 2. JSON Schema for summary.json
- [x] 2.1 One zod model for the summary types; `packages/runner/schemas/summary.v2.schema.json` generated from it
- [x] 2.2 Tests: the checked-in schema is what the model generates; summaries of passed, failed, flaky, errored, skipped, not-started and run-problem runs validate against it
- [x] 2.3 `scripts/pack-npm.mjs` ships it as `schemas/summary.v2.schema.json`
- [x] 2.4 `docs/summary-json.md`: the fields and the compatibility rule

## 3. Doctor report version
- [x] 3.1 `DoctorReport.schemaVersion: 1` as the first key
- [x] 3.2 `diagnose` output schema and result; tests

## 4. Docs and examples
- [x] 4.1 `docs/how-it-works.md` reports section, `examples/ci/README.md`
