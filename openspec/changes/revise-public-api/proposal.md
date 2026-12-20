## Why
apollo-run 0.1.0 is on npm, and its public surface grew one feature at a time. The CLI and the MCP server name the same thing differently (`--no-cache` vs `cache: off`, `--device` vs `deviceId`), the CLI lacks commands the MCP server has (list tests, list devices), exit code 2 means five different things, host tools name their limits five ways (`maxLines`, `max`, `maxNodes`, `maxRows`, `maxS`), refusals carry no machine-readable kind, and the user config mixes camelCase, snake_case and kebab-case. Setup also needs `APOLLO_ALLOW_HELPER_INSTALL=1` before the first run, in the shell and in every MCP entry.

The user approved all of it for 0.2.0 as a clean break: old names are removed, not kept with a warning. Review: https://claude.ai/artifact/Cf8zawSVzZt4iThC6dMq2L

## What Changes
**MCP tools (BREAKING)**
- `run_test` and `run_suite` become one `run_tests` (optional `suite`, optional `tests`; neither runs every test). The run status `request` drops `tool`.
- `acquire_device` takes `device` (was `deviceId`); `list_devices.hostSession` and `release_device` return `device`.
- Item limits are `limit` everywhere: `logs` (was `maxLines`), `network` (was `max`), `ui_tree` (was `maxNodes`), `app_state` rows (was `maxRows`). `maxBytes` stays. `record` takes `maxDurationS` (was `maxS`).
- `since` is `session | last_act | last_read` for both `logs` (was `last_logs`) and `network` (`last_read` is new there); `perf` reports `since: app_start` (was `app start`).
- `record` takes `command: start | stop` (was `action`).
- `save_as_test` takes `assert: [...]` in the test DSL's own assertion shape (was `visible` / `notVisible`), so `text_equals`, `checked` and `app_in_foreground` work too.
- `version` returns `apiVersion: 2`.
- A failed call's text starts with an error code (`busy:`, `not_found:`, `not_allowed:`, `no_device:`, `unavailable:`, `invalid:`, `refused:`, `failed:`). Host tool results report what went wrong in `warnings: string[]`: `network.problems`, `record.problem` / `note`, `app_state.note` and `perf.note` are gone.
- `export_report` is renamed `export_bug_report` (`apollo-run report` opens the run viewer).

**CLI and config (BREAKING)** — second PR
- `--cache replay|update|off` replaces `--no-cache` / `--update-cache`.
- New `apollo-run list`, `apollo-run devices`, `doctor --json`.
- Exit codes: 0 passed, 1 a test failed, 2 usage or config error, 3 infrastructure (no device, driver, install, provider), 4 stopped (run cost limit or cancelled), 130 second Ctrl-C. MCP `get_run.outcome` splits the same way. `summary.json` gets `outcome` and `exitCode` (schemaVersion 2).
- `--device` is repeatable.
- User config keys are snake_case (`timeout_ms`, `api_key_env`, `base_url`); one `limits:` section replaces `mcp:` and is read by the CLI and MCP.
- `APOLLO_ALLOW_HELPER_INSTALL` is removed: apollo installs its device driver with no opt-in (the driver's integrity check stays).
- A documented list of public `APOLLO_*` variables; the rest are internal.

**Docs, skills and examples** follow each PR; `examples/ci` switches on the new exit codes.

## Out of scope
- The agent's action vocabulary (`tap`, `input_text`, ...): renaming it would invalidate replay caches and the planner prompt.
- The YAML test DSL, report file names and layout (apart from the two `summary.json` fields).
- A Node library API for the npm package.
- Deprecation aliases: the user chose a clean break.

## Impact
- Code: `packages/mcp` (tools, registry, errors), then `packages/cli`, `packages/runner`, `packages/providers`, `packages/devices`.
- Specs: `mcp-server`, then `cli-setup`, `ci-reporting`, `run-budgets`, `model-routing`, `device-drivers`.
- Users of 0.1: MCP clients pick the new tools up on restart; skills ship with the package. CI scripts that check `== 2` and user configs in camelCase need updating (release notes).
