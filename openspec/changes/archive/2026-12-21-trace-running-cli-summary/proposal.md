## Why
Since the `observe-runs` change, `apollo-run run` writes `artifacts/summary.json` while its run is still going, with `state: "running"`: finished tests have their results and the others are listed as skipped with type `not-finished`. `inspect_trace` with runId `cli` still took any summary.json to mean the run was over. An agent that inspected a CLI run in progress was told the run was `done`, and a test still running was compared against a summary that does not list its result, judged to be an earlier run's summary and reported as `unfinished` with a hint that a newer run was writing the files.

## What Changes
- `inspect_trace` reads a summary.json that says `running` as the report viewer does (`isRunningSummary`): the run is `running`, or `unfinished` once nothing in the run has changed for 10 minutes (`UNFINISHED_AFTER_MS`, measured with the viewer's `lastChange`), and the result then says the run never finished.
- A test the running summary lists as not finished reports `running` (or `unfinished`), never `skipped`, with its trace so far read from its events.jsonl; a finished test keeps its verdict.
- Such a summary is the running run's own, so it is not checked against newer events (`summaryAgrees` now only guards a finished summary.json an older apollo-run left in place while a newer run wrote).
- For runId `cli` the next-step hint no longer points to `get_run`, which knows only this server's runs.
- `@apollo-run/report-web` exports `isRunningSummary` and `lastChange` so the two readers share the rule.

## Impact
- Code: `packages/mcp/src/trace.ts`, `packages/report-web/src/index.ts`.
- Specs: `mcp-server`, two scenarios added to "Trace inspection".
- No change to what `apollo-run run` writes, to MCP runs (they write summary.json once, at the end) or to the tool's arguments and result fields.
