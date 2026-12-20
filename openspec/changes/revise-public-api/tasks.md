## 1. MCP tools (PR 1)
- [x] 1.1 `run_tests` replaces `run_test` and `run_suite`; run status `request` without `tool`
- [x] 1.2 `device` in `acquire_device`, `list_devices.hostSession` and `release_device`
- [x] 1.3 `limit` for logs, network, ui_tree and app_state rows; `record.maxDurationS`
- [x] 1.4 `since: last_read` for logs and network; `perf.since` `app_start`
- [x] 1.5 `record { command }`; `save_as_test { assert }` in the DSL's assertion shape
- [x] 1.6 Error codes on every tool error (errors.ts, registry, HostRefusal, runs, trace); `warnings` replaces `problems`, `problem` and `note`
- [x] 1.7 `version.apiVersion`; `export_bug_report`
- [x] 1.8 Tests: renamed tools and arguments, error codes, network last_read, save_as_test assert kinds
- [x] 1.9 MCP README, docs/mcp.md, README, how-it-works and skills use the new names

## 2. CLI and config (PR 2)
- [x] 2.1 `--cache`; `list`, `devices`, `doctor --json`; repeatable `--device`
- [x] 2.2 Exit codes 2/3/4; MCP `outcome`; `summary.json` outcome and exitCode (schemaVersion 2)
- [x] 2.3 snake_case user config; one `limits:` section for CLI and MCP
- [x] 2.4 Remove `APOLLO_ALLOW_HELPER_INSTALL` (driver installs with no opt-in); `init`, `doctor`, `mcp install` and docs stop mentioning it
- [x] 2.5 Documented public `APOLLO_*` list
- [x] 2.6 Tests for each
- [x] 2.7 `init` finds the app ids (Gradle, Xcode project; native, Flutter and React Native layouts; asks when there are several)

## 3. Docs, skills and examples (PR 3)
- [x] 3.1 README, docs, skills and `examples/ci` for the CLI changes; 0.1 to 0.2 upgrade notes
- [ ] 3.2 Tests: npm-package e2e and docs examples still pass
