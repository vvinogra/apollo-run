## Why
Earlier changes gave infrastructure errors exit code 3 and stopped runs exit code 4, made a configuration error write nothing (#125), gave errors stable codes (#134) and let every host call keep a session, and some spec scenarios still state what the code did before them. A scenario that disagrees with the code misleads whoever reads the spec to change that code. Separately, `apollo-run init` and `apollo-run mcp install` / `uninstall` took 0.3 to 0.36 s against 0.11 s for `--version`: `init` imported the whole runner for one path helper, and `mcp install` the MCP package's index, which loads the server, its SDK and the runner.

## What Changes
- **Spec scenarios say what the code does** (no code change for these):
  - `ci-reporting`, "Retry ends in an infra error": exit code 3 (4 when the retry was stopped by the run's cost limit or a cancel), not 2 (`retry_incomplete`, or `device_unavailable` / `device_setup_failed` for a retry that could not start).
  - `ci-reporting`, "No device left": exit code 3, not 2 (a test not run for lack of a device is an `infra` error).
  - `network-capture`, "Capture incomplete": exit code 3, not 2 (`network_capture_incomplete`).
  - `run-budgets`, "Run limit from the CLI": the run exits 4, not 2 (`cost_limit_reached`).
  - `test-dsl`, "Tags that match no test": the error is on stderr (code `no_test_matched`) and nothing is written; since #125 a configuration error writes no `summary.json`.
  - `test-dsl`, "iOS-only test with no iOS device": when every test is skipped so, exit code 3 (`no_usable_device`), not 2.
  - `mcp-server`, "Idle session": every call that uses the session's device starts the 10 minutes again, not only `observe_device` and `act_on_device`.
  - `ci-reporting`'s Purpose gives the exit codes of today (it is not a requirement, so it is edited in place).
- **Setup commands load only what they use** (`cli-setup`, one requirement added):
  - `defaultUserConfigPath` moves to `packages/runner/src/user-config-path.ts`, which imports only `node:path`, with the subpath `@apollo-run/runner/user-config-path`; `@apollo-run/runner` still exports it. `init` imports that subpath.
  - `@apollo-run/mcp` gets an `exports` map with two more subpaths, `@apollo-run/mcp/install` (the installer) and `@apollo-run/mcp/tool-groups` (the group names and `--tools` parsing), both of Node's modules only. `mcp install` and `uninstall` import those; `mcp serve` still loads the package's index.

## Out of scope
- The MCP server's run log, which keeps its `problem (<kind>):` and `exit code <n>` lines (the CLI no longer prints them).
- Making `apollo-run init` lighter than `@apollo-run/spec` (yaml and zod, about 0.05 s): it reads an existing workspace config with them.
- No upstream issue: the findings come from this project's review of its own CLI and MCP server.

## Impact
- Code: `packages/runner` (`user-config-path.ts`, the subpath), `packages/mcp` (the `exports` map), `packages/cli` (`init-command.ts`, `mcp-command.ts`).
- Specs: `ci-reporting`, `network-capture`, `run-budgets`, `test-dsl`, `mcp-server` (scenarios corrected), `cli-setup` (one requirement added).
- Startup, median of 15 runs: `init` 0.30 s to 0.16 s, `mcp install` and `uninstall` 0.36 s to 0.12 s (workspace build); the npm package the same within a few milliseconds.
- `@apollo-run/mcp` now has an `exports` map: a deep import of its `dist/` files from another package no longer resolves (none existed).
