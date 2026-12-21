No bead ids: this checkout has no beads database.

## 1. Trace of a CLI run in progress
- [x] 1.1 `trace.test.ts`: a CLI artifacts dir as `apollo-run run` leaves it mid-run (a finished test, a running one, one not started), the same run after it stopped writing, and a summary.json without `state`
- [x] 1.2 `trace.ts`: a running summary gives run state `running` or `unfinished` (viewer's rule), not-finished tests read from disk, no stale-summary check, a hint without `get_run` for `cli`
- [x] 1.3 `@apollo-run/report-web` exports `isRunningSummary` and `lastChange`
- [x] 1.4 `mcp-spec.test.ts` maps the two new scenarios
