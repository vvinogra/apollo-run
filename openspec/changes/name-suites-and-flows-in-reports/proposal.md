## Why

A suite's `name` and `description` and a flow's `name` and `description` are written by the test author and appear in no run report. A run of `--suite nightly` reads like any other run of the workspace, and a flow's description is read by nothing.

Separately, `apollo-run list` (PR #154) reports false problems when one folder holds more than one kind of file, which `run` accepts.

## What Changes

- `summary.json` gains two optional fields: `suite` (the run's `--suite`, with its name and description) and `flows` (the flows the run's tests call, each with its `name` and `description`). `schemaVersion` stays 2 and `suiteName` keeps its meaning.
- `summary.md`, `junit.xml` (testsuite `<properties>`) and the report viewer show them.
- A listing without a selection does not sweep a flows or env folder that holds other kinds of files, and in a shared suites folder reports only files with a `tests:` key.

## Impact

- `packages/spec` (compiled tests record their flows; listing), `packages/runner` (reports, summary schema), `packages/report-web`, `docs/summary-json.md`. Additive for readers of `summary.json` and JUnit.
