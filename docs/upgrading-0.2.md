# Upgrading from 0.1 to 0.2

0.2 renames parts of the CLI, the config files and the MCP tools. Nothing old keeps working, so
check each item that applies to you.

## CLI

| 0.1 | 0.2 |
| --- | --- |
| `--no-cache` | `--cache off` |
| `--update-cache` | `--cache update` |
| `--device` once | `--device` may repeat; a multi-device test leases one per role |
| Exit 2 for every non-test failure | 2 usage or config error, 3 a test errored (device, driver, install), 4 stopped (run cost limit or Ctrl-C) |
| `APOLLO_ALLOW_HELPER_INSTALL=1` | Not needed: apollo installs its driver with no opt-in. Remove it from your shell, CI and MCP `env`. |

New: `apollo-run list` and `apollo-run devices` (both take `--json`). `apollo-run init` finds the
app ids in your project, so `--android` and `--ios` are only needed to override it.

CI scripts that check the exit code: treat 3 and 4 as errors too. `summary.json` now has
`schemaVersion: 2`, `outcome` and `exitCode`.

## Config files

Models config keys are snake_case. A camelCase key is an error that names the new spelling.

| 0.1 | 0.2 |
| --- | --- |
| `timeoutMs` | `timeout_ms` |
| `reasoningEffort`, `maxOutputTokens` | `reasoning_effort`, `max_output_tokens` |
| `baseUrl`, `apiKeyEnv`, `headersEnv` | `base_url`, `api_key_env`, `headers_env` |
| `promptCache`, `structuredOutputs` | `prompt_cache`, `structured_outputs` |
| `cachedInput`, `cacheWrite`, `longContext.aboveInputTokens` | `cached_input`, `cache_write`, `long_context.above_input_tokens` |
| `retry.maxAttempts`, `baseDelayMs`, `maxDelayMs` | `retry.max_attempts`, `base_delay_ms`, `max_delay_ms` |

The user config's `mcp:` section is now `limits:`, and `apollo-run run` reads it too. It also takes
`max_cost_usd`, `timeout_s` and `max_actions`, the per-test caps. Flags and tool arguments may only
lower these limits.

```yaml
limits:
  max_run_cost_usd: 20
  max_concurrent_runs: 1
```

## MCP tools

`version` returns `apiVersion: 2`. Every tool error starts with a code (`busy:`, `not_allowed:`,
...); see [mcp.md](mcp.md).

| 0.1 | 0.2 |
| --- | --- |
| `run_test`, `run_suite` | `run_tests` (`tests` and/or `suite`) |
| `acquire_device { deviceId }`, `release_device`/`list_devices` `deviceId` | `device` |
| `logs.maxLines`, `network.max`, `ui_tree.maxNodes`, `app_state.maxRows` | `limit` |
| `record { action, maxS }` | `record { command, maxDurationS }` |
| `save_as_test { visible, notVisible }` | `save_as_test { assert: [...] }`, any DSL assertion |
| `problems`, `problem`, `note` in results | `warnings` |
| `export_report` | `export_bug_report` |
| run `outcome` `error`, `cancelled` | `config_error`, `infra_error`, `stopped` |
