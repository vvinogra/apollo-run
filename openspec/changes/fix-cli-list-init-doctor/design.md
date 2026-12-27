# Design

## Context
`planRun` (packages/spec/src/suite.ts) picks a run's tests: suite and selector files, then per file the tag filters and the platform from the file's header before compiling it. `listWorkspaceTests` compiled every file first and filtered afterwards, which is where the two disagreed. `init` must not load the runner or the providers ("Setup commands load only what they use").

## Goals / Non-Goals
**Goals:** one implementation of "which files and tests does this selection run", used by `run` and `list`.
**Non-Goals:** checking secrets or models in `list` (it reads no secret and needs no model); compiling flows no test uses (their params have no values).

## Decisions
- `suite.ts` exports its file selection, its per-file loop (returning failures instead of throwing) and its duplicate-id check; `planRun` and the listing both use them. Alternative, a second copy in `list.ts`: it would drift again.
- A selection (paths, `--suite`, tags, platform) limits the problems to what that run would read. Only the listing with no selection checks suites, flows and env files, so `list --tag x` passes exactly when its run's tests load.
- Unused flows are loaded (YAML and schema) only; a file already named by a test's problem is not reported again, and a file no `flow:` value can name is skipped.
- Repeated flags are checked in `parseFlags`, from `parseArgs` tokens, so every command gets it. A warning was rejected: the discarded value can be a cost limit.
- `-h` bundles: `wantsHelp` matches groups made only of the CLI's short flags, so `-shards` stays a usage error.
- `init` reads `default` / `roles.planner.model` from the YAML itself rather than loading the models config.
- `diagnose_setup` drops the new `user-config` check: its `mcp-config` check already covers it with the server's defaults.

## Risks / Trade-offs
- A workspace with a stale broken suite or env file starts failing `list` → the problem names the file; `run` is unaffected.
- Scripts that relied on the last of two flags winning now exit 2 → noted in the changeset.
